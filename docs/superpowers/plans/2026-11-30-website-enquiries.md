# Website Enquiries (release 1D) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every submission from the two daitpartners.com Contact Us forms is stored in the CRM as an immutable enquiry
(and a lead when the match is certain) while the Mailjet email keeps going out, and staff work enquiries on a Contact
Enquiries screen that matches the prototype.

**Architecture:** The website's `contact.php` gains a third, independent leg that posts the submission server-to-server
to `POST http://127.0.0.1:3090/api/public/enquiries` with a shared key. The CRM stores a `contact_enquiries` row
(submitted columns immutable by trigger), matches it to a person / company, creates or links the lead, notifies every
user, and serves list / detail / review / spam routes to a new React screen.

**Tech Stack:** Fastify 5, Prisma 6 / Postgres, zod (`@dait-crm/shared`), React 18 + TanStack Query, vitest; the website
is static HTML/JS built by `node build.mjs` with PHP 8 `contact.php`.

**Spec:** `docs/superpowers/specs/2026-11-30-website-enquiries-design.md`

## Global Constraints

- Repos: CRM `~/Documents/DAIT-CRM/CRM-DAIT` (git; work on branch `website-enquiries`); website
  `~/Documents/DAIT-Partners/DAIT-Partners-V1` (NOT git: copy every file you change to
  `<scratchpad>/website-backup/` before editing it).
- API tests: `cd apps/api && PATH=/opt/homebrew/opt/node@24/bin:$PATH TZ=Europe/London npx vitest run <file>`; never the
  whole suite at once (the host stalls). Web tests the same from `apps/web`. `npm run typecheck` from the repo root must
  pass (it also runs the i18n check: every new `t('…')` phrase needs es and fr in `apps/web/src/locales/{es,fr}.json`).
- Form fields (both website forms), posted names in brackets: Full name\* (`fullName`), Business email\* (`email`),
  Phone number (`phone`), Company name\* (`companyName`), Company website (`website`), Requirement / message\*
  (`message`), consent\* (`consent`), honeypot (`honeypot`); the dock also posts `sourcePage`.
- Consent text, exactly: `I agree that DAIT Partners may contact me about this enquiry and store my details.`
- Lead source value: `Website Contact Form`. Lead type `Lead`, status `New`. Created by: null (system).
- Owner rule: a person at a company whose main lead (`mainLeadOf`) has an owner gets that owner (via
  `createLeadForPerson`); a new company's lead, or a company whose main lead has no owner, is unassigned. No
  allocation rules run. Outreach language: for an existing company, what `createLeadForPerson` copies from the
  company's main lead; for a new company, `en` (controller ruling, final review). Import batch: always cleared
  (`importBatch: null`) on the website lead.
- Enquiry numbers `ENQ-0001` upward (4 digits zero-padded, wider when past 9999).
- Statuses stored: `Processed`, `Processed · existing company`, `Processed · existing lead`, `Needs review`, `Spam`.
- Mail privacy and logs: logs and CLI output carry ids and counts only, never names, emails or messages.
- New npm dependencies: none.
- UI: live app styles only; the screen must match `prototype/js/views-enquiries.js` — check side-by-side screenshots
  (prototype vs app, same viewport) before calling the screen done.
- Commit trailers: `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>` and
  `Claude-Session: https://claude.ai/code/session_01GKS9Jmtrg6EmfFh6J9p9ci`. Never commit `Reference/`.

## Review Focus

1. A request reaching `/api/public/enquiries` through the public proxy (OpenLiteSpeed forwards from 127.0.0.1 with an
   `X-Forwarded-For` header) must be refused even with the right key — only a direct loopback call without
   `X-Forwarded-For` is accepted. (Task 2 test.)
2. The same person submitting twice: the second enquiry joins their lead (one lead per person), never a unique
   violation or a second lead. (Task 2 test.)
3. A free-mail address (gmail.com) with a company name that matches nothing creates a new company and lead; it never
   links to another gmail user's company. (Task 2 test.)
4. Concurrent submissions from two new people at one new company name: no duplicate-company crash; each submission is
   stored even if matching fails (the enquiry row is written first, in its own transaction). (Task 2 test.)
