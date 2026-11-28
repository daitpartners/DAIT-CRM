import type { EmailAccount, Job } from '@prisma/client';
import { prisma } from '../../db.js';
import { enqueue, errorMessage } from '../queue.js';
import { GraphError, deltaStartUrl, isAuthFailure, type GraphMessage, type MailFolder } from '../../graph/client.js';
import { isForeignKeyViolation, isUniqueViolation } from '../../prismaErrors.js';
import { mailUser, matchMail } from '../../mail/match.js';
import { inLeadConversation, isLeadMail, loadLeadMailRules, participantsOf, type LeadMailRules } from '../../mail/leadMail.js';
import { processEmailBody, storedColumns } from '../../mail/bodies.js';
import { incomingSide, sideWhere } from '../../mail/direction.js';
import { logLeadMail } from '../../mail/leadTimeline.js';
import { dateOnly, startOfDayIn, todayIn } from '../../leads/dates.js';
import type { AuthUser } from '../../plugins/auth.js';
import type { SyncMailboxPayload } from '../types.js';
import type { JobContext } from '../runner.js';

/** Graph folder → CRM folder, in the order they are read. */
export const FOLDERS: { graph: MailFolder; folder: string }[] = [
  { graph: 'inbox', folder: 'inbox' },
  { graph: 'sentitems', folder: 'sent' },
  { graph: 'drafts', folder: 'drafts' },
  { graph: 'archive', folder: 'archive' },
  { graph: 'deleteditems', folder: 'deleted' },
];
/** A new mailbox (or a folder whose delta link expired) starts this many days back (web-mail release 1: 12 months). */
export const INITIAL_DAYS = 365;
export const MAX_PAGES = 20;
export const BODY_MAX = 50_000;
/** A CRM-sent message and its Sent Items copy are this close in time (also how `logLeadMail` matches a colleague's copy). */
export const CLAIM_WINDOW_MS = 15 * 60_000;
/** A run that stopped at the page cap continues this soon. */
const MORE_AFTER_MS = 60_000;

type SyncState = Partial<Record<MailFolder, { link: string }>>;

/** A row the CRM is sending (web-mail release 3): only the CRM's send queue puts a row in these statuses. */
const isBeingSent = (row: { status: string }) => row.status === 'queued' || row.status === 'sending';

/** Subject without reply / forward prefixes ("Re:", "RE:", "Fw:", "Fwd:", "RV:"), for matching a sent copy. */
export function baseSubject(subject: string): string {
  let s = subject.trim();
  for (;;) {
    const next = s.replace(/^(re|fw|fwd|rv|res|aw|wg)\s*:\s*/i, '');
    if (next === s) return s.toLowerCase();
    s = next;
  }
}

const isOwn = (account: EmailAccount, address: string | undefined) =>
  !!address && [account.address, account.sendAs].some((a) => a?.toLowerCase() === address);

/**
 * Claims the CRM's own row for a Sent Items copy of a message it sent; true when one was claimed. Any source: a draft
 * made in Outlook and sent from the CRM (web-mail release 3) is a `sync` row. Only the CRM leaves a Sent row without a
 * Graph id (its send worker; a synced row removed in Outlook is deleted, never kept without one).
 */
async function claimCrmCopy(userId: number, m: GraphMessage): Promise<boolean> {
  const at = Date.parse(m.sentAt ?? m.receivedAt);
  const candidates = await prisma.emailMessage.findMany({
    where: {
      userId, graphId: null, status: 'sent',
      occurredAt: { gte: new Date(at - CLAIM_WINDOW_MS), lte: new Date(at + CLAIM_WINDOW_MS) },
    },
    orderBy: { occurredAt: 'asc' },
  });
  const subject = baseSubject(m.subject);
  // Any recipient in common (a draft sent from the CRM may have only Cc or Bcc recipients).
  const copyTo = [...m.to, ...m.cc, ...m.bcc];
  const recipients = (c: (typeof candidates)[number]) => [c.toAddresses, c.ccAddresses, c.bccAddresses].flatMap((list) => list as string[]);
  const hit = candidates.find((c) => baseSubject(c.subject) === subject && recipients(c).some((a) => copyTo.includes(a.toLowerCase())));
  if (!hit) return false;
  await prisma.emailMessage.update({ where: { id: hit.id }, data: { graphId: m.id, threadId: m.conversationId, messageId: m.internetMessageId } });
  return true;
}

