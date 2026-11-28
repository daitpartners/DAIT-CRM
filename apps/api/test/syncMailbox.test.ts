import { beforeEach, describe, expect, test, vi } from 'vitest';
import type { Job } from '@prisma/client';
import { prisma } from '../src/db';
import { encrypt } from '../src/crypto/tokens';
import { GraphError, type DeltaPage, type GraphMessage } from '../src/graph/client';
import { storeMessage, syncMailboxHandler } from '../src/jobs/handlers/syncMailbox';
import { loadLeadMailRules } from '../src/mail/leadMail';
import { mailUser } from '../src/mail/match';
import { setBodyWorkerMemoryForTests } from '../src/mail/bodies';
import { requestSync, scheduleMailSync } from '../src/mail/schedule';
import { fakeGraph, resetDb } from './helpers';
import { makeCompany, makeContact, makeLead, makeProject, makeUser } from './factory';

beforeEach(async () => {
  await resetDb();
  boxes = 0;
  acme = await seedAcme();
});

/** Company Acme (acme.com), contact ana@acme.com and a lead on it: the default `msg()` sender is lead mail. */
let acme: Awaited<ReturnType<typeof seedAcme>>;
async function seedAcme() {
  const company = await makeCompany({ name: 'Acme', website: 'https://acme.com' });
  const contact = await makeContact({ companyId: company.id, businessEmail: 'ana@acme.com' });
  const lead = await makeLead({ companyId: company.id, contactId: contact.id });
  return { company, contact, lead };
}

const ADDRESS = 'maya@daitpartners.com';

let boxes = 0;
async function mailbox(over: { status?: string; syncMail?: boolean; syncState?: object; lastSyncAt?: Date } = {}) {
  const user = await makeUser({ role: 'SALES_REPRESENTATIVE' });
  boxes += 1;
  const account = await prisma.emailAccount.create({
    data: {
      userId: user.id, address: boxes === 1 ? ADDRESS : `box${boxes}@daitpartners.com`, provider: 'microsoft', kind: 'personal', refreshTokenEnc: encrypt('rt'),
      status: over.status ?? 'connected', syncMail: over.syncMail ?? true, syncState: over.syncState ?? {}, lastSyncAt: over.lastSyncAt ?? null,
    },
  });
  return { user, account };
}

let n = 0;
function msg(over: Partial<GraphMessage> = {}): GraphMessage {
  n += 1;
  return {
    id: `g${n}`, subject: 'Hello', from: { name: 'Ana Ruiz', address: 'ana@acme.com' }, to: [ADDRESS], cc: [],
    receivedAt: '2026-11-20T10:00:00.000Z', sentAt: '2026-11-20T09:59:00.000Z', isRead: false, isDraft: false,
    bcc: [], conversationId: `conv-${n}`, internetMessageId: `<m${n}@acme.com>`, hasAttachments: false, body: { contentType: 'text', content: 'Hi Maya' }, flag: { status: 'notFlagged', due: null }, ...over,
  };
}

/** Pages by URL; a folder's start URL is matched by its folder name. Unscripted URLs return an empty final page. */
function scripted(pages: Record<string, DeltaPage | Error>, extra: Partial<ReturnType<typeof fakeGraph>> = {}) {
  const seen: string[] = [];
  const graph = fakeGraph({
    async deltaPage(_account, url) {
      seen.push(url);
      const folder = /mailFolders\/(\w+)\/messages\/delta/.exec(url)?.[1];
      const page = pages[url] ?? (folder ? pages[`start:${folder}`] : undefined);
      if (page instanceof Error) throw page;
      return page ?? { messages: [], removed: [], deltaLink: `https://graph.microsoft.com/v1.0/delta/${folder ?? 'x'}/done` };
    },
    async listAttachments() {
      return [{ id: 'A1', name: 'quote.pdf', contentType: 'application/pdf', size: 1000, isInline: false, kind: 'file' as const }];
    },
    ...extra,
  });
  return { graph, seen };
}

const job = (accountId: number, attempts = 0) => ({ id: 1, type: 'sync_mailbox', payload: { accountId }, attempts, maxAttempts: 1 }) as unknown as Job;
const final = (folder: string, messages: GraphMessage[], removed: string[] = []): DeltaPage =>
  ({ messages, removed, deltaLink: `https://graph.microsoft.com/v1.0/delta/${folder}/1` });