5. The CRM leg failing (CRM down / 5xx / timeout) never changes what the visitor sees nor stops the Mailjet email.
   (Task 5 check.)

---

### Task 1: Enquiry table, immutability and shared types

**Files:**
- Create: `prisma/migrations/20261230100000_contact_enquiries/migration.sql`
- Modify: `prisma/schema.prisma` (new `ContactEnquiry` model; relation fields only where noted)
- Create: `packages/shared/src/enquiries.ts`; Modify: `packages/shared/src/index.ts` (export it)
- Modify: `docs/MIGRATIONS.md` (row 30)
- Test: `apps/api/test/enquiryTable.test.ts`, `packages/shared/test/enquiries.test.ts`

**Interfaces:**
- Produces (Prisma `ContactEnquiry`, table `contact_enquiries`): `id`, `number` (default `next_enquiry_number()`),
  submitted: `fullName`, `email`, `phone?`, `companyName`, `website?`, `message`, `consent` (bool), `sourcePage?`,
  `visitorIp?`, `submittedAt`; processing: `status`, `spamCheck` (default `'Passed'`), `trace` (Json array of
  `{ at: string; text: string }`), `leadId?`, `contactId?`, `companyId?`, `reviewCandidates` (Json array of company ids,
  default `[]`), `reviewedById?`, `reviewedAt?`. FK `lead_id`/`contact_id`/`company_id` `ON DELETE SET NULL`.
- Produces (shared): `EnquirySubmitSchema` (zod: fullName 1–120, email valid ≤160, phone ≤40 optional, companyName
  1–160, website ≤200 optional, message 1–5000, consent literal true, sourcePage ≤300 optional, visitorIp ≤64
  optional; strings trimmed, empty optional → undefined); `ENQUIRY_STATUSES`; `EnquiryTab = 'all' | 'processed' |
  'pending' | 'review' | 'spam'`; `EnquiryRow`, `EnquiryDetail` view types (Task 3 fills them).

- [ ] **Step 1: Write the failing tests.** `enquiryTable.test.ts`: (a) two inserts get `ENQ-0001`, `ENQ-0002`;
  (b) `UPDATE contact_enquiries SET message = 'x'` (and each other submitted column) raises; (c) updating `status`,
  `trace`, `lead_id` succeeds. `enquiries.test.ts`: the schema trims, rejects `consent: false`, a bad email, an empty
  company name, and turns `phone: ''` into undefined.
- [ ] **Step 2: Run them; expect failures** (no table / no export).
- [ ] **Step 3: Write the migration:** `enquiry_number_seq`, `next_enquiry_number()` returning
  `'ENQ-' || lpad(n::text, 4, '0')`, the table, indexes on `(status)`, `(email)`, `(submitted_at)`, and a
  `BEFORE UPDATE` trigger raising when any submitted column `IS DISTINCT FROM` its old value. Add the model to
  `schema.prisma` (and `leads.enquiry_id` stays a plain column). Add the shared module. Add the MIGRATIONS.md row.
- [ ] **Step 4: Run** `npx prisma migrate dev` against the test DB as the repo's tests expect, then both test files;
  expect PASS. `npx prisma migrate diff` must show only the known `leads_contact_id_unique` drop (migration 29).
- [ ] **Step 5: Commit** `feat(enquiries): contact_enquiries table, immutable submitted columns, shared schema`.

### Task 2: Receiving an enquiry (public endpoint, matching, lead, notifications)

**Files:**
- Create: `apps/api/src/enquiries/intake.ts`, `apps/api/src/routes/publicEnquiries.ts`
- Modify: `apps/api/src/app.ts` (register under `/api`), `docs/ENVIRONMENT.md` (`WEBSITE_ENQUIRY_KEY`)
- Test: `apps/api/test/enquiryIntake.test.ts`

**Interfaces:**
- Consumes: Task 1 model and `EnquirySubmitSchema`; `createLeadForPerson`, `mainLeadOf` (`apps/api/src/leads/person.ts`);
  `notifyUser` (`leads/notify.ts`); `audit` (`audit.ts`); `domainOf`, `isFreeMail` (`@dait-crm/shared` normalise).
