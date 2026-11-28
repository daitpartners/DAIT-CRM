import type { Lead, Prisma, PrismaClient, Task } from '@prisma/client';
import { checkDomain, defaultOutreachLanguage, isClosedStatus, normaliseCompanyName, normalisePhone, type LeadCreate } from '@dait-crm/shared';
import { pickAllocation } from '../allocation/pick.js';
import { findCompanyMatches } from '../companies/match.js';
import { assertCompanyVisible } from '../companies/visibility.js';
import type { AuthUser } from '../plugins/auth.js';
import { audit } from '../audit.js';
import { suppressed } from '../mailer/suppression.js';
import { ValidationError } from '../validate.js';
import { dateOnly, todayIn } from './dates.js';
import { notifyUser } from './notify.js';
import { markCustomer } from './person.js';

type Tx = Prisma.TransactionClient;

/**
 * A business rule refused the change. `code` is the API error code (`invalid_status`,
 * `reason_required`, `unknown_user`); routes map it to 400/409.
 */
export class RuleError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

const REASON_REQUIRED = new Set(['Lost', 'Not Relevant']);

async function assertStatus(tx: Tx, value: string): Promise<void> {
  const row = await tx.lookupValue.findFirst({ where: { group: 'lead_status', value, isActive: true }, select: { id: true } });
  if (!row) throw new RuleError('invalid_status');
}

/** Marks the lead's open tasks done with `closedReason`; returns how many were closed. */
export async function closeOpenTasks(tx: Tx, leadId: number, closedReason: string): Promise<number> {
  const { count } = await tx.task.updateMany({
    where: { leadId, isDone: false },
    data: { isDone: true, doneAt: new Date(), closedReason },
  });
  return count;
}

/**
 * The open email follow-up task (web-mail release 3) due on the lead's next follow-up day, earliest first: it stands
 * in for the lead's follow-up task (plan decision 6). None when the lead has no next follow-up.
 */
async function standInTask(db: Tx | PrismaClient, lead: Pick<Lead, 'id' | 'nextFollowUp'>): Promise<Task | null> {
  if (!lead.nextFollowUp) return null;
  return db.task.findFirst({
    where: { leadId: lead.id, origin: 'email_follow_up', isDone: false, dueDate: lead.nextFollowUp },
    orderBy: { id: 'asc' },
  });
}

/**
 * The lead's open follow-up task: the open `follow_up` task, else the open `email_follow_up` task due on
 * `lead.nextFollowUp` (earliest id), which stands in for it. Null when neither is open.
 */
export async function openFollowUpTask(db: Tx | PrismaClient, lead: Pick<Lead, 'id' | 'nextFollowUp'>): Promise<Task | null> {
  const own = await db.task.findFirst({ where: { leadId: lead.id, origin: 'follow_up', isDone: false }, orderBy: { id: 'asc' } });
  return own ?? standInTask(db, lead);
}

/**
 * Every standing-in email follow-up task due on or before `onOrBefore` (YYYY-MM-DD), one per lead: the rule of
 * openFollowUpTask (an open `email_follow_up` task due on the lead's next follow-up day, earliest id, on a lead with no
 * open `follow_up` task). For the follow-up counts and the Overdue tab, which count a stand-in as a follow-up task.
 */
export async function standInFollowUps(db: Tx | PrismaClient, onOrBefore: string): Promise<{ taskId: number; leadId: number; dueDate: Date }[]> {
  return db.$queryRaw<{ taskId: number; leadId: number; dueDate: Date }[]>`
    SELECT DISTINCT ON (t.lead_id) t.id AS "taskId", t.lead_id AS "leadId", t.due_date AS "dueDate"
    FROM tasks t JOIN leads l ON l.id = t.lead_id
    WHERE t.origin = 'email_follow_up' AND NOT t.is_done AND t.due_date = l.next_follow_up AND t.due_date <= ${onOrBefore}::date
      AND NOT EXISTS (SELECT 1 FROM tasks f WHERE f.lead_id = t.lead_id AND f.origin = 'follow_up' AND NOT f.is_done)
    ORDER BY t.lead_id, t.id`;
}