describe('mail sync (2B-2)', () => {
  test('a first run stores each folder’s mail with status, links and attachments, and keeps the delta links', async () => {
    const { user, account } = await mailbox();
    const { company, contact, lead } = acme;
    const inbound = msg({ hasAttachments: true });
    const sent = msg({ from: { name: 'Maya', address: ADDRESS }, to: ['ana@acme.com'], isRead: true, subject: 'Proposal' });
    const draft = msg({ from: { name: 'Maya', address: ADDRESS }, to: ['x@gmail.com'], isDraft: true, subject: 'Draft' });
    const { graph, seen } = scripted({ 'start:inbox': final('inbox', [inbound]), 'start:sentitems': final('sentitems', [sent]), 'start:drafts': final('drafts', [draft]) });

    await syncMailboxHandler(job(account.id), { graph });

    expect(seen.filter((u) => u.includes('/mailFolders/')).map((u) => /mailFolders\/(\w+)/.exec(u)![1])).toEqual(['inbox', 'sentitems', 'drafts', 'archive', 'deleteditems']);
    const since = new URL(seen[0]!).searchParams.get('$filter')!.slice('receivedDateTime ge '.length);
    expect(Math.round((Date.now() - Date.parse(since)) / 86_400_000)).toBe(365);
    const rows = await prisma.emailMessage.findMany({ where: { userId: user.id }, orderBy: { id: 'asc' } });
    // The draft to x@gmail.com has no lead participant: not stored.
    expect(rows.map((r) => [r.folder, r.status, r.source, r.isRead])).toEqual([
      ['inbox', 'received', 'sync', false], ['sent', 'sent', 'sync', true],
    ]);
    expect(rows[0]).toMatchObject({
      graphId: inbound.id, fromAddress: 'ana@acme.com', fromName: 'Ana Ruiz', subject: 'Hello', bodyText: 'Hi Maya', threadId: inbound.conversationId,
      messageId: inbound.internetMessageId, attachmentNames: ['quote.pdf'], leadId: lead.id, contactId: contact.id, companyId: company.id, accountId: account.id,
      occurredAt: new Date(inbound.receivedAt),
    });
    expect(rows[1]).toMatchObject({ leadId: lead.id, occurredAt: new Date(sent.sentAt!) });
    const after = await prisma.emailAccount.findUniqueOrThrow({ where: { id: account.id } });
    expect(after.syncState).toEqual({
      inbox: { link: 'https://graph.microsoft.com/v1.0/delta/inbox/1' }, sentitems: { link: 'https://graph.microsoft.com/v1.0/delta/sentitems/1' },
      drafts: { link: 'https://graph.microsoft.com/v1.0/delta/drafts/1' }, archive: { link: 'https://graph.microsoft.com/v1.0/delta/archive/done' },
      deleteditems: { link: 'https://graph.microsoft.com/v1.0/delta/deleteditems/done' },
    });
    expect(after.lastSyncAt).toBeInstanceOf(Date);
    expect(after.messageCount).toBe(2);
  });

  test('a later run continues from the stored links', async () => {
    const link = 'https://graph.microsoft.com/v1.0/delta/inbox/1';
    const { account } = await mailbox({ syncState: { inbox: { link } } });
    const { graph, seen } = scripted({});
    await syncMailboxHandler(job(account.id), { graph });
    expect(seen[0]).toBe(link);
  });

  test('a message the CRM sent takes its Graph id instead of becoming a second row, even as "RE:"', async () => {
    const { user, account } = await mailbox();
    const crm = await prisma.emailMessage.create({
      data: {
        userId: user.id, accountId: account.id, folder: 'sent', status: 'sent', source: 'crm', fromAddress: ADDRESS, toAddresses: ['ana@acme.com'],
        subject: 'Re: Proposal', occurredAt: new Date('2026-11-20T09:55:00.000Z'),
      },
    });
    const copy = msg({ from: { name: 'Maya', address: ADDRESS }, to: ['ana@acme.com'], subject: 'RE: Proposal', sentAt: '2026-11-20T10:01:00.000Z' });
    const { graph } = scripted({ 'start:sentitems': final('sentitems', [copy]) });
    await syncMailboxHandler(job(account.id), { graph });
    const rows = await prisma.emailMessage.findMany({ where: { userId: user.id } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: crm.id, graphId: copy.id, threadId: copy.conversationId, source: 'crm' });
  });

  test('an existing message keeps the links the user made and takes the new read flag and folder', async () => {
    const { user, account } = await mailbox();
    const lead = await makeLead({ assignedToId: user.id });
    const m = msg();
    await prisma.emailMessage.create({
      data: { userId: user.id, accountId: account.id, graphId: m.id, folder: 'inbox', status: 'received', source: 'sync', fromAddress: 'ana@acme.com', subject: 'Hello', isRead: false, leadId: lead.id },
    });
    const { graph } = scripted({ 'start:archive': final('archive', [{ ...m, isRead: true }]) });
    await syncMailboxHandler(job(account.id), { graph });
    const row = await prisma.emailMessage.findFirstOrThrow({ where: { graphId: m.id } });
    expect(row).toMatchObject({ folder: 'archive', isRead: true, leadId: lead.id });
  });

  test('a message moved from Inbox to Archive in one run keeps its row; one deleted is removed; a CRM one keeps its row', async () => {
    const { user, account } = await mailbox();
    const lead = await makeLead({ assignedToId: user.id });
    const base = { userId: user.id, accountId: account.id, status: 'received', fromAddress: 'ana@acme.com', subject: 's' };
    const moved = await prisma.emailMessage.create({ data: { ...base, graphId: 'moved', folder: 'inbox', source: 'sync', leadId: lead.id } });
    await prisma.emailMessage.create({ data: { ...base, graphId: 'gone', folder: 'inbox', source: 'sync' } });
    const crm = await prisma.emailMessage.create({ data: { ...base, graphId: 'crm-sent', folder: 'sent', status: 'sent', source: 'crm' } });
    const { graph } = scripted({
      'start:inbox': final('inbox', [], ['moved', 'gone']),
      'start:sentitems': final('sentitems', [], ['crm-sent']),
      'start:archive': final('archive', [msg({ id: 'moved' })]),
    });
    await syncMailboxHandler(job(account.id), { graph });
    const rows = await prisma.emailMessage.findMany({ where: { userId: user.id }, orderBy: { id: 'asc' } });
    expect(rows.map((r) => [r.id, r.folder, r.graphId, r.leadId])).toEqual([[moved.id, 'archive', 'moved', lead.id], [crm.id, 'sent', null, null]]);
  });

  test('a long first sync stops after 20 pages per folder and runs again in about a minute', async () => {
    const { account } = await mailbox();
    const pages: Record<string, DeltaPage> = {};
    for (let i = 0; i < 25; i++) {
      pages[i === 0 ? 'start:inbox' : `https://graph.microsoft.com/v1.0/p/${i}`] = { messages: [msg()], removed: [], nextLink: `https://graph.microsoft.com/v1.0/p/${i + 1}` };
    }
    const { graph } = scripted(pages);
    await syncMailboxHandler(job(account.id), { graph });
    expect(await prisma.emailMessage.count()).toBe(20);
    const after = await prisma.emailAccount.findUniqueOrThrow({ where: { id: account.id } });
    expect((after.syncState as Record<string, { link: string }>).inbox!.link).toBe('https://graph.microsoft.com/v1.0/p/20');
    const next = await prisma.job.findFirstOrThrow({ where: { type: 'sync_mailbox', status: 'queued' } });
    expect(next.payload).toEqual({ accountId: account.id });
    expect(next.runAt.getTime() - Date.now()).toBeGreaterThan(30_000);
    expect(next.runAt.getTime() - Date.now()).toBeLessThan(90_000);
  });

  test('an expired delta link restarts that folder', async () => {
    const stale = 'https://graph.microsoft.com/v1.0/delta/inbox/old';
    const { account } = await mailbox({ syncState: { inbox: { link: stale } } });
    const fresh = msg();
    const { graph, seen } = scripted({ [stale]: new GraphError('graph_request_failed status=410', 410), 'start:inbox': final('inbox', [fresh]) });
    await syncMailboxHandler(job(account.id), { graph });
    expect(seen[1]).toContain('/mailFolders/inbox/messages/delta');
    expect(await prisma.emailMessage.count({ where: { graphId: fresh.id } })).toBe(1);
  });

  test('a folder that keeps failing is skipped: the others are saved and their removals applied, and the run completes', async () => {
    const { user, account } = await mailbox();
    await prisma.emailMessage.create({ data: { userId: user.id, accountId: account.id, graphId: 'deleted', folder: 'inbox', status: 'received', source: 'sync', fromAddress: 'a@b.com', subject: 's' } });
    const fresh = msg();
    const { graph } = scripted({
      'start:inbox': final('inbox', [fresh], ['deleted']),
      'start:archive': new GraphError('graph_request_failed status=404 code=ErrorItemNotFound', 404),
    });
    await syncMailboxHandler(job(account.id), { graph });
    expect((await prisma.emailMessage.findMany({ where: { userId: user.id } })).map((r) => r.graphId)).toEqual([fresh.id]);
    const after = await prisma.emailAccount.findUniqueOrThrow({ where: { id: account.id } });
    expect(after.lastSyncAt).toBeInstanceOf(Date);
    expect(after.lastError).toContain('archive');
    const state = after.syncState as Record<string, unknown>;
    expect(state.inbox).toBeDefined();
    expect(state.archive).toBeUndefined();
  });

  test('a folder failing after some pages keeps its old link, so its removals are read again next time', async () => {
    const old = 'https://graph.microsoft.com/v1.0/delta/inbox/old';
    const { user, account } = await mailbox({ syncState: { inbox: { link: old } } });
    await prisma.emailMessage.create({ data: { userId: user.id, accountId: account.id, graphId: 'deleted', folder: 'inbox', status: 'received', source: 'sync', fromAddress: 'a@b.com', subject: 's' } });
    const { graph } = scripted({
      [old]: { messages: [], removed: ['deleted'], nextLink: 'https://graph.microsoft.com/v1.0/p/2' },
      'https://graph.microsoft.com/v1.0/p/2': new GraphError('graph_request_failed status=503', 503),
    });
    await syncMailboxHandler(job(account.id), { graph });
    const after = await prisma.emailAccount.findUniqueOrThrow({ where: { id: account.id } });
    expect((after.syncState as Record<string, { link: string }>).inbox!.link).toBe(old);
    expect(await prisma.emailMessage.count({ where: { graphId: 'deleted' } })).toBe(1);
  });

  test('when every folder fails the run fails', async () => {
    const { account } = await mailbox();
    const down = new GraphError('graph_request_failed status=503', 503);
    const { graph } = scripted({ 'start:inbox': down, 'start:sentitems': down, 'start:drafts': down, 'start:archive': down, 'start:deleteditems': down });
    await expect(syncMailboxHandler(job(account.id), { graph })).rejects.toThrow('503');
    expect((await prisma.emailAccount.findUniqueOrThrow({ where: { id: account.id } })).lastSyncAt).toBeNull();
  });

  test('a revoked token puts the mailbox in error and stops', async () => {
    const { account } = await mailbox();
    const { graph } = scripted({ 'start:inbox': new GraphError('graph_request_failed status=401', 401) });
    await syncMailboxHandler(job(account.id), { graph });
    const after = await prisma.emailAccount.findUniqueOrThrow({ where: { id: account.id } });
    expect(after.status).toBe('error');
    expect(after.lastError).toContain('401');
  });

  test('other failures leave the mailbox connected', async () => {
    const { account } = await mailbox();
    const down = new GraphError('graph_request_failed status=503', 503);
    const { graph } = scripted({ 'start:inbox': down, 'start:sentitems': down, 'start:drafts': down, 'start:archive': down, 'start:deleteditems': down });
    await expect(syncMailboxHandler(job(account.id), { graph })).rejects.toThrow('503');
    expect((await prisma.emailAccount.findUniqueOrThrow({ where: { id: account.id } })).status).toBe('connected');
  });

  test('a disconnected mailbox, or one with Sync mail off, is not read', async () => {
    const a = await mailbox({ status: 'disconnected' });
    const { graph, seen } = scripted({});
    await syncMailboxHandler(job(a.account.id), { graph });
    await prisma.emailAccount.update({ where: { id: a.account.id }, data: { status: 'connected', syncMail: false } });
    await syncMailboxHandler(job(a.account.id), { graph });
    expect(seen).toEqual([]);
  });

  test('the same Graph id synced for two users gives each their own row', async () => {
    const a = await mailbox();
    const other = await makeUser({ role: 'SALES_REPRESENTATIVE' });
    await prisma.emailMessage.create({ data: { userId: other.id, graphId: 'same', folder: 'inbox', status: 'received', source: 'sync', fromAddress: 'x@y.com', subject: 'theirs' } });
    const { graph } = scripted({ 'start:inbox': final('inbox', [msg({ id: 'same', subject: 'mine' })]) });
    await syncMailboxHandler(job(a.account.id), { graph });
    expect((await prisma.emailMessage.findMany({ where: { graphId: 'same' }, orderBy: { id: 'asc' } })).map((r) => [r.userId, r.subject]))
      .toEqual([[other.id, 'theirs'], [a.user.id, 'mine']]);
  });

  test('a draft sent from Outlook becomes sent', async () => {
    const { user, account } = await mailbox();
    const m = msg({ from: { name: 'Maya', address: ADDRESS }, to: ['ana@acme.com'], isDraft: true, subject: 'Proposal' });
    await prisma.emailMessage.create({
      data: { userId: user.id, accountId: account.id, graphId: m.id, folder: 'drafts', status: 'draft', source: 'sync', fromAddress: ADDRESS, subject: 'Proposal' },
    });
    const sentAt = '2026-11-21T08:30:00.000Z';
    const { graph } = scripted({ 'start:sentitems': final('sentitems', [{ ...m, isDraft: false, sentAt, receivedAt: '2026-11-21T08:30:05.000Z' }]) });
    await syncMailboxHandler(job(account.id), { graph });
    const row = await prisma.emailMessage.findFirstOrThrow({ where: { graphId: m.id } });
    expect(row).toMatchObject({ status: 'sent', folder: 'sent', occurredAt: new Date(sentAt) });
  });

  test("message count counts only the current owner's mail", async () => {
    const { user: first, account } = await mailbox();
    const second = await makeUser({ role: 'SALES_REPRESENTATIVE' });
    const row = (userId: number, i: number) => ({
      userId, accountId: account.id, graphId: `old-${userId}-${i}`, folder: 'inbox', status: 'received', source: 'sync', fromAddress: 'a@b.com', subject: 's',
    });
    await prisma.emailMessage.createMany({ data: [0, 1, 2].map((i) => row(first.id, i)) });
    await prisma.emailMessage.createMany({ data: [0, 1].map((i) => row(second.id, i)) });
    await prisma.emailAccount.update({ where: { id: account.id }, data: { userId: second.id } });
    const { graph } = scripted({});
    await syncMailboxHandler(job(account.id), { graph });
    expect((await prisma.emailAccount.findUniqueOrThrow({ where: { id: account.id } })).messageCount).toBe(2);
  });

  test('long bodies are cut to 50,000 characters', async () => {
    const { account } = await mailbox();
    const { graph } = scripted({ 'start:inbox': final('inbox', [msg({ body: { contentType: 'text', content: 'x'.repeat(60_000) } })]) });
    await syncMailboxHandler(job(account.id), { graph });
    expect((await prisma.emailMessage.findFirstOrThrow()).bodyText).toHaveLength(50_000);
  });

  test('an HTML body is stored sanitised, with text derived from it (no CSS or markup); a long one is capped too', async () => {
    const { account } = await mailbox();
    const html = `<html><head><title>Offer</title><style>.btn{color:#fff;background:#0a66c2} p{margin:0}</style></head>
      <body><p>Hello <b>Maya</b>,</p><p>Our <a class="btn" href="https://acme.com/offer" onclick="track()">offer</a> is ready.</p>
      <script>steal()</script><img src="cid:logo@01" alt="logo"></body></html>`;
    const long = `<div>${'<p>Paragraph text here.</p>'.repeat(5000)}</div>`;
    const { graph } = scripted({
      'start:inbox': final('inbox', [msg({ subject: 'Offer', body: { contentType: 'html', content: html } }), msg({ subject: 'Long', body: { contentType: 'html', content: long } })]),
    });
    await syncMailboxHandler(job(account.id), { graph });
    const row = await prisma.emailMessage.findFirstOrThrow({ where: { subject: 'Offer' } });
    expect(row.bodyText).toBe('Hello Maya,\n\nOur offer is ready.');
    expect(row.bodyHtml).toContain('<b>Maya</b>');
    expect(row.bodyHtml).toContain('<style>.btn{color:#fff;background:#0a66c2} p{margin:0}</style>');
    expect(row.bodyHtml).toContain('href="https://acme.com/offer" target="_blank" rel="noopener noreferrer"');
    expect(row.bodyHtml).not.toMatch(/onclick|script|steal|cid:|Offer<\/title>/);
    const big = await prisma.emailMessage.findFirstOrThrow({ where: { subject: 'Long' } });
    expect(big.bodyHtml!.length).toBeLessThanOrEqual(50_000);
    expect(big.bodyText.length).toBeLessThanOrEqual(50_000);
  });

  test('a body too complex to process in time is stored with no HTML and plain fallback text; the sync carries on', async () => {
    const { account } = await mailbox();
    const hostile = '<style>p{color:red}</style><p>Read me</p>' + '<div>'.repeat(400_000) + 'past the 1 MB cap';
    const { graph } = scripted({
      'start:inbox': final('inbox', [msg({ subject: 'Hostile', body: { contentType: 'html', content: hostile } }), msg({ subject: 'Next', body: { contentType: 'html', content: '<p>fine</p>' } })]),
    });
    await syncMailboxHandler(job(account.id), { graph });
    expect(await prisma.emailMessage.findFirstOrThrow({ where: { subject: 'Hostile' } })).toMatchObject({ bodyHtml: '', bodyText: 'Read me' });
    expect(await prisma.emailMessage.findFirstOrThrow({ where: { subject: 'Next' } })).toMatchObject({ bodyHtml: '<p>fine</p>', bodyText: 'fine' });
  });

  test('a body whose worker crashed is kept for one retry (null), then plain text (\'\'); each fallback is logged by id and reason only', async () => {
    const { account } = await mailbox();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const big = msg({ id: 'g-crash', subject: 'Big', body: { contentType: 'html', content: '<p>big secret words</p>'.repeat(40_000) } });
    const { graph } = scripted({ 'start:inbox': final('inbox', [big]) });
    setBodyWorkerMemoryForTests(16);
    try {
      await syncMailboxHandler(job(account.id), { graph });
      const row = await prisma.emailMessage.findFirstOrThrow({ where: { graphId: 'g-crash' } });
      expect(row.bodyHtml).toBeNull();
      expect(row.bodyText.startsWith('big secret words')).toBe(true);
      // The next sync brings it again: the one retry crashes too, and it stays plain text.
      await prisma.emailAccount.update({ where: { id: account.id }, data: { syncState: {} } });
      await syncMailboxHandler(job(account.id), { graph });
      expect((await prisma.emailMessage.findFirstOrThrow({ where: { graphId: 'g-crash' } })).bodyHtml).toBe('');
      const lines = warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('fell back'));
      expect(lines).toEqual([
        `sync_mailbox: email_message ${row.id}: body fell back to plain text (crash)`,
        `sync_mailbox: email_message ${row.id}: body fell back to plain text (crash)`,
      ]);
      expect(lines.join(' ')).not.toContain('secret');
    } finally {
      setBodyWorkerMemoryForTests(null);
      warn.mockRestore();
    }
  });

  test('a plain-text body is stored as text with no HTML', async () => {
    const { account } = await mailbox();
    const { graph } = scripted({ 'start:inbox': final('inbox', [msg({ body: { contentType: 'text', content: 'Line 1\nLine 2' } })]) });
    await syncMailboxHandler(job(account.id), { graph });
    expect(await prisma.emailMessage.findFirstOrThrow()).toMatchObject({ bodyText: 'Line 1\nLine 2', bodyHtml: null });
  });

  test('a row synced before HTML bodies gets its HTML (and cleaner text) when the message comes again; one that has it keeps it', async () => {
    const { user, account } = await mailbox();
    const old = msg({ id: 'old-1' });
    const kept = msg({ id: 'kept-1' });
    const base = { userId: user.id, accountId: account.id, folder: 'inbox', status: 'received', source: 'sync', fromAddress: 'ana@acme.com', subject: 'Hello' };
    await prisma.emailMessage.create({ data: { ...base, graphId: 'old-1', bodyText: '.x{color:red} Hello' } });
    await prisma.emailMessage.create({ data: { ...base, graphId: 'kept-1', bodyText: 'Kept', bodyHtml: '<p>Kept</p>' } });
    const { graph } = scripted({
      'start:inbox': final('inbox', [{ ...old, body: { contentType: 'html', content: '<style>.x{color:red}</style><p>Hello</p>' } }, { ...kept, body: { contentType: 'html', content: '<p>New</p>' } }]),
    });
    await syncMailboxHandler(job(account.id), { graph });
    expect(await prisma.emailMessage.findFirstOrThrow({ where: { graphId: 'old-1' } })).toMatchObject({ bodyHtml: '<style>.x{color:red}</style><p>Hello</p>', bodyText: 'Hello' });
    expect(await prisma.emailMessage.findFirstOrThrow({ where: { graphId: 'kept-1' } })).toMatchObject({ bodyHtml: '<p>Kept</p>', bodyText: 'Kept' });
  });
});

