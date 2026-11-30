# Website enquiries (release 1D) — design

Date: 30 Nov 2026. Owner: Deepak. Picks up release 1D, parked on 22 Nov 2026. Builds on "one lead per person"
(live as `308bc2a`) and the import follow-ups (live as `387f593`).

## Why

The two Contact Us forms on daitpartners.com send an email through Mailjet, which the whole team receives. Nothing
reaches the CRM, so a website enquiry is not a lead until someone types it in. The owner wants every submission to
arrive in the CRM **and** in the email at the same time, with both website forms changed to match the CRM's form
exactly ("I need to match this with CRM"). The team agrees between themselves who takes each enquiry, as it does today
with the email.

## Owner's decisions (30 Nov 2026)

1. **Both, in parallel:** every submission from either website form (the Contact page form and the "enquiry dock"
   pop-up on every page) is sent by email through Mailjet **and** stored in the CRM. The email keeps working on its own.
2. **Both forms match the CRM form** (prototype `public/contact.html`), and anything else is removed: Full name\*,
   Business email\*, Phone, Company name\*, Company website, Requirement / message\*, the consent tick box, and the
   hidden honeypot. Removed: "What do you need?" (deliverable), Deadline, Budget, Brand assets, the hidden
   `deliverable` / `journey` fields of the pop-up.
3. **No Country field.**
4. **Owner:** no allocation rule runs. A website lead at a company whose main lead has an owner takes that owner (as
   every new person at a company does since one lead per person; that owner is notified). Otherwise — a new company,
   or a company whose lead has no owner — the lead is **unassigned**: unassigned leads are already visible to every
   user (Sales Representatives see their own and unassigned leads), and the team assigns it by hand.
5. **No language rules** for now (no allocation by language).
6. The owner accepted my proposals (below, marked "accepted").

## How it works today (facts)

- `daitpartners.com` (static site, `/Users/mac/Documents/DAIT-Partners/DAIT-Partners-V1`, not a git repo; built by
  `node build.mjs`, deployed by rsync to `/home/daitpartners.com/public_html` on the same server as the CRM).
  - `/contact/` form (`src/pages/contact.html`, `src/assets/js/contact.js`): name, email, company, deliverable,
    deadline, budget, assets[], notes, honeypot `website`. The Holiday 2026 pop-up links to
    `/contact/?offer=holiday-2026#brief-form`, where `contact.js` pre-selects a deliverable and pre-fills the notes.
  - Enquiry dock on every page (`src/assets/js/site.js`): name, email, phone, description, honeypot `website`, hidden
    deliverable (page name) and journey.
  - Both post to `static/contact.php`: honeypot, 5 per IP per hour, then (1) adds the person to a Mailjet contact list,
    (2) sends the notification email to `to_email` (and optionally a confirmation to the visitor). It answers success
    when either leg worked. Keys live in `/home/daitpartners.com/dait-config/mailjet.php`, outside the web root.
- CRM: no public endpoint yet. Ready: the CSRF guard exempts `/api/public/`; `leads.enquiry_id` exists (plain column);
  lead source "Website Contact Form" is a lookup value; the Reports "Enquiry conversion" card counts leads with that
  source. The live CRM listens on `127.0.0.1:3090` on the same server.

## Approaches considered

- **A. `contact.php` passes the submission to the CRM, server to server (chosen).** Same server, a shared secret key,
  the email path untouched. One request from the visitor; spam checks stay where they are.
- B. The visitor's browser posts to both `contact.php` and the CRM. Rejected: ad blockers and cross-site rules can drop
  the CRM call silently, and the CRM would need its own spam defence facing the internet.
- C. The CRM serves the form (the original 1D plan, `crm.daitpartners.com/contact`) and sends the email. Rejected:
  moves the Mailjet logic, loses the site's own design, and the owner wants the existing forms changed, not replaced.

## Design

### 1. Website (daitpartners.com)

