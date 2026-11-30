import { Prisma, type Contact, type ContactEnquiry } from '@prisma/client';
import {
  domainOf, isFreeMail, isSharedHost, normaliseCompanyName, normalisePhone,
  type EnquiryStatus, type EnquirySubmit, type EnquiryTraceStep,
} from '@dait-crm/shared';
import { prisma } from '../db.js';
import { audit } from '../audit.js';
import { suppressed } from '../mailer/suppression.js';
import { notifyUser } from '../leads/notify.js';
import { createLeadForPerson, leadOfPerson, linkNewPerson, waitingLeadOf } from '../leads/person.js';

type Tx = Prisma.TransactionClient;

/** pg_advisory_xact_lock namespace for enquiry processing (3003 is the lead split). */
const LOCK_NAMESPACE = 3004;

/** Website enquiries (spec §2): what one submission ends as. */
export interface ReceivedEnquiry {
  id: number;
  number: string;
  status: EnquiryStatus;
  leadId: number | null;
}

interface Logger {
  error: (obj: object, msg: string) => void;
}

/** One trace step, timed now. */
export const step = (text: string): EnquiryTraceStep => ({ at: new Date().toISOString(), text });

/** Business-email domain: null for free mail (gmail.com …) and shared hosts, which say nothing about the company. */
function businessDomain(email: string): string | null {
  const d = domainOf(email);
  return d && !isFreeMail(d) && !isSharedHost(d) ? d : null;
}

/** Company name key for review candidates: lower case, letters and digits only. */
const nameKey = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, '');

/** "Website enquiry ENQ-0001 · <first 80 characters of the message>" (whitespace collapsed). */
const lineTitle = (e: Pick<ContactEnquiry, 'number' | 'message'>) =>
  `Website enquiry ${e.number} · ${e.message.replace(/\s+/g, ' ').trim().slice(0, 80)}`;

/** The enquiry's line on a lead's timeline (system). */
export async function addEnquiryLine(tx: Tx, leadId: number, enquiry: ContactEnquiry): Promise<void> {
  await tx.leadActivity.create({
    data: {
      leadId, activityType: 'enquiry', title: lineTitle(enquiry), relatedType: 'enquiry', relatedId: enquiry.id, byUserId: null,
      // Explicitly now, so the line sorts after "Lead created" written earlier in the same transaction.
      occurredAt: new Date(),
    },
  });
}

/** The company's active contact with the enquiry's email (case-insensitive), lowest id first. */
function contactAt(tx: Tx, companyId: number, email: string): Promise<Contact | null> {
  return tx.contact.findFirst({
    where: { companyId, isActive: true, businessEmail: { equals: email, mode: 'insensitive' } },
    orderBy: { id: 'asc' },
  });
}

/** A new contact at `companyId` from the enquiry: name split on the first space; primary when the company has none. */
async function createContact(tx: Tx, companyId: number, enquiry: ContactEnquiry): Promise<Contact> {
  const name = enquiry.fullName.trim();
  const space = name.indexOf(' ');
  const hasPrimary = (await tx.contact.count({ where: { companyId, isPrimary: true } })) > 0;
  const listed = (await suppressed(tx, [enquiry.email])).size > 0;
  const contact = await tx.contact.create({
    data: {
      companyId,
      firstName: space < 0 ? name : name.slice(0, space),
      lastName: space < 0 ? '' : name.slice(space + 1).trim(),
      businessEmail: enquiry.email,
      phone: enquiry.phone,
      phoneNormalised: normalisePhone(enquiry.phone) || null,
      isPrimary: !hasPrimary,
      // An address on the suppression list: unsubscribed from the start (as every new contact).
      unsubscribedAt: listed ? new Date() : null,
    },
  });
  await audit(tx, { entityType: 'contact', entityId: contact.id, action: 'create', userId: null, after: contact });
  return contact;
}

/**
 * A new company from the enquiry: name, website, country empty, and its domain when no company holds it yet: the
 * business-email domain first (the address is the stronger signal), else the typed website's (not a shared host).
 */
async function createCompany(tx: Tx, enquiry: ContactEnquiry): Promise<number> {
  const fromWebsite = domainOf(enquiry.website);
  const wanted = businessDomain(enquiry.email) ?? (fromWebsite && !isSharedHost(fromWebsite) ? fromWebsite : null);
  const taken = wanted ? await tx.company.findUnique({ where: { domain: wanted }, select: { id: true } }) : null;
  const company = await tx.company.create({
    data: {
      name: enquiry.companyName, nameNormalised: normaliseCompanyName(enquiry.companyName), website: enquiry.website,
      domain: taken ? null : wanted, country: '', createdById: null,
    },
  });
  await audit(tx, { entityType: 'company', entityId: company.id, action: 'create', userId: null, after: company });
  return company.id;
}