describe('lead mail only (web-mail release 1)', () => {
  const filterSince = (url: string) => new URL(url).searchParams.get('$filter')!.slice('receivedDateTime ge '.length);

  test('mail with no lead participant is not stored, not counted and costs no attachment call', async () => {
    const { account } = await mailbox();
    let attachmentCalls = 0;
    const m = msg({ from: { name: 'Friend', address: 'friend@gmail.com' }, to: [ADDRESS], hasAttachments: true, body: { contentType: 'html', content: '<p>Hi</p>' } });
    const { graph } = scripted({ 'start:inbox': final('inbox', [m]) }, {
      async listAttachments() {
        attachmentCalls += 1;
        return [{ id: 'A1', name: 'x.pdf', contentType: 'application/pdf', size: 1000, isInline: false, kind: 'file' as const }];
      },
    });
    await syncMailboxHandler(job(account.id), { graph });
    expect(await prisma.emailMessage.count()).toBe(0);
    expect(attachmentCalls).toBe(0);
    expect((await prisma.emailAccount.findUniqueOrThrow({ where: { id: account.id } })).messageCount).toBe(0);
  });

  test('kept when From, To, Cc or Bcc is a lead/contact address or at a lead company domain', async () => {
    const { user, account } = await mailbox();
    const me = { name: 'Maya', address: ADDRESS };
    const { graph } = scripted({
      'start:inbox': final('inbox', [
        msg({ subject: 'domain', from: { name: 'Bob', address: 'bob@acme.com' } }),
        msg({ subject: 'cc', from: { name: 'Friend', address: 'friend@gmail.com' }, cc: ['ana@acme.com'] }),
        msg({ subject: 'none', from: { name: 'Friend', address: 'friend@gmail.com' }, cc: ['other@elsewhere.org'] }),
      ]),
      'start:sentitems': final('sentitems', [
        msg({ subject: 'to', from: me, to: ['ana@acme.com'] }),
        msg({ subject: 'bcc', from: me, to: ['friend@gmail.com'], bcc: ['ana@acme.com'] }),
      ]),
    });
    await syncMailboxHandler(job(account.id), { graph });
    const rows = await prisma.emailMessage.findMany({ where: { userId: user.id } });
    expect(rows.map((r) => r.subject).sort()).toEqual(['bcc', 'cc', 'domain', 'to']);
    const bccRow = rows.find((r) => r.subject === 'bcc')!;
    expect(bccRow.bccAddresses).toEqual(['ana@acme.com']);
    // Outbound mail matches its Bcc too.
    expect(bccRow.leadId).toBe(acme.lead.id);
  });

  test('inbound mail links through a lead in Cc, or in To only (final review I3, T4-3)', async () => {
    const { user, account } = await mailbox();
    const { graph } = scripted({
      'start:inbox': final('inbox', [
        msg({ subject: 'cc', from: { name: 'Friend', address: 'friend@gmail.com' }, cc: ['ana@acme.com'] }),
        msg({ subject: 'to only', from: { name: 'Intro', address: 'introducer@gmail.com' }, to: [ADDRESS, 'ana@acme.com'] }),
        msg({ subject: 'colleague to', from: { name: 'Raj', address: 'raj@daitpartners.com' }, to: [ADDRESS, 'ana@acme.com'] }),
      ]),
    });
    await syncMailboxHandler(job(account.id), { graph });
    const rows = await prisma.emailMessage.findMany({ where: { userId: user.id } });
    expect(rows.map((r) => r.subject).sort()).toEqual(['cc', 'colleague to', 'to only']);
    for (const r of rows) expect(r).toMatchObject({ leadId: acme.lead.id, contactId: acme.contact.id, companyId: acme.company.id });
  });

  test('an internal forward in a conversation that already has a lead-linked message is kept', async () => {
    const { user, account } = await mailbox();
    await prisma.emailMessage.create({
      data: {
        userId: user.id, accountId: account.id, graphId: 'first', folder: 'inbox', status: 'received', source: 'sync', fromAddress: 'ana@acme.com',
        subject: 'Proposal', threadId: 'conv-fwd', leadId: acme.lead.id,
      },
    });
    const fwd = msg({ subject: 'FW: Proposal', from: { name: 'Raj', address: 'raj@daitpartners.com' }, to: [ADDRESS], conversationId: 'conv-fwd' });
    const { graph } = scripted({ 'start:inbox': final('inbox', [fwd]) });
    await syncMailboxHandler(job(account.id), { graph });
    expect(await prisma.emailMessage.findFirstOrThrow({ where: { graphId: fwd.id } })).toMatchObject({ leadId: acme.lead.id, threadId: 'conv-fwd' });
  });

  test('a reply from a person with their own lead in a conversation stored on Ana\'s lead links to that person\'s lead (one lead per person)', async () => {
    const { user, account } = await mailbox();
    const elaine = await makeContact({ companyId: acme.company.id, businessEmail: 'elaine@acme.com' });
    const elaineLead = await makeLead({ companyId: acme.company.id, contactId: elaine.id, businessEmail: 'elaine@acme.com' });
    await prisma.emailMessage.create({
      data: {
        userId: user.id, accountId: account.id, graphId: 'first', folder: 'inbox', status: 'received', source: 'sync', fromAddress: 'ana@acme.com',
        subject: 'Proposal', threadId: 'conv-two', leadId: acme.lead.id, contactId: acme.contact.id, companyId: acme.company.id,
      },
    });
    const reply = msg({ subject: 'RE: Proposal', from: { name: 'Elaine', address: 'elaine@acme.com' }, to: [ADDRESS], cc: ['ana@acme.com'], conversationId: 'conv-two' });
    const { graph } = scripted({ 'start:inbox': final('inbox', [reply]) });
    await syncMailboxHandler(job(account.id), { graph });
    expect(await prisma.emailMessage.findFirstOrThrow({ where: { graphId: reply.id } }))
      .toMatchObject({ leadId: elaineLead.id, contactId: elaine.id, companyId: acme.company.id });
  });

  test('colleague-only mail at daitpartners.com is not stored', async () => {
    const { account } = await mailbox();
    const m = msg({ from: { name: 'Raj', address: 'raj@daitpartners.com' }, to: [ADDRESS], cc: ['carlos@daitpartners.com'] });
    const { graph } = scripted({ 'start:inbox': final('inbox', [m]) });
    await syncMailboxHandler(job(account.id), { graph });
    expect(await prisma.emailMessage.count()).toBe(0);
  });

  test('Deleted Items is read as a fifth folder; a message moved there from Inbox keeps its row with folder deleted', async () => {
    const { user, account } = await mailbox();
    const moved = await prisma.emailMessage.create({
      data: { userId: user.id, accountId: account.id, graphId: 'moved', folder: 'inbox', status: 'received', source: 'sync', fromAddress: 'ana@acme.com', subject: 's' },
    });
    const { graph, seen } = scripted({
      'start:inbox': final('inbox', [], ['moved']),
      'start:deleteditems': final('deleteditems', [msg({ id: 'moved' })]),
    });
    await syncMailboxHandler(job(account.id), { graph });
    expect(seen.some((u) => u.includes('/mailFolders/deleteditems/messages/delta'))).toBe(true);
    const row = await prisma.emailMessage.findUniqueOrThrow({ where: { id: moved.id } });
    expect(row.folder).toBe('deleted');
  });

  test('a new mailbox starts 365 days back', async () => {
    const { account } = await mailbox();
    const { graph, seen } = scripted({});
    await syncMailboxHandler(job(account.id), { graph });
    expect(new Date(filterSince(seen[0]!)).getTime()).toBeCloseTo(Date.now() - 365 * 86_400_000, -5);
  });

  test('a stored row whose contact email changed since is still updated, never removed', async () => {
    const { user, account } = await mailbox();
    const m = msg({ from: { name: 'Old', address: 'old@formerco.org' } });
    await prisma.emailMessage.create({
      data: {
        userId: user.id, accountId: account.id, graphId: m.id, folder: 'inbox', status: 'received', source: 'sync', fromAddress: 'old@formerco.org',
        subject: 'Hello', isRead: false, leadId: acme.lead.id,
      },
    });
    const { graph } = scripted({ 'start:archive': final('archive', [{ ...m, isRead: true }]) });
    await syncMailboxHandler(job(account.id), { graph });
    expect(await prisma.emailMessage.findFirstOrThrow({ where: { graphId: m.id } })).toMatchObject({ folder: 'archive', isRead: true, leadId: acme.lead.id });
  });
});

