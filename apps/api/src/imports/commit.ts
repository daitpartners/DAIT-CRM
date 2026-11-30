/**
 * Import leads, step 4: starting the import and the `import_commit` job that creates the companies, contacts and leads,
 * one transaction per row (a stopped job resumes with the rows not yet imported).
 *
 * - A row's company is the CRM company it matches (or one an earlier row of the batch created), never overwritten; else
 *   a new company from the row's own values.
 * - The contact (owner rule): on that company, matched by email, else by normalised full name; reused untouched, or
 *   added as a new contact (primary only on a company this row created). A matched person who already has a lead gets
 *   no second one (one lead per person): the row is Skipped `person_has_lead` and creates nothing.
 * - The lead: lead source "Import" with the batch number, the batch's outreach language and lead type, assigned by the
 *   allocation rules, quietly (no "Review new lead" task or notification); with "notify", one notification per assignee.
 * - Research values (release-4 golden rule): company values go to empty, unverified fields only, as suggestions, or
 *   accepted at 80% or higher when ticked; contact values not used are listed on the lead as "Research found (not
 *   verified)"; nothing a person filled or verified is ever overwritten.
 */
import { randomUUID } from 'node:crypto';
import type { Company, Contact, ImportBatch, ImportRow, Prisma, User } from '@prisma/client';
import {
  IMPORT_LEAD_SOURCE, importColumnLabel, importEngineText, isUpdateErrorCode, normalisePhone, researchFieldLabel, roleLabel,
  type ImportCommit, type ImportFailure, type ImportField, type LeadType, type ResearchEngine, type ResearchValue, type ReviewSummary, type RowFields, type UpdateConflict,
} from '@dait-crm/shared';
import { prisma } from '../db.js';
import { enqueue, STALE_AFTER_MS } from '../jobs/queue.js';
import { audit } from '../audit.js';
import { suppressed } from '../mailer/suppression.js';
import { rowMessage } from '../leads/csv.js';
import { auditCreatedLead, companyDataFromLead, createLeadWithCompany } from '../leads/service.js';
import { notifyUser } from '../leads/notify.js';
import { activeUser } from '../leads/visibility.js';
import { applySuggestion, isLocked as isFieldLocked } from '../research/service.js';
import type { AuthUser } from '../plugins/auth.js';
import { NotFoundError } from '../validate.js';
import { ImportError, refuseWhileFilesReading } from './batches.js';
import { companyKeyOf, findExistingCompanies } from './companies.js';
import { matchCountry } from './countries.js';
import { acceptable, effectiveFields, planBatch, researchOf, summarisePlan } from './plan.js';
import { knownCountries } from './stage.js';
import { applyUpdate, previewUpdates } from './updates.js';

type Tx = Prisma.TransactionClient;

/** The batch statuses an import can start from. */
const STARTS_FROM = new Set(['Sorting', 'Researching', 'Waiting for review']);
const UNEXPECTED = 'Unexpected error importing this row';
const ERROR_MAX = 300;
/** Local parts of a company mailbox (not a person's): such an email is also the company's business email. */
const GENERIC_LOCAL_PARTS = new Set([
  'info', 'contact', 'contacto', 'hello', 'hola', 'office', 'sales', 'ventas', 'admin', 'enquiries', 'inquiries', 'mail', 'bonjour',
]);
/** Leading titles dropped from a person's name. */
const HONORIFICS = new Set(['dr', 'mr', 'mrs', 'ms', 'sr', 'sra', 'srta', 'm', 'mme', 'mlle', 'prof']);

const planSelect = { id: true, fields: true, research: true, status: true, include: true, matchedCompanyId: true, problems: true } as const;
/** What the import job reads of each row (never `raw`, the original cells, which can be large). */
const commitSelect = { ...planSelect, leadId: true, outcome: true } as const;
/** The row columns `importRow` reads. */
export type CommitRow = Pick<ImportRow, 'id' | 'fields' | 'research' | 'matchedCompanyId'>;

