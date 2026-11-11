# Staff session boundary

These modules supply application classification, support eligibility and the
session-control HTTP facade. The three application Route Handlers now mount it
at `/api/session-policy/{status,activity,lock}`. Better Auth owns native
authentication; the application's `authentication/session-access.ts` owns the
additional session-policy checks. These controls grant no document, preparation,
export or signing authority.

## Request to protected case operation

1. The outer transport resolves the native cookie through
   `resolveCurrentSession` before opening the case transaction. No actor ID or
   role is accepted from the browser.
2. Case services acquire sorted user SHARE locks, then the current native session
   lock. `session-access.ts` calls `policy-selection.ts` to select `staff` for any retained
   staff row, otherwise `client`. This classification does not approve staff.
3. Auth's `recheckSessionAccess` validates current setup, factor provenance,
   logical sign-in policy, expiry and recovery restrictions on that transaction.
   The case service separately locks and validates staff/participation/grants and
   repeats its checks after waits and before committing a protected write.
4. A reply commits its message and audit evidence together. A valid sign-in alone
   cannot select a case or grant a reply. The current optional operation policy
   must be explicitly supplied by every future case transport, including inbox
   lists; an unconfigured service call does not acquire these guards implicitly.

`policy-selection.ts` deliberately avoids locking a staff row before the case service's
sorted staff-lock phase. Eligibility writers take the conflicting user NO KEY
UPDATE lock before inserting/updating staff state. This covers an absent-row
promotion racing with client/staff classification. Founder provisioning follows
the same protocol. Adding another writer requires preserving this ordering.

## Session-control transport

`app/api/session-policy/status/route.ts` exports GET; the adjacent activity and
lock route files export POST. They are standard Next.js entry files. Each selects
the Node runtime, forces request-time handling and explicitly returns404 for
unsupported methods, including HEAD/OPTIONS.

Their shared application module, `staff-session/route-handler.ts`, first checks the exact
path/method, then calls `validateResourceRequest` from
`configuration/authentication-access.ts`. That function reuses the configured
localhost/ngrok/Nginx transport checks and restores the public URL without
changing headers, cookies, body or cancellation. Resource GETs without Origin
require same-origin Fetch Metadata; writes require the exact configured Origin.
This validates transport only: it does not authorize an account or resource.
The native Auth/onboarding endpoint allowlists remain separate.

Only admitted requests import `http-handler.ts` and `support-eligibility.ts`. The shared route passes
`assertCurrentSupportStaff` into the facade; a module initialization failure
returns fixed503 `SESSION_POLICY_UNAVAILABLE` JSON with private/no-store headers.

`http-handler.ts` requires one fixed trusted origin and an application `assertStaff`
callback. `support-eligibility.ts` implements the current support-eligible callback: user lock,
native session recheck, active support staff lock and final native recheck. It
does not turn a staff label into case access. Auth's subsequent activity/lock
writer independently rechecks its current policy under its own transaction.

The exact endpoints are:

| Method/path | Accepted body | Purpose |
|---|---|---|
| GET `/api/session-policy/status` | none | Read safe current status without touching activity |
| POST `/api/session-policy/activity` | `{signInId, revision}` | Extend a still-valid group after current foreground activity |
| POST `/api/session-policy/lock` | `{signInId}` | Lock the current group; never unlock it |

Host, Origin and Fetch Metadata reject unexpected origins. POST bodies require
JSON, have a1KiB/5s bound and reject unknown fields. Only fixed denial codes leave
the adapter; responses are private/no-store. Browser timestamps, account IDs,
roles, deadlines and factor claims are not accepted.

Staff warning/idle is4/5minutes; previously selected client warning/idle is14/15.
Both have an8hour absolute deadline. Full native password+TOTP or a permitted
verified passkey creates a new logical group for reauthentication. It does not
clear the old group's lock or refresh proof through an authenticated TOTP call.
Recovery-factor replacement remains a separate unfinished flow.

## Verification and release limits

The `Resource admission` section of `tests/authentication/authentication-access.test.mjs`
checks all three configured transports, rejection before private settings, request preservation and origin
pinning even for paths beginning with `//`. The saved route files, shared route
module and actual HTTP facade run together in
`tests/authentication/session-policy-routes.test.mjs`; only eligibility and
database-policy services are replaced. These are offline wiring checks, not
actual staff approval, PostgreSQL revocation or deployed Next dispatch evidence.

`tests/browser/staff-session-request.test.mjs` checks request admission, bounded
stream cancellation, safe failures and rejected substitutions.
`tests/database/case-conversation-operations.test.mjs` exercises actual case transactions,
including lock-versus-reply in both observed PostgreSQL wait orderings and expiry
during a case lock wait. Pure browser controller/HTTP tests cover stale results,
revision conflicts and uncertain lock intent. The disposable connected browser
runner reuses these modules and real native Auth with captured test email.

The route files are source implementation; this batch does not deploy them,
change an existing database, configure Neon, approve real staff, send email or
establish device/accessibility or whole-host RAM acceptance. The dashboard still
owns mounting the existing browser controls in its shared shell. Current support
eligibility is narrower than general staff/admin admission; controlled real
support-staff approval and deployed runtime configuration remain separate work.
