import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { Prisma } from '@prisma/client';
import type { EnquiryDetail, EnquiryList, EnquirySubmit } from '@dait-crm/shared';
import { buildApp } from '../src/app';
import { prisma } from '../src/db';
import { receiveEnquiry } from '../src/enquiries/intake';
import { resetDb, seedLookups } from './helpers';
import { makeCompany, makeContact, makeLead, makeUser, signIn } from './factory';

let app: FastifyInstance;
beforeAll(async () => {
  app = await buildApp();
});
afterAll(async () => {
  await app.close();
  await prisma.$disconnect();
});
beforeEach(async () => {
  await resetDb();
  await seedLookups();
});

const get = (url: string, cookie?: string) => app.inject({ method: 'GET', url, headers: cookie ? { cookie } : {} });
const post = (url: string, cookie: string, payload: object = {}) => app.inject({ method: 'POST', url, headers: { cookie }, payload });

const submission = (o: Partial<EnquirySubmit> = {}): EnquirySubmit => ({
  fullName: 'Ana Ruiz', email: 'ana.ruiz@gmail.com', companyName: 'KPMG', message: 'We need a new website for our launch.',
  consent: true, sourcePage: '/contact/', ...o,
});

/** A stored enquiry with the given processing columns (no matching run). */
async function enquiry(data: Partial<Prisma.ContactEnquiryUncheckedCreateInput>) {
  return prisma.contactEnquiry.create({
    data: {
      fullName: 'Someone', email: 'someone@example.com', companyName: 'Some Co', message: 'Hello', consent: true,
      status: 'Processed', ...data,
    },
  });
}