const has = (v: string | null | undefined): v is string => typeof v === 'string' && v.trim() !== '';
const clean = (v: string | null | undefined): string | null => (has(v) ? v.trim() : null);
const stripAccents = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '');
/** A link the CRM can open: a bare host gets https:// (as the lead form does). */
const withScheme = (v: string | null): string | null => (v && !/^[a-z][a-z0-9+.-]*:\/\//i.test(v) ? `https://${v}` : v);

export const isGenericEmail = (email: string | null | undefined): boolean => {
  const at = (email ?? '').lastIndexOf('@');
  return at > 0 && GENERIC_LOCAL_PARTS.has(email!.slice(0, at).trim().toLowerCase());
};

const isHonorific = (word: string) => HONORIFICS.has(stripAccents(word).toLowerCase().replace(/\.+$/, ''));

/** A person's name for matching: lower case, no accents, no leading title, letters only, single spaces. */
export function normalisePersonName(s: string): string {
  const words = stripAccents(s).toLowerCase().replace(/[^\p{L}]+/gu, ' ').trim().split(' ').filter(Boolean);
  if (words.length > 1 && HONORIFICS.has(words[0]!)) words.shift();
  return words.join(' ');
}

/** First and last name from a full name: the last word is the last name; a leading title is dropped. */
export function splitName(full: string): { firstName: string; lastName: string } {
  const words = full.trim().split(/\s+/).filter(Boolean);
  if (words.length > 1 && isHonorific(words[0]!)) words.shift();
  if (words.length === 0) return { firstName: '', lastName: '' };
  if (words.length === 1) return /\.$/.test(words[0]!) && isHonorific(words[0]!) ? { firstName: '', lastName: '' } : { firstName: words[0]!, lastName: '' };
  return { firstName: words.slice(0, -1).join(' '), lastName: words[words.length - 1]! };
}

/** The contact of `companyId` with this email (ignoring case), else with this normalised full name; null when none. */
export async function findContactOnCompany(
  tx: Tx, companyId: number, who: { email: string | null; name: string | null },
): Promise<Contact | null> {
  const contacts = await tx.contact.findMany({ where: { companyId }, orderBy: { id: 'asc' } });
  const email = clean(who.email)?.toLowerCase();
  if (email) {
    const byEmail = contacts.find((c) => c.businessEmail?.trim().toLowerCase() === email);
    if (byEmail) return byEmail;
  }
  const name = who.name ? normalisePersonName(who.name) : '';
  if (!name) return null;
  return contacts.find((c) => normalisePersonName(`${c.firstName} ${c.lastName}`) === name) ?? null;
}

const authUserOf = (u: User): AuthUser => ({
  id: u.id, email: u.email, name: u.name, role: roleLabel(u.role), language: u.language, timezone: u.timezone, dateFormat: u.dateFormat,
});

/**
 * The step-4 totals for these choices (the review screen). With no Import them / Leave them out choice yet, rows with no
 * email or phone are waiting for it: they are counted in `noContactRows` only, not in the imports, the companies or
 * the skipped rows (the screen's totals then never include rows whose fate is still open).
 */
export async function reviewBatch(
  batchId: number, opts: { acceptHigh: boolean; noContactRows: 'import' | 'leave' | null }, user: AuthUser | null = null,
): Promise<{ batch: ImportBatch; summary: ReviewSummary }> {
  const batch = await prisma.importBatch.findUnique({ where: { id: batchId } });
  if (!batch) throw new NotFoundError();
  const rows = await prisma.importRow.findMany({ where: { batchId }, select: planSelect, orderBy: [{ position: 'asc' }, { id: 'asc' }] });
  const known = await knownCountries();
  const plans = planBatch(rows, { ...opts, knownCountries: known });
  const waiting = (p: (typeof plans)[number]) => p.action === 'import' && p.noContact;
  const summary = opts.noContactRows !== null
    ? summarisePlan(plans)
    : { ...summarisePlan(plans.filter((p) => !waiting(p))), noContactRows: plans.filter(waiting).length };
  // Update rows: the empty fields they fill and the values that differ, against the CRM as it is now.
  const updating = plans.map((p, i) => (p.action === 'update' ? i : -1)).filter((i) => i >= 0);
  if (updating.length > 0) {
    const viewer = user ?? (batch.createdById ? await activeUser(prisma, batch.createdById) : null);
    const previews = await previewUpdates(prisma, viewer, updating.map((i) => rows[i]!.fields as RowFields), known);
    summary.updates.fields = previews.reduce((n, p) => n + (p?.fields ?? 0), 0);
    // A new person with their own lead is counted on its own line, not as a conflict.
    const newLead = (c: UpdateConflict) => c.reason === 'new_lead';
    summary.updates.conflicts = previews.reduce((n, p) => n + (p?.conflicts.filter((c) => !newLead(c)).length ?? 0), 0);
    summary.updates.newLeads = previews.reduce((n, p) => n + (p?.conflicts.filter(newLead).length ?? 0), 0);
  }
  return { batch, summary };
}

/**
 * Starts the import with the step-4 choices. Under the batch row lock (the lock every staged-row change takes, so no edit,
 * tick or re-match lands once it has started), the rows are planned: 400 `choice_required` when rows have no email or
 * phone and no choice was made, 400 `nothing_to_import` when no row would be imported, 409 `batch_locked` unless the batch
 * is Sorting, Researching or Waiting for review, 409 `files_reading` while a file's rows are not saved yet. The batch becomes Importing (research paused), the choices are kept,
 * and one `import_commit` job is queued.
 */
export async function startImport(user: AuthUser, batchId: number, body: ImportCommit): Promise<void> {
  const known = await knownCountries();
  await prisma.$transaction(async (tx) => {
    const [batch] = await tx.$queryRaw<{ status: string }[]>`SELECT status FROM import_batches WHERE id = ${batchId} FOR UPDATE`;
    if (!batch) throw new NotFoundError();
    if (!STARTS_FROM.has(batch.status)) throw new ImportError('batch_locked', 409);
    // A file still being read or staged would lose its rows once the batch is Importing.
    await refuseWhileFilesReading(tx, batchId);
    const rows = await tx.importRow.findMany({ where: { batchId }, select: planSelect, orderBy: [{ position: 'asc' }, { id: 'asc' }] });
    const summary = summarisePlan(planBatch(rows, { acceptHigh: body.acceptHigh, noContactRows: body.noContactRows, knownCountries: known }));
    if (body.noContactRows === null && summary.noContactRows > 0) throw new ImportError('choice_required', 400);
    if (summary.willImport + summary.updates.rows === 0) throw new ImportError('nothing_to_import', 400);
    const options: ImportCommit = { acceptHigh: body.acceptHigh, noContactRows: body.noContactRows, notify: body.notify };
    await tx.importBatch.update({
      where: { id: batchId },
      data: { status: 'Importing', researchPaused: true, options, importedById: user.id },
    });
    await enqueue(tx, 'import_commit', { batchId }, { maxAttempts: 3 });
  });
}

/**
 * Continues a Failed import (the job gave up: `import_error` set): the batch is Importing again and a new `import_commit`
 * job imports the rows that have no lead yet. 409 `cannot_continue` for any other batch (a finished one included).
 */
export async function continueImport(batchId: number): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const [batch] = await tx.$queryRaw<{ status: string; import_error: string | null }[]>`
      SELECT status, import_error FROM import_batches WHERE id = ${batchId} FOR UPDATE`;
    if (!batch) throw new NotFoundError();
    if (batch.status !== 'Failed' || batch.import_error === null) throw new ImportError('cannot_continue', 409);
    const alive = await tx.job.count({
      where: { type: 'import_commit', status: { in: ['queued', 'running'] }, payload: { path: ['batchId'], equals: batchId } },
    });
    if (alive > 0) throw new ImportError('import_running', 409);
    await tx.importBatch.update({
      where: { id: batchId }, data: { status: 'Importing', importError: null, commitRun: null, commitHeartbeatAt: null },
    });
    await enqueue(tx, 'import_commit', { batchId }, { maxAttempts: 3 });
  });
}

