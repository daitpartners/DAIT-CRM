import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Link } from 'react-router-dom';
import { isClosedStatus } from '@dait-crm/shared';
import { ApiError } from '../../api/client';
import { useApplyTemplateFiles, useCreateDraft, useDiscardDraft, useDraftFile, type DraftFileView, type DraftView } from '../../api/drafts';
import type { LeadFull } from '../../api/leads';
import { useMailboxes } from '../../api/mailboxes';
import { useSignature } from '../../api/signature';
import { useContacts } from '../../api/contacts';
import { useCompanyProjects, type ProjectRow } from '../../api/projects';
import { useUsers } from '../../api/queries';
import { useTemplateFiles, useTemplates } from '../../api/templates';
import { useCurrentUser } from '../../api/useCurrentUser';
import { AttachmentChips } from '../../components/AttachmentChips';
import { MessageEditor, type MessageValue } from '../../components/MessageEditor';
import { SendButton } from '../../components/send/SendButton';
import { useSendFlow } from '../../components/send/useSendFlow';
import { useToast } from '../../components/Toast';
import { errorText } from '../../i18n/labels';
import { useT } from '../../i18n/useT';
import { fillTemplate, fillTemplateHtml } from '../../lib/mergeFields';
import { editorText, textToEditorHtml, toEditorHtml, toSendHtml } from '../../lib/richText';

/**
 * The prototype's intro email (TPL.intro) per outreach language. Not run through t(): it follows the lead's language,
 * not the screen language.
 */
const INTRO: Record<'en' | 'es', (first: string, company: string, me: string) => { subject: string; body: string }> = {
  en: (first, company, me) => ({
    subject: 'Intro call this week?',
    body: `Hi ${first},\n\nThanks for getting in touch with DAIT Partners. I'd love to hear more about what you're working on at ${company}. Would a 30-minute call this week suit you?\n\nBest regards,\n${me}`,
  }),
  es: (first, company, me) => ({
    subject: '¿Una llamada esta semana?',
    body: `Hola ${first}:\n\nGracias por ponerse en contacto con DAIT Partners. Me encantaría saber más sobre lo que están haciendo en ${company}. ¿Le vendría bien una llamada de 30 minutos esta semana?\n\nSaludos cordiales,\n${me}`,
  }),
};

/** Id of the Subject field: "Focus on email" and the topbar Email button put the cursor here. */
export const EMAIL_SUBJECT_ID = 'em-subject';

const EMAIL_RE = /^[^@\s,;<>]+@[^@\s,;<>]+\.[^@\s,;<>]{2,}$/;

type Person = { email: string; name: string; sub: string };

/** Fields the form marks when they are empty. */
type EmailField = 'to' | 'subject' | 'body';
const FIELD_ID: Record<EmailField, string> = { to: 'em-to', subject: EMAIL_SUBJECT_ID, body: 'em-body' };

/**
 * The draft in the user's Outlook the next Send uses: made at the first Send (or given back by Undo). `synced`: its
 * files are the form's (a template picked since, or never applied, is copied on at Send); `fileIds`: the files on it,
 * all a template's (the lead page attaches nothing else); `made`: made at a Send that was refused (nothing sent), so
 * leaving the lead page discards it, as the composer discards a draft never used. A draft Undo gave back stays in Drafts.
 */
type HeldDraft = { id: number; synced: boolean; fileIds: string[]; made: boolean };

/** The text a formatted message shows (what "Enter a message" checks). */
function textOf(html: string): string {
  const tpl = document.createElement('template');
  tpl.innerHTML = html;
  return editorText(tpl.content);
}

/**
 * `base` with the user's signature under it (as the Email screen starts a new message: an empty line, then the
 * signature), unless `sig` is null (none, or Add automatically off) or `base` already has it (a template that carries
 * the signature, or the CRM's own signature block).
 */
function withSignature(base: MessageValue, sig: string | null): MessageValue {
  if (!sig) return base;
  const html = base.html ?? textToEditorHtml(base.text);
  const sigText = textOf(sig).replace(/\s+/g, ' ').trim();
  const has = html.includes('dait-sig') || (sigText !== '' && textOf(html).replace(/\s+/g, ' ').includes(sigText));
  if (has) return base;
  const out = `${html}<p><br></p><div class="dait-sig">${sig}</div>`;
  return { text: textOf(out), html: out };
}

