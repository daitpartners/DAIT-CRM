import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import type { ContactSummary } from '../src/api/contacts';
import type { LeadFull, LeadSummary } from '../src/api/leads';
import { keys, type Me } from '../src/api/queries';
import { ConfirmProvider } from '../src/components/ConfirmDialog';
import { ToastProvider } from '../src/components/Toast';
import { CompaniesList } from '../src/pages/companies/CompaniesList';
import { ContactsList } from '../src/pages/contacts/ContactsList';
import { LeadPage } from '../src/pages/leads/LeadPage';
import { LeadsList } from '../src/pages/leads/LeadsList';
import { lookup, rep } from './leadFixture';

/** Owner request (1 Dec 2026): an Edit button at the end of every row of Leads, Companies and Contacts. */

const viewer: Me = { ...rep, rights: ['claim_leads'] };

afterEach(() => vi.unstubAllGlobals());

/** Where the Edit button lands: shows the path and whether it asked for the edit form. */
function Landing() {
  const location = useLocation();
  return <p data-testid="landing">{`${location.pathname} edit=${String((location.state as { edit?: boolean } | null)?.edit ?? false)}`}</p>;
}

function mount(me: Me, path: string, routes: { path: string; element: JSX.Element }[], entry: string | { pathname: string; state: unknown } = path) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.me, me);
  qc.setQueryData(keys.users, []);
  qc.setQueryData(keys.lookups, { country: [], lead_source: [], lead_status: [], contact_type: [lookup('contact_type', 'Other', 9)] });
  render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <ConfirmProvider>
          <MemoryRouter initialEntries={[entry]}>
            <Routes>
              {routes.map((r) => (
                <Route key={r.path} path={r.path} element={r.element} />
              ))}
            </Routes>
          </MemoryRouter>
        </ConfirmProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

const lead = (id: number, extra: Partial<LeadSummary> = {}): LeadSummary => ({
  id, number: `LD-10${id}`, leadType: 'Prospect', companyName: `Company ${id}`, companyId: null, company: null, contact: null,
  country: 'India', outreachLanguage: 'en', city: null, leadSource: 'Import', status: 'New', priority: 'Medium', assignedTo: null,
  nextFollowUp: null, isOverdue: false, archivedAt: null, createdAt: '2026-11-26T14:05:00.000Z', importBatch: null, createdBy: null,
  updatedAt: '2026-11-26T14:05:00.000Z', ...extra,
} as LeadSummary);

function stubLeads(items: LeadSummary[]) {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.startsWith('/api/leads?')) {
      return Response.json({
        items, total: items.length, page: 1, pageSize: 50,
        tiles: { newThisWeek: 0, followUpsDueToday: 0, unassigned: 0, unassignedProspects: 0, overdue: 0 },
        counts: { all: items.length, leads: 0, prospects: items.length, mine: 0, overdue: 0, unassigned: items.length },
      });
    }
    if (url === '/api/users') return Response.json({ items: [] });
    if (url === '/api/mailboxes') return Response.json({ mine: null });
    throw new Error(`unexpected fetch ${url}`);
  }));
}

describe('Leads list: row Edit button', () => {
  it('opens the lead asking for its edit form; an archived lead has none', async () => {
    stubLeads([lead(1), lead(2, { archivedAt: '2026-11-30T10:00:00.000Z' })]);
    const u = userEvent.setup();
    mount(rep, '/leads', [{ path: '/leads', element: <LeadsList /> }, { path: '/leads/:id', element: <Landing /> }]);

    const row = (await screen.findByText('LD-101')).closest('tr')!;
    expect(within(screen.getByText('LD-102').closest('tr')!).queryByRole('button', { name: 'Edit LD-102' })).toBeNull();
    await u.click(within(row).getByRole('button', { name: 'Edit LD-101' }));
    expect(screen.getByTestId('landing')).toHaveTextContent('/leads/1 edit=true');
  });

  it('is not shown to a user who cannot manage leads', async () => {
    stubLeads([lead(1)]);
    mount(viewer, '/leads', [{ path: '/leads', element: <LeadsList /> }]);
    await screen.findByText('LD-101');
    expect(screen.queryByRole('button', { name: 'Edit LD-101' })).toBeNull();
  });
});

