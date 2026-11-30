/* Download all leads + update through Import leads (spec 2026-11-24-leads-export-design.md). */
import ExcelJS from 'exceljs';
import type { FastifyInstance } from 'fastify';
import type { Company, Lead, User } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { importColumnLabel, roleLabel, type Lang, type RowChanges } from '@dait-crm/shared';
import { prisma } from '../src/db';
import { buildApp } from '../src/app';
import type { AuthUser } from '../src/plugins/auth';
import { EXPORT_COLUMNS, exportColumnLabel } from '../src/imports/leadsExport';
import { classifyColumns, matchHeader } from '../src/imports/columns';
import { readSpreadsheet } from '../src/imports/read/index';
import { knownCountries, stageTable } from '../src/imports/stage';
import { fixRows, rowsToFixWorkbook } from '../src/imports/exports';
import { applyUpdate, companyNumberOf, leadNumberOf, planUpdate, previewUpdates, resolveTargets, sameValue } from '../src/imports/updates';
import { importCommitHandler } from '../src/jobs/handlers/importCommit';
import { runOnce } from '../src/jobs/runner';
import { fakeGraph, resetDb, seedLookups } from './helpers';
import { makeCompany, makeContact, makeLead, makeUser, signIn } from './factory';

let app: FastifyInstance;
beforeAll(async () => {
  process.env.TEST_LOGIN = '1';
  app = await buildApp();
});
afterAll(() => app.close());

let admin: User;
let cookie: string;
beforeEach(async () => {
  await resetDb();
  await seedLookups();
  admin = await makeUser({ role: 'ADMINISTRATOR', name: 'Deepak Admin' });
  cookie = await signIn(app, admin);
});

const authOf = (u: User): AuthUser => ({
  id: u.id, email: u.email, name: u.name, role: roleLabel(u.role), language: u.language, timezone: u.timezone, dateFormat: u.dateFormat,
});
const get = (url: string, c = cookie) => app.inject({ method: 'GET', url, headers: { cookie: c } });
const post = (url: string, payload: unknown, c = cookie) => app.inject({ method: 'POST', url, payload: payload as object, headers: { cookie: c } });

async function sheetOf(buf: Buffer | string): Promise<ExcelJS.Worksheet> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load((typeof buf === 'string' ? Buffer.from(buf, 'binary') : buf) as unknown as ExcelJS.Buffer);
  return wb.worksheets[0]!;
}
const colOf = (key: (typeof EXPORT_COLUMNS)[number]) => EXPORT_COLUMNS.indexOf(key) + 1;
/** Every data row of the export, keyed by Lead ID. */
function rowsByLead(ws: ExcelJS.Worksheet): Map<string, ExcelJS.Row> {
  const out = new Map<string, ExcelJS.Row>();
  ws.eachRow((row, n) => { if (n > 1) out.set(String(row.getCell(colOf('leadId')).value), row); });
  return out;
}
async function exportNow(query = '', c = cookie) {
  const res = await app.inject({ method: 'GET', url: `/api/leads/export.xlsx${query}`, headers: { cookie: c } });
  return res;
}