/**
 * The prototype's Email panel (views-lead-detail.js `data-cpanel="email"`, laid out by views-leads2.js):
 * To | Cc stakeholders, Project | Template, Subject, Message, Send ▾.
 * Project (release 3B): offered once the company is a client, defaulting to the project from this lead. A project's
 * stakeholders (with an email, not the To address) are added to Cc; switching removes the previous project's and keeps
 * the addresses the user added by hand.
 * Web-mail release 3 (plan decision 12): the form keeps its layout and sends through the one send path. Send makes a
 * draft with the lead (and project) in the user's Outlook, copies on the template files kept, and hands it to the send
 * flow: the "Set the next follow-up" box for an open lead, then the Undo toast; Send ▾ offers Schedule send. Undo fills
 * the form again from the draft, and the next Send uses that draft.
 */
export function EmailForm({ lead, disabled, opens = 0 }: { lead: LeadFull; disabled?: boolean; opens?: number }) {
  const t = useT();
  const toast = useToast();
  const me = useCurrentUser();
  const company = lead.company?.name ?? lead.companyName;
  const first = lead.contact?.firstName || company;
  const [to, setTo] = useState(lead.contact?.email ?? '');
  // The page's Email button (owner, 1 Dec 2026): an emptied To gets the lead's email back; a typed address stays.
  useEffect(() => {
    if (opens > 0 && lead.contact?.email) setTo((cur) => (cur.trim() ? cur : lead.contact!.email!));
  }, [opens]);
  // The intro is written in the lead's outreach language, whatever the user's screen language.
  const leadLang = lead.outreachLanguage ?? 'en';
  const opening = INTRO[leadLang](first, company, me.name);
  const [subject, setSubject] = useState(opening.subject);
  const [body, setBody] = useState<MessageValue>({ text: opening.body, html: null });
  const [cc, setCc] = useState<string[]>([]);
  const { data: companyProjects } = useCompanyProjects(lead.companyId ?? NaN, lead.companyId !== null);
  const isClient = companyProjects?.isClient ?? lead.company?.isClient ?? false;
  const projects = isClient ? companyProjects?.items ?? [] : [];
  const [projectId, setProjectId] = useState<number | undefined>(undefined);
  // The addresses the current project put in Cc (and the user did not already have): the ones a switch removes.
  const projectAdded = useRef<string[]>([]);
  const lc = (e: string) => e.toLowerCase();

  /** Swaps the previous project's stakeholders in Cc for `next`'s, keeping everything else. */
  function applyProject(next: ProjectRow | undefined, base: string[] = cc, toAddr: string = to) {
    const gone = new Set(projectAdded.current.map(lc));
    const kept = base.filter((e) => !gone.has(lc(e)));
    const have = new Set(kept.map(lc));
    const added: string[] = [];
    for (const s of next?.stakeholders ?? []) {
      if (!s.email || lc(s.email) === lc(toAddr.trim()) || have.has(lc(s.email))) continue;
      have.add(lc(s.email));
      added.push(s.email.toLowerCase());
    }
    projectAdded.current = added;
    setProjectId(next?.id);
    setCc([...kept, ...added]);
  }

  // On first load: the project from this lead, its stakeholders ticked.
  const defaulted = useRef(false);
  useEffect(() => {
    if (defaulted.current || !companyProjects) return;
    defaulted.current = true;
    const own = projects.find((p) => p.lead?.id === lead.id);
    if (own) applyProject(own);
  }, [companyProjects]);
  const { data: mailboxes } = useMailboxes();
  // Release 2B-1: sending goes through your own connected mailbox.
  const noMailbox = mailboxes !== undefined && mailboxes.mine?.status !== 'connected';
  const { data: allTemplates } = useTemplates();
  // Templates in the lead's language first (stable otherwise: the API already orders by the user's language).
  const templates = useMemo(
    () => (allTemplates ? [...allTemplates].sort((a, b) => Number(b.language === leadLang) - Number(a.language === leadLang)) : undefined),
    [allTemplates, leadLang],
  );
  const [templateId, setTemplateId] = useState('');
  const intro = useMemo(() => ({ subject, body }), []);
  // The template's pictures (shown in the message) and attachments (listed under it; the sender may remove them).
  const files = useTemplateFiles();
  // The signature goes under the message when Add automatically is on (spec: inserted on new and reply), shown so the
  // sender sees and can edit it: on the intro once it loads, and on each template (or the intro again) picked.
  const { data: signature } = useSignature();
  const sig = signature?.auto && signature.html ? signature.html : null;
  const signed = (v: MessageValue) => withSignature(v, sig);
  useEffect(() => {
    if (sig && body === intro.body) setBody(signed(intro.body));
  }, [sig]);

  // Review #12: fields the user must fix are marked (red border, message, aria-invalid), not only named in a toast.
  const [bad, setBad] = useState<Partial<Record<EmailField, string>>>({});
  const fieldMsg = (f: EmailField) =>
    f === 'to' ? t('Enter who the email goes to') : f === 'subject' ? t('Enter a subject') : t('Enter a message');
  const clearBad = (f: EmailField) => setBad((b) => (b[f] ? { ...b, [f]: undefined } : b));
  const markBad = (fields: EmailField[]) => {
    if (!fields.length) return;
    setBad(Object.fromEntries(fields.map((f) => [f, fieldMsg(f)])));
    document.getElementById(FIELD_ID[fields[0]!])?.focus();
  };
  const invalid = (f: EmailField) =>
    bad[f] ? { 'aria-invalid': true as const, 'aria-describedby': `${FIELD_ID[f]}-err` } : {};
  const errLine = (f: EmailField) =>
    bad[f] ? (
      <div id={`${FIELD_ID[f]}-err`} className="err-msg" role="alert">
        {bad[f]}
      </div>
    ) : null;

  // The draft the next Send uses, and (after an Undo) the attachments already on it, listed instead of the template's.
  const held = useRef<HeldDraft | null>(null);
  const [heldId, setHeldId] = useState<number | null>(null);
  const [kept, setKept] = useState<DraftFileView[] | null>(null);
  const createDraft = useCreateDraft();
  const applyFiles = useApplyTemplateFiles(heldId);
  const draftFile = useDraftFile(heldId);
  /** The template chosen when the last send went: the Template list shows it again after an Undo. */
  const sentTemplate = useRef('');

  /** A template's files change: the held draft takes them at the next Send, and its own list goes. */
  function filesChanged() {
    if (held.current) held.current.synced = false;
    setKept(null);
  }

  /**
   * Picking a template fills Subject and Message with the merge fields applied; "— blank —" restores the intro. A
   * formatted template (an .oft with its HTML) fills the message formatted, its merge values HTML-escaped, with its
   * inline pictures; its attachments are listed under the message.
   */
  async function pickTemplate(id: string) {
    setTemplateId(id);
    filesChanged();
    const tpl = templates?.find((x) => String(x.id) === id);
    if (!tpl) {
      files.clear();
      setSubject(intro.subject);
      setBody(signed(intro.body));
      return;
    }
    const ctx = { firstName: first, company, me: me.name, leadNumber: lead.number };
    setSubject(fillTemplate(tpl.subject, ctx));
    const html = await files.apply(tpl, tpl.bodyHtml ? fillTemplateHtml(tpl.bodyHtml, ctx) : null);
    // Another template was picked while this one's pictures loaded.
    if (html === undefined) return;
    setBody(signed({ text: fillTemplate(tpl.body, ctx), html }));
  }

  /** The message as it is sent: the template's pictures and those an Undo gave back as the draft's cid: pictures. */
  function sendHtml(): string {
    const html = files.send(body.html).bodyHtml;
    return toSendHtml(html ?? textToEditorHtml(body.text));
  }

  /** The held draft, made now when there is none, with the template files the form keeps copied onto it. */
  async function draftForSend(): Promise<number> {
    if (!held.current) {
      const v = await createDraft.mutateAsync({ kind: 'new', leadId: lead.id, ...(projectId ? { projectId } : {}) });
      held.current = { id: v.id, synced: false, fileIds: v.files.map((f) => f.id), made: true };
      setHeldId(v.id);
    }
    const d = held.current;
    if (!d.synced) {
      const { templateId: tplId, attachmentIds } = files.send(null);
      const tpl = tplId ? templates?.find((x) => x.id === tplId) : undefined;
      if (tpl && tpl.attachments.length) {
        d.fileIds = (await applyFiles.mutateAsync({ draftId: d.id, templateId: tpl.id, attachmentIds })).map((f) => f.id);
      } else {
        for (const fileId of d.fileIds) await draftFile.remove(fileId, d.id);
        d.fileIds = [];
      }
      d.synced = true;
    }
    return d.id;
  }

  /** Back to a fresh form: the lead's email in To, the intro text again, Cc from the chosen project, no template. */
  function resetForm() {
    held.current = null;
    setHeldId(null);
    setKept(null);
    setTo(lead.contact?.email ?? '');
    projectAdded.current = [];
    applyProject(projects.find((p) => p.id === projectId), [], '');
    setTemplateId('');
    files.clear();
    setSubject(intro.subject);
    setBody(signed(intro.body));
  }

  /** Undo gave the draft back: the form shows it again, and the next Send uses it. */
  function refill(d: DraftView) {
    held.current = { id: d.id, synced: true, fileIds: d.files.map((f) => f.id), made: false };
    setHeldId(d.id);
    setKept(d.files.filter((f) => !f.inline));
    files.clear();
    setTemplateId(sentTemplate.current);
    const toAddr = d.to[0]?.address ?? '';
    setTo(toAddr);
    const ccs = d.cc.map((r) => r.address);
    const project = projects.find((p) => p.id === d.projectId);
    const stakeholders = new Set((project?.stakeholders ?? []).flatMap((s) => (s.email ? [lc(s.email)] : [])));
    projectAdded.current = ccs.filter((e) => stakeholders.has(lc(e)));
    setProjectId(d.projectId ?? undefined);
    setCc(ccs);
    setSubject(d.subject);
    setBody({ text: textOf(d.bodyHtml), html: toEditorHtml(d.bodyHtml, d.files) });
    setBad({});
  }

  const flow = useSendFlow({
    draftId: draftForSend,
    fields: () => ({ to: [to.trim()], cc, bcc: [], subject, bodyHtml: sendHtml(), leadId: lead.id, projectId: projectId ?? null }),
    lead: { id: lead.id, number: lead.number, company, status: lead.status, open: !lead.archivedAt && !isClosedStatus(lead.status) },
    who: lead.contact?.name || to.trim(),
    subject,
    onSent: () => {
      sentTemplate.current = templateId;
      resetForm();
    },
    onUndone: refill,
  });

  // Leaving the lead page with a draft made at a refused Send (nothing sent): it is discarded from the user's Outlook,
  // best-effort. Not while a send is out (it may still go), and deferred a tick so the development double mount does
  // not count as leaving.
  const discardDraft = useDiscardDraft();
  const leaving = useRef({ discard: discardDraft.mutate, busy: flow.busy });
  leaving.current = { discard: discardDraft.mutate, busy: flow.busy };
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      setTimeout(() => {
        const d = held.current;
        if (mounted.current || !d?.made || leaving.current.busy) return;
        held.current = null;
        leaving.current.discard(d.id);
      }, 0);
    };
  }, []);

  /** Send now or at `at`: the empty fields are marked instead. */
  function go(at: Date | null) {
    if (noMailbox || flow.busy) return;
    const empty = (['to', 'subject', 'body'] as const).filter((f) => !{ to, subject, body: body.text }[f].trim());
    if (empty.length) return markBad(empty);
    setBad({});
    if (at) flow.schedule(at);
    else flow.send();
  }

  async function removeKept(file: DraftFileView) {
    try {
      await draftFile.remove(file.id, held.current?.id);
      if (held.current) held.current.fileIds = held.current.fileIds.filter((id) => id !== file.id);
      setKept((list) => list?.filter((f) => f.id !== file.id) ?? null);
    } catch (err) {
      toast(errorText(t, err instanceof ApiError ? err.code : 'try_again', {}, { context: 'draft' }), 'warn');
    }
  }

  const chips = kept
    ? kept.map((f) => ({ key: f.id, name: f.name, size: f.size }))
    : files.attachments.map((a) => ({ key: String(a.id), name: a.name, size: a.size }));

  return (
    <form
      className="email-form"
      aria-label={t('Email')}
      noValidate
      // Sending is the Send button's alone (no submit button: Enter in a field, or in Schedule send's time, sends nothing).
      onSubmit={(e) => e.preventDefault()}
    >
      <div className="grid2">
        <div>
          <label className="lbl" htmlFor="em-to">
            {t('To')}
          </label>
          <input
            id="em-to"
            className={bad.to ? 'in err' : 'in'}
            type="email"
            value={to}
            disabled={disabled}
            placeholder={lead.contact?.email ? '' : t('No email on file – add a contact')}
            {...invalid('to')}
            onChange={(e) => {
              setTo(e.target.value);
              clearBad('to');
            }}
          />
          {errLine('to')}
        </div>
        <CcField lead={lead} to={to} disabled={disabled} picked={cc} setPicked={setCc} />
        <div>
          <label className="lbl" htmlFor="em-project">
            {t('Project')}
          </label>
          <select
            id="em-project"
            className="in"
            disabled={disabled || !isClient}
            value={projectId ?? ''}
            onChange={(e) => applyProject(projects.find((p) => p.id === Number(e.target.value)))}
          >
            <option value="">{isClient ? (projects.length ? t('— no project —') : t('no projects yet')) : t('available once the lead is Won')}</option>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>{`${p.number} · ${p.name}`}</option>
            ))}
          </select>
        </div>
        <div>
          <label className="lbl" htmlFor="em-tpl">
            {t('Template')}
          </label>
          <select id="em-tpl" className="in" disabled={disabled} value={templateId} onChange={(e) => void pickTemplate(e.target.value)}>
            <option value="">{t('— blank —')}</option>
            {(templates ?? []).map((x) => (
              <option key={x.id} value={String(x.id)}>
                {x.name}
                {x.sourceType === 'oft' ? ' · .oft' : ''}
                {x.language !== leadLang ? ` (${x.language.toUpperCase()})` : ''}
              </option>
            ))}
          </select>
        </div>
        <div className="span2">
          <label className="lbl" htmlFor={EMAIL_SUBJECT_ID}>
            {t('Subject')}
          </label>
          <input
            id={EMAIL_SUBJECT_ID}
            className={bad.subject ? 'in err' : 'in'}
            value={subject}
            disabled={disabled}
            {...invalid('subject')}
            onChange={(e) => {
              setSubject(e.target.value);
              clearBad('subject');
            }}
          />
          {errLine('subject')}
        </div>
        <div className="span2">
          <label className="lbl" htmlFor="em-body">
            {t('Message')}
          </label>
          <MessageEditor
            id="em-body"
            label={t('Message')}
            rows={7}
            value={body}
            disabled={disabled}
            invalid={!!bad.body}
            aria={invalid('body')}
            onChange={(v) => {
              setBody(v);
              clearBad('body');
            }}
          />
          <AttachmentChips
            files={chips}
            disabled={disabled || flow.busy}
            onRemove={(key) => {
              const file = kept?.find((f) => f.id === key);
              if (file) void removeKept(file);
              else {
                filesChanged();
                files.remove(Number(key));
              }
            }}
          />
          {errLine('body')}
        </div>
      </div>
      {noMailbox ? (
        <div className="note warn">
          {t('Connect your Microsoft 365 mailbox in Settings to send email from the CRM.')}{' '}
          <Link to="/settings/connections">{t('Open Settings')}</Link>
        </div>
      ) : null}
      <div className="email-foot">
        <div className="grow" />
        <SendButton options="menu" onSend={() => go(null)} onSchedule={(at) => go(at)} disabled={disabled || noMailbox || flow.busy} />
      </div>
      {flow.dialog}
    </form>
  );
}

