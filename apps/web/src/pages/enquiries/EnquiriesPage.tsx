import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import type { EnquiryDetail, EnquiryShownStatus, EnquiryTab } from '@dait-crm/shared';
import { ApiError } from '../../api/client';
import { useCompanies } from '../../api/companies';
import { useEnquiries, useEnquiry, useMarkEnquirySpam, useResolveEnquiry } from '../../api/enquiries';
import { useCurrentUser } from '../../api/useCurrentUser';
import { Combobox, type ComboOption } from '../../components/Combobox';
import { useConfirm } from '../../components/ConfirmDialog';
import { Icons } from '../../components/Icons';
import { Table } from '../../components/Table';
import { Tabs } from '../../components/Tabs';
import { Topbar } from '../../components/Topbar';
import { useToast } from '../../components/Toast';
import { useDebounce } from '../../hooks/useDebounce';
import { useFormatDate } from '../../hooks/useFormatDate';
import { errorText, leadStatusText } from '../../i18n/labels';
import { useT, type TFn } from '../../i18n/useT';

/** YYYY-MM-DD of an instant in a time zone. */
const ymdIn = (iso: string, timeZone: string) =>
  new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso));

/** The daitpartners.com Contact Us page (spec §3: the prototype's "Open public form ↗"). */
const PUBLIC_FORM = 'https://daitpartners.com/contact/';

const TAB_IDS: EnquiryTab[] = ['all', 'processed', 'pending', 'review', 'spam'];
const isTab = (v: string | null): v is EnquiryTab => TAB_IDS.includes(v as EnquiryTab);

/** prototype UI.enqBadge: Processed… green, Needs review red, Spam grey, anything else (Enrichment pending) amber. */
const badgeClass = (s: string) =>
  s.startsWith('Processed') ? 'badge b-ok' : s.startsWith('Needs') ? 'badge b-bad' : s === 'Spam' ? 'badge b-grey' : 'badge b-warn';

function statusText(t: TFn, s: EnquiryShownStatus): string {
  switch (s) {
    case 'Processed':
      return t('Processed|enquiry');
    case 'Processed · existing company':
      return t('Processed · existing company');
    case 'Processed · existing lead':
      return t('Processed · existing lead');
    case 'Needs review':
      return t('Needs review');
    case 'Spam':
      return t('Spam');
    case 'Enrichment pending':
      return t('Enrichment pending');
  }
}

function EnquiryBadge({ status }: { status: EnquiryShownStatus }) {
  const t = useT();
  return <span className={badgeClass(status)}>{statusText(t, status)}</span>;
}

/**
 * Contact Enquiries (prototype V.enquiries, spec §3): every website submission as an immutable record. Tabs with
 * counts, search, the table, and beside it the chosen enquiry: the original submission (read only), the manual review
 * for Needs review, the processing trace and the linked records. Every user may decide a review or mark spam.
 */
