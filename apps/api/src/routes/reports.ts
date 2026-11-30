import type { FastifyPluginAsync } from 'fastify';
import { prisma } from '../db.js';
import { requireUser } from '../plugins/auth.js';

/**
 * The prototype's Reports view (prototype/js/app.js `reports()`): leads by source over every non-archived lead (the
 * prototype counts all leads, not the viewer's), largest first; and enquiry conversion over every website enquiry
 * (contact_enquiries, spec §4): received = all (one that joined an existing lead still counts), spam blocked = Spam,
 * leads created = enquiries whose lead was created by them (the lead's enquiry_id is theirs), awaiting review = Needs
 * review, matched existing = joined an existing company or lead.
 */
export const reportRoutes: FastifyPluginAsync = async (app) => {
  app.get('/reports', { preHandler: [requireUser] }, async () => {
    const [groups, byStatus, created] = await Promise.all([
      prisma.lead.groupBy({ by: ['leadSource'], where: { archivedAt: null }, _count: { _all: true } }),
      prisma.contactEnquiry.groupBy({ by: ['status'], _count: { _all: true } }),
      prisma.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM contact_enquiries e JOIN leads l ON l.id = e.lead_id AND l.enquiry_id = e.id`,
    ]);
    const bySource = groups
      .map((g) => ({ source: g.leadSource, count: g._count._all }))
      .sort((a, b) => b.count - a.count || a.source.localeCompare(b.source));
    const of = (...statuses: string[]) =>
      byStatus.filter((g) => statuses.includes(g.status)).reduce((sum, g) => sum + g._count._all, 0);
    return {
      bySource,
      enquiries: {
        received: byStatus.reduce((sum, g) => sum + g._count._all, 0),
        spamBlocked: of('Spam'),
        leadsCreated: created[0]?.n ?? 0,
        awaitingReview: of('Needs review'),
        matchedExisting: of('Processed · existing company', 'Processed · existing lead'),
      },
    };
  });
};