/**
 * Keeps the lead's single open follow-up task in step with `nextFollowUp` and the assignee:
 * re-dated / re-assigned when both are set, deleted otherwise. An open email follow-up task due on the same day
 * stands in for it: then no `follow_up` task is kept.
 */
export async function syncFollowUpTask(tx: Tx, lead: Lead): Promise<void> {
  const where = { leadId: lead.id, origin: 'follow_up', isDone: false };
  if (!lead.nextFollowUp || lead.assignedToId === null || (await standInTask(tx, lead))) {
    await tx.task.deleteMany({ where });
    return;
  }
  const data = { title: `Follow up · ${lead.companyName}`, dueDate: lead.nextFollowUp, assignedToId: lead.assignedToId };
  const open = await tx.task.findMany({ where, orderBy: { id: 'asc' }, select: { id: true } });
  if (open.length === 0) {
    await tx.task.create({ data: { ...data, leadId: lead.id, origin: 'follow_up' } });
    return;
  }
  await tx.task.update({ where: { id: open[0].id }, data });
  // Heal any duplicates left by an earlier race: one open follow-up task per lead.
  if (open.length > 1) await tx.task.deleteMany({ where: { id: { in: open.slice(1).map((t) => t.id) } } });
}

/**
 * Moves the lead to status `to`. No-op when unchanged. Lost / Not Relevant need a reason. Won
 * converts the lead, flags its company as a client and makes its person a customer (`markCustomer`, which may
 * create the person from the lead's email). Any closed status clears the follow-up
 * and closes the open tasks. Used by every path that changes status (stepper, Log call, close).
 */
export async function applyStatusChange(
  tx: Tx, lead: Lead, to: string, by: { userId: number | null }, opts: { reason?: string; sourceTitle?: string } = {},
): Promise<Lead> {
  await assertStatus(tx, to);
  if (to === lead.status) return lead;
  const reason = opts.reason?.trim() || undefined;
  if (REASON_REQUIRED.has(to) && !reason) throw new RuleError('reason_required');
  const from = lead.status;
  const closed = isClosedStatus(to);

  const data: Prisma.LeadUncheckedUpdateInput = { status: to };
  if (to === 'Won') data.convertedTo = 'client';
  if (closed) data.nextFollowUp = null;
  let updated = await tx.lead.update({ where: { id: lead.id }, data });

  await tx.leadActivity.create({
    data: {
      leadId: lead.id, activityType: 'status', title: `Status changed to ${to}`, statusFrom: from, statusTo: to,
      body: reason ?? opts.sourceTitle ?? null, byUserId: by.userId,
    },
  });

  if (to === 'Won') {
    let body = `Previous status ${from}.`;
    if (lead.companyId !== null) {
      const company = await tx.company.update({ where: { id: lead.companyId }, data: { isClient: true }, select: { number: true } });
      body += ` Company ${company.number} flagged as Client.`;
    }
    await tx.leadActivity.create({
      data: { leadId: lead.id, activityType: 'status', title: 'Converted to client', body, byUserId: by.userId },
    });
    await markCustomer(tx, updated, by);
    if (updated.contactId === null) updated = await tx.lead.findUniqueOrThrow({ where: { id: lead.id } });
  }

  if (closed) {
    const n = await closeOpenTasks(tx, lead.id, `Lead closed as ${to}`);
    if (n > 0) {
      await tx.leadActivity.create({
        data: { leadId: lead.id, activityType: 'note', title: `${n} open task(s) closed`, byUserId: null },
      });
    }
  }
  return updated;
}