/**
 * The import job gave up: an Importing batch becomes Failed with the reason (it can be continued). Not while a run still
 * holds a live lease on it (that run carries on).
 */
export async function failImport(batchId: number, code: ImportFailure): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const [batch] = await tx.$queryRaw<{ status: string }[]>`SELECT status FROM import_batches WHERE id = ${batchId} FOR UPDATE`;
    if (batch?.status !== 'Importing') return;
    const lease = await tx.importBatch.findUniqueOrThrow({ where: { id: batchId }, select: { commitRun: true, commitHeartbeatAt: true } });
    if (lease.commitRun !== null && lease.commitHeartbeatAt !== null && lease.commitHeartbeatAt.getTime() > Date.now() - COMMIT_LEASE_MS) return;
    await tx.importBatch.update({
      where: { id: batchId }, data: { status: 'Failed', importError: code, commitRun: null, commitHeartbeatAt: null },
    });
  });
}

/**
 * A run holds its batch with a lease (`commit_run` + `commit_heartbeat_at`, renewed before every row); a run that has
 * shown no sign of life for this long has lost it (a row's transaction times out after a minute). A database lease rather
 * than a session advisory lock: Prisma's pool cannot keep one connection for the whole run, and the sweep can read it.
 */
export const COMMIT_LEASE_MS = 5 * 60_000;

/** This run no longer holds the batch (another run took it over, or its lease ran out). */
export class LeaseLost extends Error {
  constructor() {
    super('import_lease_lost');
  }
}

/** Takes the batch for this run: false when it is not Importing or another run holds a live lease. */
async function takeLease(batchId: number, run: string): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    const [locked] = await tx.$queryRaw<{ id: number }[]>`SELECT id FROM import_batches WHERE id = ${batchId} FOR UPDATE`;
    if (!locked) return false;
    const b = await tx.importBatch.findUniqueOrThrow({ where: { id: batchId }, select: { status: true, commitRun: true, commitHeartbeatAt: true } });
    if (b.status !== 'Importing') return false;
    const live = b.commitRun !== null && b.commitHeartbeatAt !== null && b.commitHeartbeatAt.getTime() > Date.now() - COMMIT_LEASE_MS;
    if (live) return false;
    await tx.importBatch.update({ where: { id: batchId }, data: { commitRun: run, commitHeartbeatAt: new Date() } });
    return true;
  });
}

