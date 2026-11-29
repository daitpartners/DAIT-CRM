import type { FastifyInstance } from 'fastify';
import type { Lead, User } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../src/db';
import { buildApp } from '../src/app';
import { todayIn } from '../src/leads/dates';
import { standInFollowUps } from '../src/leads/service';
import { mailUser } from '../src/mail/match';
import { sendBlock } from '../src/mailer/rules';
import { resetDb, seedLookups } from './helpers';
import { makeCompany, makeContact, makeLead, makeUser, signIn } from './factory';

let app: FastifyInstance;
beforeAll(async () => {
  process.env.TEST_LOGIN = '1';
  app = await buildApp();
});
afterAll(() => app.close());
beforeEach(async () => {
  await resetDb();
  await seedLookups();
});

const req = (method: 'GET' | 'POST' | 'PATCH', url: string, cookie?: string, payload?: unknown) =>
  app.inject({ method, url, payload: payload as object, headers: cookie ? { cookie } : {} });

type RoleKey = 'ADMINISTRATOR' | 'MANAGER' | 'SALES_REPRESENTATIVE' | 'DATA_RESEARCH_USER';
async function as(role: RoleKey, timezone?: string): Promise<{ user: User; cookie: string }> {
  let user = await makeUser({ role });
  if (timezone) user = await prisma.user.update({ where: { id: user.id }, data: { timezone } });
  return { user, cookie: await signIn(app, user) };
}

const day = (s: string) => new Date(`${s}T00:00:00Z`);
const shift = (s: string, days: number) => new Date(day(s).getTime() + days * 86_400_000).toISOString().slice(0, 10);
const stamp = (l: Lead) => l.updatedAt.toISOString();
const reload = (id: number) => prisma.lead.findUniqueOrThrow({ where: { id } });
const followUp = (leadId: number, assignedToId: number, due: string) =>
  prisma.task.create({ data: { leadId, assignedToId, title: 'Follow up', dueDate: day(due), origin: 'follow_up' } });

