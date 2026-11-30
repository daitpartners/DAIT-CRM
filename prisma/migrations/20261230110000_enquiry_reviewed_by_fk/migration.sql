-- AddForeignKey: the user who decided a review or marked an enquiry spam (kept as null when the user is deleted).
ALTER TABLE "contact_enquiries" ADD CONSTRAINT "contact_enquiries_reviewed_by_id_fkey" FOREIGN KEY ("reviewed_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
