/**
 * One-time split for one lead per person (CLI `cli/lead-split.ts`, run once after the release is installed; spec
 * section 3). For each company that has a lead, each of its contacts (active or not) with no lead of their own gets
 * one, made from the company's main lead (`createLeadForPerson`): the main lead's owner, creator and created date,
 * status Contacted when a stored email from a team member to the person's address exists, else New, a first line
 * "Split from LD-…" (system, dated now) and an assignment row "split from LD-…" (by: system). Then that person's
 * history follows them from the company's leads to their new lead:
 *  - every stored email whose person (lead panel rule, `personAddress`: sender, then first To, then first Cc, among the
 *    company's contacts, team addresses never) is a person who got a lead now, with every other copy of that email
 *    (same internet message id) on the company's leads, and `contact_id` = the person;
 *  - the `email` timeline lines related to a moved row, and the email follow-up tasks made from a moved row (found
 *    through the task's create audit row, `after.emailMessageId`, written by the send); each touched lead's follow-up
 *    task is re-synced (`syncFollowUpTask`);
 *  - quotations and Mailer recipients whose contact is the person, with the timeline lines related to the quotation.
 * Mail of the main lead's own person, of a person who already had a lead, or with no company person stays, as do
 * company-level lines, other tasks, projects and calendar events. Finally the person of every Won lead who is not a
 * customer yet becomes one (`markCustomer`).
 *
 * `--apply` commits one transaction per company (and one for the customers); the dry run makes exactly the same
 * writes in one transaction and rolls it back, so its counts are what `--apply` does. Logs counts only (never names,
 * addresses or subjects). Safe to run again: a second run creates 0 and moves 0.
 */
import type { Prisma, PrismaClient } from '@prisma/client';
import { audit } from '../audit.js';
import { normaliseAddress } from '../mail/leadMail.js';
import { personAddress } from '../mail/leadPanel.js';
import { UNSENT_STATUSES, lockLeadTimeline, teamSenders } from '../mail/leadTimeline.js';
import { createLeadForPerson, mainLeadOf, markCustomer } from './person.js';
import { syncFollowUpTask } from './service.js';

type Tx = Prisma.TransactionClient;

export interface SplitCounts {
  /** Companies that got at least one new lead. */
  companies: number;
  /** Leads created. */
  leads: number;
  /** New leads that start as Contacted. */
  contacted: number;
  /** Emails moved (copies of one email, by internet message id, count once). */
  emails: number;
  /** Timeline lines moved (email and quotation lines). */
  lines: number;
  /** Email follow-up tasks moved. */
  tasks: number;
  quotations: number;
  /** Mailer recipient rows moved. */
  recipients: number;
  /** People of Won leads made customers. */
  customers: number;
}

/** One company holds the timeline locks of its leads for its whole transaction (live: at most 21 people a company). */
const COMPANY_TX = { maxWait: 30_000, timeout: 5 * 60_000 };
/** The dry run holds one transaction for every company. */
const DRY_RUN_TX = { maxWait: 30_000, timeout: 30 * 60_000 };

/** Thrown at the end of the dry run to roll its transaction back. */
class DryRunRollback extends Error {}

export const SPLIT_USAGE = 'usage: lead-split [--dry-run | --apply]  (no flag = dry run)';

/**
 * CLI arguments of `cli/lead-split.ts`. The real run needs an explicit `--apply`; no flag or `--dry-run` is a dry run.
 * An unknown argument, or `--apply` with `--dry-run`, is an error (so a mistyped flag never writes).
 */
export function parseSplitArgs(argv: string[]): { apply: boolean } | { error: string } {
  const known = new Set(['--dry-run', '--apply']);
  const unknown = argv.filter((a) => !known.has(a));
  if (unknown.length > 0) return { error: `unknown argument: ${unknown.join(' ')}` };
  if (argv.includes('--apply') && argv.includes('--dry-run')) return { error: '--apply and --dry-run together' };
  return { apply: argv.includes('--apply') };
}