/**
 * Takes the enquiry's transaction locks: its email (lower case), so two decisions for one person never both create a
 * lead, then its business-email domain, so two new people at one new company never both create it. Returns the
 * business domain (null for free mail and shared hosts). Every path that may create an enquiry's lead takes these.
 */
export async function lockEnquiry(tx: Tx, email: string): Promise<string | null> {
  const lower = email.toLowerCase();
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${LOCK_NAMESPACE}::int, hashtext(${lower}))`;
  const domain = businessDomain(lower);
  // Two new people at one new company at once: the second waits and then finds the company by its domain.
  if (domain) await tx.$executeRaw`SELECT pg_advisory_xact_lock(${LOCK_NAMESPACE}::int, hashtext(${`domain:${domain}`}))`;
  return domain;
}

/** What createEnquiryLead linked or made; `existing` = an existing lead (left unchanged but for its person). */
export interface EnquiryLeadLink {
  leadId: number;
  contactId: number;
  companyId: number;
  existing: boolean;
}

/**
 * The lead for this enquiry at `companyId` (null: a new company first). The company's active contact with the email,
 * else a new one. Then, as POST /contacts does (one lead per person): their lead when they have one; else the company's
 * lead waiting for that address (no person yet), given the person; else a new lead through createLeadForPerson (owner
 * copied from the company's main lead) with source Website Contact Form, type Lead, status New, the enquiry, created by
 * the system. The enquiry line is added to the lead either way (after "Lead created" on a new one). Audited. Appends
 * its steps to `trace` when given.
 */
export async function createEnquiryLead(
  tx: Tx, enquiry: ContactEnquiry, companyId: number | null, trace: EnquiryTraceStep[] = [],
): Promise<EnquiryLeadLink> {
  if (companyId === null) {
    companyId = await createCompany(tx, enquiry);
    trace.push(step(`Created company #${companyId}`));
  }
  let contact = await contactAt(tx, companyId, enquiry.email);
  if (!contact) {
    contact = await createContact(tx, companyId, enquiry);
    trace.push(step(`Created contact #${contact.id} at company #${companyId}`));
  }
  const existing = await leadOfPerson(tx, contact.id);
  if (existing) {
    await addEnquiryLine(tx, existing.id, enquiry);
    trace.push(step(`Linked to the person's lead ${existing.number}`));
    return { leadId: existing.id, contactId: contact.id, companyId, existing: true };
  }
  const waiting = await waitingLeadOf(tx, enquiry.email, companyId);
  if (waiting && await linkNewPerson(tx, waiting.id, contact, null)) {
    await addEnquiryLine(tx, waiting.id, enquiry);
    trace.push(step(`Gave lead ${waiting.number} (no person yet, same address) contact #${contact.id}; lead otherwise unchanged`));
    return { leadId: waiting.id, contactId: contact.id, companyId, existing: true };
  }
  const made = await createLeadForPerson(tx, contact, { createdById: null, status: 'New' });
  const lead = await tx.lead.update({
    where: { id: made.id },
    // Never the main lead's import batch: this lead came from the website, not an import (undoing that import must not
    // touch it). Outreach language stays as createLeadForPerson set it (the main lead's; `en` at a new company).
    data: {
      leadSource: 'Website Contact Form', leadType: 'Lead', status: 'New', enquiryId: enquiry.id, createdById: null,
      importBatch: null,
    },
  });
  await audit(tx, { entityType: 'lead', entityId: lead.id, action: 'create', userId: null, after: lead });
  await addEnquiryLine(tx, lead.id, enquiry);
  trace.push(step(`Created lead ${lead.number}${lead.assignedToId !== null ? ` (owner user #${lead.assignedToId})` : ' (unassigned)'}`));
  return { leadId: lead.id, contactId: contact.id, companyId, existing: false };
}

/**
 * Companies the enquiry may belong to (Needs review), ascending ids: the typed website's domain, the company name
 * (lower case, letters and digits only, or the shared company-name key `name_normalised`: accents folded, legal forms
 * dropped, as createCompany and migration 21 store it), or an active contact with the same normalised phone. An empty
 * key never matches.
 */
export async function enquiryCandidates(tx: Tx, enquiry: ContactEnquiry): Promise<number[]> {
  const site = domainOf(enquiry.website);
  const domain = site && !isSharedHost(site) ? site : null;
  const name = nameKey(enquiry.companyName) || null;
  const normalised = normaliseCompanyName(enquiry.companyName) || null;
  const phone = normalisePhone(enquiry.phone) || null;
  const rows = await tx.$queryRaw<{ id: number }[]>`
    SELECT id FROM companies
    WHERE domain = ${domain}::text
       OR regexp_replace(lower(name), '[^a-z0-9]', '', 'g') = ${name}::text
       OR (${normalised}::text IS NOT NULL AND name_normalised <> '' AND name_normalised = ${normalised}::text)
       OR id IN (SELECT company_id FROM contacts WHERE is_active AND (phone_normalised = ${phone}::text OR mobile_normalised = ${phone}::text))
    ORDER BY id`;
  return rows.map((r) => r.id);
}

/** An error's kind for the log: the Prisma code, else the error's class name. Never its message. */
const errorKind = (err: unknown): string =>
  err instanceof Prisma.PrismaClientKnownRequestError ? err.code : (err as Error)?.name ?? 'Error';

/** Notification text for everyone: "New website enquiry ENQ-… from <name> (<company>)" and what happened. */
const baseText = (e: ContactEnquiry) => `New website enquiry ${e.number} from ${e.fullName} (${e.companyName})`;

/** Notifies every active user; the lead's owner's copy ends " · your lead LD-…". Returns how many. */
async function notifyAll(tx: Tx, enquiry: ContactEnquiry, suffix: string, lead: { number: string; assignedToId: number | null } | null) {
  const users = await tx.user.findMany({ where: { isActive: true }, select: { id: true }, orderBy: { id: 'asc' } });
  const text = baseText(enquiry) + suffix;
  for (const u of users) {
    const own = lead && lead.assignedToId === u.id ? ` · your lead ${lead.number}` : '';
    await notifyUser(tx, u.id, text + own, null, `/enquiries/${enquiry.number}`);
  }
  return users.length;
}

/** True while the stored enquiry is as receiveEnquiry left it: Needs review, no lead, nobody has decided or marked it. */
const untouched = (e: ContactEnquiry) =>
  e.status === 'Needs review' && e.leadId === null && e.reviewedById === null && e.reviewedAt === null;

/**
 * Matches, links or creates, notifies; one transaction under the enquiry's email lock. The row is locked and re-read
 * first: when someone has already marked it spam or decided it (or another run processed it), nothing is written and
 * nobody is notified; its current state is returned. Exported for tests (a stale snapshot).
 */
export async function processEnquiry(snapshot: ContactEnquiry): Promise<ReceivedEnquiry> {
  return prisma.$transaction(async (tx) => {
    const email = snapshot.email.toLowerCase();
    const domain = await lockEnquiry(tx, email);
    await tx.$queryRaw`SELECT id FROM contact_enquiries WHERE id = ${snapshot.id} FOR UPDATE`;
    const enquiry = await tx.contactEnquiry.findUniqueOrThrow({ where: { id: snapshot.id } });
    const trace0 = enquiry.trace as unknown as EnquiryTraceStep[];
    if (!untouched(enquiry) || trace0.length !== (snapshot.trace as unknown as EnquiryTraceStep[]).length) {
      return { id: enquiry.id, number: enquiry.number, status: enquiry.status as EnquiryStatus, leadId: enquiry.leadId };
    }

    const trace = [...trace0];
    let status: EnquiryStatus | null = null;
    let link: EnquiryLeadLink | null = null;
    let candidates: number[] = [];
    let suffix = '';

    // 1. The person is known: an active contact with that address (one with a lead first).
    const known = await tx.contact.findMany({
      where: { isActive: true, businessEmail: { equals: email, mode: 'insensitive' } },
      orderBy: { id: 'asc' },
      select: { id: true, companyId: true, leads: { select: { id: true } } },
    });
    const person = known.find((c) => c.leads.length > 0) ?? known[0];
    // No contact yet, but a lead with that address and no person (an imported lead): that is the person's lead.
    const waiting = person ? [] : await tx.lead.findMany({
      where: { contactId: null, companyId: { not: null }, businessEmail: { equals: email, mode: 'insensitive' } },
      orderBy: { id: 'asc' }, select: { id: true, number: true, companyId: true },
    });
    const company = !person && !waiting.length && domain ? await tx.company.findUnique({ where: { domain }, select: { id: true } }) : null;
    if (person && person.leads.length > 0) {
      const lead = await tx.lead.findUniqueOrThrow({ where: { id: person.leads[0]!.id } });
      trace.push(step(`Matched contact #${person.id} with lead ${lead.number}`));
      await addEnquiryLine(tx, lead.id, enquiry);
      trace.push(step(`Added the enquiry to lead ${lead.number}'s timeline (lead unchanged)`));
      link = { leadId: lead.id, contactId: person.id, companyId: person.companyId, existing: true };
    } else if (person) {
      trace.push(step(`Matched contact #${person.id} at company #${person.companyId} (no lead)`));
      link = await createEnquiryLead(tx, enquiry, person.companyId, trace);
    } else if (waiting.length) {
      const [first, ...others] = waiting;
      trace.push(step(`Matched lead ${first!.number} (no person yet) by address at company #${first!.companyId}`
        + (others.length ? `; other leads waiting for the address: ${others.map((l) => l.number).join(', ')}` : '')));
      link = await createEnquiryLead(tx, enquiry, first!.companyId!, trace);
    } else if (company) {
      // 2. The company is known by the business-email domain.
      trace.push(step(`Matched company #${company.id} by email domain`));
      link = await createEnquiryLead(tx, enquiry, company.id, trace);
    } else {
      candidates = await enquiryCandidates(tx, enquiry);
      if (candidates.length > 0) {
        // 3. Uncertain: a person decides.
        trace.push(step(`Possible companies ${candidates.map((id) => `#${id}`).join(', ')}: needs review`));
        status = 'Needs review';
        suffix = ' · needs review';
      } else {
        // 4. Nothing matches.
        trace.push(step('No matching contact or company'));
        link = await createEnquiryLead(tx, enquiry, null, trace);
        status = 'Processed';
      }
    }

    const lead = link
      ? await tx.lead.findUniqueOrThrow({ where: { id: link.leadId }, select: { number: true, status: true, assignedToId: true } })
      : null;
    if (link && lead && status === null) {
      status = link.existing ? 'Processed · existing lead' : 'Processed · existing company';
      if (link.existing) suffix = ` · existing lead ${lead.number} (${lead.status})`;
    }
    const notified = await notifyAll(tx, enquiry, suffix, lead);
    trace.push(step(`Notified ${notified} users`));
    await tx.contactEnquiry.update({
      where: { id: enquiry.id },
      data: {
        status: status ?? 'Needs review', trace: trace as unknown as Prisma.InputJsonValue, reviewCandidates: candidates,
        leadId: link?.leadId ?? null, contactId: link?.contactId ?? null, companyId: link?.companyId ?? null,
      },
    });
    return { id: enquiry.id, number: enquiry.number, status: status ?? 'Needs review', leadId: link?.leadId ?? null };
  });
}

/**
 * Receives one website submission (spec §2): stores it first in its own transaction (Needs review, "Validated and
 * stored", audited), then processes it. A processing failure leaves it stored as Needs review with the failure on
 * its trace, and everyone is still notified so it never sits unseen.
 */
export async function receiveEnquiry(input: EnquirySubmit, opts: { log?: Logger } = {}): Promise<ReceivedEnquiry> {
  const enquiry = await prisma.$transaction(async (tx) => {
    const row = await tx.contactEnquiry.create({
      data: {
        fullName: input.fullName, email: input.email, phone: input.phone ?? null, companyName: input.companyName,
        website: input.website ?? null, message: input.message, consent: input.consent, sourcePage: input.sourcePage ?? null,
        visitorIp: input.visitorIp ?? null, status: 'Needs review',
        trace: [step('Validated and stored')] as unknown as Prisma.InputJsonValue,
      },
    });
    await audit(tx, { entityType: 'enquiry', entityId: row.id, action: 'create', userId: null, after: row });
    return row;
  }).catch((err: unknown) => {
    // Prisma's message (and its meta) can quote the submitted values: the error's kind only, and a plain error for the
    // route's 500, so neither this log nor the request's error log carries personal data.
    opts.log?.error({ reason: errorKind(err) }, 'enquiry store failed');
    throw new Error('enquiry store failed');
  });

  try {
    return await processEnquiry(enquiry);
  } catch (err) {
    const reason = errorKind(err);
    // Ids and the error's kind only: never the submitted name, address or message.
    opts.log?.error({ enquiryId: enquiry.id, reason }, 'enquiry processing failed');
    await prisma.$transaction(async (tx) => {
      const trace = [...(enquiry.trace as unknown as EnquiryTraceStep[]), step(`Processing failed (${reason}): needs review`)];
      await tx.contactEnquiry.update({ where: { id: enquiry.id }, data: { trace: trace as unknown as Prisma.InputJsonValue } });
      await notifyAll(tx, enquiry, ' · needs review', null);
    });
    return { id: enquiry.id, number: enquiry.number, status: 'Needs review', leadId: null };
  }
}
