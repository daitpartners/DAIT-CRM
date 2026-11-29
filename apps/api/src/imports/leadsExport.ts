/**
 * "Download all leads" (owner, 24 Nov 2026): every lead the user can see that matches the Leads list's current filters,
 * as an .xlsx to complete by hand and upload again through Import leads (rows with a Lead ID / Company ID fill blanks
 * only: updates.ts). Columns: first the Leads table's columns with its header names and order (lead per person,
 * decision 5: Lead ID, Lead Name, Company Name, … Created by), then the columns only the file carries (Company ID and
 * the other import fields, in their earlier order). The importer reads the fields back by header name; the read-only
 * context columns are ignored on upload. Headers in the downloader's language, a bold frozen header, and every value
 * through the formula guard. Mail content is never exported.
 */
import ExcelJS from 'exceljs';
import type { Prisma } from '@prisma/client';
import {
  IMPORT_FIELDS, LEADS_EXPORT_MAX, LEADS_TABLE_COLUMNS, importColumnLabel, importSource, leadsTableLabel,
  type ImportColumnKey, type ImportField, type Lang, type LeadListQuery, type LeadsTableColumn,
} from '@dait-crm/shared';
import { prisma } from '../db.js';
import { ymd } from '../leads/dates.js';
import { orderedLeads } from '../leads/order.js';
import { safeCell } from './cells.js';
import { firstFilled } from './updates.js';

const inTable = (key: ImportColumnKey): key is LeadsTableColumn => (LEADS_TABLE_COLUMNS as readonly string[]).includes(key);

/** The download's columns, in order: the Leads table's, then the rest (Company ID, then the other import fields). */
export const EXPORT_COLUMNS: readonly ImportColumnKey[] = [
  ...LEADS_TABLE_COLUMNS, ...(['companyId', ...IMPORT_FIELDS] as const).filter((k) => !inTable(k)),
];

/** A download header: the Leads table's name for its columns, the import name for the rest. */
export function exportColumnLabel(key: ImportColumnKey, lang: Lang): string {
  return inTable(key) ? leadsTableLabel(key, lang) : importColumnLabel(key, lang);
}

const LANGUAGE_NAME: Record<Lang, Record<string, string>> = {
  en: { en: 'English', es: 'Spanish' },
  es: { en: 'Inglés', es: 'Español' },
  fr: { en: 'Anglais', es: 'Espagnol' },
};

const exportInclude = {
  company: { select: { number: true, website: true, city: true, industry: true } },
  contact: { select: { firstName: true, lastName: true, designation: true, businessEmail: true, phone: true } },
  assignedTo: { select: { name: true } },
  createdBy: { select: { name: true } },
} satisfies Prisma.LeadInclude;
type ExportLead = Prisma.LeadGetPayload<{ include: typeof exportInclude }>;

/**
 * One lead's cells: each field is the value the CRM shows for it (the lead's own, else its company's / contact's), so a
 * re-upload compares against the same value.
 */
export function exportCells(l: ExportLead, lang: Lang): Record<ImportColumnKey, string> {
  const contactName = l.contact ? `${l.contact.firstName} ${l.contact.lastName}`.trim() : '';
  // The same "first non-blank" rule as the update check (updates.ts), so a blank shown here is blank there too.
  const fields: Record<ImportField, string> = {
    companyName: firstFilled(l.companyName),
    website: firstFilled(l.website, l.company?.website),
    country: firstFilled(l.country),
    city: firstFilled(l.city, l.company?.city),
    contactName,
    designation: firstFilled(l.contact?.designation),
    email: firstFilled(l.businessEmail, l.contact?.businessEmail),
    phone: firstFilled(l.phone, l.contact?.phone),
    industry: firstFilled(l.company?.industry),
    notes: firstFilled(l.notes),
  };
  return {
    ...fields,
    leadId: l.number,
    companyId: l.company?.number ?? '',
    status: l.status,
    assignedTo: l.assignedTo?.name ?? '',
    language: (LANGUAGE_NAME[lang] ?? LANGUAGE_NAME.en)[l.outreachLanguage] ?? l.outreachLanguage,
    leadType: l.leadType,
    source: l.importBatch ? importSource(l.importBatch) : l.leadSource,
    priority: l.priority,
    nextFollowUp: ymd(l.nextFollowUp) ?? '',
    // A name, as the Leads table shows it; blank when no creator is recorded.
    createdBy: l.createdBy?.name ?? '',
  } as Record<ImportColumnKey, string>;
}

/** Leads read per query. */
const PAGE = 2000;

/**
 * The workbook of the leads matching `where`, in the Leads list's order for `sort` / `dir` (orderedLeads);
 * `{ tooMany }` (nothing built) when more than LEADS_EXPORT_MAX match.
 */
export async function leadsWorkbook(
  where: Prisma.LeadWhereInput, sort: LeadListQuery['sort'], dir: 'asc' | 'desc', lang: Lang,
): Promise<{ buffer: Buffer; count: number } | { tooMany: number }> {
  const total = await prisma.lead.count({ where });
  if (total > LEADS_EXPORT_MAX) return { tooMany: total };
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Leads', { views: [{ state: 'frozen', ySplit: 1 }] });
  ws.columns = EXPORT_COLUMNS.map((key) => ({ width: key === 'notes' ? 40 : key === 'leadId' || key === 'companyId' ? 12 : 22 }));
  const header = ws.getRow(1);
  EXPORT_COLUMNS.forEach((key, c) => {
    const cell = header.getCell(c + 1);
    cell.value = safeCell(exportColumnLabel(key, lang));
    cell.font = { bold: true };
  });
  let n = 0;
  for (let skip = 0; skip < total; skip += PAGE) {
    const leads = await orderedLeads(where, sort, dir, skip, PAGE,
      (page) => prisma.lead.findMany({ ...page, include: exportInclude }), (w) => prisma.lead.count({ where: w }));
    for (const l of leads) {
      const cells = exportCells(l, lang);
      const row = ws.getRow(n + 2);
      EXPORT_COLUMNS.forEach((key, c) => { row.getCell(c + 1).value = safeCell(cells[key] ?? ''); });
      n += 1;
    }
    if (leads.length < PAGE) break;
  }
  return { buffer: Buffer.from(await wb.xlsx.writeBuffer()), count: n };
}
