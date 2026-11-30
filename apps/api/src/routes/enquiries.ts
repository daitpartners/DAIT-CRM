import type { FastifyPluginAsync } from 'fastify';
import { Prisma } from '@prisma/client';
import {
  ENQUIRY_PENDING_RESEARCH, EnquiryListQuerySchema, EnquiryResolveSchema,
  type EnquiryDetail, type EnquiryList, type EnquiryRow, type EnquiryStatus, type EnquiryTab, type EnquiryTraceStep,
} from '@dait-crm/shared';
import { prisma } from '../db.js';
import { audit } from '../audit.js';
import { requireUser } from '../plugins/auth.js';
import { NotFoundError, ValidationError, parseBody, parseQuery } from '../validate.js';
import { addEnquiryLine, createEnquiryLead, lockEnquiry, step, type EnquiryLeadLink } from '../enquiries/intake.js';
import { notifyUser } from '../leads/notify.js';
import { canSeeLead } from '../leads/visibility.js';

type Tx = Prisma.TransactionClient;

const PENDING_RESEARCH = [...ENQUIRY_PENDING_RESEARCH];
const PROCESSED: Prisma.ContactEnquiryWhereInput = { status: { startsWith: 'Processed' } };

/** The Contact Enquiries tabs (spec §3). Enrichment pending = processed, and the company's research queued or running. */
const TABS: Record<EnquiryTab, Prisma.ContactEnquiryWhereInput> = {
  all: {},
  processed: {
    AND: [PROCESSED, { OR: [{ companyId: null }, { company: { is: { aiResearchStatus: { notIn: PENDING_RESEARCH } } } }] }],
  },
  pending: { AND: [PROCESSED, { company: { is: { aiResearchStatus: { in: PENDING_RESEARCH } } } }] },
  review: { status: 'Needs review' },
  spam: { status: 'Spam' },
};

const ROW_SELECT = {
  id: true, number: true, fullName: true, email: true, companyName: true, phone: true, message: true, submittedAt: true,
  status: true,
  lead: { select: { id: true, number: true, status: true } },
  company: { select: { id: true, number: true, name: true, aiResearchStatus: true } },
} satisfies Prisma.ContactEnquirySelect;

type RowRecord = Prisma.ContactEnquiryGetPayload<{ select: typeof ROW_SELECT }>;

function toRow(e: RowRecord): EnquiryRow {
  const status = e.status as EnquiryStatus;
  const pending = status.startsWith('Processed') && !!e.company
    && (PENDING_RESEARCH as string[]).includes(e.company.aiResearchStatus);
  return {
    number: e.number, fullName: e.fullName, email: e.email, companyName: e.companyName, phone: e.phone, message: e.message,
    submittedAt: e.submittedAt.toISOString(), status, shownStatus: pending ? 'Enrichment pending' : status,
    lead: e.lead ? { id: e.lead.id, number: e.lead.number } : null,
  };
}

/** Locks the enquiry's row for the decision (spam and review serialise on it); null when there is none. */
async function lockRow(tx: Tx, id: number) {
  await tx.$queryRaw`SELECT id FROM contact_enquiries WHERE id = ${id} FOR UPDATE`;
  return tx.contactEnquiry.findUnique({ where: { id } });
}

class Conflict extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

/**
 * Website enquiries (spec §3): the staff list, detail, review decision and spam. Every role may do all of it; each
 * decision is audited with the user. Logs carry ids only.
 */
