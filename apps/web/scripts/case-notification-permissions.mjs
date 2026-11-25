// Pure candidate supplement. No connection, retained permission change or queue
// lifecycle occurs here; base Auth and General mail profiles remain separate.
export function buildCaseNotificationGrantStatements(role, profile = 'web', options = {}) {
  if (typeof role !== 'string' || !/^[a-z_][a-z0-9_]{0,62}$/.test(role)) throw new Error('INVALID_CASE_MAIL_RUNTIME_ROLE');
  if (!['web', 'worker', 'operator'].includes(profile)) throw new Error('INVALID_CASE_MAIL_RUNTIME_PROFILE');
  if (!options || typeof options !== 'object' || Object.getPrototypeOf(options) !== Object.prototype
    || Reflect.ownKeys(options).some(key => key !== 'staffNotices')) throw new Error('INVALID_CASE_MAIL_RUNTIME_OPTIONS');
  const staffNoticeOption = Object.getOwnPropertyDescriptor(options, 'staffNotices');
  if (staffNoticeOption && typeof staffNoticeOption.value !== 'boolean') throw new Error('INVALID_CASE_MAIL_RUNTIME_OPTIONS');
  const staffNotices = staffNoticeOption?.value === true;
  const target = `"${role}"`;
  const staffStatements = !staffNotices || profile === 'operator' ? [] : profile === 'web' ? [
    `GRANT SELECT ("id", "tax_filing_case_id", "grant_id", "message_id", "kind", "source_id", "recipient_user_id", "recipient_role", "staff_revision", "membership_revision", "created_at") ON TABLE "public"."tax_filing_case_staff_notice" TO ${target}`,
    // Drizzle lists the generated id and timestamp as DEFAULT in this INSERT.
    `GRANT INSERT ("id", "tax_filing_case_id", "grant_id", "message_id", "kind", "source_id", "recipient_user_id", "recipient_role", "staff_revision", "membership_revision", "created_at") ON TABLE "public"."tax_filing_case_staff_notice" TO ${target}`,
    `GRANT SELECT ("id", "notice_id", "notice_scope", "test_request_id", "channel", "subscription_id", "recipient_email", "locale", "created_at") ON TABLE "public"."staff_notice_delivery" TO ${target}`,
    `GRANT INSERT ("id", "notice_id", "notice_scope", "test_request_id", "channel", "subscription_id", "recipient_email", "locale") ON TABLE "public"."staff_notice_delivery" TO ${target}`,
  ] : [
    `GRANT SELECT ("id", "tax_filing_case_id", "grant_id", "message_id", "kind", "source_id", "recipient_user_id", "recipient_role", "staff_revision", "membership_revision") ON TABLE "public"."tax_filing_case_staff_notice" TO ${target}`,
    `GRANT SELECT ("id", "notice_id", "notice_scope", "subscription_id", "channel", "recipient_email", "locale", "state", "attempts", "attempt_token", "lease_expires_at", "created_at") ON TABLE "public"."staff_notice_delivery" TO ${target}`,
    `GRANT UPDATE ("state", "attempts", "attempt_token", "lease_expires_at", "completed_at", "reason") ON TABLE "public"."staff_notice_delivery" TO ${target}`,
    `GRANT SELECT ("id", "tax_filing_case_id", "staff_user_id", "staff_revision", "revoked_at") ON TABLE "public"."tax_filing_case_support_grant" TO ${target}`,
    `GRANT SELECT ("message_number") ON TABLE "public"."tax_filing_case_message" TO ${target}`,
    `GRANT SELECT ("user_id", "status", "can_handle_support", "revision") ON TABLE "public"."staff_access" TO ${target}`,
    `GRANT SELECT ("user_id", "role", "state", "revision") ON TABLE "public"."staff_workspace_membership" TO ${target}`,
    `GRANT SELECT ("subject_user_id", "action", "actor_kind", "actor_user_id", "actor_session_id", "tax_filing_case_id", "resource_id", "previous_revision", "revision", "staff_status", "can_handle_support", "can_manage_support", "grant_kind", "message_number") ON TABLE "public"."audit_event" TO ${target}`,
  ];
  if (profile === 'web') return Object.freeze([
    `GRANT SELECT, INSERT ON TABLE "public"."tax_filing_case_notification_preference" TO ${target}`,
    `GRANT UPDATE ("membership_revision", "locale", "updated_at") ON TABLE "public"."tax_filing_case_notification_preference" TO ${target}`,
    ...staffStatements,
  ]);
  // Reviewed replay only needs lifecycle metadata. The shared operator profile
  // owns the existing replay UPDATE/queue rights; ciphertext remains unreadable.
  if (profile === 'operator') return Object.freeze([
    `GRANT SELECT ("payload_purged_at", "expires_at") ON TABLE "public"."mail_delivery" TO ${target}`,
  ]);
  return Object.freeze([
    `GRANT SELECT ("id", "tax_filing_case_id", "author_user_id") ON TABLE "public"."tax_filing_case_message" TO ${target}`,
    `GRANT SELECT ("tax_filing_case_id", "user_id", "revision", "revoked_at") ON TABLE "public"."tax_filing_case_client_access" TO ${target}`,
    ...staffStatements,
  ]);
}