describe('leads API', () => {
  it('401 when signed out', async () => {
    expect((await req('GET', '/api/leads')).statusCode).toBe(401);
    expect((await req('POST', '/api/leads', undefined, { companyName: 'X', country: 'India', leadSource: 'Manual Entry' })).statusCode).toBe(401);
    expect((await req('GET', '/api/leads/1')).statusCode).toBe(401);
    expect((await req('POST', '/api/leads/bulk', undefined, { ids: [1], action: 'archive' })).statusCode).toBe(401);
  });

  it('creates a lead with LD- number, links company on domain and audits', async () => {
    const admin = await as('ADMINISTRATOR');
    const acme = await makeCompany({ name: 'Acme', website: 'https://acme.co.uk', country: 'United Kingdom' });
    const res = await req('POST', '/api/leads', admin.cookie, {
      companyName: 'Acme Holdings', website: 'https://www.acme.co.uk/contact', country: 'United Kingdom', leadSource: 'Manual Entry',
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.number).toMatch(/^LD-\d{4,}$/);
    expect(body).toMatchObject({ companyId: acme.id, company: { id: acme.id }, status: 'New', leadType: 'Lead', createdBy: { id: admin.user.id } });
    const log = await prisma.auditLog.findFirstOrThrow({ where: { entityType: 'lead', action: 'create' } });
    expect(log).toMatchObject({ entityId: String(body.id), userId: admin.user.id });
    expect(await prisma.auditLog.count({ where: { entityType: 'company' } })).toBe(0);

    // No match: a new company is created and audited too.
    const fresh = await req('POST', '/api/leads', admin.cookie, { companyName: 'Brand New Ltd', country: 'India', leadSource: 'Manual Entry' });
    expect(fresh.statusCode).toBe(201);
    const companyId = fresh.json().companyId as number;
    expect(companyId).not.toBe(acme.id);
    const companyLog = await prisma.auditLog.findFirstOrThrow({ where: { entityType: 'company', action: 'create' } });
    expect(companyLog.entityId).toBe(String(companyId));

    // Assignee rules: a rep may assign only to self.
    const rep = await as('SALES_REPRESENTATIVE');
    const other = await makeUser();
    const refused = await req('POST', '/api/leads', rep.cookie, { companyName: 'Other Co', country: 'India', leadSource: 'Manual Entry', assignedToId: other.id });
    expect(refused.statusCode).toBe(400);
    expect(refused.json()).toEqual({ error: 'cannot_assign_hidden' });
    const self = await req('POST', '/api/leads', rep.cookie, { companyName: 'Self Co', country: 'India', leadSource: 'Manual Entry', assignedToId: rep.user.id });
    expect(self.statusCode).toBe(201);
    expect(self.json().assignedTo).toEqual({ id: rep.user.id, name: rep.user.name });
    const inactive = await makeUser({ isActive: false });
    const gone = await req('POST', '/api/leads', admin.cookie, { companyName: 'Gone Co', country: 'India', leadSource: 'Manual Entry', assignedToId: inactive.id });
    expect(gone.json()).toEqual({ error: 'cannot_assign_hidden' });
  });

  it('rep sees unassigned and own only', async () => {
    const rep = await as('SALES_REPRESENTATIVE');
    const otherRep = await makeUser();
    const mine = await makeLead({ assignedToId: rep.user.id });
    const theirs = await makeLead({ assignedToId: otherRep.id });
    const open = await makeLead();
    const list = await req('GET', '/api/leads', rep.cookie);
    expect(list.statusCode).toBe(200);
    expect(list.json().total).toBe(2);
    expect(list.json().items.map((i: { id: number }) => i.id).sort()).toEqual([mine.id, open.id].sort());
    expect(list.json().counts.all).toBe(2);
    expect((await req('GET', `/api/leads/${theirs.id}`, rep.cookie)).statusCode).toBe(404);
    expect((await req('GET', `/api/leads/${mine.id}`, rep.cookie)).statusCode).toBe(200);
    const patch = await req('PATCH', `/api/leads/${theirs.id}`, rep.cookie, { notes: 'x', updatedAt: stamp(theirs) });
    expect(patch.statusCode).toBe(404);
  });

  it('data research user sees prospects and own leads', async () => {
    const dru = await as('DATA_RESEARCH_USER');
    const other = await makeUser();
    const prospect = await makeLead({ leadType: 'Prospect', assignedToId: other.id });
    const own = await makeLead({ assignedToId: dru.user.id });
    await makeLead({ assignedToId: other.id });
    await makeLead();
    const list = (await req('GET', '/api/leads', dru.cookie)).json();
    expect(list.total).toBe(2);
    expect(list.items.map((i: { id: number }) => i.id).sort()).toEqual([prospect.id, own.id].sort());
  });

  it('list tabs and tiles count correctly', async () => {
    const mgr = await as('MANAGER', 'Europe/London');
    const other = await makeUser();
    const today = todayIn('Europe/London');
    const contact = await makeContact({ firstName: 'Zelda', lastName: 'Quixote' });
    const web = await makeLead({ leadSource: 'Website Contact Form', companyId: contact.companyId, contactId: contact.id });
    const prospect = await makeLead({ leadType: 'Prospect', assignedToId: mgr.user.id });
    const old = await makeLead({ assignedToId: mgr.user.id, createdAt: new Date(Date.now() - 10 * 86_400_000), nextFollowUp: day(shift(today, -1)) });
    await followUp(old.id, mgr.user.id, shift(today, -1));
    const due = await makeLead({ assignedToId: other.id, nextFollowUp: day(today) });
    await followUp(due.id, other.id, today);
    await makeLead({ archivedAt: new Date() });

    const res = await req('GET', '/api/leads', mgr.cookie);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({ total: 4, page: 1, pageSize: 25 });
    expect(body.counts).toEqual({ all: 4, leads: 3, prospects: 1, mine: 2, overdue: 1, unassigned: 1 });
    expect(body.tiles).toEqual({ newThisWeek: 3, newThisWeekFromWebsite: 1, followUpsDueToday: 1, overdue: 1, unassigned: 1, unassignedProspects: 0 });
    // Newest first by default.
    expect(body.items[0].id).toBe(due.id);

    const ids = async (qs: string) => (await req('GET', `/api/leads?${qs}`, mgr.cookie)).json().items.map((i: { id: number }) => i.id);
    expect(await ids('tab=overdue')).toEqual([old.id]);
    expect(await ids('tab=prospects')).toEqual([prospect.id]);
    expect(await ids('tab=unassigned')).toEqual([web.id]);
    expect((await ids('tab=mine')).sort()).toEqual([prospect.id, old.id].sort());
    expect(await ids('q=quixote')).toEqual([web.id]);
    expect(await ids(`q=${encodeURIComponent(due.number.toLowerCase())}`)).toEqual([due.id]);
    expect(await ids(`assignedTo=${other.id}`)).toEqual([due.id]);
    expect((await ids('archived=1')).length).toBe(5);
    // open=1 leaves out closed leads (and archived ones, as every live list).
    const won = await makeLead({ status: 'Won', assignedToId: other.id });
    expect(await ids('open=1')).not.toContain(won.id);
    expect((await ids('open=1')).length).toBe(4);
    expect(await ids('')).toContain(won.id);

    // A rep sees only own + unassigned in tiles too, and may not ask for archived leads.
    const rep = await as('SALES_REPRESENTATIVE');
    // A stray follow-up task of the rep's on a lead they cannot see is not counted.
    await followUp(due.id, rep.user.id, today);
    const repBody = (await req('GET', '/api/leads', rep.cookie)).json();
    expect(repBody.counts).toEqual({ all: 1, leads: 1, prospects: 0, mine: 0, overdue: 0, unassigned: 1 });
    expect(repBody.tiles).toEqual({ newThisWeek: 1, newThisWeekFromWebsite: 1, followUpsDueToday: 0, overdue: 0, unassigned: 1, unassignedProspects: 0 });
    // The Unassigned tile splits its count into prospects and leads (review #08: no fixed "mostly CSV" sentence).
    await makeLead({ leadType: 'Prospect' });
    expect((await req('GET', '/api/leads', mgr.cookie)).json().tiles).toMatchObject({ unassigned: 2, unassignedProspects: 1 });
    expect((await req('GET', '/api/leads?archived=1', rep.cookie)).statusCode).toBe(403);
  });

  it('a batch number in the search is an exact import batch match (case-insensitive)', async () => {
    const mgr = await as('MANAGER');
    const first = await makeLead({ importBatch: 'IMPORT-2026-11-24', companyName: 'Batch One Co' });
    const second = await makeLead({ importBatch: 'IMPORT-2026-11-24-2', companyName: 'Batch Two Co' });
    // A lead whose name happens to contain the number is not part of the batch.
    await makeLead({ companyName: 'IMPORT-2026-11-24 Trading' });
    const ids = async (q: string) => (await req('GET', `/api/leads?q=${encodeURIComponent(q)}`, mgr.cookie)).json().items.map((i: { id: number }) => i.id);
    expect(await ids('IMPORT-2026-11-24')).toEqual([first.id]);
    expect(await ids('import-2026-11-24-2')).toEqual([second.id]);
  });

  it('an email follow-up task standing in for the lead follow-up counts in Overdue and the follow-up tiles, once', async () => {
    const mgr = await as('MANAGER', 'Europe/London');
    const today = todayIn('Europe/London');
    const email = (leadId: number, due: string, extra: { isDone?: boolean } = {}) =>
      prisma.task.create({ data: { leadId, assignedToId: mgr.user.id, title: 'Follow up: Proposal', dueDate: day(due), origin: 'email_follow_up', ...extra } });
    // Overdue: two same-day email tasks on one lead still count once (lead and tile).
    const late = await makeLead({ assignedToId: mgr.user.id, nextFollowUp: day(shift(today, -2)) });
    await email(late.id, shift(today, -2));
    await email(late.id, shift(today, -2));
    // Due today: a stand-in on today.
    const due = await makeLead({ assignedToId: mgr.user.id, nextFollowUp: day(today) });
    await email(due.id, today);
    // Not stand-ins: an overdue email task on another day than the lead's date, and a done one.
    const other = await makeLead({ assignedToId: mgr.user.id, nextFollowUp: day(shift(today, 3)) });
    await email(other.id, shift(today, -1));
    const ticked = await makeLead({ assignedToId: mgr.user.id, nextFollowUp: day(shift(today, -1)) });
    await email(ticked.id, shift(today, -1), { isDone: true });
    // A lead with its own overdue follow-up task and a same-day email task: counted once, by its follow-up task.
    const both = await makeLead({ assignedToId: mgr.user.id, nextFollowUp: day(shift(today, -3)) });
    await followUp(both.id, mgr.user.id, shift(today, -3));
    await email(both.id, shift(today, -3));

    const body = (await req('GET', '/api/leads', mgr.cookie)).json();
    expect(body.counts.overdue).toBe(2);
    expect(body.tiles).toMatchObject({ followUpsDueToday: 1, overdue: 2 });
    const ids = (await req('GET', '/api/leads?tab=overdue', mgr.cookie)).json().items.map((i: { id: number }) => i.id);
    expect(ids.sort()).toEqual([late.id, both.id].sort());
    // A closed lead is not overdue.
    await prisma.lead.update({ where: { id: late.id }, data: { status: 'Lost' } });
    expect((await req('GET', '/api/leads', mgr.cookie)).json()).toMatchObject({ counts: { overdue: 1 }, tiles: { overdue: 1 } });
  });

  it('standInFollowUps finds the same stand-ins whatever the database session time zone', async () => {
    const mgr = await as('MANAGER', 'Europe/London');
    const today = todayIn('Europe/London');
    const email = (leadId: number, due: string) =>
      prisma.task.create({ data: { leadId, assignedToId: mgr.user.id, title: 'Follow up: Proposal', dueDate: day(due), origin: 'email_follow_up' } });
    const dueToday = await makeLead({ assignedToId: mgr.user.id, nextFollowUp: day(today) });
    await email(dueToday.id, today);
    const late = await makeLead({ assignedToId: mgr.user.id, nextFollowUp: day(shift(today, -1)) });
    await email(late.id, shift(today, -1));
    const tomorrow = await makeLead({ assignedToId: mgr.user.id, nextFollowUp: day(shift(today, 1)) });
    await email(tomorrow.id, shift(today, 1));

    const leadsIn = (zone: string) => prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL TIME ZONE '${zone}'`);
      return (await standInFollowUps(tx, today)).map((r) => r.leadId).sort((a, b) => a - b);
    });
    const expected = [dueToday.id, late.id].sort((a, b) => a - b);
    expect(await leadsIn('UTC')).toEqual(expected);
    expect(await leadsIn('America/Los_Angeles')).toEqual(expected);
    expect(await leadsIn('Asia/Kolkata')).toEqual(expected);
    expect(await leadsIn('Pacific/Kiritimati')).toEqual(expected);
  });

  it('overdue tab uses the user\'s timezone', async () => {
    const east = await as('MANAGER', 'Pacific/Kiritimati');
    const west = await as('MANAGER', 'Pacific/Pago_Pago');
    const lead = await makeLead({ assignedToId: east.user.id });
    // Yesterday in UTC+14 is today or tomorrow in UTC-11.
    await followUp(lead.id, east.user.id, shift(todayIn('Pacific/Kiritimati'), -1));
    expect((await req('GET', '/api/leads?tab=overdue', east.cookie)).json().total).toBe(1);
    expect((await req('GET', '/api/leads?tab=overdue', west.cookie)).json().total).toBe(0);
    expect((await req('GET', '/api/leads', west.cookie)).json().counts.overdue).toBe(0);
  });

  it('status change to Won via route flags client', async () => {
    const rep = await as('SALES_REPRESENTATIVE');
    const company = await makeCompany();
    const lead = await makeLead({ companyId: company.id, assignedToId: rep.user.id, status: 'Contacted' });
    const lost = await req('POST', `/api/leads/${lead.id}/status`, rep.cookie, { status: 'Lost', updatedAt: stamp(lead) });
    expect(lost.statusCode).toBe(400);
    expect(lost.json()).toEqual({ error: 'reason_required' });
    const bad = await req('POST', `/api/leads/${lead.id}/status`, rep.cookie, { status: 'Bogus', updatedAt: stamp(lead) });
    expect(bad.json()).toEqual({ error: 'invalid_status' });
    const res = await req('POST', `/api/leads/${lead.id}/status`, rep.cookie, { status: 'Won', updatedAt: stamp(lead) });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'Won', convertedTo: 'client', company: { isClient: true } });
    expect((await prisma.company.findUniqueOrThrow({ where: { id: company.id } })).isClient).toBe(true);
    const log = await prisma.auditLog.findFirstOrThrow({ where: { entityType: 'lead', entityId: String(lead.id), action: 'update' } });
    expect(log.after).toMatchObject({ status: 'Won' });
  });

  it('log call with status and follow-up in one go', async () => {
    const rep = await as('SALES_REPRESENTATIVE');
    const lead = await makeLead({ assignedToId: rep.user.id });
    const tomorrow = shift(todayIn(rep.user.timezone), 1);
    const res = await req('POST', `/api/leads/${lead.id}/log-call`, rep.cookie, {
      outcome: 'Connected', minutes: 5, body: 'Spoke to the owner', statusAfter: 'Interested', nextFollowUp: tomorrow, updatedAt: stamp(lead),
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'Interested', nextFollowUp: tomorrow });
    const call = await prisma.leadActivity.findFirstOrThrow({ where: { leadId: lead.id, activityType: 'call' } });
    expect(call).toMatchObject({ title: 'Call · Connected', body: '5 min · Spoke to the owner', byUserId: rep.user.id });
    const st = await prisma.leadActivity.findFirstOrThrow({ where: { leadId: lead.id, activityType: 'status' } });
    expect(st).toMatchObject({ statusTo: 'Interested', body: 'Log call' });
    const tasks = await prisma.task.findMany({ where: { leadId: lead.id, isDone: false } });
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ origin: 'follow_up', assignedToId: rep.user.id, dueDate: day(tomorrow) });
    expect(await prisma.auditLog.count({ where: { entityType: 'lead', entityId: String(lead.id) } })).toBe(1);

    const detail = (await req('GET', `/api/leads/${lead.id}`, rep.cookie)).json();
    expect(detail.activityTotal).toBe(2);
    expect(detail.activities[0].activityType).toBe('status');
    expect(detail.tasks).toHaveLength(1);
    expect(detail.assignments).toEqual([]);
  });

  it('switch contact refuses contact of another company', async () => {
    const rep = await as('SALES_REPRESENTATIVE');
    const company = await makeCompany();
    const elsewhere = await makeContact();
    const retired = await makeContact({ companyId: company.id });
    await prisma.contact.update({ where: { id: retired.id }, data: { isActive: false } });
    const good = await makeContact({ companyId: company.id, firstName: 'Ada', lastName: 'Lovelace' });
    const lead = await makeLead({ companyId: company.id, assignedToId: rep.user.id });
    const url = `/api/leads/${lead.id}/contact`;
    expect((await req('POST', url, rep.cookie, { contactId: elsewhere.id, updatedAt: stamp(lead) })).statusCode).toBe(400);
    expect((await req('POST', url, rep.cookie, { contactId: retired.id, updatedAt: stamp(lead) })).statusCode).toBe(400);
    const res = await req('POST', url, rep.cookie, { contactId: good.id, updatedAt: stamp(lead) });
    expect(res.statusCode).toBe(200);
    expect(res.json().contact).toMatchObject({ id: good.id, name: 'Ada Lovelace' });
    const act = await prisma.leadActivity.findFirstOrThrow({ where: { leadId: lead.id } });
    expect(act).toMatchObject({ activityType: 'assign', title: 'Contact switched to Ada Lovelace' });
  });

  it('Switch contact refuses a person who already has a lead', async () => {
    const rep = await as('SALES_REPRESENTATIVE');
    const company = await makeCompany();
    const taken = await makeContact({ companyId: company.id, firstName: 'Elaine' });
    await makeLead({ companyId: company.id, contactId: taken.id });
    const free = await makeContact({ companyId: company.id, firstName: 'Nicole' });
    const current = await makeContact({ companyId: company.id, firstName: 'Amanda' });
    const lead = await makeLead({ companyId: company.id, contactId: current.id, assignedToId: rep.user.id });
    const url = `/api/leads/${lead.id}/contact`;
    const refused = await req('POST', url, rep.cookie, { contactId: taken.id, updatedAt: stamp(lead) });
    expect(refused.statusCode).toBe(422);
    expect(refused.json()).toMatchObject({ error: 'validation', issues: [{ path: ['contactId'], message: 'This person already has a lead' }] });
    expect((await reload(lead.id)).contactId).toBe(current.id);
    // Choosing the lead's own person again is not a refusal.
    expect((await req('POST', url, rep.cookie, { contactId: current.id, updatedAt: stamp(await reload(lead.id)) })).statusCode).toBe(200);

    // The picker lists only people without a lead, or this lead's own person.
    const list = await req('GET', `/api/contacts?companyId=${company.id}&freeForLead=${lead.id}`, rep.cookie);
    expect(list.statusCode).toBe(200);
    expect(list.json().items.map((c: { id: number }) => c.id).sort()).toEqual([free.id, current.id].sort());
    // A new lead's picker: only people without a lead.
    const fresh = await req('GET', `/api/contacts?companyId=${company.id}&noLead=1`, rep.cookie);
    expect(fresh.json().items.map((c: { id: number }) => c.id)).toEqual([free.id]);
  });

  it('archive hides the lead and refuses edits', async () => {
    const mgr = await as('MANAGER');
    const lead = await makeLead();
    const res = await req('POST', `/api/leads/${lead.id}/archive`, mgr.cookie, { updatedAt: stamp(lead) });
    expect(res.statusCode).toBe(200);
    expect(res.json().archivedAt).not.toBeNull();
    expect((await req('GET', '/api/leads', mgr.cookie)).json().total).toBe(0);
    const archived = await reload(lead.id);
    const patch = await req('PATCH', `/api/leads/${lead.id}`, mgr.cookie, { notes: 'x', updatedAt: stamp(archived) });
    expect(patch.statusCode).toBe(400);
    expect(patch.json()).toEqual({ error: 'lead_archived' });
    const status = await req('POST', `/api/leads/${lead.id}/status`, mgr.cookie, { status: 'Contacted', updatedAt: stamp(archived) });
    expect(status.json()).toEqual({ error: 'lead_archived' });
    const back = await req('POST', `/api/leads/${lead.id}/unarchive`, mgr.cookie, { updatedAt: stamp(archived) });
    expect(back.statusCode).toBe(200);
    expect(back.json().archivedAt).toBeNull();
    expect((await req('GET', '/api/leads', mgr.cookie)).json().total).toBe(1);
    expect(await prisma.auditLog.count({ where: { entityType: 'lead', entityId: String(lead.id) } })).toBe(2);
  });

  it('bulk assign writes assignment rows and requires a note', async () => {
    const mgr = await as('MANAGER');
    const repA = await makeUser();
    const repB = await makeUser();
    const free = await makeLead();
    const held = await makeLead({ assignedToId: repA.id });
    const ids = [free.id, held.id];
    const noNote = await req('POST', '/api/leads/bulk', mgr.cookie, { ids, action: 'assign', toUserId: repB.id });
    expect(noNote.statusCode).toBe(400);
    expect(noNote.json()).toEqual({ error: 'transfer_note_required' });
    const ok = await req('POST', '/api/leads/bulk', mgr.cookie, { ids, action: 'assign', toUserId: repB.id, note: 'Territory change' });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ updated: 2 });
    expect((await reload(free.id)).assignedToId).toBe(repB.id);
    expect((await reload(held.id)).assignedToId).toBe(repB.id);
    const rows = await prisma.leadAssignment.findMany({ where: { leadId: { in: ids } }, orderBy: { leadId: 'asc' } });
    expect(rows.map((r) => [r.fromUserId, r.toUserId, r.byUserId, r.note])).toEqual([
      [null, repB.id, mgr.user.id, 'Territory change'], [repA.id, repB.id, mgr.user.id, 'Territory change'],
    ]);
    expect(await prisma.auditLog.count({ where: { entityType: 'lead' } })).toBe(2);

    // A rep may bulk-assign only to self, and only leads they can see.
    const rep = await as('SALES_REPRESENTATIVE');
    const repFree = await makeLead();
    const hidden = await req('POST', '/api/leads/bulk', rep.cookie, { ids: [repFree.id], action: 'assign', toUserId: repB.id });
    expect(hidden.statusCode).toBe(403);
    expect(hidden.json()).toEqual({ error: 'forbidden' });
    const claim = await req('POST', '/api/leads/bulk', rep.cookie, { ids: [repFree.id, held.id], action: 'assign', toUserId: rep.user.id });
    expect(claim.json()).toEqual({ updated: 1 });

    const archive = await req('POST', '/api/leads/bulk', mgr.cookie, { ids, action: 'archive' });
    expect(archive.json()).toEqual({ updated: 2 });
    expect((await reload(free.id)).archivedAt).not.toBeNull();
    const unarchive = await req('POST', '/api/leads/bulk', mgr.cookie, { ids, action: 'unarchive' });
    expect(unarchive.json()).toEqual({ updated: 2 });
  });

  it('creates lead without company when a review match exists', async () => {
    const admin = await as('ADMINISTRATOR');
    const meridian = await makeCompany({ name: 'Meridian Textiles', country: 'India' });
    const res = await req('POST', '/api/leads', admin.cookie, { companyName: 'Meridian Textiles', country: 'India', leadSource: 'Manual Entry' });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body).toMatchObject({ companyId: null, company: null, companyName: 'Meridian Textiles' });
    expect(await prisma.company.count()).toBe(1);
    expect(await prisma.auditLog.count({ where: { entityType: 'company' } })).toBe(0);

    // The lead page's Choose company links the existing one.
    const linked = await req('POST', `/api/leads/${body.id}/resolve-company`, admin.cookie, { companyId: meridian.id, updatedAt: body.updatedAt });
    expect(linked.statusCode).toBe(200);
    expect(linked.json()).toMatchObject({ companyId: meridian.id });
    expect(await prisma.company.count()).toBe(1);
  });

  it("Choose company never takes a primary contact who already has a lead (one lead per person)", async () => {
    const admin = await as('ADMINISTRATOR');
    const company = await makeCompany({ name: 'Meridian Textiles', country: 'India' });
    const primary = await prisma.contact.update({ where: { id: (await makeContact({ companyId: company.id })).id }, data: { isPrimary: true } });
    await makeLead({ companyId: company.id, contactId: primary.id });
    const lead = await makeLead({ companyId: null, companyName: 'Meridian Textiles' });
    const linked = await req('POST', `/api/leads/${lead.id}/resolve-company`, admin.cookie, { companyId: company.id, updatedAt: lead.updatedAt.toISOString() });
    expect(linked.statusCode).toBe(200);
    expect(linked.json()).toMatchObject({ companyId: company.id, contactId: null });
  });

  it('data research user cannot bulk-assign to self', async () => {
    const dru = await as('DATA_RESEARCH_USER');
    const lead = await makeLead({ leadType: 'Prospect' });
    const res = await req('POST', '/api/leads/bulk', dru.cookie, { ids: [lead.id], action: 'assign', toUserId: dru.user.id });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ error: 'forbidden' });
    expect((await reload(lead.id)).assignedToId).toBeNull();
    expect(await prisma.leadAssignment.count()).toBe(0);
  });

  it('sales rep bulk-claims only unassigned leads', async () => {
    const rep = await as('SALES_REPRESENTATIVE');
    const other = await makeUser();
    const [a, b] = [await makeLead(), await makeLead()];
    const mine = await makeLead({ assignedToId: rep.user.id });
    const ok = await req('POST', '/api/leads/bulk', rep.cookie, { ids: [a.id, b.id, mine.id], action: 'assign', toUserId: rep.user.id });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ updated: 2 });
    expect((await reload(a.id)).assignedToId).toBe(rep.user.id);
    expect((await reload(b.id)).assignedToId).toBe(rep.user.id);

    // Assigning to anyone else is refused, even with a note.
    const c = await makeLead();
    const toOther = await req('POST', '/api/leads/bulk', rep.cookie, { ids: [c.id], action: 'assign', toUserId: other.id, note: 'Yours' });
    expect(toOther.statusCode).toBe(403);
    expect(toOther.json()).toEqual({ error: 'forbidden' });
    expect((await reload(c.id)).assignedToId).toBeNull();
  });

  it('sales rep cannot bulk-unassign', async () => {
    const rep = await as('SALES_REPRESENTATIVE');
    const lead = await makeLead({ assignedToId: rep.user.id });
    const res = await req('POST', '/api/leads/bulk', rep.cookie, { ids: [lead.id], action: 'assign', toUserId: null, note: 'Release' });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ error: 'forbidden' });
    expect((await reload(lead.id)).assignedToId).toBe(rep.user.id);
    // A manager may.
    const mgr = await as('MANAGER');
    const ok = await req('POST', '/api/leads/bulk', mgr.cookie, { ids: [lead.id], action: 'assign', toUserId: null, note: 'Release' });
    expect(ok.json()).toEqual({ updated: 1 });
    expect((await reload(lead.id)).assignedToId).toBeNull();
  });

  it('refuses a follow-up on a closed lead', async () => {
    const rep = await as('SALES_REPRESENTATIVE');
    const lead = await makeLead({ assignedToId: rep.user.id, status: 'Won' });
    const tomorrow = shift(todayIn(rep.user.timezone), 1);
    const res = await req('PATCH', `/api/leads/${lead.id}`, rep.cookie, { nextFollowUp: tomorrow, updatedAt: stamp(lead) });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: 'lead_closed' });
    expect(await prisma.task.count({ where: { leadId: lead.id } })).toBe(0);
    const clear = await req('PATCH', `/api/leads/${lead.id}`, rep.cookie, { nextFollowUp: null, notes: 'done', updatedAt: stamp(lead) });
    expect(clear.statusCode).toBe(200);
  });

  it('bulk assign locks rows', async () => {
    const mgr = await as('MANAGER');
    const [repA, repB] = [await makeUser(), await makeUser()];
    const lead = await makeLead();
    // A concurrent transaction holds the row and assigns it to repA while the bulk call is waiting.
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => { locked = resolve; });
    const racer = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM leads WHERE id = ${lead.id} FOR UPDATE`;
      locked();
      await new Promise((r) => setTimeout(r, 200));
      await tx.lead.update({ where: { id: lead.id }, data: { assignedToId: repA.id } });
    });
    await isLocked;
    const bulk = req('POST', '/api/leads/bulk', mgr.cookie, { ids: [lead.id], action: 'assign', toUserId: repB.id });
    const [res] = await Promise.all([bulk, racer]);
    // The bulk call saw repA's assignment after the lock, so this is now a transfer needing a note.
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: 'transfer_note_required' });
    expect(await prisma.leadAssignment.count({ where: { leadId: lead.id } })).toBe(0);

    const ok = await req('POST', '/api/leads/bulk', mgr.cookie, { ids: [lead.id, lead.id], action: 'assign', toUserId: repB.id, note: 'Rebalance' });
    expect(ok.json()).toEqual({ updated: 1 });
    expect(await prisma.leadAssignment.findFirstOrThrow({ where: { leadId: lead.id } }))
      .toMatchObject({ fromUserId: repA.id, toUserId: repB.id, note: 'Rebalance' });
    const archive = await req('POST', '/api/leads/bulk', mgr.cookie, { ids: [lead.id], action: 'archive' });
    expect(archive.json()).toEqual({ updated: 1 });
  });

  it('rejects a stale update', async () => {
    const rep = await as('SALES_REPRESENTATIVE');
    const lead = await makeLead({ assignedToId: rep.user.id });
    const first = await req('PATCH', `/api/leads/${lead.id}`, rep.cookie, { notes: 'first', priority: 'High', updatedAt: stamp(lead) });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ notes: 'first', priority: 'High' });
    const second = await req('PATCH', `/api/leads/${lead.id}`, rep.cookie, { notes: 'second', updatedAt: stamp(lead) });
    expect(second.statusCode).toBe(409);
    expect(second.json()).toEqual({ error: 'stale' });
    const call = await req('POST', `/api/leads/${lead.id}/log-call`, rep.cookie, { outcome: 'No answer', updatedAt: stamp(lead) });
    expect(call.statusCode).toBe(409);
    expect(await prisma.leadActivity.count({ where: { leadId: lead.id, activityType: 'call' } })).toBe(0);
  });

  it('sort whitelist 400', async () => {
    const mgr = await as('MANAGER');
    await makeLead({ companyName: 'Beta' });
    await makeLead({ companyName: 'Alpha' });
    expect((await req('GET', '/api/leads?sort=secret', mgr.cookie)).statusCode).toBe(400);
    const sorted = (await req('GET', '/api/leads?sort=companyName&dir=asc', mgr.cookie)).json();
    expect(sorted.items.map((i: { companyName: string }) => i.companyName)).toEqual(['Alpha', 'Beta']);
    expect((await req('GET', '/api/leads?sort=assignedTo&dir=desc', mgr.cookie)).statusCode).toBe(200);
    expect((await req('GET', '/api/leads?sort=contact', mgr.cookie)).statusCode).toBe(200);
  });

  it('check-duplicates redacts companies the user cannot see', async () => {
    const rep = await as('SALES_REPRESENTATIVE');
    const hidden = await makeCompany({ name: 'Hidden Corp', website: 'https://hidden.example' });
    const res = await req('POST', '/api/leads/check-duplicates', rep.cookie, { website: 'https://hidden.example' });
    expect(res.statusCode).toBe(200);
    expect(res.json().auto).toEqual({ id: hidden.id, number: hidden.number, name: 'Hidden Corp' });
  });
  it('filters by companyId', async () => {
    const mgr = await as('MANAGER');
    const acme = await makeCompany({ name: 'Acme' });
    const a = await makeLead({ companyId: acme.id });
    const b = await makeLead({ companyId: acme.id });
    await makeLead();
    const list = (await req('GET', `/api/leads?companyId=${acme.id}`, mgr.cookie)).json();
    expect(list.total).toBe(2);
    expect(list.items.map((i: { id: number }) => i.id).sort()).toEqual([a.id, b.id].sort());
    expect((await req('GET', '/api/leads?companyId=abc', mgr.cookie)).statusCode).toBe(400);
  });

  it('company activities respect lead visibility', async () => {
    const rep = await as('SALES_REPRESENTATIVE');
    const other = await makeUser();
    const acme = await makeCompany({ name: 'Acme' });
    const mine = await makeLead({ companyId: acme.id, assignedToId: rep.user.id });
    const theirs = await makeLead({ companyId: acme.id, assignedToId: other.id });
    const elsewhere = await makeLead({ assignedToId: rep.user.id });
    const at = (min: number) => new Date(Date.UTC(2026, 0, 1, 9, min));
    await prisma.leadActivity.create({ data: { leadId: mine.id, activityType: 'note', title: 'Older mine', occurredAt: at(1) } });
    await prisma.leadActivity.create({ data: { leadId: mine.id, activityType: 'call', title: 'Newer mine', occurredAt: at(2), byUserId: rep.user.id } });
    await prisma.leadActivity.create({ data: { leadId: theirs.id, activityType: 'note', title: 'Hidden', occurredAt: at(3) } });
    await prisma.leadActivity.create({ data: { leadId: elsewhere.id, activityType: 'note', title: 'Other company', occurredAt: at(4) } });

    const res = await req('GET', `/api/companies/${acme.id}/activities`, rep.cookie);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({ total: 2, page: 1, pageSize: 20 });
    expect(body.items.map((i: { title: string }) => i.title)).toEqual(['Newer mine', 'Older mine']);
    expect(body.items[0]).toMatchObject({ activityType: 'call', lead: { id: mine.id, number: mine.number }, by: { id: rep.user.id } });

    const paged = (await req('GET', `/api/companies/${acme.id}/activities?page=2&pageSize=1`, rep.cookie)).json();
    expect(paged.items.map((i: { title: string }) => i.title)).toEqual(['Older mine']);

    const mgr = await as('MANAGER');
    expect((await req('GET', `/api/companies/${acme.id}/activities`, mgr.cookie)).json().total).toBe(3);

    // A company the rep cannot see is a 404.
    const hidden = await makeCompany({ name: 'Hidden' });
    await makeLead({ companyId: hidden.id, assignedToId: other.id });
    expect((await req('GET', `/api/companies/${hidden.id}/activities`, rep.cookie)).statusCode).toBe(404);
    expect((await req('GET', `/api/companies/${acme.id}/activities`)).statusCode).toBe(401);
  });
  it('lead detail includes contact profile', async () => {
    const rep = await as('SALES_REPRESENTATIVE');
    const co = await makeCompany({ createdById: rep.user.id });
    const c = await makeContact({ companyId: co.id, firstName: 'Asha', lastName: 'Rao', businessEmail: 'asha@acme.test' });
    await prisma.contact.update({
      where: { id: c.id },
      data: { headline: 'Head of Ops', location: 'Pune', about: 'Ops lead', skills: ['Lean'], languages: ['Hindi'] },
    });
    const lead = await makeLead({ companyId: co.id, contactId: c.id, assignedToId: rep.user.id });
    const res = await req('GET', `/api/leads/${lead.id}`, rep.cookie);
    expect(res.statusCode).toBe(200);
    expect(res.json().contact).toMatchObject({
      id: c.id, name: 'Asha Rao', email: 'asha@acme.test', businessEmail: 'asha@acme.test', company: { id: co.id },
      headline: 'Head of Ops', location: 'Pune', about: 'Ops lead', experience: [], education: [], skills: ['Lean'], languages: ['Hindi'],
    });
  });

  it('lead detail carries the company card fields, call count and last contact', async () => {
    const rep = await as('SALES_REPRESENTATIVE');
    const co = await makeCompany({ createdById: rep.user.id });
    await prisma.company.update({
      where: { id: co.id },
      data: { legalName: 'Acme Private Limited', website: 'https://acme-card.test', businessCategory: '3PL', timezone: 'Asia/Kolkata' },
    });
    const lead = await makeLead({ companyId: co.id, assignedToId: rep.user.id });
    const empty = (await req('GET', `/api/leads/${lead.id}`, rep.cookie)).json();
    expect(empty).toMatchObject({ callCount: 0, lastContact: null });
    expect(empty.company).toMatchObject({
      legalName: 'Acme Private Limited', website: 'https://acme-card.test', businessCategory: '3PL', timezone: 'Asia/Kolkata',
    });
    const at = new Date(Date.now() - 3_600_000);
    await prisma.leadActivity.createMany({
      data: [
        { leadId: lead.id, activityType: 'call', title: 'Call', occurredAt: new Date(Date.now() - 7_200_000) },
        { leadId: lead.id, activityType: 'meeting', title: 'Meeting', occurredAt: at },
        { leadId: lead.id, activityType: 'research', title: 'Research', occurredAt: new Date() },
      ],
    });
    const res = (await req('GET', `/api/leads/${lead.id}`, rep.cookie)).json();
    expect(res.callCount).toBe(1);
    expect(res.lastContact).toEqual({ type: 'meeting', at: at.toISOString() });
  });
  it('research note writes a research activity with url', async () => {
    const rep = await as('SALES_REPRESENTATIVE');
    const lead = await makeLead({ assignedToId: rep.user.id });
    const res = await req('POST', `/api/leads/${lead.id}/research`, rep.cookie, {
      title: 'Annual report 2025', url: 'acme.test/ar-2025', body: 'Revenue up 12%', updatedAt: stamp(lead),
    });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({
      leadId: lead.id, activityType: 'research', title: 'Annual report 2025', url: 'https://acme.test/ar-2025',
      body: 'Revenue up 12%', by: { id: rep.user.id },
    });
    const row = await prisma.leadActivity.findFirstOrThrow({ where: { leadId: lead.id, activityType: 'research' } });
    expect(row).toMatchObject({ url: 'https://acme.test/ar-2025', byUserId: rep.user.id });
    const log = await prisma.auditLog.findFirstOrThrow({ where: { entityType: 'lead', entityId: String(lead.id), action: 'update' } });
    expect(log.after).toMatchObject({ research: 'Annual report 2025' });
    // The lead was touched: the old stamp is stale now.
    const again = await req('POST', `/api/leads/${lead.id}/research`, rep.cookie, { title: 'Again', updatedAt: stamp(lead) });
    expect(again.statusCode).toBe(409);
    const bad = await req('POST', `/api/leads/${lead.id}/research`, rep.cookie, {
      title: 'X', url: 'javascript:alert(1)', updatedAt: stamp(await reload(lead.id)),
    });
    expect(bad.statusCode).toBe(400);
    const blank = await req('POST', `/api/leads/${lead.id}/research`, rep.cookie, { title: ' ', updatedAt: stamp(await reload(lead.id)) });
    expect(blank.statusCode).toBe(400);
    expect((await req('POST', `/api/leads/${lead.id}/research`, undefined, { title: 'X', updatedAt: stamp(lead) })).statusCode).toBe(401);
  });

  it('meeting note writes a meeting activity', async () => {
    const rep = await as('SALES_REPRESENTATIVE');
    const lead = await makeLead({ assignedToId: rep.user.id });
    const res = await req('POST', `/api/leads/${lead.id}/meeting`, rep.cookie, {
      title: 'Intro call with CFO', occurredAt: '2026-11-20T10:30:00.000Z', body: 'Wants a quote', updatedAt: stamp(lead),
    });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({
      leadId: lead.id, activityType: 'meeting', title: 'Intro call with CFO', body: 'Wants a quote',
      occurredAt: '2026-11-20T10:30:00.000Z', by: { id: rep.user.id },
    });
    expect(await prisma.auditLog.count({ where: { entityType: 'lead', entityId: String(lead.id) } })).toBe(1);
    const missing = await req('POST', `/api/leads/${lead.id}/meeting`, rep.cookie, { title: 'No date', updatedAt: stamp(await reload(lead.id)) });
    expect(missing.statusCode).toBe(400);
    const other = await makeUser({ role: 'SALES_REPRESENTATIVE' });
    const hidden = await makeLead({ assignedToId: other.id });
    const denied = await req('POST', `/api/leads/${hidden.id}/meeting`, rep.cookie, {
      title: 'X', occurredAt: '2026-11-20T10:30:00.000Z', updatedAt: stamp(hidden),
    });
    expect(denied.statusCode).toBe(404);
  });

  // Do not email follows the contact: a contact unsubscribed elsewhere (the Mailer's unsubscribe link, or a lead that
  // has since let go of the person) shows on, and can be cleared from, its lead. One lead per person: never two leads.
  async function leadOfContact() {
    const rep = await as('SALES_REPRESENTATIVE');
    const company = await makeCompany();
    const contact = await makeContact({ companyId: company.id, businessEmail: 'c@x.com' });
    const b = await makeLead({ companyId: company.id, contactId: contact.id, assignedToId: rep.user.id });
    const unsubscribeElsewhere = () => prisma.contact.update({ where: { id: contact.id }, data: { unsubscribedAt: new Date() } });
    return { rep, contact, b, unsubscribeElsewhere };
  }

  it('lead shows contactUnsubscribed when its contact unsubscribed elsewhere', async () => {
    const { rep, b, unsubscribeElsewhere } = await leadOfContact();
    expect((await req('GET', `/api/leads/${b.id}`, rep.cookie)).json()).toMatchObject({ doNotEmail: false, contactUnsubscribed: false });
    await unsubscribeElsewhere();
    expect((await req('GET', `/api/leads/${b.id}`, rep.cookie)).json()).toMatchObject({ doNotEmail: false, contactUnsubscribed: true });
  });

  it('unticking on the lead clears the contact\'s unsubscribe', async () => {
    const { rep, contact, b, unsubscribeElsewhere } = await leadOfContact();
    await unsubscribeElsewhere();
    const since = new Date();
    const mailer = (await mailUser(prisma, rep.user.id))!;
    expect(await sendBlock(prisma, mailer, b.id, since)).toBe('Unsubscribed');
    const off = await req('POST', `/api/leads/${b.id}/do-not-email`, rep.cookie, { doNotEmail: false, updatedAt: stamp(await reload(b.id)) });
    expect(off.statusCode).toBe(200);
    expect(off.json()).toMatchObject({ doNotEmail: false, contactUnsubscribed: false });
    expect((await prisma.contact.findUniqueOrThrow({ where: { id: contact.id } })).unsubscribedAt).toBeNull();
    expect(await prisma.leadActivity.findFirst({ where: { leadId: b.id, title: 'Do not email removed' } })).not.toBeNull();
    expect(await sendBlock(prisma, mailer, b.id, since)).toBeNull();
    // Ticking B again marks it and stamps the contact.
    const again = await req('POST', `/api/leads/${b.id}/do-not-email`, rep.cookie, { doNotEmail: true, updatedAt: off.json().updatedAt });
    expect(again.json()).toMatchObject({ doNotEmail: true, contactUnsubscribed: true });
    // Equal to the effective state: no change, no extra history note.
    const notes = await prisma.leadActivity.count({ where: { leadId: b.id } });
    const same = await req('POST', `/api/leads/${b.id}/do-not-email`, rep.cookie, { doNotEmail: true, updatedAt: again.json().updatedAt });
    expect(same.statusCode).toBe(200);
    expect(await prisma.leadActivity.count({ where: { leadId: b.id } })).toBe(notes);
  });

  it("ticking a lead when its contact is already unsubscribed sets the lead's own flag (the contact keeps its date)", async () => {
    const { rep, contact, b, unsubscribeElsewhere } = await leadOfContact();
    await unsubscribeElsewhere();
    const stampedAt = (await prisma.contact.findUniqueOrThrow({ where: { id: contact.id } })).unsubscribedAt;
    const res = await req('POST', `/api/leads/${b.id}/do-not-email`, rep.cookie, { doNotEmail: true, updatedAt: stamp(await reload(b.id)) });
    expect(res.statusCode).toBe(200);
    expect((await reload(b.id)).doNotEmail).toBe(true);
    expect((await prisma.contact.findUniqueOrThrow({ where: { id: contact.id } })).unsubscribedAt).toEqual(stampedAt);
    expect(await prisma.leadActivity.findFirst({ where: { leadId: b.id, title: 'Marked do not email' } })).not.toBeNull();
  });

  it('Do not email and moving the contact to another company at the same moment never deadlock (same lock order)', async () => {
    const admin = await as('ADMINISTRATOR');
    for (let i = 0; i < 40; i += 1) {
      const from = await makeCompany();
      const to = await makeCompany();
      const contact = await makeContact({ companyId: from.id, businessEmail: `c${i}@x.com` });
      const lead = await makeLead({ companyId: from.id, contactId: contact.id, assignedToId: admin.user.id });
      const [dne, move] = await Promise.all([
        req('POST', `/api/leads/${lead.id}/do-not-email`, admin.cookie, { doNotEmail: true, updatedAt: stamp(lead) }),
        req('POST', `/api/contacts/${contact.id}/move`, admin.cookie, { companyId: to.id, updatedAt: contact.updatedAt.toISOString() }),
      ]);
      // One may find the record changed by the other (409 stale); neither fails (a deadlock is a 500), one always saves.
      expect([200, 409], move.body).toContain(move.statusCode);
      expect([200, 409], dne.body).toContain(dne.statusCode);
      expect([move.statusCode, dne.statusCode]).toContain(200);
    }
  });

});

