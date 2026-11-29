import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { ConfirmProvider } from '../src/components/ConfirmDialog';
import { ToastProvider } from '../src/components/Toast';
import userEvent from '@testing-library/user-event';
import type { ContactSummary } from '../src/api/contacts';
import type { CompanyDetail } from '../src/api/companies';
import { ContactsList } from '../src/pages/contacts/ContactsList';
import { ContactsTab } from '../src/pages/companies/tabs/ContactsTab';
import { CompanyProfile } from '../src/pages/companies/CompanyProfile';
import { useContactsView } from '../src/pages/contacts/ContactsView';
import { Wrap, lookup, makeClient, rep } from './leadFixture';

/** Decision 7 (lead per person, 28 Nov 2026): Contacts open on Customers, with an All people switch. */

const VIEW_KEY = 'dait-contacts-all-people';

function person(id: number, firstName: string, lastName: string, extra: Partial<ContactSummary> = {}): ContactSummary {
  return {
    id, companyId: 4, company: { id: 4, number: 'CO-0245', name: 'Meridian Textiles' }, firstName, lastName,
    designation: null, department: null, businessEmail: `${firstName.toLowerCase()}@meridian.in`, phone: null, mobile: null,
    linkedinUrl: null, contactType: 'Other', isPrimary: false, isActive: true, headline: null, location: null,
    customerSince: null, updatedAt: '2026-11-20T10:00:00.000Z', ...extra,
  };
}

const CARA = person(1, 'Cara', 'Won', { customerSince: '2026-11-25T10:00:00.000Z' });
const PETE = person(2, 'Pete', 'Prospect');
const PRIYA = person(3, 'Priya', 'Raman', { isPrimary: true });

type Call = { url: string; method: string; body?: unknown };

/** A fake API: GET /api/contacts answers customers only with customers=1, everyone otherwise. */
function stubApi(people: ContactSummary[]) {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (url === '/api/me') return Response.json(rep);
    if (url.startsWith('/api/contacts?')) {
      const only = new URL(url, 'http://x').searchParams.get('customers') === '1';
      const items = only ? people.filter((p) => p.customerSince) : people;
      return Response.json({ items, total: items.length, page: 1, pageSize: 25 });
    }
    if (method === 'POST' && url === '/api/contacts') {
      const body = JSON.parse(String(init!.body)) as Partial<ContactSummary>;
      const added = person(90, body.firstName ?? 'New', body.lastName ?? 'Person');
      people.push(added);
      return Response.json({ ...added, leadId: 70 });
    }
    if (method === 'PATCH' && url.startsWith('/api/contacts/')) {
      const id = Number(url.split('/').pop());
      return Response.json({ ...people.find((p) => p.id === id), ...(init?.body ? JSON.parse(String(init.body)) : {}) });
    }
    if (url.startsWith('/api/contacts/check-duplicates')) return Response.json({ auto: null, review: [] });
    if (url === '/api/lookups') return Response.json({ groups: { contact_type: [lookup('contact_type', 'Other', 9)] } });
    if (url.startsWith('/api/lookups?')) return Response.json({ items: [] });
    if (url === '/api/companies/4') return Response.json({ ...company, contactCount: people.length });
    if (url.endsWith('/locations') || url.endsWith('/sources')) return Response.json({ items: [] });
    if (url.endsWith('/pipeline')) return Response.json({ byStatus: [], open: 0, won: 0, lost: 0 });
    if (url.includes('/activities')) return Response.json({ items: [], total: 0, page: 1, pageSize: 20, summary: null });
    if (url.endsWith('/projects')) return Response.json({ items: [], isClient: false });
    if (url.startsWith('/api/companies?')) {
      return Response.json({ items: [{ ...company, status: 'Active' }], total: 1, page: 1, pageSize: 100 });
    }
    if (url.startsWith('/api/companies')) return Response.json({ items: [], total: 0, page: 1, pageSize: 25 });
    return Response.json({});
  }));
  return calls;
}

const listUrls = (calls: Call[]) => calls.filter((c) => c.method === 'GET' && c.url.startsWith('/api/contacts?')).map((c) => new URL(c.url, 'http://x').searchParams);

const company = {
  id: 4, number: 'CO-0245', name: 'Meridian Textiles', legalName: null, status: 'Active', verificationStatus: 'Unverified', isClient: false,
  contactCount: 3, industry: null, city: null, country: 'India', employeeRange: null, domain: null, website: null,
  businessVerticals: [], targetMarkets: [], geographicMarkets: [],
} as unknown as CompanyDetail;

/** The Contacts tab as the company page mounts it: the page owns the view (it also drives the tab count). */
function Tab() {
  const [allPeople, setAllPeople] = useContactsView();
  return <ContactsTab company={company} canManage allPeople={allPeople} onAllPeopleChange={setAllPeople} />;
}