/**
 * Assigns the lead to `toUserId` (null = unassign) and records it: a `lead_assignments` row, an
 * `assign` / `transfer` activity, open tasks moved to the receiver (left alone on unassign), and
 * a notification to the receiver unless they assigned it to themselves. `by.isNew` marks the
 * assignment made while creating the lead: the receiver also gets a "Review new lead" task due
 * today in their timezone. `by.userId: null` = system (allocation rule `by.ruleId`).
 * `by.quiet` (bulk migrations) writes no "Review new lead" task and no notification.
 * No-op when the assignee is unchanged. Refuses an unknown or inactive receiver (`unknown_user`).
 */
export async function recordAssignment(
  tx: Tx, lead: Lead, toUserId: number | null,
  by: { userId: number | null; ruleId?: number | null; note?: string; isNew?: boolean; quiet?: boolean },
): Promise<Lead> {
  const receiver = toUserId === null
    ? null
    : await tx.user.findFirst({ where: { id: toUserId, isActive: true }, select: { id: true, name: true, timezone: true } });
  if (toUserId !== null && !receiver) throw new RuleError('unknown_user');
  const fromUserId = lead.assignedToId;
  if (fromUserId === toUserId) return lead;
  const note = by.note?.trim() || null;

  await tx.leadAssignment.create({
    data: { leadId: lead.id, fromUserId, toUserId, byUserId: by.userId, ruleId: by.ruleId ?? null, note },
  });
  const updated = await tx.lead.update({ where: { id: lead.id }, data: { assignedToId: toUserId } });

  const isTransfer = fromUserId !== null && receiver !== null;
  const title = receiver === null ? 'Unassigned' : isTransfer ? `Transferred to ${receiver.name}` : `Assigned to ${receiver.name}`;
  await tx.leadActivity.create({
    data: { leadId: lead.id, activityType: isTransfer ? 'transfer' : 'assign', title, body: note, byUserId: by.userId },
  });

  if (receiver) {
    await tx.task.updateMany({ where: { leadId: lead.id, isDone: false }, data: { assignedToId: receiver.id } });
    await syncFollowUpTask(tx, updated);
    if (by.isNew && !by.quiet) {
      await tx.task.create({
        data: {
          leadId: lead.id, title: `Review new lead · ${lead.companyName}`, dueDate: dateOnly(todayIn(receiver.timezone)),
          assignedToId: receiver.id, origin: 'new_assignment',
        },
      });
    }
    if (receiver.id !== by.userId && !by.quiet) {
      if (isTransfer && fromUserId !== null) {
        const from = await tx.user.findUniqueOrThrow({ where: { id: fromUserId }, select: { name: true } });
        await notifyUser(tx, receiver.id, `Lead transferred to you · ${lead.companyName} from ${from.name}`, note, `/leads/${lead.id}`);
      } else {
        const detail = note ? `${lead.companyName} · ${note}` : lead.companyName;
        await notifyUser(tx, receiver.id, `Lead ${lead.number} assigned to you`, detail, `/leads/${lead.id}`);
      }
    }
  }
  return updated;
}

/**
 * Extra fields a caller may pass when creating a lead (the lead form has none; the CSV imports
 * do): the contact person's name and email, used for the primary contact of a newly created
 * company (email falls back to the lead's business email), and the import batch.
 */
export type LeadCreateExtras = {
  contactFirstName?: string | null;
  contactLastName?: string | null;
  contactEmail?: string | null;
  importBatch?: string | null;
};

/**
 * `quiet`: no "Review new lead" task and no notification (bulk migrations).
 * `trustedLink`: the caller resolved `linkCompanyId` itself (CLI), so it is not checked against
 * the acting user's company visibility.
 * `noDefaultContact`: without a `contactId` the lead has no contact (Import leads decides the contact itself), instead
 * of the company's primary contact.
 */
export type CreateLeadOptions = { quiet?: boolean; trustedLink?: boolean; noDefaultContact?: boolean };