describe('mail sync scheduling (2B-2)', () => {
  test('one job per connected mailbox with Sync mail on, 5 minutes after its last sync, never two', async () => {
    const recent = new Date(Date.now() - 60_000);
    const a = await mailbox({ lastSyncAt: recent });
    const b = await mailbox();
    await mailbox({ status: 'error' });
    await mailbox({ syncMail: false });
    expect(await scheduleMailSync(prisma)).toBe(2);
    expect(await scheduleMailSync(prisma)).toBe(0);
    const jobs = await prisma.job.findMany({ where: { type: 'sync_mailbox' }, orderBy: { id: 'asc' } });
    expect(jobs.map((j) => j.payload)).toEqual([{ accountId: a.account.id }, { accountId: b.account.id }]);
    expect(jobs[0]!.runAt.getTime()).toBe(recent.getTime() + 5 * 60_000);
    expect(jobs[1]!.runAt.getTime()).toBeLessThanOrEqual(Date.now());
  });

  test("no sync is queued for a deactivated user's mailbox", async () => {
    const { user } = await mailbox();
    await prisma.user.update({ where: { id: user.id }, data: { isActive: false } });
    expect(await scheduleMailSync(prisma)).toBe(0);
  });

  test("a run already queued when the user is deactivated reads nothing from the mailbox", async () => {
    const { user, account } = await mailbox();
    await prisma.user.update({ where: { id: user.id }, data: { isActive: false } });
    const { graph, seen } = scripted({});
    await syncMailboxHandler(job(account.id), { graph });
    expect(seen).toEqual([]);
    expect(await prisma.emailMessage.count()).toBe(0);
  });

  test('after a failed run the next one waits 5 minutes, not one', async () => {
    const { account } = await mailbox({ lastSyncAt: new Date(Date.now() - 3600_000) });
    const failedAt = new Date(Date.now() - 60_000);
    await prisma.job.create({ data: { type: 'sync_mailbox', payload: { accountId: account.id }, status: 'failed', runAt: failedAt, updatedAt: failedAt } });
    await scheduleMailSync(prisma);
    const next = await prisma.job.findFirstOrThrow({ where: { type: 'sync_mailbox', status: 'queued' } });
    expect(Math.abs(next.runAt.getTime() - (failedAt.getTime() + 5 * 60_000))).toBeLessThan(1000);
  });

  test('requestSync brings a queued run forward, or queues one now', async () => {
    const { account } = await mailbox({ lastSyncAt: new Date() });
    await scheduleMailSync(prisma);
    await requestSync(prisma, account.id);
    const jobs = await prisma.job.findMany({ where: { type: 'sync_mailbox' } });
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.runAt.getTime()).toBeLessThanOrEqual(Date.now());
    await prisma.job.deleteMany();
    await requestSync(prisma, account.id);
    expect(await prisma.job.count({ where: { type: 'sync_mailbox', status: 'queued' } })).toBe(1);
  });
});