/**
 * Release 3B: a message joining a conversation takes the project of the user's own latest tagged message in it (their
 * mailbox only: another user's mail never lends its tag); null when none carries one.
 */
async function inheritedProject(userId: number, threadId: string | null): Promise<number | null> {
  if (!threadId) return null;
  const tagged = await prisma.emailMessage.findFirst({
    where: { userId, threadId, projectId: { not: null } }, select: { projectId: true }, orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
  });
  return tagged?.projectId ?? null;
}

/**
 * Lead mail timeline: puts a stored lead email on its lead's timeline. A failure is logged with the id only and never
 * fails the sync (the one-time fill, or Log as activity, can add the line later).
 */
async function logOnLead(emailMessageId: number): Promise<void> {
  try {
    await logLeadMail(prisma, emailMessageId);
  } catch {
    console.warn(`sync_mailbox: email_message ${emailMessageId}: timeline line not written`);
  }
}

/** The message id and the reason only: the mail is private to its owner. */
const warnFallback = (emailMessageId: number, reason: string | undefined) =>
  console.warn(`sync_mailbox: email_message ${emailMessageId}: body fell back to plain text (${reason})`);

/** A message's body columns, worked out in the body worker (with one retry after a timeout or crash). */
async function bodyColumns(userId: number, m: GraphMessage, emailMessageId: number) {
  const result = await processEmailBody(m.body, BODY_MAX, { retryKey: `${userId}:${m.id}` });
  if (result.fellBack) warnFallback(emailMessageId, result.reason);
  return storedColumns(result);
}

const DUE_WALL = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?/;

const knownZone = (timeZone: string) => {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
};

/**
 * An Outlook flag's due date as the mailbox owner's own day (`YYYY-MM-DD`). Graph sends it in UTC (27 Nov set in
 * Asia/Kolkata arrives as `2026-11-26T18:30:00`), so the time is read in its zone and the day taken in `timezone`. A
 * zone the CRM cannot read (a Windows name such as "India Standard Time") keeps the day as Outlook wrote it.
 */
export function flagDueDay(due: GraphMessage['flag']['due'], timezone: string): string | null {
  const wall = due ? DUE_WALL.exec(due.dateTime) : null;
  if (!due || !wall) return null;
  const [, day, hh, mm, ss = '00'] = wall;
  if (!knownZone(due.timeZone)) return day!;
  const at = startOfDayIn(day!, due.timeZone).getTime() + ((Number(hh) * 60 + Number(mm)) * 60 + Number(ss)) * 1000;
  return Number.isFinite(at) ? todayIn(timezone, new Date(at)) : null;
}

/** The flag columns of a synced message. */
function flagColumns(m: GraphMessage, timezone: string) {
  const day = m.flag.status === 'flagged' ? flagDueDay(m.flag.due, timezone) : null;
  return { flagStatus: m.flag.status, flagDue: day ? dateOnly(day) : null };
}

/**
 * A message's attachment names (non-inline, nameless ones left out) and its size: the body's UTF-8 bytes plus every
 * attachment, inline ones included. Graph is asked only when the message has attachments; a failed list counts the
 * body alone.
 */
async function attachmentColumns(account: EmailAccount, m: GraphMessage, ctx: JobContext) {
  const list = m.hasAttachments ? await ctx.graph.listAttachments(account, m.id).catch(() => []) : [];
  return {
    attachmentNames: list.filter((a) => !a.isInline && a.name.trim() !== '').map((a) => a.name),
    sizeBytes: list.reduce((sum, a) => sum + a.size, Buffer.byteLength(m.body.content)),
  };
}

/**
 * The user's stored copy of `m` under another Graph id: the same internet message id and the same side (`mail/direction.ts`:
 * received, outbound in Sent Items, outbound elsewhere; an email to yourself keeps its Sent and Inbox rows). A message
 * without an internet message id matches nothing.
 */
