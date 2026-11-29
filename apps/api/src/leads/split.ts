/**
 * One-time split for one lead per person (CLI `cli/lead-split.ts`, run after the release is installed, again until it
 * shows 0; spec section 3). For each company that has a lead:
 *  1. Each of its contacts (active or not) with no lead of their own gets one. A lead of the company with no person
 *     whose business email is the contact's address (trimmed, any case) is linked to them, as adding the person does
 *     (`linkWaitingLead`: an open, unarchived one first, then the lowest id; it keeps its status, owner and dates; a
 *     system line "Contact switched to …" and an audit row). Else one is made from the company's main lead
 *     (`createLeadForPerson`): the main lead's owner, creator and created date, status Contacted when a stored email
 *     from a team member to the person's address exists, else New, a first line "Split from LD-…" (system, dated now)
 *     and an assignment row "split from LD-…" (by: system).
 *  2. Every email row on one of the company's leads goes to the company lead of its person (lead panel rule,
 *     `personAddress`: sender, then first To, then first Cc, among the company's contacts, team addresses never), when
 *     that is not the lead it is on; every other copy of that email (same internet message id) on the company's leads
 *     goes with it, and `contact_id` becomes the person. Rows with no company person with a lead stay.
 *  3. The `email` timeline lines related to a moved row, and the email follow-up tasks made from a moved row (found
 *     through the task's create audit row, `after.emailMessageId`, written by the send), move with it. A moved task
 *     that stood in for its old lead's next follow-up takes the date with it when the new lead has none (`moveFollowUp`).
 *  4. Quotations and Mailer recipients whose contact has a lead at the company move to that lead, with the timeline
 *     lines related to the quotation.
 * Company-level lines, other tasks, projects and calendar events stay. Finally the person of every Won lead who is not
 * a customer yet becomes one (`markCustomer`).
 *
 * Every move is "to the person's own lead", so it holds again on a re-run: mail stored for a company while it was being
 * split (on the company lead) is moved by the next run. `--apply` commits one transaction per company (and one for the
 * customers); the dry run makes exactly the same writes in one transaction and rolls it back, so its counts are what
 * `--apply` does. Counts are actual changes, so a run with nothing left to do reports 0 everywhere. Logs counts only
 * (never names, addresses or subjects).
 */
import { Prisma, type Contact, type PrismaClient } from '@prisma/client';
import { CLOSED_STATUSES, isClosedStatus } from '@dait-crm/shared';
import { audit } from '../audit.js';
import { normaliseAddress } from '../mail/leadMail.js';
import { personAddress } from '../mail/leadPanel.js';
import { UNSENT_STATUSES, lockLeadTimeline, teamSenders } from '../mail/leadTimeline.js';
import { createLeadForPerson, mainLeadOf, markCustomer } from './person.js';
import { syncFollowUpTask } from './service.js';

type Tx = Prisma.TransactionClient;

