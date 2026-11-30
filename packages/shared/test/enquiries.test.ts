import { EnquirySubmitSchema, ENQUIRY_STATUSES } from '../src/enquiries';

const base = {
  fullName: 'Ana Ruiz', email: 'ana@acme.example', companyName: 'Acme', message: 'We need a website.', consent: true,
};

test('trims strings and keeps the submitted fields', () => {
  const r = EnquirySubmitSchema.parse({
    ...base, fullName: '  Ana Ruiz ', email: ' ana@acme.example ', companyName: ' Acme ', message: ' Hello ',
    phone: ' +44 20 ', website: ' acme.example ', sourcePage: ' /contact/ ', visitorIp: ' 203.0.113.9 ',
  });
  expect(r).toEqual({
    fullName: 'Ana Ruiz', email: 'ana@acme.example', companyName: 'Acme', message: 'Hello', consent: true,
    phone: '+44 20', website: 'acme.example', sourcePage: '/contact/', visitorIp: '203.0.113.9',
  });
});

test('empty optional fields become undefined', () => {
  const r = EnquirySubmitSchema.parse({ ...base, phone: '', website: '   ', sourcePage: '', visitorIp: '' });
  expect(r.phone).toBeUndefined();
  expect(r.website).toBeUndefined();
  expect(r.sourcePage).toBeUndefined();
  expect(r.visitorIp).toBeUndefined();
});

test('consent must be true', () => {
  expect(EnquirySubmitSchema.safeParse({ ...base, consent: false }).success).toBe(false);
  expect(EnquirySubmitSchema.safeParse({ ...base, consent: 'true' }).success).toBe(false);
  const { consent: _c, ...noConsent } = base;
  expect(EnquirySubmitSchema.safeParse(noConsent).success).toBe(false);
});

test('rejects a bad email, an empty company name and blank required fields', () => {
  expect(EnquirySubmitSchema.safeParse({ ...base, email: 'not-an-email' }).success).toBe(false);
  expect(EnquirySubmitSchema.safeParse({ ...base, companyName: '' }).success).toBe(false);
  expect(EnquirySubmitSchema.safeParse({ ...base, companyName: '   ' }).success).toBe(false);
  expect(EnquirySubmitSchema.safeParse({ ...base, fullName: '' }).success).toBe(false);
  expect(EnquirySubmitSchema.safeParse({ ...base, message: ' ' }).success).toBe(false);
});

test('enforces length limits', () => {
  const ok = (over: Record<string, unknown>) => EnquirySubmitSchema.safeParse({ ...base, ...over }).success;
  expect(ok({ fullName: 'a'.repeat(120) })).toBe(true);
  expect(ok({ fullName: 'a'.repeat(121) })).toBe(false);
  expect(ok({ email: `${'a'.repeat(150)}@b.example` })).toBe(true);
  expect(ok({ email: `${'a'.repeat(151)}@b.example` })).toBe(false);
  expect(ok({ phone: '1'.repeat(41) })).toBe(false);
  expect(ok({ companyName: 'a'.repeat(160) })).toBe(true);
  expect(ok({ companyName: 'a'.repeat(161) })).toBe(false);
  expect(ok({ website: 'a'.repeat(201) })).toBe(false);
  expect(ok({ message: 'a'.repeat(5000) })).toBe(true);
  expect(ok({ message: 'a'.repeat(5001) })).toBe(false);
  expect(ok({ sourcePage: 'a'.repeat(301) })).toBe(false);
  expect(ok({ visitorIp: 'a'.repeat(65) })).toBe(false);
});

test('lists the stored statuses', () => {
  expect(ENQUIRY_STATUSES).toEqual([
    'Processed', 'Processed · existing company', 'Processed · existing lead', 'Needs review', 'Spam',
  ]);
});