- **Contact page form** and **enquiry dock**: exactly the six fields + consent + honeypot, labels as the prototype
  (Full name, Business email, Phone number, Company name, Company website, Requirement / message, consent text from
  `public/contact.html`, without the privacy-policy link: the site has no privacy page, so the text is "I agree that
  DAIT Partners may contact me about this enquiry and store my details."). Required: name, business email, company name, message, consent. Field names posted:
  `fullName`, `email`, `phone`, `companyName`, `website`, `message`, `consent`, honeypot `honeypot` (the honeypot moves
  off `website`, which becomes the real Company website field). The dock also posts `sourcePage` (the page path).
  Styling stays the site's own; only the fields change.
- **Holiday 2026 offer link:** the offer is pre-filled into Requirement / message (there is no deliverable any more).
- **`contact.php`:** reads the new field names; validation as today plus company name, message and consent; honeypot
  and rate limit unchanged. Then three independent legs: Mailjet contact list (as today), **CRM** (new), Mailjet email
  (as today, its table lists the six fields and the source page). It tells the visitor it worked when **any** leg
  worked. The CRM leg: `POST http://127.0.0.1:3090/api/public/enquiries` with header `X-Enquiry-Key: <secret>`, JSON
  body of the six fields + consent + `sourcePage` + `visitorIp` (from `CF-Connecting-IP`, else `REMOTE_ADDR`), timeout
  5 s; a failure is written to the PHP error log (status code only) and never shown to the visitor. The secret sits in
  `/home/daitpartners.com/dait-config/crm.php` (outside the web root).
- The email subject becomes `New enquiry from <name> (<company>)`.

### 2. CRM: receiving an enquiry

- `POST /api/public/enquiries`: the only unauthenticated write. Accepted only with the right `X-Enquiry-Key`
  (constant-time compare; env `WEBSITE_ENQUIRY_KEY`; no key set = endpoint off, 404) and only from `127.0.0.1`.
  Validates lengths and the email; answers within ~1 s with `{ ok, number }`.
- New table `contact_enquiries`: number `ENQ-0001` upward, the submitted fields (full name, email, phone, company
  name, website, message, consent, source page, visitor IP, submitted at) — **immutable**, enforced by a database
  trigger that rejects UPDATE of the submitted columns — plus processing columns: status, spam check, trace (list of
  steps with times), lead / contact / company ids, review candidates, reviewed by / at.
- **Matching** (the rules decided on 21 Nov, adjusted for one lead per person):
  1. **The person is known** (an active contact with that business email, case-insensitive):
     - they have their own lead → no new lead; the enquiry links to that lead, adds a timeline line
       "Website enquiry ENQ-… · <first words of the message>" (system), and status "Processed · existing lead". The
       lead's status, owner, source and archive state are not changed, and its `enquiry_id` keeps the first enquiry
       (my call: a person decides whether to reopen a Lost or archived lead; the notification names the lead and its
       status, e.g. "existing lead LD-1640 (Lost)");
     - they have no lead → their lead is created at their company (`createLeadForPerson`, as Add contact does).
  2. **The company is known by the business-email domain** (free-mail domains such as gmail.com never match) → a new
     contact at that company and their own lead.
  3. **Uncertain** (no email-domain match, but the typed website's domain, or the company name — case and punctuation
     ignored, or the same company-name key the CRM stores for duplicates: accents folded, legal forms such as Ltd /
     S.A. dropped — matches one or more companies; or a known phone) → **Needs review**: no lead yet; the candidates
     are stored and shown.
  4. **Nothing matches** → new company (name, website; country empty; its domain from the business email, else from
     the typed website), new contact, new lead.
  An enquiry someone marked Spam or decided before its processing ran is left as it is (final review).
- **The new lead:** type Lead, source "Website Contact Form", status New, owner as decision 4, no allocation, outreach
  language as `createLeadForPerson` copies it from the company's main lead at an existing company, English at a new
  company (changeable on the lead page; nothing is decided by it), no import batch, country empty,
  `enquiry_id` set, created by: none (system). A person at an existing company gets their lead through
  `createLeadForPerson` (owner copied from the company's main lead) with source, type and status set explicitly as
  above; a new company's lead has no owner. Its timeline: "Lead created" and the website enquiry line with the
  message. No follow-up task.
- **Notification (accepted):** every active user gets a CRM notification "New website enquiry ENQ-… from <name>
  (<company>)" linking to the enquiry. For Needs review the text says it needs review. When the lead has an owner, the
  owner's notification says so ("… · your lead LD-…").
- **Spam (accepted):** the website's honeypot and rate limit stay the filter; a honeypot hit never reaches the CRM.
  In the CRM anyone can mark an enquiry **Spam**; that changes only its status (its lead, if any, is not touched).

### 3. CRM: Contact Enquiries screen (prototype `js/views-enquiries.js`)

- Sidebar item **Contact Enquiries** (after Contacts, as the prototype orders it), visible to every user; route
  `/enquiries` and `/enquiries/:number`.
- As the prototype: tabs All · Processed · Enrichment pending · Needs review · Spam with counts; search on number, name,
  email, company; table Enquiry ID, Name, Email, Company, Phone, Requirement, Submitted, Processing status, Lead; the
  side panel with the read-only original submission ("🔒 Original submission · read only", Source page, Spam check),
  the Manual review card for Needs review (pick a candidate company or "Create a new company", then "Confirm and create
  lead"), the Processing trace, and Linked records.
- The prototype's "Open public form ↗" button opens `https://daitpartners.com/contact/`.
- A review that picks an existing company follows decision 4 (the company's owner, else unassigned).
- "Enrichment pending" = processed, and the company's research is queued or running (`Pending`, `Processing`); a
  company never researched (`Not started`) shows as Processed, since research is not automatic.
- After "Confirm and create lead" the toast says "Lead LD-… created from ENQ-…" (or "ENQ-… added to lead LD-…" when
  the enquiry joined an existing lead), and the lead opens only when the deciding user may see it.
- Who may decide a review or mark spam: every user (my call: they all see website leads; each decision is audited).

### 4. Reports and the rest

- The Reports "Enquiry conversion" card (Enquiries received, Spam blocked, Leads created, Awaiting manual review)
  reads from `contact_enquiries` (my call: an enquiry that joins an existing lead still counts as received).
- Audit: enquiry received (system), review decided, marked spam.
- Logs carry ids and counts only, never names, emails or messages.

## Not in scope

- A country or language on website leads; allocation of website leads.
- Automatic research of the new company (it can be started from the company page as today).
- A confirmation email to the visitor beyond what `contact.php` already does (`send_confirmation`, unchanged).
- CAPTCHA / Turnstile.

## Left to the builder

Table and column names, the trigger, the free-mail domain list, the review-candidate query, how "Enrichment pending"
is computed from the lead's enrichment status, page layout details within the prototype, the website's JS changes,
test names. Keep the CRM's patterns (`createLeadForPerson`, `notifyUser`, `audit`, lookups) and the site's existing
`contact.php` structure (legs independent, keys outside the web root).