/** Companies with at least one lead and at least one contact without a lead of their own, lowest id first. */
async function companiesToSplit(db: PrismaClient | Tx): Promise<number[]> {
  const rows = await db.$queryRaw<{ companyId: number }[]>`
    SELECT DISTINCT c.company_id AS "companyId" FROM contacts c
    WHERE NOT EXISTS (SELECT 1 FROM leads l WHERE l.contact_id = c.id)
      AND EXISTS (SELECT 1 FROM leads l WHERE l.company_id = c.company_id)
    ORDER BY 1`;
  return rows.map((r) => r.companyId);
}

/** True when a stored email (not a draft, queued or failed send) from a team address went to `address` (To, Cc or Bcc). */
async function teamEmailed(tx: Tx, address: string, senders: string[]): Promise<boolean> {
  const [row] = await tx.$queryRaw<{ found: boolean }[]>`
    SELECT EXISTS (
      SELECT 1 FROM email_messages e
      WHERE lower(trim(e.from_address)) = ANY(${senders}::text[])
        AND e.folder <> 'drafts' AND e.status <> ALL(${UNSENT_STATUSES}::text[])
        AND EXISTS (
          SELECT 1 FROM jsonb_array_elements_text(e.to_addresses || e.cc_addresses || e.bcc_addresses) AS a(addr)
          WHERE lower(trim(a.addr)) = ${address}
        )
    ) AS found`;
  return row?.found ?? false;
}

/** Groups `ids` by the lead they move to and moves them with `move(leadId, ids)`. */
async function moveGrouped(target: Map<number, number>, move: (leadId: number, ids: number[]) => Promise<unknown>): Promise<void> {
  const byLead = new Map<number, number[]>();
  for (const [id, leadId] of target) byLead.set(leadId, [...(byLead.get(leadId) ?? []), id]);
  for (const [leadId, ids] of byLead) await move(leadId, ids);
}

