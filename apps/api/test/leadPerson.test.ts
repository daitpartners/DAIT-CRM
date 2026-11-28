import type { Lead, Prisma } from '@prisma/client';
import { roleLabel } from '@dait-crm/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../src/db';
import { createLeadForPerson, leadOfPerson, mainLeadOf } from '../src/leads/person';
import { applyStatusChange, createLeadWithCompany } from '../src/leads/service';
import { resetDb, seedLookups } from './helpers';
import { makeCompany, makeContact, makeLead, makeUser } from './factory';

beforeEach(async () => {
  await resetDb();
  await seedLookups();
});

const tx = <T>(fn: (t: Prisma.TransactionClient) => Promise<T>) => prisma.$transaction(fn);
const status = (lead: Lead, to: string, by: number | null) => tx((t) => applyStatusChange(t, lead, to, { userId: by }));

describe('lead per person', () => {
  it("creates a lead for a person copying the company's main lead and its owner", async () => {
    const carlos = await makeUser({ name: 'Carlos' });
    const importer = await makeUser({ name: 'Importer' });
    const kpmg = await makeCompany({ name: 'KPMG', website: 'https://kpmg.com', country: 'United States', city: 'New York' });
    const amanda = await makeContact({ companyId: kpmg.id, firstName: 'Amanda', businessEmail: 'amanda@kpmg.com' });
    const main = await makeLead({
      companyId: kpmg.id, companyName: 'KPMG', contactId: amanda.id, country: 'United States', city: 'New York',
      website: 'https://kpmg.com', leadSource: 'Import', outreachLanguage: 'en', leadType: 'Prospect', priority: 'High',
      importBatch: 'IMPORT-2026-11-22', assignedToId: carlos.id, status: 'Not Contacted', businessEmail: 'amanda@kpmg.com',
      nextFollowUp: new Date('2026-12-05T00:00:00Z'), createdById: importer.id,
    });
    const elaine = await makeContact({ companyId: kpmg.id, firstName: 'Elaine', businessEmail: 'elaine@kpmg.com' });

    const lead = await tx(async (t) => {
      expect((await mainLeadOf(t, kpmg.id))?.id).toBe(main.id);
      return createLeadForPerson(t, elaine, { createdById: importer.id });
    });

    expect(lead).toMatchObject({
      contactId: elaine.id, companyId: kpmg.id, companyName: 'KPMG', country: 'United States', city: 'New York',
      website: 'https://kpmg.com', leadSource: 'Import', outreachLanguage: 'en', leadType: 'Prospect', priority: 'High',
      importBatch: 'IMPORT-2026-11-22', assignedToId: carlos.id, status: 'New', businessEmail: 'elaine@kpmg.com',
      nextFollowUp: null, createdById: importer.id,
    });
    expect(lead.id).not.toBe(main.id);
    const rows = await prisma.leadAssignment.findMany({ where: { leadId: lead.id } });
    expect(rows).toEqual([expect.objectContaining({ fromUserId: null, toUserId: carlos.id, byUserId: null, note: null })]);
    const created = await prisma.leadActivity.findMany({ where: { leadId: lead.id, activityType: 'created' } });
    expect(created).toEqual([expect.objectContaining({ title: 'Lead created', byUserId: importer.id })]);
    expect(await tx((t) => leadOfPerson(t, elaine.id))).toMatchObject({ id: lead.id });
    expect(await tx((t) => leadOfPerson(t, amanda.id))).toMatchObject({ id: main.id });
    // The main lead is untouched.
    expect(await prisma.lead.findUniqueOrThrow({ where: { id: main.id } })).toEqual(main);
  });

  it('takes the status, created date and assignment note from the caller', async () => {
    const owner = await makeUser();
    const company = await makeCompany();
    await makeLead({ companyId: company.id, assignedToId: owner.id });
    const person = await makeContact({ companyId: company.id });
    const createdAt = new Date('2026-11-01T10:00:00Z');
    const lead = await tx((t) => createLeadForPerson(t, person, { createdById: null, status: 'Contacted', createdAt, note: 'split from LD-1' }));
    expect(lead).toMatchObject({ status: 'Contacted', createdAt, createdById: null });
    expect(await prisma.leadAssignment.findFirstOrThrow({ where: { leadId: lead.id } })).toMatchObject({ note: 'split from LD-1', byUserId: null });
  });

  it('the main lead is the lowest open lead, else the lowest id', async () => {
    const company = await makeCompany();
    const won = await makeLead({ companyId: company.id, status: 'Won' });
    const archived = await makeLead({ companyId: company.id, status: 'New', archivedAt: new Date() });
    const lost = await makeLead({ companyId: company.id, status: 'Lost' });
    expect((await tx((t) => mainLeadOf(t, company.id)))?.id).toBe(won.id);
    const open = await makeLead({ companyId: company.id, status: 'Contacted' });
    await makeLead({ companyId: company.id, status: 'New' });
    expect((await tx((t) => mainLeadOf(t, company.id)))?.id).toBe(open.id);
    expect(archived.id).toBeLessThan(open.id);
    expect(lost.id).toBeLessThan(open.id);
    const empty = await makeCompany();
    expect(await tx((t) => mainLeadOf(t, empty.id))).toBeNull();

    // A closed main lead is copied from, but the new lead starts New and the closed one is untouched.
    const other = await makeCompany();
    const closed = await makeLead({ companyId: other.id, status: 'Won', leadType: 'Prospect' });
    const person = await makeContact({ companyId: other.id });
    const lead = await tx((t) => createLeadForPerson(t, person, { createdById: null }));
    expect(lead).toMatchObject({ status: 'New', leadType: 'Prospect', convertedTo: null });
    expect(await prisma.lead.findUniqueOrThrow({ where: { id: closed.id } })).toEqual(closed);
  });

  it('a company with no lead gets a lead from the company alone', async () => {
    const user = await makeUser();
    const company = await makeCompany({ name: 'Acme', website: 'https://acme.es', country: 'Spain', city: 'Madrid' });
    const person = await makeContact({ companyId: company.id, businessEmail: 'ana@acme.es' });
    const lead = await tx((t) => createLeadForPerson(t, person, { createdById: user.id }));
    expect(lead).toMatchObject({
      companyId: company.id, companyName: 'Acme', contactId: person.id, country: 'Spain', city: 'Madrid',
      website: 'https://acme.es', businessEmail: 'ana@acme.es', leadSource: 'Other', assignedToId: null, status: 'New',
      createdById: user.id,
    });
    expect(await prisma.leadActivity.count({ where: { leadId: lead.id, activityType: 'created' } })).toBe(1);
  });

  it('the database refuses a second lead for the same person', async () => {
    const company = await makeCompany();
    const person = await makeContact({ companyId: company.id });
    await makeLead({ companyId: company.id, contactId: person.id });
    await expect(makeLead({ companyId: company.id, contactId: person.id })).rejects.toMatchObject({ code: 'P2002' });
    // Leads without a person are not limited.
    await makeLead({ companyId: company.id, contactId: null });
    await makeLead({ companyId: company.id, contactId: null });
  });

  it('setting a lead Won marks its person a customer; reopening keeps it', async () => {
    const rep = await makeUser();
    const company = await makeCompany();
    const person = await makeContact({ companyId: company.id });
    const lead = await makeLead({ companyId: company.id, contactId: person.id, status: 'Contacted' });
    expect((await prisma.contact.findUniqueOrThrow({ where: { id: person.id } })).customerSince).toBeNull();

    const won = await status(lead, 'Won', rep.id);
    const since = (await prisma.contact.findUniqueOrThrow({ where: { id: person.id } })).customerSince;
    expect(since).toBeInstanceOf(Date);

    const reopened = await status(won, 'Interested', rep.id);
    expect((await prisma.contact.findUniqueOrThrow({ where: { id: person.id } })).customerSince).toEqual(since);
    // Winning again keeps the first date.
    await status(reopened, 'Won', rep.id);
    expect((await prisma.contact.findUniqueOrThrow({ where: { id: person.id } })).customerSince).toEqual(since);
  });

  it('a Won lead without a person but with a name or email creates its contact as a customer; a company-only lead makes none', async () => {
    const rep = await makeUser();
    const company = await makeCompany();
    const lead = await makeLead({ companyId: company.id, contactId: null, businessEmail: 'Sam.Lee@acme.com', status: 'New' });
    await status(lead, 'Won', rep.id);
    const after = await prisma.lead.findUniqueOrThrow({ where: { id: lead.id }, include: { contact: true } });
    expect(after.contact).toMatchObject({ companyId: company.id, businessEmail: 'sam.lee@acme.com', firstName: 'Sam.Lee' });
    expect(after.contact?.customerSince).toBeInstanceOf(Date);

    const bare = await makeCompany();
    const companyOnly = await makeLead({ companyId: bare.id, contactId: null, businessEmail: null, status: 'New' });
    await status(companyOnly, 'Won', rep.id);
    expect(await prisma.contact.count({ where: { companyId: bare.id } })).toBe(0);
    expect((await prisma.lead.findUniqueOrThrow({ where: { id: companyOnly.id } })).contactId).toBeNull();
  });

  it('a new lead at a company never takes a primary contact who already has a lead', async () => {
    const user = await makeUser({ role: 'ADMINISTRATOR' });
    const company = await makeCompany({ name: 'Acme' });
    const primary = await prisma.contact.update({ where: { id: (await makeContact({ companyId: company.id })).id }, data: { isPrimary: true } });
    await makeLead({ companyId: company.id, contactId: primary.id });
    const auth = { id: user.id, email: user.email, name: user.name, role: roleLabel(user.role), language: user.language, timezone: user.timezone, dateFormat: user.dateFormat };
    const { lead } = await tx((t) => createLeadWithCompany(t, {
      companyName: 'Acme', country: 'India', leadSource: 'Manual Entry', leadType: 'Lead', priority: 'Medium', status: 'New',
      linkCompanyId: company.id, createCompany: false,
    }, auth));
    expect(lead).toMatchObject({ companyId: company.id, contactId: null });
  });

  it('a lead created as Won makes its person a customer', async () => {
    const user = await makeUser({ role: 'ADMINISTRATOR' });
    const company = await makeCompany({ name: 'Acme' });
    const person = await makeContact({ companyId: company.id });
    const auth = { id: user.id, email: user.email, name: user.name, role: roleLabel(user.role), language: user.language, timezone: user.timezone, dateFormat: user.dateFormat };
    await tx((t) => createLeadWithCompany(t, {
      companyName: 'Acme', country: 'India', leadSource: 'Manual Entry', leadType: 'Lead', priority: 'Medium', status: 'Won',
      linkCompanyId: company.id, contactId: person.id, createCompany: false,
    }, auth));
    expect((await prisma.contact.findUniqueOrThrow({ where: { id: person.id } })).customerSince).toBeInstanceOf(Date);
  });

  it('a new lead refuses a person who already has a lead', async () => {
    const user = await makeUser({ role: 'ADMINISTRATOR' });
    const company = await makeCompany({ name: 'Acme' });
    const person = await makeContact({ companyId: company.id });
    await makeLead({ companyId: company.id, contactId: person.id });
    const auth = { id: user.id, email: user.email, name: user.name, role: roleLabel(user.role), language: user.language, timezone: user.timezone, dateFormat: user.dateFormat };
    await expect(tx((t) => createLeadWithCompany(t, {
      companyName: 'Acme', country: 'India', leadSource: 'Manual Entry', leadType: 'Lead', priority: 'Medium', status: 'New',
      linkCompanyId: company.id, contactId: person.id, createCompany: false,
    }, auth))).rejects.toMatchObject({ issues: [{ path: ['contactId'], message: 'This person already has a lead' }] });
  });

  it('a contact made for a Won lead is audited as created by whoever set Won (system: no user)', async () => {
    const rep = await makeUser();
    const company = await makeCompany();
    const lead = await makeLead({ companyId: company.id, contactId: null, businessEmail: 'sam@acme.com', status: 'New' });
    await status(lead, 'Won', rep.id);
    const contactId = (await prisma.lead.findUniqueOrThrow({ where: { id: lead.id } })).contactId!;
    const log = await prisma.auditLog.findFirstOrThrow({ where: { entityType: 'contact', action: 'create', entityId: String(contactId) } });
    expect(log.userId).toBe(rep.id);
    expect(log.after).toMatchObject({ id: contactId, businessEmail: 'sam@acme.com' });

    const other = await makeLead({ companyId: company.id, contactId: null, businessEmail: 'kim@acme.com', status: 'New' });
    await status(other, 'Won', null);
    const kim = (await prisma.lead.findUniqueOrThrow({ where: { id: other.id } })).contactId!;
    const sys = await prisma.auditLog.findFirstOrThrow({ where: { entityType: 'contact', action: 'create', entityId: String(kim) } });
    expect(sys.userId).toBeNull();
  });
});
