ALTER TABLE "tax_filing_case_file_request" ADD COLUMN "instruction" text;
--> statement-breakpoint
ALTER TABLE "tax_filing_case_file_request" ADD CONSTRAINT "case_file_request_instruction_ck" CHECK ("tax_filing_case_file_request"."instruction" IS NULL OR (
    octet_length("tax_filing_case_file_request"."instruction") BETWEEN 1 AND 240
    AND btrim("tax_filing_case_file_request"."instruction") = "tax_filing_case_file_request"."instruction"
    AND "tax_filing_case_file_request"."instruction" !~ '[[:cntrl:]]'));
