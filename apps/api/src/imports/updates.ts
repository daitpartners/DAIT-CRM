/**
 * Update rows (owner, 24 Nov 2026: "Download all leads", add what is missing, upload it again through Import leads): a
 * row carrying a Lead ID (LD-n) and / or a Company ID (CO-n) the uploader can see fills that lead's, its company's and
 * its contact's EMPTY fields only. Decided:
 *
 * - CRM empty and the file has a valid value → filled (same field mapping as a new import), audited like a manual edit
 *   with the source "Import · IMPORT-…";
 * - CRM has a value and the file's is the same (normalised) → nothing; CRM has another value → NOT changed, recorded as
 *   a conflict (rows-to-fix: "CRM has …, file has …");
 * - a verified company field (release-4 golden rule) is never touched: a different value (or any value for an empty
 *   verified field) is a conflict too;
 * - the same checks as a new row: an invalid email / website and a country the CRM does not know are not applied;
 * - a row naming another contact (or company) than the lead's applies none of that contact's (company's) fields: a
 *   sorted or shifted Excel row never fills a blank with another person's data;
 * - a row naming a person of the company who already has their own lead links nothing (one lead per person): reported
 *   for that row (`person_has_lead`), none of that person's fields applied;
 * - a row naming another person than the lead's, with an email no contact or lead in the CRM has, adds that person at
 *   the lead's company with their own lead (`new_lead`, `changes.createdLead`) and leaves the lead untouched; with no
 *   email or a known one it stays a `differs` conflict (a shifted row never makes a lead of another person's data);
 * - an unknown, not-visible or archived Lead ID / Company ID, or a Company ID that is not the lead's company → the row is
 *   an error, never a new lead. The read-only columns of the download (Status, Assigned to, …) are never read.
 *
 * Each field compares against the value the download shows (`firstFilled` of its targets: e.g. Website = the lead's,
 * else the company's); when that is empty every empty target is filled.
 */
import type { Company, Contact, Lead, Prisma, PrismaClient } from '@prisma/client';
import {
  IMPORT_FIELDS, domainOf, importSource, normalisePhone,
  type ConflictReason, type ImportField, type RowChanges, type RowFields, type RowProblem, type UpdateConflict, type UpdateErrorCode,
  type UpdateFill, conflictProblem,
} from '@dait-crm/shared';
import { audit } from '../audit.js';
import { createLeadForPerson } from '../leads/person.js';
import { suppressed } from '../mailer/suppression.js';
import { companyWhere } from '../companies/visibility.js';
import { leadWhere } from '../leads/visibility.js';
import type { AuthUser } from '../plugins/auth.js';
import { verificationStatus } from '../research/service.js';
import { looksLikeEmail, looksLikeWebsite } from './columns.js';
import { matchCountry } from './countries.js';

type Db = Prisma.TransactionClient | PrismaClient;
type Tx = Prisma.TransactionClient;

