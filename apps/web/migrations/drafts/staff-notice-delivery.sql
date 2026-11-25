CREATE TABLE public.staff_notice_delivery (
  id uuid PRIMARY KEY,
  notice_id uuid,
  test_request_id uuid,
  channel text NOT NULL,
  subscription_id uuid,
  recipient_email text,
  locale text NOT NULL,
  state text NOT NULL DEFAULT 'pending',
  attempts integer NOT NULL DEFAULT 0,
  attempt_token uuid,
  lease_expires_at timestamptz,
  completed_at timestamptz,
  reason text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT staff_notice_delivery_source_ck CHECK ((notice_id IS NOT NULL AND test_request_id IS NULL)
    OR (notice_id IS NULL AND test_request_id IS NOT NULL AND channel = 'push')),
  CONSTRAINT staff_notice_delivery_channel_ck CHECK ((channel = 'email' AND subscription_id IS NULL
    AND recipient_email IS NOT NULL AND recipient_email ~ '[^[:space:]]'
    AND recipient_email !~ '[[:cntrl:]]' AND octet_length(recipient_email) <= 320)
    OR (channel = 'push' AND subscription_id IS NOT NULL AND recipient_email IS NULL)),
  CONSTRAINT staff_notice_delivery_locale_ck CHECK (locale IN ('en','sw')),
  CONSTRAINT staff_notice_delivery_attempts_ck CHECK (attempts BETWEEN 0 AND 3),
  CONSTRAINT staff_notice_delivery_state_ck CHECK ((state = 'sending' AND attempt_token IS NOT NULL
    AND lease_expires_at IS NOT NULL AND completed_at IS NULL AND reason IS NULL)
    OR (state = 'pending' AND attempt_token IS NULL AND lease_expires_at IS NULL AND completed_at IS NULL AND reason IS NULL)
    OR (state IN ('accepted','skipped','failed') AND attempt_token IS NULL AND lease_expires_at IS NULL
      AND completed_at IS NOT NULL AND ((state = 'accepted' AND reason IS NULL) OR (state <> 'accepted' AND reason IS NOT NULL))))
);
--> statement-breakpoint
CREATE INDEX staff_notice_delivery_test_recent_ix ON public.staff_notice_delivery (subscription_id, created_at)
  WHERE test_request_id IS NOT NULL;

-- Review-only Case extension, applied after the existing 0017 table when approved.
-- Existing General Support and device-test deliveries retain their scope and IDs.
--> statement-breakpoint
ALTER TABLE public.staff_notice_delivery ADD COLUMN notice_scope text NOT NULL DEFAULT 'general-support';
--> statement-breakpoint
ALTER TABLE public.staff_notice_delivery ADD CONSTRAINT staff_notice_delivery_scope_ck
  CHECK (notice_scope IN ('general-support','tax-filing-case')
    AND (notice_scope <> 'tax-filing-case' OR (notice_id IS NOT NULL AND channel = 'email')));