- Produces: `receiveEnquiry(input: EnquirySubmit): Promise<{ id: number; number: string; status: EnquiryStatus;
  leadId: number | null }>`; `createEnquiryLead(tx, enquiry, companyId: number | null): Promise<{ leadId; contactId;
  companyId }>` (reused by Task 3's review); `enquiryCandidates(tx, enquiry): Promise<number[]>`.

Rules (spec §2): insert the enquiry first in its own transaction (status `Needs review` until processed, trace
"Validated and stored"); then process in a second transaction under `pg_advisory_xact_lock(3004, hash(lower(email)))`:
1. active contact with that business email (case-insensitive) → has a lead: link, timeline line on that lead
   (`activityType 'enquiry'`, title `Website enquiry ENQ-… · <first 80 chars of message>`, `relatedType
   'enquiry'`, `byUserId null`), status `Processed · existing lead`, lead untouched; no lead: `createLeadForPerson`,
   status `Processed · existing company`.
2. company by business-email domain (`companies.domain`, skipped for free-mail) → new contact (first / last name split
   on the first space) + `createLeadForPerson`; status `Processed · existing company`.
3. else candidates = companies whose `domain` = typed website's domain, or whose name normalised (lowercase, letters and
   digits only) equals the company name normalised, or an active contact with the same normalised phone → any found:
   status `Needs review`, `reviewCandidates` = their ids, no lead.