describe('project tag on synced replies (3B)', () => {
  test('a reply in a conversation whose earlier message of yours carries a project inherits the latest one', async () => {
    const { user, account } = await mailbox();
    const other = await mailbox();
    const { company } = acme;
    const older = await makeProject({ companyId: company.id, managerId: user.id });
    const latest = await makeProject({ companyId: company.id, managerId: user.id });
    const theirs = await makeProject({ companyId: company.id, managerId: other.user.id });
    const base = { accountId: account.id, folder: 'sent', status: 'sent', source: 'crm', fromAddress: ADDRESS, subject: 'Kick-off', threadId: 'conv-p' };
    await prisma.emailMessage.create({ data: { ...base, userId: user.id, projectId: older.id, occurredAt: new Date('2026-11-18T10:00:00Z') } });
    await prisma.emailMessage.create({ data: { ...base, userId: user.id, projectId: latest.id, occurredAt: new Date('2026-11-19T10:00:00Z') } });
    await prisma.emailMessage.create({ data: { ...base, userId: user.id, projectId: null, occurredAt: new Date('2026-11-19T12:00:00Z') } });
    // Another user's message in a conversation of the same id never lends its project.
    await prisma.emailMessage.create({ data: { ...base, accountId: other.account.id, userId: other.user.id, threadId: 'conv-q', projectId: theirs.id, occurredAt: new Date('2026-11-19T10:00:00Z') } });
    const reply = msg({ conversationId: 'conv-p', subject: 'RE: Kick-off' });
    const unrelated = msg({ conversationId: 'conv-q', subject: 'Other' });
    const { graph } = scripted({ 'start:inbox': final('inbox', [reply, unrelated]) });
    await syncMailboxHandler(job(account.id), { graph });
    expect((await prisma.emailMessage.findFirstOrThrow({ where: { graphId: reply.id } })).projectId).toBe(latest.id);
    expect((await prisma.emailMessage.findFirstOrThrow({ where: { graphId: unrelated.id, userId: user.id } })).projectId).toBeNull();
  });
});