async function sameEmail(userId: number, folder: string, outbound: boolean, m: GraphMessage) {
  const messageId = m.internetMessageId?.slice(0, 255);
  if (!messageId) return null;
  return prisma.emailMessage.findFirst({ where: { userId, messageId, ...sideWhere(incomingSide(outbound, folder)) }, orderBy: { id: 'asc' } });
}

/** What `storeMessage` did with a message. */
export type StoreResult = 'stored' | 'updated' | 'claimed' | 'skipped';

/**
 * Stores one synced message (web-mail release 1: lead mail only). A row already stored is updated whatever its
 * participants are now; a Sent Items copy of a CRM-sent message claims the CRM row; any other message is stored only
 * when it is lead mail (a participant is a lead/contact address or at a lead company's domain) or joins a
 * conversation where the user already keeps lead-linked mail. A skipped message writes and fetches nothing.
 * Web-mail release 3: a draft the CRM is sending (queued or sending, whatever its source) is left untouched.
 * Web-mail release 2: a new row keeps Outlook's flag (the due date as the owner's own day), its non-inline attachment
 * names and its size (body plus attachments); an existing row takes the flag along with the folder and read state, so
 * a flag set or cleared in Outlook shows on the next sync.
 * Lead mail timeline: search (the lead-mail backfill) gives regular Graph ids and delta sync immutable ones, so a
 * message not found by Graph id is matched by its internet message id and direction (`sameEmail`); delta's id then
 * replaces the stored one, so a later delta removal finds the row. A lead email stored here (or a lead draft that
 * Outlook sent) goes on the lead's timeline (`logLeadMail`); a claimed CRM row already has its line.
 */
