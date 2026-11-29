import type { EmailMessage } from '@prisma/client';
import { beforeEach, describe, expect, test } from 'vitest';
import { prisma } from '../src/db';
import { encrypt } from '../src/crypto/tokens';
import { SPLIT_USAGE, parseSplitArgs, splitLeads } from '../src/leads/split';
import { resetDb, seedLookups } from './helpers';
import { makeCompany, makeContact, makeLead, makeProject, makeUser } from './factory';

/** One lead per person, Task 4: the one-time split gives each person without a lead their own lead and history. */

beforeEach(async () => {
  await resetDb();
  await seedLookups();
});

const CARLOS = 'carlos@daitpartners.com';
const DEEPAK = 'deepak@daitpartners.com';
const AMANDA = 'amanda@kpmg.com';
const ELAINE = 'elaine@kpmg.com';
const NICOLE = 'nicole@kpmg.com';
const AT = new Date('2026-11-20T10:00:00Z');
const at = (minutes: number) => new Date(AT.getTime() + minutes * 60_000);
const CREATED = new Date('2026-11-22T09:00:00Z');

let n = 0;
async function row(userId: number, accountId: number | null, data: Partial<EmailMessage>) {
  n += 1;
  return prisma.emailMessage.create({
    data: {
      userId, accountId, folder: 'inbox', status: 'received', source: 'sync', fromAddress: ELAINE, toAddresses: [CARLOS],
      subject: `Subject ${n}`, bodyText: 'Hi', graphId: `g-${n}`, messageId: `<m${n}@kpmg.com>`, threadId: `conv-${n}`, occurredAt: AT,
      ...(data as object),
    },
  });
}

