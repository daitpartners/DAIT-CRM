/* Website enquiries (release 1D): what the daitpartners.com Contact Us forms post, the stored statuses, and the views. */
import { z } from 'zod';

/** The processing statuses an enquiry is stored with. */
export const ENQUIRY_STATUSES = [
  'Processed', 'Processed · existing company', 'Processed · existing lead', 'Needs review', 'Spam',
] as const;
export type EnquiryStatus = (typeof ENQUIRY_STATUSES)[number];

/** The Contact Enquiries screen tabs: All · Processed · Enrichment pending · Needs review · Spam. */
export type EnquiryTab = 'all' | 'processed' | 'pending' | 'review' | 'spam';

/** One processing step on an enquiry's trace. */
export interface EnquiryTraceStep {
  at: string;
  text: string;
}

const required = (max: number) => z.string().trim().min(1).max(max);
/** Optional text: trimmed; '' (or whitespace) becomes undefined. */
const optional = (max: number) =>
  z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.string().trim().max(max).optional(),
  );

/** A website submission, as POST /api/public/enquiries receives it. */
export const EnquirySubmitSchema = z.object({
  fullName: required(120),
  email: z.string().trim().max(160).email(),
  phone: optional(40),
  companyName: required(160),
  website: optional(200),
  message: required(5000),
  consent: z.literal(true),
  sourcePage: optional(300),
  visitorIp: optional(64),
});
export type EnquirySubmit = z.infer<typeof EnquirySubmitSchema>;

/**
 * Company research statuses that show a processed enquiry as "Enrichment pending": queued or running only. "Not
 * started" is not pending (research is not automatic: nothing is waiting), so it shows as Processed.
 */
export const ENQUIRY_PENDING_RESEARCH = ['Pending', 'Processing'] as const;

/** What the list shows as the processing status: the stored status, or "Enrichment pending". */
export type EnquiryShownStatus = EnquiryStatus | 'Enrichment pending';

/** A row of the enquiries list (GET /api/enquiries). */
export interface EnquiryRow {
  number: string;
  fullName: string;
  email: string;
  companyName: string;
  phone: string | null;
  message: string;
  /** ISO time. */
  submittedAt: string;
  status: EnquiryStatus;
  /** "Enrichment pending" for a processed enquiry whose company's research is queued or running. */
  shownStatus: EnquiryShownStatus;
  lead: { id: number; number: string } | null;
}

/** GET /api/enquiries: the rows of one tab (newest first) and every tab's count (not narrowed by the search). */
export interface EnquiryList {
  items: EnquiryRow[];
  counts: Record<EnquiryTab, number>;
}

/** One enquiry with everything the side panel shows (GET /api/enquiries/:number). */
export interface EnquiryDetail extends EnquiryRow {
  website: string | null;
  sourcePage: string | null;
  spamCheck: string;
  trace: EnquiryTraceStep[];
  contact: { id: number; name: string } | null;
  company: { id: number; number: string; name: string } | null;
  /** The linked lead's status, null without a lead. */
  leadStatus: string | null;
  /** The review candidates (Needs review), in stored order. */
  candidates: { id: number; number: string; name: string }[];
}

/** POST /api/enquiries/:number/resolve: an existing company (a candidate or any other) or a new company. */
export const EnquiryResolveSchema = z.object({
  companyId: z.union([z.number().int().positive(), z.literal('new')]),
});
export type EnquiryResolve = z.infer<typeof EnquiryResolveSchema>;

/** GET /api/enquiries query: tab (default all) and search. */
export const EnquiryListQuerySchema = z.object({
  tab: z.enum(['all', 'processed', 'pending', 'review', 'spam']).default('all'),
  s: z.string().trim().max(200).optional(),
});
