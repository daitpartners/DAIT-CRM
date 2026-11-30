import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { Prisma } from '@prisma/client';
import type { EnquirySubmit } from '@dait-crm/shared';
import { buildApp } from '../src/app';
import { prisma } from '../src/db';
import * as person from '../src/leads/person';
import { processEnquiry, receiveEnquiry } from '../src/enquiries/intake';
import { resetDb, seedLookups } from './helpers';
import { makeCompany, makeContact, makeLead, makeUser } from './factory';

// Step 2 of the matching creates the lead through createLeadForPerson: the failure test makes it throw once.
vi.mock('../src/leads/person', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/leads/person')>();
  return { ...actual, createLeadForPerson: vi.fn(actual.createLeadForPerson) };
});

const KEY = 'test-enquiry-key-0123456789abcdef';

const apps: FastifyInstance[] = [];
async function app() {
  const a = await buildApp();
  apps.push(a);
  return a;
}

beforeEach(async () => {
  await resetDb();
  await seedLookups();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  while (apps.length) await apps.pop()!.close();
});

afterAll(async () => {
  await prisma.$disconnect();
});

const submission = (o: Partial<EnquirySubmit> = {}): EnquirySubmit => ({
  fullName: 'Ana Ruiz', email: 'ana@newco.example', companyName: 'NewCo', message: 'We need a new website for our launch.',
  consent: true, sourcePage: '/contact/', visitorIp: '203.0.113.9', ...o,
});

const notificationsOf = async (userId: number) => prisma.notification.findMany({ where: { userId }, orderBy: { id: 'asc' } });

describe('POST /api/public/enquiries', () => {
  test('refuses without the key, with a wrong key, and through the proxy (x-forwarded-for) even with the key', async () => {
    const a = await app();
    const payload = submission();
    // No key configured: the endpoint is off.
    vi.stubEnv('WEBSITE_ENQUIRY_KEY', '');
    expect((await a.inject({ method: 'POST', url: '/api/public/enquiries', payload, headers: { 'x-enquiry-key': KEY } })).statusCode).toBe(404);

    vi.stubEnv('WEBSITE_ENQUIRY_KEY', KEY);
    const post = (headers: Record<string, string>, remoteAddress = '127.0.0.1', body: unknown = payload) =>
      a.inject({ method: 'POST', url: '/api/public/enquiries', payload: body as object, headers, remoteAddress });
    expect((await post({})).statusCode).toBe(403);
    expect((await post({ 'x-enquiry-key': 'wrong' })).statusCode).toBe(403);
    expect((await post({ 'x-enquiry-key': `${KEY}x` })).statusCode).toBe(403);
    expect((await post({ 'x-enquiry-key': KEY, 'x-forwarded-for': '203.0.113.9' })).statusCode).toBe(403);
    expect((await post({ 'x-enquiry-key': KEY }, '203.0.113.9')).statusCode).toBe(403);
    expect(await prisma.contactEnquiry.count()).toBe(0);

    const bad = await post({ 'x-enquiry-key': KEY }, '127.0.0.1', { ...payload, email: 'not-an-email' });
    expect(bad.statusCode).toBe(422);
    expect(await prisma.contactEnquiry.count()).toBe(0);

    const ok = await post({ 'x-enquiry-key': KEY });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ ok: true, number: 'ENQ-0001' });
    expect(await prisma.contactEnquiry.count()).toBe(1);
  });
});

