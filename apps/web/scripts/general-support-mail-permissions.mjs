// Pure source-reviewed candidate rights. This module never connects or applies
// them; real target activation remains a separate owner-reviewed action.
const quote = value => `"${value}"`;
function roleName(role) {
  if (typeof role !== 'string' || !/^[a-z_][a-z0-9_]{0,62}$/.test(role)) throw new Error('INVALID_MAIL_RUNTIME_ROLE');
  return quote(role);
}
function columns(names) { return names.map(quote).join(', '); }
function columnGrant(action, table, names, role) {
  return `GRANT ${action} (${columns(names)}) ON TABLE "public".${quote(table)} TO ${role}`;
}

export function buildGeneralSupportMailGrantStatements(role, profile = 'web') {
  const target = roleName(role);
  if (!['web', 'worker', 'operator'].includes(profile)) throw new Error('INVALID_MAIL_RUNTIME_PROFILE');
  const statements = [`GRANT USAGE ON SCHEMA "public", "application_jobs" TO ${target}`];
  if (profile === 'web') {
    for (const table of ['general_support_guest_access', 'general_support_guest_challenge', 'general_support_guest_budget',
      'general_support_notification_preference', 'mail_delivery']) {
      statements.push(`GRANT SELECT, INSERT ON TABLE "public".${quote(table)} TO ${target}`);
    }
    statements.push(columnGrant('UPDATE', 'general_support_guest_access',
      ['state', 'revision', 'challenge_generation', 'verified_at', 'expires_at', 'closed_at', 'updated_at'], target));
    statements.push(columnGrant('UPDATE', 'general_support_guest_challenge',
      ['attempts', 'consumed_at', 'superseded_at', 'verified_request_id', 'verified_request_digest', 'last_attempt_request_id', 'last_attempt_digest'], target));
    statements.push(columnGrant('UPDATE', 'general_support_guest_budget', ['count', 'window_started_at'], target));
    statements.push(columnGrant('UPDATE', 'mail_delivery',
      ['encrypted_payload', 'payload_purged_at', 'payload_purge_reason', 'revision', 'updated_at'], target));
    statements.push(`GRANT INSERT (${columns(['id', 'name', 'data', 'policy', 'retry_limit', 'retry_delay', 'retry_backoff',
      'retry_delay_max', 'expire_seconds', 'deletion_seconds', 'keep_until', 'start_after', 'priority'])}) ON TABLE "application_jobs"."job" TO ${target}`);
    statements.push(`GRANT SELECT ON TABLE "application_jobs"."job" TO ${target}`);
  } else if (profile === 'worker') {
    statements.push(`GRANT SELECT ON TABLE "public"."mail_delivery" TO ${target}`);
    statements.push(columnGrant('UPDATE', 'mail_delivery', ['state', 'attempts', 'revision', 'attempt_token', 'lease_expires_at',
      'provider_message_id', 'last_attempt_at', 'accepted_at', 'skipped_at', 'failed_at', 'last_failure_code', 'skip_reason',
      'encrypted_payload', 'payload_purged_at', 'payload_purge_reason', 'updated_at'], target));
    const reads = [
      ['user', ['id', 'email', 'email_verified']],
      ['general_support_ticket', ['id', 'requester_user_id', 'requester_guest_id', 'requester_email']],
      ['general_support_event', ['id', 'ticket_id', 'action', 'message_id']],
      ['general_support_message', ['id', 'ticket_id', 'author_role']],
      ['general_support_guest_access', ['id', 'ticket_id', 'guest_id', 'email', 'state', 'challenge_generation', 'expires_at', 'verified_at']],
      ['general_support_guest_challenge', ['id', 'access_id', 'generation', 'recipient_email', 'expires_at', 'consumed_at', 'superseded_at', 'eligible']],
    ];
    for (const [table, names] of reads) statements.push(columnGrant('SELECT', table, names, target));
    // Maintained queue lifecycle only. No application-history DELETE, Auth UPDATE,
    // schema creation or version migration is granted to the supervised worker.
    statements.push(`GRANT SELECT ON ALL TABLES IN SCHEMA "application_jobs" TO ${target}`);
    for (const table of ['job', 'job_common', 'job_dependency', 'warning', 'queue_stats', 'instance']) {
      statements.push(`GRANT INSERT, UPDATE, DELETE ON TABLE "application_jobs".${quote(table)} TO ${target}`);
    }
    statements.push(`GRANT UPDATE (${columns(['deferred_count', 'blocked_count', 'queued_count', 'ready_count',
      'warning_queued', 'active_count', 'failed_count', 'total_count', 'retained_count', 'retained_on', 'created_delta',
      'completed_delta', 'failed_delta', 'delta_on', 'delta_seconds', 'wait_bins', 'run_bins', 'ready_oldest_seconds',
      'ready_history', 'singletons_active', 'monitor_claim_on', 'monitor_on', 'maintain_on', 'updated_on'])})
      ON TABLE "application_jobs"."queue" TO ${target}`);
    // These are maintained library coordination stamps, not the schema-version
    // number. Supervision needs them even when automatic migrations are disabled.
    statements.push(`GRANT UPDATE (${columns(['monitor_backoff_on', 'reindex_on', 'flow_on', 'bam_on'])})
      ON TABLE "application_jobs"."version" TO ${target}`);
  } else {
    statements.push(columnGrant('SELECT', 'mail_delivery', ['id', 'kind', 'source_id', 'ticket_id', 'state', 'attempts', 'revision',
      'last_failure_code', 'skip_reason', 'provider_message_id', 'last_attempt_at', 'accepted_at', 'failed_at', 'updated_at',
      'replay_count', 'attempt_token', 'lease_expires_at'], target));
    statements.push(columnGrant('UPDATE', 'mail_delivery', ['state', 'attempts', 'failed_at', 'last_failure_code',
      'attempt_token', 'lease_expires_at', 'replay_count', 'replay_review_id', 'revision', 'updated_at'], target));
    statements.push(`GRANT SELECT ON TABLE "application_jobs"."job" TO ${target}`);
    statements.push(`GRANT INSERT (${columns(['id', 'name', 'data', 'policy', 'retry_limit', 'retry_delay', 'retry_backoff',
      'retry_delay_max', 'expire_seconds', 'deletion_seconds', 'keep_until', 'start_after'])}) ON TABLE "application_jobs"."job" TO ${target}`);
  }
  return Object.freeze(statements);
}
