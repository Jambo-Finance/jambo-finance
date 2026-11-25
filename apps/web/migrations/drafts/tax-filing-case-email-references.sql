-- Additive, unregistered local draft. No grants, runtime activation or prior
-- migration changes. Preserve accepted mail even when capture fails.
CREATE TABLE public.tax_filing_case_email_reference (
  mailbox text NOT NULL,
  delivery_id uuid NOT NULL,
  provider_message_id text NOT NULL,
  recipient_email text NOT NULL,
  expires_at timestamptz NOT NULL,
  internet_message_id text NOT NULL,
  raw_sha256 text,
  raw_store_id text,
  raw_object_key text,
  raw_object_version text,
  raw_byte_count integer,
  source_profile_id text NOT NULL,
  evidence_kind text NOT NULL DEFAULT 'delivered-rfc',
  provider_email_reference text,
  provider_mailagent_key text,
  provider_from_address text,
  provider_processed_at timestamptz,
  provider_delivered_at timestamptz,
  delivery_accepted_at timestamptz,
  delivery_created_at timestamptz,
  captured_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT case_email_reference_pk PRIMARY KEY (mailbox,delivery_id),
  CONSTRAINT case_email_reference_delivery_fk FOREIGN KEY (delivery_id) REFERENCES public.mail_delivery(id) ON DELETE RESTRICT,
  CONSTRAINT case_email_reference_identity_ck CHECK (
    mailbox ~ '^[a-z0-9][a-z0-9-]{0,79}$'
    AND delivery_id::text ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
    AND provider_message_id ~ '^zeptomail:[A-Za-z0-9._:-]+$' AND char_length(provider_message_id) <= 512
    AND recipient_email = lower(recipient_email) AND char_length(recipient_email) <= 320
    AND recipient_email ~ '^[^@[:space:]<>,]+@[^@[:space:]<>,]+$' AND position(chr(59) in recipient_email) = 0
    AND source_profile_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
  ),
  CONSTRAINT case_email_reference_mime_ck CHECK (
    internet_message_id ~ '^<[^[:space:]<>]+@[^[:space:]<>]+>$' AND char_length(internet_message_id) <= 254
  ),
  CONSTRAINT case_email_reference_evidence_ck CHECK ((
    evidence_kind = 'delivered-rfc'
    AND raw_sha256 IS NOT NULL AND raw_store_id IS NOT NULL
    AND raw_object_key IS NOT NULL AND raw_object_version IS NOT NULL AND raw_byte_count IS NOT NULL
    AND raw_sha256 ~ '^[a-f0-9]{64}$' AND raw_byte_count BETWEEN 1 AND 1048576
    AND raw_store_id ~ '^[a-z0-9][a-z0-9-]{0,79}$'
    AND raw_object_key ~ '^[A-Za-z0-9][A-Za-z0-9/_-]{0,239}$'
    AND raw_object_key NOT LIKE '%//%' AND right(raw_object_key,1) <> '/'
    AND raw_object_version <> 'null' AND raw_object_version ~ '^[!-~]+$' AND char_length(raw_object_version) <= 1024
    AND provider_email_reference IS NULL AND provider_mailagent_key IS NULL
    AND provider_from_address IS NULL AND provider_processed_at IS NULL AND provider_delivered_at IS NULL
    AND delivery_accepted_at IS NULL AND delivery_created_at IS NULL
  ) OR (
    evidence_kind = 'zeptomail-api-rfc'
    AND raw_sha256 IS NULL AND raw_store_id IS NULL
    AND raw_object_key IS NULL AND raw_object_version IS NULL AND raw_byte_count IS NULL
    AND provider_email_reference IS NOT NULL AND provider_mailagent_key IS NOT NULL
    AND provider_from_address IS NOT NULL AND provider_processed_at IS NOT NULL AND provider_delivered_at IS NOT NULL
    AND delivery_accepted_at IS NOT NULL AND delivery_created_at IS NOT NULL
    AND ('<' || provider_email_reference || '>') = internet_message_id
    AND provider_mailagent_key ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$'
    AND provider_from_address = lower(provider_from_address) AND char_length(provider_from_address) <= 320
    AND provider_from_address ~ '^[^@[:space:]<>,]+@[^@[:space:]<>,]+$' AND position(chr(59) in provider_from_address) = 0
    AND isfinite(provider_processed_at) AND isfinite(provider_delivered_at)
    AND isfinite(delivery_accepted_at) AND isfinite(delivery_created_at)
    AND provider_processed_at >= delivery_created_at - interval '5 minutes'
    AND provider_processed_at <= delivery_accepted_at + interval '5 minutes'
    AND provider_delivered_at >= provider_processed_at - interval '5 minutes'
    AND delivery_accepted_at >= delivery_created_at AND expires_at > delivery_accepted_at
  )),
  CONSTRAINT case_email_reference_time_ck CHECK (isfinite(expires_at) AND isfinite(captured_at))
);
CREATE INDEX case_email_reference_parent_ix ON public.tax_filing_case_email_reference(mailbox,internet_message_id);
CREATE INDEX case_email_reference_raw_ix ON public.tax_filing_case_email_reference(mailbox,raw_sha256);