describe('receiveEnquiry', () => {
  test('a new person at a new company: company, contact, unassigned lead (Website Contact Form, Lead, New, enquiryId), status Processed, timeline line, every active user notified with link /enquiries/ENQ-0001', async () => {
    const u1 = await makeUser();
    const u2 = await makeUser({ role: 'ADMINISTRATOR' });
    const gone = await makeUser({ isActive: false });

    const result = await receiveEnquiry(submission({ fullName: 'Ana Maria Ruiz', website: 'https://www.newco.example/about', phone: '+44 20 7946 0000' }));

    expect(result).toMatchObject({ number: 'ENQ-0001', status: 'Processed' });
    const enquiry = await prisma.contactEnquiry.findUniqueOrThrow({ where: { id: result.id } });
    const company = await prisma.company.findFirstOrThrow({ where: { name: 'NewCo' } });
    expect(company).toMatchObject({ website: 'https://www.newco.example/about', domain: 'newco.example', country: '', createdById: null });
    const contact = await prisma.contact.findFirstOrThrow({ where: { companyId: company.id } });
    expect(contact).toMatchObject({
      firstName: 'Ana', lastName: 'Maria Ruiz', businessEmail: 'ana@newco.example', phone: '+44 20 7946 0000', isPrimary: true,
    });
    const lead = await prisma.lead.findUniqueOrThrow({ where: { id: result.leadId! } });
    expect(lead).toMatchObject({
      companyId: company.id, contactId: contact.id, leadSource: 'Website Contact Form', leadType: 'Lead', status: 'New',
      enquiryId: enquiry.id, createdById: null, assignedToId: null, outreachLanguage: 'en', country: '',
    });
    expect(enquiry).toMatchObject({ status: 'Processed', leadId: lead.id, contactId: contact.id, companyId: company.id, reviewCandidates: [] });
    const trace = enquiry.trace as { at: string; text: string }[];
    expect(trace[0]!.text).toBe('Validated and stored');
    expect(trace.length).toBeGreaterThan(2);
    expect(JSON.stringify(trace)).not.toContain('@');

    const lines = await prisma.leadActivity.findMany({ where: { leadId: lead.id }, orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }] });
    expect(lines.map((l) => l.title)).toEqual(['Lead created', 'Website enquiry ENQ-0001 · We need a new website for our launch.']);
    expect(lines[1]).toMatchObject({ activityType: 'enquiry', relatedType: 'enquiry', relatedId: enquiry.id, byUserId: null });

    for (const u of [u1, u2]) {
      expect(await notificationsOf(u.id)).toEqual([
        expect.objectContaining({ text: 'New website enquiry ENQ-0001 from Ana Maria Ruiz (NewCo)', link: '/enquiries/ENQ-0001' }),
      ]);
    }
    expect(await notificationsOf(gone.id)).toEqual([]);
    expect(await prisma.auditLog.findFirst({ where: { entityType: 'enquiry', entityId: String(enquiry.id) } }))
      .toMatchObject({ action: 'create', userId: null });
  });

  test("a new person whose email domain is a known company with an owned lead: their own lead with that owner; the owner's notification says your lead", async () => {
    const owner = await makeUser({ name: 'Carlos' });
    const other = await makeUser();
    const kpmg = await makeCompany({ name: 'KPMG', website: 'https://kpmg.com', country: 'United States' });
    const amanda = await makeContact({ companyId: kpmg.id, businessEmail: 'amanda@kpmg.com' });
    const main = await makeLead({
      companyId: kpmg.id, companyName: 'KPMG', contactId: amanda.id, country: 'United States', leadSource: 'Import',
      outreachLanguage: 'es', leadType: 'Prospect', assignedToId: owner.id, status: 'Contacted',
    });

    const result = await receiveEnquiry(submission({ fullName: 'Elaine', email: 'Elaine@KPMG.com', companyName: 'KPMG LLP' }));

    expect(result.status).toBe('Processed · existing company');
    const lead = await prisma.lead.findUniqueOrThrow({ where: { id: result.leadId! } });
    expect(lead.id).not.toBe(main.id);
    expect(lead).toMatchObject({
      companyId: kpmg.id, assignedToId: owner.id, leadSource: 'Website Contact Form', leadType: 'Lead', status: 'New',
      outreachLanguage: 'es', createdById: null,
    });
    const contact = await prisma.contact.findUniqueOrThrow({ where: { id: lead.contactId! } });
    expect(contact).toMatchObject({ companyId: kpmg.id, firstName: 'Elaine', lastName: '' });
    expect(await prisma.company.count()).toBe(1);
    expect((await notificationsOf(owner.id)).map((n) => n.text))
      .toEqual([`New website enquiry ENQ-0001 from Elaine (KPMG LLP) · your lead ${lead.number}`]);
    expect((await notificationsOf(other.id)).map((n) => n.text)).toEqual(['New website enquiry ENQ-0001 from Elaine (KPMG LLP)']);
  });

  test('a known person with a lead (even Lost and archived): no new lead, timeline line added, status/owner/source/archive unchanged, status Processed · existing lead, notification names the lead and its status', async () => {
    const owner = await makeUser();
    const other = await makeUser();
    const company = await makeCompany({ name: 'Acme', website: 'acme.example' });
    const ana = await makeContact({ companyId: company.id, businessEmail: 'ana@acme.example' });
    const lead = await makeLead({
      companyId: company.id, contactId: ana.id, status: 'Lost', archivedAt: new Date('2026-11-01T00:00:00Z'),
      assignedToId: owner.id, leadSource: 'Referral',
    });
    const before = await prisma.lead.findUniqueOrThrow({ where: { id: lead.id } });

    const result = await receiveEnquiry(submission({ email: 'ANA@acme.example', companyName: 'Acme Ltd', message: `Hello again.\n\n${'x'.repeat(200)}` }));

    expect(result).toMatchObject({ status: 'Processed · existing lead', leadId: lead.id });
    expect(await prisma.lead.count()).toBe(1);
    expect(await prisma.contact.count()).toBe(1);
    const after = await prisma.lead.findUniqueOrThrow({ where: { id: lead.id } });
    expect(after).toEqual(before);
    const lines = await prisma.leadActivity.findMany({ where: { leadId: lead.id } });
    expect(lines).toEqual([expect.objectContaining({
      activityType: 'enquiry', relatedType: 'enquiry', relatedId: result.id, byUserId: null,
      title: `Website enquiry ENQ-0001 · ${`Hello again. ${'x'.repeat(200)}`.slice(0, 80)}`,
    })]);
    expect(await prisma.contactEnquiry.findUniqueOrThrow({ where: { id: result.id } }))
      .toMatchObject({ leadId: lead.id, contactId: ana.id, companyId: company.id });
    const text = `New website enquiry ENQ-0001 from Ana Ruiz (Acme Ltd) · existing lead ${lead.number} (Lost)`;
    expect((await notificationsOf(other.id)).map((n) => n.text)).toEqual([text]);
    expect((await notificationsOf(owner.id)).map((n) => n.text)).toEqual([`${text} · your lead ${lead.number}`]);
  });

  test('a known person without a lead: their lead is created', async () => {
    const owner = await makeUser();
    const company = await makeCompany({ name: 'Acme', website: 'acme.example' });
    await makeLead({ companyId: company.id, assignedToId: owner.id });
    const ana = await makeContact({ companyId: company.id, businessEmail: 'ana@acme.example' });

    const result = await receiveEnquiry(submission({ email: 'ana@acme.example', companyName: 'Acme' }));

    expect(result.status).toBe('Processed · existing company');
    const lead = await prisma.lead.findUniqueOrThrow({ where: { id: result.leadId! } });
    expect(lead).toMatchObject({ contactId: ana.id, companyId: company.id, assignedToId: owner.id, leadSource: 'Website Contact Form', enquiryId: result.id });
    expect(await prisma.contact.count()).toBe(1);
  });

  test('a person known only as a lead without a person (imported, Lost and archived) at an email-domain company: that lead gets the new contact; no new lead; status/owner/source/archive unchanged', async () => {
    const owner = await makeUser();
    const kpmg = await makeCompany({ name: 'KPMG', website: 'https://kpmg.com' });
    const waiting = await makeLead({
      companyId: kpmg.id, contactId: null, businessEmail: 'Elaine@KPMG.com', status: 'Lost', assignedToId: owner.id,
      leadSource: 'Import', archivedAt: new Date('2026-11-01T00:00:00Z'),
    });

    const result = await receiveEnquiry(submission({ fullName: 'Elaine Reyes', email: 'elaine@kpmg.com', companyName: 'KPMG' }));

    expect(result).toMatchObject({ status: 'Processed · existing lead', leadId: waiting.id });
    expect(await prisma.lead.count()).toBe(1);
    const contact = await prisma.contact.findFirstOrThrow({ where: { companyId: kpmg.id } });
    expect(contact).toMatchObject({ firstName: 'Elaine', lastName: 'Reyes' });
    const after = await prisma.lead.findUniqueOrThrow({ where: { id: waiting.id } });
    expect(after).toMatchObject({
      contactId: contact.id, status: 'Lost', assignedToId: owner.id, leadSource: 'Import', archivedAt: waiting.archivedAt, enquiryId: null,
    });
    const titles = (await prisma.leadActivity.findMany({ where: { leadId: waiting.id }, orderBy: { id: 'asc' } })).map((l) => l.title);
    expect(titles).toEqual(['Contact switched to Elaine Reyes', 'Website enquiry ENQ-0001 · We need a new website for our launch.']);
    expect(await prisma.contactEnquiry.findUniqueOrThrow({ where: { id: result.id } }))
      .toMatchObject({ leadId: waiting.id, contactId: contact.id, companyId: kpmg.id });
    expect((await notificationsOf(owner.id)).map((n) => n.text))
      .toEqual([`New website enquiry ENQ-0001 from Elaine Reyes (KPMG) · existing lead ${waiting.number} (Lost) · your lead ${waiting.number}`]);
  });

  test('a gmail address waiting on two leads without a person: the lowest-id lead gets the person, no new company, the trace names the other lead', async () => {
    const shop = await makeCompany({ name: 'Raj Prints' });
    const other = await makeCompany({ name: 'Raj Old Shop' });
    const first = await makeLead({ companyId: shop.id, contactId: null, businessEmail: 'raj.k@gmail.com' });
    const second = await makeLead({ companyId: other.id, contactId: null, businessEmail: 'RAJ.K@gmail.com' });

    const result = await receiveEnquiry(submission({ fullName: 'Raj', email: 'raj.k@gmail.com', companyName: 'Raj Prints Pvt' }));

    expect(result).toMatchObject({ status: 'Processed · existing lead', leadId: first.id });
    expect(await prisma.company.count()).toBe(2);
    expect(await prisma.lead.count()).toBe(2);
    expect((await prisma.lead.findUniqueOrThrow({ where: { id: second.id } })).contactId).toBeNull();
    const trace = ((await prisma.contactEnquiry.findUniqueOrThrow({ where: { id: result.id } })).trace as { text: string }[]).map((t) => t.text);
    expect(trace.some((t) => t.includes(first.number) && t.includes(second.number))).toBe(true);
  });

  test('a known person without a lead whose company has a lead waiting for their address: that lead gets the person', async () => {
    const company = await makeCompany({ name: 'Acme', website: 'acme.example' });
    const ana = await makeContact({ companyId: company.id, businessEmail: 'ana@acme.example' });
    const waiting = await makeLead({ companyId: company.id, contactId: null, businessEmail: 'ana@acme.example', status: 'Contacted' });

    const result = await receiveEnquiry(submission({ email: 'ana@acme.example', companyName: 'Acme' }));

    expect(result).toMatchObject({ status: 'Processed · existing lead', leadId: waiting.id });
    expect(await prisma.lead.count()).toBe(1);
    expect(await prisma.contact.count()).toBe(1);
    expect(await prisma.lead.findUniqueOrThrow({ where: { id: waiting.id } })).toMatchObject({ contactId: ana.id, status: 'Contacted' });
  });

  test('a gmail address with an unknown company name: new company and lead; never linked to another gmail company', async () => {
    const gmailCo = await makeCompany({ name: 'Old Gmail Co', businessEmail: 'boss@gmail.com' });
    await makeContact({ companyId: gmailCo.id, businessEmail: 'boss@gmail.com' });

    const result = await receiveEnquiry(submission({ email: 'raj.k@gmail.com', companyName: 'Raj Prints' }));

    expect(result.status).toBe('Processed');
    const lead = await prisma.lead.findUniqueOrThrow({ where: { id: result.leadId! }, include: { company: true } });
    expect(lead.companyId).not.toBe(gmailCo.id);
    expect(lead.company).toMatchObject({ name: 'Raj Prints', domain: null, country: '' });
  });

  test('a company name or typed website matching a company (no email-domain match): Needs review with candidates, no lead', async () => {
    const byName = await makeCompany({ name: 'Acme, Inc' });
    const byWebsite = await makeCompany({ name: 'Something Else', website: 'https://acme-global.example' });
    const byPhone = await makeCompany({ name: 'Third' });
    await makeContact({ companyId: byPhone.id, phone: '+91 98765 43210' });
    // "ACME inc." and "Acme Ltd" share the normalised name "acme" (legal forms dropped): a candidate too.
    const byNormalised = await makeCompany({ name: 'Acme Ltd' });
    const user = await makeUser();

    const result = await receiveEnquiry(submission({
      email: 'ana@acme-mail.example', companyName: 'ACME inc.', website: 'www.acme-global.example', phone: '098765 43210',
    }));

    expect(result).toMatchObject({ status: 'Needs review', leadId: null });
    const enquiry = await prisma.contactEnquiry.findUniqueOrThrow({ where: { id: result.id } });
    expect(enquiry.reviewCandidates).toEqual([byName.id, byWebsite.id, byPhone.id, byNormalised.id]);
    expect(enquiry).toMatchObject({ leadId: null, contactId: null, companyId: null });
    expect(await prisma.lead.count()).toBe(0);
    expect(await prisma.company.count()).toBe(4);
    expect((await notificationsOf(user.id)).map((n) => n.text)).toEqual(['New website enquiry ENQ-0001 from Ana Ruiz (ACME inc.) · needs review']);
  });

  test('the same person twice: one lead, two enquiries', async () => {
    const first = await receiveEnquiry(submission());
    const second = await receiveEnquiry(submission({ email: 'ANA@newco.example', message: 'Following up.' }));

    expect(first.status).toBe('Processed');
    expect(second).toMatchObject({ status: 'Processed · existing lead', leadId: first.leadId });
    expect(await prisma.lead.count()).toBe(1);
    expect(await prisma.contactEnquiry.count()).toBe(2);
    const lead = await prisma.lead.findUniqueOrThrow({ where: { id: first.leadId! } });
    expect(lead.enquiryId).toBe(first.id);
    const titles = (await prisma.leadActivity.findMany({ where: { leadId: lead.id }, orderBy: { id: 'asc' } })).map((l) => l.title);
    expect(titles).toEqual(['Lead created', 'Website enquiry ENQ-0001 · We need a new website for our launch.', 'Website enquiry ENQ-0002 · Following up.']);
  });

  test('processing failure (forced throw in step 2) still leaves the enquiry stored as Needs review with its trace', async () => {
    const company = await makeCompany({ name: 'Acme', website: 'acme.example' });
    const user = await makeUser();
    vi.mocked(person.createLeadForPerson).mockRejectedValueOnce(new Error('boom'));

    const result = await receiveEnquiry(submission({ email: 'ana@acme.example', companyName: 'Acme' }));

    expect(result).toMatchObject({ number: 'ENQ-0001', status: 'Needs review', leadId: null });
    const enquiry = await prisma.contactEnquiry.findUniqueOrThrow({ where: { id: result.id } });
    expect(enquiry).toMatchObject({ status: 'Needs review', leadId: null, contactId: null, companyId: null, fullName: 'Ana Ruiz' });
    const trace = (enquiry.trace as { text: string }[]).map((t) => t.text);
    expect(trace[0]).toBe('Validated and stored');
    expect(trace.at(-1)).toMatch(/^Processing failed/);
    // The step's contact was rolled back with it.
    expect(await prisma.contact.count({ where: { companyId: company.id } })).toBe(0);
    expect((await notificationsOf(user.id)).map((n) => n.text)).toEqual(['New website enquiry ENQ-0001 from Ana Ruiz (Acme) · needs review']);
  });

  test('two new people at the same new company name at once: both stored, no unhandled error', async () => {
    const results = await Promise.all([
      receiveEnquiry(submission({ fullName: 'Ana Ruiz', email: 'ana@sameco.example', companyName: 'SameCo' })),
      receiveEnquiry(submission({ fullName: 'Ben Ruiz', email: 'ben@sameco.example', companyName: 'SameCo' })),
    ]);

    expect(await prisma.contactEnquiry.count()).toBe(2);
    expect(results.map((r) => r.status).sort()).toEqual(['Processed', 'Processed · existing company']);
    expect(await prisma.company.count()).toBe(1);
    expect(await prisma.lead.count()).toBe(2);
  });
});