export async function storeMessage(
  account: EmailAccount, user: AuthUser, folder: string, m: GraphMessage, ctx: JobContext, rules: LeadMailRules,
  idSource: 'delta' | 'search' = 'delta',
): Promise<StoreResult> {
  const outbound = m.isDraft || folder === 'sent' || folder === 'drafts' || isOwn(account, m.from?.address);
  const occurredAt = new Date(outbound ? (m.sentAt ?? m.receivedAt) : m.receivedAt);
  const byGraphId = await prisma.emailMessage.findUnique({ where: { userId_graphId: { userId: user.id, graphId: m.id } } });
  // A CRM row has no message id until it is claimed, so the claim comes before the match by message id.
  if (!byGraphId && outbound && !m.isDraft && (await claimCrmCopy(user.id, m))) return 'claimed';
  const existing = byGraphId ?? (await sameEmail(user.id, folder, outbound, m));
  if (existing) {
    // Web-mail release 3: a draft the CRM is sending (queued or sending; made in the CRM or in Outlook) stays exactly as
    // the CRM has it.
    if (isBeingSent(existing)) return 'skipped';
    // Links the user (or matching) set are kept; only Outlook's state follows. A draft sent from Outlook becomes Sent.
    const sentDraft = existing.status === 'draft' && !m.isDraft ? { status: outbound ? 'sent' : 'received', occurredAt } : {};
    // A row stored before bodies came as HTML takes the HTML (and the cleaner text) now that it is here anyway.
    const bodies = existing.bodyHtml === null && m.body.contentType === 'html' ? await bodyColumns(user.id, m, existing.id) : {};
    const flag = flagColumns(m, user.timezone);
    const data = { folder, isRead: outbound ? true : m.isRead, ...flag, ...sentDraft, ...bodies };
    let moved = false;
    if (idSource === 'delta' && existing.graphId !== m.id) {
      try {
        await prisma.emailMessage.update({ where: { id: existing.id }, data: { ...data, graphId: m.id } });
        moved = true;
      } catch (err) {
        // Another row took this id meanwhile (a concurrent run): this row keeps its id.
        if (!isUniqueViolation(err)) throw err;
      }
    }
    if (!moved) await prisma.emailMessage.update({ where: { id: existing.id }, data });
    // Lead mail timeline: a lead draft sent from Outlook is an email now, so it goes on the timeline.
    if ('status' in sentDraft && existing.leadId !== null) await logOnLead(existing.id);
    return 'updated';
  }
  const participants = participantsOf({ from: m.from?.address ?? null, to: m.to, cc: m.cc, bcc: m.bcc });
  if (!isLeadMail(rules, participants) && !(await inLeadConversation(prisma, user.id, m.conversationId))) return 'skipped';

  const links = await matchMail(prisma, user, {
    threadId: m.conversationId,
    // Inbound To counts too (a lead written to alongside the user); own and colleague addresses are dropped by matchMail.
    counterparts: outbound ? [...m.to, ...m.cc, ...m.bcc] : [...(m.from ? [m.from.address] : []), ...m.cc, ...m.to],
    ownAddress: account.address,
    // The person in it (sender, then To, then Cc) takes their own lead over a conversation stored on the company's.
    message: { from: m.from?.address ?? '', to: m.to, cc: m.cc },
  });
  const threadId = m.conversationId?.slice(0, 255) ?? null;
  const attachments = await attachmentColumns(account, m, ctx);
  const projectId = await inheritedProject(user.id, threadId);
  // In a worker thread with a time limit: no email can hold up the sync (or the jobs that share its process).
  const result = await processEmailBody(m.body, BODY_MAX, { retryKey: `${user.id}:${m.id}` });
  const { bodyHtml, bodyText } = storedColumns(result);
  const store = (linked: typeof links) => prisma.emailMessage.create({
    data: {
      userId: user.id, accountId: account.id, graphId: m.id, source: 'sync', folder,
      status: m.isDraft ? 'draft' : outbound ? 'sent' : 'received',
      fromAddress: m.from?.address ?? '', fromName: m.from?.name ? m.from.name.slice(0, 255) : null,
      toAddresses: m.to, ccAddresses: m.cc, bccAddresses: m.bcc, subject: m.subject.slice(0, 500), bodyText, bodyHtml,
      messageId: m.internetMessageId?.slice(0, 255) ?? null, threadId,
      isRead: outbound ? true : m.isRead, occurredAt,
      ...attachments, ...flagColumns(m, user.timezone), projectId, ...linked,
    },
  });
  try {
    let row;
    try {
      row = await store(links);
    } catch (err) {
      // The matched lead, contact or company was deleted between the match and now: the message is stored unlinked.
      if (!isForeignKeyViolation(err)) throw err;
      row = await store({ ...links, leadId: null, contactId: null, companyId: null });
    }
    if (result.fellBack) warnFallback(row.id, result.reason);
    // Lead mail timeline: once the row is stored (a copy another mailbox already logged adds nothing).
    if (row.leadId !== null) await logOnLead(row.id);
  } catch (err) {
    if (!isUniqueViolation(err)) throw err; // a concurrent run stored it first: stored all the same (and it logs it)
  }
  return 'stored';
}

/**
 * Removals are applied after every folder was read, and only to a row still in the folder that removed it, so a
 * message moved between synced folders keeps its row (immutable ids). A synced row goes; a CRM-sent one stays.
 */
async function applyRemovals(userId: number, removed: { graphId: string; folder: string }[]): Promise<void> {
  for (const r of removed) {
    const row = await prisma.emailMessage.findUnique({ where: { userId_graphId: { userId, graphId: r.graphId } } });
    if (!row || row.folder !== r.folder) continue;
    // A CRM row, or a draft the CRM is sending (made in Outlook): kept, without its Graph id (a queued send then fails draft_gone).
    if (row.source === 'crm' || isBeingSent(row)) await prisma.emailMessage.update({ where: { id: row.id }, data: { graphId: null } });
    else await prisma.emailMessage.delete({ where: { id: row.id } });
  }
}

/**
 * Reads one folder from `link` (else a delta query from `since`) for at most MAX_PAGES pages. Returns the link to
 * continue from, the removals seen, and whether pages remain. An expired delta link (410) restarts the folder once.
 */
