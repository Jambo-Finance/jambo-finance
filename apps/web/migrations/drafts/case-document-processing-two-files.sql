-- Optional development rehearsal. Run as the existing application_jobs owner
-- after installing the schema 46 singleton document queue. No jobs are rewritten.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
SET LOCAL search_path = pg_catalog;

DO $check$
BEGIN
  IF (SELECT version FROM application_jobs.version) IS DISTINCT FROM 46 OR NOT EXISTS (
    SELECT 1 FROM application_jobs.queue
    WHERE name = 'case-document-processing' AND policy = 'singleton'
      AND NOT partition AND NOT notify AND table_name = 'job_common' AND dead_letter IS NULL
      AND expire_seconds = 180 AND heartbeat_seconds = 60
      AND retry_limit = 2 AND retry_delay = 5 AND retry_backoff AND retry_delay_max = 15
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_index
    WHERE indexrelid = 'application_jobs.job_common_i2'::regclass
      AND indrelid = 'application_jobs.job_common'::regclass AND indisunique AND indisvalid AND indisready
      AND indnkeyatts = 2 AND indkey[1] = 0
      AND indkey[0] = (SELECT attnum FROM pg_catalog.pg_attribute WHERE attrelid = indrelid AND attname = 'name')
      AND pg_get_expr(indexprs, indrelid) = $expr$COALESCE(singleton_key, ''::text)$expr$
      AND pg_get_expr(indpred, indrelid) = $expr$((state = 'active'::application_jobs.job_state) AND (policy = 'singleton'::text))$expr$
  ) OR EXISTS (
    SELECT 1 FROM application_jobs.job WHERE name = 'case-document-processing'
      AND (policy IS DISTINCT FROM 'singleton' OR (singleton_key IS NOT NULL
        AND (singleton_key <> 'document-check-slot-2' OR state <> 'active')))
  ) THEN
    RAISE EXCEPTION 'Expected the fixed singleton document queue and its native active index';
  END IF;
END;
$check$;

-- Native PgBoss failure can delete and reinsert the job to retry it, while
-- completion updates the existing row. Both release the temporary slot key.
CREATE OR REPLACE FUNCTION application_jobs.normalize_document_processing_slot()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $slot$
BEGIN
  IF NEW.policy IS DISTINCT FROM 'singleton' OR (NEW.singleton_key IS NOT NULL AND NEW.singleton_key <> 'document-check-slot-2') THEN
    RAISE EXCEPTION 'Invalid document-processing singleton slot' USING ERRCODE = '23514';
  END IF;
  IF NEW.state <> 'active' THEN
    NEW.singleton_key := NULL;
  ELSIF NEW.singleton_key IS NOT NULL AND NOT has_function_privilege(
    current_user, 'application_jobs.claim_document_processing_job(uuid[])', 'EXECUTE') THEN
    RAISE EXCEPTION 'The second document-processing slot requires the claim grant' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$slot$;

CREATE OR REPLACE TRIGGER document_processing_slot
BEFORE INSERT OR UPDATE OF name, policy, state, singleton_key ON application_jobs.job
FOR EACH ROW WHEN (NEW.name = 'case-document-processing')
EXECUTE FUNCTION application_jobs.normalize_document_processing_slot();

CREATE OR REPLACE FUNCTION application_jobs.claim_document_processing_job(excluded_attempts uuid[] DEFAULT '{}'::uuid[])
RETURNS TABLE(id uuid, retry_count integer)
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $claim$
DECLARE
  primary_occupied boolean;
  secondary_occupied boolean;
  conflict_index text;
BEGIN
  IF excluded_attempts IS NULL OR cardinality(excluded_attempts) > 2
    OR (cardinality(excluded_attempts) > 0 AND array_ndims(excluded_attempts) <> 1)
    OR EXISTS (SELECT 1 FROM unnest(excluded_attempts) AS excluded(id) GROUP BY excluded.id
      HAVING excluded.id IS NULL OR count(*) > 1) THEN
    RAISE EXCEPTION 'Invalid unsettled document-processing attempts' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('jambo-finance:document-processing-claim', 0));
  SELECT coalesce(bool_or(job.singleton_key IS NULL), false),
      coalesce(bool_or(job.singleton_key = 'document-check-slot-2'), false)
    INTO primary_occupied, secondary_occupied
    FROM application_jobs.job
    WHERE job.name = 'case-document-processing' AND job.state = 'active';
  IF primary_occupied AND secondary_occupied THEN RETURN; END IF;

  -- Match PgBoss's native eligibility, order, timestamps and retry generation.
  -- The native singleton index also fences an unmodified one-file worker.
  RETURN QUERY WITH candidate AS (
    SELECT job.id FROM application_jobs.job
    WHERE job.name = 'case-document-processing' AND job.policy = 'singleton'
      AND job.state < 'active' AND NOT job.blocked AND job.start_after <= application_jobs.job_now()
      AND job.singleton_key IS NULL AND job.id <> ALL(excluded_attempts)
    ORDER BY job.priority DESC, job.created_on
    LIMIT 1 FOR UPDATE SKIP LOCKED
  )
  UPDATE application_jobs.job AS job SET state = 'active',
    singleton_key = CASE WHEN primary_occupied THEN 'document-check-slot-2' ELSE NULL END,
    started_on = application_jobs.job_now(), heartbeat_on = application_jobs.job_now(),
    retry_count = CASE WHEN job.started_on IS NOT NULL THEN job.retry_count + 1 ELSE job.retry_count END
    FROM candidate WHERE job.name = 'case-document-processing' AND job.id = candidate.id
    RETURNING job.id, job.retry_count;
EXCEPTION WHEN unique_violation THEN
  GET STACKED DIAGNOSTICS conflict_index = CONSTRAINT_NAME;
  IF conflict_index <> 'job_common_i2' THEN RAISE; END IF;
END;
$claim$;

REVOKE ALL ON FUNCTION application_jobs.normalize_document_processing_slot() FROM PUBLIC;
REVOKE ALL ON FUNCTION application_jobs.claim_document_processing_job(uuid[]) FROM PUBLIC;
COMMIT;