describe('final review fixes', () => {
  test('"Acme" against a CRM company "Acme Ltd" (normalised name): Needs review with that candidate, no lead', async () => {
    const acme = await makeCompany({ name: 'Acme Ltd' });

    const result = await receiveEnquiry(submission({ email: 'ana@acme-mail.example', companyName: 'Acme' }));

    expect(result).toMatchObject({ status: 'Needs review', leadId: null });
    expect((await prisma.contactEnquiry.findUniqueOrThrow({ where: { id: result.id } })).reviewCandidates).toEqual([acme.id]);
    expect(await prisma.lead.count()).toBe(0);
  });

  test('"Societe Generale" against "Société Générale" (accents folded): a candidate', async () => {
    const sg = await makeCompany({ name: 'Société Générale' });

    const result = await receiveEnquiry(submission({ email: 'ana@sg-mail.example', companyName: 'Societe Generale' }));

    expect(result.status).toBe('Needs review');
    expect((await prisma.contactEnquiry.findUniqueOrThrow({ where: { id: result.id } })).reviewCandidates).toEqual([sg.id]);
  });

  test('a punctuation-only company name never matches companies whose normalised name is empty', async () => {
    await makeCompany({ name: '...' });

    const result = await receiveEnquiry(submission({ email: 'ana@dots.example', companyName: '---' }));

    expect(result.status).toBe('Processed');
  });

  test("a new company's domain is the business-email domain first, else the typed website's domain", async () => {
    const business = await receiveEnquiry(submission({
      email: 'ana@realco.example', companyName: 'RealCo', website: 'https://brand-site.example',
    }));
    expect(business.status).toBe('Processed');
    expect(await prisma.company.findFirstOrThrow({ where: { name: 'RealCo' } })).toMatchObject({ domain: 'realco.example' });

    const free = await receiveEnquiry(submission({
      fullName: 'Raj', email: 'raj.k@gmail.com', companyName: 'Raj Prints', website: 'www.rajprints.example',
    }));
    expect(free.status).toBe('Processed');
    expect(await prisma.company.findFirstOrThrow({ where: { name: 'Raj Prints' } })).toMatchObject({ domain: 'rajprints.example' });
  });

  test("the website lead never carries the company's main lead's import batch; outreach language copied from it", async () => {
    const kpmg = await makeCompany({ name: 'KPMG', website: 'https://kpmg.com' });
    await makeLead({ companyId: kpmg.id, importBatch: 'IMPORT-2026-11-22', outreachLanguage: 'es' });

    const result = await receiveEnquiry(submission({ email: 'elaine@kpmg.com', companyName: 'KPMG' }));

    expect(result.status).toBe('Processed · existing company');
    expect(await prisma.lead.findUniqueOrThrow({ where: { id: result.leadId! } })).toMatchObject({ importBatch: null, outreachLanguage: 'es' });
  });

  test('an enquiry marked Spam, or already resolved, before its processing runs stays as it is (no writes, no notifications)', async () => {
    const user = await makeUser();
    const stored = () => prisma.contactEnquiry.create({
      data: {
        fullName: 'Ana Ruiz', email: 'ana@newco.example', companyName: 'NewCo', message: 'Hello', consent: true, status: 'Needs review',
        trace: [{ at: new Date().toISOString(), text: 'Validated and stored' }],
      },
    });
    const spam = await stored();
    await prisma.contactEnquiry.update({ where: { id: spam.id }, data: { status: 'Spam', reviewedById: user.id, reviewedAt: new Date() } });
    const resolved = await stored();
    await prisma.contactEnquiry.update({ where: { id: resolved.id }, data: { reviewedById: user.id, reviewedAt: new Date() } });
    const before = await prisma.contactEnquiry.findMany({ orderBy: { id: 'asc' } });

    // The snapshots taken when they were stored (status Needs review), as receiveEnquiry passes them on.
    expect(await processEnquiry(spam)).toMatchObject({ id: spam.id, status: 'Spam', leadId: null });
    expect(await processEnquiry(resolved)).toMatchObject({ id: resolved.id, leadId: null });

    expect(await prisma.contactEnquiry.findMany({ orderBy: { id: 'asc' } })).toEqual(before);
    expect(await prisma.company.count()).toBe(0);
    expect(await prisma.lead.count()).toBe(0);
    expect(await notificationsOf(user.id)).toEqual([]);
  });

  test('a failure of the store transaction logs only its kind (no personal data) and rethrows a plain error', async () => {
    const error = vi.fn();
    const spy = vi.spyOn(prisma, '$transaction').mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('Invalid value "ana@newco.example" for fullName Ana Ruiz', { code: 'P2000', clientVersion: 'x' }),
    );
    try {
      const failure = (await receiveEnquiry(submission(), { log: { error } }).catch((e: unknown) => e)) as Error;
      expect(failure).toBeInstanceOf(Error);
      expect(failure.message).not.toContain('@');
      expect(failure.message).not.toContain('Ana');
      expect(failure).not.toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
      expect(error).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(error.mock.calls[0])).not.toContain('@');
      expect(JSON.stringify(error.mock.calls[0])).not.toContain('Ana');
      expect(error.mock.calls[0]![0]).toEqual({ reason: 'P2000' });
    } finally {
      spy.mockRestore();
    }
    expect(await prisma.contactEnquiry.count()).toBe(0);
  });

  test('the route answers 500 (server_error) when the store fails', async () => {
    const a = await app();
    vi.stubEnv('WEBSITE_ENQUIRY_KEY', KEY);
    const spy = vi.spyOn(prisma, '$transaction').mockRejectedValueOnce(new Error('value ana@newco.example rejected'));
    try {
      const res = await a.inject({ method: 'POST', url: '/api/public/enquiries', payload: submission(), headers: { 'x-enquiry-key': KEY } });
      expect(res.statusCode).toBe(500);
      expect(res.json()).toEqual({ error: 'server_error' });
    } finally {
      spy.mockRestore();
    }
  });
});
