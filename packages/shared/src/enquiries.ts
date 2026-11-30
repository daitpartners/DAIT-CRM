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

/** A row of the enquiries list (Task 3 fills it). */
export interface EnquiryRow {
  number: string;
}

/** One enquiry with everything the side panel shows (Task 3 fills it). */
export type EnquiryDetail = EnquiryRow;