export const enquiryRoutes: FastifyPluginAsync = async (app) => {
  app.get('/enquiries', { preHandler: [requireUser] }, async (request): Promise<EnquiryList> => {
    const query = parseQuery(EnquiryListQuerySchema, request.query);
    const s = query.s;
    const search: Prisma.ContactEnquiryWhereInput = s
      ? {
          OR: (['number', 'fullName', 'email', 'companyName'] as const)
            .map((field) => ({ [field]: { contains: s, mode: 'insensitive' } })),
        }
      : {};
    const tabs = Object.keys(TABS) as EnquiryTab[];
    const [items, ...counted] = await Promise.all([
      prisma.contactEnquiry.findMany({
        where: { AND: [TABS[query.tab], search] }, select: ROW_SELECT, orderBy: [{ submittedAt: 'desc' }, { id: 'desc' }],
      }),
      ...tabs.map((t) => prisma.contactEnquiry.count({ where: TABS[t] })),
    ]);
    const counts = Object.fromEntries(tabs.map((t, i) => [t, counted[i]])) as Record<EnquiryTab, number>;
    return { items: items.map(toRow), counts };
  });

  app.get<{ Params: { number: string } }>('/enquiries/:number', { preHandler: [requireUser] }, async (request): Promise<EnquiryDetail> => {
    const e = await prisma.contactEnquiry.findUnique({
      where: { number: request.params.number },
      select: {
        ...ROW_SELECT, website: true, sourcePage: true, spamCheck: true, trace: true, reviewCandidates: true,
        contact: { select: { id: true, firstName: true, lastName: true } },
      },
    });
    if (!e) throw new NotFoundError();
    const ids = (e.reviewCandidates as unknown as number[]).filter((v) => Number.isInteger(v));
    const found = ids.length
      ? await prisma.company.findMany({ where: { id: { in: ids } }, select: { id: true, number: true, name: true } })
      : [];
    const byId = new Map(found.map((c) => [c.id, c]));
    return {
      ...toRow(e),
      website: e.website, sourcePage: e.sourcePage, spamCheck: e.spamCheck,
      trace: e.trace as unknown as EnquiryTraceStep[],
      contact: e.contact ? { id: e.contact.id, name: `${e.contact.firstName} ${e.contact.lastName}`.trim() } : null,
      company: e.company ? { id: e.company.id, number: e.company.number, name: e.company.name } : null,
      leadStatus: e.lead?.status ?? null,
      candidates: ids.flatMap((id) => (byId.has(id) ? [byId.get(id)!] : [])),
    };
  });

  /**
   * Decides a Needs review enquiry: an existing company (a candidate or any other) or a new one. Under the enquiry's
   * email lock (as the intake), so a decision and a new enquiry for the same person never both create a lead. When
   * the address now belongs to a person with a lead, the enquiry joins that lead; else createEnquiryLead (owner rule).
   */
  app.post<{ Params: { number: string } }>('/enquiries/:number/resolve', { preHandler: [requireUser] }, async (request, reply) => {
    const body = parseBody(EnquiryResolveSchema, request.body);
    const user = request.user!;
    const target = await prisma.contactEnquiry.findUnique({ where: { number: request.params.number }, select: { id: true, email: true } });
    if (!target) throw new NotFoundError();
    try {
      const result = await prisma.$transaction(async (tx) => {
        await lockEnquiry(tx, target.email);
        const enquiry = await lockRow(tx, target.id);
        if (!enquiry) throw new NotFoundError();
        if (enquiry.status !== 'Needs review') throw new Conflict('not_needs_review');
        const companyId = body.companyId === 'new' ? null : body.companyId;
        if (companyId !== null && !(await tx.company.findUnique({ where: { id: companyId }, select: { id: true } }))) {
          throw new ValidationError([{ path: ['companyId'], message: 'Unknown company' }]);
        }

        const trace = [...(enquiry.trace as unknown as EnquiryTraceStep[])];
        trace.push(step(`Review decided by user #${user.id}: ${companyId === null ? 'a new company' : `company #${companyId}`}`));
        // The address may have become a person with a lead since the enquiry arrived: it joins their lead.
        const known = await tx.contact.findMany({
          where: { isActive: true, businessEmail: { equals: enquiry.email, mode: 'insensitive' }, leads: { some: {} } },
          orderBy: { id: 'asc' },
          select: { id: true, companyId: true, leads: { select: { id: true, number: true }, orderBy: { id: 'asc' }, take: 1 } },
        });
        let link: EnquiryLeadLink;
        if (known[0]) {
          const lead = known[0].leads[0]!;
          await addEnquiryLine(tx, lead.id, enquiry);
          trace.push(step(`Linked to the person's lead ${lead.number} (lead unchanged)`));
          link = { leadId: lead.id, contactId: known[0].id, companyId: known[0].companyId, existing: true };
        } else {
          link = await createEnquiryLead(tx, enquiry, companyId, trace);
        }
        const status: EnquiryStatus = link.existing
          ? 'Processed · existing lead'
          : companyId === null ? 'Processed' : 'Processed · existing company';

        const lead = await tx.lead.findUniqueOrThrow({ where: { id: link.leadId }, select: { number: true, assignedToId: true } });
        if (!link.existing && lead.assignedToId !== null && lead.assignedToId !== user.id) {
          await notifyUser(
            tx, lead.assignedToId,
            `Website enquiry ${enquiry.number} from ${enquiry.fullName} (${enquiry.companyName}) reviewed · your lead ${lead.number}`,
            null, `/enquiries/${enquiry.number}`,
          );
          trace.push(step(`Notified the lead's owner (user #${lead.assignedToId})`));
        }
        const reviewedAt = new Date();
        await tx.contactEnquiry.update({
          where: { id: enquiry.id },
          data: {
            status, trace: trace as unknown as Prisma.InputJsonValue, leadId: link.leadId, contactId: link.contactId,
            companyId: link.companyId, reviewedById: user.id, reviewedAt,
          },
        });
        await audit(tx, {
          entityType: 'enquiry', entityId: enquiry.id, action: 'update', userId: user.id,
          before: { status: enquiry.status, leadId: enquiry.leadId, contactId: enquiry.contactId, companyId: enquiry.companyId },
          after: {
            decision: 'review', status, leadId: link.leadId, contactId: link.contactId, companyId: link.companyId,
            reviewedById: user.id, reviewedAt,
          },
        });
        const visible = await canSeeLead(tx, user, link.leadId);
        return { id: enquiry.id, leadId: link.leadId, leadNumber: lead.number, created: !link.existing, visible };
      });
      request.log.info({ enquiryId: result.id, leadId: result.leadId, userId: user.id }, 'enquiry review decided');
      // The number for the screen's toast ("Lead LD-… created from ENQ-…" or "ENQ-… added to lead LD-…"); the screen
      // opens the lead only when the deciding user may see it (a lead owned by someone else may not be theirs to open).
      return { leadId: result.leadId, leadNumber: result.leadNumber, created: result.created, visible: result.visible };
    } catch (err) {
      if (err instanceof Conflict) return reply.code(409).send({ error: err.code });
      throw err;
    }
  });

  /** Marks an enquiry Spam: only its status changes (its lead, if any, is not touched). */
  app.post<{ Params: { number: string } }>('/enquiries/:number/spam', { preHandler: [requireUser] }, async (request, reply) => {
    const user = request.user!;
    const target = await prisma.contactEnquiry.findUnique({ where: { number: request.params.number }, select: { id: true } });
    if (!target) throw new NotFoundError();
    try {
      await prisma.$transaction(async (tx) => {
        const enquiry = await lockRow(tx, target.id);
        if (!enquiry) throw new NotFoundError();
        if (enquiry.status === 'Spam') throw new Conflict('already_spam');
        const trace = [...(enquiry.trace as unknown as EnquiryTraceStep[]), step(`Marked spam by user #${user.id}`)];
        const reviewedAt = new Date();
        await tx.contactEnquiry.update({
          where: { id: enquiry.id },
          data: { status: 'Spam', trace: trace as unknown as Prisma.InputJsonValue, reviewedById: user.id, reviewedAt },
        });
        await audit(tx, {
          entityType: 'enquiry', entityId: enquiry.id, action: 'update', userId: user.id,
          before: { status: enquiry.status }, after: { decision: 'spam', status: 'Spam', reviewedById: user.id, reviewedAt },
        });
      });
      request.log.info({ enquiryId: target.id, userId: user.id }, 'enquiry marked spam');
      return { ok: true };
    } catch (err) {
      if (err instanceof Conflict) return reply.code(409).send({ error: err.code });
      throw err;
    }
  });
};