/** Renews this run's lease; a lease that already ran out cannot be renewed (another run may take the batch). */
async function renewLease(batchId: number, run: string): Promise<void> {
  const now = new Date();
  const { count } = await prisma.importBatch.updateMany({
    where: { id: batchId, commitRun: run, commitHeartbeatAt: { gt: new Date(now.getTime() - COMMIT_LEASE_MS) } },
    data: { commitHeartbeatAt: now },
  });
  if (count === 0) throw new LeaseLost();
}

/**
 * Restart recovery for `import_commit` (the job is resumable: a rerun imports only rows with no lead yet). At startup no
 * job runs yet: every running `import_commit` job was interrupted, and every lease is released. On the schedule, a
 * running job locked for longer than STALE_AFTER_MS whose batch lease shows no sign of life for COMMIT_LEASE_MS was lost.
 * A lost job is queued again (counting the attempt), or, on its last attempt, failed with the batch Failed `interrupted`.
 * An Importing batch left with no queued or running job (its job failed for good) becomes Failed `job_failed`. Both can
 * be continued. Returns how many jobs were released.
 */
export async function sweepImportCommit(opts: { startup?: boolean } = {}, now = new Date()): Promise<number> {
  const staleBefore = new Date(now.getTime() - STALE_AFTER_MS);
  if (opts.startup) {
    await prisma.importBatch.updateMany({ where: { commitRun: { not: null } }, data: { commitRun: null, commitHeartbeatAt: null } });
  }
  const jobs = await prisma.job.findMany({
    where: { type: 'import_commit', status: 'running', ...(opts.startup ? {} : { lockedAt: { lt: staleBefore } }) },
  });
  let released = 0;
  for (const job of jobs) {
    const batchId = (job.payload as { batchId?: unknown } | null)?.batchId;
    if (typeof batchId !== 'number') continue;
    if (!opts.startup) {
      const b = await prisma.importBatch.findUnique({ where: { id: batchId }, select: { commitRun: true, commitHeartbeatAt: true } });
      const live = b?.commitRun && b.commitHeartbeatAt && b.commitHeartbeatAt.getTime() > now.getTime() - COMMIT_LEASE_MS;
      if (live) continue;
    }
    const attempts = job.attempts + 1;
    const lastError = 'Interrupted (the worker stopped)';
    const last = attempts >= job.maxAttempts;
    const { count } = await prisma.job.updateMany({
      where: { id: job.id, status: 'running' },
      data: last
        ? { status: 'failed', attempts, lastError, lockedAt: null }
        : { status: 'queued', attempts, lastError, lockedAt: null, runAt: now },
    });
    if (count === 0) continue;
    released += 1;
    if (last) await failImport(batchId, 'interrupted');
  }
  const importing = await prisma.importBatch.findMany({ where: { status: 'Importing' }, select: { id: true } });
  for (const { id } of importing) {
    const alive = await prisma.job.count({
      where: { type: 'import_commit', status: { in: ['queued', 'running'] }, payload: { path: ['batchId'], equals: id } },
    });
    if (alive === 0) await failImport(id, 'job_failed');
  }
  return released;
}

/** Test seam: `afterRow(n)` runs after each row the run attempts (n = rows attempted so far in this run). */
export type CommitDeps = { afterRow?: (n: number) => void | Promise<void> };

/**
 * The `import_commit` job: plans the batch once with its saved choices; rows left out become Skipped (with the reason),
 * each row to import that has no lead yet is imported in its own transaction (an error is recorded on the row and the
 * batch carries on); then the counts, Imported (Failed when every row to import failed) and, with "notify", one
 * notification per assignee. Nothing happens unless the batch is Importing, so a rerun after the end is harmless; a
 * second run while one holds the batch's lease ends at once, and each row is locked and re-checked inside its own
 * transaction, so a row is never imported twice.
 */
export async function commitBatch(batchId: number, deps: CommitDeps = {}): Promise<void> {
  const run = randomUUID();
  if (!await takeLease(batchId, run)) return;
  try {
    await commitUnderLease(batchId, run, deps);
  } finally {
    await prisma.importBatch.updateMany({ where: { id: batchId, commitRun: run }, data: { commitRun: null, commitHeartbeatAt: null } });
  }
}