export function EnquiriesPage() {
  const t = useT();
  const { dateTime } = useFormatDate();
  const { number } = useParams();
  const [params, setParams] = useSearchParams();
  const tabParam = params.get('tab');
  const tab: EnquiryTab = isTab(tabParam) ? tabParam : 'all';
  const s = params.get('s') ?? '';
  const [text, setText] = useState(s);
  const typed = useDebounce(text.trim(), 400);

  // The typed search goes to the address (and so to the list) once typing pauses. Only a change of the typed text
  // writes it: going back to an address with another search shows that search instead of overwriting it.
  const lastTyped = useRef(typed);
  useEffect(() => {
    if (typed === lastTyped.current) return;
    lastTyped.current = typed;
    if (typed === s) return;
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (typed) next.set('s', typed);
        else next.delete('s');
        return next;
      },
      { replace: true },
    );
  }, [typed, s, setParams]);
  // An address search that differs from the box (back / forward) is shown in the box.
  useEffect(() => {
    if (s !== lastTyped.current) {
      lastTyped.current = s;
      setText(s);
    }
  }, [s]);

  const list = useEnquiries(tab, s);
  const rows = list.data?.items;
  const counts = list.data?.counts;
  // The enquiry in the address, else the newest one listed (prototype).
  const selected = number ?? rows?.[0]?.number;
  const detail = useEnquiry(selected);
  const sel = detail.data && detail.data.number === selected ? detail.data : null;

  const query = params.toString() ? `?${params.toString()}` : '';
  const setTab = (id: string) =>
    setParams((prev) => {
      const next = new URLSearchParams(prev);
      if (id === 'all') next.delete('tab');
      else next.set('tab', id);
      return next;
    });

  const tabs = [
    { id: 'all', label: t('All|enquiries'), count: counts?.all ?? 0 },
    { id: 'processed', label: t('Processed|enquiry'), count: counts?.processed ?? 0 },
    { id: 'pending', label: t('Enrichment pending'), count: counts?.pending ?? 0 },
    { id: 'review', label: t('Needs review'), count: counts?.review ?? 0, countClass: 'bad' },
    { id: 'spam', label: t('Spam'), count: counts?.spam ?? 0 },
  ];
  const head = [
    t('Enquiry ID'), t('Name'), t('Email'), t('Company'), t('Phone'), t('Requirement'), t('Submitted'), t('Processing status'), t('Lead'),
  ];

  return (
    <>
      <Topbar title={t('Contact Enquiries')} sub={t('Every submission from the daitpartners.com Contact Us form, stored as an immutable record')}>
        <label className="search">
          {Icons.search}
          <span className="sr">{t('Search enquiries')}</span>
          <input type="search" value={text} onChange={(e) => setText(e.target.value)} placeholder={t('Search name, email, company…')} />
        </label>
        <a className="btn" href={PUBLIC_FORM} target="_blank" rel="noopener noreferrer">
          {t('Open public form ↗')}
        </a>
      </Topbar>
      <div className="page cols">
        <div className="card flush col-main">
          <Tabs tabs={tabs} active={tab} onChange={setTab} label={t('Enquiries')}>
            {list.error ? (
              <div className="empty" role="alert">
                {errorText(t, list.error instanceof ApiError ? list.error.code : 'unknown')}
              </div>
            ) : (
              <Table head={head} isEmpty={!rows?.length} empty={list.isPending ? t('Loading…') : t('No enquiries.')}>
                {rows?.map((e) => (
                  <tr key={e.number} className={e.number === selected ? 'sel' : undefined}>
                    <td>
                      <Link to={`/enquiries/${e.number}${query}`} className="enq-id">
                        {e.number}
                      </Link>
                    </td>
                    <td>{e.fullName}</td>
                    <td>{e.email}</td>
                    <td>{e.companyName}</td>
                    <td>{e.phone ?? <span className="dim">—</span>}</td>
                    <td className="enq-req" title={e.message}>
                      {e.message}
                    </td>
                    <td>{dateTime(e.submittedAt)}</td>
                    <td>
                      <EnquiryBadge status={e.shownStatus} />
                    </td>
                    <td>
                      {e.lead ? (
                        <Link to={`/leads/${e.lead.id}`} className="enq-id">
                          {e.lead.number}
                        </Link>
                      ) : (
                        // Pending only while a person still has to decide; otherwise (spam, or a lead deleted later) none.
                        <span className="dim">{e.status === 'Needs review' ? t('Pending|enquiry lead') : '—'}</span>
                      )}
                    </td>
                  </tr>
                ))}
              </Table>
            )}
          </Tabs>
        </div>
        {sel ? (
          <EnquiryPanel key={sel.number} enquiry={sel} />
        ) : selected && detail.error ? (
          // An unknown number in the address, or a failed load: said in the side column, as the list says its errors.
          <aside className="col-side enq-side" aria-label={selected}>
            <section className="card">
              <div className="empty" role="alert">
                {errorText(t, detail.error instanceof ApiError ? detail.error.code : 'unknown')}
              </div>
            </section>
          </aside>
        ) : null}
      </div>
    </>
  );
}

