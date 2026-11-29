import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { LeadSummary } from '../src/api/leads';
import { keys, type Me } from '../src/api/queries';
import { ToastProvider } from '../src/components/Toast';
import { I18nProvider } from '../src/i18n';
import { LeadsList } from '../src/pages/leads/LeadsList';

const manager: Me = {
  id: 4, email: 'neha@daitpartners.com', name: 'Neha Kapoor', role: 'Manager', language: 'en', timezone: 'Europe/London',
  dateFormat: 'DD/MM/YYYY', rights: ['manage_leads', 'view_all_leads', 'import_leads'],
};

const lead = (id: number, extra: Partial<LeadSummary>): LeadSummary => ({
  id, number: `LD-10${id}`, leadType: 'Prospect', companyName: `Company ${id}`, companyId: null, company: null, contact: null,
  country: 'India', outreachLanguage: 'en', city: null, leadSource: 'Import', status: 'New', priority: 'Medium', assignedTo: null,
  nextFollowUp: null, isOverdue: false, archivedAt: null, createdAt: '2026-11-26T14:05:00.000Z', importBatch: null, importBatchId: null,
  updatedAt: '2026-11-26T14:05:00.000Z', ...extra,
} as LeadSummary);

const items = [
  lead(1, { importBatch: 'IMPORT-2026-11-22', importBatchId: 7, createdBy: { id: 9, name: 'Deepak Singh' } }),
  lead(2, { importBatch: 'CSV-20261120-0915', importBatchId: null, createdBy: { id: 9, name: 'Deepak Singh' } }),
  lead(3, { createdBy: { id: 4, name: 'Neha Kapoor' }, contact: { id: 31, name: 'Amanda Reyes', email: null, linkedinUrl: 'https://www.linkedin.com/in/amanda' } }),
  lead(4, { createdBy: null }),
];

function renderList(me: Me) {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.startsWith('/api/leads?')) {
      return Response.json({
        items, total: items.length, page: 1, pageSize: 50,
        tiles: { newThisWeek: 0, followUpsDueToday: 0, unassigned: 0, unassignedProspects: 0, overdue: 0 },
        counts: { all: 3, leads: 0, prospects: 3, mine: 0, overdue: 0, unassigned: 3 },
      });
    }
    if (url === '/api/users') return Response.json({ items: [] });
    if (url === '/api/mailboxes') return Response.json({ mine: null });
    throw new Error(`unexpected fetch ${url}`);
  }));
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.me, me);
  qc.setQueryData(keys.lookups, { country: [], lead_source: [], lead_status: [] });
  render(
    <QueryClientProvider client={qc}>
      <I18nProvider>
        <ToastProvider>
          <MemoryRouter initialEntries={['/leads']}>
            <Routes>
              <Route path="/leads" element={<LeadsList />} />
            </Routes>
          </MemoryRouter>
        </ToastProvider>
      </I18nProvider>
    </QueryClientProvider>,
  );
}

const createdCell = (number: string) => {
  const row = screen.getByRole('link', { name: number }).closest('tr')!;
  const cells = within(row).getAllByRole('cell');
  return cells[cells.length - 1]!;
};

afterEach(() => vi.unstubAllGlobals());

/** The header texts, sort arrows and spacing removed (the checkbox column has none). */
const headers = () => screen.getAllByRole('columnheader').map((th) => (th.textContent ?? '').replace(/[↑↓\s]+/g, ' ').trim()).filter((x) => x !== '');

describe('Leads list columns (one lead per person, owner decision 5)', () => {
  it('the leads table shows the columns in the owner\'s order', async () => {
    renderList(manager);
    await screen.findByText('Company 1');
    expect(headers()).toEqual([
      'Lead ID', 'Lead Name', 'Company Name', 'Language', 'Type', 'Source', 'Status', 'Country', 'Priority', 'Assigned to',
      'Next follow-up', 'Created by',
    ]);
    // Lead Name and Created by sort (Lead Name by the person, Created by by the creator's name).
    expect(screen.getByRole('button', { name: /Lead Name/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Created by/ })).toBeInTheDocument();
    // The created-date filter stays.
    expect(screen.getByLabelText('Created', { exact: true })).toBeInTheDocument();
  });

  it('cells follow the headers: the person (LinkedIn icon kept) or "No contact yet", the company, then the creator', async () => {
    renderList(manager);
    await screen.findByText('Company 1');
    const cells = (number: string) => within(screen.getByRole('link', { name: number }).closest('tr')!).getAllByRole('cell');
    const withPerson = cells('LD-103');
    // Checkbox, Lead ID, Lead Name, Company Name …
    expect(withPerson[2]).toHaveTextContent(/^Amanda Reyes$/);
    expect(within(withPerson[2]!).getByRole('link', { name: 'LinkedIn profile' })).toHaveAttribute('href', 'https://www.linkedin.com/in/amanda');
    expect(withPerson[3]).toHaveTextContent(/^Company 3$/);
    expect(withPerson[8]).toHaveTextContent(/^India$/); // Country after Status
    expect(cells('LD-101')[2]).toHaveTextContent(/^No contact yet$/);
  });

  it('in Spanish', async () => {
    renderList({ ...manager, language: 'es' });
    await screen.findByText('Company 1');
    expect(headers()).toEqual([
      'ID del lead', 'Nombre del lead', 'Nombre de la empresa', 'Idioma', 'Tipo', 'Fuente', 'Estado', 'País', 'Prioridad', 'Asignado a',
      'Próximo seguimiento', 'Creado por',
    ]);
  });

  it('en français', async () => {
    renderList({ ...manager, language: 'fr' });
    await screen.findByText('Company 1');
    expect(headers()).toEqual([
      'ID du lead', 'Nom du lead', 'Nom de l’entreprise', 'Langue', 'Type', 'Source', 'Statut', 'Pays', 'Priorité', 'Attribué à',
      'Prochaine relance', 'Créé par',
    ]);
  });
});

describe('Leads list: Created by shows who created the lead and the upload it came from', () => {
  it('the creator\'s name; an import links its batch number to the Data manager; no creator shows "—"', async () => {
    renderList(manager);
    await screen.findByText('Company 1');
    const imported = createdCell('LD-101');
    expect(imported).toHaveClass('muted', 'nowrap');
    expect(imported).toHaveTextContent(/^Deepak SinghIMPORT-2026-11-22$/);
    const link = within(imported).getByRole('link', { name: 'Import batch IMPORT-2026-11-22' });
    expect(link).toHaveAttribute('href', '/leads/import/manager?batch=7');
    expect(link).toHaveClass('cell-sub');

    // An older CSV import (not in the Data manager): the number as plain text.
    const csv = createdCell('LD-102');
    expect(within(csv).queryByRole('link')).toBeNull();
    expect(within(csv).getByText('CSV-20261120-0915')).toHaveAttribute('title', 'Import batch CSV-20261120-0915');
    // A lead made by hand: the name only; no creator: a dash.
    expect(createdCell('LD-103')).toHaveTextContent(/^Neha Kapoor$/);
    expect(createdCell('LD-104')).toHaveTextContent(/^—$/);
    expect(within(createdCell('LD-104')).getByText('—')).toHaveClass('dim');
  });

  it('in Spanish', async () => {
    renderList({ ...manager, language: 'es' });
    await screen.findByText('Company 1');
    expect(within(createdCell('LD-101')).getByRole('link', { name: 'Lote de importación IMPORT-2026-11-22' })).toBeInTheDocument();
  });
});
