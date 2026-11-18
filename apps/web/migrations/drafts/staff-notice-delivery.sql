-- Review only. Additive Case scope after registered0017; activation requires separate approval.
ALTER TABLE public.staff_notice_delivery ADD COLUMN notice_scope text NOT NULL DEFAULT 'general-support';
--> statement-breakpoint
ALTER TABLE public.staff_notice_delivery ADD CONSTRAINT staff_notice_delivery_scope_ck
  CHECK (notice_scope IN ('general-support','tax-filing-case')
    AND (notice_scope <> 'tax-filing-case' OR (notice_id IS NOT NULL AND channel = 'email')));
