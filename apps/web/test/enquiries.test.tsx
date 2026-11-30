import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import type { EnquiryDetail, EnquiryList, EnquiryRow } from '@dait-crm/shared';
import { ConfirmProvider } from '../src/components/ConfirmDialog';
import { ToastProvider } from '../src/components/Toast';
import { EnquiriesPage } from '../src/pages/enquiries/EnquiriesPage';
import { makeClient } from './leadFixture';

afterEach(() => vi.unstubAllGlobals());

const row = (over: Partial<EnquiryRow>): EnquiryRow => ({
  number: 'ENQ-0001', fullName: 'Priya Raman', email: 'priya@northwind.in', companyName: 'Northwind Logistics', phone: '+91 98220 41178',
  message: 'Warehouse automation advisory for 3 sites.', submittedAt: '2026-11-18T09:42:00.000Z', status: 'Processed',
  shownStatus: 'Processed', lead: { id: 41, number: 'LD-2041' }, ...over,
});

const ROWS: EnquiryRow[] = [
  row({ number: 'ENQ-0003', fullName: 'Hannah Meyer', email: 'hannah@meyer.de', companyName: 'Meyer Bauhaus', phone: null, status: 'Needs review', shownStatus: 'Needs review', lead: null }),
  row({ number: 'ENQ-0002', fullName: 'Spam Bot', email: 'x@spam.biz', companyName: 'Spam Co', status: 'Spam', shownStatus: 'Spam', lead: null }),
  row({ number: 'ENQ-0001' }),
];
const COUNTS = { all: 3, processed: 1, pending: 0, review: 1, spam: 1 };

const detail = (r: EnquiryRow, over: Partial<EnquiryDetail> = {}): EnquiryDetail => ({
  ...r, website: 'https://meyer.de', sourcePage: '/contact/', spamCheck: 'Passed',
  trace: [{ at: '2026-11-18T09:42:00.000Z', text: 'Validated and stored' }, { at: '2026-11-18T09:42:01.000Z', text: 'Possible companies #7, #8: needs review' }],
  contact: null, company: null, leadStatus: null,
  candidates: r.status === 'Needs review' ? [{ id: 7, number: 'CO-0007', name: 'Meyer Bauhaus GmbH' }, { id: 8, number: 'CO-0008', name: 'Meyer Bau' }] : [],
  ...over,
});

const COMPANIES = {
  items: [
    { id: 7, number: 'CO-0007', name: 'Meyer Bauhaus GmbH', status: 'Active' },
    { id: 9, number: 'CO-0009', name: 'Orbit Fintech', status: 'Active' },
  ],
  total: 2, page: 1, pageSize: 100,
};

type Call = { url: string; method: string; body?: unknown };

function stub(opts: { resolve?: Response; spam?: Response; rows?: EnquiryRow[]; detail?: Partial<EnquiryDetail> } = {}) {
  const rows = opts.rows ?? ROWS;
  const calls: Call[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (url.startsWith('/api/enquiries?')) {
      const q = new URLSearchParams(url.split('?')[1]);
      const s = (q.get('s') ?? '').toLowerCase();
      const tab = q.get('tab') ?? 'all';
      const items = rows.filter((r) => (tab === 'review' ? r.status === 'Needs review' : tab === 'spam' ? r.status === 'Spam' : true))
        .filter((r) => !s || [r.number, r.fullName, r.email, r.companyName].join(' ').toLowerCase().includes(s));
      return Response.json({ items, counts: COUNTS } satisfies EnquiryList);
    }
    const one = /^\/api\/enquiries\/(ENQ-\d+)$/.exec(url);
    if (one && method === 'GET') {
      const r = rows.find((x) => x.number === one[1]);
      return r ? Response.json(detail(r, opts.detail)) : Response.json({ error: 'not_found' }, { status: 404 });
    }
    if (url === '/api/enquiries/ENQ-0003/resolve') {
      return opts.resolve ?? Response.json({ leadId: 77, leadNumber: 'LD-2077', created: true, visible: true });
    }
    if (/\/spam$/.test(url)) return opts.spam ?? Response.json({ ok: true });
    if (url.startsWith('/api/companies')) return Response.json(COMPANIES);
    return Response.json({});
  }));
  return calls;
}

function Where() {
  const loc = useLocation();
  return <div data-testid="where">{loc.pathname + loc.search}</div>;
}