async function commitUnderLease(batchId: number, run: string, deps: CommitDeps): Promise<void> {
  const batch = await prisma.importBatch.findUniqueOrThrow({ where: { id: batchId } });
  const options = batch.options as ImportCommit;
  const userId = batch.importedById ?? batch.createdById;
  const importer = userId === null ? null : await prisma.user.findUnique({ where: { id: userId } });
  if (!importer) throw new Error('import_user_missing');
  const ctx = { user: authUserOf(importer), acceptHigh: options.acceptHigh === true, knownCountries: await knownCountries() };

  const rows = await prisma.importRow.findMany({ where: { batchId }, select: commitSelect, orderBy: [{ position: 'asc' }, { id: 'asc' }] });
  const plans = planBatch(rows, { acceptHigh: ctx.acceptHigh, noContactRows: options.noContactRows ?? null, knownCountries: ctx.knownCountries });

  const skipped = new Map<string, number[]>();
  for (const p of plans) {
    if (p.action !== 'skip') continue;
    skipped.set(p.reason!, [...(skipped.get(p.reason!) ?? []), p.rowId]);
  }
  for (const [code, ids] of skipped) {
    // A Lead ID / Company ID that is unknown, not visible or mismatched is an error, never a new lead.
    const data = isUpdateErrorCode(code) ? { outcome: 'Error', outcomeCode: code, error: code } : { outcome: 'Skipped', outcomeCode: code };
    await prisma.importRow.updateMany({ where: { id: { in: ids }, outcome: null }, data });
  }

  let attempted = 0;
  for (const [i, plan] of plans.entries()) {
    const row = rows[i]!;
    if (plan.action === 'skip' || row.leadId !== null || row.outcome !== null) continue;
    await renewLease(batchId, run);
    try {
      await prisma.$transaction(
        async (tx) => { if (plan.action === 'update') await updateRow(tx, row, batch, ctx); else await importRow(tx, row, batch, ctx); },
        { timeout: 60_000, maxWait: 30_000 },
      );
    } catch (e) {
      const message = rowMessage(e);
      if (message === null) console.error(`import ${batch.number}: row ${row.id} failed`, e);
      // Only a row nobody imported meanwhile records the error.
      await prisma.importRow.updateMany({
        where: { id: row.id, leadId: null, outcome: null },
        data: { outcome: 'Error', outcomeCode: 'import_error', error: (message ?? UNEXPECTED).slice(0, ERROR_MAX) },
      });
    }
    attempted += 1;
    await deps.afterRow?.(attempted);
  }
  await finishBatch(batchId, options.notify === true);
}

/** Counts, final status and the notifications, once (under the batch lock, only while still Importing). */
async function finishBatch(batchId: number, notify: boolean): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const [locked] = await tx.$queryRaw<{ status: string }[]>`SELECT status FROM import_batches WHERE id = ${batchId} FOR UPDATE`;
    if (!locked || locked.status !== 'Importing') return;
    const batch = await tx.importBatch.findUniqueOrThrow({ where: { id: batchId } });
    const imported = await tx.importRow.findMany({
      where: { batchId, outcome: 'Imported' }, select: { leadId: true, companyId: true, companyCreated: true },
    });
    const errorCount = await tx.importRow.count({ where: { batchId, outcome: 'Error' } });
    const skippedCount = await tx.importRow.count({ where: { batchId, outcome: 'Skipped' } });
    const updatedCount = await tx.importRow.count({ where: { batchId, outcome: 'Updated' } });
    const created = new Set(imported.filter((r) => r.companyCreated && r.companyId !== null).map((r) => r.companyId!));
    const existingCompanyCount = imported.filter((r) => !r.companyCreated && r.companyId !== null && !created.has(r.companyId)).length;
    await tx.importBatch.update({
      where: { id: batchId },
      data: {
        status: imported.length + updatedCount === 0 && errorCount > 0 ? 'Failed' : 'Imported',
        importedCount: imported.length, newCompanyCount: created.size, existingCompanyCount, skippedCount, errorCount,
        importedAt: new Date(), importError: null, commitRun: null, commitHeartbeatAt: null,
      },
    });
    if (!notify) return;
    const leadIds = imported.map((r) => r.leadId).filter((id): id is number => id !== null);
    const perAssignee = await tx.lead.groupBy({
      by: ['assignedToId'], where: { id: { in: leadIds }, assignedToId: { not: null } }, _count: { _all: true },
    });
    const noun = batch.leadType === 'Prospect' ? ['prospect', 'prospects'] : ['lead', 'leads'];
    for (const g of perAssignee.sort((a, b) => a.assignedToId! - b.assignedToId!)) {
      const n = g._count._all;
      await notifyUser(tx, g.assignedToId!, `Import ${batch.number} · ${n} ${n === 1 ? noun[0] : noun[1]} assigned to you`, null, `/leads?q=${batch.number}`);
    }
  });
}

export type RowResult = { leadId: number; companyId: number; contactId: number | null; companyCreated: boolean; contactCreated: boolean };

