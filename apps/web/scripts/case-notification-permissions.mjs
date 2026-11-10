// Pure candidate supplement. No connection, retained permission change or queue
// lifecycle occurs here; base Auth and General mail profiles remain separate.
export function buildCaseNotificationGrantStatements(role, profile = 'web') {
  if (typeof role !== 'string' || !/^[a-z_][a-z0-9_]{0,62}$/.test(role)) throw new Error('INVALID_CASE_MAIL_RUNTIME_ROLE');
  if (!['web', 'worker', 'operator'].includes(profile)) throw new Error('INVALID_CASE_MAIL_RUNTIME_PROFILE');
  const target = `"${role}"`;
  if (profile === 'web') return Object.freeze([
    `GRANT SELECT, INSERT ON TABLE "public"."tax_filing_case_notification_preference" TO ${target}`,
    `GRANT UPDATE ("membership_revision", "locale", "updated_at") ON TABLE "public"."tax_filing_case_notification_preference" TO ${target}`,
  ]);
  // Reviewed replay only needs lifecycle metadata. The shared operator profile
  // owns the existing replay UPDATE/queue rights; ciphertext remains unreadable.
  if (profile === 'operator') return Object.freeze([
    `GRANT SELECT ("payload_purged_at", "expires_at") ON TABLE "public"."mail_delivery" TO ${target}`,
  ]);
  return Object.freeze([
    `GRANT SELECT ("id", "tax_filing_case_id", "author_user_id") ON TABLE "public"."tax_filing_case_message" TO ${target}`,
    `GRANT SELECT ("tax_filing_case_id", "user_id", "revision", "revoked_at") ON TABLE "public"."tax_filing_case_client_access" TO ${target}`,
  ]);
}
