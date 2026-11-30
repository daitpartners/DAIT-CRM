import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium, expect, test } from '@playwright/test';
import { MAYA, signInAs } from '../fixtures';
import { PARITY_OUT, PARITY_VIEWPORT, captureParity } from './_shared';

/**
 * Prototype parity for Contact Enquiries (release 1D, prototype V.enquiries). Six enquiries, one of each status the
 * screen shows, are written straight into the e2e database on the seeded companies and leads (the public intake
 * cannot make every status on demand): Enrichment pending (Northwind, research running), Needs review (two candidates),
 * Processed (Orbit), Processed · existing company and Processed · existing lead (Meridian), and Spam. The company
 * research states are put back and the enquiries deleted afterwards. The Northwind lead is shown as a lead from the
 * first enquiry (its "Original enquiry" card) and unlinked again. The prototype side opens prototype/index.html.
 */
const DB = process.env.E2E_DATABASE_URL ?? 'postgresql://mac@localhost:5432/dait_crm_e2e';
const PROTO = pathToFileURL(resolve(dirname(fileURLToPath(import.meta.url)), '../../../../prototype/index.html')).href;
const sql = (q: string) => execFileSync('psql', [DB, '-Atc', q], { encoding: 'utf8' }).trim();
/** Scrolls every table to its right edge (Processing status and Lead columns). */
const scrollTablesRight = () => document.querySelectorAll('.tbl').forEach((el) => (el.scrollLeft = el.scrollWidth));
const lit = (v: string | number | null) => (v === null ? 'NULL' : typeof v === 'number' ? String(v) : `'${v.replace(/'/g, "''")}'`);

type Seed = {
  name: string; email: string; phone: string | null; company: string; website: string | null; message: string; at: string;
  status: string; spam?: string; trace: string[]; lead?: string; co?: string; candidates?: string[];
};

