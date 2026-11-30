import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { prisma } from '../src/db';
import { receiveEnquiry } from '../src/enquiries/intake';
import { resetDb, seedLookups } from './helpers';
import { makeCompany, makeContact, makeLead, makeUser, signIn } from './factory';

let app: FastifyInstance;
beforeAll(async () => {
  process.env.TEST_LOGIN = '1';
  app = await buildApp();
});
afterAll(() => app.close());
beforeEach(async () => {
  await resetDb();
  await seedLookups();
});

const get = (cookie?: string) => app.inject({ method: 'GET', url: '/api/reports', headers: cookie ? { cookie } : {} });

describe('reports API', () => {
  it('401 when signed out', async () => {
    expect((await get()).statusCode).toBe(401);
  });

  it('leads by source counts every non-archived lead (as the prototype), largest first; enquiries are 0 with none', async () => {
    const rep = await makeUser({ role: 'SALES_REPRESENTATIVE' });
    const other = await makeUser({ role: 'SALES_REPRESENTATIVE' });
    await makeLead({ leadSource: 'Referral', assignedToId: other.id });
    await makeLead({ leadSource: 'Referral', assignedToId: null });
    await makeLead({ leadSource: 'LinkedIn', assignedToId: rep.id });
    await makeLead({ leadSource: 'Referral', archivedAt: new Date() });

    const res = await get(await signIn(app, rep));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      bySource: [
        { source: 'Referral', count: 2 },
        { source: 'LinkedIn', count: 1 },
      ],
      enquiries: { received: 0, spamBlocked: 0, leadsCreated: 0, awaitingReview: 0, matchedExisting: 0 },
    });
  });

  it('enquiry conversion from contact_enquiries: one enquiry of each kind', async () => {
    const user = await makeUser();
    const known = await makeCompany({ name: 'Known Co', website: 'https://known.example' });
    const person = await makeContact({ companyId: known.id, businessEmail: 'lee@known.example' });
    await makeLead({ companyId: known.id, contactId: person.id, leadSource: 'Referral' });
    await makeCompany({ name: 'Review Co' });

    // A new company: a lead created by the enquiry.
    expect((await receiveEnquiry({ fullName: 'A', email: 'a@brandnew.example', companyName: 'Brand New', message: 'Hi', consent: true })).status).toBe('Processed');
    // A new person at a known company (email domain): a lead created by the enquiry, matched an existing company.
    expect((await receiveEnquiry({ fullName: 'B', email: 'b@known.example', companyName: 'Known', message: 'Hi', consent: true })).status).toBe('Processed · existing company');
    // A known person with a lead: matched an existing lead, no lead created.
    expect((await receiveEnquiry({ fullName: 'Lee', email: 'lee@known.example', companyName: 'Known', message: 'Hi', consent: true })).status).toBe('Processed · existing lead');
    // Uncertain: awaiting review.
    expect((await receiveEnquiry({ fullName: 'C', email: 'c@gmail.com', companyName: 'Review Co', message: 'Hi', consent: true })).status).toBe('Needs review');
    // Marked spam (it created a lead, which stays and still counts as created).
    const spam = await receiveEnquiry({ fullName: 'D', email: 'd@spammy.example', companyName: 'Spammy', message: 'Hi', consent: true });
    await prisma.contactEnquiry.update({ where: { id: spam.id }, data: { status: 'Spam' } });

    const res = await get(await signIn(app, user));
    expect(res.statusCode).toBe(200);
    expect(res.json().enquiries).toEqual({ received: 5, spamBlocked: 1, leadsCreated: 3, awaitingReview: 1, matchedExisting: 2 });
  });
});