/** The one "blank" rule of the export and the update check: null, empty or only spaces. */
export const has = (v: string | null | undefined): v is string => typeof v === 'string' && v.trim() !== '';
const clean = (v: string | null | undefined): string | null => (has(v) ? v.trim() : null);
/** The first value that is not blank (what the download shows for a field), else ''. */
export const firstFilled = (...values: (string | null | undefined)[]): string => values.find(has) ?? '';
const stripAccents = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '');
/** A link the CRM can open: a bare host gets https:// (as the lead form does). */
const withScheme = (v: string): string => (/^[a-z][a-z0-9+.-]*:\/\//i.test(v) ? v : `https://${v}`);
const HONORIFICS = new Set(['dr', 'mr', 'mrs', 'ms', 'sr', 'sra', 'srta', 'm', 'mme', 'mlle', 'prof']);
/** Longest value a staged cell keeps (stage.ts): a file value this long may be a cut CRM value. */
const MAX_CELL = 500;

/** A person's name for comparing: lower case, no accents, no leading title, letters only (commit.ts's rule). */
function personKey(s: string): string {
  const words = stripAccents(s).toLowerCase().replace(/[^\p{L}]+/gu, ' ').trim().split(' ').filter(Boolean);
  if (words.length > 1 && HONORIFICS.has(words[0]!)) words.shift();
  return words.join(' ');
}

/** "LD-1001" from "ld 1001", "LD1001", "LD–1001" (Excel's dash autocorrect); null when the cell is not a lead number. */
export function leadNumberOf(v: string | undefined): string | null {
  const m = /^LD[-‐‑‒–—\s]?0*(\d+)$/i.exec((v ?? '').trim());
  return m ? `LD-${m[1]}` : null;
}

/** "CO-0042" from "co-42", "CO0042", "CO—42"; null when the cell is not a company number. */
export function companyNumberOf(v: string | undefined): string | null {
  const m = /^CO[-‐‑‒–—\s]?0*(\d+)$/i.exec((v ?? '').trim());
  return m ? `CO-${m[1]!.padStart(4, '0')}` : null;
}

/**
 * A row that carries a CRM Lead ID (LD-n) or Company ID (CO-n): it is an update row, or an error, never a new lead. A
 * cell in another form (another system's "Company ID" such as 4567) is not one of the CRM's ids and is left out.
 */
export const isUpdateRow = (f: RowFields): boolean => leadNumberOf(f.leadId) !== null || companyNumberOf(f.companyId) !== null;

/** `companyId` null: a lead with no company (its own and its contact's fields can still be filled). */
export type UpdateTarget =
  | { kind: 'update'; leadId: number | null; leadNumber: string | null; companyId: number | null; companyNumber: string | null }
  | { kind: 'error'; code: UpdateErrorCode; value: string; crm?: string };

/** The id problem of an error target, as a row problem (red, no cell). */
export const targetProblem = (t: Extract<UpdateTarget, { kind: 'error' }>): RowProblem =>
  ({ code: t.code, level: 'missing', value: t.value, ...(t.crm !== undefined ? { crm: t.crm } : {}) });

/**
 * Each row's update target (null for a row with no Lead ID or Company ID), as `user` sees the CRM: a lead counts when
 * the user may see it, a company when the user may see it. An archived lead is never updated (`lead_archived`: the
 * owner unarchives it first). Two queries.
 */
export async function resolveTargets(db: Db, user: AuthUser | null, list: readonly RowFields[]): Promise<(UpdateTarget | null)[]> {
  const leadNumbers = [...new Set(list.map((f) => leadNumberOf(f.leadId)).filter((n): n is string => n !== null))];
  const companyNumbers = [...new Set(list.map((f) => companyNumberOf(f.companyId)).filter((n): n is string => n !== null))];
  const leads = user && leadNumbers.length > 0
    ? await db.lead.findMany({
      where: { AND: [{ number: { in: leadNumbers } }, leadWhere(user, { includeArchived: true })] },
      select: { id: true, number: true, archivedAt: true, company: { select: { id: true, number: true } } },
    })
    : [];
  const companies = user && companyNumbers.length > 0
    ? await db.company.findMany({ where: { number: { in: companyNumbers }, ...companyWhere(user) }, select: { id: true, number: true } })
    : [];
  const leadBy = new Map(leads.map((l) => [l.number, l]));
  const companyBy = new Map(companies.map((c) => [c.number, c]));
  return list.map((f): UpdateTarget | null => {
    if (!isUpdateRow(f)) return null;
    const leadNumber = leadNumberOf(f.leadId);
    const companyNumber = companyNumberOf(f.companyId);
    if (leadNumber) {
      const lead = leadBy.get(leadNumber);
      if (!lead) return { kind: 'error', code: 'lead_not_found', value: leadNumber };
      if (lead.archivedAt) return { kind: 'error', code: 'lead_archived', value: leadNumber };
      if (companyNumber && companyNumber !== lead.company?.number) {
        return { kind: 'error', code: 'company_mismatch', value: companyNumber, crm: lead.company?.number ?? '—' };
      }
      return {
        kind: 'update', leadId: lead.id, leadNumber: lead.number, companyId: lead.company?.id ?? null, companyNumber: lead.company?.number ?? null,
      };
    }
    const company = companyBy.get(companyNumber!);
    if (!company) return { kind: 'error', code: 'company_not_found', value: companyNumber! };
    return { kind: 'update', leadId: null, leadNumber: null, companyId: company.id, companyNumber: company.number };
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Comparing and planning one row

/** A website for comparing: lower case, no scheme, no www., no trailing slash. */
const siteKey = (v: string) => v.trim().toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, '').replace(/^www\./, '').replace(/\/+$/, '');
const textKey = (v: string) => v.trim().replace(/\s+/g, ' ').toLowerCase();

/** Whether the CRM's value and the file's are the same once normalised (a file value cut at 500 compares as a prefix). */
export function sameValue(field: ImportField, crm: string, file: string, known: readonly string[]): boolean {
  switch (field) {
    case 'website': return siteKey(crm) === siteKey(file);
    case 'email': return crm.trim().toLowerCase() === file.trim().toLowerCase();
    case 'phone': {
      const a = normalisePhone(crm);
      return a !== '' ? a === normalisePhone(file) : textKey(crm) === textKey(file);
    }
    case 'country': {
      const a = matchCountry(crm, known) ?? crm;
      const b = matchCountry(file, known) ?? file;
      return textKey(a) === textKey(b);
    }
    case 'contactName': return personKey(crm) === personKey(file);
    default:
      // Staging keeps 500 characters of a cell: a long note comes back cut, and is the same when the CRM's starts with it.
      if (file.trim().length >= MAX_CELL) return textKey(crm).startsWith(textKey(file));
      return textKey(crm) === textKey(file);
  }
}

/** A file value that would not be accepted on a new row either: why, or null when it can be applied. */
export function invalidReason(field: ImportField, file: string, known: readonly string[]): ConflictReason | null {
  if (field === 'email' && !looksLikeEmail(file)) return 'invalid';
  if (field === 'website' && (!looksLikeWebsite(file) || !domainOf(file))) return 'invalid';
  if (field === 'country' && !matchCountry(file, known)) return 'country';
  return null;
}

export type UpdateRecords = { lead: Lead | null; company: Company | null; contact: Contact | null };
/** A planned fill: `source` = the file's field it comes from (one field may fill several records). */
export type PlannedFill = { entity: 'lead' | 'company' | 'contact'; field: string; value: string; source: ImportField };
export type NewContact = { firstName: string; lastName: string; designation: string | null; email: string | null; phone: string | null };
export type UpdatePlan = {
  fills: PlannedFill[];
  conflicts: UpdateConflict[];
  /** The lead has no contact and the file names one: link this contact of the company, or create one. */
  contact: { link: Contact } | { create: NewContact } | null;
  /**
   * The lead has another person and the row names someone else with an email nobody in the CRM has: this person is
   * added at the lead's company with their own lead (one lead per person); the lead itself is left untouched.
   */
  newPerson?: NewContact | null;
};

const verifiedOf = (c: Company): Record<string, boolean> =>
  c.verifiedFields && typeof c.verifiedFields === 'object' && !Array.isArray(c.verifiedFields) ? (c.verifiedFields as Record<string, boolean>) : {};

/** First and last name from a full name: the last word is the last name; a leading title is dropped. */
export function splitPersonName(full: string): { firstName: string; lastName: string } {
  const words = full.trim().split(/\s+/).filter(Boolean);
  if (words.length > 1 && HONORIFICS.has(stripAccents(words[0]!).toLowerCase().replace(/\.+$/, ''))) words.shift();
  if (words.length === 0) return { firstName: '', lastName: '' };
  if (words.length === 1) return { firstName: words[0]!, lastName: '' };
  return { firstName: words.slice(0, -1).join(' '), lastName: words[words.length - 1]! };
}

type Target = { entity: PlannedFill['entity']; field: string; current: string | null; locked: boolean };

/** Fields that belong to the lead's contact: not applied when the row names another contact. */
const CONTACT_FIELDS: ReadonlySet<ImportField> = new Set(['designation', 'email', 'phone']);
/** Fields that belong to the company: not applied when the row names another company. */
const COMPANY_FIELDS: ReadonlySet<ImportField> = new Set(['website', 'city', 'country', 'industry']);
/** File fields a Company ID row (no lead) has no record for. */
const LEAD_ONLY_FIELDS: readonly ImportField[] = ['contactName', 'designation', 'email', 'phone', 'notes'];

/**
 * What an update row would do to these records (pure). The company and the contact are checked first: a row naming
 * another company (or contact) than the lead's applies none of that company's (contact's) fields. Then per field, the
 * value the download shows is the first non-blank target; the same → nothing; blank → every blank, unverified target is
 * filled with the valid value (an invalid email / website or an unknown country is not applied); another → a conflict.
 * `found` = the company's contact with the row's email / name, when the lead has no contact (linked, not duplicated);
 * `foundHasLead` = that person already has a lead of their own: one lead per person, so nothing of it is linked or
 * applied and the row reports it. `emailFree` = the row's email is valid and no contact or lead in the CRM has it: a
 * row naming another person than the lead's then adds that person with their own lead (`newPerson`), touching nothing
 * of the lead; without it (no email, or a known one: a sorted or shifted row) the name stays a `differs` conflict.
 */
export function planUpdate(
  f: RowFields, r: UpdateRecords,
  ctx: {
    knownCountries: readonly string[]; industries: readonly string[]; found?: Contact | null; foundHasLead?: boolean;
    emailFree?: boolean;
  },
): UpdatePlan {
  const known = ctx.knownCountries;
  const fills: PlannedFill[] = [];
  const conflicts: UpdateConflict[] = [];
  const report = (field: ImportField, file: string, reason: ConflictReason, crm = '') =>
    conflicts.push(reason === 'differs' ? { field, crm, file } : { field, crm, file, reason });
  const verified = r.company ? verifiedOf(r.company) : {};
  const co = (field: keyof Company): Target[] => (r.company
    ? [{ entity: 'company', field, current: (r.company[field] as string | null) ?? null, locked: verified[field] === true }]
    : []);
  const ld = (field: keyof Lead): Target[] => (r.lead ? [{ entity: 'lead', field, current: (r.lead[field] as string | null) ?? null, locked: false }] : []);

  // A Company ID row (no lead): the lead's and contact's fields have no record.
  if (!r.lead) for (const field of LEAD_ONLY_FIELDS) if (has(f[field])) report(field, f[field]!.trim(), 'ignored');

  // The company: the lead's company name (or, for a Company ID row, the company's).
  const fileCompany = clean(f.companyName);
  const shownCompany = r.lead ? r.lead.companyName : r.company?.name ?? '';
  const companyDiffers = !!fileCompany && has(shownCompany) && !sameValue('companyName', shownCompany, fileCompany, known);
  if (companyDiffers) {
    // Another company (a sorted or shifted Excel row): nothing of the row is applied, no contact is created or linked;
    // every value is reported as not applied (a Company ID row's lead fields are already reported above).
    report('companyName', fileCompany, 'differs', shownCompany.trim());
    for (const field of IMPORT_FIELDS) {
      if (field === 'companyName' || (!r.lead && LEAD_ONLY_FIELDS.includes(field))) continue;
      const file = clean(f[field]);
      if (file) report(field, file, 'company');
    }
    return { fills: [], conflicts, contact: null };
  }

  // The contact: the lead's own; else (a lead with a company, the file naming a person) one found on the company or a new one.
  let contact: UpdatePlan['contact'] = null;
  let person: Contact | null = r.contact;
  let contactDiffers = false;
  let newPerson: NewContact | null = null;
  const fileName = clean(f.contactName);
  if (r.lead && fileName) {
    const nameOf = (c: Contact) => `${c.firstName} ${c.lastName}`.trim();
    if (person) {
      const current = nameOf(person);
      if (has(current) && !sameValue('contactName', current, fileName, known)) {
        const { firstName, lastName } = splitPersonName(fileName);
        if (ctx.emailFree && r.company && firstName) {
          newPerson = {
            firstName, lastName, designation: clean(f.designation), email: clean(f.email)!.toLowerCase(), phone: clean(f.phone),
          };
          report('contactName', fileName, 'new_lead', current);
        } else {
          report('contactName', fileName, 'differs', current);
        }
        contactDiffers = true;
      }
    } else if (!r.company) {
      report('contactName', fileName, 'not_applied');
    } else if (ctx.found) {
      // Found by email with another name: not the same person, so nothing of it is applied.
      if (!sameValue('contactName', nameOf(ctx.found), fileName, known)) {
        report('contactName', fileName, 'differs', nameOf(ctx.found));
        contactDiffers = true;
      } else if (!ctx.found.isActive) {
        report('contactName', fileName, 'not_applied');
        contactDiffers = true;
      } else if (ctx.foundHasLead) {
        report('contactName', fileName, 'person_has_lead');
        contactDiffers = true;
      } else {
        contact = { link: ctx.found };
        person = ctx.found;
        fills.push({ entity: 'lead', field: 'contactId', value: String(ctx.found.id), source: 'contactName' });
      }
    } else {
      const { firstName, lastName } = splitPersonName(fileName);
      if (firstName) {
        contact = {
          create: { firstName, lastName, designation: clean(f.designation), email: clean(f.email)?.toLowerCase() ?? null, phone: clean(f.phone) },
        };
      }
    }
  }
  const ct = (field: keyof Contact): Target[] =>
    (person ? [{ entity: 'contact', field, current: (person[field] as string | null) ?? null, locked: false }] : []);

  const targets: Partial<Record<ImportField, Target[]>> = {
    website: [...ld('website'), ...co('website')],
    country: [...ld('country'), ...co('country')],
    city: [...ld('city'), ...co('city')],
    designation: ct('designation'),
    email: [...ld('businessEmail'), ...ct('businessEmail')],
    phone: [...ld('phone'), ...ct('phone')],
    industry: co('industry'),
    notes: ld('notes'),
  };
  const creating = contact !== null && 'create' in contact;

  for (const field of IMPORT_FIELDS) {
    if (field === 'companyName' || field === 'contactName') continue;
    const file = clean(f[field]);
    if (!file) continue;
    if (!r.lead && LEAD_ONLY_FIELDS.includes(field)) continue; // reported above
    // The new person's own designation, email and phone go to their new contact (above).
    if (newPerson && CONTACT_FIELDS.has(field)) continue;
    // A row adding a new person leaves the lead untouched: only the company's blanks are filled.
    const list = (targets[field] ?? []).filter((t) => !newPerson || t.entity !== 'lead');
    // A designation only reaches a new contact (below).
    if (list.length === 0) {
      if (!(creating && field === 'designation')) report(field, file, 'not_applied');
      continue;
    }
    const shown = list.find((t) => has(t.current));
    if (shown && sameValue(field, shown.current!, file, known)) continue;
    const crm = shown?.current?.trim() ?? '';
    if (contactDiffers && CONTACT_FIELDS.has(field)) {
      report(field, file, 'contact', crm);
      continue;
    }
    if (companyDiffers && COMPANY_FIELDS.has(field)) {
      report(field, file, 'company', crm);
      continue;
    }
    const invalid = invalidReason(field, file, known);
    if (invalid) {
      report(field, file, invalid, crm);
      continue;
    }
    if (shown) {
      report(field, file, 'differs', crm);
      continue;
    }
    let value: string;
    if (field === 'industry') {
      const match = ctx.industries.find((v) => v.toLowerCase() === file.toLowerCase());
      if (!match) {
        report(field, file, 'unknown');
        continue;
      }
      value = match;
    } else {
      value = field === 'website' ? withScheme(file) : field === 'email' ? file.toLowerCase() : field === 'country' ? matchCountry(file, known)! : file;
    }
    let skippedVerified = false;
    for (const t of list) {
      if (t.locked) skippedVerified = true;
      else fills.push({ entity: t.entity, field: t.field, value, source: field });
    }
    // An empty field verified in the CRM is never filled: the value is reported (release-4 golden rule).
    if (skippedVerified) report(field, file, 'verified');
  }

  // A new contact takes only values that were applied (none that conflict, are invalid or not applied).
  if (contact && 'create' in contact) {
    const blocked = (field: ImportField) => conflicts.some((c) => c.field === field);
    const email = clean(f.email);
    contact = {
      create: {
        ...contact.create,
        email: email && !blocked('email') && looksLikeEmail(email) ? email.toLowerCase() : null,
        phone: blocked('phone') ? null : contact.create.phone,
      },
    };
  }
  return { fills, conflicts, contact, newPerson };
}

/** The number of the row's fields an update fills (a field written on the lead and its company counts once). */
export function filledFieldCount(plan: UpdatePlan): number {
  const fields = new Set(plan.fills.map((p) => p.source));
  if (plan.contact && 'create' in plan.contact) {
    fields.add('contactName');
    if (plan.contact.create.designation) fields.add('designation');
  }
  if (plan.newPerson) {
    fields.add('contactName');
    fields.add('email');
    if (plan.newPerson.designation) fields.add('designation');
    if (plan.newPerson.phone) fields.add('phone');
  }
  return fields.size;
}

/** The values an update did not apply, as rows-to-fix problems (amber cells, "What to fix"). */
export function conflictProblems(conflicts: readonly UpdateConflict[]): RowProblem[] {
  return conflicts.map(conflictProblem);
}

/** The active `industry` lookup values. */
export async function industryValues(db: Db): Promise<string[]> {
  const rows = await db.lookupValue.findMany({ where: { group: 'industry', isActive: true }, select: { value: true } });
  return rows.map((r) => r.value);
}

/** The contact of `companyId` with this email (ignoring case), else with this full name; null when none. */
async function contactOnCompany(db: Db, companyId: number, email: string | null, name: string | null): Promise<Contact | null> {
  const contacts = await db.contact.findMany({ where: { companyId }, orderBy: { id: 'asc' } });
  const e = email?.trim().toLowerCase();
  if (e) {
    const byEmail = contacts.find((c) => c.businessEmail?.trim().toLowerCase() === e);
    if (byEmail) return byEmail;
  }
  const key = name ? personKey(name) : '';
  return key ? contacts.find((c) => personKey(`${c.firstName} ${c.lastName}`) === key) ?? null : null;
}

/** The records an update target points at (null when one went away meanwhile). */
async function recordsOf(db: Db, t: Extract<UpdateTarget, { kind: 'update' }>): Promise<UpdateRecords | null> {
  const company = t.companyId === null ? null : await db.company.findUnique({ where: { id: t.companyId } });
  if (t.companyId !== null && !company) return null;
  if (t.leadId === null) return { lead: null, company, contact: null };
  const lead = await db.lead.findUnique({ where: { id: t.leadId }, include: { contact: true } });
  if (!lead) return null;
  const { contact, ...plain } = lead;
  return { lead: plain, company, contact };
}

/** The contact an update row would link when its lead has none (or null). */
async function foundFor(db: Db, f: RowFields, r: UpdateRecords): Promise<Contact | null> {
  if (!r.lead || r.contact || !r.company || !has(f.contactName)) return null;
  return contactOnCompany(db, r.company.id, clean(f.email), clean(f.contactName));
}

/**
 * The row names a person (and the lead already has another): its email is a valid one that no contact and no lead in
 * the CRM has (ignoring case). Only then may the row add that person with their own lead.
 */
async function emailFreeFor(db: Db, f: RowFields, r: UpdateRecords): Promise<boolean> {
  const email = clean(f.email);
  if (!r.lead || !r.contact || !r.company || !has(f.contactName) || !email || !looksLikeEmail(email)) return false;
  const match = { equals: email, mode: 'insensitive' as const };
  const [contacts, leads] = await Promise.all([
    db.contact.count({ where: { businessEmail: match } }),
    db.lead.count({ where: { businessEmail: match } }),
  ]);
  return contacts + leads === 0;
}

/** The person already has a lead of their own (one lead per person). */
async function hasOwnLead(db: Db, contactId: number): Promise<boolean> {
  return (await db.lead.count({ where: { contactId } })) > 0;
}

/** Writes a plan's fills onto in-memory records (step-4 preview: a later row of the file sees an earlier row's fills). */
function applyInMemory(r: UpdateRecords, plan: UpdatePlan): void {
  for (const p of plan.fills) {
    if (p.entity === 'lead' && r.lead) {
      if (p.field === 'contactId' && plan.contact && 'link' in plan.contact) r.contact = plan.contact.link;
      else (r.lead as unknown as Record<string, unknown>)[p.field] = p.value;
    } else if (p.entity === 'company' && r.company) (r.company as unknown as Record<string, unknown>)[p.field] = p.value;
    else if (p.entity === 'contact' && r.contact) (r.contact as unknown as Record<string, unknown>)[p.field] = p.value;
  }
  if (plan.contact && 'create' in plan.contact && r.company) {
    const c = plan.contact.create;
    r.contact = {
      id: -1, companyId: r.company.id, firstName: c.firstName, lastName: c.lastName, designation: c.designation, businessEmail: c.email,
      phone: c.phone, isActive: true,
    } as Contact;
  }
}

export type UpdatePreview = { fields: number; conflicts: UpdateConflict[]; leadId: number | null };

/**
 * What each update row would do now (step 4 totals, rows to fix before the import): the number of fields it fills and
 * what it does not apply; null for a row that is not an update (or whose records went away). Rows are planned in file
 * order on shared in-memory records, so a Lead ID twice in the file counts as the import will do it.
 */
export async function previewUpdates(
  db: Db, user: AuthUser | null, rows: readonly RowFields[], known: readonly string[],
): Promise<(UpdatePreview | null)[]> {
  const targets = await resolveTargets(db, user, rows);
  if (!targets.some((t) => t?.kind === 'update')) return targets.map(() => null);
  const industries = await industryValues(db);
  const companies = new Map<number, Company | null>();
  const leads = new Map<number, { lead: Lead; contact: Contact | null }>();
  // People an earlier row of the file links to its lead: they have a lead by the time a later row comes.
  const linked = new Set<number>();
  // Emails an earlier row of the file adds as a new person: known by the time a later row comes.
  const added = new Set<string>();
  const out: (UpdatePreview | null)[] = [];
  for (const [i, t] of targets.entries()) {
    if (t?.kind !== 'update') {
      out.push(null);
      continue;
    }
    let r: UpdateRecords | null;
    const cachedLead = t.leadId !== null ? leads.get(t.leadId) : undefined;
    if ((t.companyId === null || companies.has(t.companyId)) && (t.leadId === null || cachedLead)) {
      const company = t.companyId === null ? null : companies.get(t.companyId) ?? null;
      r = { lead: cachedLead?.lead ?? null, company, contact: cachedLead?.contact ?? null };
    } else {
      r = await recordsOf(db, t);
      if (r && t.companyId !== null) {
        if (companies.has(t.companyId)) r.company = companies.get(t.companyId) ?? null;
        else companies.set(t.companyId, r.company);
      }
    }
    if (!r) {
      out.push(null);
      continue;
    }
    const found = await foundFor(db, rows[i]!, r);
    const foundHasLead = !!found && (linked.has(found.id) || await hasOwnLead(db, found.id));
    const rowEmail = clean(rows[i]!.email)?.toLowerCase();
    const emailFree = !!rowEmail && !added.has(rowEmail) && await emailFreeFor(db, rows[i]!, r);
    const plan = planUpdate(rows[i]!, r, { knownCountries: known, industries, found, foundHasLead, emailFree });
    if (plan.contact && 'link' in plan.contact) linked.add(plan.contact.link.id);
    if (plan.newPerson?.email) added.add(plan.newPerson.email);
    applyInMemory(r, plan);
    if (r.lead) leads.set(r.lead.id, { lead: r.lead, contact: r.contact });
    out.push({ fields: filledFieldCount(plan), conflicts: plan.conflicts, leadId: t.leadId });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Applying one row (inside the import job's per-row transaction)

export type UpdateResult =
  | { ok: true; leadId: number | null; companyId: number | null; contactId: number | null; changes: RowChanges }
  | { ok: false; code: UpdateErrorCode };

const pick = (rec: object, fields: string[]) =>
  Object.fromEntries(fields.map((k) => [k, (rec as Record<string, unknown>)[k] ?? null]));

/**
 * Locks the rows an update writes, in the order Undo locks them (companies → contacts → leads), so the two never wait on
 * each other in a cycle; the contacts to lock (the lead's, the one the row would link) are read before the lead's lock.
 */
async function lockForUpdate(tx: Tx, t: Extract<UpdateTarget, { kind: 'update' }>, f: RowFields): Promise<Set<number>> {
  if (t.companyId !== null) await tx.$queryRaw`SELECT id FROM companies WHERE id = ${t.companyId} FOR UPDATE`;
  const before = await recordsOf(tx, t);
  const contactIds = new Set<number>();
  if (before?.contact) contactIds.add(before.contact.id);
  const found = before ? await foundFor(tx, f, before) : null;
  if (found) contactIds.add(found.id);
  const ids = [...contactIds].sort((a, b) => a - b);
  if (ids.length > 0) await tx.$queryRaw`SELECT id FROM contacts WHERE id = ANY(${ids}::int[]) ORDER BY id FOR UPDATE`;
  if (t.leadId !== null) await tx.$queryRaw`SELECT id FROM leads WHERE id = ${t.leadId} FOR UPDATE`;
  return contactIds;
}

/**
 * Applies an update row as `user` (the importer): the target is resolved again (visibility at import time), its records
 * locked and read again under the locks, then the planned blanks are filled (each record audited, source "Import ·
 * <batch>") and the row's changes returned. Nothing is ever overwritten: the plan only fills blank, unverified fields.
 */
export async function applyUpdate(
  tx: Tx, fields: RowFields, batchNumber: string, ctx: { user: AuthUser; knownCountries: readonly string[] },
): Promise<UpdateResult> {
  const [target] = await resolveTargets(tx, ctx.user, [fields]);
  if (!target) return { ok: false, code: 'lead_not_found' };
  if (target.kind === 'error') return { ok: false, code: target.code };
  const locked = await lockForUpdate(tx, target, fields);
  // Read again under the locks: the plan is made on what nobody can change any more.
  const r = await recordsOf(tx, target);
  if (!r) return { ok: false, code: target.leadId !== null ? 'lead_not_found' : 'company_not_found' };
  const lockLate = async (id: number) => {
    if (locked.has(id)) return;
    await tx.$queryRaw`SELECT id FROM contacts WHERE id = ${id} FOR UPDATE`;
    locked.add(id);
  };
  if (r.contact) {
    await lockLate(r.contact.id);
    r.contact = await tx.contact.findUniqueOrThrow({ where: { id: r.contact.id } });
  }
  let found = await foundFor(tx, fields, r);
  if (found) {
    await lockLate(found.id);
    found = await tx.contact.findUniqueOrThrow({ where: { id: found.id } });
  }
  // Read under the person's lock: a concurrent row linking them waits for it, then sees their lead.
  const foundHasLead = !!found && await hasOwnLead(tx, found.id);
  // Read under the lead's company lock (taken first): a concurrent row adding the same person there waits, then sees it.
  const emailFree = await emailFreeFor(tx, fields, r);
  const plan = planUpdate(fields, r, {
    knownCountries: ctx.knownCountries, industries: await industryValues(tx), found, foundHasLead, emailFree,
  });
  const source = importSource(batchNumber);
  const filled: UpdateFill[] = [];
  let createdContact: RowChanges['createdContact'] = null;
  const by = (entity: PlannedFill['entity']) => plan.fills.filter((p) => p.entity === entity);

  // The contact first: a new one (on the lead's company) is linked to the lead below.
  let contactId: number | null = r.contact?.id ?? null;
  const leadData: Record<string, unknown> = {};
  if (plan.contact && 'link' in plan.contact) {
    contactId = plan.contact.link.id;
  } else if (plan.contact && 'create' in plan.contact && r.lead && r.company) {
    const c = plan.contact.create;
    // An address on the suppression list (a deleted lead or contact opted out): unsubscribed from the start.
    const listed = (await suppressed(tx, [c.email])).size > 0;
    const created = await tx.contact.create({
      data: {
        companyId: r.company.id, firstName: c.firstName, lastName: c.lastName, designation: c.designation, businessEmail: c.email,
        phone: c.phone, phoneNormalised: normalisePhone(c.phone) || null, unsubscribedAt: listed ? new Date() : null,
      },
    });
    await audit(tx, { entityType: 'contact', entityId: created.id, action: 'create', userId: ctx.user.id, after: { ...created, source } });
    contactId = created.id;
    createdContact = { id: created.id, stamp: created.updatedAt.toISOString() };
    leadData.contactId = created.id;
    filled.push({ entity: 'lead', id: r.lead.id, field: 'contactId', value: created.id });
  }

  // A new person the row names (the lead has another): their own contact and lead; the lead is not touched.
  let createdLead: RowChanges['createdLead'] = null;
  if (plan.newPerson && r.company) {
    const c = plan.newPerson;
    // An address on the suppression list (a deleted lead or contact opted out): unsubscribed from the start.
    const listed = (await suppressed(tx, [c.email])).size > 0;
    const person = await tx.contact.create({
      data: {
        companyId: r.company.id, firstName: c.firstName, lastName: c.lastName, designation: c.designation, businessEmail: c.email,
        phone: c.phone, phoneNormalised: normalisePhone(c.phone) || null, unsubscribedAt: listed ? new Date() : null,
      },
    });
    await audit(tx, { entityType: 'contact', entityId: person.id, action: 'create', userId: ctx.user.id, after: { ...person, source } });
    const lead = await createLeadForPerson(tx, person, { createdById: ctx.user.id });
    await audit(tx, { entityType: 'lead', entityId: lead.id, action: 'create', userId: ctx.user.id, after: { ...lead, source } });
    createdLead = { id: lead.id, contactId: person.id, stamp: { lead: lead.updatedAt.toISOString(), contact: person.updatedAt.toISOString() } };
  }

  // The lead.
  if (r.lead) {
    for (const p of by('lead')) {
      const value = p.field === 'contactId' ? Number(p.value) : p.value;
      leadData[p.field] = value;
      filled.push({ entity: 'lead', id: r.lead.id, field: p.field, value });
    }
    if (Object.keys(leadData).length > 0) {
      const after = await tx.lead.update({ where: { id: r.lead.id }, data: leadData });
      const keys = Object.keys(leadData);
      await audit(tx, { entityType: 'lead', entityId: r.lead.id, action: 'update', userId: ctx.user.id, before: pick(r.lead, keys), after: { ...pick(after, keys), source } });
    }
  }

  // The company (website: also its domain, when no other company holds it; else the company's website stays empty).
  const companyData: Record<string, unknown> = {};
  if (r.company) {
    for (const p of by('company')) {
      if (p.field === 'website' && r.company.domain === null) {
        const domain = domainOf(p.value);
        if (domain) {
          const holder = await tx.company.findFirst({ where: { domain, id: { not: r.company.id } }, select: { id: true } });
          if (holder) continue;
          companyData.domain = domain;
          filled.push({ entity: 'company', id: r.company.id, field: 'domain', value: domain });
        }
      }
      companyData[p.field] = p.value;
      filled.push({ entity: 'company', id: r.company.id, field: p.field, value: p.value });
    }
    if (Object.keys(companyData).length > 0) {
      const written = { ...r.company, ...companyData } as Company;
      const after = await tx.company.update({
        where: { id: r.company.id },
        data: { ...companyData, verificationStatus: verificationStatus(written, verifiedOf(r.company)) },
      });
      const keys = Object.keys(companyData);
      await audit(tx, { entityType: 'company', entityId: r.company.id, action: 'update', userId: ctx.user.id, before: pick(r.company, keys), after: { ...pick(after, keys), source } });
    }
  }

  // The lead's existing (or linked) contact.
  const person = r.contact ?? (plan.contact && 'link' in plan.contact ? found : null);
  const contactData: Record<string, unknown> = {};
  for (const p of by('contact')) {
    if (!person) continue;
    contactData[p.field] = p.value;
    filled.push({ entity: 'contact', id: person.id, field: p.field, value: p.value });
    if (p.field === 'phone') {
      const normalised = normalisePhone(p.value);
      if (normalised) {
        contactData.phoneNormalised = normalised;
        filled.push({ entity: 'contact', id: person.id, field: 'phoneNormalised', value: normalised });
      }
    }
  }
  if (person && Object.keys(contactData).length > 0) {
    const after = await tx.contact.update({ where: { id: person.id }, data: contactData });
    const keys = Object.keys(contactData);
    await audit(tx, { entityType: 'contact', entityId: person.id, action: 'update', userId: ctx.user.id, before: pick(person, keys), after: { ...pick(after, keys), source } });
  }

  return {
    ok: true, leadId: r.lead?.id ?? null, companyId: r.company?.id ?? null, contactId,
    changes: { filled, conflicts: plan.conflicts, createdContact, ...(createdLead ? { createdLead } : {}) },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Undo

/** Bookkeeping columns written with a fill (not counted as a field in the Undo preview). */
const HIDDEN_FILLS = new Set(['domain', 'phoneNormalised']);
/** A bookkeeping column goes back only together with the field it was written for (never on its own). */
const PARENT_OF: Record<string, string> = { domain: 'website', phoneNormalised: 'phone' };
/** Required columns: Undo puts back the '' they held, never null. */
const REQUIRED = new Set(['lead.companyName', 'lead.country', 'company.name', 'company.country', 'contact.firstName', 'contact.lastName']);

type FilledRow = { changes: RowChanges };

/** The update rows of a batch, with what they filled. */
export async function updatedRows(db: Db, batchId: number): Promise<FilledRow[]> {
  const rows = await db.importRow.findMany({ where: { batchId, outcome: 'Updated' }, select: { changes: true }, orderBy: { id: 'asc' } });
  return rows
    .filter((r) => r.changes && typeof r.changes === 'object')
    .map((r) => ({ changes: r.changes as unknown as RowChanges }));
}

const currentOf = (rec: object | undefined, field: string) => (rec as Record<string, unknown> | undefined)?.[field];
const sameStored = (current: unknown, value: string | number) => current !== null && current !== undefined && String(current) === String(value);

export type FilledUndo = {
  /** Fills still holding the batch's value (and, on a company, not verified since): they go back to empty. */
  revert: UpdateFill[];
  keep: number;
  /** Contacts the batch created that nobody has worked on: removed once their lead no longer links them. */
  contacts: number[];
  preview: { revert: number; keep: number };
};

/** What Undo does with the blanks the batch's update rows filled (read under Undo's locks for the real thing). */
export async function planFilledUndo(db: Db, batchId: number): Promise<FilledUndo> {
  const rows = await updatedRows(db, batchId);
  const fills = rows.flatMap((r) => r.changes.filled ?? []);
  const created = rows.map((r) => r.changes.createdContact).filter((c): c is { id: number; stamp: string } => !!c);
  const ids = (entity: UpdateFill['entity']) => [...new Set(fills.filter((f) => f.entity === entity).map((f) => f.id))];
  const [leads, companies, contacts] = await Promise.all([
    db.lead.findMany({ where: { id: { in: ids('lead') } } }),
    db.company.findMany({ where: { id: { in: ids('company') } } }),
    db.contact.findMany({ where: { id: { in: [...new Set([...ids('contact'), ...created.map((c) => c.id)])] } } }),
  ]);
  const rec = { lead: new Map(leads.map((l) => [l.id, l])), company: new Map(companies.map((c) => [c.id, c])), contact: new Map(contacts.map((c) => [c.id, c])) };
  let revert: UpdateFill[] = [];
  let shownRevert = 0;
  let shownKeep = 0;
  for (const f of fills) {
    const record = rec[f.entity].get(f.id);
    const verified = f.entity === 'company' && record ? verifiedOf(record as Company)[f.field] === true : false;
    const ok = !!record && !verified && sameStored(currentOf(record, f.field), f.value);
    if (ok) revert.push(f);
    if (!HIDDEN_FILLS.has(f.field)) {
      if (ok) shownRevert += 1;
      else shownKeep += 1;
    }
  }
  // domain / phoneNormalised only with their website / phone on the same record: a kept website keeps its domain.
  const reverting = new Set(revert.map((f) => `${f.entity}:${f.id}:${f.field}`));
  revert = revert.filter((f) => !PARENT_OF[f.field] || reverting.has(`${f.entity}:${f.id}:${PARENT_OF[f.field]}`));
  const keep = fills.length - revert.length;
  // A created contact goes when nobody has edited it, nothing hangs on it and no lead but the ones Undo unlinks keeps it.
  const unlinking = new Set(revert.filter((f) => f.entity === 'lead' && f.field === 'contactId').map((f) => Number(f.value)));
  const removable: number[] = [];
  for (const c of created) {
    const contact = rec.contact.get(c.id);
    if (!contact || contact.updatedAt.toISOString() !== c.stamp || !unlinking.has(c.id)) continue;
    const [linked, mail, quotes, stakeholders, recipients] = await Promise.all([
      db.lead.count({ where: { contactId: c.id } }),
      db.emailMessage.count({ where: { contactId: c.id } }),
      db.quotation.count({ where: { contactId: c.id } }),
      db.projectStakeholder.count({ where: { contactId: c.id } }),
      db.emailCampaignRecipient.count({ where: { contactId: c.id } }),
    ]);
    const unlinked = revert.filter((f) => f.entity === 'lead' && f.field === 'contactId' && Number(f.value) === c.id).length;
    if (linked - unlinked === 0 && mail + quotes + stakeholders + recipients === 0) removable.push(c.id);
  }
  return { revert, keep, contacts: removable, preview: { revert: shownRevert, keep: shownKeep } };
}

/** Puts the filled blanks back to empty (each record audited) and removes the contacts the batch created, untouched. */
export async function revertFilled(tx: Tx, user: AuthUser, batchNumber: string, plan: FilledUndo): Promise<void> {
  const groups = new Map<string, UpdateFill[]>();
  for (const f of plan.revert) {
    const key = `${f.entity}:${f.id}`;
    groups.set(key, [...(groups.get(key) ?? []), f]);
  }
  for (const [key, list] of groups) {
    const [entity, rawId] = key.split(':') as [UpdateFill['entity'], string];
    const id = Number(rawId);
    const data = Object.fromEntries(list.map((f) => [f.field, REQUIRED.has(`${entity}.${f.field}`) ? '' : null]));
    const before = Object.fromEntries(list.map((f) => [f.field, f.value]));
    if (entity === 'lead') {
      await tx.lead.update({ where: { id }, data });
    } else if (entity === 'contact') {
      await tx.contact.update({ where: { id }, data });
    } else {
      const company = await tx.company.findUniqueOrThrow({ where: { id } });
      const written = { ...company, ...data } as Company;
      await tx.company.update({ where: { id }, data: { ...data, verificationStatus: verificationStatus(written, verifiedOf(company)) } });
    }
    await audit(tx, { entityType: entity, entityId: id, action: 'update', userId: user.id, before, after: { ...data, undoneImport: batchNumber } });
  }
  if (plan.contacts.length > 0) {
    const contacts = await tx.contact.findMany({ where: { id: { in: plan.contacts } } });
    await tx.contact.deleteMany({ where: { id: { in: plan.contacts } } });
    for (const c of contacts) {
      await audit(tx, { entityType: 'contact', entityId: c.id, action: 'delete', userId: user.id, before: c, after: { undoneImport: batchNumber } });
    }
  }
}

/** The records the batch's update rows filled or created (Undo locks them before checking). */
export async function filledRecordIds(db: Db, batchId: number): Promise<{ leads: number[]; companies: number[]; contacts: number[] }> {
  const rows = await updatedRows(db, batchId);
  const fills = rows.flatMap((r) => r.changes.filled ?? []);
  const ids = (entity: UpdateFill['entity']) => [...new Set(fills.filter((f) => f.entity === entity).map((f) => f.id))].sort((a, b) => a - b);
  const created = rows.map((r) => r.changes.createdContact?.id).filter((id): id is number => typeof id === 'number');
  // New people with their own lead (Undo removes them while untouched).
  const people = rows.map((r) => r.changes.createdLead).filter((c) => !!c);
  return {
    leads: [...new Set([...ids('lead'), ...people.map((c) => c.id)])].sort((a, b) => a - b),
    companies: ids('company'),
    contacts: [...new Set([...ids('contact'), ...created, ...people.map((c) => c.contactId)])].sort((a, b) => a - b),
  };
}