describe('GET /api/enquiries', () => {
  test('401 when signed out', async () => {
    expect((await get('/api/enquiries')).statusCode).toBe(401);
    expect((await get('/api/enquiries/ENQ-0001')).statusCode).toBe(401);
  });

  test('counts per tab (not narrowed by the search), newest first, Enrichment pending only while research is queued or running (Not started is Processed), search on number, name, email and company; a Sales Representative sees it all', async () => {
    const rep = await makeUser({ role: 'SALES_REPRESENTATIVE' });
    const done = await makeCompany({ name: 'Done Co' });
    await prisma.company.update({ where: { id: done.id }, data: { aiResearchStatus: 'Completed' } });
    const fresh = await makeCompany({ name: 'Fresh Co' }); // research Not started
    const queued = await makeCompany({ name: 'Queued Co' });
    await prisma.company.update({ where: { id: queued.id }, data: { aiResearchStatus: 'Processing' } });
    const lead = await makeLead({ companyId: done.id, assignedToId: null });

    const t = (min: number) => new Date(Date.UTC(2026, 10, 30, 9, min));
    const e1 = await enquiry({ fullName: 'Ana Ruiz', email: 'Ana@Done.example', companyName: 'Done Co', companyId: done.id, leadId: lead.id, submittedAt: t(1) });
    const e2 = await enquiry({ fullName: 'Ben Ode', email: 'ben@fresh.example', companyName: 'Fresh Co', status: 'Processed · existing company', companyId: fresh.id, submittedAt: t(2) });
    const e3 = await enquiry({ fullName: 'Cara Lim', email: 'cara@acme.example', companyName: 'ACME Inc.', status: 'Needs review', submittedAt: t(3) });
    const e4 = await enquiry({ fullName: 'Dan Spam', email: 'dan@spam.example', companyName: 'Spam Ltd', status: 'Spam', submittedAt: t(4) });
    const e5 = await enquiry({ fullName: 'Eva Q', email: 'eva@queued.example', companyName: 'Queued Co', status: 'Processed · existing lead', companyId: queued.id, submittedAt: t(5) });
    const cookie = await signIn(app, rep);

    const all = await get('/api/enquiries', cookie);
    expect(all.statusCode).toBe(200);
    const body = all.json<EnquiryList>();
    const counts = { all: 5, processed: 2, pending: 1, review: 1, spam: 1 };
    expect(body.counts).toEqual(counts);
    expect(body.items.map((r) => r.number)).toEqual([e5, e4, e3, e2, e1].map((e) => e.number));
    expect(body.items.find((r) => r.number === e1.number)).toEqual({
      number: e1.number, fullName: 'Ana Ruiz', email: 'Ana@Done.example', companyName: 'Done Co', phone: null, message: 'Hello',
      submittedAt: t(1).toISOString(), status: 'Processed', shownStatus: 'Processed', lead: { id: lead.id, number: lead.number },
    });
    // Research is not automatic: a company never researched is not "pending" anything.
    expect(body.items.find((r) => r.number === e2.number)).toMatchObject({ status: 'Processed · existing company', shownStatus: 'Processed · existing company', lead: null });
    expect(body.items.find((r) => r.number === e5.number)).toMatchObject({ shownStatus: 'Enrichment pending' });
    expect(body.items.find((r) => r.number === e3.number)).toMatchObject({ shownStatus: 'Needs review' });

    const tab = async (q: string) => {
      const res = await get(`/api/enquiries?${q}`, cookie);
      expect(res.statusCode).toBe(200);
      const b = res.json<EnquiryList>();
      expect(b.counts).toEqual(counts);
      return b.items.map((r) => r.number);
    };
    expect(await tab('tab=processed')).toEqual([e2.number, e1.number]);
    expect(await tab('tab=pending')).toEqual([e5.number]);
    expect(await tab('tab=review')).toEqual([e3.number]);
    expect(await tab('tab=spam')).toEqual([e4.number]);
    expect(await tab('tab=all')).toHaveLength(5);
    expect(await tab(`s=${e2.number.toLowerCase()}`)).toEqual([e2.number]);
    expect(await tab('s=CARA')).toEqual([e3.number]);
    expect(await tab('s=ana@done')).toEqual([e1.number]);
    expect(await tab('s=acme')).toEqual([e3.number]);
    expect(await tab('tab=spam&s=acme')).toEqual([]);
    expect((await get('/api/enquiries?tab=nope', cookie)).statusCode).toBe(400);
  });

  test('detail: the row plus website, source page, spam check, trace, contact, company, lead status and candidates; 404 for an unknown number', async () => {
    const rep = await makeUser({ role: 'SALES_REPRESENTATIVE' });
    const acme = await makeCompany({ name: 'ACME', website: 'https://acme.example' });
    const acme2 = await makeCompany({ name: 'Acme Inc' });
    const contact = await makeContact({ companyId: acme.id, firstName: 'Ana', lastName: 'Ruiz', businessEmail: 'ana@acme.example' });
    const lead = await makeLead({ companyId: acme.id, contactId: contact.id, status: 'Contacted' });
    const trace = [{ at: '2026-11-30T09:00:00.000Z', text: 'Validated and stored' }];
    const linked = await enquiry({
      fullName: 'Ana Ruiz', website: 'https://acme.example', sourcePage: '/contact/', phone: '+44 1', trace,
      leadId: lead.id, contactId: contact.id, companyId: acme.id, status: 'Processed · existing lead',
    });
    const review = await enquiry({ status: 'Needs review', reviewCandidates: [acme2.id, acme.id] });
    const cookie = await signIn(app, rep);

    const res = await get(`/api/enquiries/${linked.number}`, cookie);
    expect(res.statusCode).toBe(200);
    expect(res.json<EnquiryDetail>()).toEqual({
      number: linked.number, fullName: 'Ana Ruiz', email: 'someone@example.com', companyName: 'Some Co', phone: '+44 1',
      message: 'Hello', submittedAt: linked.submittedAt.toISOString(), status: 'Processed · existing lead',
      shownStatus: 'Processed · existing lead', lead: { id: lead.id, number: lead.number },
      website: 'https://acme.example', sourcePage: '/contact/', spamCheck: 'Passed', trace,
      contact: { id: contact.id, name: 'Ana Ruiz' }, company: { id: acme.id, number: acme.number, name: 'ACME' },
      leadStatus: 'Contacted', candidates: [],
    });

    const r2 = (await get(`/api/enquiries/${review.number}`, cookie)).json<EnquiryDetail>();
    expect(r2).toMatchObject({ lead: null, contact: null, company: null, leadStatus: null, shownStatus: 'Needs review' });
    expect(r2.candidates).toEqual([
      { id: acme2.id, number: acme2.number, name: 'Acme Inc' },
      { id: acme.id, number: acme.number, name: 'ACME' },
    ]);
    expect((await get('/api/enquiries/ENQ-9999', cookie)).statusCode).toBe(404);
  });
});