describe('Outlook flags, size and attachment names (web-mail release 2)', () => {
  const ymd = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);
  const att = (name: string, size: number, isInline: boolean) => ({ id: `A-${name}`, name, contentType: 'application/octet-stream', size, isInline, kind: 'file' as const });

  test('a new message keeps its flag, its non-inline attachment names and its size', async () => {
    const { account } = await mailbox();
    const m = msg({
      hasAttachments: true, flag: { status: 'flagged', due: { dateTime: '2026-11-27T00:00:00.0000000', timeZone: 'UTC' } },
      body: { contentType: 'text', content: 'x'.repeat(1000) },
    });
    const { graph } = scripted({ 'start:inbox': final('inbox', [m]) }, {
      async listAttachments() { return [att('RFP.pdf', 2000, false), att('logo.png', 300, true)]; },
    });
    await syncMailboxHandler(job(account.id), { graph });
    const row = await prisma.emailMessage.findFirstOrThrow({ where: { graphId: m.id } });
    expect(row).toMatchObject({ flagStatus: 'flagged', attachmentNames: ['RFP.pdf'], sizeBytes: 3300 });
    expect(ymd(row.flagDue)).toBe('2026-11-27');
  });

  test('a due date Graph sends in UTC is stored as the mailbox owner’s own day (Asia/Kolkata, east of UTC)', async () => {
    const { user, account } = await mailbox();
    await prisma.user.update({ where: { id: user.id }, data: { timezone: 'Asia/Kolkata' } });
    // 27 Nov at midnight in Kolkata is 26 Nov 18:30 UTC.
    const m = msg({ flag: { status: 'flagged', due: { dateTime: '2026-11-26T18:30:00.0000000', timeZone: 'UTC' } } });
    const { graph } = scripted({ 'start:inbox': final('inbox', [m]) });
    await syncMailboxHandler(job(account.id), { graph });
    expect(ymd((await prisma.emailMessage.findFirstOrThrow({ where: { graphId: m.id } })).flagDue)).toBe('2026-11-27');
  });

  test('a due date in a named zone, or in a zone the CRM cannot read, keeps its own day', async () => {
    const { user, account } = await mailbox();
    await prisma.user.update({ where: { id: user.id }, data: { timezone: 'Asia/Kolkata' } });
    const named = msg({ flag: { status: 'flagged', due: { dateTime: '2026-11-27T00:00:00.0000000', timeZone: 'Asia/Kolkata' } } });
    const windows = msg({ flag: { status: 'flagged', due: { dateTime: '2026-11-28T00:00:00.0000000', timeZone: 'India Standard Time' } } });
    const { graph } = scripted({ 'start:inbox': final('inbox', [named, windows]) });
    await syncMailboxHandler(job(account.id), { graph });
    expect(ymd((await prisma.emailMessage.findFirstOrThrow({ where: { graphId: named.id } })).flagDue)).toBe('2026-11-27');
    expect(ymd((await prisma.emailMessage.findFirstOrThrow({ where: { graphId: windows.id } })).flagDue)).toBe('2026-11-28');
  });

  test('a flag cleared in Outlook clears it on the stored row at the next sync; one set there shows too', async () => {
    const { user, account } = await mailbox();
    const cleared = msg();
    const set = msg({ flag: { status: 'flagged', due: { dateTime: '2026-12-01T00:00:00.0000000', timeZone: 'UTC' } } });
    const base = { userId: user.id, accountId: account.id, folder: 'inbox', status: 'received', source: 'sync', fromAddress: 'ana@acme.com', subject: 'Hello' };
    await prisma.emailMessage.create({ data: { ...base, graphId: cleared.id, flagStatus: 'flagged', flagDue: new Date('2026-11-27T00:00:00.000Z') } });
    await prisma.emailMessage.create({ data: { ...base, graphId: set.id } });
    const { graph } = scripted({ 'start:inbox': final('inbox', [cleared, set]) });
    await syncMailboxHandler(job(account.id), { graph });
    expect(await prisma.emailMessage.findFirstOrThrow({ where: { graphId: cleared.id } })).toMatchObject({ flagStatus: 'notFlagged', flagDue: null });
    const row = await prisma.emailMessage.findFirstOrThrow({ where: { graphId: set.id } });
    expect(row.flagStatus).toBe('flagged');
    expect(ymd(row.flagDue)).toBe('2026-12-01');
  });

  test('a message without attachments costs no attachment call', async () => {
    const { account } = await mailbox();
    let calls = 0;
    const m = msg({ body: { contentType: 'text', content: 'héllo' } });
    const { graph } = scripted({ 'start:inbox': final('inbox', [m]) }, { async listAttachments() { calls += 1; return []; } });
    await syncMailboxHandler(job(account.id), { graph });
    expect(calls).toBe(0);
    // UTF-8 bytes, not characters: é is two bytes.
    expect(await prisma.emailMessage.findFirstOrThrow({ where: { graphId: m.id } })).toMatchObject({ attachmentNames: [], sizeBytes: 6 });
  });

  test('a failed attachment list stores no names and the body size only; a nameless attachment adds its size but no name', async () => {
    const { account } = await mailbox();
    const failed = msg({ hasAttachments: true, body: { contentType: 'text', content: 'abc' } });
    const nameless = msg({ hasAttachments: true, body: { contentType: 'text', content: 'abcd' } });
    const { graph } = scripted({ 'start:inbox': final('inbox', [failed, nameless]) }, {
      async listAttachments(_account, graphId) {
        if (graphId === failed.id) throw new GraphError('graph_request_failed', 500);
        return [att('', 50, false), att('notes.txt', 10, false)];
      },
    });
    await syncMailboxHandler(job(account.id), { graph });
    expect(await prisma.emailMessage.findFirstOrThrow({ where: { graphId: failed.id } })).toMatchObject({ attachmentNames: [], sizeBytes: 3 });
    expect(await prisma.emailMessage.findFirstOrThrow({ where: { graphId: nameless.id } })).toMatchObject({ attachmentNames: ['notes.txt'], sizeBytes: 64 });
  });
});