/**
 * Applies one update row inside `tx` (updates.ts: fills the blanks of the lead, its company and contact; values that
 * differ are kept as conflicts, never written). The row is locked first: a row recorded meanwhile is left as it is. An
 * id that is no longer usable (not found, not visible to the importer, mismatched) makes the row an Error.
 */
export async function updateRow(
  tx: Tx, row: CommitRow, batch: ImportBatch, ctx: { user: AuthUser; knownCountries: readonly string[] },
): Promise<void> {
  const [current] = await tx.$queryRaw<{ lead_id: number | null; outcome: string | null }[]>`
    SELECT lead_id, outcome FROM import_rows WHERE id = ${row.id} FOR UPDATE`;
  if (!current || current.lead_id !== null || current.outcome !== null) return;
  const result = await applyUpdate(tx, (row.fields ?? {}) as RowFields, batch.number, ctx);
  if (!result.ok) {
    await tx.importRow.update({ where: { id: row.id }, data: { outcome: 'Error', outcomeCode: result.code, error: result.code } });
    return;
  }
  await tx.importRow.update({
    where: { id: row.id },
    data: {
      leadId: result.leadId, companyId: result.companyId, contactId: result.contactId, companyCreated: false, contactCreated: false,
      changes: result.changes as unknown as Prisma.InputJsonValue, outcome: 'Updated', outcomeCode: null, error: null, importedAt: new Date(),
    },
  });
}

/** The active `industry` lookup value equal to `value` (ignoring case), in its own spelling; null when none. */
async function industryValue(tx: Tx, value: string | null): Promise<string | null> {
  if (!value) return null;
  const hit = await tx.lookupValue.findFirst({
    where: { group: 'industry', isActive: true, value: { equals: value, mode: 'insensitive' } }, select: { value: true },
  });
  return hit?.value ?? null;
}

/** One `import`-made research run per company per batch (no daily limit, no Claude cap: sources ["import"]). */
async function importRun(tx: Tx, company: Company, batch: ImportBatch, leadId: number, userId: number): Promise<number> {
  const trigger = `Import ${batch.number}`;
  const existing = await tx.enrichmentRun.findFirst({ where: { companyId: company.id, trigger }, select: { id: true } });
  if (existing) return existing.id;
  const now = new Date();
  const run = await tx.enrichmentRun.create({
    data: {
      companyId: company.id, leadId, trigger, engine: importEngineText(batch.researchEngine as ResearchEngine | null, 'en').slice(0, 120),
      sources: ['import'], status: 'Completed', startedAt: now, finishedAt: now, createdById: userId, result: '0 suggestions',
    },
  });
  return run.id;
}

/** The research values of a row that are company fields, by company column. */
function companyResearch(own: RowFields, research: Partial<Record<ImportField, ResearchValue>>): [string, ResearchValue][] {
  const out: [string, ResearchValue][] = [];
  const add = (field: ImportField, column: string, ok = true) => {
    const v = research[field];
    if (ok && v && has(v.value) && !has(own[field])) out.push([column, v]);
  };
  add('website', 'website');
  add('city', 'city');
  add('email', 'businessEmail', isGenericEmail(research.email?.value));
  return out;
}

/**
 * Imports one planned row inside `tx`: company (matched, or created by an earlier row, or new), contact (owner rule),
 * lead, research values (golden rule), then the row's links and stamps; the company stamp is refreshed on every row of
 * the batch with that company, so Undo never mistakes the batch's own later writes for a person's edit.
 */
