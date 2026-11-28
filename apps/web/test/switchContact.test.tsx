import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import { SwitchContactModal } from '../src/pages/leads/SwitchContactModal';
import { Wrap, makeClient, makeLead } from './leadFixture';

afterEach(() => vi.unstubAllGlobals());

describe('Switch contact (one lead per person)', () => {
  it('offers only people of the company without a lead of their own, or this lead\'s person', async () => {
    const urls: string[] = [];
    const lead = makeLead();
    const person = lead.contact!;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      urls.push(url);
      return Response.json({ items: [{ ...person, isPrimary: false }], total: 1, page: 1, pageSize: 100 });
    }));
    render(
      <Wrap qc={makeClient()}>
        <SwitchContactModal lead={lead} onClose={() => {}} />
      </Wrap>,
    );
    const dialog = await screen.findByRole('dialog', { name: 'Switch contact' });
    await waitFor(() => expect(within(dialog).getAllByRole('option')).toHaveLength(2));
    const list = urls.find((u) => u.startsWith('/api/contacts?'))!;
    const params = new URL(list, 'http://x').searchParams;
    expect(params.get('companyId')).toBe(String(lead.companyId));
    expect(params.get('freeForLead')).toBe(String(lead.id));
  });
});
