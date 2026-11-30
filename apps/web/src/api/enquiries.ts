import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { EnquiryDetail, EnquiryList, EnquiryTab } from '@dait-crm/shared';
import { ApiError, api } from './client';
import { keys } from './queries';

/** One tab of the Contact Enquiries list (newest first) and every tab's count; `s` searches number, name, email, company. */
export function useEnquiries(tab: EnquiryTab, s: string) {
  const params = new URLSearchParams({ tab });
  if (s) params.set('s', s);
  return useQuery({
    queryKey: keys.enquiries(tab, s),
    queryFn: () => api<EnquiryList>(`/api/enquiries?${params.toString()}`),
    placeholderData: keepPreviousData,
  });
}

/** One enquiry with everything the side panel shows; off while none is chosen. */
export function useEnquiry(number: string | undefined) {
  return useQuery({
    queryKey: keys.enquiry(number ?? ''),
    queryFn: () => api<EnquiryDetail>(`/api/enquiries/${encodeURIComponent(number!)}`),
    enabled: Boolean(number),
    // An unknown number is said at once; other failures are retried as usual.
    retry: (count, err) => !(err instanceof ApiError && err.status === 404) && count < 3,
  });
}

/**
 * A decision changes the enquiry (list, counts, panel) and may create or touch a lead, company and contact, and the
 * Reports enquiry card.
 */
function useAfterDecision() {
  const qc = useQueryClient();
  return () =>
    Promise.all([
      qc.invalidateQueries({ queryKey: keys.enquiriesAll }),
      qc.invalidateQueries({ queryKey: keys.leadsAll }),
      qc.invalidateQueries({ queryKey: keys.companiesAll }),
      qc.invalidateQueries({ queryKey: keys.contactsAll }),
      qc.invalidateQueries({ queryKey: ['reports'] }),
    ]);
}

/** Decides a Needs review enquiry: an existing company or a new one. Answers the lead (id, number) it created or joined. */
export function useResolveEnquiry() {
  const after = useAfterDecision();
  return useMutation({
    mutationFn: ({ number, companyId }: { number: string; companyId: number | 'new' }) =>
      api<{ leadId: number; leadNumber: string; created: boolean; visible: boolean }>(`/api/enquiries/${encodeURIComponent(number)}/resolve`, { method: 'POST', body: { companyId } }),
    onSuccess: after,
  });
}

/** Marks an enquiry Spam (only its status changes). */
export function useMarkEnquirySpam() {
  const after = useAfterDecision();
  return useMutation({
    mutationFn: (number: string) => api<{ ok: true }>(`/api/enquiries/${encodeURIComponent(number)}/spam`, { method: 'POST' }),
    onSuccess: after,
  });
}
