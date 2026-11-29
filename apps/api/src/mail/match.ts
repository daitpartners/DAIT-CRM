import { Prisma, type PrismaClient } from '@prisma/client';
import { CLOSED_STATUSES, domainOf, isFreeMail } from '@dait-crm/shared';
import type { AuthUser } from '../plugins/auth.js';
import { activeUser, leadWhere } from '../leads/visibility.js';
import { leadOfPerson } from '../leads/person.js';
import { isExcludedDomain, isOwnDomain, normaliseAddress } from './leadMail.js';
import { personAddress } from './leadPanel.js';
import { teamSenders } from './leadTimeline.js';

type Db = Prisma.TransactionClient | PrismaClient;

export interface MailLinks {
  leadId: number | null;
  contactId: number | null;
  companyId: number | null;
}

/** The mailbox owner as a request user (mail: the conversation lookup; calendar: lead visibility); null when inactive. */
export const mailUser = activeUser;

const NONE: MailLinks = { leadId: null, contactId: null, companyId: null };

/**
 * The lead among `where` that mail links to, whoever owns it (archived and closed included): an open lead (not closed,
 * not archived) first, then the most recently updated.
 */
async function pickLead(db: Db, where: Prisma.LeadWhereInput): Promise<PickedLead | null> {
  const leads = await db.lead.findMany({
    where,
    select: { id: true, contactId: true, companyId: true, status: true, archivedAt: true },
    orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
  });
  const isOpen = (l: (typeof leads)[number]) => l.archivedAt === null && !(CLOSED_STATUSES as readonly string[]).includes(l.status);
  const picked = leads.find(isOpen) ?? leads[0];
  return picked ? { id: picked.id, contactId: picked.contactId, companyId: picked.companyId } : null;
}

type PickedLead = { id: number; contactId: number | null; companyId: number | null };

/** Ids of leads whose address (trimmed, any case) is one of `addresses`. */
async function leadsAt(db: Db, addresses: string[]): Promise<number[]> {
  const rows = await db.$queryRaw<{ id: number }[]>`
    SELECT id FROM leads WHERE lower(trim(business_email)) = ANY(${addresses}::text[])`;
  return rows.map((r) => r.id);
}

/** Ids of leads whose address (trimmed, any case) is at exactly `domain`. */
async function leadsAtDomain(db: Db, domain: string): Promise<number[]> {
  const rows = await db.$queryRaw<{ id: number }[]>`
    SELECT id FROM leads WHERE right(lower(trim(business_email)), length(${domain}) + 1) = '@' || ${domain}`;
  return rows.map((r) => r.id);
}

/**
 * Links for a synced or composed message (web-mail release 1: lead visibility is ignored, `user` only scopes the
 * conversation lookup), first hit wins:
 * 1. the user's own linked conversation, as stored (its lead kept even if since moved to someone else), unless the
 *    person in `message` (personLink) has their own lead at the stored company: then that lead, person and company;
 * 1b. with `message` and no stored conversation: the person in it (personLink, any company) when they have their own
 *    lead: that lead, person and company;
 * 2. a lead's own address → that lead, its company and contact;
 * 3. a contact's address → the contact, its company, and the contact's lead, else the company's;
 * 4. a domain (not free mail, shared host, our own or the mailbox's): the company with that domain and its lead; else a
 *    lead with an address there (its company and lead, or that lead alone when it has no company); else a contact
 *    there whose company has a lead; else the company alone.
 * Several leads: an open one first, then the most recently updated (`pickLead`). Addresses compare trimmed, any case;
 * an address at our own or the mailbox's domain never links.
 */