describe('Download all leads · content', () => {
  it('the export uses the same column names and order as the Leads table (Created by as a name), then the rest; CRM values as shown; formula guard; archived left out', async () => {
    const owner = await makeUser({ name: 'Carlos Ruiz' });
    const creator = await makeUser({ name: 'Lakshita Rao' });
    const company = await makeCompany({ name: 'Hotel Sol', website: 'https://hotelsol.es', city: 'Madrid', country: 'Spain' });
    await prisma.company.update({ where: { id: company.id }, data: { industry: 'Hospitality' } });
    const contact = await makeContact({ companyId: company.id, firstName: 'Ana', lastName: 'García', businessEmail: 'ana@hotelsol.es' });
    await prisma.contact.update({ where: { id: contact.id }, data: { designation: 'Owner' } });
    const lead = await makeLead({
      companyId: company.id, contactId: contact.id, companyName: 'Hotel Sol', country: 'Spain', phone: '+34 600 111 222',
      assignedToId: owner.id, notes: '=HYPERLINK("http://evil")', outreachLanguage: 'es', importBatch: 'IMPORT-2026-11-20',
      createdById: creator.id, priority: 'High', nextFollowUp: new Date('2026-12-03T00:00:00Z'),
    });
    const archived = await makeLead({ companyName: 'Gone Co', archivedAt: new Date() });

    const res = await exportNow();
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers['content-type']).toContain('spreadsheetml');
    expect(res.headers['content-disposition']).toMatch(/^attachment; filename="leads-\d{4}-\d{2}-\d{2}\.xlsx"/);
    const ws = await sheetOf(res.rawPayload);
    const header = ws.getRow(1);
    expect(EXPORT_COLUMNS.map((_, i) => header.getCell(i + 1).value)).toEqual([
      // The Leads table's columns, in the owner's order…
      'Lead ID', 'Lead Name', 'Company Name', 'Language', 'Type', 'Source', 'Status', 'Country', 'Priority', 'Assigned to',
      'Next follow-up', 'Created by',
      // …then the columns only the file carries, in their earlier order.
      'Company ID', 'Website', 'City', 'Designation', 'Email', 'Phone', 'Industry', 'Notes',
    ]);
    expect(header.cellCount).toBe(20);
    expect(header.getCell(1).font?.bold).toBe(true);
    expect(ws.views[0]).toMatchObject({ state: 'frozen', ySplit: 1 });
    const rows = rowsByLead(ws);
    expect([...rows.keys()]).toEqual([lead.number]);
    expect(rows.has(archived.number)).toBe(false);
    const r = rows.get(lead.number)!;
    const cell = (k: (typeof EXPORT_COLUMNS)[number]) => r.getCell(colOf(k)).value;
    expect(cell('companyId')).toBe(company.number);
    expect(cell('website')).toBe('https://hotelsol.es'); // the company's, the lead has none
    expect(cell('city')).toBe('Madrid');
    expect(cell('contactName')).toBe('Ana García');
    expect(cell('designation')).toBe('Owner');
    expect(cell('email')).toBe('ana@hotelsol.es'); // the contact's
    expect(cell('phone')).toBe('+34 600 111 222');
    expect(cell('industry')).toBe('Hospitality');
    expect(cell('notes')).toBe('\'=HYPERLINK("http://evil")'); // guarded
    expect(cell('assignedTo')).toBe('Carlos Ruiz');
    expect(cell('language')).toBe('Spanish');
    expect(cell('source')).toBe('Import · IMPORT-2026-11-20');
    expect(cell('companyName')).toBe('Hotel Sol');
    expect(cell('country')).toBe('Spain');
    expect(cell('priority')).toBe('High');
    expect(cell('nextFollowUp')).toBe('2026-12-03');
    expect(cell('createdBy')).toBe('Lakshita Rao');

    // Archived shown in the list → exported too.
    const all = rowsByLead(await sheetOf((await exportNow('?archived=1')).rawPayload));
    expect(all.has(archived.number)).toBe(true);
  });

  it('follows the list\'s current filters and search; headers in the downloader\'s language', async () => {
    const a = await makeLead({ companyName: 'Alpha Freight', status: 'New' });
    const b = await makeLead({ companyName: 'Beta Foods', status: 'Contacted' });
    expect([...rowsByLead(await sheetOf((await exportNow('?q=alpha')).rawPayload)).keys()]).toEqual([a.number]);
    expect([...rowsByLead(await sheetOf((await exportNow('?status=Contacted')).rawPayload)).keys()]).toEqual([b.number]);
    await prisma.user.update({ where: { id: admin.id }, data: { language: 'es' } });
    const es = await sheetOf((await exportNow()).rawPayload);
    expect(es.getRow(1).getCell(1).value).toBe('ID del lead');
    expect(es.getRow(1).getCell(colOf('companyId')).value).toBe('ID de empresa');
    expect((es.getRow(1).values as unknown[]).slice(2, 13)).toEqual([
      'Nombre del lead', 'Nombre de la empresa', 'Idioma', 'Tipo', 'Fuente', 'Estado', 'País', 'Prioridad', 'Asignado a',
      'Próximo seguimiento', 'Creado por',
    ]);
    await prisma.user.update({ where: { id: admin.id }, data: { language: 'fr' } });
    const fr = await sheetOf((await exportNow()).rawPayload);
    expect((fr.getRow(1).values as unknown[]).slice(1, 13)).toEqual([
      'ID du lead', 'Nom du lead', 'Nom de l’entreprise', 'Langue', 'Type', 'Source', 'Statut', 'Pays', 'Priorité', 'Attribué à',
      'Prochaine relance', 'Créé par',
    ]);
  });

  it('sorted by Created by: by the creator\'s name, a lead with no creator last; Created by blank when there is none', async () => {
    const zoe = await makeUser({ name: 'Zoe Ward' });
    const anna = await makeUser({ name: 'Anna Bell' });
    const none = await makeLead({ createdById: null });
    const z = await makeLead({ createdById: zoe.id });
    const a = await makeLead({ createdById: anna.id });
    const order = async (dir: string) => [...rowsByLead(await sheetOf((await exportNow(`?sort=createdBy&dir=${dir}`)).rawPayload)).keys()];
    expect(await order('asc')).toEqual([a.number, z.number, none.number]);
    expect(await order('desc')).toEqual([z.number, a.number, none.number]);
    const rows = rowsByLead(await sheetOf((await exportNow('?sort=createdBy&dir=asc')).rawPayload));
    expect(rows.get(a.number)!.getCell(colOf('createdBy')).value).toBe('Anna Bell');
    expect(rows.get(none.number)!.getCell(colOf('createdBy')).value ?? '').toBe('');
  });

  it('Administrators and Managers only (import_leads); a Sales Representative gets 403', async () => {
    await makeLead();
    const manager = await makeUser({ role: 'MANAGER' });
    expect((await exportNow('', await signIn(app, manager))).statusCode).toBe(200);
    const rep = await makeUser({ role: 'SALES_REPRESENTATIVE' });
    expect((await exportNow('', await signIn(app, rep))).statusCode).toBe(403);
    const research = await makeUser({ role: 'DATA_RESEARCH_USER' });
    expect((await exportNow('', await signIn(app, research))).statusCode).toBe(403);
  });

  it('more than 20,000 leads: 400 too_many_rows with the count (narrow the filter)', async () => {
    await prisma.$executeRaw`
      INSERT INTO leads (company_name, country, lead_source, updated_at)
      SELECT 'Bulk ' || g, 'India', 'Manual Entry', now() FROM generate_series(1, 20001) AS g`;
    const res = await exportNow();
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: 'too_many_rows', total: 20001 });
    expect((await exportNow('?q=Bulk%2020001')).statusCode).toBe(200);
  }, 60_000);
});