/**
 * Cc stakeholders (prototype `.ccbox`): a pick-list of the company's contacts with an email and the DAIT users,
 * plus any typed full address; chosen addresses show as removable chips.
 */
function CcField({ lead, to, disabled, picked, setPicked }: {
  lead: LeadFull; to: string; disabled?: boolean; picked: string[]; setPicked: (v: string[]) => void;
}) {
  const t = useT();
  const toast = useToast();
  const me = useCurrentUser();
  const listId = useId();
  const contacts = useContacts({ companyId: lead.companyId ?? undefined, page: 1, pageSize: 100, sort: 'lastName' }, lead.companyId !== null);
  const { data: users } = useUsers();
  const [text, setText] = useState('');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const blurTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(blurTimer.current), []);

  const people = useMemo<Person[]>(
    () => [
      ...(contacts.data?.items ?? [])
        .filter((c) => c.businessEmail)
        .map((c) => ({ email: c.businessEmail!, name: `${c.firstName} ${c.lastName}`.trim(), sub: c.designation ?? '' })),
      ...(users ?? [])
        .filter((u) => u.isActive && u.id !== me.id)
        .map((u) => ({ email: u.email, name: u.name, sub: '' })),
    ],
    [contacts.data, users, me.id],
  );
  const has = (e: string) => picked.some((x) => x.toLowerCase() === e.toLowerCase());
  const q = text.trim().toLowerCase();
  const shown = people.filter(
    (p) => !has(p.email) && p.email.toLowerCase() !== to.trim().toLowerCase() && (!q || `${p.name} ${p.email} ${p.sub}`.toLowerCase().includes(q)),
  );
  const nameOf = (e: string) => people.find((p) => p.email.toLowerCase() === e.toLowerCase())?.name ?? e;

  function add(e: string) {
    if (!e || has(e)) return;
    setPicked([...picked, e]);
    setText('');
    setActive(0);
  }

  function onKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      // A closed list opens on the first person; an open one moves down.
      if (!open) {
        setOpen(true);
        setActive(0);
      } else setActive((a) => Math.max(0, Math.min(shown.length - 1, a + 1)));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActive((a) => Math.max(0, a - 1));
    } else if (e.key === 'Enter' || e.key === ',' || e.key === ';') {
      const v = text.trim();
      if (e.key !== 'Enter' && !v) return;
      e.preventDefault();
      if (EMAIL_RE.test(v)) add(v);
      else if (open && shown[active]) add(shown[active]!.email);
      else if (v) toast(t('Enter a full email address, e.g. name@company.com'), 'warn');
    } else if (e.key === 'Backspace' && !text && picked.length) {
      setPicked(picked.slice(0, -1));
    } else if (e.key === 'Escape') setOpen(false);
  }

  return (
    <div>
      <label className="lbl" htmlFor="em-cc">
        {t('Cc stakeholders')}
      </label>
      <div className="ccbox">
        <div className="ccfield">
          {picked.map((e) => (
            <span key={e} className="cchip" title={e}>
              {nameOf(e)}
              <button type="button" aria-label={t('Remove {name}', { name: nameOf(e) })} disabled={disabled} onClick={() => setPicked(picked.filter((x) => x !== e))}>
                ✕
              </button>
            </span>
          ))}
          <input
            id="em-cc"
            type="text"
            role="combobox"
            aria-expanded={open}
            aria-autocomplete="list"
            aria-controls={listId}
            autoComplete="off"
            disabled={disabled}
            value={text}
            placeholder={picked.length ? t('Add another…') : t('Choose people or type an email…')}
            onFocus={() => setOpen(true)}
            aria-activedescendant={open && shown[active] ? `${listId}-${active}` : undefined}
            onBlur={() => {
              blurTimer.current = setTimeout(() => setOpen(false), 140);
            }}
            onChange={(e) => {
              setText(e.target.value);
              setOpen(true);
              setActive(0);
            }}
            onKeyDown={onKeyDown}
          />
        </div>
        <ul className="combo-list" id={listId} role="listbox" hidden={!open || shown.length === 0}>
          {shown.map((p, i) => (
            <li
              key={p.email}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={i === active}
              className={i === active ? 'on' : undefined}
              onMouseDown={(e) => {
                e.preventDefault();
                add(p.email);
              }}
            >
              {p.name} <span className="dim">· {p.sub ? `${p.sub} · ` : ''}{p.email}</span>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
