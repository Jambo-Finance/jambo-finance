CREATE TABLE public.general_support_staff_notice (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    ticket_id uuid NOT NULL REFERENCES public.general_support_ticket(id) ON DELETE RESTRICT,
    claim_id uuid REFERENCES public.general_support_claim_request(id) ON DELETE RESTRICT,
    kind text NOT NULL,
    source_id uuid NOT NULL,
    recipient_user_id text NOT NULL REFERENCES public."user"(id) ON DELETE RESTRICT,
    recipient_role text NOT NULL,
    staff_revision integer NOT NULL,
    membership_revision integer NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT general_support_staff_notice_shape_ck CHECK (
        (kind IN ('claim-requested','claim-approved','claim-declined','claim-superseded')
            AND claim_id IS NOT NULL AND claim_id = source_id)
        OR (kind IN ('assigned','requester-reply') AND claim_id IS NULL)
    ),
    CONSTRAINT general_support_staff_notice_authority_ck CHECK (
        recipient_role IN ('admin','staff') AND staff_revision > 0 AND membership_revision > 0
        AND (recipient_role <> 'admin' OR staff_revision = membership_revision)
        AND (kind <> 'claim-requested' OR recipient_role = 'admin')
        AND (kind NOT IN ('claim-approved','claim-declined','claim-superseded') OR recipient_role = 'staff')
    ),
    CONSTRAINT general_support_staff_notice_time_ck CHECK (isfinite(created_at))
);
--> statement-breakpoint
CREATE UNIQUE INDEX general_support_staff_notice_source_uq
    ON public.general_support_staff_notice (kind, source_id, recipient_user_id);
--> statement-breakpoint
CREATE INDEX general_support_staff_notice_recipient_ix
    ON public.general_support_staff_notice (recipient_user_id, recipient_role, staff_revision, membership_revision, created_at DESC, id DESC);