test('enquiries parity: prototype and app side by side, every status', async ({ page }) => {
  const co = (number: string) => Number(sql(`SELECT id FROM companies WHERE number = ${lit(number)}`));
  const leadOf = (number: string) => Number(sql(`SELECT id FROM leads WHERE company_id = ${co(number)} ORDER BY id LIMIT 1`));
  const research = sql(`SELECT string_agg(number || '=' || ai_research_status, ',') FROM companies WHERE number IN ('CO-0318','CO-0245','CO-0310')`);
  sql(`UPDATE companies SET ai_research_status = 'Processing' WHERE number = 'CO-0318'`);
  sql(`UPDATE companies SET ai_research_status = 'Completed' WHERE number IN ('CO-0245','CO-0310')`);

  const seeds: Seed[] = [
    {
      name: 'Priya Raman', email: 'priya.raman@northwindlogistics.in', phone: '+91 98220 41178', company: 'Northwind Logistics',
      website: 'https://northwindlogistics.in', at: '2026-11-18T09:42:00Z', status: 'Processed · existing company', lead: 'CO-0318', co: 'CO-0318',
      message: 'We run three warehouses in Maharashtra and want help assessing automation options and vendor selection. Would like a call this week.',
      trace: ['Validated and stored', 'Matched company #1 by email domain', 'Created lead LD-1001 (owner user #2)', 'Notified 5 users'],
    },
    {
      name: 'Daniel Okoro', email: 'd.okoro@gmail.com', phone: null, company: 'Meridian Textile', website: null, at: '2026-11-18T08:15:00Z',
      status: 'Needs review', candidates: ['CO-0245', 'CO-0310'],
      message: 'Looking for a partner to set up a customer billing system for our distribution business.',
      trace: ['Validated and stored', 'Possible companies #3, #5: needs review', 'Notified 5 users'],
    },
    {
      name: 'Lena Vogel', email: 'lena@orbitfintech.de', phone: '+49 30 221 0098', company: 'Orbit Fintech', website: 'https://orbitfintech.de',
      at: '2026-11-17T16:30:00Z', status: 'Processed', lead: 'CO-0310', co: 'CO-0310',
      message: 'Need a quote for ERP implementation, 40 users across two offices.',
      trace: ['Validated and stored', 'No matching contact or company', 'Created lead LD-1003 (unassigned)', 'Notified 5 users'],
    },
    {
      name: 'Sarah Okafor', email: 's.okafor@meridiantextiles.co.uk', phone: '+44 161 555 0193', company: 'Meridian Textiles', website: null,
      at: '2026-11-14T11:02:00Z', status: 'Processed · existing company', lead: 'CO-0245', co: 'CO-0245',
      message: 'Follow-up on our conversation about supply chain visibility at the Manchester event.',
      trace: ['Validated and stored', 'Matched company #3 by email domain', 'Created lead LD-1002 (unassigned)', 'Notified 5 users'],
    },
    {
      name: 'crypto_king_88', email: 'win@free-prizes.biz', phone: null, company: '—', website: null, at: '2026-11-13T03:11:00Z',
      status: 'Spam', message: 'CLICK HERE to claim your prize…', trace: ['Validated and stored', 'No matching contact or company', 'Marked spam by user #1'],
    },
    {
      name: 'Tom Hale', email: 'tom.hale@meridiantextiles.co.uk', phone: null, company: 'Meridian Textiles', website: 'https://meridiantextiles.co.uk',
      at: '2026-11-12T14:48:00Z', status: 'Processed · existing lead', lead: 'CO-0245', co: 'CO-0245',
      message: 'Exploring export market entry support for the UK and Ireland.',
      trace: ['Validated and stored', 'Matched contact #4 with lead LD-1002', "Added the enquiry to lead LD-1002's timeline (lead unchanged)"],
    },
  ];
  const numbers: string[] = [];
  for (const s of seeds) {
    const trace = JSON.stringify(s.trace.map((text) => ({ at: s.at, text })));
    const candidates = JSON.stringify((s.candidates ?? []).map(co));
    numbers.push(sql(`INSERT INTO contact_enquiries (full_name, email, phone, company_name, website, message, consent, source_page, submitted_at,
        status, spam_check, trace, lead_id, company_id, review_candidates)
      VALUES (${lit(s.name)}, ${lit(s.email)}, ${lit(s.phone)}, ${lit(s.company)}, ${lit(s.website)}, ${lit(s.message)}, true, '/contact/',
        ${lit(s.at)}, ${lit(s.status)}, ${lit(s.spam ?? 'Passed')}, ${lit(trace)}::jsonb, ${s.lead ? leadOf(s.lead) : 'NULL'},
        ${s.co ? co(s.co) : 'NULL'}, ${lit(candidates)}::jsonb)
      RETURNING number`).split('\n')[0]!);
  }

  try {
    await signInAs(page, MAYA);
    await page.goto('/enquiries');
    await expect(page.getByRole('heading', { name: 'Contact Enquiries', level: 1 })).toBeVisible();
    await expect(page.getByRole('row').filter({ hasText: numbers[0]! })).toHaveClass(/sel/);
    await expect(page.getByRole('complementary', { name: numbers[0]! })).toBeVisible();
    for (const status of ['Enrichment pending', 'Needs review', 'Processed', 'Processed · existing company', 'Processed · existing lead', 'Spam']) {
      await expect(page.locator('tbody .badge').filter({ hasText: new RegExp(`^${status}$`) }).first()).toBeVisible();
    }
    await captureParity(page, 'enquiries');
    // The table scrolls sideways at this width: the status and Lead columns, scrolled into view.
    await page.evaluate(scrollTablesRight);
    await captureParity(page, 'enquiries-scrolled');
    await page.goto(`/enquiries/${numbers[1]}`);
    await expect(page.getByRole('heading', { name: 'Manual review required' })).toBeVisible();
    await captureParity(page, 'enquiries-review');

    // The lead page of a lead from an enquiry: the "Original enquiry" side card (prototype LD-2041).
    const northwind = leadOf('CO-0318');
    const enquiryId = sql(`SELECT id FROM contact_enquiries WHERE number = ${lit(numbers[0]!)}`);
    sql(`UPDATE leads SET enquiry_id = ${enquiryId} WHERE id = ${northwind}`);
    await page.goto(`/leads/${northwind}`);
    await expect(page.getByRole('heading', { name: /^Original enquiry/ })).toBeVisible();
    await captureParity(page, 'lead-enquiry');

    // The prototype, same viewport, fresh context (it keeps its data in localStorage).
    const browser = await chromium.launch();
    const proto = await (await browser.newContext({ viewport: PARITY_VIEWPORT })).newPage();
    mkdirSync(PARITY_OUT, { recursive: true });
    for (const [hash, name, scroll] of [
      ['#/enquiries', 'enquiries', false], ['#/enquiries', 'enquiries-scrolled', true], ['#/enquiries/ENQ-0771', 'enquiries-review', false],
      ['#/leads/LD-2041', 'lead-enquiry', false],
    ] as const) {
      await proto.goto(`${PROTO}${hash}`);
      await proto.waitForTimeout(500);
      if (scroll) await proto.evaluate(scrollTablesRight);
      await proto.screenshot({ path: join(PARITY_OUT, `${name}-proto.png`), fullPage: true });
    }
    await browser.close();
  } finally {
    sql(`UPDATE leads SET enquiry_id = NULL WHERE company_id = ${co('CO-0318')}`);
    sql(`DELETE FROM contact_enquiries WHERE number IN (${numbers.map(lit).join(',')})`);
    for (const pair of research.split(',')) {
      const [number, status] = pair.split('=');
      sql(`UPDATE companies SET ai_research_status = ${lit(status!)} WHERE number = ${lit(number!)}`);
    }
  }
});