export async function importRow(
  tx: Tx, row: CommitRow, batch: ImportBatch, ctx: { user: AuthUser; acceptHigh: boolean; knownCountries: readonly string[] },
): Promise<RowResult | null> {
  // The row, locked: a row another run imported (or recorded) meanwhile is left as it is.
  const [current] = await tx.$queryRaw<{ lead_id: number | null; outcome: string | null }[]>`
    SELECT lead_id, outcome FROM import_rows WHERE id = ${row.id} FOR UPDATE`;
  if (!current || current.lead_id !== null || current.outcome !== null) return null;
  const own = (row.fields ?? {}) as RowFields;
  const { fields, fromResearch } = effectiveFields(row, ctx.acceptHigh);
  const country = matchCountry(fields.country ?? '', ctx.knownCountries) ?? clean(fields.country) ?? '';
  const f: RowFields = { ...fields, country };
  const companyName = clean(f.companyName) ?? '';

  // 1. Company: the one it matches (still there), else one the matcher finds now (an earlier row may have created it).
  let company: Company | null = row.matchedCompanyId === null
    ? null
    : await tx.company.findUnique({ where: { id: row.matchedCompanyId } });
  if (!company) {
    const [hit] = await findExistingCompanies(tx, [f]);
    if (hit) company = await tx.company.findUnique({ where: { id: hit.id } });
  }
  let companyCreated = false;
  if (!company) {
    const ownEmail = clean(own.email)?.toLowerCase() ?? null;
    // The domain from the row's own website / email, or from a research website accepted below (with its provenance);
    // never from a research email alone.
    const key = companyKeyOf({
      companyName, country, email: own.email,
      website: has(own.website) ? own.website : fromResearch.includes('website') ? f.website : undefined,
    });
    const industry = await industryValue(tx, clean(own.industry));
    // The company's own columns come from the row's own values; research values reach it only through step 4 (a
    // country from research, which a company cannot be created without, is recorded there as accepted).
    const data = companyDataFromLead({
      companyName, website: withScheme(clean(own.website)), businessEmail: isGenericEmail(ownEmail) ? ownEmail : null, country,
      city: clean(own.city),
    }, ctx.user.id);
    company = await tx.company.create({
      data: { ...data, domain: key?.startsWith('d:') ? key.slice(2) : null, industry },
    });
    companyCreated = true;
  }

  // 2. Contact: matched on the company (reused untouched), else a new one when the row names a person.
  const email = clean(f.email)?.toLowerCase() ?? null;
  const contactName = clean(f.contactName);
  let contact = await findContactOnCompany(tx, company.id, { email, name: contactName });
  // One lead per person: a person who already has a lead gets no second one. Nothing is created for the row; it is
  // left out, saying why (rows to fix: "this person already has their own lead").
  if (contact && (await tx.lead.count({ where: { contactId: contact.id } })) > 0) {
    await tx.importRow.update({ where: { id: row.id }, data: { outcome: 'Skipped', outcomeCode: 'person_has_lead' } });
    return null;
  }
  let contactCreated = false;
  if (!contact && contactName) {
    const { firstName, lastName } = splitName(contactName);
    if (firstName) {
      const phone = clean(f.phone);
      const primary = companyCreated && (await tx.contact.count({ where: { companyId: company.id, isPrimary: true } })) === 0;
      // An address on the suppression list (a deleted lead or contact opted out): unsubscribed from the start.
      const listed = (await suppressed(tx, [email])).size > 0;
      contact = await tx.contact.create({
        data: {
          companyId: company.id, firstName, lastName, designation: clean(f.designation), businessEmail: email,
          phone, phoneNormalised: normalisePhone(phone) || null, isPrimary: primary, unsubscribedAt: listed ? new Date() : null,
        },
      });
      contactCreated = true;
    }
  }
  // An inactive contact is never linked to a new lead (and not duplicated either).
  const linkedContact = contact && contact.isActive ? contact : null;

  // 3. Lead.
  const ownIndustry = clean(own.industry);
  const industryNote = ownIndustry && !(await industryValue(tx, ownIndustry)) ? `Industry: ${ownIndustry}` : null;
  const notes = [clean(own.notes), industryNote].filter(Boolean).join('\n') || null;
  const created = await createLeadWithCompany(tx, {
    leadType: batch.leadType as LeadType, companyName, website: withScheme(clean(f.website)), businessEmail: email, phone: clean(f.phone),
    country, city: clean(f.city), leadSource: IMPORT_LEAD_SOURCE, importBatch: batch.number,
    outreachLanguage: batch.language as 'en' | 'es', priority: 'Medium', status: 'New', nextFollowUp: null, notes,
    linkCompanyId: company.id, contactId: linkedContact?.id, createCompany: false,
  }, ctx.user, { quiet: true, trustedLink: true, noDefaultContact: true });
  await auditCreatedLead(tx, ctx.user.id, {
    lead: created.lead, createdCompanyId: companyCreated ? company.id : null, createdContactId: contactCreated ? contact!.id : null,
  });
  const lead = created.lead;

  // 4. Research values.
  const research = researchOf(row);
  const forCompany = companyResearch(own, research);
  if (forCompany.length > 0 || has(research.industry?.value)) {
    await tx.$executeRaw`SELECT 1 FROM companies WHERE id = ${company.id} FOR UPDATE`;
    company = await tx.company.findUniqueOrThrow({ where: { id: company.id } });
  }
  let runId: number | null = null;
  const researchCountry = research.country;
  if (companyCreated && fromResearch.includes('country') && researchCountry) {
    // The new company's country came from research ("Accept" ticked): recorded as an accepted suggestion, as release 4.
    runId = await importRun(tx, company!, batch, lead.id, ctx.user.id);
    const s = await tx.enrichmentSuggestion.create({
      data: {
        runId, companyId: company!.id, field: 'country', label: 'Country', value: country, confidence: researchCountry.confidence,
        sourceUrl: researchCountry.sourceUrl, sourceLabel: researchCountry.sourceLabel.slice(0, 200),
      },
    });
    company = await applySuggestion(tx, ctx.user, s, company!);
  }
  for (const [column, v] of forCompany) {
    if (isFieldLocked(company!, column)) continue;
    runId ??= await importRun(tx, company!, batch, lead.id, ctx.user.id);
    const value = column === 'website' ? withScheme(v.value.trim())! : column === 'businessEmail' ? v.value.trim().toLowerCase() : v.value.trim();
    await tx.enrichmentSuggestion.updateMany({ where: { companyId: company!.id, decision: 'pending', field: column }, data: { decision: 'superseded' } });
    const s = await tx.enrichmentSuggestion.create({
      data: {
        runId, companyId: company!.id, field: column, label: researchFieldLabel(column), value, confidence: v.confidence,
        sourceUrl: v.sourceUrl, sourceLabel: v.sourceLabel.slice(0, 200),
      },
    });
    if (acceptable(v, ctx.acceptHigh)) company = await applySuggestion(tx, ctx.user, s, company!);
  }
  if (runId !== null) {
    const n = await tx.enrichmentSuggestion.count({ where: { runId } });
    await tx.enrichmentRun.update({ where: { id: runId }, data: { result: `${n} suggestion${n === 1 ? '' : 's'}` } });
  }
  const foundIndustry = clean(research.industry?.value);
  if (foundIndustry && !has(company!.aiIndustry)) {
    const before = company!.aiIndustry;
    company = await tx.company.update({ where: { id: company!.id }, data: { aiIndustry: foundIndustry.slice(0, 200) } });
    await audit(tx, {
      entityType: 'company', entityId: company.id, action: 'update', userId: ctx.user.id,
      before: { aiIndustry: before }, after: { aiIndustry: company.aiIndustry, importBatch: batch.number },
    });
  }
  // Contact values (and a country) research found that were not used: listed on the lead, never written.
  const used = new Set(fromResearch.filter((k) => contactCreated || (k !== 'contactName' && k !== 'designation')));
  const lines: string[] = [];
  for (const field of ['contactName', 'designation', 'email', 'phone', 'country'] as const) {
    const v = research[field];
    if (!v || !has(v.value) || has(own[field]) || used.has(field)) continue;
    if (field === 'email' && isGenericEmail(v.value)) continue; // a company mailbox: a suggestion above
    lines.push(`${importColumnLabel(field, 'en')}: ${v.value.trim()} · ${v.sourceUrl} · ${v.confidence}%`);
  }
  if (lines.length > 0) {
    await tx.leadActivity.create({
      data: { leadId: lead.id, activityType: 'ai', title: 'Research found (not verified)', body: lines.join('\n'), byUserId: null },
    });
  }
  // Research values accepted ("Accept" ticked, 80% or more) onto the lead and a new contact: where each came from.
  const acceptedLines: string[] = [];
  for (const field of ['website', 'country', 'city', 'contactName', 'designation', 'email', 'phone'] as const) {
    const v = research[field];
    if (!v || !used.has(field)) continue;
    acceptedLines.push(`${importColumnLabel(field, 'en')}: ${v.value.trim()} · ${v.sourceUrl} · ${v.confidence}%`);
  }
  if (acceptedLines.length > 0) {
    await tx.leadActivity.create({
      data: { leadId: lead.id, activityType: 'ai', title: 'Accepted from research', body: acceptedLines.join('\n'), byUserId: null },
    });
  }

  // 5. The row: links, outcome and the records' stamps as they are now.
  const [leadNow, companyNow, contactNow] = await Promise.all([
    tx.lead.findUniqueOrThrow({ where: { id: lead.id }, select: { updatedAt: true } }),
    tx.company.findUniqueOrThrow({ where: { id: company!.id }, select: { updatedAt: true } }),
    linkedContact ? tx.contact.findUniqueOrThrow({ where: { id: linkedContact.id }, select: { updatedAt: true } }) : null,
  ]);
  const companyStamp = companyNow.updatedAt.toISOString();
  await tx.importRow.update({
    where: { id: row.id },
    data: {
      leadId: lead.id, companyId: company!.id, contactId: linkedContact?.id ?? null, companyCreated, contactCreated,
      stamps: { lead: leadNow.updatedAt.toISOString(), company: companyStamp, contact: contactNow?.updatedAt.toISOString() ?? null },
      outcome: 'Imported', outcomeCode: null, error: null, importedAt: new Date(),
    },
  });
  await tx.$executeRaw`
    UPDATE import_rows SET stamps = jsonb_set(stamps, '{company}', to_jsonb(${companyStamp}::text))
    WHERE batch_id = ${batch.id} AND company_id = ${company!.id} AND id <> ${row.id} AND stamps IS NOT NULL`;
  return { leadId: lead.id, companyId: company!.id, contactId: linkedContact?.id ?? null, companyCreated, contactCreated };
}
