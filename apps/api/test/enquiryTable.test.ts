import { test, expect, beforeAll, afterAll } from 'vitest';
import { prisma } from '../src/db';
import { resetDb } from './helpers';

beforeAll(async () => {
  await resetDb();
});
afterAll(async () => {
  await resetDb();
  await prisma.$disconnect();
});

const enquiry = (email: string) =>
  prisma.contactEnquiry.create({
    data: {
      fullName: 'Ana Ruiz', email, phone: '+44 20 0000 0000', companyName: 'Acme', website: 'acme.example',
      message: 'We need a website.', consent: true, sourcePage: '/contact/', visitorIp: '203.0.113.9',
      status: 'Processed', trace: [{ at: '2026-11-30T10:00:00.000Z', text: 'Received' }],
    },
  });

test('enquiry numbers start at ENQ-0001 and count up; defaults are set', async () => {
  const a = await enquiry('a@acme.example');
  const b = await enquiry('b@acme.example');
  expect([a.number, b.number]).toEqual(['ENQ-0001', 'ENQ-0002']);
  expect(a).toMatchObject({ spamCheck: 'Passed', reviewCandidates: [], leadId: null, reviewedById: null });
  expect(a.submittedAt).toBeInstanceOf(Date);
});

test('enquiry numbers grow past four digits', async () => {
  await prisma.$executeRawUnsafe(`SELECT setval('enquiry_number_seq', 9999)`);
  const c = await enquiry('c@acme.example');
  expect(c.number).toBe('ENQ-10000');
});

const submitted: [string, string][] = [
  ['full_name', `'x'`], ['email', `'x@x.example'`], ['phone', `NULL`], ['company_name', `'x'`], ['website', `NULL`],
  ['message', `'x'`], ['consent', `false`], ['source_page', `NULL`], ['visitor_ip', `NULL`],
  ['submitted_at', `now() - interval '1 day'`], ['number', `'ENQ-9999'`],
];

test.each(submitted)('updating submitted column %s is refused', async (column, value) => {
  const e = await enquiry(`${column}@acme.example`);
  await expect(
    prisma.$executeRawUnsafe(`UPDATE contact_enquiries SET ${column} = ${value} WHERE id = $1`, e.id),
  ).rejects.toThrow(/immutable/i);
  const after = await prisma.contactEnquiry.findUniqueOrThrow({ where: { id: e.id } });
  expect(after).toEqual(e);
});

test('setting a submitted column to its own value is allowed', async () => {
  const e = await enquiry('same@acme.example');
  await expect(
    prisma.$executeRawUnsafe(`UPDATE contact_enquiries SET message = message, status = 'Spam' WHERE id = $1`, e.id),
  ).resolves.toBe(1);
});

test('processing columns can be updated, and deleting a linked lead clears lead_id', async () => {
  const e = await enquiry('proc@acme.example');
  const lead = await prisma.lead.create({ data: { companyName: 'Acme', country: '', leadSource: 'Website Contact Form' } });
  const user = await prisma.user.findFirst();
  const updated = await prisma.contactEnquiry.update({
    where: { id: e.id },
    data: {
      status: 'Needs review', spamCheck: 'Passed', leadId: lead.id, reviewCandidates: [1, 2],
      trace: [{ at: '2026-11-30T10:00:00.000Z', text: 'Received' }, { at: '2026-11-30T10:00:01.000Z', text: 'Review' }],
      reviewedAt: new Date(), reviewedById: user?.id ?? null,
    },
  });
  expect(updated).toMatchObject({ status: 'Needs review', leadId: lead.id, reviewCandidates: [1, 2] });
  expect(updated.trace).toHaveLength(2);

  await prisma.lead.delete({ where: { id: lead.id } });
  const after = await prisma.contactEnquiry.findUniqueOrThrow({ where: { id: e.id } });
  expect(after.leadId).toBeNull();
  expect(after.message).toBe(e.message);
});
