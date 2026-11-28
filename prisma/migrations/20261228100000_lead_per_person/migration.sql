-- One lead per person (28 Nov 2026).

-- AlterTable
ALTER TABLE "contacts" ADD COLUMN     "customer_since" TIMESTAMP(3);

-- Two leads never share a person; leads without a person are not limited.
CREATE UNIQUE INDEX leads_contact_id_unique ON leads(contact_id) WHERE contact_id IS NOT NULL;