describe('POST /api/enquiries/:number/resolve', () => {
  test("a candidate company: the person's lead with the company's owner (owner rule), status Processed · existing company, reviewed by the decider, audited, owner notified; twice → 409", async () => {
    const owner = await makeUser({ name: 'Carlos' });
    const rep = await makeUser({ role: 'SALES_REPRESENTATIVE' });
    const kpmg = await makeCompany({ name: 'KPMG', website: 'https://kpmg.com' });
    await makeLead({ companyId: kpmg.id, assignedToId: owner.id, leadSource: 'Referral' });
    const received = await receiveEnquiry(submission());
    expect(received.status).toBe('Needs review');
    const cookie = await signIn(app, rep);

    const res = await post(`/api/enquiries/${received.number}/resolve`, cookie, { companyId: kpmg.id });
    expect(res.statusCode).toBe(200);
    const { leadId, leadNumber, created, visible } = res.json<{ leadId: number; leadNumber: string; created: boolean; visible: boolean }>();
    const lead = await prisma.lead.findUniqueOrThrow({ where: { id: leadId } });
    // The lead's number too, for the "Lead LD-… created from ENQ-…" toast.
    expect(leadNumber).toBe(lead.number);
    // A new lead, owned by Carlos: the deciding Sales Representative may not open it.
    expect(created).toBe(true);
    expect(visible).toBe(false);
    expect(lead).toMatchObject({
      companyId: kpmg.id, assignedToId: owner.id, leadSource: 'Website Contact Form', leadType: 'Lead', status: 'New',
      enquiryId: received.id, createdById: null,
    });
    const contact = await prisma.contact.findUniqueOrThrow({ where: { id: lead.contactId! } });
    expect(contact).toMatchObject({ companyId: kpmg.id, businessEmail: 'ana.ruiz@gmail.com' });

    const e = await prisma.contactEnquiry.findUniqueOrThrow({ where: { id: received.id } });
    expect(e).toMatchObject({ status: 'Processed · existing company', leadId, contactId: contact.id, companyId: kpmg.id, reviewedById: rep.id });
    expect(e.reviewedAt).toBeInstanceOf(Date);
    const trace = e.trace as { text: string }[];
    expect(trace.some((s) => s.text === `Review decided by user #${rep.id}: company #${kpmg.id}`)).toBe(true);
    expect(trace.some((s) => /^Created lead LD-\S+ \(owner user #\d+\)$/.test(s.text))).toBe(true);
    expect(trace.at(-1)!.text).toBe(`Notified the lead's owner (user #${owner.id})`);

    const audits = await prisma.auditLog.findMany({ where: { entityType: 'enquiry', entityId: String(received.id), action: 'update' } });
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ userId: rep.id, after: expect.objectContaining({ decision: 'review', status: 'Processed · existing company', leadId }) });
    const ownerNotes = await prisma.notification.findMany({ where: { userId: owner.id, text: { contains: 'reviewed' } } });
    expect(ownerNotes.map((n) => n.text)).toEqual([`Website enquiry ${received.number} from Ana Ruiz (KPMG) reviewed · your lead ${lead.number}`]);

    const again = await post(`/api/enquiries/${received.number}/resolve`, cookie, { companyId: kpmg.id });
    expect(again.statusCode).toBe(409);
    expect(await prisma.lead.count({ where: { enquiryId: received.id } })).toBe(1);
  });

  test("'new': a new company, contact and unassigned lead; status Processed; any existing company (not a candidate) is accepted", async () => {
    const admin = await makeUser({ role: 'ADMINISTRATOR' });
    await makeCompany({ name: 'KPMG' });
    const other = await makeCompany({ name: 'Unrelated' });
    const a = await receiveEnquiry(submission());
    const b = await receiveEnquiry(submission({ email: 'bo@gmail.com', fullName: 'Bo Li' }));
    const cookie = await signIn(app, admin);

    const res = await post(`/api/enquiries/${a.number}/resolve`, cookie, { companyId: 'new' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ created: true, visible: true });
    const lead = await prisma.lead.findUniqueOrThrow({ where: { id: res.json<{ leadId: number }>().leadId } });
    expect(lead).toMatchObject({ assignedToId: null, leadSource: 'Website Contact Form', enquiryId: a.id });
    expect(await prisma.company.count({ where: { name: 'KPMG' } })).toBe(2);
    expect(await prisma.contactEnquiry.findUniqueOrThrow({ where: { id: a.id } }))
      .toMatchObject({ status: 'Processed', reviewedById: admin.id, companyId: lead.companyId });

    const res2 = await post(`/api/enquiries/${b.number}/resolve`, cookie, { companyId: other.id });
    expect(res2.statusCode).toBe(200);
    expect(await prisma.contactEnquiry.findUniqueOrThrow({ where: { id: b.id } }))
      .toMatchObject({ status: 'Processed · existing company', companyId: other.id });
  });

  test("the email now belongs to a person with a lead: linked to that lead (unchanged), status Processed · existing lead, no new lead", async () => {
    const rep = await makeUser();
    const kpmg = await makeCompany({ name: 'KPMG' });
    const received = await receiveEnquiry(submission());
    const elsewhere = await makeCompany({ name: 'Elsewhere' });
    const person = await makeContact({ companyId: elsewhere.id, businessEmail: 'ANA.RUIZ@gmail.com' });
    const theirs = await makeLead({ companyId: elsewhere.id, contactId: person.id, status: 'Lost' });
    const cookie = await signIn(app, rep);

    const res = await post(`/api/enquiries/${received.number}/resolve`, cookie, { companyId: kpmg.id });
    expect(res.statusCode).toBe(200);
    // Joined, not created; unassigned, so the Sales Representative may open it.
    expect(res.json()).toEqual({ leadId: theirs.id, leadNumber: theirs.number, created: false, visible: true });
    expect(await prisma.lead.findUniqueOrThrow({ where: { id: theirs.id } })).toEqual(theirs);
    expect(await prisma.lead.count()).toBe(1);
    expect(await prisma.contactEnquiry.findUniqueOrThrow({ where: { id: received.id } }))
      .toMatchObject({ status: 'Processed · existing lead', leadId: theirs.id, contactId: person.id, companyId: elsewhere.id, reviewedById: rep.id });
    const lines = await prisma.leadActivity.findMany({ where: { leadId: theirs.id } });
    expect(lines.map((l) => l.title)).toEqual([`Website enquiry ${received.number} · We need a new website for our launch.`]);
  });

  test('400 for an unknown company or a bad body, 404 for an unknown enquiry, 409 when not Needs review', async () => {
    const rep = await makeUser();
    await makeCompany({ name: 'KPMG' });
    const received = await receiveEnquiry(submission());
    const done = await enquiry({ status: 'Processed' });
    const cookie = await signIn(app, rep);

    expect((await post(`/api/enquiries/${received.number}/resolve`, cookie, { companyId: 999999 })).statusCode).toBe(400);
    expect((await post(`/api/enquiries/${received.number}/resolve`, cookie, { companyId: 'x' })).statusCode).toBe(400);
    expect((await post(`/api/enquiries/${received.number}/resolve`, cookie, {})).statusCode).toBe(400);
    expect((await post('/api/enquiries/ENQ-9999/resolve', cookie, { companyId: 'new' })).statusCode).toBe(404);
    expect((await post(`/api/enquiries/${done.number}/resolve`, cookie, { companyId: 'new' })).statusCode).toBe(409);
    expect(await prisma.contactEnquiry.findUniqueOrThrow({ where: { id: received.id } })).toMatchObject({ status: 'Needs review', reviewedById: null });
  });
});

describe('POST /api/enquiries/:number/spam', () => {
  test('status Spam, trace and audit with the user; its lead untouched; twice → 409; 404 unknown', async () => {
    const rep = await makeUser({ role: 'SALES_REPRESENTATIVE' });
    const received = await receiveEnquiry(submission({ companyName: 'Brand New Co', email: 'x@brandnew.example' }));
    expect(received.status).toBe('Processed');
    const before = await prisma.lead.findUniqueOrThrow({ where: { id: received.leadId! } });
    const cookie = await signIn(app, rep);

    const res = await post(`/api/enquiries/${received.number}/spam`, cookie);
    expect(res.statusCode).toBe(200);
    const e = await prisma.contactEnquiry.findUniqueOrThrow({ where: { id: received.id } });
    expect(e).toMatchObject({ status: 'Spam', leadId: before.id, reviewedById: rep.id });
    expect((e.trace as { text: string }[]).at(-1)!.text).toBe(`Marked spam by user #${rep.id}`);
    expect(await prisma.lead.findUniqueOrThrow({ where: { id: before.id } })).toEqual(before);
    expect(await prisma.auditLog.findFirst({ where: { entityType: 'enquiry', entityId: String(received.id), action: 'update' } }))
      .toMatchObject({ userId: rep.id, before: expect.objectContaining({ status: 'Processed' }), after: expect.objectContaining({ decision: 'spam', status: 'Spam' }) });

    expect((await post(`/api/enquiries/${received.number}/spam`, cookie)).statusCode).toBe(409);
    expect((await post('/api/enquiries/ENQ-9999/spam', cookie)).statusCode).toBe(404);
  });
});

describe('GET /api/leads/:id: the original enquiry (lead page side card)', () => {
  test('a lead from an enquiry carries its number, message and time; any other lead has null', async () => {
    const admin = await makeUser({ role: 'ADMINISTRATOR' });
    const received = await receiveEnquiry(submission({ companyName: 'Brand New Co', email: 'ana@brandnew.example' }));
    expect(received.leadId).not.toBeNull();
    const cookie = await signIn(app, admin);
    const stored = await prisma.contactEnquiry.findUniqueOrThrow({ where: { id: received.id } });
    const res = await get(`/api/leads/${received.leadId}`, cookie);
    expect(res.statusCode).toBe(200);
    expect(res.json().enquiry).toEqual({
      number: received.number, message: 'We need a new website for our launch.', submittedAt: stored.submittedAt.toISOString(),
    });
    const other = await makeLead({});
    expect((await get(`/api/leads/${other.id}`, cookie)).json().enquiry).toBeNull();
  });
});
