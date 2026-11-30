-- Website enquiries (release 1D). Enquiry numbers: ENQ-0001, ENQ-0002, ... (4 digits zero-padded, wider past 9999).
-- Created before the table so the column default resolves.
CREATE SEQUENCE enquiry_number_seq START 1;

-- lpad truncates to the given width, so the width grows with the number: ENQ-9999, then ENQ-10000.
CREATE FUNCTION next_enquiry_number() RETURNS text LANGUAGE sql AS
$$ SELECT 'ENQ-' || lpad(n::text, greatest(4, length(n::text)), '0') FROM (SELECT nextval('enquiry_number_seq') AS n) s $$;

-- CreateTable
CREATE TABLE "contact_enquiries" (
    "id" SERIAL NOT NULL,
    "number" TEXT NOT NULL DEFAULT next_enquiry_number(),
    "full_name" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "phone" TEXT,
    "company_name" TEXT NOT NULL,
    "website" TEXT,
    "message" TEXT NOT NULL,
    "consent" BOOLEAN NOT NULL,
    "source_page" TEXT,
    "visitor_ip" TEXT,
    "submitted_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "status" TEXT NOT NULL,
    "spam_check" TEXT NOT NULL DEFAULT 'Passed',
    "trace" JSONB NOT NULL DEFAULT '[]',
    "lead_id" INTEGER,
    "contact_id" INTEGER,
    "company_id" INTEGER,
    "review_candidates" JSONB NOT NULL DEFAULT '[]',
    "reviewed_by_id" INTEGER,
    "reviewed_at" TIMESTAMP(3),

    CONSTRAINT "contact_enquiries_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "contact_enquiries_number_key" ON "contact_enquiries"("number");

-- CreateIndex
CREATE INDEX "contact_enquiries_status_idx" ON "contact_enquiries"("status");

-- CreateIndex
CREATE INDEX "contact_enquiries_email_idx" ON "contact_enquiries"("email");

-- CreateIndex
CREATE INDEX "contact_enquiries_submitted_at_idx" ON "contact_enquiries"("submitted_at");

-- AddForeignKey
ALTER TABLE "contact_enquiries" ADD CONSTRAINT "contact_enquiries_lead_id_fkey" FOREIGN KEY ("lead_id") REFERENCES "leads"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "contact_enquiries" ADD CONSTRAINT "contact_enquiries_contact_id_fkey" FOREIGN KEY ("contact_id") REFERENCES "contacts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "contact_enquiries" ADD CONSTRAINT "contact_enquiries_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER SEQUENCE enquiry_number_seq OWNED BY contact_enquiries.number;

-- What the visitor submitted is never changed: an UPDATE that alters any submitted column (or the number) is refused.
-- Processing columns (status, spam_check, trace, lead/contact/company ids, review_candidates, reviewed_by/at) stay writable.
CREATE FUNCTION contact_enquiries_immutable() RETURNS trigger LANGUAGE plpgsql AS
$$
BEGIN
  IF NEW.number IS DISTINCT FROM OLD.number
     OR NEW.full_name IS DISTINCT FROM OLD.full_name
     OR NEW.email IS DISTINCT FROM OLD.email
     OR NEW.phone IS DISTINCT FROM OLD.phone
     OR NEW.company_name IS DISTINCT FROM OLD.company_name
     OR NEW.website IS DISTINCT FROM OLD.website
     OR NEW.message IS DISTINCT FROM OLD.message
     OR NEW.consent IS DISTINCT FROM OLD.consent
     OR NEW.source_page IS DISTINCT FROM OLD.source_page
     OR NEW.visitor_ip IS DISTINCT FROM OLD.visitor_ip
     OR NEW.submitted_at IS DISTINCT FROM OLD.submitted_at
  THEN
    RAISE EXCEPTION 'contact_enquiries %: the submitted fields are immutable', OLD.number
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER contact_enquiries_immutable
  BEFORE UPDATE ON "contact_enquiries"
  FOR EACH ROW EXECUTE FUNCTION contact_enquiries_immutable();