/** Company fields as derived from a lead's details (the lead form, a CSV row, resolve-company). */
export function companyDataFromLead(
  lead: Pick<LeadCreate, 'companyName' | 'website' | 'businessEmail' | 'country' | 'city'>, createdById: number,
): Prisma.CompanyUncheckedCreateInput {
  return {
    name: lead.companyName,
    nameNormalised: normaliseCompanyName(lead.companyName),
    website: lead.website ?? null,
    businessEmail: lead.businessEmail ?? null,
    domain: checkDomain({ website: lead.website ?? undefined, businessEmail: lead.businessEmail ?? undefined }),
    country: lead.country,
    city: lead.city ?? null,
    createdById,
  };
}

/**
 * Resolves the company for a new lead: explicit link, else an automatic duplicate hit, else (when no
 * review candidate exists) a new one. With a review candidate the lead is saved without a company.
 */
async function resolveCompany(
  tx: Tx, input: LeadCreate & LeadCreateExtras, user: AuthUser, opts: CreateLeadOptions,
): Promise<{ companyId: number | null; createdCompanyId: number | null; createdContactId: number | null }> {
  const linkId = input.linkCompanyId ?? input.companyId;
  const none = { createdCompanyId: null, createdContactId: null };
  if (linkId !== undefined) {
    const company = opts.trustedLink
      ? await tx.company.findUniqueOrThrow({ where: { id: linkId }, select: { id: true } })
      : await assertCompanyVisible(tx, user, linkId);
    return { companyId: company.id, ...none };
  }

  const matches = await findCompanyMatches(tx, {
    name: input.companyName, website: input.website ?? undefined, businessEmail: input.businessEmail ?? undefined,
    country: input.country,
  });
  if (matches.auto) return { companyId: matches.auto.id, ...none };
  // A possible (review) match is left for a person to choose: no company rather than a duplicate.
  if (!input.createCompany || matches.review.length > 0) return { companyId: null, ...none };

  const company = await tx.company.create({ data: companyDataFromLead(input, user.id) });
  const firstName = input.contactFirstName?.trim();
  const contactEmail = input.contactEmail?.trim() || input.businessEmail;
  let createdContactId: number | null = null;
  if (firstName && (contactEmail || input.phone)) {
    const listed = (await suppressed(tx, [contactEmail])).size > 0;
    ({ id: createdContactId } = await tx.contact.create({
      data: {
        companyId: company.id,
        firstName,
        lastName: input.contactLastName?.trim() ?? '',
        businessEmail: contactEmail?.toLowerCase() ?? null,
        // An address on the suppression list (a deleted lead or contact opted out): unsubscribed from the start.
        unsubscribedAt: listed ? new Date() : null,
        phone: input.phone ?? null,
        phoneNormalised: normalisePhone(input.phone) || null,
        isPrimary: true,
      },
      select: { id: true },
    }));
  }
  return { companyId: company.id, createdCompanyId: company.id, createdContactId };
}

/** The new lead plus the company / contact rows this call created (null when it linked existing ones). */
export type CreatedLead = { lead: Lead; createdCompanyId: number | null; createdContactId: number | null };

/**
 * Creates a lead: resolves its company (link → automatic match → new company with a primary
 * contact), picks the contact (given, never one who already has a lead; else the company's primary when it has no lead of
 * its own; inactive contacts never), assigns it (given assignee, else the allocation rule for its country), and writes the "Lead created" activity and the
 * follow-up task. With `createCompany: false`, or a review (possible) match, and no link or automatic
 * match the lead has no company (`companyId` null) until resolved. A lead created as Won makes its person a customer
 * (`markCustomer`). Runs inside the caller's transaction.
 */