async function splitCompany(tx: Tx, companyId: number, senders: Map<string, number>, counts: SplitCounts): Promise<void> {
  const leadIds = (await tx.lead.findMany({ where: { companyId }, select: { id: true }, orderBy: { id: 'asc' } })).map((l) => l.id);
  if (leadIds.length === 0) return;
  // The timeline lock of every lead whose lines may move, lowest id first (as logLeadMail takes one): a sync storing
  // or logging a lead email for this company meanwhile waits for the split. The new leads are not visible to anyone
  // until commit, so they need none.
  for (const id of leadIds) await lockLeadTimeline(tx, id);
  const people = await tx.contact.findMany({ where: { companyId, leads: { none: {} } }, orderBy: { id: 'asc' } });
  if (people.length === 0) return;
  const main = (await mainLeadOf(tx, companyId))!;
  const senderList = [...senders.keys()];

  // 1. A lead for each person.
  const leadOf = new Map<number, number>(); // contact id → new lead id
  for (const person of people) {
    const address = normaliseAddress(person.businessEmail ?? '');
    const contacted = address !== '' && (await teamEmailed(tx, address, senderList));
    const lead = await createLeadForPerson(tx, person, {
      createdById: main.createdById, status: contacted ? 'Contacted' : 'New', createdAt: main.createdAt, note: `split from ${main.number}`,
    });
    // Its first line says where it came from, by the system (createLeadForPerson wrote "Lead created" by the creator).
    await tx.leadActivity.updateMany({
      where: { leadId: lead.id, activityType: 'created' }, data: { title: `Split from ${main.number}`, byUserId: null },
    });
    await audit(tx, { entityType: 'lead', entityId: lead.id, action: 'create', userId: null, after: { number: lead.number, contactId: person.id, splitFrom: main.number } });
    leadOf.set(person.id, lead.id);
    counts.leads += 1;
    if (contacted) counts.contacted += 1;
  }
  counts.companies += 1;

  // 2. Mail: the person in each email of the company's leads (any of the company's contacts, the active one and then
  // the lowest id first for a shared address; team addresses never). Only people who got a lead now take mail.
  const contacts = await tx.contact.findMany({
    where: { companyId, businessEmail: { not: null } }, select: { id: true, businessEmail: true }, orderBy: [{ isActive: 'desc' }, { id: 'asc' }],
  });
  const contactAt = new Map<string, number>();
  for (const c of contacts) {
    const address = normaliseAddress(c.businessEmail!);
    if (address && !contactAt.has(address)) contactAt.set(address, c.id);
  }
  const rows = await tx.emailMessage.findMany({
    where: { leadId: { in: leadIds } }, select: { id: true, messageId: true, fromAddress: true, toAddresses: true, ccAddresses: true },
    orderBy: { id: 'asc' },
  });
  const rowTarget = new Map<number, number>(); // email row id → new lead id
  const emailTarget = new Map<string, number>(); // internet message id → new lead id
  for (const r of rows) {
    const address = personAddress(
      { from: r.fromAddress, to: r.toAddresses as string[], cc: r.ccAddresses as string[] },
      (a) => !senders.has(a) && contactAt.has(a),
    );
    const target = address ? leadOf.get(contactAt.get(address)!) : undefined;
    if (target === undefined) continue;
    rowTarget.set(r.id, target);
    if (r.messageId !== null && !emailTarget.has(r.messageId)) emailTarget.set(r.messageId, target);
  }
  // Every copy of a moving email moves with it.
  for (const r of rows) {
    if (!rowTarget.has(r.id) && r.messageId !== null && emailTarget.has(r.messageId)) rowTarget.set(r.id, emailTarget.get(r.messageId)!);
  }
  const contactOfLead = new Map([...leadOf].map(([contactId, leadId]) => [leadId, contactId]));
  await moveGrouped(rowTarget, (leadId, ids) =>
    tx.emailMessage.updateMany({ where: { id: { in: ids } }, data: { leadId, contactId: contactOfLead.get(leadId)! } }));
  counts.emails += new Set(rows.filter((r) => rowTarget.has(r.id)).map((r) => r.messageId ?? `row:${r.id}`)).size;

  const movedRows = [...rowTarget.keys()];
  const touched = new Set<number>();
  if (movedRows.length > 0) {
    // 3. Email lines whose related row moved.
    const lines = await tx.leadActivity.findMany({
      where: { leadId: { in: leadIds }, activityType: 'email', relatedType: 'email_message', relatedId: { in: movedRows } },
      select: { id: true, relatedId: true },
    });
    await moveGrouped(new Map(lines.map((l) => [l.id, rowTarget.get(l.relatedId!)!])), (leadId, ids) =>
      tx.leadActivity.updateMany({ where: { id: { in: ids } }, data: { leadId } }));
    counts.lines += lines.length;

    // 4. Email follow-up tasks made from a moved row (the send's task create audit row names the row).
    const made = await tx.$queryRaw<{ taskId: string; emailMessageId: string }[]>`
      SELECT entity_id AS "taskId", after->>'emailMessageId' AS "emailMessageId" FROM audit_logs
      WHERE entity_type = 'task' AND action = 'create' AND after->>'emailMessageId' = ANY(${movedRows.map(String)}::text[])`;
    const fromRow = new Map(made.map((m) => [Number(m.taskId), Number(m.emailMessageId)]));
    const tasks = fromRow.size === 0 ? [] : await tx.task.findMany({
      where: { id: { in: [...fromRow.keys()] }, leadId: { in: leadIds }, origin: 'email_follow_up' }, select: { id: true, leadId: true },
    });
    const taskTarget = new Map(tasks.map((t) => [t.id, rowTarget.get(fromRow.get(t.id)!)!]));
    await moveGrouped(taskTarget, (leadId, ids) => tx.task.updateMany({ where: { id: { in: ids } }, data: { leadId } }));
    for (const t of tasks) touched.add(t.leadId!).add(taskTarget.get(t.id)!);
    counts.tasks += tasks.length;
  }

  // 5. Quotations and Mailer recipients of the people, and the quotation lines.
  const personIds = [...leadOf.keys()];
  const quotations = await tx.quotation.findMany({
    where: { leadId: { in: leadIds }, contactId: { in: personIds } }, select: { id: true, contactId: true },
  });
  const quotationTarget = new Map(quotations.map((q) => [q.id, leadOf.get(q.contactId!)!]));
  await moveGrouped(quotationTarget, (leadId, ids) => tx.quotation.updateMany({ where: { id: { in: ids } }, data: { leadId } }));
  counts.quotations += quotations.length;
  if (quotations.length > 0) {
    const lines = await tx.leadActivity.findMany({
      where: { leadId: { in: leadIds }, relatedType: 'quotation', relatedId: { in: [...quotationTarget.keys()] } },
      select: { id: true, relatedId: true },
    });
    await moveGrouped(new Map(lines.map((l) => [l.id, quotationTarget.get(l.relatedId!)!])), (leadId, ids) =>
      tx.leadActivity.updateMany({ where: { id: { in: ids } }, data: { leadId } }));
    counts.lines += lines.length;
  }
  const recipients = await tx.emailCampaignRecipient.findMany({
    where: { leadId: { in: leadIds }, contactId: { in: personIds } }, select: { id: true, contactId: true },
  });
  await moveGrouped(new Map(recipients.map((r) => [r.id, leadOf.get(r.contactId!)!])), (leadId, ids) =>
    tx.emailCampaignRecipient.updateMany({ where: { id: { in: ids } }, data: { leadId } }));
  counts.recipients += recipients.length;

  // 6. A moved email follow-up task may have stood in for its old lead's follow-up task: keep both leads in step.
  for (const id of [...touched].sort((a, b) => a - b)) {
    await syncFollowUpTask(tx, await tx.lead.findUniqueOrThrow({ where: { id } }));
  }
}