async function readFolder(
  account: EmailAccount, user: AuthUser, f: { graph: MailFolder; folder: string }, link: string | undefined, since: Date, ctx: JobContext,
  rules: LeadMailRules,
): Promise<{ link: string | null; removed: { graphId: string; folder: string }[]; more: boolean }> {
  let url = link ?? deltaStartUrl(f.graph, since);
  let restarted = !link;
  const removed: { graphId: string; folder: string }[] = [];
  for (let pages = 0; pages < MAX_PAGES; pages++) {
    let page;
    try {
      page = await ctx.graph.deltaPage(account, url);
    } catch (err) {
      if (err instanceof GraphError && err.status === 410 && !restarted) {
        restarted = true;
        removed.length = 0;
        url = deltaStartUrl(f.graph, since);
        pages = -1;
        continue;
      }
      throw err;
    }
    for (const m of page.messages) await storeMessage(account, user, f.folder, m, ctx, rules, 'delta');
    for (const graphId of page.removed) removed.push({ graphId, folder: f.folder });
    if (!page.nextLink) return { link: page.deltaLink ?? url, removed, more: false };
    url = page.nextLink;
  }
  return { link: url, removed, more: true };
}

/**
 * Reads new mail from a personal mailbox (release 2B-2; web-mail release 1: lead mail only; 12 months; five folders,
 * Deleted Items included): each folder continues from its stored delta link, or starts INITIAL_DAYS (365) back; only
 * lead mail is stored (`storeMessage`), with the rules loaded once per run; at most MAX_PAGES pages per folder per run
 * (the rest a minute later). A revoked token puts the mailbox
 * in `error`; a folder that fails is skipped (noted in `lastError`) and read again next run; the run fails only when
 * every folder does.
 */
export async function syncMailboxHandler(job: Job, ctx: JobContext): Promise<void> {
  const { accountId } = job.payload as unknown as SyncMailboxPayload;
  const account = await prisma.emailAccount.findUnique({ where: { id: accountId } });
  if (!account || account.kind !== 'personal' || account.status !== 'connected' || !account.syncMail || account.userId === null) return;
  const user = await mailUser(prisma, account.userId);
  if (!user) return;

  const state: SyncState = { ...(account.syncState as SyncState) };
  const since = new Date(Date.now() - INITIAL_DAYS * 86_400_000);
  const rules = await loadLeadMailRules(prisma);
  const removed: { graphId: string; folder: string }[] = [];
  const failures: { folder: MailFolder; err: unknown }[] = [];
  let more = false;
  try {
    for (const f of FOLDERS) {
      // A folder's new link and removals count only once the folder is read to a stopping point; a folder that fails
      // keeps its old link, so the same changes (removals included) are read again next time. Storing is idempotent.
      try {
        const done = await readFolder(account, user, f, state[f.graph]?.link, since, ctx, rules);
        if (done.link) state[f.graph] = { link: done.link };
        else delete state[f.graph];
        removed.push(...done.removed);
        more ||= done.more;
      } catch (err) {
        if (isAuthFailure(err)) throw err;
        failures.push({ folder: f.graph, err });
      }
    }
    if (failures.length === FOLDERS.length) throw failures[0]!.err;
    await applyRemovals(user.id, removed);
    await prisma.emailAccount.update({ where: { id: account.id }, data: { syncState: state } });
  } catch (err) {
    if (isAuthFailure(err)) {
      // Only the connection this run used: a mailbox disconnected or reconnected meanwhile keeps its new state.
      await prisma.emailAccount.updateMany({
        where: { id: account.id, status: 'connected', refreshTokenEnc: account.refreshTokenEnc },
        data: { status: 'error', lastError: errorMessage(err) },
      });
      return;
    }
    throw err;
  }
  const lastError = failures.length ? errorMessage(failures.map((x) => `${x.folder}: ${errorMessage(x.err)}`).join('; ')) : null;
  // Only the current owner's mail: rows a previous owner synced stay theirs (and out of this count).
  const messageCount = await prisma.emailMessage.count({ where: { accountId: account.id, userId: user.id } });
  await prisma.emailAccount.update({ where: { id: account.id }, data: { lastSyncAt: new Date(), messageCount, lastError } });
  if (more) await enqueue(prisma, 'sync_mailbox', { accountId: account.id }, { runAt: new Date(Date.now() + MORE_AFTER_MS), maxAttempts: 1 });
}