beforeEach(() => localStorage.clear());
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('Contacts screen (/contacts)', () => {
  it('the Contacts screen opens on Customers and switches to All people', async () => {
    const calls = stubApi([CARA, PETE]);
    const user = userEvent.setup();
    render(<Wrap qc={makeClient()}><ContactsList /></Wrap>);

    const view = screen.getByRole('group', { name: 'Contacts view' });
    const customers = within(view).getByRole('button', { name: 'Customers' });
    const all = within(view).getByRole('button', { name: 'All people' });
    expect(customers).toHaveAttribute('aria-pressed', 'true');
    expect(all).toHaveAttribute('aria-pressed', 'false');
    expect(await screen.findByText('Cara Won')).toBeVisible();
    expect(screen.queryByText('Pete Prospect')).toBeNull();
    expect(listUrls(calls).at(-1)!.get('customers')).toBe('1');
    expect(screen.getByText('Showing 1 contact')).toBeVisible();

    await user.click(all);
    expect(await screen.findByText('Pete Prospect')).toBeVisible();
    expect(all).toHaveAttribute('aria-pressed', 'true');
    expect(listUrls(calls).at(-1)!.get('customers')).toBeNull();
    expect(screen.getByText('Showing 2 contacts')).toBeVisible();
    expect(localStorage.getItem(VIEW_KEY)).toBe('1');
  });

  it('a customer row shows the Customer badge, in Customers and in All people', async () => {
    stubApi([CARA, PETE]);
    const user = userEvent.setup();
    render(<Wrap qc={makeClient()}><ContactsList /></Wrap>);
    const cara = (await screen.findByText('Cara Won')).closest('tr')!;
    expect(within(cara).getByText('Customer', { exact: true })).toHaveClass('badge');

    await user.click(screen.getByRole('button', { name: 'All people' }));
    const pete = (await screen.findByText('Pete Prospect')).closest('tr')!;
    expect(within(pete).queryByText('Customer', { exact: true })).toBeNull();
    expect(within(screen.getByText('Cara Won').closest('tr')!).getByText('Customer', { exact: true })).toBeVisible();
  });

  it('with no customers yet, the empty state says to switch to All people', async () => {
    stubApi([PETE]);
    render(<Wrap qc={makeClient()}><ContactsList /></Wrap>);
    expect(await screen.findByText('No customers yet. Switch to All people to see everyone.')).toBeVisible();
  });

  it('adding a contact in Customers switches to All people, so the new person shows (they are not a customer yet)', async () => {
    const calls = stubApi([CARA, PETE]);
    const user = userEvent.setup();
    render(<Wrap qc={makeClient()}><ContactsList /></Wrap>);
    expect(await screen.findByText('Cara Won')).toBeVisible();

    await user.click(screen.getByRole('button', { name: 'Add contact' }));
    const dialog = await screen.findByRole('dialog', { name: 'Add contact' });
    await user.click(within(dialog).getByRole('combobox', { name: /Company/ }));
    await user.click(await within(dialog).findByRole('option', { name: /Meridian Textiles/ }));
    await user.type(within(dialog).getByLabelText(/^First name/), 'Layla');
    await user.type(within(dialog).getByLabelText(/^Last name/), 'Haddad');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));

    expect(await screen.findByText('Layla Haddad')).toBeVisible();
    expect(screen.getByRole('button', { name: 'All people' })).toHaveAttribute('aria-pressed', 'true');
    expect(listUrls(calls).at(-1)!.get('customers')).toBeNull();
    expect(calls.some((c) => c.method === 'POST' && c.url === '/api/contacts')).toBe(true);
  });

  it('remembers All people for the next visit', async () => {
    localStorage.setItem(VIEW_KEY, '1');
    const calls = stubApi([CARA, PETE]);
    render(<Wrap qc={makeClient()}><ContactsList /></Wrap>);
    expect(await screen.findByText('Pete Prospect')).toBeVisible();
    expect(screen.getByRole('button', { name: 'All people' })).toHaveAttribute('aria-pressed', 'true');
    expect(listUrls(calls).every((p) => p.get('customers') === null)).toBe(true);
  });

  it('opens on Customers and still switches when storage is blocked', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
    stubApi([CARA, PETE]);
    const user = userEvent.setup();
    render(<Wrap qc={makeClient()}><ContactsList /></Wrap>);
    expect(await screen.findByText('Cara Won')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'All people' }));
    expect(await screen.findByText('Pete Prospect')).toBeVisible();
  });
});