/** The people of Won leads who are not customers yet become customers. */
async function markWonCustomers(tx: Tx, counts: SplitCounts): Promise<void> {
  const won = await tx.lead.findMany({
    where: { status: 'Won', contactId: { not: null }, contact: { customerSince: null } },
    select: { id: true, contactId: true, companyId: true, businessEmail: true }, orderBy: { id: 'asc' },
  });
  for (const lead of won) await markCustomer(tx, lead, { userId: null });
  counts.customers += won.length;
}

async function splitAll(db: PrismaClient | Tx, inTx: (fn: (tx: Tx) => Promise<void>) => Promise<void>): Promise<SplitCounts> {
  const counts: SplitCounts = { companies: 0, leads: 0, contacted: 0, emails: 0, lines: 0, tasks: 0, quotations: 0, recipients: 0, customers: 0 };
  const senders = await teamSenders(db);
  for (const companyId of await companiesToSplit(db)) await inTx((tx) => splitCompany(tx, companyId, senders, counts));
  await inTx((tx) => markWonCustomers(tx, counts));
  return counts;
}

export async function splitLeads(db: PrismaClient, opts: { apply: boolean; log: (line: string) => void }): Promise<SplitCounts> {
  let counts: SplitCounts;
  if (opts.apply) {
    counts = await splitAll(db, async (fn) => { await db.$transaction(fn, COMPANY_TX); });
  } else {
    let predicted: SplitCounts | undefined;
    try {
      await db.$transaction(async (tx) => {
        predicted = await splitAll(tx, (fn) => fn(tx));
        throw new DryRunRollback();
      }, DRY_RUN_TX);
    } catch (err) {
      if (!(err instanceof DryRunRollback)) throw err;
    }
    counts = predicted!;
  }
  opts.log(
    `lead-split: ${opts.apply ? 'applied' : 'dry run'} companies=${counts.companies} leads=${counts.leads} contacted=${counts.contacted} `
      + `emails=${counts.emails} lines=${counts.lines} tasks=${counts.tasks} quotations=${counts.quotations} `
      + `recipients=${counts.recipients} customers=${counts.customers}`,
  );
  return counts;
}