describe('the CRM’s own drafts and their sends (web-mail release 3)', () => {
  test('the CRM draft read back from Outlook Drafts keeps its row; while queued it is left alone; the Sent Items copy claims the sent row (Review Focus 4)', async () => {
    const { user, account } = await mailbox();
    const draft = await prisma.emailMessage.create({
      data: {
        userId: user.id, accountId: account.id, folder: 'drafts', status: 'draft', source: 'crm', graphId: 'D1', fromAddress: ADDRESS,
        toAddresses: ['ana@acme.com'], subject: 'Proposal', bodyText: '', bodyHtml: '<p>Hi Ana</p>', leadId: acme.lead.id,
      },
    });
    const inDrafts = (over: Partial<GraphMessage> = {}) => msg({
      id: 'D1', isDraft: true, from: { name: 'Maya', address: ADDRESS }, to: ['ana@acme.com'], subject: 'Proposal', ...over,
    });
    const rows = () => prisma.emailMessage.findMany({ where: { userId: user.id } });

    // Read back while a draft: the same row, still a CRM draft in Drafts.
    await syncMailboxHandler(job(account.id), { graph: scripted({ 'start:drafts': final('drafts', [inDrafts()]) }).graph });
    expect((await rows()).map((r) => [r.id, r.folder, r.status, r.source])).toEqual([[draft.id, 'drafts', 'draft', 'crm']]);

    // Queued (Undo window or scheduled): whatever Outlook says, the row is not touched.
    await prisma.emailMessage.update({ where: { id: draft.id }, data: { status: 'queued', isRead: false } });
    const queued = await prisma.emailMessage.findUniqueOrThrow({ where: { id: draft.id } });
    const flagged = inDrafts({ flag: { status: 'flagged', due: null }, isRead: true });
    await syncMailboxHandler(job(account.id), { graph: scripted({ [`https://graph.microsoft.com/v1.0/delta/drafts/1`]: final('drafts', [flagged]) }).graph });
    expect(await prisma.emailMessage.findUniqueOrThrow({ where: { id: draft.id } })).toEqual(queued);
    expect(await rows()).toHaveLength(1);

    // Sent: the worker dropped the draft id; the Sent Items copy (a new id) claims the row, and Drafts reports D1 gone.
    const sentAt = new Date();
    await prisma.emailMessage.update({ where: { id: draft.id }, data: { status: 'sent', folder: 'sent', graphId: null, occurredAt: sentAt } });
    const copy = msg({
      id: 'S1', from: { name: 'Maya', address: ADDRESS }, to: ['ana@acme.com'], subject: 'Proposal', sentAt: sentAt.toISOString(), receivedAt: sentAt.toISOString(),
    });
    await prisma.emailAccount.update({ where: { id: account.id }, data: { syncState: {} } });
    await syncMailboxHandler(job(account.id), {
      graph: scripted({ 'start:sentitems': final('sentitems', [copy]), 'start:drafts': final('drafts', [], ['D1']) }).graph,
    });
    const after = await rows();
    expect(after.map((r) => [r.id, r.folder, r.status, r.source, r.graphId])).toEqual([[draft.id, 'sent', 'sent', 'crm', 'S1']]);
    expect(after[0]).toMatchObject({ threadId: copy.conversationId, messageId: copy.internetMessageId });
  });

  test('a CRM send with Bcc recipients only is claimed by its Sent Items copy too', async () => {
    const { user, account } = await mailbox();
    const sentAt = new Date();
    const row = await prisma.emailMessage.create({
      data: {
        userId: user.id, accountId: account.id, folder: 'sent', status: 'sent', source: 'crm', graphId: null, fromAddress: ADDRESS,
        toAddresses: [], bccAddresses: ['ana@acme.com'], subject: 'Proposal', bodyText: '', occurredAt: sentAt,
      },
    });
    const copy = msg({ id: 'S2', from: { name: 'Maya', address: ADDRESS }, to: [], bcc: ['ana@acme.com'], subject: 'Proposal', sentAt: sentAt.toISOString() });
    await syncMailboxHandler(job(account.id), { graph: scripted({ 'start:sentitems': final('sentitems', [copy]) }).graph });
    expect((await prisma.emailMessage.findMany({ where: { userId: user.id } })).map((r) => [r.id, r.graphId])).toEqual([[row.id, 'S2']]);
  });

  test('a draft made in Outlook and sent from the CRM: left alone while queued, kept if Drafts reports it removed while sending, and claimed by its Sent Items copy (fix round 1)', async () => {
    const { user, account } = await mailbox();
    const draft = await prisma.emailMessage.create({
      data: {
        userId: user.id, accountId: account.id, folder: 'drafts', status: 'queued', source: 'sync', graphId: 'OD1', fromAddress: ADDRESS,
        toAddresses: ['ana@acme.com'], subject: 'Proposal', bodyText: '', bodyHtml: '<p>Hi Ana</p>', leadId: acme.lead.id,
      },
    });
    const queued = await prisma.emailMessage.findUniqueOrThrow({ where: { id: draft.id } });
    const read = msg({ id: 'OD1', isDraft: true, from: { name: 'Maya', address: ADDRESS }, to: ['ana@acme.com'], subject: 'Proposal edited', flag: { status: 'flagged', due: null } });
    await syncMailboxHandler(job(account.id), { graph: scripted({ 'start:drafts': final('drafts', [read]) }).graph });
    expect(await prisma.emailMessage.findUniqueOrThrow({ where: { id: draft.id } })).toEqual(queued);

    // While it is being sent, Drafts reports it gone: the row stays (without the draft id), never deleted.
    await prisma.emailMessage.update({ where: { id: draft.id }, data: { status: 'sending' } });
    await prisma.emailAccount.update({ where: { id: account.id }, data: { syncState: {} } });
    await syncMailboxHandler(job(account.id), { graph: scripted({ 'start:drafts': final('drafts', [], ['OD1']) }).graph });
    expect(await prisma.emailMessage.findUniqueOrThrow({ where: { id: draft.id } })).toMatchObject({ status: 'sending', graphId: null });

    // Sent by the worker: the Sent Items copy claims the row (one row in Sent, not two).
    const sentAt = new Date();
    await prisma.emailMessage.update({ where: { id: draft.id }, data: { status: 'sent', folder: 'sent', occurredAt: sentAt } });
    const copy = msg({ id: 'OS1', from: { name: 'Maya', address: ADDRESS }, to: ['ana@acme.com'], subject: 'Proposal', sentAt: sentAt.toISOString() });
    await prisma.emailAccount.update({ where: { id: account.id }, data: { syncState: {} } });
    await syncMailboxHandler(job(account.id), { graph: scripted({ 'start:sentitems': final('sentitems', [copy]) }).graph });
    expect((await prisma.emailMessage.findMany({ where: { userId: user.id } })).map((r) => [r.id, r.folder, r.graphId])).toEqual([[draft.id, 'sent', 'OS1']]);
  });
});

