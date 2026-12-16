ALTER TABLE "tax_filing_case_document_version" DROP CONSTRAINT "document_version_metadata_ck";
--> statement-breakpoint
ALTER TABLE "tax_filing_case_document_version" ADD CONSTRAINT "document_version_metadata_ck" CHECK (jsonb_typeof("tax_filing_case_document_version"."source_metadata") = 'object'
    AND octet_length("tax_filing_case_document_version"."source_metadata"::text) <= 16384
    AND "tax_filing_case_document_version"."source_metadata" ?& ARRAY['taxFilingCaseId','uploaderUserId','document','spousePersonBindingHash','replacesVersionId']
    AND ("tax_filing_case_document_version"."source_metadata" - ARRAY['taxFilingCaseId','uploaderUserId','document','spousePersonBindingHash','replacesVersionId','custody']) = '{}'::jsonb
    AND jsonb_typeof("tax_filing_case_document_version"."source_metadata"->'taxFilingCaseId') = 'string'
    AND "tax_filing_case_document_version"."source_metadata"->>'taxFilingCaseId' = "tax_filing_case_document_version"."tax_filing_case_id"::text
    AND jsonb_typeof("tax_filing_case_document_version"."source_metadata"->'uploaderUserId') = 'string'
    AND "tax_filing_case_document_version"."source_metadata"->>'uploaderUserId' = "tax_filing_case_document_version"."uploader_user_id"
    AND jsonb_typeof("tax_filing_case_document_version"."source_metadata"->'document') = 'object'
    AND jsonb_typeof("tax_filing_case_document_version"."source_metadata"->'spousePersonBindingHash') IN ('null','string')
    AND jsonb_typeof("tax_filing_case_document_version"."source_metadata"->'replacesVersionId') IN ('null','string')
    AND (NOT ("tax_filing_case_document_version"."source_metadata" ? 'custody') OR (
      jsonb_typeof("tax_filing_case_document_version"."source_metadata"->'custody') = 'object'
      AND ("tax_filing_case_document_version"."source_metadata"->'custody') ?& ARRAY['provider','storeId','key','versionId','sha256','sizeBytes','contentType']
      AND (("tax_filing_case_document_version"."source_metadata"->'custody') - ARRAY['provider','storeId','key','versionId','sha256','sizeBytes','contentType']) = '{}'::jsonb
      AND jsonb_typeof("tax_filing_case_document_version"."source_metadata"->'custody'->'provider') = 'string'
      AND jsonb_typeof("tax_filing_case_document_version"."source_metadata"->'custody'->'storeId') = 'string'
      AND jsonb_typeof("tax_filing_case_document_version"."source_metadata"->'custody'->'key') = 'string'
      AND jsonb_typeof("tax_filing_case_document_version"."source_metadata"->'custody'->'sha256') = 'string'
      AND jsonb_typeof("tax_filing_case_document_version"."source_metadata"->'custody'->'contentType') = 'string'
      AND (("tax_filing_case_document_version"."source_metadata"->'custody'->>'provider' = 's3-development'
        AND "tax_filing_case_document_version"."source_metadata"->'custody'->>'storeId' ~ '^s3-development-[0-9a-f]{64}$'
        AND "tax_filing_case_document_version"."source_metadata"->'custody'->>'key' = ('synthetic/quarantine/original/' || "tax_filing_case_document_version"."id"::text))
      OR ("tax_filing_case_document_version"."source_metadata"->'custody'->>'provider' = 's3-intake'
        AND "tax_filing_case_document_version"."source_metadata"->'custody'->>'storeId' ~ '^s3-intake-[0-9a-f]{64}$'
        AND "tax_filing_case_document_version"."source_metadata"->'custody'->>'key' = ('intake/quarantine/original/' || "tax_filing_case_document_version"."id"::text)))
      AND jsonb_typeof("tax_filing_case_document_version"."source_metadata"->'custody'->'versionId') = 'string'
      AND octet_length("tax_filing_case_document_version"."source_metadata"->'custody'->>'versionId') BETWEEN 1 AND 1024
      AND "tax_filing_case_document_version"."source_metadata"->'custody'->>'versionId' <> 'null'
      AND ("tax_filing_case_document_version"."source_metadata"->'custody'->>'versionId') COLLATE "C" ~ '^[!-~]+$'
      AND "tax_filing_case_document_version"."source_metadata"->'custody'->>'sha256' = "tax_filing_case_document_version"."sha256"
      AND jsonb_typeof("tax_filing_case_document_version"."source_metadata"->'custody'->'sizeBytes') = 'number'
      AND "tax_filing_case_document_version"."source_metadata"->'custody'->>'sizeBytes' = "tax_filing_case_document_version"."size_bytes"::text
      AND "tax_filing_case_document_version"."source_metadata"->'custody'->>'contentType' = "tax_filing_case_document_version"."content_type"
    )));