/** The side column: original submission, manual review (Needs review), processing trace, linked records. */
function EnquiryPanel({ enquiry: e }: { enquiry: EnquiryDetail }) {
  const t = useT();
  const toast = useToast();
  const confirm = useConfirm();
  const { dateTime } = useFormatDate();
  const me = useCurrentUser();
  const spam = useMarkEnquirySpam();
  const fail = (err: unknown) => toast(errorText(t, err instanceof ApiError ? err.code : 'unknown'), 'warn');
  const dash = (v: string | null) => v ?? '—';

  async function markSpam() {
    const ok = await confirm({
      title: t('Mark {number} as spam?', { number: e.number }),
      body: t('Only its status changes: a lead, contact or company it created stays as it is.'),
      confirmLabel: t('Mark as spam'),
      danger: true,
    });
    if (!ok) return;
    spam.mutate(e.number, { onSuccess: () => toast(t('{number} marked as spam', { number: e.number })), onError: fail });
  }

  const passed = e.spamCheck.startsWith('Passed');
  // A trace step's time inline (prototype "Validated and stored · 09:42:03"): the time with seconds in the viewer's
  // zone; a step on another day than the submission (a later review) shows its date and time.
  const stepTime = (iso: string) =>
    ymdIn(iso, me.timezone) === ymdIn(e.submittedAt, me.timezone)
      ? new Intl.DateTimeFormat('en-GB', { timeZone: me.timezone, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).format(new Date(iso))
      : dateTime(iso);
  return (
    <aside className="col-side enq-side" aria-label={e.number}>
      <section className="card">
        <div className="enq-head">
          <h2>{e.number}</h2>
          <span className="badge b-grey">{t('🔒 Original submission · read only')}</span>
        </div>
        <dl className="kv enq-kv">
          <dt>{t('Full name')}</dt>
          <dd>{e.fullName}</dd>
          <dt>{t('Business email')}</dt>
          <dd>{e.email}</dd>
          <dt>{t('Phone')}</dt>
          <dd>{dash(e.phone)}</dd>
          <dt>{t('Company name')}</dt>
          <dd>{e.companyName}</dd>
          <dt>{t('Company website')}</dt>
          <dd>{dash(e.website)}</dd>
          <dt>{t('Requirement')}</dt>
          <dd className="enq-msg">{e.message}</dd>
          <dt>{t('Submitted')}</dt>
          <dd>{dateTime(e.submittedAt)}</dd>
          <dt>{t('Source page')}</dt>
          <dd>{dash(e.sourcePage)}</dd>
          <dt>{t('Spam check')}</dt>
          <dd>
            <span className={passed ? 'badge b-ok' : 'badge b-bad'}>{e.spamCheck === 'Passed' ? t('Passed|spam check') : e.spamCheck}</span>{' '}
            <span className="enq-filter">{t('honeypot + rate limit')}</span>
          </dd>
        </dl>
        <div className="note info">{t('Later edits to the company or contact never change this record.')}</div>
        {e.status !== 'Spam' ? (
          <div className="enq-actions">
            <button type="button" className="btn sm" disabled={spam.isPending} onClick={markSpam}>
              {t('Mark as spam')}
            </button>
          </div>
        ) : null}
      </section>
      {e.status === 'Needs review' ? <ReviewCard enquiry={e} /> : null}
      <section className="card">
        <h2>{t('Processing trace')}</h2>
        <ol className="enq-trace">
          {e.trace.map((step, i) => (
            <li key={i}>{`${step.text} · ${stepTime(step.at)}`}</li>
          ))}
        </ol>
      </section>
      <section className="card">
        <h2>{t('Linked records')}</h2>
        <div className="enq-links">
          {e.lead ? (
            <Link className="link" to={`/leads/${e.lead.id}`}>
              <span>{t('Lead · {number}', { number: e.lead.number })}</span>
              <span className="enq-filter">{e.leadStatus ? leadStatusText(t, e.leadStatus) : ''}</span>
            </Link>
          ) : (
            <div className="link">
              <span>{t('Lead')}</span>
              <span className="dim">{t('not created yet')}</span>
            </div>
          )}
          {e.contact && e.company ? (
            <Link className="link" to={`/companies/${e.company.id}#contacts`}>
              <span>{t('Contact · {name}', { name: e.contact.name })}</span>
              <span className="enq-filter">{t('matched / created')}</span>
            </Link>
          ) : null}
          {e.company ? (
            <Link className="link" to={`/companies/${e.company.id}`}>
              <span>{t('Company · {number} {name}', { number: e.company.number, name: e.company.name })}</span>
              <span className="enq-filter">{t('matched / created')}</span>
            </Link>
          ) : null}
        </div>
      </section>
    </aside>
  );
}

/**
 * Manual review (prototype): candidates first, then every company (searched as the user types), then "Create a new
 * company"; the lead is created only on "Confirm and create lead", which then opens it when the user may see it.
 */
function ReviewCard({ enquiry: e }: { enquiry: EnquiryDetail }) {
  const t = useT();
  const toast = useToast();
  const navigate = useNavigate();
  const resolve = useResolveEnquiry();
  const [query, setQuery] = useState('');
  const q = useDebounce(query.trim(), 400);
  const companies = useCompanies({ page: 1, pageSize: 100, sort: 'name', dir: 'asc', q: q || undefined });
  const [choice, setChoice] = useState<string>(e.candidates[0] ? String(e.candidates[0].id) : 'new');

  const options = useMemo<ComboOption[]>(() => {
    const label = (c: { number: string; name: string }) => `${c.number} · ${c.name}`;
    // Candidates as the prototype names them, "Name (CO-…)"; every other company "CO-… · name".
    const first = e.candidates.map((c) => ({ value: String(c.id), label: `${c.name} (${c.number})` }));
    const seen = new Set(first.map((o) => o.value));
    const rest = (companies.data?.items ?? [])
      .filter((c) => c.status !== 'Closed' && !seen.has(String(c.id)))
      .map((c) => ({ value: String(c.id), label: label(c) }));
    return [...first, ...rest, { value: 'new', label: t('Create a new company') }];
  }, [e.candidates, companies.data, t]);

  function confirmDecision() {
    resolve.mutate(
      { number: e.number, companyId: choice === 'new' ? 'new' : Number(choice) },
      {
        onSuccess: ({ leadId, leadNumber, created, visible }) => {
          toast(
            created
              ? t('Lead {lead} created from {number}', { lead: leadNumber, number: e.number })
              : t('{number} added to lead {lead}', { lead: leadNumber, number: e.number }),
          );
          // A lead the user may not see (owned by someone else) would only open as "Not found": stay on the enquiry.
          if (visible) navigate(`/leads/${leadId}`);
        },
        onError: (err) => toast(errorText(t, err instanceof ApiError ? err.code : 'unknown'), 'warn'),
      },
    );
  }

  return (
    <section className="card enq-review">
      <h2>{t('Manual review required')}</h2>
      <div className="enq-review-text">
        {e.candidates.length > 1
          ? t('The company name matched more than one record and no domain was available. Choose the right company or create a new one; a lead is created only after you decide.')
          : e.candidates.length === 1
            ? t('The company name or website matched one record. Confirm it or create a new company; a lead is created only after you decide.')
            : t('No company could be matched automatically. Choose a company or create a new one; a lead is created only after you decide.')}
      </div>
      <Combobox id={`enq-review-${e.number}`} label={t('Link to company')} searchable options={options} value={choice} onChange={setChoice} onQuery={setQuery} />
      <div className="enq-actions">
        <button type="button" className="btn primary" disabled={resolve.isPending} onClick={confirmDecision}>
          {t('Confirm and create lead')}
        </button>
      </div>
    </section>
  );
}