/** The KPMG-like fixture of the brief. */
async function kpmg() {
  const carlos = await makeUser({ role: 'ADMINISTRATOR', name: 'Carlos Mendez', email: CARLOS });
  const deepak = await makeUser({ role: 'ADMINISTRATOR', name: 'Deepak Singh', email: DEEPAK });
  const box = (userId: number, address: string) =>
    prisma.emailAccount.create({ data: { userId, address, provider: 'microsoft', kind: 'personal', refreshTokenEnc: encrypt('rt'), status: 'connected' } });
  const carlosBox = await box(carlos.id, CARLOS);
  const deepakBox = await box(deepak.id, DEEPAK);
  const company = await makeCompany({ name: 'KPMG', website: 'https://kpmg.com' });
  const amanda = await makeContact({ companyId: company.id, firstName: 'Amanda', lastName: 'Soendoro', businessEmail: AMANDA });
  const elaine = await makeContact({ companyId: company.id, firstName: 'Elaine', lastName: 'Reyes', businessEmail: ELAINE });
  const nicole = await makeContact({ companyId: company.id, firstName: 'Nicole', lastName: 'Tan', businessEmail: NICOLE });
  const main = await makeLead({
    companyId: company.id, contactId: amanda.id, companyName: 'KPMG', status: 'Not Contacted', assignedToId: carlos.id,
    createdById: deepak.id, createdAt: CREATED, country: 'United States', city: 'New York', website: 'https://kpmg.com',
    leadSource: 'Import', outreachLanguage: 'en', leadType: 'Prospect', priority: 'High', businessEmail: AMANDA,
    nextFollowUp: new Date('2026-12-01T00:00:00Z'),
  });

  // Company-level history: stays.
  const created = await prisma.leadActivity.create({ data: { leadId: main.id, activityType: 'created', title: 'Lead created', byUserId: deepak.id, occurredAt: CREATED } });
  const note = await prisma.leadActivity.create({ data: { leadId: main.id, activityType: 'note', title: 'Note', body: 'Big firm', byUserId: carlos.id } });

  // Carlos's sent email to Elaine, stored in Carlos's Sent and in Deepak's Cc'd Inbox, with its line.
  const common = { messageId: '<proposal@daitpartners.com>', subject: 'Proposal', fromAddress: CARLOS, toAddresses: [ELAINE], ccAddresses: [DEEPAK], leadId: main.id, contactId: amanda.id, companyId: company.id };
  const sent = await row(carlos.id, carlosBox.id, { ...common, folder: 'sent', status: 'sent', source: 'crm', occurredAt: at(0) });
  const copy = await row(deepak.id, deepakBox.id, { ...common, occurredAt: at(0) });
  const sentLine = await prisma.leadActivity.create({
    data: { leadId: main.id, activityType: 'email', title: 'Email sent · Proposal', relatedType: 'email_message', relatedId: sent.id, byUserId: carlos.id, occurredAt: at(0) },
  });
  // Elaine's reply, with its line.
  const reply = await row(carlos.id, carlosBox.id, { subject: 'Re: Proposal', leadId: main.id, contactId: amanda.id, companyId: company.id, occurredAt: at(30) });
  const replyLine = await prisma.leadActivity.create({
    data: { leadId: main.id, activityType: 'email', title: 'Email received · Re: Proposal', relatedType: 'email_message', relatedId: reply.id, occurredAt: at(30) },
  });
  // Amanda's own email, and one to Amanda with Elaine in Cc: Amanda is the person in both, so both stay.
  const fromAmanda = await row(carlos.id, carlosBox.id, { fromAddress: AMANDA, subject: 'Hello', leadId: main.id, contactId: amanda.id, occurredAt: at(40) });
  const amandaLine = await prisma.leadActivity.create({
    data: { leadId: main.id, activityType: 'email', title: 'Email received · Hello', relatedType: 'email_message', relatedId: fromAmanda.id, occurredAt: at(40) },
  });
  const toAmanda = await row(carlos.id, carlosBox.id, {
    folder: 'sent', status: 'sent', fromAddress: CARLOS, toAddresses: [AMANDA], ccAddresses: [ELAINE], leadId: main.id, contactId: amanda.id, occurredAt: at(50),
  });

  // The email follow-up task from Carlos's send (with the audit row sendUserEmail writes); it stands in for the lead's
  // follow-up (same day as nextFollowUp).
  const task = await prisma.task.create({
    data: { leadId: main.id, origin: 'email_follow_up', title: 'Chase Elaine', dueDate: new Date('2026-12-01T00:00:00Z'), assignedToId: carlos.id },
  });
  await prisma.auditLog.create({
    data: { entityType: 'task', entityId: String(task.id), action: 'create', userId: carlos.id, after: { origin: 'email_follow_up', leadId: main.id, emailMessageId: sent.id } },
  });
  const ownTask = await prisma.task.create({
    data: { leadId: main.id, origin: 'manual', title: 'Call the office', dueDate: new Date('2026-12-02T00:00:00Z'), assignedToId: carlos.id },
  });

  // A quotation to Nicole with its "Quotation sent" line.
  const quotation = await prisma.quotation.create({
    data: {
      number: 'Q-2026-001', companyId: company.id, leadId: main.id, contactId: nicole.id, ownerId: carlos.id,
      quotationDate: new Date('2026-11-24'), currency: 'USD', subject: 'Audit portal', status: 'Sent',
    },
  });
  const quoteLine = await prisma.leadActivity.create({
    data: { leadId: main.id, activityType: 'quote', title: 'Quotation sent · Q-2026-001 rev 1', relatedType: 'quotation', relatedId: quotation.id, byUserId: carlos.id },
  });
  // A Mailer recipient row for Elaine.
  const campaign = await prisma.emailCampaign.create({
    data: { name: 'Nov', templateName: 'T', subject: 'S', body: 'B', senderId: carlos.id, senderAddress: CARLOS, intervalMinutes: 5, lawfulBasis: 'Legitimate interest', status: 'Completed' },
  });
  const recipient = await prisma.emailCampaignRecipient.create({
    data: { campaignId: campaign.id, leadId: main.id, contactId: elaine.id, toAddress: ELAINE, timezoneSource: 'company', status: 'Queued', position: 1 },
  });
  // A project and a calendar event on the company lead: they stay.
  const project = await makeProject({ companyId: company.id, managerId: carlos.id, leadId: main.id });
  const event = await prisma.calendarEvent.create({
    data: { userId: carlos.id, accountId: carlosBox.id, graphId: 'ev-1', subject: 'Call', startsAt: at(60), endsAt: at(90), leadId: main.id, companyId: company.id },
  });

  return {
    carlos, deepak, company, amanda, elaine, nicole, main, created, note, sent, copy, sentLine, reply, replyLine, fromAmanda,
    amandaLine, toAmanda, task, ownTask, quotation, quoteLine, recipient, project, event,
  };
}