export async function matchMail(
  db: Db, user: AuthUser,
  m: { threadId: string | null; counterparts: string[]; ownAddress: string; message?: { from: string; to: string[]; cc: string[] } },
): Promise<MailLinks> {
  const ownDomain = domainOf(m.ownAddress);
  const ownDomains = ownDomain ? [ownDomain] : [];
  if (m.threadId) {
    const linked = await db.emailMessage.findFirst({
      where: { userId: user.id, threadId: m.threadId, OR: [{ leadId: { not: null } }, { companyId: { not: null } }] },
      select: { leadId: true, contactId: true, companyId: true },
      orderBy: { occurredAt: 'desc' },
    });
    if (linked) {
      const own = m.message && linked.companyId !== null ? await personLink(db, linked.companyId, m.message, ownDomains) : null;
      return own ?? linked;
    }
  }

  // An address at our own or the mailbox's domain (a test lead with a colleague's address) never links (as in
  // leadMail, F18).
  const addresses = [...new Set(m.counterparts.map(normaliseAddress).filter(Boolean))].filter((a) => {
    const domain = domainOf(a);
    return !domain || !isOwnDomain(domain, ownDomains);
  });
  if (addresses.length === 0) return NONE;

  // No stored conversation: the person in the message (sender, then To, then Cc) with their own lead decides first.
  const own = m.message ? await personLink(db, null, m.message, ownDomains) : null;
  if (own) return own;

  const byAddress = await leadsAt(db, addresses);
  if (byAddress.length > 0) {
    const lead = (await pickLead(db, { id: { in: byAddress } }))!;
    return { leadId: lead.id, contactId: lead.contactId, companyId: lead.companyId };
  }

  // The first address (in the order given) that is a contact's; an active contact before an inactive one.
  const [contact] = await db.$queryRaw<{ id: number; companyId: number }[]>`
    SELECT id, company_id AS "companyId" FROM contacts
    WHERE lower(trim(business_email)) = ANY(${addresses}::text[])
    ORDER BY array_position(${addresses}::text[], lower(trim(business_email))), is_active DESC, id ASC
    LIMIT 1`;
  if (contact) {
    const lead = (await pickLead(db, { contactId: contact.id })) ?? (await pickLead(db, { companyId: contact.companyId }));
    return { leadId: lead?.id ?? null, contactId: contact.id, companyId: contact.companyId };
  }

  const domains = [...new Set(addresses.map(domainOf))].filter((d): d is string => d !== null && !isExcludedDomain(d, ownDomains));
  let companyOnly: number | null = null;
  for (const domain of domains) {
    const company = await db.company.findUnique({ where: { domain }, select: { id: true } });
    if (company) {
      const lead = await pickLead(db, { companyId: company.id });
      if (lead) return { leadId: lead.id, contactId: null, companyId: company.id };
      companyOnly ??= company.id;
    }

    const atDomain = await leadsAtDomain(db, domain);
    if (atDomain.length > 0) {
      const found = (await pickLead(db, { id: { in: atDomain } }))!;
      if (found.companyId === null) return { leadId: found.id, contactId: null, companyId: null };
      const lead = await pickLead(db, { companyId: found.companyId });
      return { leadId: lead?.id ?? null, contactId: null, companyId: found.companyId };
    }

    const [viaContact] = await db.$queryRaw<{ companyId: number }[]>`
      SELECT c.company_id AS "companyId" FROM contacts c
      WHERE right(lower(trim(c.business_email)), length(${domain}) + 1) = '@' || ${domain}
        AND EXISTS (SELECT 1 FROM leads l WHERE l.company_id = c.company_id)
      ORDER BY c.is_active DESC, c.id ASC
      LIMIT 1`;
    if (viaContact) {
      const lead = await pickLead(db, { companyId: viaContact.companyId });
      return { leadId: lead?.id ?? null, contactId: null, companyId: viaContact.companyId };
    }
  }
  return companyOnly !== null ? { ...NONE, companyId: companyOnly } : NONE;
}

/**
 * One lead per person (28 Nov 2026): the person in the message by the lead panel rule (personAddress: sender, then To,
 * then Cc, among saved contacts, of `companyId` when given, else of any company; for one address the active contact
 * first, then the lowest id, as rule 3; team addresses and our own or the mailbox's domain never count) when they have
 * their own lead at their company: that lead, person and company. Else null (a first person without a lead is not
 * skipped for a later one).
 */