export async function createLeadWithCompany(
  tx: Tx, input: LeadCreate & LeadCreateExtras, user: AuthUser, opts: CreateLeadOptions = {},
): Promise<CreatedLead> {
  await assertStatus(tx, input.status);
  const { companyId, createdCompanyId, createdContactId } = await resolveCompany(tx, input, user, opts);

  let contactId: number | null = null;
  if (input.contactId !== undefined) {
    const ok = companyId !== null && (await tx.contact.count({ where: { id: input.contactId, companyId, isActive: true } })) > 0;
    if (!ok) throw new ValidationError([{ path: ['contactId'], message: 'Contact must be an active contact of the company' }]);
    // One lead per person (leads_contact_id_unique): a person who already has a lead is refused, not a unique violation.
    if (await tx.lead.count({ where: { contactId: input.contactId } }) > 0) {
      throw new ValidationError([{ path: ['contactId'], message: 'This person already has a lead' }]);
    }
    contactId = input.contactId;
  } else if (companyId !== null && !opts.noDefaultContact) {
    // One lead per person: a primary contact who already has a lead is not taken.
    contactId = (await tx.contact.findFirst({
      where: { companyId, isPrimary: true, isActive: true, leads: { none: {} } }, select: { id: true },
    }))?.id ?? null;
  }

  // The lead is Do not email from the start when its address (its own, or its contact's) is on the suppression list.
  const contactEmail = contactId === null ? null
    : (await tx.contact.findUnique({ where: { id: contactId }, select: { businessEmail: true } }))?.businessEmail;
  const listed = (await suppressed(tx, [input.businessEmail, contactEmail])).size > 0;

  const lead = await tx.lead.create({
    data: {
      doNotEmail: listed,
      leadType: input.leadType,
      companyName: input.companyName,
      companyId,
      contactId,
      website: input.website ?? null,
      businessEmail: input.businessEmail ?? null,
      phone: input.phone ?? null,
      country: input.country,
      city: input.city ?? null,
      leadSource: input.leadSource,
      outreachLanguage: input.outreachLanguage ?? defaultOutreachLanguage(input.country),
      sourceUrl: input.sourceUrl ?? null,
      importBatch: input.importBatch ?? null,
      priority: input.priority,
      status: input.status,
      nextFollowUp: input.nextFollowUp ? dateOnly(input.nextFollowUp) : null,
      notes: input.notes ?? null,
      enrichmentStatus: 'Pending',
      createdById: user.id,
    },
  });
  await tx.leadActivity.create({ data: { leadId: lead.id, activityType: 'created', title: 'Lead created', byUserId: user.id } });

  let current = lead;
  if (input.assignedToId != null) {
    current = await recordAssignment(tx, current, input.assignedToId, { userId: user.id, isNew: true, quiet: opts.quiet });
  } else {
    const pick = await pickAllocation(tx, input.country, current.outreachLanguage);
    // A rule naming a deactivated user leaves the lead unassigned rather than failing the create.
    const active = pick && (await tx.user.count({ where: { id: pick.userId, isActive: true } })) > 0;
    if (pick && active) current = await recordAssignment(tx, current, pick.userId, { userId: null, ruleId: pick.ruleId, isNew: true, quiet: opts.quiet });
  }
  await syncFollowUpTask(tx, current);
  // A lead created as Won makes its person a customer at once (as a change to Won does).
  if (current.status === 'Won') {
    await markCustomer(tx, current, { userId: user.id });
    if (current.contactId === null) current = await tx.lead.findUniqueOrThrow({ where: { id: current.id } });
  }
  return { lead: current, createdCompanyId, createdContactId };
}

/** Audits the lead created by `createLeadWithCompany` and the company / contact it created. */
export async function auditCreatedLead(tx: Tx, userId: number, created: CreatedLead): Promise<void> {
  if (created.createdCompanyId !== null) {
    const company = await tx.company.findUniqueOrThrow({ where: { id: created.createdCompanyId } });
    await audit(tx, { entityType: 'company', entityId: company.id, action: 'create', userId, after: company });
  }
  if (created.createdContactId !== null) {
    const contact = await tx.contact.findUniqueOrThrow({ where: { id: created.createdContactId } });
    await audit(tx, { entityType: 'contact', entityId: contact.id, action: 'create', userId, after: contact });
  }
  await audit(tx, { entityType: 'lead', entityId: created.lead.id, action: 'create', userId, after: created.lead });
}
