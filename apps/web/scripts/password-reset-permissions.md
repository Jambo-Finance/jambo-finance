# Native password-reset permission candidate

The current restricted runtime profile grants account SELECT and INSERT but no
account UPDATE. Native Better Auth password-reset completion needs UPDATE on
`public.account.password`. Drizzle also writes `updated_at` through the existing
account schema callback. The dedicated reset fixture exposed this missing right;
it also affects the existing public password-reset flow under that profile.

`password-reset-permissions.mjs` renders only this candidate statement for an
explicitly named, already-created role:

```sql
GRANT UPDATE ("password", "updated_at") ON TABLE "public"."account" TO "jambo_web";
```

It does not connect, read credentials, execute SQL, create a role, expose an
operator route or change any existing runtime-profile mode. The disposable
fixture consumes this exact renderer after proving that the pending permission
denies native completion without spending its token or changing credentials and
sessions. It then checks the exact effective two-column change before exercising
native recipient completion.

No account identity, provider, OAuth token, expiry or scope UPDATE is needed.
Existing verification SELECT/DELETE and session DELETE are sufficient for token
consumption and session cleanup. There is no broad table UPDATE or GRANT OPTION.
Native Auth remains responsible for token validation, password hashing and session
revocation; this candidate does not implement an Admin password-setting API.

This is source preparation, not a live activation command. Before applying it to
the existing development target, the Auth-owned runtime-profile contract must
explicitly include the selected capability, and the operator must review the exact
current target, schema/history, ownership and privilege delta and verify retained
account records. The Staff audit-constraint migration is a separate prerequisite.
This batch applies neither change to an existing database and sends no live mail.