describe('one copy per email (lead mail timeline)', () => {
  /** Stores `m` in `folder` as the backfill (search) or delta sync would. */
  async function store(box: Awaited<ReturnType<typeof mailbox>>, folder: string, m: GraphMessage, idSource: 'delta' | 'search') {
    const user = (await mailUser(prisma, box.user.id))!;
    return storeMessage(box.account, user, folder, m, { graph: scripted({}).graph }, await loadLeadMailRules(prisma), idSource);
  }
  const rowsOf = (userId: number, messageId = '<m1@x>') => prisma.emailMessage.findMany({ where: { userId, messageId } });

  test('stores a message seen by search and then by delta once, and takes the delta id', async () => {
    const box = await mailbox();
    await store(box, 'inbox', msg({ id: 'AAMk-search', internetMessageId: '<m1@x>' }), 'search');
    await store(box, 'inbox', msg({ id: 'AAkALg-delta', internetMessageId: '<m1@x>' }), 'delta');
    const rows = await rowsOf(box.user.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.graphId).toBe('AAkALg-delta');
  });

  test('a delta copy first and a search copy later stay one row with the delta id', async () => {
    const box = await mailbox();
    expect(await store(box, 'inbox', msg({ id: 'AAkALg-delta', internetMessageId: '<m1@x>' }), 'delta')).toBe('stored');
    expect(await store(box, 'inbox', msg({ id: 'AAMk-search', internetMessageId: '<m1@x>' }), 'search')).toBe('updated');
    const rows = await rowsOf(box.user.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.graphId).toBe('AAkALg-delta');
  });

  test('an email to yourself keeps its Sent and Inbox rows', async () => {
    const box = await mailbox();
    const own = { from: { name: 'Maya', address: ADDRESS }, to: [ADDRESS], cc: ['ana@acme.com'], internetMessageId: '<m1@x>' };
    await store(box, 'sent', msg({ id: 'AAkALg-sent', ...own }), 'delta');
    await store(box, 'inbox', msg({ id: 'AAkALg-inbox', ...own }), 'delta');
    // Both copies are from an own address, so both are stored as `sent`; the Sent Items copy and the Inbox copy stay apart.
    expect((await rowsOf(box.user.id)).map((r) => r.folder).sort()).toEqual(['inbox', 'sent']);
  });

  test('a removal by the delta id removes the row first stored by search', async () => {
    const box = await mailbox();
    await store(box, 'inbox', msg({ id: 'AAMk-search', internetMessageId: '<m1@x>' }), 'search');
    await store(box, 'inbox', msg({ id: 'AAkALg-delta', internetMessageId: '<m1@x>' }), 'delta');
    await syncMailboxHandler(job(box.account.id), { graph: scripted({ 'start:inbox': final('inbox', [], ['AAkALg-delta']) }).graph });
    expect(await rowsOf(box.user.id)).toHaveLength(0);
  });

  test('two users with the same message keep a row each', async () => {
    const maya = await mailbox();
    const other = await mailbox();
    await store(maya, 'inbox', msg({ id: 'AAkALg-maya', internetMessageId: '<m1@x>' }), 'delta');
    await store(other, 'inbox', msg({ id: 'AAkALg-other', internetMessageId: '<m1@x>' }), 'delta');
    expect(await rowsOf(maya.user.id)).toHaveLength(1);
    expect(await rowsOf(other.user.id)).toHaveLength(1);
  });

  test('a message without an internet message id is matched by Graph id only', async () => {
    const box = await mailbox();
    await store(box, 'inbox', msg({ id: 'AAMk-one', internetMessageId: null }), 'search');
    await store(box, 'inbox', msg({ id: 'AAkALg-two', internetMessageId: null }), 'delta');
    expect(await prisma.emailMessage.findMany({ where: { userId: box.user.id, messageId: null } })).toHaveLength(2);
  });
});
