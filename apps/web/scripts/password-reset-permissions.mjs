// Pure permission candidate for maintained native password-reset completion.
// No CLI, connection, environment, role creation or application startup effect.
export function buildPasswordResetGrantStatements(role) {
  if (typeof role !== 'string' || !/^[a-z_][a-z0-9_]{0,62}$/.test(role)) {
    throw new Error('INVALID_PASSWORD_RESET_ROLE_IDENTIFIER');
  }
  return Object.freeze([
    `GRANT UPDATE ("password", "updated_at") ON TABLE "public"."account" TO "${role}"`,
  ]);
}
