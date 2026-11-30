import type { Contact, Lead, Prisma } from '@prisma/client';
import { CLOSED_STATUSES, defaultOutreachLanguage } from '@dait-crm/shared';
import { audit } from '../audit.js';
import { suppressed } from '../mailer/suppression.js';

type Tx = Prisma.TransactionClient;

/**
 * One lead per person (28 Nov 2026): a lead is one person at one company, and two leads never share a person
 * (partial unique index leads_contact_id_unique). This module owns "a lead for this person".
 */

/** The company's main lead: its lowest-id open lead (not closed, not archived), else its lowest-id lead. */
export async function mainLeadOf(tx: Tx, companyId: number): Promise<Lead | null> {
  const open = await tx.lead.findFirst({
    where: { companyId, archivedAt: null, status: { notIn: [...CLOSED_STATUSES] } },
    orderBy: { id: 'asc' },
  });
  return open ?? tx.lead.findFirst({ where: { companyId }, orderBy: { id: 'asc' } });
}

/** The person's own lead, if any. */
export function leadOfPerson(tx: Tx, contactId: number): Promise<Lead | null> {
  return tx.lead.findFirst({ where: { contactId } });
}

/**
 * Creates the lead of `contact`, copying company, company name, country, city, website, source, outreach language,
 * type, priority, import batch and owner from the company's main lead (with none: from the company, source Other,
 * no owner). Status New unless given, no follow-up, business email = the person's. Writes the "Lead created" line
 * and, with an owner, an assignment row (by: system, `note`). No task or notification: the caller decides.
 */
export async function createLeadForPerson(
  tx: Tx, contact: Contact,
  opts: { createdById: number | null; status?: 'New' | 'Contacted'; createdAt?: Date; note?: string },
): Promise<Lead> {
  const main = await mainLeadOf(tx, contact.companyId);
  const company = main ? null : await tx.company.findUniqueOrThrow({ where: { id: contact.companyId } });
  const copied = main
    ? {
        companyName: main.companyName, country: main.country, city: main.city, website: main.website,
        leadSource: main.leadSource, outreachLanguage: main.outreachLanguage, leadType: main.leadType,
        priority: main.priority, importBatch: main.importBatch, assignedToId: main.assignedToId,
      }
    : {
        companyName: company!.name, country: company!.country, city: company!.city, website: company!.website,
        leadSource: 'Other', outreachLanguage: defaultOutreachLanguage(company!.country), assignedToId: null,
      };
  // Do not email from the start when the person opted out or their address is on the suppression list.
  const listed = !!contact.unsubscribedAt || (await suppressed(tx, [contact.businessEmail])).size > 0;

  const lead = await tx.lead.create({
    data: {
      ...copied,
      companyId: contact.companyId,
      contactId: contact.id,
      businessEmail: contact.businessEmail,
      status: opts.status ?? 'New',
      doNotEmail: listed,
      enrichmentStatus: 'Pending',
      createdById: opts.createdById,
      ...(opts.createdAt ? { createdAt: opts.createdAt } : {}),
    },
  });
  await tx.leadActivity.create({ data: { leadId: lead.id, activityType: 'created', title: 'Lead created', byUserId: opts.createdById } });
  if (lead.assignedToId !== null) {
    await tx.leadAssignment.create({
      data: { leadId: lead.id, fromUserId: null, toUserId: lead.assignedToId, byUserId: null, note: opts.note?.trim() || null },
    });
  }
  return lead;
}

/**
 * Makes the lead's person a customer (`customer_since`, only when not set yet). A lead without a person but with a
 * business email and a company first gets its contact: that company's active contact with the address when it has no
 * lead of its own, else a new one named from the address (audited as created by `by.userId`; null = the system). A
 * company-only lead (no person, no email) makes none.
 */
export async function markCustomer(
  tx: Tx, lead: Pick<Lead, 'id' | 'contactId' | 'companyId' | 'businessEmail'>, by: { userId: number | null },
): Promise<void> {
  let contactId = lead.contactId;
  const email = lead.businessEmail?.trim().toLowerCase();
  if (contactId === null && email && lead.companyId !== null) {
    const existing = await tx.contact.findFirst({
      where: { companyId: lead.companyId, isActive: true, businessEmail: { equals: email, mode: 'insensitive' }, leads: { none: {} } },
      orderBy: { id: 'asc' },
      select: { id: true },
    });
    if (existing) {
      contactId = existing.id;
    } else {
      const created = await tx.contact.create({
        data: {
          companyId: lead.companyId, firstName: lead.businessEmail!.trim().split('@')[0], lastName: '', businessEmail: email,
          // An address on the suppression list: unsubscribed from the start (as every new contact).
          unsubscribedAt: (await suppressed(tx, [email])).size > 0 ? new Date() : null,
        },
      });
      await audit(tx, { entityType: 'contact', entityId: created.id, action: 'create', userId: by.userId, after: created });
      contactId = created.id;
    }
    await tx.lead.update({ where: { id: lead.id }, data: { contactId } });
  }
  if (contactId === null) return;
  await tx.contact.updateMany({ where: { id: contactId, customerSince: null }, data: { customerSince: new Date() } });
}

/**
 * A lead waiting for this person: no person yet, the address as its business email (case-insensitive), lowest id first.
 * At `companyId` when given, else at any company (a company-less lead never counts: a person needs a company).
 */
export function waitingLeadOf(tx: Tx, email: string | null | undefined, companyId?: number): Promise<Lead | null> {
  const address = email?.trim();
  if (!address) return Promise.resolve(null);
  return tx.lead.findFirst({
    where: {
      contactId: null, businessEmail: { equals: address, mode: 'insensitive' },
      companyId: companyId ?? { not: null },
    },
    orderBy: { id: 'asc' },
  });
}

/**
 * Gives the lead (no person yet) to the person just added: the timeline line and the audit entry (by `userId`; null =
 * the system), Do not email when the person is unsubscribed from the start. False when another transaction gave the
 * lead a person meanwhile.
 */
export async function linkNewPerson(tx: Tx, leadId: number, contact: Contact, userId: number | null): Promise<boolean> {
  // `contactId: null` in the where: a lead given a person meanwhile is left alone (count 0).
  const { count } = await tx.lead.updateMany({
    where: { id: leadId, contactId: null },
    data: { contactId: contact.id, ...(contact.unsubscribedAt ? { doNotEmail: true } : {}) },
  });
  if (count === 0) return false;
  const name = `${contact.firstName} ${contact.lastName}`.trim();
  await tx.leadActivity.create({ data: { leadId, activityType: 'assign', title: `Contact switched to ${name}`, byUserId: userId } });
  await audit(tx, { entityType: 'lead', entityId: leadId, action: 'update', userId, before: { contactId: null }, after: { contactId: contact.id } });
  return true;
}
