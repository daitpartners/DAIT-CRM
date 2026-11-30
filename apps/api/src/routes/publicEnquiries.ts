import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { EnquirySubmitSchema } from '@dait-crm/shared';
import { receiveEnquiry } from '../enquiries/intake.js';

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

/** Constant-time comparison of the given key with the configured one (hashed first, so lengths never leak). */
function keyMatches(given: string | string[] | undefined, expected: string): boolean {
  if (typeof given !== 'string' || given === '') return false;
  const digest = (v: string) => createHash('sha256').update(v).digest();
  return timingSafeEqual(digest(given), digest(expected));
}

/**
 * Only the website's own server (daitpartners.com's contact.php on the same machine) may post: straight to loopback,
 * never through the proxy (which adds X-Forwarded-For), with the shared key. `request.ip` is not used: trustProxy
 * turns it into the forwarded client.
 */
function fromWebsiteServer(request: FastifyRequest, key: string): boolean {
  return LOOPBACK.has(request.socket.remoteAddress ?? '')
    && request.headers['x-forwarded-for'] === undefined
    && keyMatches(request.headers['x-enquiry-key'], key);
}

/** Website enquiries (spec §2): the only unauthenticated write. Off (404) until WEBSITE_ENQUIRY_KEY is set. */
export const publicEnquiryRoutes: FastifyPluginAsync = async (app) => {
  app.post('/public/enquiries', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (request, reply) => {
    const key = process.env.WEBSITE_ENQUIRY_KEY;
    if (!key) return reply.code(404).send({ error: 'not_found' });
    if (!fromWebsiteServer(request, key)) return reply.code(403).send({ error: 'forbidden' });
    const parsed = EnquirySubmitSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(422).send({ error: 'validation', issues: parsed.error.issues.map((i) => ({ path: i.path, message: i.message })) });
    }
    const result = await receiveEnquiry(parsed.data, { log: request.log });
    request.log.info({ enquiryId: result.id, status: result.status, leadId: result.leadId }, 'website enquiry received');
    return { ok: true, number: result.number };
  });
};