export interface SplitCounts {
  /** Companies where anything changed. */
  companies: number;
  /** Leads created. */
  leads: number;
  /** Leads of the company with no person, linked to the person with their address (instead of creating one). */
  linked: number;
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

/**
 * Email row `e` (on lead `l`) may have to move: one of its participants (sender, To, Cc) is a contact of `l`'s company
 * with a lead at that company other than `l`. A superset of the rows that move (the panel rule picks the exact person in
 * code), so no row that has to move is missed and settled companies are not scanned.
 */
const ROW_CANDIDATE = Prisma.sql`EXISTS (
  SELECT 1 FROM contacts c JOIN leads pl ON pl.contact_id = c.id
  WHERE c.company_id = l.company_id AND pl.company_id = l.company_id AND pl.id <> e.lead_id
    AND c.business_email IS NOT NULL
    AND lower(trim(c.business_email)) IN (
      SELECT lower(trim(p.addr)) FROM jsonb_array_elements_text(jsonb_build_array(e.from_address) || e.to_addresses || e.cc_addresses) AS p(addr)
    )
)`;

/**
 * Companies with work to do, lowest id first: at least one lead, and a contact without a lead of their own, an email
 * row that may have to move (ROW_CANDIDATE), or a quotation or Mailer recipient on one of its leads whose contact has
 * another lead there.
 */
async function companiesToScan(db: PrismaClient | Tx): Promise<number[]> {
  const rows = await db.$queryRaw<{ companyId: number }[]>`
    SELECT c.company_id AS "companyId" FROM contacts c
    WHERE NOT EXISTS (SELECT 1 FROM leads l WHERE l.contact_id = c.id)
      AND EXISTS (SELECT 1 FROM leads l WHERE l.company_id = c.company_id)
    UNION
    SELECT l.company_id FROM email_messages e JOIN leads l ON l.id = e.lead_id
    WHERE l.company_id IS NOT NULL AND ${ROW_CANDIDATE}
    UNION
    SELECT l.company_id FROM quotations q JOIN leads l ON l.id = q.lead_id
    JOIN leads pl ON pl.contact_id = q.contact_id AND pl.company_id = l.company_id AND pl.id <> l.id
    WHERE l.company_id IS NOT NULL
    UNION
    SELECT l.company_id FROM email_campaign_recipients r JOIN leads l ON l.id = r.lead_id
    JOIN leads pl ON pl.contact_id = r.contact_id AND pl.company_id = l.company_id AND pl.id <> l.id
    WHERE l.company_id IS NOT NULL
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

const sameDay = (a: Date | null, b: Date | null) => a !== null && b !== null && a.getTime() === b.getTime();

/**
 * The follow-up date follows the conversation: when the moved email follow-up task `task` stood in for its old lead
 * `fromId`'s next follow-up (due that day) and nothing open on that lead is due that day any more (another email
 * follow-up task or a follow-up task), the old lead's date is cleared (audited, by the system) and its follow-up task
 * re-synced, and the new lead `toId` takes the date when it has none (and is open), with its follow-up task re-synced. A
 * new lead that has its own date (one added by hand before the split) keeps it and its own follow-up task: the moved
 * task is still on it. Otherwise the old lead keeps its date and neither lead is touched, so the split never creates a
 * follow-up task on the old lead.
 */
async function moveFollowUp(tx: Tx, task: { id: number; dueDate: Date; isDone: boolean }, fromId: number, toId: number): Promise<void> {
  if (task.isDone) return;
  const from = await tx.lead.findUniqueOrThrow({ where: { id: fromId } });
  if (!sameDay(from.nextFollowUp, task.dueDate)) return;
  const remaining = await tx.task.count({
    where: { leadId: fromId, isDone: false, dueDate: task.dueDate, origin: { in: ['email_follow_up', 'follow_up'] } },
  });
  if (remaining > 0) return;
  const clearedFrom = await tx.lead.update({ where: { id: fromId }, data: { nextFollowUp: null } });
  await audit(tx, {
    entityType: 'lead', entityId: fromId, action: 'update', userId: null,
    before: { nextFollowUp: from.nextFollowUp }, after: { nextFollowUp: null, movedWithTaskId: task.id, toLeadId: toId },
  });
  await syncFollowUpTask(tx, clearedFrom);
  const to = await tx.lead.findUniqueOrThrow({ where: { id: toId } });
  if (to.nextFollowUp === null && to.archivedAt === null && !isClosedStatus(to.status)) {
    const datedTo = await tx.lead.update({ where: { id: toId }, data: { nextFollowUp: task.dueDate } });
    await audit(tx, {
      entityType: 'lead', entityId: toId, action: 'update', userId: null,
      before: { nextFollowUp: to.nextFollowUp }, after: { nextFollowUp: task.dueDate, fromLeadId: fromId, taskId: task.id },
    });
    await syncFollowUpTask(tx, datedTo);
  }
}

/**
 * Links `person` to a lead of their company with no person whose business email is their address (lower(trim()) on
 * both sides), as POST /contacts does for a person added later (`linkNewPerson`): an open, unarchived lead first, then
 * the lowest id. The lead keeps its status, owner and dates; Do not email when the person is unsubscribed; a line
 * "Contact switched to …" and an audit row, both by the system. Returns the lead's id, or null when there is none.
 */
async function linkWaitingLead(tx: Tx, person: Contact, address: string): Promise<number | null> {
  if (address === '') return null;
  const [waiting] = await tx.$queryRaw<{ id: number }[]>`
    SELECT l.id FROM leads l
    WHERE l.company_id = ${person.companyId} AND l.contact_id IS NULL
      AND l.business_email IS NOT NULL AND lower(trim(l.business_email)) = ${address}
    ORDER BY (l.archived_at IS NULL AND l.status <> ALL(${[...CLOSED_STATUSES]}::text[])) DESC, l.id ASC
    LIMIT 1`;
  if (!waiting) return null;
  await tx.lead.update({ where: { id: waiting.id }, data: { contactId: person.id, ...(person.unsubscribedAt ? { doNotEmail: true } : {}) } });
  const name = `${person.firstName} ${person.lastName}`.trim();
  await tx.leadActivity.create({ data: { leadId: waiting.id, activityType: 'assign', title: `Contact switched to ${name}`, byUserId: null } });
  await audit(tx, {
    entityType: 'lead', entityId: waiting.id, action: 'update', userId: null, before: { contactId: null }, after: { contactId: person.id, linkedBySplit: true },
  });
  return waiting.id;
}

async function splitCompany(tx: Tx, companyId: number, senders: Map<string, number>, counts: SplitCounts): Promise<void> {
  const leadIds = (await tx.lead.findMany({ where: { companyId }, select: { id: true }, orderBy: { id: 'asc' } })).map((l) => l.id);
  if (leadIds.length === 0) return;
  // The timeline lock of every lead whose lines may move, lowest id first (as logLeadMail takes one): logging a lead
  // email for this company waits for the split. (A row sync stores meanwhile lands on the company lead; the next run
  // moves it.) The new leads are not visible to anyone until commit, so they need none.
  for (const id of leadIds) await lockLeadTimeline(tx, id);
  const before = { ...counts };

  // 1. A lead for each person without one.
  const people = await tx.contact.findMany({ where: { companyId, leads: { none: {} } }, orderBy: { id: 'asc' } });
  const main = people.length > 0 ? (await mainLeadOf(tx, companyId))! : null;
  const senderList = [...senders.keys()];
  const created: number[] = [];
  for (const person of people) {
    const address = normaliseAddress(person.businessEmail ?? '');
    const linked = await linkWaitingLead(tx, person, address);
    if (linked !== null) {
      counts.linked += 1;
      continue;
    }
    const contacted = address !== '' && (await teamEmailed(tx, address, senderList));
    const lead = await createLeadForPerson(tx, person, {
      createdById: main!.createdById, status: contacted ? 'Contacted' : 'New', createdAt: main!.createdAt, note: `split from ${main!.number}`,
    });
    // Its first line says where it came from, by the system (createLeadForPerson wrote "Lead created" by the creator).
    await tx.leadActivity.updateMany({
      where: { leadId: lead.id, activityType: 'created' }, data: { title: `Split from ${main!.number}`, byUserId: null },
    });
    await audit(tx, { entityType: 'lead', entityId: lead.id, action: 'create', userId: null, after: { number: lead.number, contactId: person.id, splitFrom: main!.number } });
    created.push(lead.id);
    counts.leads += 1;
    if (contacted) counts.contacted += 1;
  }
  const allLeadIds = [...leadIds, ...created];

  // The company lead of each person (leads_contact_id_unique: at most one), and the person at each address (the active
  // contact first, then the lowest id, for a shared address).
  const personLeads = await tx.lead.findMany({ where: { companyId, contactId: { not: null } }, select: { id: true, contactId: true } });
  const leadOf = new Map(personLeads.map((l) => [l.contactId!, l.id])); // contact id → its lead at this company
  const contactOfLead = new Map(personLeads.map((l) => [l.id, l.contactId!]));
  const contacts = await tx.contact.findMany({
    where: { companyId, businessEmail: { not: null } }, select: { id: true, businessEmail: true }, orderBy: [{ isActive: 'desc' }, { id: 'asc' }],
  });
  const contactAt = new Map<string, number>();
  for (const c of contacts) {
    const address = normaliseAddress(c.businessEmail!);
    if (address && !contactAt.has(address)) contactAt.set(address, c.id);
  }

  // 2. Mail: only the candidate rows are read (ROW_CANDIDATE), then the panel rule decides.
  const candidates = await tx.$queryRaw<{ id: number }[]>`
    SELECT e.id FROM email_messages e JOIN leads l ON l.id = e.lead_id
    WHERE l.company_id = ${companyId} AND ${ROW_CANDIDATE}`;
  const rows = candidates.length === 0 ? [] : await tx.emailMessage.findMany({
    where: { id: { in: candidates.map((c) => c.id) } },
    select: { id: true, leadId: true, messageId: true, fromAddress: true, toAddresses: true, ccAddresses: true },
    orderBy: { id: 'asc' },
  });
  const emailTarget = new Map<string, number>(); // internet message id → the lead of its person
  const personTarget = new Map<number, number>(); // row id → the lead of its person
  for (const r of rows) {
    const address = personAddress(
      { from: r.fromAddress, to: r.toAddresses as string[], cc: r.ccAddresses as string[] },
      (a) => !senders.has(a) && contactAt.has(a),
    );
    const target = address ? leadOf.get(contactAt.get(address)!) : undefined;
    if (target === undefined) continue;
    personTarget.set(r.id, target);
    if (r.messageId !== null && !emailTarget.has(r.messageId)) emailTarget.set(r.messageId, target);
  }
  const rowTarget = new Map<number, number>(); // row id → the lead it moves to (only rows that change lead)
  for (const r of rows) {
    // Every copy of one email goes to the same person's lead.
    const target = personTarget.get(r.id) ?? (r.messageId !== null ? emailTarget.get(r.messageId) : undefined);
    if (target === undefined || target === r.leadId) continue;
    rowTarget.set(r.id, target);
  }
  // Copies of a moving email that were not candidates themselves (same message id, on the company's leads).
  const movingIds = [...new Set(rows.filter((r) => rowTarget.has(r.id) && r.messageId !== null).map((r) => r.messageId!))];
  if (movingIds.length > 0) {
    const copies = await tx.emailMessage.findMany({
      where: { messageId: { in: movingIds }, leadId: { in: allLeadIds }, id: { notIn: [...rowTarget.keys()] } }, select: { id: true, leadId: true, messageId: true },
    });
    for (const c of copies) {
      const target = emailTarget.get(c.messageId!)!;
      if (target === c.leadId) continue;
      rowTarget.set(c.id, target);
    }
  }
  await moveGrouped(rowTarget, (leadId, ids) =>
    tx.emailMessage.updateMany({ where: { id: { in: ids } }, data: { leadId, contactId: contactOfLead.get(leadId)! } }));
  if (rowTarget.size > 0) {
    const moved = await tx.emailMessage.findMany({ where: { id: { in: [...rowTarget.keys()] } }, select: { id: true, messageId: true } });
    counts.emails += new Set(moved.map((r) => r.messageId ?? `row:${r.id}`)).size;
  }

  const movedRows = [...rowTarget.keys()];
  if (movedRows.length > 0) {
    // 3. Email lines whose related row moved (when not on its new lead already).
    const lines = await tx.leadActivity.findMany({
      where: { leadId: { in: allLeadIds }, activityType: 'email', relatedType: 'email_message', relatedId: { in: movedRows } },
      select: { id: true, leadId: true, relatedId: true },
    });
    const lineTarget = new Map(lines.filter((l) => l.leadId !== rowTarget.get(l.relatedId!)).map((l) => [l.id, rowTarget.get(l.relatedId!)!]));
    await moveGrouped(lineTarget, (leadId, ids) => tx.leadActivity.updateMany({ where: { id: { in: ids } }, data: { leadId } }));
    counts.lines += lineTarget.size;

    // Email follow-up tasks made from a moved row (the send's task create audit row names the row).
    const made = await tx.$queryRaw<{ taskId: string; emailMessageId: string }[]>`
      SELECT entity_id AS "taskId", after->>'emailMessageId' AS "emailMessageId" FROM audit_logs
      WHERE entity_type = 'task' AND action = 'create' AND after->>'emailMessageId' = ANY(${movedRows.map(String)}::text[])`;
    const fromRow = new Map(made.map((m) => [Number(m.taskId), Number(m.emailMessageId)]));
    const tasks = fromRow.size === 0 ? [] : await tx.task.findMany({
      where: { id: { in: [...fromRow.keys()] }, leadId: { in: allLeadIds }, origin: 'email_follow_up' },
      select: { id: true, leadId: true, dueDate: true, isDone: true }, orderBy: { id: 'asc' },
    });
    const moving = tasks.filter((t) => t.leadId !== rowTarget.get(fromRow.get(t.id)!));
    await moveGrouped(new Map(moving.map((t) => [t.id, rowTarget.get(fromRow.get(t.id)!)!])), (leadId, ids) =>
      tx.task.updateMany({ where: { id: { in: ids } }, data: { leadId } }));
    counts.tasks += moving.length;
    for (const t of moving) await moveFollowUp(tx, t, t.leadId!, rowTarget.get(fromRow.get(t.id)!)!);
  }

  // 4. Quotations and Mailer recipients whose contact has a lead at the company, and the quotation lines.
  const quotations = await tx.quotation.findMany({
    where: { leadId: { in: allLeadIds }, contactId: { in: [...leadOf.keys()] } }, select: { id: true, leadId: true, contactId: true },
  });
  const quotationTarget = new Map(quotations.filter((q) => q.leadId !== leadOf.get(q.contactId!)).map((q) => [q.id, leadOf.get(q.contactId!)!]));
  await moveGrouped(quotationTarget, (leadId, ids) => tx.quotation.updateMany({ where: { id: { in: ids } }, data: { leadId } }));
  counts.quotations += quotationTarget.size;
  if (quotationTarget.size > 0) {
    const lines = await tx.leadActivity.findMany({
      where: { leadId: { in: allLeadIds }, relatedType: 'quotation', relatedId: { in: [...quotationTarget.keys()] } },
      select: { id: true, leadId: true, relatedId: true },
    });
    const lineTarget = new Map(lines.filter((l) => l.leadId !== quotationTarget.get(l.relatedId!)).map((l) => [l.id, quotationTarget.get(l.relatedId!)!]));
    await moveGrouped(lineTarget, (leadId, ids) => tx.leadActivity.updateMany({ where: { id: { in: ids } }, data: { leadId } }));
    counts.lines += lineTarget.size;
  }
  const recipients = await tx.emailCampaignRecipient.findMany({
    where: { leadId: { in: allLeadIds }, contactId: { in: [...leadOf.keys()] } }, select: { id: true, leadId: true, contactId: true },
  });
  const recipientTarget = new Map(recipients.filter((r) => r.leadId !== leadOf.get(r.contactId!)).map((r) => [r.id, leadOf.get(r.contactId!)!]));
  await moveGrouped(recipientTarget, (leadId, ids) => tx.emailCampaignRecipient.updateMany({ where: { id: { in: ids } }, data: { leadId } }));
  counts.recipients += recipientTarget.size;

  const changed = (Object.keys(counts) as (keyof SplitCounts)[]).some((k) => counts[k] !== before[k]);
  if (changed) counts.companies += 1;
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
  const counts: SplitCounts = { companies: 0, leads: 0, linked: 0, contacted: 0, emails: 0, lines: 0, tasks: 0, quotations: 0, recipients: 0, customers: 0 };
  const senders = await teamSenders(db);
  for (const companyId of await companiesToScan(db)) await inTx((tx) => splitCompany(tx, companyId, senders, counts));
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
    `lead-split: ${opts.apply ? 'applied' : 'dry run'} companies=${counts.companies} leads=${counts.leads} linked=${counts.linked} contacted=${counts.contacted} `
      + `emails=${counts.emails} lines=${counts.lines} tasks=${counts.tasks} quotations=${counts.quotations} `
      + `recipients=${counts.recipients} customers=${counts.customers}`,
  );
  return counts;
}