function show(path = '/enquiries') {
  return render(
    <QueryClientProvider client={makeClient()}>
      <ToastProvider>
        <ConfirmProvider>
          <MemoryRouter initialEntries={[path]}>
            <Routes>
              <Route path="/enquiries" element={<EnquiriesPage />} />
              <Route path="/enquiries/:number" element={<EnquiriesPage />} />
              <Route path="/leads/:id" element={<div>Lead page</div>} />
            </Routes>
            <Where />
          </MemoryRouter>
        </ConfirmProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

describe('Contact Enquiries (prototype V.enquiries)', () => {
  it('shows the topbar, the tabs with counts (Needs review in red) and a row per enquiry with its status badge', async () => {
    stub();
    show();
    expect(screen.getByRole('heading', { level: 1, name: 'Contact Enquiries' })).toBeInTheDocument();
    expect(screen.getByText('Every submission from the daitpartners.com Contact Us form, stored as an immutable record')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('Search name, email, company…')).toBeInTheDocument();
    const form = screen.getByRole('link', { name: 'Open public form ↗' });
    expect(form).toHaveAttribute('href', 'https://daitpartners.com/contact/');
    expect(form).toHaveAttribute('target', '_blank');

    const tabs = screen.getByRole('tablist', { name: 'Enquiries' });
    await waitFor(() => expect(within(tabs).getByRole('tab', { name: 'All 3' })).toHaveAttribute('aria-selected', 'true'));
    expect(within(tabs).getAllByRole('tab').map((t) => t.textContent)).toEqual(['All 3', 'Processed 1', 'Enrichment pending 0', 'Needs review 1', 'Spam 1']);
    expect(within(within(tabs).getByRole('tab', { name: 'Needs review 1' })).getByText('1')).toHaveClass('n', 'bad');

    const table = screen.getByRole('table');
    expect(within(table).getAllByRole('columnheader').map((h) => h.textContent)).toEqual([
      'Enquiry ID', 'Name', 'Email', 'Company', 'Phone', 'Requirement', 'Submitted', 'Processing status', 'Lead',
    ]);
    const processed = (await within(table).findByRole('link', { name: 'ENQ-0001' })).closest('tr')!;
    expect(within(processed).getByText('Processed')).toHaveClass('badge', 'b-ok');
    expect(within(processed).getByRole('link', { name: 'LD-2041' })).toHaveAttribute('href', '/leads/41');
    expect(within(processed).getByText('18/11/2026, 09:42')).toBeInTheDocument();
    const review = within(table).getByRole('link', { name: 'ENQ-0003' }).closest('tr')!;
    expect(within(review).getByText('Needs review')).toHaveClass('badge', 'b-bad');
    expect(within(review).getByText('Pending')).toHaveClass('dim');
    const spam = within(table).getByRole('link', { name: 'ENQ-0002' }).closest('tr')!;
    expect(within(spam).getByText('Spam')).toHaveClass('badge', 'b-grey');
  });

  it('the first row is selected; choosing another shows its read-only original submission, trace and linked records', async () => {
    const u = userEvent.setup();
    stub();
    show();
    // The newest (first) row is shown until one is chosen.
    expect(await screen.findByRole('heading', { level: 2, name: 'ENQ-0003' })).toBeInTheDocument();
    expect((await screen.findByRole('link', { name: 'ENQ-0003' })).closest('tr')).toHaveClass('sel');

    await u.click(screen.getByRole('link', { name: 'ENQ-0001' }));
    expect(screen.getByTestId('where')).toHaveTextContent('/enquiries/ENQ-0001');
    const panel = await screen.findByRole('complementary', { name: 'ENQ-0001' });
    expect(within(panel).getByText('🔒 Original submission · read only')).toHaveClass('badge', 'b-grey');
    const kv = within(panel).getByText('Full name').closest('dl')!;
    expect(within(kv).getAllByRole('term').map((d) => d.textContent)).toEqual([
      'Full name', 'Business email', 'Phone', 'Company name', 'Company website', 'Requirement', 'Submitted', 'Source page', 'Spam check',
    ]);
    expect(within(kv).getByText('Priya Raman')).toBeInTheDocument();
    expect(within(kv).getByText('Passed')).toHaveClass('badge', 'b-ok');
    expect(within(panel).getByText('Later edits to the company or contact never change this record.')).toHaveClass('note', 'info');
    // No editing anywhere in the original submission.
    expect(within(kv).queryByRole('textbox')).toBeNull();
    expect(within(panel).getByRole('heading', { name: 'Processing trace' })).toBeInTheDocument();
    // Each step with its time inline (prototype "Validated and stored · 09:42:03"), in the viewer's zone.
    expect(within(panel).getByText('Validated and stored · 09:42:00')).toBeInTheDocument();
    expect(within(panel).getByText('Possible companies #7, #8: needs review · 09:42:01')).toBeInTheDocument();
    expect(within(panel).getByRole('heading', { name: 'Linked records' })).toBeInTheDocument();
    expect(within(panel).queryByRole('heading', { name: 'Manual review required' })).toBeNull();
    expect((await screen.findByRole('link', { name: 'ENQ-0001' })).closest('tr')).toHaveClass('sel');
  });

  it('Needs review: candidates first, then every company, then "Create a new company"; confirming creates the lead and opens it', async () => {
    const u = userEvent.setup();
    const calls = stub();
    show('/enquiries/ENQ-0003');
    const card = (await screen.findByRole('heading', { name: 'Manual review required' })).closest('section')!;
    // The app's company chooser (the prototype's select, searchable as its enhanceSelects makes long lists).
    const pick = within(card).getByRole('combobox', { name: 'Link to company' });
    // The first candidate is chosen to start with, as the prototype's select.
    expect(pick).toHaveValue('Meyer Bauhaus GmbH (CO-0007)');
    await u.click(pick);
    const list = within(card).getByRole('listbox');
    await waitFor(() => expect(within(list).getAllByRole('option').map((o) => o.textContent)).toEqual([
      'Meyer Bauhaus GmbH (CO-0007)', 'Meyer Bau (CO-0008)', 'CO-0009 · Orbit Fintech', 'Create a new company',
    ]));
    await u.click(within(list).getByRole('option', { name: 'Create a new company' }));
    expect(pick).toHaveValue('Create a new company');
    await u.click(within(card).getByRole('button', { name: 'Confirm and create lead' }));
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/leads/77'));
    expect(screen.getByText('Lead LD-2077 created from ENQ-0003')).toBeInTheDocument();
    expect(calls.find((c) => c.url === '/api/enquiries/ENQ-0003/resolve')).toMatchObject({ method: 'POST', body: { companyId: 'new' } });
  });

  it('a new lead the decider may not see: the toast says it was created, and the enquiry stays open', async () => {
    const u = userEvent.setup();
    stub({ resolve: Response.json({ leadId: 77, leadNumber: 'LD-2077', created: true, visible: false }) });
    show('/enquiries/ENQ-0003');
    const card = (await screen.findByRole('heading', { name: 'Manual review required' })).closest('section')!;
    await u.click(within(card).getByRole('button', { name: 'Confirm and create lead' }));
    expect(await screen.findByText('Lead LD-2077 created from ENQ-0003')).toBeInTheDocument();
    expect(screen.getByTestId('where')).toHaveTextContent('/enquiries/ENQ-0003');
    expect(screen.queryByText('Lead page')).toBeNull();
  });

  it('joined to an existing lead: the toast says the enquiry was added to it, and the lead opens when visible', async () => {
    const u = userEvent.setup();
    stub({ resolve: Response.json({ leadId: 41, leadNumber: 'LD-2041', created: false, visible: true }) });
    show('/enquiries/ENQ-0003');
    const card = (await screen.findByRole('heading', { name: 'Manual review required' })).closest('section')!;
    await u.click(within(card).getByRole('button', { name: 'Confirm and create lead' }));
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/leads/41'));
    expect(screen.getByText('ENQ-0003 added to lead LD-2041')).toBeInTheDocument();
    expect(screen.queryByText('Lead LD-2041 created from ENQ-0003')).toBeNull();
  });

  it('review card copy: the prototype text with 2+ candidates, its own text with one or none', async () => {
    const many = 'The company name matched more than one record and no domain was available. Choose the right company or create a new one; a lead is created only after you decide.';
    const one = 'The company name or website matched one record. Confirm it or create a new company; a lead is created only after you decide.';
    const none = 'No company could be matched automatically. Choose a company or create a new one; a lead is created only after you decide.';

    stub();
    const first = show('/enquiries/ENQ-0003');
    expect(await screen.findByText(many)).toBeInTheDocument();
    first.unmount();

    stub({ detail: { candidates: [{ id: 7, number: 'CO-0007', name: 'Meyer Bauhaus GmbH' }] } });
    const second = show('/enquiries/ENQ-0003');
    expect(await screen.findByText(one)).toBeInTheDocument();
    expect(screen.queryByText(many)).toBeNull();
    second.unmount();

    stub({ detail: { candidates: [] } });
    show('/enquiries/ENQ-0003');
    expect(await screen.findByText(none)).toBeInTheDocument();
    expect(screen.queryByText(many)).toBeNull();
  });

  it('Lead column: a processed enquiry whose lead was deleted shows a dash, not Pending', async () => {
    stub({ rows: [row({ number: 'ENQ-0005', lead: null })] });
    show();
    const tr = (await screen.findByRole('link', { name: 'ENQ-0005' })).closest('tr')!;
    const cells = within(tr).getAllByRole('cell');
    expect(cells.at(-1)).toHaveTextContent('—');
    expect(within(tr).queryByText('Pending')).toBeNull();
  });

  it('a review someone else already decided says so', async () => {
    const u = userEvent.setup();
    stub({ resolve: Response.json({ error: 'not_needs_review' }, { status: 409 }) });
    show('/enquiries/ENQ-0003');
    const card = (await screen.findByRole('heading', { name: 'Manual review required' })).closest('section')!;
    await u.click(within(card).getByRole('button', { name: 'Confirm and create lead' }));
    expect(await screen.findByText('This enquiry has already been reviewed.')).toBeInTheDocument();
    expect(screen.getByTestId('where')).toHaveTextContent('/enquiries/ENQ-0003');
  });

  it('Mark as spam asks first; Cancel sends nothing, confirming posts', async () => {
    const u = userEvent.setup();
    const calls = stub();
    show('/enquiries/ENQ-0001');
    const panel = await screen.findByRole('complementary', { name: 'ENQ-0001' });
    const spam = within(panel).getByRole('button', { name: 'Mark as spam' });
    expect(spam).toHaveClass('btn');
    expect(spam).not.toHaveClass('primary');

    await u.click(spam);
    let dialog = screen.getByRole('dialog', { name: 'Mark ENQ-0001 as spam?' });
    await u.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(calls.some((c) => c.url.endsWith('/spam'))).toBe(false);

    await u.click(spam);
    dialog = screen.getByRole('dialog', { name: 'Mark ENQ-0001 as spam?' });
    await u.click(within(dialog).getByRole('button', { name: 'Mark as spam' }));
    await waitFor(() => expect(calls.find((c) => c.url === '/api/enquiries/ENQ-0001/spam')).toMatchObject({ method: 'POST' }));
    expect(await screen.findByText('ENQ-0001 marked as spam')).toBeInTheDocument();
  });

  it('an unknown enquiry in the address says so in the side column', async () => {
    stub();
    show('/enquiries/ENQ-9999');
    const side = await screen.findByRole('complementary', { name: 'ENQ-9999' });
    expect(within(side).getByRole('alert')).toHaveTextContent('Not found');
    expect(await screen.findByRole('link', { name: 'ENQ-0001' })).toBeInTheDocument();
  });

  it('a Spam enquiry has no Mark as spam button', async () => {
    stub();
    show('/enquiries/ENQ-0002');
    const panel = await screen.findByRole('complementary', { name: 'ENQ-0002' });
    expect(within(panel).queryByRole('button', { name: 'Mark as spam' })).toBeNull();
  });

  it('search asks the server for matching enquiries and keeps it in the address', async () => {
    const u = userEvent.setup();
    const calls = stub();
    show();
    await screen.findByRole('link', { name: 'ENQ-0001' });
    await u.type(screen.getByPlaceholderText('Search name, email, company…'), 'meyer');
    await waitFor(() => expect(screen.queryByRole('link', { name: 'ENQ-0001' })).toBeNull(), { timeout: 2000 });
    expect(screen.getByRole('link', { name: 'ENQ-0003' })).toBeInTheDocument();
    expect(calls.some((c) => c.url === '/api/enquiries?tab=all&s=meyer')).toBe(true);
    expect(screen.getByTestId('where')).toHaveTextContent('s=meyer');
  });

  it('a tab lists only its enquiries', async () => {
    const u = userEvent.setup();
    stub();
    show();
    await screen.findByRole('link', { name: 'ENQ-0001' });
    await u.click(screen.getByRole('tab', { name: 'Spam 1' }));
    await waitFor(() => expect(screen.queryByRole('link', { name: 'ENQ-0001' })).toBeNull());
    expect(screen.getByRole('link', { name: 'ENQ-0002' })).toBeInTheDocument();
    expect(screen.getByTestId('where')).toHaveTextContent('tab=spam');
  });
});