describe('Import leads · the matcher knows Lead ID and Company ID', () => {
  it.each(['en', 'es', 'fr'] as Lang[])('%s headers', (lang) => {
    expect(matchHeader(importColumnLabel('leadId', lang))).toEqual({ target: 'leadId', strength: 'strong' });
    expect(matchHeader(importColumnLabel('companyId', lang))).toEqual({ target: 'companyId', strength: 'strong' });
    for (const k of ['status', 'assignedTo', 'language', 'leadType', 'source', 'leadPage'] as const) {
      expect(matchHeader(importColumnLabel(k, lang))?.target, k).toBe('ignore');
    }
    // The download's own header row (the Leads table's names first) is read back without a question.
    const header = EXPORT_COLUMNS.map((k) => exportColumnLabel(k, lang));
    const { map, questions } = classifyColumns(header, header.map(() => ['LD-1001']), []);
    expect(questions).toEqual([]);
    expect(map).toEqual([
      'leadId', 'contactName', 'companyName', 'ignore', 'ignore', 'ignore', 'ignore', 'country', 'ignore', 'ignore', 'ignore', 'ignore',
      'companyId', 'website', 'city', 'designation', 'email', 'phone', 'industry', 'notes',
    ]);
  });

  it('id cells in any form; normalised comparisons', () => {
    expect(leadNumberOf(' ld 1001 ')).toBe('LD-1001');
    expect(leadNumberOf('1001')).toBeNull();
    expect(companyNumberOf('co-42')).toBe('CO-0042');
    expect(sameValue('website', 'https://www.sol.es/', 'sol.es', [])).toBe(true);
    expect(sameValue('email', 'Ana@Sol.es', 'ana@sol.es ', [])).toBe(true);
    expect(sameValue('phone', '+34 600 111 222', '0034-600111222', [])).toBe(true);
    expect(sameValue('country', 'United Kingdom', 'UK', ['United Kingdom'])).toBe(true);
    expect(sameValue('contactName', 'Dr. Ana García', 'ana garcia', [])).toBe(true);
    expect(sameValue('city', 'Leeds', 'York', [])).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The round trip: export → fill blanks, change a value → upload → import → undo

let seq = 0;
/** Stages a workbook buffer into a new batch (as step 1 would) and returns the batch. */
async function stage(buf: Buffer, name = 'leads.xlsx') {
  seq += 1;
  const batch = await prisma.importBatch.create({
    data: { number: `IMPORT-2026-11-25-${seq + 300}`, language: 'en', leadType: 'Lead', status: 'Sorting', createdById: admin.id },
  });
  const file = await prisma.importFile.create({ data: { batchId: batch.id, name, ext: 'xlsx', size: buf.length, storagePath: '', status: 'Reading' } });
  const read = await readSpreadsheet(buf, 'xlsx');
  if (read.extract?.kind !== 'table') throw new Error('table expected');
  await stageTable(file.id, read.extract);
  return batch;
}
const runJob = () => runOnce({ types: ['import_commit'], handlers: { import_commit: importCommitHandler }, graph: fakeGraph() });
const rowsOf = (batchId: number) => prisma.importRow.findMany({ where: { batchId }, orderBy: { position: 'asc' } });

type World = { a: Company; b: Company; l1: Lead; l2: Lead; hidden: Lead; rep: User };
async function world(): Promise<World> {
  const rep = await makeUser({ role: 'SALES_REPRESENTATIVE', name: 'Rita Rep' });
  const other = await makeUser({ name: 'Otto Other' });
  const a = await makeCompany({ name: 'Acme Freight', country: 'United Kingdom' });
  const ana = await makeContact({ companyId: a.id, firstName: 'Ana', lastName: 'Smith', businessEmail: 'ana@acme.test' });
  const l1 = await makeLead({
    companyId: a.id, contactId: ana.id, companyName: 'Acme Freight', country: 'United Kingdom', businessEmail: 'ana@acme.test',
    phone: '+44 20 1234 5678', assignedToId: rep.id,
  });
  const b = await makeCompany({ name: 'Beta Retail', country: 'United Kingdom' });
  // A verified industry (release-4 golden rule): never touched.
  await prisma.company.update({ where: { id: b.id }, data: { industry: 'Retail', verifiedFields: { industry: true } } });
  const l2 = await makeLead({ companyId: b.id, companyName: 'Beta Retail', country: 'United Kingdom', assignedToId: rep.id });
  const hidden = await makeLead({ companyName: 'Other Co', country: 'United Kingdom', assignedToId: other.id });
  return { a, b, l1, l2, hidden, rep };
}

/** The export, edited as a person would: blanks filled, one value changed, an unknown and a mismatched id, a new row. */
async function editedExport(w: World): Promise<Buffer> {
  const ws0 = await sheetOf((await exportNow()).rawPayload);
  const rows = rowsByLead(ws0);
  const set = (lead: Lead, key: (typeof EXPORT_COLUMNS)[number], v: string) => { rows.get(lead.number)!.getCell(colOf(key)).value = v; };
  set(w.l1, 'website', 'acme.test'); // blank → lead + company (+ domain)
  set(w.l1, 'city', 'Leeds'); // blank → lead + company
  set(w.l1, 'designation', 'CEO'); // blank → contact
  set(w.l1, 'email', 'ANA@acme.test'); // the same, normalised → nothing
  set(w.l1, 'phone', '+44 20 9999 0000'); // differs → conflict
  set(w.l1, 'notes', 'Met at the expo'); // blank → lead
  set(w.l1, 'status', 'Won'); // read-only: ignored
  set(w.l2, 'industry', 'Logistics & Supply Chain'); // verified Retail → conflict
  set(w.l2, 'contactName', 'Bob Stone'); // the lead has none → a new contact
  set(w.l2, 'designation', 'Buyer');
  const ws = ws0;
  const add = (cells: Partial<Record<(typeof EXPORT_COLUMNS)[number], string>>) => {
    const row = ws.getRow(ws.rowCount + 1);
    for (const [k, v] of Object.entries(cells)) row.getCell(colOf(k as (typeof EXPORT_COLUMNS)[number])).value = v;
  };
  add({ leadId: 'LD-99999', companyName: 'Ghost Co', country: 'Spain' });
  add({ leadId: w.l1.number, companyId: w.b.number, companyName: 'Acme Freight', country: 'United Kingdom' });
  add({ companyName: 'New Co', country: 'United Kingdom', email: 'hi@newco.test', contactName: 'Nia New' });
  return Buffer.from(await ws.workbook.xlsx.writeBuffer());
}

describe('Import leads · update rows', () => {
  it('a row naming a new person: counted as a new lead in step 4 and on the batch, not as a conflict', async () => {
    const w = await world();
    const ws = await sheetOf((await exportNow()).rawPayload);
    const row = rowsByLead(ws).get(w.l1.number)!;
    row.getCell(colOf('contactName')).value = 'Maria Lopez';
    row.getCell(colOf('email')).value = 'maria@acme.test';
    const batch = await stage(Buffer.from(await ws.workbook.xlsx.writeBuffer()));

    const review = await get(`/api/imports/batches/${batch.id}/review?acceptHigh=0&noContactRows=import`);
    expect(review.statusCode, review.body).toBe(200);
    expect(review.json().updates).toMatchObject({ conflicts: 0, newLeads: 1 });

    const res = await post(`/api/imports/batches/${batch.id}/import`, { acceptHigh: false, noContactRows: 'import', notify: false });
    expect(res.statusCode, res.body).toBe(202);
    expect(await runJob()).toBe(true);
    expect(await prisma.lead.count({ where: { contact: { businessEmail: 'maria@acme.test' } } })).toBe(1);
    const detail = (await get(`/api/imports/batches/${batch.id}`)).json();
    expect(detail.counts).toMatchObject({ conflicts: 0, newLeads: 1 });
  });

  it('Undo removes the new person and their lead while untouched; keeps both once someone worked on the lead', async () => {
    const importNewPerson = async (lead: Lead, name: string, email: string) => {
      const ws = await sheetOf((await exportNow()).rawPayload);
      const row = rowsByLead(ws).get(lead.number)!;
      row.getCell(colOf('contactName')).value = name;
      row.getCell(colOf('email')).value = email;
      const batch = await stage(Buffer.from(await ws.workbook.xlsx.writeBuffer()));
      expect((await post(`/api/imports/batches/${batch.id}/import`, { acceptHigh: false, noContactRows: 'import', notify: false })).statusCode).toBe(202);
      expect(await runJob()).toBe(true);
      const made = await prisma.lead.findFirstOrThrow({ where: { contact: { businessEmail: email } }, include: { contact: true } });
      return { batch, made };
    };
    const w = await world();

    // Untouched: the preview lists the lead, Undo removes it and its person; the lead the row named stays as it was.
    const first = await importNewPerson(w.l1, 'Maria Lopez', 'maria@acme.test');
    const preview = (await get(`/api/imports/batches/${first.batch.id}/undo`)).json();
    expect(preview.remove).toMatchObject({ leads: [{ id: first.made.id, number: first.made.number }], contacts: 1 });
    expect((await post(`/api/imports/batches/${first.batch.id}/undo`, {})).statusCode).toBe(200);
    expect(await prisma.lead.count({ where: { id: first.made.id } })).toBe(0);
    expect(await prisma.contact.count({ where: { id: first.made.contactId! } })).toBe(0);
    expect(await prisma.lead.findUniqueOrThrow({ where: { id: w.l1.id } })).toMatchObject({ contactId: w.l1.contactId });

    // Worked on (status changed): the lead and its person stay, listed with the reason.
    const second = await importNewPerson(w.l1, 'Sam Reed', 'sam@acme.test');
    await prisma.lead.update({ where: { id: second.made.id }, data: { status: 'Contacted' } });
    const res = await post(`/api/imports/batches/${second.batch.id}/undo`, {});
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().remove).toMatchObject({ leads: [], contacts: 0 });
    expect(res.json().keep).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'lead', id: second.made.id, reason: 'status' }),
      expect.objectContaining({ kind: 'contact', id: second.made.contactId, reason: 'other_leads' }),
    ]));
    expect(await prisma.lead.count({ where: { id: second.made.id } })).toBe(1);
  });

  it('stages update rows, counts them in step 4, fills blanks only, reports conflicts, creates new rows normally', async () => {
    const w = await world();
    const batch = await stage(await editedExport(w));
    const rows = await rowsOf(batch.id);
    const byCompany = new Map(rows.map((r) => [`${(r.fields as Record<string, string>).leadId ?? ''}|${(r.fields as Record<string, string>).companyName}`, r]));
    expect(rows.map((r) => r.status)).toEqual(['Update', 'Update', 'Update', 'Missing details', 'Missing details', 'Ready']);
    const hiddenRow = byCompany.get(`${w.hidden.number}|Other Co`)!;
    expect(hiddenRow.status).toBe('Update'); // an Administrator sees every lead
    const ghost = byCompany.get('LD-99999|Ghost Co')!;
    expect(ghost.problems).toEqual([{ code: 'lead_not_found', level: 'missing', value: 'LD-99999' }]);
    expect(ghost.include).toBe(false);
    const mismatch = rows[4]!;
    expect(mismatch.problems).toEqual([{ code: 'company_mismatch', level: 'missing', value: w.b.number, crm: w.a.number }]);
    // The batch's tiles and filter count update rows.
    const list = (await get(`/api/imports/batches/${batch.id}/rows?filter=update`)).json();
    expect(list).toMatchObject({ total: 3, tiles: { update: 3 } });

    const review = await get(`/api/imports/batches/${batch.id}/review?acceptHigh=0&noContactRows=import`);
    expect(review.statusCode, review.body).toBe(200);
    // l1: website, city, designation, notes (4); l2: contact + designation (2); the hidden lead: nothing changed.
    expect(review.json()).toMatchObject({ willImport: 1, updates: { rows: 3, fields: 6, conflicts: 2, errors: 2, newLeads: 0 } });

    const before = await prisma.lead.findUniqueOrThrow({ where: { id: w.l1.id } });
    const res = await post(`/api/imports/batches/${batch.id}/import`, { acceptHigh: false, noContactRows: 'import', notify: false });
    expect(res.statusCode, res.body).toBe(202);
    expect(await runJob()).toBe(true);

    const l1 = await prisma.lead.findUniqueOrThrow({ where: { id: w.l1.id }, include: { contact: true, company: true } });
    expect(l1).toMatchObject({ website: 'https://acme.test', city: 'Leeds', notes: 'Met at the expo', status: before.status });
    expect(l1.phone).toBe('+44 20 1234 5678'); // NOT overwritten
    expect(l1.businessEmail).toBe('ana@acme.test');
    expect(l1.company).toMatchObject({ website: 'https://acme.test', domain: 'acme.test', city: 'Leeds' });
    expect(l1.contact).toMatchObject({ designation: 'CEO' });
    const b = await prisma.company.findUniqueOrThrow({ where: { id: w.b.id } });
    expect(b.industry).toBe('Retail'); // verified: never touched
    const l2 = await prisma.lead.findUniqueOrThrow({ where: { id: w.l2.id }, include: { contact: true } });
    expect(l2.contact).toMatchObject({ firstName: 'Bob', lastName: 'Stone', designation: 'Buyer', companyId: w.b.id });

    // Audited like a manual edit, by the importer, with the batch as the source.
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { entityType: 'lead', entityId: String(w.l1.id), action: 'update' } });
    expect(audit.userId).toBe(admin.id);
    expect(audit.after).toMatchObject({ website: 'https://acme.test', source: `Import · ${batch.number}` });
    expect(audit.before).toMatchObject({ website: null });

    // The export lists newest first: the hidden lead, l2, l1; then the rows added by hand.
    const after = await rowsOf(batch.id);
    expect(after.map((r) => r.outcome)).toEqual(['Updated', 'Updated', 'Updated', 'Error', 'Error', 'Imported']);
    expect(after[3]).toMatchObject({ outcomeCode: 'lead_not_found', leadId: null });
    const changesOf = (lead: Lead) => after.find((r) => r.leadId === lead.id && r.outcome === 'Updated')!.changes as unknown as RowChanges;
    expect(changesOf(w.l1).conflicts).toEqual([{ field: 'phone', crm: '+44 20 1234 5678', file: '+44 20 9999 0000' }]);
    expect(changesOf(w.l2).conflicts).toEqual([{ field: 'industry', crm: 'Retail', file: 'Logistics & Supply Chain' }]);
    expect(changesOf(w.hidden)).toEqual({ filled: [], conflicts: [], createdContact: null });
    // The new row became a new lead as usual; no lead was created for the unknown id.
    expect(await prisma.lead.count({ where: { companyName: 'New Co' } })).toBe(1);
    expect(await prisma.lead.count({ where: { companyName: 'Ghost Co' } })).toBe(0);

    const detail = (await get(`/api/imports/batches/${batch.id}`)).json();
    expect(detail).toMatchObject({ status: 'Imported', counts: { imported: 1, updated: 3, errors: 2, skipped: 0, conflicts: 2, newLeads: 0 } });
    const list2 = (await get('/api/imports/batches')).json();
    expect(list2.items[0]).toMatchObject({ importedCount: 1, updatedCount: 3 });

    // Rows to fix: the conflicts (amber, both values, the lead's page) and the id errors.
    const fix = await fixRows(batch.id);
    expect(fix.map((r) => [r.fields.leadId ?? r.fields.companyName, r.problems.map((p) => p.code)])).toEqual([
      [w.l2.number, ['update_conflict']], [w.l1.number, ['update_conflict']], ['LD-99999', ['lead_not_found']], [w.l1.number, ['company_mismatch']],
    ]);
    for (const [lang, text] of [
      ['en', 'Phone: CRM has +44 20 1234 5678, file has +44 20 9999 0000 — update on the lead page if correct'],
      ['es', 'Teléfono: el CRM tiene +44 20 1234 5678, el archivo tiene +44 20 9999 0000 — actualízalo en la página del lead si es correcto'],
      ['fr', 'Téléphone : le CRM a +44 20 1234 5678, le fichier a +44 20 9999 0000 — mettez à jour sur la page du lead si c’est correct'],
    ] as const) {
      const ws = await sheetOf(await rowsToFixWorkbook(batch.id, lang));
      const header = (ws.getRow(1).values as unknown[]).slice(1);
      const col = (key: string) => header.indexOf(importColumnLabel(key as never, lang)) + 1;
      const r = ws.getRow(3); // l2's conflict is row 2, l1's row 3
      expect(r.getCell(col('whatToFix')).value).toBe(text);
      expect(r.getCell(col('phone')).value).toBe('+44 20 9999 0000');
      expect((r.getCell(col('phone')).fill as ExcelJS.FillPattern).fgColor?.argb).toBe('FFFFF1E0');
      expect(r.getCell(col('leadId')).value).toBe(w.l1.number);
      expect(r.getCell(col('leadPage')).value).toMatchObject({ hyperlink: `http://localhost:5173/leads/${w.l1.id}` });
    }
  });

  it('a Lead ID the uploader cannot see is an error ("not yours"); Company ID only updates the company', async () => {
    const w = await world();
    const rep = authOf(w.rep);
    const hiddenCompany = await prisma.company.findUniqueOrThrow({ where: { id: w.hidden.companyId! } });
    const [visible, hidden, companyOnly, unknownCo, ownCompany] = await resolveTargets(prisma, rep, [
      { leadId: w.l1.number }, { leadId: w.hidden.number }, { companyId: hiddenCompany.number }, { companyId: 'CO-9999' }, { companyId: w.a.number },
    ]);
    expect(ownCompany).toMatchObject({ kind: 'update', leadId: null, companyId: w.a.id }); // a company with one of their leads
    expect(visible).toMatchObject({ kind: 'update', leadId: w.l1.id, companyId: w.a.id });
    expect(hidden).toEqual({ kind: 'error', code: 'lead_not_found', value: w.hidden.number });
    expect(companyOnly).toMatchObject({ kind: 'error', code: 'company_not_found' }); // a Sales Representative sees only theirs
    expect(unknownCo).toMatchObject({ kind: 'error', code: 'company_not_found' });
    const [asAdmin, foreign] = await resolveTargets(prisma, authOf(admin), [{ companyId: w.a.number }, { leadId: '4567', companyId: 'ACME-9' }]);
    expect(asAdmin).toMatchObject({ kind: 'update', leadId: null, companyId: w.a.id });
    // Another system's ids are not the CRM's: the row is an ordinary new row.
    expect(foreign).toBeNull();
  });

  it('planUpdate: verified empty field skipped (and reported); same value ignored; lead website wins over the company\'s', async () => {
    const w = await world();
    const company = await prisma.company.update({
      where: { id: w.a.id }, data: { website: 'https://acme.test', city: null, verifiedFields: { city: true } },
    });
    const lead = await prisma.lead.findUniqueOrThrow({ where: { id: w.l1.id } });
    const plan = planUpdate({ website: 'www.acme.test/', city: 'Leeds' }, { lead, company, contact: null }, { knownCountries: [], industries: [] });
    // The verified, empty company city is never filled: reported (M9).
    expect(plan.conflicts).toEqual([{ field: 'city', crm: '', file: 'Leeds', reason: 'verified' }]);
    // The lead's website is empty but the CRM shows the company's (the same): nothing; the city fills the lead only.
    expect(plan.fills).toEqual([{ entity: 'lead', field: 'city', value: 'Leeds', source: 'city' }]);
  });

  it('Undo reverts the blanks the batch filled (only while untouched) and removes the contact it created', async () => {
    const w = await world();
    const batch = await stage(await editedExport(w));
    expect((await post(`/api/imports/batches/${batch.id}/import`, { acceptHigh: false, noContactRows: 'import', notify: false })).statusCode).toBe(202);
    expect(await runJob()).toBe(true);
    // Someone changes the city on the lead page afterwards: that one stays.
    await prisma.lead.update({ where: { id: w.l1.id }, data: { city: 'York' } });

    const preview = await get(`/api/imports/batches/${batch.id}/undo`);
    expect(preview.statusCode, preview.body).toBe(200);
    // l1: website (lead, company), city (company; the lead's was changed), designation, notes; l2: the contact link.
    expect(preview.json().filled).toEqual({ revert: 6, keep: 1 });
    const res = await post(`/api/imports/batches/${batch.id}/undo`, {});
    expect(res.statusCode, res.body).toBe(200);

    const l1 = await prisma.lead.findUniqueOrThrow({ where: { id: w.l1.id }, include: { contact: true, company: true } });
    expect(l1).toMatchObject({ website: null, notes: null, city: 'York', phone: '+44 20 1234 5678' });
    expect(l1.company).toMatchObject({ website: null, domain: null, city: null });
    expect(l1.contact?.designation).toBeNull();
    const l2 = await prisma.lead.findUniqueOrThrow({ where: { id: w.l2.id } });
    expect(l2.contactId).toBeNull();
    expect(await prisma.contact.count({ where: { firstName: 'Bob', lastName: 'Stone' } })).toBe(0);
    // The existing leads stay; the new lead goes.
    expect(await prisma.lead.count({ where: { id: { in: [w.l1.id, w.l2.id] } } })).toBe(2);
    expect(await prisma.lead.count({ where: { companyName: 'New Co' } })).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Review round: another contact / company, value checks, verified-empty, bookkeeping columns on Undo, and the rest

const known = ['India', 'United Kingdom', 'Spain', 'United States'];
const industries = ['Retail', 'Logistics & Supply Chain'];

async function records(o: { contact?: boolean; companyOverrides?: Record<string, unknown> } = {}) {
  const company = await prisma.company.update({
    where: { id: (await makeCompany({ name: 'Acme Freight', country: 'United Kingdom' })).id },
    data: o.companyOverrides ?? {},
  });
  const contact = o.contact === false ? null : await makeContact({ companyId: company.id, firstName: 'John', lastName: 'Smith' });
  const lead = await makeLead({ companyId: company.id, contactId: contact?.id ?? null, companyName: 'Acme Freight', country: 'United Kingdom' });
  return { lead, company, contact };
}

describe('update rows · review round', () => {
  it('I1: a row naming another contact (Maria vs John) fills none of the contact\'s fields, on the contact or the lead', async () => {
    const r = await records();
    const plan = planUpdate(
      { contactName: 'Maria Lopez', phone: '+34 600 999 000', email: 'maria@x.es', designation: 'CEO', notes: 'Met at expo' },
      r, { knownCountries: known, industries },
    );
    expect(plan.fills).toEqual([{ entity: 'lead', field: 'notes', value: 'Met at expo', source: 'notes' }]);
    expect(plan.contact).toBeNull();
    expect(plan.conflicts).toEqual([
      { field: 'contactName', crm: 'John Smith', file: 'Maria Lopez' },
      { field: 'designation', crm: '', file: 'CEO', reason: 'contact' },
      { field: 'email', crm: '', file: 'maria@x.es', reason: 'contact' },
      { field: 'phone', crm: '', file: '+34 600 999 000', reason: 'contact' },
    ]);
    // The same person (other spelling) still fills.
    const same = planUpdate({ contactName: 'john  SMITH', designation: 'CEO' }, r, { knownCountries: known, industries });
    expect(same.fills).toEqual([{ entity: 'contact', field: 'designation', value: 'CEO', source: 'designation' }]);
  });

  it('R1: a row naming another company applies nothing at all and never creates or links a contact', async () => {
    const r = await records();
    const plan = planUpdate(
      { companyName: 'Other Corp SA', website: 'othercorp.com', city: 'Lima', country: 'Spain', industry: 'Retail', designation: 'Buyer' },
      r, { knownCountries: known, industries },
    );
    expect(plan.fills).toEqual([]);
    expect(plan.conflicts).toEqual([
      { field: 'companyName', crm: 'Acme Freight', file: 'Other Corp SA' },
      { field: 'website', crm: '', file: 'othercorp.com', reason: 'company' },
      { field: 'country', crm: '', file: 'Spain', reason: 'company' },
      { field: 'city', crm: '', file: 'Lima', reason: 'company' },
      { field: 'designation', crm: '', file: 'Buyer', reason: 'company' },
      { field: 'industry', crm: '', file: 'Retail', reason: 'company' },
    ]);
    // Reviewer probe 1: a shifted row with no contact name: email, phone and note are not applied either.
    const shifted = planUpdate(
      { companyName: 'Other Corp SA', email: 'info@othercorp.com', phone: '+51 1 555 0100', notes: 'call back' },
      r, { knownCountries: known, industries },
    );
    expect(shifted.fills).toEqual([]);
    expect(shifted.conflicts.map((c) => [c.field, c.reason ?? 'differs'])).toEqual([
      ['companyName', 'differs'], ['email', 'company'], ['phone', 'company'], ['notes', 'company'],
    ]);
    // Reviewer probe 2: the lead has no contact, the row names Maria at another company: no contact is created or linked.
    const noContact = await records({ contact: false });
    await makeContact({ companyId: noContact.company.id, firstName: 'Maria', lastName: 'Lopez' });
    const maria = planUpdate(
      { companyName: 'Other Corp SA', contactName: 'Maria Lopez', designation: 'CEO', phone: '+51 1 555 0100' },
      noContact, { knownCountries: known, industries, found: null },
    );
    expect(maria.contact).toBeNull();
    expect(maria.fills).toEqual([]);
    expect(maria.conflicts.map((c) => [c.field, c.reason ?? 'differs'])).toEqual([
      ['companyName', 'differs'], ['contactName', 'company'], ['designation', 'company'], ['phone', 'company'],
    ]);
  });

  it('an import update linking a person who already has a lead is reported for that row and links nothing', async () => {
    const r = await records({ contact: false });
    const maria = await makeContact({ companyId: r.company.id, firstName: 'Maria', lastName: 'Lopez', businessEmail: 'maria@acme.test' });
    const hers = await makeLead({ companyId: r.company.id, contactId: maria.id, companyName: 'Acme Freight', country: 'United Kingdom' });
    const fields = { leadId: r.lead.number, contactName: 'Maria Lopez', email: 'maria@acme.test', designation: 'CEO', notes: 'Met at expo' };
    const result = await prisma.$transaction((tx) => applyUpdate(tx, fields, 'IMPORT-2026-11-28-1', { user: authOf(admin), knownCountries: known }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.contactId).toBeNull();
    expect(result.changes.conflicts).toContainEqual({ field: 'contactName', crm: '', file: 'Maria Lopez', reason: 'person_has_lead' });
    expect(result.changes.filled).toEqual([{ entity: 'lead', id: r.lead.id, field: 'notes', value: 'Met at expo' }]);
    expect((await prisma.lead.findUniqueOrThrow({ where: { id: r.lead.id } })).contactId).toBeNull();
    expect(await prisma.lead.findMany({ where: { contactId: maria.id }, select: { id: true } })).toEqual([{ id: hers.id }]);
    expect(await prisma.contact.findUniqueOrThrow({ where: { id: maria.id } })).toMatchObject({ designation: null });
    // The step-4 preview says the same before the import.
    const [preview] = await previewUpdates(prisma, authOf(admin), [fields], known);
    expect(preview?.conflicts).toContainEqual({ field: 'contactName', crm: '', file: 'Maria Lopez', reason: 'person_has_lead' });
    const { whatToFix } = await import('../src/imports/exports');
    const { conflictProblems } = await import('../src/imports/updates');
    expect(whatToFix(conflictProblems([{ field: 'contactName', crm: '', file: 'Maria Lopez', reason: 'person_has_lead' }]), 'en'))
      .toBe('Contact: Maria Lopez not applied — this person already has their own lead');
  });

  describe('a row naming another person than the lead\'s (one lead per person)', () => {
    const run = (fields: Record<string, string>) =>
      prisma.$transaction((tx) => applyUpdate(tx, fields, 'IMPORT-2026-11-28-2', { user: authOf(admin), knownCountries: known }));

    it('(a) a new email: the person gets a contact and their own lead; the lead keeps its person; the preview says so', async () => {
      const r = await records();
      const owner = await makeUser({ name: 'Carlos Owner' });
      await prisma.lead.update({ where: { id: r.lead.id }, data: { assignedToId: owner.id } });
      const lead = await prisma.lead.findUniqueOrThrow({ where: { id: r.lead.id } });
      const fields = {
        leadId: lead.number, contactName: 'Maria Lopez', email: 'Maria@AcmeFreight.test', designation: 'CFO', phone: '+44 20 7000 1111',
        notes: 'Met at expo',
      };
      const [preview] = await previewUpdates(prisma, authOf(admin), [fields], known);
      expect(preview?.conflicts).toEqual([{ field: 'contactName', crm: 'John Smith', file: 'Maria Lopez', reason: 'new_lead' }, { field: 'notes', crm: '', file: 'Met at expo', reason: 'not_applied' }]);
      const { whatToFix } = await import('../src/imports/exports');
      const { conflictProblems } = await import('../src/imports/updates');
      expect(whatToFix(conflictProblems(preview!.conflicts.slice(0, 1)), 'en'))
        .toBe('Contact: Maria Lopez is not the lead’s contact — added as a new person with their own lead');

      const result = await run(fields);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const created = result.changes.createdLead!;
      expect(created).toEqual({ id: expect.any(Number), contactId: expect.any(Number), stamp: { lead: expect.any(String), contact: expect.any(String) } });
      expect(result.changes.filled).toEqual([]);
      const mine = await prisma.lead.findUniqueOrThrow({ where: { id: created.id }, include: { contact: true } });
      expect(mine).toMatchObject({
        companyId: r.company.id, contactId: created.contactId, assignedToId: owner.id, status: 'New', createdById: admin.id,
        businessEmail: 'maria@acmefreight.test',
      });
      expect(mine.contact).toMatchObject({ firstName: 'Maria', lastName: 'Lopez', designation: 'CFO', businessEmail: 'maria@acmefreight.test', phone: '+44 20 7000 1111' });
      // The lead is untouched: same person, no notes.
      expect(await prisma.lead.findUniqueOrThrow({ where: { id: lead.id } })).toMatchObject({ contactId: r.contact!.id, notes: null, updatedAt: lead.updatedAt });
      const audits = await prisma.auditLog.findMany({ where: { action: 'create', entityId: { in: [String(created.id), String(created.contactId)] } } });
      expect(audits.map((a) => [a.entityType, a.userId]).sort()).toEqual([['contact', admin.id], ['lead', admin.id]]);

      // (d) Running the same row again creates nothing: the email is known now, so the name is a plain conflict.
      const again = await run(fields);
      expect(again.ok && again.changes.createdLead).toBeFalsy();
      expect(again.ok && again.changes.conflicts[0]).toEqual({ field: 'contactName', crm: 'John Smith', file: 'Maria Lopez' });
      expect(await prisma.contact.count({ where: { businessEmail: 'maria@acmefreight.test' } })).toBe(1);
      expect(await prisma.lead.count({ where: { companyId: r.company.id } })).toBe(2);
    });

    it('(b) an email that belongs to another company\'s contact: differs, nothing created', async () => {
      const r = await records();
      await makeContact({ firstName: 'Maria', lastName: 'Lopez', businessEmail: 'maria@elsewhere.test' });
      const before = { contacts: await prisma.contact.count(), leads: await prisma.lead.count() };
      const result = await run({ leadId: r.lead.number, contactName: 'Maria Lopez', email: 'MARIA@elsewhere.test' });
      expect(result.ok && result.changes.createdLead).toBeFalsy();
      expect(result.ok && result.changes.conflicts[0]).toEqual({ field: 'contactName', crm: 'John Smith', file: 'Maria Lopez' });
      // A lead's business email counts too.
      await makeLead({ businessEmail: 'sam@leadonly.test' });
      const byLead = await run({ leadId: r.lead.number, contactName: 'Sam Lee', email: 'sam@leadonly.test' });
      expect(byLead.ok && byLead.changes.createdLead).toBeFalsy();
      expect({ contacts: await prisma.contact.count(), leads: await prisma.lead.count() }).toEqual({ ...before, leads: before.leads + 1 });
      expect((await prisma.lead.findUniqueOrThrow({ where: { id: r.lead.id } })).contactId).toBe(r.contact!.id);
    });

    it('(c) no email and another name: differs, nothing created', async () => {
      const r = await records();
      const [preview] = await previewUpdates(prisma, authOf(admin), [{ leadId: r.lead.number, contactName: 'Maria Lopez' }], known);
      expect(preview?.conflicts).toEqual([{ field: 'contactName', crm: 'John Smith', file: 'Maria Lopez' }]);
      const result = await run({ leadId: r.lead.number, contactName: 'Maria Lopez', designation: 'CEO' });
      expect(result.ok && result.changes.createdLead).toBeFalsy();
      expect(await prisma.contact.count({ where: { firstName: 'Maria' } })).toBe(0);
      expect(await prisma.lead.count({ where: { companyId: r.company.id } })).toBe(1);
    });
  });

  it('R2: What to fix lists every field not applied (Designation, Email and Phone of the Maria / John row)', async () => {
    const r = await records();
    const plan = planUpdate(
      { contactName: 'Maria Lopez', phone: '+34 600 999 000', email: 'maria@x.es', designation: 'CEO' },
      r, { knownCountries: known, industries },
    );
    const { whatToFix } = await import('../src/imports/exports');
    const { conflictProblems } = await import('../src/imports/updates');
    expect(whatToFix(conflictProblems(plan.conflicts), 'en').split('; ')).toEqual([
      'Contact: CRM has John Smith, file has Maria Lopez — update on the lead page if correct',
      'Designation: CEO not applied — the contact in the file is not the lead’s contact',
      'Email: maria@x.es not applied — the contact in the file is not the lead’s contact',
      'Phone: +34 600 999 000 not applied — the contact in the file is not the lead’s contact',
    ]);
    // "Add an email or phone" (stored for both cells) still reads once.
    expect(whatToFix([
      { code: 'contact_missing', field: 'email', level: 'missing' }, { code: 'contact_missing', field: 'phone', level: 'missing' },
    ], 'en')).toBe('Add an email or phone');
  });

  it('I3: an invalid email / website and an unknown country are not applied; a known country in another spelling is the same', async () => {
    const r = await records({ contact: false });
    const plan = planUpdate({ email: 'n/a', website: 'not a site', country: 'Atlantis', phone: '+44 20 1234 5678' }, r, { knownCountries: known, industries });
    expect(plan.fills).toEqual([{ entity: 'lead', field: 'phone', value: '+44 20 1234 5678', source: 'phone' }]);
    expect(plan.conflicts).toEqual([
      { field: 'website', crm: '', file: 'not a site', reason: 'invalid' },
      { field: 'country', crm: 'United Kingdom', file: 'Atlantis', reason: 'country' },
      { field: 'email', crm: '', file: 'n/a', reason: 'invalid' },
    ]);
    expect(planUpdate({ country: 'UK' }, r, { knownCountries: known, industries }).conflicts).toEqual([]);
    // A blank country is filled with the CRM's own spelling.
    const blank = await records({ contact: false });
    await prisma.lead.update({ where: { id: blank.lead.id }, data: { country: '' } });
    await prisma.company.update({ where: { id: blank.company.id }, data: { country: '' } });
    const fresh = { lead: await prisma.lead.findUniqueOrThrow({ where: { id: blank.lead.id } }), company: await prisma.company.findUniqueOrThrow({ where: { id: blank.company.id } }), contact: null };
    expect(planUpdate({ country: 'uk' }, fresh, { knownCountries: known, industries }).fills.map((p) => [p.entity, p.value]))
      .toEqual([['lead', 'United Kingdom'], ['company', 'United Kingdom']]);
    // Step 2 shows the same checks on an Update row (amber), the row stays an Update.
    const { evaluateRow } = await import('../src/imports/stage');
    const ev = evaluateRow({ leadId: 'LD-1', email: 'n/a', website: 'not a site', country: 'Atlantis' }, {
      knownCountries: known, match: null, notALead: false,
      update: { kind: 'update', leadId: 1, leadNumber: 'LD-1', companyId: null, companyNumber: null },
    });
    expect(ev.status).toBe('Update');
    expect(ev.problems.map((p) => [p.code, p.level])).toEqual([
      ['email_invalid', 'questionable'], ['website_invalid', 'questionable'], ['country_unknown', 'questionable'],
    ]);
  });

  it('M9 verified but empty, M8 Company ID rows, M5 long notes, M7 a lead with no company', async () => {
    const r = await records({ contact: false, companyOverrides: { verifiedFields: { city: true } } });
    const plan = planUpdate({ city: 'Leeds' }, r, { knownCountries: known, industries });
    expect(plan.fills).toEqual([{ entity: 'lead', field: 'city', value: 'Leeds', source: 'city' }]);
    expect(plan.conflicts).toEqual([{ field: 'city', crm: '', file: 'Leeds', reason: 'verified' }]);

    const companyOnly = planUpdate({ city: 'Leeds', email: 'a@b.test', contactName: 'Ann Lee', notes: 'x' },
      { lead: null, company: r.company, contact: null }, { knownCountries: known, industries });
    expect(companyOnly.conflicts.map((c) => [c.field, c.reason])).toEqual([['contactName', 'ignored'], ['email', 'ignored'], ['notes', 'ignored'], ['city', 'verified']]);

    const long = 'n'.repeat(600);
    await prisma.lead.update({ where: { id: r.lead.id }, data: { notes: long } });
    const withNote = { ...r, lead: await prisma.lead.findUniqueOrThrow({ where: { id: r.lead.id } }) };
    expect(planUpdate({ notes: long.slice(0, 500) }, withNote, { knownCountries: known, industries }).conflicts).toEqual([]);

    const orphan = await makeLead({ companyId: null, companyName: 'Solo Ltd', country: 'India' });
    const [t] = await resolveTargets(prisma, authOf(admin), [{ leadId: orphan.number }]);
    expect(t).toMatchObject({ kind: 'update', leadId: orphan.id, companyId: null });
    const p = planUpdate({ city: 'Pune', industry: 'Retail', contactName: 'Ravi K' }, { lead: orphan, company: null, contact: null }, { knownCountries: known, industries });
    expect(p.fills).toEqual([{ entity: 'lead', field: 'city', value: 'Pune', source: 'city' }]);
    expect(p.conflicts.map((c) => [c.field, c.reason])).toEqual([['contactName', 'not_applied'], ['industry', 'not_applied']]);
  });

  it('M13 archived leads are not targets; en / em dashes in ids; M4 a Lead ID twice is counted as the import does', async () => {
    const r = await records({ contact: false });
    const archived = await makeLead({ companyName: 'Old Co', archivedAt: new Date() });
    const [a, dash] = await resolveTargets(prisma, authOf(admin), [{ leadId: archived.number }, { leadId: r.lead.number.replace('-', '–') }]);
    expect(a).toEqual({ kind: 'error', code: 'lead_archived', value: archived.number });
    expect(dash).toMatchObject({ kind: 'update', leadId: r.lead.id });
    expect(companyNumberOf('CO—42')).toBe('CO-0042');

    const { previewUpdates } = await import('../src/imports/updates');
    const previews = await previewUpdates(prisma, authOf(admin), [{ leadId: r.lead.number, city: 'Leeds' }, { leadId: r.lead.number, city: 'York' }], known);
    expect(previews.map((p) => p?.fields)).toEqual([1, 0]);
    expect(previews[1]!.conflicts).toEqual([{ field: 'city', crm: 'Leeds', file: 'York' }]);
  });

  it('M3: a row with an id error is never researched nor ticked by Include all', async () => {
    seq += 1;
    const batch = await prisma.importBatch.create({
      data: { number: `IMPORT-2026-11-25-${seq + 300}`, language: 'en', leadType: 'Lead', status: 'Sorting', createdById: admin.id },
    });
    const file = await prisma.importFile.create({ data: { batchId: batch.id, name: 'x.xlsx', ext: 'xlsx', size: 1, storagePath: '', status: 'Read' } });
    const row = await prisma.importRow.create({
      data: {
        batchId: batch.id, fileId: file.id, position: 1, originKind: 'row', originN: 2, fields: { leadId: 'LD-99999', companyName: 'Ghost Co' },
        status: 'Missing details', include: false, problems: [{ code: 'lead_not_found', level: 'missing', value: 'LD-99999' }],
      },
    });
    expect((await post(`/api/imports/batches/${batch.id}/include`, { filter: 'missing', include: true })).json()).toEqual({ changed: 0 });
    await prisma.importRow.update({ where: { id: row.id }, data: { include: true } });
    const { startBatchResearch } = await import('../src/imports/research');
    expect(await startBatchResearch(batch.id)).toEqual({ total: 0 });
    expect((await prisma.importRow.findUniqueOrThrow({ where: { id: row.id } })).researchStatus).toBeNull();
  });

  it('I2 / M15: Undo puts domain and phoneNormalised back only with their website / phone, and a required column back to \'\'', async () => {
    const r = await records();
    await prisma.lead.update({ where: { id: r.lead.id }, data: { country: '' } });
    await prisma.company.update({ where: { id: r.company.id }, data: { country: '' } });
    seq += 1;
    const batch = await prisma.importBatch.create({
      data: { number: `IMPORT-2026-11-25-${seq + 300}`, language: 'en', leadType: 'Lead', status: 'Waiting for review', createdById: admin.id },
    });
    const file = await prisma.importFile.create({ data: { batchId: batch.id, name: 'x.xlsx', ext: 'xlsx', size: 1, storagePath: '', status: 'Read' } });
    await prisma.importRow.create({
      data: {
        batchId: batch.id, fileId: file.id, position: 1, originKind: 'row', originN: 2, status: 'Update', include: true, matchedCompanyId: r.company.id,
        fields: { leadId: r.lead.number, companyName: 'Acme Freight', website: 'hotelsol.es', phone: '+34 600 111 222', country: 'India' },
      },
    });
    expect((await post(`/api/imports/batches/${batch.id}/import`, { acceptHigh: false, noContactRows: 'import', notify: false })).statusCode).toBe(202);
    expect(await runJob()).toBe(true);
    const filled = await prisma.company.findUniqueOrThrow({ where: { id: r.company.id } });
    expect(filled).toMatchObject({ website: 'https://hotelsol.es', domain: 'hotelsol.es', country: 'India' });
    expect(await prisma.contact.findUniqueOrThrow({ where: { id: r.contact!.id } })).toMatchObject({ phone: '+34 600 111 222', phoneNormalised: '34600111222'.slice(-10) });
    // A person edits the website and the phone afterwards: both stay, with their domain / normalised phone.
    await prisma.company.update({ where: { id: r.company.id }, data: { website: 'https://www.hotelsol.es/' } });
    await prisma.contact.update({ where: { id: r.contact!.id }, data: { phone: '+34600111222' } });
    const res = await post(`/api/imports/batches/${batch.id}/undo`, {});
    expect(res.statusCode, res.body).toBe(200);
    expect(await prisma.company.findUniqueOrThrow({ where: { id: r.company.id } })).toMatchObject({ website: 'https://www.hotelsol.es/', domain: 'hotelsol.es', country: '' });
    expect(await prisma.contact.findUniqueOrThrow({ where: { id: r.contact!.id } })).toMatchObject({ phone: '+34600111222', phoneNormalised: '4600111222' });
    expect(await prisma.lead.findUniqueOrThrow({ where: { id: r.lead.id } })).toMatchObject({ website: null, phone: null, country: '' });
  });
});