describe('Lead page opened from the Edit button', () => {
  const full: LeadFull = {
    id: 5, number: 'LD-1005', leadType: 'Lead', companyName: 'Meridian Textiles', companyId: null, country: 'India', outreachLanguage: 'en', city: null,
    leadSource: 'Referral', status: 'New', priority: 'Medium', assignedTo: null, assignedToId: null, nextFollowUp: null,
    isOverdue: false, archivedAt: null, createdAt: '2026-11-01T10:00:00.000Z', updatedAt: '2026-11-20T10:00:00.000Z',
    website: null, businessEmail: null, phone: null, sourceUrl: null, importBatch: null, notes: null, contactId: null,
    company: null, contact: null, createdBy: null, activities: [], activityTotal: 0, callCount: 0, lastContact: null, assignments: [], tasks: [],
  } as unknown as LeadFull;

  function stubLead() {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/me') return Response.json(rep);
      if (url === '/api/leads/5') return Response.json(full);
      return Response.json({ items: [], total: 0, page: 1, pageSize: 25 });
    }));
  }

  it('opens the edit dialog at once', async () => {
    stubLead();
    mount(rep, '/leads/5', [{ path: '/leads/:id', element: <LeadPage /> }], { pathname: '/leads/5', state: { edit: true } });
    expect(await screen.findByRole('dialog', { name: 'Edit lead' })).toBeVisible();
  });

  it('opened from the row itself, shows no dialog', async () => {
    stubLead();
    mount(rep, '/leads/5', [{ path: '/leads/:id', element: <LeadPage /> }]);
    await screen.findByRole('button', { name: 'Edit profile' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('Companies list: row Edit button', () => {
  it('opens the company asking for its Edit profile form', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/me') return Response.json(rep);
      if (url.startsWith('/api/companies?')) {
        return Response.json({
          items: [{
            id: 4, number: 'CO-0245', name: 'Meridian Textiles', legalName: null, domain: null, industry: null, country: null, city: null,
            employeeRange: null, contactCount: 2, leadCount: 1, verificationStatus: 'Unverified', status: 'Active', isClient: false,
          }],
          total: 1, page: 1, pageSize: 25,
          tiles: { total: 1, active: 1, inactive: 0, closed: 0, verified: 0, partiallyVerified: 0, unverified: 1, aiQueue: 0, aiPending: 0, aiProcessing: 0, aiFailed: 0, possibleDuplicates: 0 },
          counts: { all: 1, clients: 0, open: 1, verify: 1, dups: 0 },
        });
      }
      return Response.json({ items: [] });
    }));
    const u = userEvent.setup();
    mount(rep, '/companies', [{ path: '/companies', element: <CompaniesList /> }, { path: '/companies/:id', element: <Landing /> }]);
    await u.click(await screen.findByRole('button', { name: 'Edit Meridian Textiles' }));
    expect(screen.getByTestId('landing')).toHaveTextContent('/companies/4 edit=true');
  });
});

describe('Contacts list: row Edit button', () => {
  it('opens the person in the Edit contact dialog', async () => {
    const pete: ContactSummary = {
      id: 2, companyId: 4, company: { id: 4, number: 'CO-0245', name: 'Meridian Textiles' }, firstName: 'Pete', lastName: 'Prospect',
      designation: null, department: null, businessEmail: 'pete@meridian.in', phone: null, mobile: null, linkedinUrl: null,
      contactType: 'Other', isPrimary: false, isActive: true, headline: null, location: null, customerSince: '2026-11-25T10:00:00.000Z',
      updatedAt: '2026-11-20T10:00:00.000Z',
    } as ContactSummary;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/me') return Response.json(rep);
      if (url.startsWith('/api/contacts?')) return Response.json({ items: [pete], total: 1, page: 1, pageSize: 25 });
      if (url.startsWith('/api/contacts/check-duplicates')) return Response.json({ auto: null, review: [] });
      return Response.json({ items: [], total: 0, page: 1, pageSize: 100 });
    }));
    const u = userEvent.setup();
    mount(rep, '/contacts', [{ path: '/contacts', element: <ContactsList /> }]);
    await u.click(await screen.findByRole('button', { name: 'Edit Pete Prospect' }));
    const dialog = await screen.findByRole('dialog', { name: 'Edit contact' });
    await waitFor(() => expect(within(dialog).getByDisplayValue('pete@meridian.in')).toBeVisible());
  });
});
