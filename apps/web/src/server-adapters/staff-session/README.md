# Staff session boundary

These are reusable server modules. No application Route Handler is mounted.
Better Auth owns native authentication and session-policy enforcement; this
directory supplies application classification, support eligibility and a bounded
HTTP facade. It grants no document, preparation, export or signing authority.

## Request to protected case operation

1. The outer transport resolves the native cookie through
   `resolveCurrentSession` before opening the case transaction. No actor ID or
   role is accepted from the browser.
2. Case services acquire sorted user SHARE locks, then the current native session
   lock. `casepolicy.ts` calls `profile.ts` to select `staff` for any retained
   staff row, otherwise `client`. This classification does not approve staff.
3. Auth's `recheckSessionAccess` validates current setup, factor provenance,
   logical sign-in policy, expiry and recovery restrictions on that transaction.
   The case service separately locks and validates staff/participation/grants and
   repeats its checks after waits and before committing a protected write.
4. A reply commits its message and audit evidence together. A valid sign-in alone
   cannot select a case or grant a reply. The current optional operation policy
   must be explicitly supplied by every future case transport, including inbox
   lists; an unconfigured service call does not acquire these guards implicitly.

`profile.ts` deliberately avoids locking a staff row before the case service's
sorted staff-lock phase. Eligibility writers take the conflicting user NO KEY
UPDATE lock before inserting/updating staff state. This covers an absent-row
promotion racing with client/staff classification. Founder provisioning follows
the same protocol. Adding another writer requires preserving this ordering.

## Session-control transport

`http.ts` requires one fixed trusted origin and an application `assertStaff`
callback. `access.ts` implements the current support-eligible callback: user lock,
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

`tests/browser/staff-session-request.test.mjs` checks request admission, bounded
stream cancellation, safe failures and rejected substitutions.
`tests/database/tax-filing-workspace.test.mjs` exercises actual case transactions,
including lock-versus-reply in both observed PostgreSQL wait orderings and expiry
during a case lock wait. Pure browser controller/HTTP tests cover stale results,
revision conflicts and uncertain lock intent. The disposable connected browser
runner reuses these modules and real native Auth with captured test email.

These tests do not enable public routes, apply0008 to an existing database,
configure Neon, create real staff, send email or establish device/accessibility
or whole-host RAM acceptance. See the adjacent feature and test guides before
mounting a production host.