const run = (apply: boolean, lines: string[] = []) => splitLeads(prisma, { apply, log: (l) => lines.push(l) });
const leadOf = (contactId: number) => prisma.lead.findFirstOrThrow({ where: { contactId } });
const ZERO = { companies: 0, leads: 0, linked: 0, contacted: 0, emails: 0, lines: 0, tasks: 0, quotations: 0, recipients: 0, customers: 0 };

describe('lead-split', () => {
  test("creates one lead per person without a lead, keeping the main lead's created date and owner", async () => {
    const f = await kpmg();
    const before = Date.now();
    const out: string[] = [];

    const counts = await run(true, out);

    expect(counts).toEqual({ companies: 1, leads: 2, linked: 0, contacted: 1, emails: 2, lines: 3, tasks: 1, quotations: 1, recipients: 1, customers: 0 });
    expect(out).toEqual(['lead-split: applied companies=1 leads=2 linked=0 contacted=1 emails=2 lines=3 tasks=1 quotations=1 recipients=1 customers=0']);
    const elaine = await leadOf(f.elaine.id);
    const nicole = await leadOf(f.nicole.id);
    for (const [lead, email] of [[elaine, ELAINE], [nicole, NICOLE]] as const) {
      expect(lead).toMatchObject({
        companyId: f.company.id, companyName: 'KPMG', country: 'United States', city: 'New York', website: 'https://kpmg.com',
        leadSource: 'Import', outreachLanguage: 'en', leadType: 'Prospect', priority: 'High', assignedToId: f.carlos.id,
        createdById: f.deepak.id, createdAt: CREATED, businessEmail: email,
      });
      const lines = await prisma.leadActivity.findMany({ where: { leadId: lead.id, activityType: { not: 'email' }, relatedType: null }, orderBy: { id: 'asc' } });
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ activityType: 'created', title: `Split from ${f.main.number}`, byUserId: null });
      expect(lines[0]!.occurredAt.getTime()).toBeGreaterThanOrEqual(before - 1000);
      const assignments = await prisma.leadAssignment.findMany({ where: { leadId: lead.id } });
      expect(assignments).toEqual([expect.objectContaining({ fromUserId: null, toUserId: f.carlos.id, byUserId: null, note: `split from ${f.main.number}` })]);
    }
    // Elaine has a team email to her address: Contacted. Nicole only has a quotation (no stored email): New.
    expect(elaine.status).toBe('Contacted');
    expect(nicole.status).toBe('New');
    // Only Elaine's lead takes a follow-up date (her conversation's pending chase); Nicole's has none.
    expect(elaine.nextFollowUp).toEqual(new Date('2026-12-01T00:00:00Z'));
    expect(nicole.nextFollowUp).toBeNull();
    // The company lead stays Amanda's, untouched.
    expect(await prisma.lead.findUniqueOrThrow({ where: { id: f.main.id } })).toMatchObject({ contactId: f.amanda.id, status: 'Not Contacted', assignedToId: f.carlos.id });
    expect(await prisma.lead.count()).toBe(3);
  });

  test("moves each person's emails, their timeline lines and the follow-up task made from them", async () => {
    const f = await kpmg();
    await run(true);
    const elaine = await leadOf(f.elaine.id);

    // Both copies of Carlos's email and Elaine's reply move, with the person.
    for (const r of [f.sent, f.copy, f.reply]) {
      expect(await prisma.emailMessage.findUniqueOrThrow({ where: { id: r.id } })).toMatchObject({ leadId: elaine.id, contactId: f.elaine.id, companyId: f.company.id });
    }
    for (const r of [f.fromAmanda, f.toAmanda]) {
      expect(await prisma.emailMessage.findUniqueOrThrow({ where: { id: r.id } })).toMatchObject({ leadId: f.main.id, contactId: f.amanda.id });
    }
    const leadOfLine = async (id: number) => (await prisma.leadActivity.findUniqueOrThrow({ where: { id } })).leadId;
    expect(await leadOfLine(f.sentLine.id)).toBe(elaine.id);
    expect(await leadOfLine(f.replyLine.id)).toBe(elaine.id);
    for (const id of [f.amandaLine.id, f.created.id, f.note.id]) expect(await leadOfLine(id)).toBe(f.main.id);

    expect((await prisma.task.findUniqueOrThrow({ where: { id: f.task.id } })).leadId).toBe(elaine.id);
    expect((await prisma.task.findUniqueOrThrow({ where: { id: f.ownTask.id } })).leadId).toBe(f.main.id);
    // The follow-up date follows the conversation: the task stood in for the company lead's next follow-up, so Elaine's
    // lead takes the date, the company lead's is cleared (audited, by the system), and no follow-up task is made.
    expect((await prisma.lead.findUniqueOrThrow({ where: { id: elaine.id } })).nextFollowUp).toEqual(new Date('2026-12-01T00:00:00Z'));
    expect((await prisma.lead.findUniqueOrThrow({ where: { id: f.main.id } })).nextFollowUp).toBeNull();
    expect(await prisma.task.count({ where: { origin: 'follow_up' } })).toBe(0);
    const cleared = await prisma.auditLog.findFirst({ where: { entityType: 'lead', entityId: String(f.main.id), action: 'update' } });
    expect(cleared).toMatchObject({ userId: null, before: { nextFollowUp: '2026-12-01T00:00:00.000Z' }, after: { nextFollowUp: null } });
  });

  test("a moved task that did not stand in leaves the company lead's follow-up date alone", async () => {
    const f = await kpmg();
    // The company lead's next follow-up is another day (its own follow-up task), so the moved task never stood in.
    await prisma.lead.update({ where: { id: f.main.id }, data: { nextFollowUp: new Date('2026-12-05T00:00:00Z') } });
    const own = await prisma.task.create({
      data: { leadId: f.main.id, origin: 'follow_up', title: 'Follow up · KPMG', dueDate: new Date('2026-12-05T00:00:00Z'), assignedToId: f.carlos.id },
    });
    await run(true);
    const elaine = await leadOf(f.elaine.id);

    expect((await prisma.task.findUniqueOrThrow({ where: { id: f.task.id } })).leadId).toBe(elaine.id);
    expect((await prisma.lead.findUniqueOrThrow({ where: { id: f.main.id } })).nextFollowUp).toEqual(new Date('2026-12-05T00:00:00Z'));
    expect(elaine.nextFollowUp).toBeNull();
    expect((await prisma.task.findMany({ where: { origin: 'follow_up' } })).map((t) => t.id)).toEqual([own.id]);
  });

  test('moves quotations and Mailer recipients of the person with their timeline lines; projects and events stay', async () => {
    const f = await kpmg();
    await run(true);
    const elaine = await leadOf(f.elaine.id);
    const nicole = await leadOf(f.nicole.id);

    expect((await prisma.quotation.findUniqueOrThrow({ where: { id: f.quotation.id } })).leadId).toBe(nicole.id);
    expect((await prisma.leadActivity.findUniqueOrThrow({ where: { id: f.quoteLine.id } })).leadId).toBe(nicole.id);
    expect((await prisma.emailCampaignRecipient.findUniqueOrThrow({ where: { id: f.recipient.id } })).leadId).toBe(elaine.id);
    expect((await prisma.project.findUniqueOrThrow({ where: { id: f.project.id } })).leadId).toBe(f.main.id);
    expect((await prisma.calendarEvent.findUniqueOrThrow({ where: { id: f.event.id } })).leadId).toBe(f.main.id);
  });

  test('marks the person of a Won lead a customer', async () => {
    await makeUser({ email: CARLOS });
    const company = await makeCompany({ name: 'Wonco' });
    const sam = await makeContact({ companyId: company.id, firstName: 'Sam', businessEmail: 'sam@wonco.com' });
    await makeLead({ companyId: company.id, contactId: sam.id, status: 'Won' });
    const already = new Date('2026-11-01T00:00:00Z');
    const kim = await makeContact({ companyId: company.id, firstName: 'Kim', businessEmail: 'kim@wonco.com' });
    await prisma.contact.update({ where: { id: kim.id }, data: { customerSince: already } });
    await makeLead({ companyId: company.id, contactId: kim.id, status: 'Won' });

    expect(await run(false)).toMatchObject({ customers: 1 });
    expect((await prisma.contact.findUniqueOrThrow({ where: { id: sam.id } })).customerSince).toBeNull();

    expect(await run(true)).toEqual({ ...ZERO, customers: 1 });
    expect((await prisma.contact.findUniqueOrThrow({ where: { id: sam.id } })).customerSince).not.toBeNull();
    expect((await prisma.contact.findUniqueOrThrow({ where: { id: kim.id } })).customerSince).toEqual(already);
    expect(await run(true)).toEqual(ZERO);
  });

  test('the dry run reports the same counts and writes nothing', async () => {
    const f = await kpmg();
    const snapshot = async () => ({
      leads: await prisma.lead.count(),
      activities: await prisma.leadActivity.findMany({ select: { id: true, leadId: true }, orderBy: { id: 'asc' } }),
      assignments: await prisma.leadAssignment.count(),
      mail: await prisma.emailMessage.findMany({ select: { id: true, leadId: true, contactId: true }, orderBy: { id: 'asc' } }),
      tasks: await prisma.task.findMany({ select: { id: true, leadId: true }, orderBy: { id: 'asc' } }),
      quotations: await prisma.quotation.findMany({ select: { id: true, leadId: true } }),
      recipients: await prisma.emailCampaignRecipient.findMany({ select: { id: true, leadId: true } }),
      audits: await prisma.auditLog.count(),
    });
    const before = await snapshot();
    const dry: string[] = [];

    const predicted = await run(false, dry);

    expect(predicted).toEqual({ companies: 1, leads: 2, linked: 0, contacted: 1, emails: 2, lines: 3, tasks: 1, quotations: 1, recipients: 1, customers: 0 });
    expect(dry).toEqual(['lead-split: dry run companies=1 leads=2 linked=0 contacted=1 emails=2 lines=3 tasks=1 quotations=1 recipients=1 customers=0']);
    expect(await snapshot()).toEqual(before);
    expect(await run(true)).toEqual(predicted);
  });

  test('a lead added by hand for a person before the split takes their mail; no second lead', async () => {
    const f = await kpmg();
    const byHand = await makeLead({ companyId: f.company.id, contactId: f.elaine.id, companyName: 'KPMG', status: 'New' });

    expect(await run(true)).toMatchObject({ companies: 1, leads: 1, emails: 2, tasks: 1, recipients: 1 });
    expect(await prisma.lead.count({ where: { contactId: f.elaine.id } })).toBe(1);
    for (const r of [f.sent, f.copy, f.reply]) {
      expect(await prisma.emailMessage.findUniqueOrThrow({ where: { id: r.id } })).toMatchObject({ leadId: byHand.id, contactId: f.elaine.id });
    }
    expect((await prisma.leadActivity.findUniqueOrThrow({ where: { id: f.sentLine.id } })).leadId).toBe(byHand.id);
    expect((await prisma.task.findUniqueOrThrow({ where: { id: f.task.id } })).leadId).toBe(byHand.id);
    expect(await run(true)).toEqual(ZERO);
  });

  test('a hand-added target with its own follow-up keeps its date and its follow_up task; the company lead\'s date is still cleared', async () => {
    const f = await kpmg();
    const own = new Date('2026-12-03T00:00:00Z');
    const byHand = await makeLead({ companyId: f.company.id, contactId: f.elaine.id, companyName: 'KPMG', status: 'New', assignedToId: f.carlos.id, nextFollowUp: own });
    const ownTask = await prisma.task.create({
      data: { leadId: byHand.id, origin: 'follow_up', title: 'Follow up · KPMG', dueDate: own, assignedToId: f.carlos.id },
    });

    await run(true);

    // The moved email follow-up task is on the hand-added lead; its own date and follow_up task are untouched.
    expect((await prisma.task.findUniqueOrThrow({ where: { id: f.task.id } })).leadId).toBe(byHand.id);
    expect((await prisma.lead.findUniqueOrThrow({ where: { id: byHand.id } })).nextFollowUp).toEqual(own);
    expect(await prisma.task.findMany({ where: { leadId: byHand.id, origin: 'follow_up' }, select: { id: true, dueDate: true, isDone: true } }))
      .toEqual([{ id: ownTask.id, dueDate: own, isDone: false }]);
    expect(await prisma.auditLog.count({ where: { entityType: 'lead', entityId: String(byHand.id), action: 'update' } })).toBe(0);
    // The company lead no longer keeps a reminder for the conversation that left.
    expect((await prisma.lead.findUniqueOrThrow({ where: { id: f.main.id } })).nextFollowUp).toBeNull();
    expect(await prisma.task.count({ where: { leadId: f.main.id, origin: 'follow_up' } })).toBe(0);
  });

  test("a contactless company lead carrying a person's address is linked to them, not duplicated; a re-run gives 0", async () => {
    const f = await kpmg();
    const due = new Date('2026-12-09T00:00:00Z');
    // Two leads with Elaine's address and no person: a closed one (lower id) and an open one, which is the one linked.
    const closed = await makeLead({ companyId: f.company.id, companyName: 'KPMG', status: 'Lost', businessEmail: ELAINE });
    const waiting = await makeLead({
      companyId: f.company.id, companyName: 'KPMG', status: 'Contacted', assignedToId: f.deepak.id, businessEmail: ' Elaine@KPMG.com ', nextFollowUp: due,
    });
    const out: string[] = [];

    const counts = await run(true, out);

    expect(counts).toEqual({ companies: 1, leads: 1, linked: 1, contacted: 0, emails: 2, lines: 3, tasks: 1, quotations: 1, recipients: 1, customers: 0 });
    expect(out).toEqual(['lead-split: applied companies=1 leads=1 linked=1 contacted=0 emails=2 lines=3 tasks=1 quotations=1 recipients=1 customers=0']);
    expect(await prisma.lead.count({ where: { contactId: f.elaine.id } })).toBe(1);
    // It keeps its own status, owner and date.
    expect(await prisma.lead.findUniqueOrThrow({ where: { id: waiting.id } }))
      .toMatchObject({ contactId: f.elaine.id, status: 'Contacted', assignedToId: f.deepak.id, nextFollowUp: due });
    expect((await prisma.lead.findUniqueOrThrow({ where: { id: closed.id } })).contactId).toBeNull();
    // Traceable: a system timeline line and an audit row, as when a person is added for a waiting lead.
    expect(await prisma.leadActivity.findMany({ where: { leadId: waiting.id, activityType: 'assign' }, select: { title: true, byUserId: true } }))
      .toEqual([{ title: 'Contact switched to Elaine Reyes', byUserId: null }]);
    expect(await prisma.auditLog.findFirst({ where: { entityType: 'lead', entityId: String(waiting.id), action: 'update', after: { path: ['contactId'], equals: f.elaine.id } } }))
      .toMatchObject({ userId: null, before: { contactId: null } });
    // Her mail and the follow-up task go to the linked lead.
    for (const r of [f.sent, f.copy, f.reply]) {
      expect(await prisma.emailMessage.findUniqueOrThrow({ where: { id: r.id } })).toMatchObject({ leadId: waiting.id, contactId: f.elaine.id });
    }
    expect((await prisma.task.findUniqueOrThrow({ where: { id: f.task.id } })).leadId).toBe(waiting.id);
    expect(await prisma.lead.count()).toBe(4); // main, closed, waiting, Nicole's new lead

    expect(await run(false)).toEqual(ZERO);
    expect(await run(true)).toEqual(ZERO);
  });

  test('mail stored on the company lead after a run is moved by the next run, with its line; then all zeros', async () => {
    const f = await kpmg();
    await run(true);
    const elaine = await leadOf(f.elaine.id);
    // Arrived while the company was being split: on the company lead, with its line there.
    const late = await row(f.carlos.id, null, { subject: 'Re: Re: Proposal', leadId: f.main.id, contactId: f.amanda.id, occurredAt: at(90) });
    const lateLine = await prisma.leadActivity.create({
      data: { leadId: f.main.id, activityType: 'email', title: 'Email received · Re: Re: Proposal', relatedType: 'email_message', relatedId: late.id, occurredAt: at(90) },
    });

    expect(await run(false)).toEqual({ ...ZERO, companies: 1, emails: 1, lines: 1 });
    expect(await run(true)).toEqual({ ...ZERO, companies: 1, emails: 1, lines: 1 });
    expect(await prisma.emailMessage.findUniqueOrThrow({ where: { id: late.id } })).toMatchObject({ leadId: elaine.id, contactId: f.elaine.id });
    expect((await prisma.leadActivity.findUniqueOrThrow({ where: { id: lateLine.id } })).leadId).toBe(elaine.id);
    expect(await run(false)).toEqual(ZERO);
    expect(await run(true)).toEqual(ZERO);
  });

  test('a second run creates 0 and moves 0', async () => {
    const f = await kpmg();
    // A person who got their own lead by hand after the deploy is skipped.
    const sam = await makeContact({ companyId: f.company.id, firstName: 'Sam', businessEmail: 'sam@kpmg.com' });
    await makeLead({ companyId: f.company.id, contactId: sam.id, companyName: 'KPMG' });
    await row(f.carlos.id, null, { fromAddress: 'sam@kpmg.com', leadId: f.main.id });

    expect(await run(true)).toMatchObject({ companies: 1, leads: 2 });
    expect(await prisma.lead.count({ where: { contactId: sam.id } })).toBe(1);

    expect(await run(false)).toEqual(ZERO);
    expect(await run(true)).toEqual(ZERO);
    expect(await prisma.lead.count()).toBe(4);
  });
});

describe('parseSplitArgs', () => {
  test('no flag or --dry-run is a dry run; --apply applies', () => {
    expect(parseSplitArgs([])).toEqual({ apply: false });
    expect(parseSplitArgs(['--dry-run'])).toEqual({ apply: false });
    expect(parseSplitArgs(['--apply'])).toEqual({ apply: true });
  });

  test('an unknown argument or both flags is an error', () => {
    expect(parseSplitArgs(['--aply'])).toEqual({ error: 'unknown argument: --aply' });
    expect(parseSplitArgs(['--apply', '--dry-run'])).toEqual({ error: '--apply and --dry-run together' });
    expect(SPLIT_USAGE).toBe('usage: lead-split [--dry-run | --apply]  (no flag = dry run)');
  });
});