describe('Leads list: the upload a lead came from (26 Nov 2026)', () => {
  it('returns importBatch on every row, and the Data manager batch id only to people who may open it', async () => {
    const admin = await as('ADMINISTRATOR');
    const rep = await as('SALES_REPRESENTATIVE');
    const batch = await prisma.importBatch.create({
      data: { number: 'IMPORT-2026-11-22', language: 'en', leadType: 'Prospect', status: 'Imported', createdById: admin.user.id },
    });
    const fromWizard = await makeLead({ importBatch: 'IMPORT-2026-11-22', assignedToId: rep.user.id });
    const fromCsv = await makeLead({ importBatch: 'CSV-20261120-0915', assignedToId: rep.user.id });
    const byHand = await makeLead({ assignedToId: rep.user.id });
    type Row = { id: number; importBatch: string | null; importBatchId: number | null; createdAt: string };
    const rows = async (cookie: string) => new Map(((await req('GET', '/api/leads', cookie)).json().items as Row[]).map((r) => [r.id, r]));

    const seen = await rows(admin.cookie);
    expect(seen.get(fromWizard.id)).toMatchObject({ importBatch: 'IMPORT-2026-11-22', importBatchId: batch.id });
    // An older CSV import has no batch in the Data manager: its number only.
    expect(seen.get(fromCsv.id)).toMatchObject({ importBatch: 'CSV-20261120-0915', importBatchId: null });
    expect(seen.get(byHand.id)).toMatchObject({ importBatch: null, importBatchId: null });
    // The timestamp keeps its time of day (the cell shows date and time).
    expect(seen.get(byHand.id)!.createdAt).toBe(byHand.createdAt.toISOString());

    const repSees = await rows(rep.cookie);
    expect(repSees.get(fromWizard.id)).toMatchObject({ importBatch: 'IMPORT-2026-11-22', importBatchId: null });
  });

  it('sorting by Created still works', async () => {
    const admin = await as('ADMINISTRATOR');
    const a = await makeLead({ assignedToId: admin.user.id });
    const b = await makeLead({ assignedToId: admin.user.id });
    await prisma.lead.update({ where: { id: a.id }, data: { createdAt: new Date('2026-11-20T08:30:00Z') } });
    await prisma.lead.update({ where: { id: b.id }, data: { createdAt: new Date('2026-11-20T17:45:00Z') } });
    const ids = async (dir: string) => (await req('GET', `/api/leads?sort=createdAt&dir=${dir}`, admin.cookie)).json().items.map((i: { id: number }) => i.id);
    expect(await ids('desc')).toEqual([b.id, a.id]);
    expect(await ids('asc')).toEqual([a.id, b.id]);
  });

  it('sorting by Created by orders by the creator\'s name', async () => {
    const admin = await as('ADMINISTRATOR');
    const zoe = await makeUser({ name: 'Zoe Ward' });
    const anna = await makeUser({ name: 'Anna Bell' });
    const gone = await makeUser({ name: 'Aaron Gone' });
    const byZoe = await makeLead({ createdById: zoe.id });
    const byAnna1 = await makeLead({ createdById: anna.id });
    const noOne = await makeLead({ createdById: null });
    const byAnna2 = await makeLead({ createdById: anna.id });
    const byGone = await makeLead({ createdById: gone.id });
    // A deleted creator leaves the lead with no creator (onDelete: SetNull).
    await prisma.user.delete({ where: { id: gone.id } });

    const list = async (q: string) => (await req('GET', `/api/leads?sort=createdBy&${q}`, admin.cookie)).json();
    const ids = async (q: string) => (await list(q)).items.map((i: { id: number }) => i.id);
    // Same creator: by id; no creator (none, or deleted): last in both directions.
    expect(await ids('dir=asc')).toEqual([byAnna1.id, byAnna2.id, byZoe.id, noOne.id, byGone.id]);
    expect(await ids('dir=desc')).toEqual([byZoe.id, byAnna2.id, byAnna1.id, byGone.id, noOne.id]);
    // Pages across the named / no-creator boundary keep the same order.
    expect(await ids('dir=asc&pageSize=2&page=2')).toEqual([byZoe.id, noOne.id]);
    expect(await ids('dir=asc&pageSize=2&page=3')).toEqual([byGone.id]);
    expect(await ids('dir=desc&pageSize=4&page=1')).toEqual([byZoe.id, byAnna2.id, byAnna1.id, byGone.id]);

    // Each row carries its creator as a ref (null when there is none).
    const rows = new Map((await list('dir=asc')).items.map((i: { id: number; createdBy: unknown }) => [i.id, i.createdBy]));
    expect(rows.get(byZoe.id)).toEqual({ id: zoe.id, name: 'Zoe Ward' });
    expect(rows.get(noOne.id)).toBeNull();
    expect(rows.get(byGone.id)).toBeNull();
  });
});