describe('Company page, Contacts tab', () => {
  it('opens on Customers and switches to All people', async () => {
    const calls = stubApi([CARA, PETE, PRIYA]);
    const user = userEvent.setup();
    render(<Wrap qc={makeClient()}><Tab /></Wrap>);
    expect(await screen.findByText('Cara Won')).toBeVisible();
    expect(screen.queryByText('Pete Prospect')).toBeNull();
    const first = listUrls(calls).at(-1)!;
    expect(first.get('customers')).toBe('1');
    expect(first.get('companyId')).toBe('4');
    expect(within(screen.getByText('Cara Won').closest('tr')!).getByText('Customer', { exact: true })).toHaveClass('badge');

    await user.click(within(screen.getByRole('group', { name: 'Contacts view' })).getByRole('button', { name: 'All people' }));
    expect(await screen.findByText('Pete Prospect')).toBeVisible();
    expect(listUrls(calls).at(-1)!.get('customers')).toBeNull();
    expect(within(screen.getByText('Cara Won').closest('tr')!).getByText('Customer', { exact: true })).toBeVisible();
  });

  it('with no customers yet, the empty state says to switch to All people', async () => {
    stubApi([PETE]);
    render(<Wrap qc={makeClient()}><Tab /></Wrap>);
    expect(await screen.findByText('No customers yet. Switch to All people to see everyone.')).toBeVisible();
  });

  it('adding a contact in Customers switches to All people, so the new person shows', async () => {
    const calls = stubApi([CARA, PETE]);
    const user = userEvent.setup();
    render(<Wrap qc={makeClient()}><Tab /></Wrap>);
    expect(await screen.findByText('Cara Won')).toBeVisible();

    await user.click(screen.getByRole('button', { name: 'Add contact' }));
    const dialog = await screen.findByRole('dialog', { name: 'Add contact' });
    await user.type(within(dialog).getByLabelText(/^First name/), 'Layla');
    await user.type(within(dialog).getByLabelText(/^Last name/), 'Haddad');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));

    expect(await screen.findByText('Layla Haddad')).toBeVisible();
    expect(within(screen.getByRole('group', { name: 'Contacts view' })).getByRole('button', { name: 'All people' })).toHaveAttribute('aria-pressed', 'true');
    expect(listUrls(calls).at(-1)!.get('customers')).toBeNull();
  });

  it('editing a contact in Customers stays on Customers', async () => {
    const calls = stubApi([CARA, PETE]);
    const user = userEvent.setup();
    render(<Wrap qc={makeClient()}><Tab /></Wrap>);
    const cara = (await screen.findByText('Cara Won')).closest('tr')!;

    await user.click(within(cara).getByRole('button', { name: 'Edit Cara Won' }));
    const dialog = await screen.findByRole('dialog', { name: 'Edit contact' });
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Edit contact' })).toBeNull());
    expect(calls.some((c) => c.method === 'PATCH' && c.url === '/api/contacts/1')).toBe(true);

    expect(within(screen.getByRole('group', { name: 'Contacts view' })).getByRole('button', { name: 'Customers' })).toHaveAttribute('aria-pressed', 'true');
    expect(listUrls(calls).at(-1)!.get('customers')).toBe('1');
    expect(screen.queryByText('Pete Prospect')).toBeNull();
  });

  it('every action (edit, make primary, move, deactivate) works in All people', async () => {
    const calls = stubApi([CARA, PETE, PRIYA]);
    const user = userEvent.setup();
    render(<Wrap qc={makeClient()}><Tab /></Wrap>);
    await user.click(await screen.findByRole('button', { name: 'All people' }));
    const pete = (await screen.findByText('Pete Prospect')).closest('tr')!;

    await user.click(within(pete).getByRole('button', { name: 'Edit Pete Prospect' }));
    const edit = await screen.findByRole('dialog', { name: 'Edit contact' });
    expect(within(edit).getByLabelText(/^First name/)).toHaveValue('Pete');
    await user.click(within(edit).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Edit contact' })).toBeNull());

    await user.click(within(pete).getByRole('button', { name: 'Move Pete Prospect' }));
    const move = await screen.findByRole('dialog', { name: /Move/ });
    await user.click(within(move).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /Move/ })).toBeNull());

    await user.click(within(pete).getByRole('button', { name: 'Make Pete Prospect primary' }));
    await user.click(within(await screen.findByRole('dialog', { name: 'Make primary contact?' })).getByRole('button', { name: 'Make primary' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PATCH' && c.url === '/api/contacts/2' && (c.body as { isPrimary?: boolean }).isPrimary === true)).toBe(true));

    await user.click(within(pete).getByRole('button', { name: 'Deactivate Pete Prospect' }));
    await user.click(within(await screen.findByRole('dialog', { name: 'Deactivate contact?' })).getByRole('button', { name: 'Deactivate' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PATCH' && c.url === '/api/contacts/2' && (c.body as { isActive?: boolean }).isActive === false)).toBe(true));
  });
});

describe('Company page: the Contacts tab count follows the view', () => {
  it('counts customers in Customers and everyone in All people', async () => {
    stubApi([CARA, PETE, PRIYA]);
    const user = userEvent.setup();
    render(
      <QueryClientProvider client={makeClient()}>
        <ToastProvider>
          <ConfirmProvider>
            <MemoryRouter initialEntries={['/companies/4#contacts']}>
              <Routes>
                <Route path="/companies/:id" element={<CompanyProfile />} />
              </Routes>
            </MemoryRouter>
          </ConfirmProvider>
        </ToastProvider>
      </QueryClientProvider>,
    );
    const tab = await screen.findByRole('tab', { name: /Contacts/ });
    await waitFor(() => expect(tab).toHaveTextContent(/^Contacts\s*1$/));
    await user.click(within(screen.getByRole('group', { name: 'Contacts view' })).getByRole('button', { name: 'All people' }));
    await waitFor(() => expect(tab).toHaveTextContent(/^Contacts\s*3$/));
    expect(await screen.findByText('Pete Prospect')).toBeVisible();
  });
});