async function personLink(
  db: Db, companyId: number | null, message: { from: string; to: string[]; cc: string[] }, ownDomains: string[],
): Promise<MailLinks | null> {
  const addresses = [...new Set([message.from, ...message.to, ...message.cc].map(normaliseAddress).filter(Boolean))];
  if (addresses.length === 0) return null;
  const [team, saved] = await Promise.all([
    teamSenders(db),
    // Stored addresses compare trimmed, any case (lower(trim()), as the split and the other mail rules do).
    db.$queryRaw<{ id: number; companyId: number; businessEmail: string }[]>`
      SELECT c.id, c.company_id AS "companyId", c.business_email AS "businessEmail" FROM contacts c
      WHERE c.business_email IS NOT NULL AND lower(trim(c.business_email)) = ANY(${addresses}::text[])
        ${companyId !== null ? Prisma.sql`AND c.company_id = ${companyId}` : Prisma.empty}
      ORDER BY c.is_active DESC, c.id ASC`,
  ]);
  const contactAt = new Map<string, { id: number; companyId: number }>();
  for (const s of saved) {
    const address = normaliseAddress(s.businessEmail);
    if (!contactAt.has(address)) contactAt.set(address, { id: s.id, companyId: s.companyId });
  }
  const address = personAddress(message, (a) => {
    const domain = domainOf(a);
    return !team.has(a) && !(domain && isOwnDomain(domain, ownDomains)) && contactAt.has(a);
  });
  if (address === null) return null;
  const contact = contactAt.get(address)!;
  const lead = await leadOfPerson(db, contact.id);
  return lead && lead.companyId === contact.companyId ? { leadId: lead.id, contactId: contact.id, companyId: contact.companyId } : null;
}

/** The most recent open lead the user can see among `where`, their own first (3C calendar rule). */
async function visibleOpenLead(db: Db, user: AuthUser, where: Prisma.LeadWhereInput): Promise<number | null> {
  const leads = await db.lead.findMany({
    where: { AND: [where, leadWhere(user), { status: { notIn: [...CLOSED_STATUSES] } }] },
    select: { id: true, assignedToId: true },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
  });
  return (leads.find((l) => l.assignedToId === user.id) ?? leads[0])?.id ?? null;
}

/**
 * Links for a synced calendar event, unchanged since release 3C (mail matching changed in web-mail release 1, events
 * did not), first hit wins: a contact's business email (company, the contact's open lead, else the company's); a
 * company domain (not free mail, not the mailbox's own) held by exactly one company (company, and its open lead when it
 * has exactly one). Leads only when open and the user can see them, their own first.
 */
export async function matchCalendarEvent(
  db: Db, user: AuthUser, m: { counterparts: string[]; ownAddress: string },
): Promise<Pick<MailLinks, 'leadId' | 'companyId'>> {
  const addresses = [...new Set(m.counterparts.map((a) => a.trim().toLowerCase()).filter(Boolean))];
  for (const address of addresses) {
    const contact = await db.contact.findFirst({
      where: { businessEmail: { equals: address, mode: 'insensitive' } },
      select: { id: true, companyId: true },
      orderBy: [{ isActive: 'desc' }, { id: 'asc' }],
    });
    if (!contact) continue;
    const leadId = (await visibleOpenLead(db, user, { contactId: contact.id }))
      ?? (await visibleOpenLead(db, user, { companyId: contact.companyId }));
    return { leadId, companyId: contact.companyId };
  }

  const ownDomain = domainOf(m.ownAddress);
  for (const address of addresses) {
    const domain = domainOf(address);
    if (!domain || domain === ownDomain || isFreeMail(domain)) continue;
    const companies = await db.company.findMany({ where: { domain }, select: { id: true }, take: 2 });
    if (companies.length !== 1) continue;
    const companyId = companies[0]!.id;
    const open = await db.lead.findMany({
      where: { AND: [{ companyId }, leadWhere(user), { status: { notIn: [...CLOSED_STATUSES] } }] },
      select: { id: true },
      take: 2,
    });
    return { leadId: open.length === 1 ? open[0]!.id : null, companyId };
  }
  return { leadId: null, companyId: null };
}