4. else new company (name, website, domain when free, country `''`), new contact, new lead (unassigned).
New leads: source `Website Contact Form`, type `Lead`, status `New`, `enquiryId` set, `createdById` null, the enquiry
timeline line added after "Lead created". Notify every active user: `New website enquiry ENQ-… from <name> (<company>)`
(+ ` · needs review` / ` · existing lead LD-… (<status>)`; the owner's copy ends ` · your lead LD-…`), link
`/enquiries/ENQ-…`. Audit `create` on the enquiry (userId null). Trace lines name each step (ids, never addresses).

Route: `POST /api/public/enquiries`, 404 when `WEBSITE_ENQUIRY_KEY` unset; 403 unless `request.socket.remoteAddress` is
loopback **and** there is no `x-forwarded-for` header **and** `x-enquiry-key` matches (`crypto.timingSafeEqual`);
422 on schema failure; 200 `{ ok: true, number }`. Rate limit 30/min (the `@fastify/rate-limit` already registered).

- [ ] **Step 1: Write the failing tests** (names; assertions use the spec's values):
  - `refuses without the key, with a wrong key, and through the proxy (x-forwarded-for) even with the key`
  - `a new person at a new company: company, contact, unassigned lead (Website Contact Form, Lead, New, enquiryId),
    status Processed, timeline line, every active user notified with link /enquiries/ENQ-0001`
  - `a new person whose email domain is a known company with an owned lead: their own lead with that owner; the owner's
    notification says your lead`
  - `a known person with a lead (even Lost and archived): no new lead, timeline line added, status/owner/source/archive
    unchanged, status Processed · existing lead, notification names the lead and its status`
  - `a known person without a lead: their lead is created`
  - `a gmail address with an unknown company name: new company and lead; never linked to another gmail company`
  - `a company name or typed website matching a company (no email-domain match): Needs review with candidates, no lead`
  - `the same person twice: one lead, two enquiries`
  - `processing failure (forced throw in step 2) still leaves the enquiry stored as Needs review with its trace`
  - `two new people at the same new company name at once: both stored, no unhandled error`
- [ ] **Step 2: Run; expect failures.**
- [ ] **Step 3: Implement** `intake.ts` and the route; document `WEBSITE_ENQUIRY_KEY` in ENVIRONMENT.md (generated on the
  server, `openssl rand -hex 32`, same value in `/home/daitpartners.com/dait-config/crm.php`).
- [ ] **Step 4: Run; expect PASS.** Also run `test/leadPerPerson*.test.ts` / `person` tests touched by any change.
- [ ] **Step 5: Commit** `feat(enquiries): public intake endpoint with matching, leads and notifications`.

### Task 3: Staff routes and reports

**Files:**
- Create: `apps/api/src/routes/enquiries.ts`; Modify: `apps/api/src/app.ts`, `apps/api/src/routes/reports.ts`
- Modify: `packages/shared/src/enquiries.ts` (view types)
- Test: `apps/api/test/enquiryRoutes.test.ts`, update `apps/api/test/reports*.test.ts`

**Interfaces:**
- Consumes: Task 2 `createEnquiryLead`, `enquiryCandidates`.
- Produces (all `requireUser`, every role):
  - `GET /api/enquiries?tab=&s=` → `{ items: EnquiryRow[]; counts: Record<EnquiryTab, number> }`, newest first, search on
    number, name, email, company (case-insensitive). `EnquiryRow = { number; fullName; email; companyName; phone;
    message; submittedAt; status; shownStatus; lead: { id; number } | null }`. `shownStatus` = `Enrichment pending`
    for a processed enquiry whose company's `ai_research_status` is `Not started`, `Pending` or `Processing`, else
    `status`. Tabs: processed = processed and not pending; pending = processed and pending; review; spam; all.
  - `GET /api/enquiries/:number` → `EnquiryDetail` = row + `website`, `sourcePage`, `spamCheck`, `trace`, `contact`
    `{ id; name } | null`, `company` `{ id; number; name } | null`, `leadStatus`, `candidates: { id; number; name }[]`.
  - `POST /api/enquiries/:number/resolve` `{ companyId: number | 'new' }` → only for `Needs review` (409 otherwise);
    `companyId` must be one of the candidates or any existing company; creates the lead by the owner rule
    (`createEnquiryLead`), or links to the person's lead when the email now belongs to a person with a lead; status
    `Processed` / `Processed · existing company`; `reviewedBy/At`; trace + audit; returns `{ leadId }`.
  - `POST /api/enquiries/:number/spam` → status `Spam`, trace + audit; its lead untouched; 409 when already Spam.
  - `GET /api/reports` `enquiries`: `received` (all), `spamBlocked` (Spam), `leadsCreated` (enquiries whose lead has
    `enquiryId` = theirs), `awaitingReview` (Needs review), `matchedExisting` (`Processed · existing company` +
    `Processed · existing lead`).
- Update the comment at the top of `reports.ts` (the table exists now).

- [ ] **Step 1: Write the failing tests:** list counts per tab and search; a Sales Representative sees the list and
  detail; resolve with a candidate (owner rule), with `'new'`, twice → 409; spam → status and the lead unchanged; report
  counts for one enquiry of each kind.
- [ ] **Step 2: Run; expect failures.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run; expect PASS** (plus the reports test file).
- [ ] **Step 5: Commit** `feat(enquiries): staff list, detail, review, spam and report counts`.

### Task 4: Contact Enquiries screen

**Files:**
- Create: `apps/web/src/pages/enquiries/EnquiriesPage.tsx`, `apps/web/src/api/enquiries.ts`
- Modify: `apps/web/src/router.tsx` (`enquiries`, `enquiries/:number`), `apps/web/src/components/Sidebar.tsx` (item
  `/enquiries`, label `Contact Enquiries`, after Contacts, every role; reuse an existing icon), locales es/fr,
  `apps/web/src/styles/app.css` only for what the prototype needs and the live styles lack
- Test: `apps/web/test/enquiries.test.tsx`

**Interfaces:**
- Consumes: Task 3 routes and view types.

Layout and copy exactly as `prototype/js/views-enquiries.js`: topbar `Contact Enquiries` / `Every submission from the
daitpartners.com Contact Us form, stored as an immutable record`, search `Search name, email, company…`, button
`Open public form ↗` → `https://daitpartners.com/contact/` (new tab); tabs with counts (`Needs review` count styled
`bad`); the table columns; the side panel (badge `🔒 Original submission · read only`, the kv list, the note `Later
edits to the company or contact never change this record.`), the `Manual review required` card with `Link to company`
(candidates first, then every company, then `Create a new company`) and `Confirm and create lead` (then go to the
lead), `Processing trace`, `Linked records`. Add a `Mark as spam` button in the side panel (spec: anyone can mark
spam), confirmation first, styled as the app's secondary buttons. Status badges as `enqBadge` in `prototype/js/ui.js`. The lead page timeline must show
the new `enquiry` activity line (title linked to `/enquiries/ENQ-…`) with an existing icon; add a test for it in
`apps/web/test/leadPage.test.tsx`.

- [ ] **Step 1: Write the failing tests:** renders rows and counts; selecting a row shows the read-only panel; the review
  card confirms and navigates to `/leads/:id`; spam asks for confirmation then posts; search filters.
- [ ] **Step 2: Run; expect failures.**
- [ ] **Step 3: Implement**, with es/fr translations.
- [ ] **Step 4: Run the test and `npm run typecheck`; expect PASS.** Take side-by-side screenshots (prototype
  `#/enquiries` vs app `/enquiries`, same viewport, with seeded enquiries of each status) and fix differences.
- [ ] **Step 5: Commit** `feat(enquiries): Contact Enquiries screen as the prototype`.

### Task 5: Website forms and `contact.php`; runbook

**Files (website, back up first):**
- Modify: `src/pages/contact.html` (the brief form → the six fields + consent + honeypot), `src/assets/js/contact.js`
  (validation for the new fields; Holiday 2026 offer pre-fills only `message`), `src/assets/js/site.js` (enquiry dock →
  the same fields, posts `sourcePage` = `location.pathname`), the dock / form CSS only where the new fields need it,
  `static/contact.php`, `deploy/crm-config.example.php` (new; `<?php return ['url' => 'http://127.0.0.1:3090/api/public/enquiries', 'key' => '…'];`)
- Modify (CRM repo): `docs/DEPLOYMENT.md` (a "Website enquiries: deploy runbook" section), `docs/PENDING.md`,
  `docs/DAIT-CRM-Specification-v2.md` (module 3 marked built as designed on 30 Nov)

`contact.php`: read the new names; validate name, email, company name, message, consent; honeypot `honeypot` (filled →
pretend success, drop); rate limit unchanged; legs in order (1) Mailjet list (properties: full_name, phone, company), (2)
**CRM** (JSON POST with `X-Enquiry-Key`, 5 s timeout; config from `../dait-config/crm.php`, missing config = leg skipped
and logged), (3) Mailjet email (table: the six fields + Source page; subject `New enquiry from <name> (<company>)`;
ReplyTo the visitor). Success to the visitor when any leg worked. Error log lines carry status codes only.

- [ ] **Step 1: Back up** the files listed above into `<scratchpad>/website-backup/` (same relative paths).
- [ ] **Step 2: Change the forms and scripts;** `node build.mjs` must finish without errors.
- [ ] **Step 3: Change `contact.php`;** `php -l static/contact.php` clean.
- [ ] **Step 4: Check locally:** run the CRM API locally with `WEBSITE_ENQUIRY_KEY=test` and
  `php -S 127.0.0.1:8099 -t dist` with a temporary `dait-config/` beside `dist` (Mailjet keys dummy, CRM url pointing at
  the local API); submit both forms in a browser (Playwright): the enquiry appears in the CRM; with the CRM stopped the
  visitor still sees success (Mailjet leg reports its own failure in the log, as dummy keys fail) — record the result.
  Screenshot both forms at 1280 px and 390 px.
- [ ] **Step 5: Write the runbook:** generate the key on the server, put it in the CRM `.env` (`WEBSITE_ENQUIRY_KEY`)
  and `/home/daitpartners.com/dait-config/crm.php` (owner `daitp5393`, mode 640), deploy CRM first, then the website
  (backup tar in /root, `rsync -az --delete --exclude dait-config --exclude Client dist/ …`, `chown -R daitp5393:nobody`),
  then one real test submission and where to see it (CRM Enquiries + the email); rollback for each side.
- [ ] **Step 6: Commit** (CRM repo docs only) `docs(enquiries): website enquiries runbook, pending, spec status`.
