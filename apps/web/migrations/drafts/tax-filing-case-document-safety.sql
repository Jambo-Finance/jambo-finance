-- UNREGISTERED / UNAPPLIED domain draft. No runtime activation or role creation.
-- Retained original, attempts and results are append-only. Services require
-- native current-user, Case, participant/assignment and exact-version admission.
BEGIN;

CREATE TABLE tax_filing_case_document_version (
  id uuid PRIMARY KEY,
  tax_filing_case_id uuid NOT NULL REFERENCES tax_filing_case(id) ON DELETE RESTRICT,
  uploader_user_id text NOT NULL REFERENCES "user"(id) ON DELETE RESTRICT,
  upload_request_id uuid NOT NULL,
  document_id text NOT NULL,
  sha256 text NOT NULL,
  size_bytes bigint NOT NULL,
  content_type text NOT NULL,
  source_binding_sha256 text NOT NULL,
  policy_sha256 text NOT NULL,
  source_metadata jsonb NOT NULL,
  receipt jsonb NOT NULL,
  storage_reference uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT document_version_document_ck CHECK (octet_length(document_id) BETWEEN 1 AND 256
    AND document_id !~ '[[:cntrl:][:space:]]'),
  CONSTRAINT document_version_hashes_ck CHECK (sha256 ~ '^[0-9a-f]{64}$'
    AND source_binding_sha256 ~ '^[0-9a-f]{64}$' AND policy_sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT document_version_size_ck CHECK (size_bytes BETWEEN 1 AND 9007199254740991),
  CONSTRAINT document_version_content_type_ck CHECK (content_type IN ('application/pdf','image/jpeg','image/png')),
  CONSTRAINT document_version_metadata_ck CHECK (jsonb_typeof(source_metadata) = 'object'
    AND octet_length(source_metadata::text) <= 16384
    AND source_metadata ?& ARRAY['taxFilingCaseId','uploaderUserId','document','spousePersonBindingHash','replacesVersionId']
    AND (source_metadata - ARRAY['taxFilingCaseId','uploaderUserId','document','spousePersonBindingHash','replacesVersionId']) = '{}'::jsonb
    AND jsonb_typeof(source_metadata->'taxFilingCaseId') = 'string'
    AND source_metadata->>'taxFilingCaseId' = tax_filing_case_id::text
    AND jsonb_typeof(source_metadata->'uploaderUserId') = 'string'
    AND source_metadata->>'uploaderUserId' = uploader_user_id
    AND jsonb_typeof(source_metadata->'document') = 'object'
    AND jsonb_typeof(source_metadata->'spousePersonBindingHash') IN ('null','string')
    AND jsonb_typeof(source_metadata->'replacesVersionId') IN ('null','string')),
  CONSTRAINT document_version_receipt_ck CHECK (jsonb_typeof(receipt) = 'object'
    AND octet_length(receipt::text) <= 4096
    AND receipt ?& ARRAY['documentId','versionId','sha256','sizeBytes','state']
    AND jsonb_typeof(receipt->'documentId') = 'string'
    AND jsonb_typeof(receipt->'versionId') = 'string'
    AND jsonb_typeof(receipt->'sha256') = 'string'
    AND jsonb_typeof(receipt->'sizeBytes') = 'number'
    AND jsonb_typeof(receipt->'state') = 'string'
    AND receipt->>'documentId' = document_id AND receipt->>'versionId' = id::text
    AND receipt->>'sha256' = sha256 AND receipt->>'sizeBytes' = size_bytes::text
    AND receipt->>'state' = 'received'),
  CONSTRAINT document_version_time_ck CHECK (isfinite(created_at))
);
CREATE UNIQUE INDEX document_version_upload_request_uq ON tax_filing_case_document_version(uploader_user_id,upload_request_id);
CREATE UNIQUE INDEX document_version_case_id_uq ON tax_filing_case_document_version(tax_filing_case_id,id);
CREATE UNIQUE INDEX document_version_case_document_id_uq ON tax_filing_case_document_version(tax_filing_case_id,document_id,id);
CREATE UNIQUE INDEX document_version_source_uq ON tax_filing_case_document_version(id,sha256,source_binding_sha256,policy_sha256);
CREATE UNIQUE INDEX document_version_storage_uq ON tax_filing_case_document_version(storage_reference);
CREATE INDEX document_version_case_ix ON tax_filing_case_document_version(tax_filing_case_id,created_at,id);

-- The sole mutable pointer. Writers lock Case UPDATE, require the caller's exact
-- replacesVersionId/current revision and CAS this row. No latest/first/last guess.
-- Initial insert requires absence; an exact retry must never reset the pointer.
CREATE TABLE tax_filing_case_document_current (
  tax_filing_case_id uuid NOT NULL,
  document_id text NOT NULL,
  version_id uuid NOT NULL,
  revision integer NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT document_current_pk PRIMARY KEY(tax_filing_case_id,document_id),
  CONSTRAINT document_current_version_fk FOREIGN KEY(tax_filing_case_id,document_id,version_id)
    REFERENCES tax_filing_case_document_version(tax_filing_case_id,document_id,id) ON DELETE RESTRICT,
  CONSTRAINT document_current_revision_ck CHECK (revision > 0),
  CONSTRAINT document_current_time_ck CHECK (isfinite(updated_at))
);

CREATE TABLE tax_filing_case_document_processing_attempt (
  id uuid PRIMARY KEY,
  version_id uuid NOT NULL,
  source_sha256 text NOT NULL,
  source_binding_sha256 text NOT NULL,
  attempt_number integer NOT NULL,
  policy_sha256 text NOT NULL,
  processor_id text NOT NULL,
  lease_token uuid NOT NULL,
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  deadline_at timestamptz NOT NULL,
  CONSTRAINT document_attempt_source_fk FOREIGN KEY(version_id,source_sha256,source_binding_sha256,policy_sha256)
    REFERENCES tax_filing_case_document_version(id,sha256,source_binding_sha256,policy_sha256) ON DELETE RESTRICT,
  CONSTRAINT document_attempt_number_ck CHECK (attempt_number BETWEEN 1 AND 3),
  CONSTRAINT document_attempt_hashes_ck CHECK (source_sha256 ~ '^[0-9a-f]{64}$'
    AND source_binding_sha256 ~ '^[0-9a-f]{64}$' AND policy_sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT document_attempt_processor_ck CHECK (octet_length(processor_id) BETWEEN 1 AND 128
    AND processor_id !~ '[[:cntrl:][:space:]]'),
  CONSTRAINT document_attempt_time_ck CHECK (isfinite(started_at) AND isfinite(deadline_at) AND deadline_at > started_at)
);
CREATE UNIQUE INDEX document_attempt_number_uq ON tax_filing_case_document_processing_attempt(version_id,attempt_number);
CREATE UNIQUE INDEX document_attempt_lease_uq ON tax_filing_case_document_processing_attempt(lease_token);
CREATE UNIQUE INDEX document_attempt_exact_uq ON tax_filing_case_document_processing_attempt
  (id,version_id,source_sha256,source_binding_sha256,policy_sha256,processor_id,lease_token);
CREATE INDEX document_attempt_deadline_ix ON tax_filing_case_document_processing_attempt(deadline_at,id);

CREATE TABLE tax_filing_case_document_processing_result (
  attempt_id uuid PRIMARY KEY,
  version_id uuid NOT NULL,
  source_sha256 text NOT NULL,
  source_binding_sha256 text NOT NULL,
  policy_sha256 text NOT NULL,
  processor_id text NOT NULL,
  lease_token uuid NOT NULL,
  outcome text NOT NULL,
  reason text NOT NULL,
  checked_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  valid_until timestamptz NOT NULL,
  provenance jsonb NOT NULL,
  derivative_manifest jsonb NOT NULL,
  CONSTRAINT document_result_attempt_fk FOREIGN KEY
    (attempt_id,version_id,source_sha256,source_binding_sha256,policy_sha256,processor_id,lease_token)
    REFERENCES tax_filing_case_document_processing_attempt
    (id,version_id,source_sha256,source_binding_sha256,policy_sha256,processor_id,lease_token) ON DELETE RESTRICT,
  CONSTRAINT document_result_outcome_ck CHECK (outcome IN ('safe','blocked','failed')),
  CONSTRAINT document_result_reason_ck CHECK (octet_length(reason) BETWEEN 1 AND 128
    AND reason !~ '[[:cntrl:][:space:]]'),
  CONSTRAINT document_result_time_ck CHECK (isfinite(checked_at) AND isfinite(valid_until)
    AND valid_until > checked_at AND valid_until <= checked_at + interval '24 hours'),
  CONSTRAINT document_result_provenance_ck CHECK (jsonb_typeof(provenance) = 'object'
    AND octet_length(provenance::text) BETWEEN 3 AND 65536),
  CONSTRAINT document_result_derivative_ck CHECK (jsonb_typeof(derivative_manifest) = 'array'
    AND octet_length(derivative_manifest::text) <= 524288
    AND ((outcome = 'safe' AND jsonb_array_length(derivative_manifest) > 0
      AND jsonb_path_query_array(derivative_manifest, '$[*] ? (@.type() == "object")') = derivative_manifest)
      OR (outcome <> 'safe' AND derivative_manifest = '[]'::jsonb)))
);
CREATE INDEX document_result_version_ix ON tax_filing_case_document_processing_result(version_id,checked_at,attempt_id);

CREATE TABLE tax_filing_case_document_preview_grant (
  id uuid PRIMARY KEY,
  tax_filing_case_id uuid NOT NULL,
  version_id uuid NOT NULL,
  user_id text NOT NULL REFERENCES "user"(id) ON DELETE RESTRICT,
  membership_revision integer NOT NULL,
  purpose text NOT NULL,
  granted_by_user_id text NOT NULL REFERENCES "user"(id) ON DELETE RESTRICT,
  grant_reason text NOT NULL,
  granted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  revoked_by_user_id text REFERENCES "user"(id) ON DELETE RESTRICT,
  revocation_reason text,
  CONSTRAINT document_preview_version_fk FOREIGN KEY(tax_filing_case_id,version_id)
    REFERENCES tax_filing_case_document_version(tax_filing_case_id,id) ON DELETE RESTRICT,
  CONSTRAINT document_preview_membership_ck CHECK (membership_revision > 0),
  CONSTRAINT document_preview_purpose_ck CHECK (purpose = 'preview'),
  CONSTRAINT document_preview_reason_ck CHECK (octet_length(grant_reason) BETWEEN 1 AND 1024
    AND grant_reason ~ '[^[:space:]]'),
  CONSTRAINT document_preview_time_ck CHECK (isfinite(granted_at) AND isfinite(expires_at) AND expires_at > granted_at),
  CONSTRAINT document_preview_revocation_ck CHECK (
    (revoked_at IS NULL AND revoked_by_user_id IS NULL AND revocation_reason IS NULL)
    OR (revoked_at IS NOT NULL AND revoked_by_user_id IS NOT NULL AND revocation_reason IS NOT NULL
      AND isfinite(revoked_at) AND revoked_at >= granted_at
      AND octet_length(revocation_reason) BETWEEN 1 AND 1024 AND revocation_reason ~ '[^[:space:]]'))
);
CREATE UNIQUE INDEX document_preview_active_grant_uq
  ON tax_filing_case_document_preview_grant(tax_filing_case_id,version_id,user_id,purpose) WHERE revoked_at IS NULL;

-- No role names are substituted and no privileges are granted by this draft.
-- An independently reviewed fixture/deployment must apply AND verify this matrix:
--   web/capture: SELECT five tables; INSERT original version/current pointer;
--     UPDATE current.version_id/revision/updated_at ONLY for explicit CAS replacement.
--   worker: SELECT version/current/attempt/result; INSERT attempt/result only.
--   preview reader: SELECT only, with current native/domain service admission.
--   controlled grant writer: SELECT/INSERT preview grant, and column UPDATE on
--     revoked_at/revoked_by_user_id/revocation_reason ONLY. Grant identity,
--     membership generation, scope, purpose and expiry are never updated.
-- No role receives UPDATE/DELETE/TRUNCATE on version, attempt or result. Neither
-- web nor worker receives grant INSERT/UPDATE, schema ownership or bypass rights.
-- No role receives DELETE/TRUNCATE on the current pointer; its Case/document
-- identity columns are never updatable. All final safety/preview predicates must
-- join the exact current pointer; an old safe result cannot release a replacement.
-- Grant INSERT/revoke takes the SAME Case UPDATE fence before authority change;
-- authorized reads take Case SHARE, then fresh ordinary grant SELECT/final guard.
-- No schema owner is used as the tested runtime role. Service writes never hold
-- Case/authority locks across processor or storage I/O. This draft has no trigger,
-- queue registration, grant-admin route, real custody adapter or data backfill.
COMMIT;
