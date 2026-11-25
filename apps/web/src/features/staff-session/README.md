# Staff session controls

This isolated browser feature consumes Auth's safe `SessionPolicyStatus` contract.
It does not mount a route, grant staff/case access or replace Better Auth. The
server owns deadlines, factor evidence, eligibility and resource permission.
Only `active` and `warning` staff statuses can admit the protected view.

## Connect it in a client host

Create `createStaffSessionHttpPort()` and `createStaffSessionController(port,
{onConceal})` in the client host, then render `StaffSessionPanel` with that
controller, `staffSessionLabels[locale]` and an `onReauthenticate` callback. The
callback starts Auth's maintained full sign-in flow; this feature collects no
password or factor. Auth creates a new sign-in group while the old group stays
locked. The host must wait for current server admission and a refreshed case read
before showing protected data again.

`onConceal` must synchronously conceal/invalidate pending workspace results before
any await. Use the existing workspace controller's `conceal()` for a local hide or
lock; an actual account change still invalidates the old account context. This
feature stores no tax text, draft or credential and promises no autosave. Existing
acknowledged database history remains the application service's responsibility.

Keep the component mounted for eligible staff while the protected case content is
concealed. Set `enabled={false}` for clients or before controlled staff preparation.
On an actual account change call `controller.invalidate()`. A same-account native
session rotation may retain its logical sign-in group: use `conceal()` and a fresh
server read so an uncertain lock intent is not discarded. Only a server-confirmed
different sign-in group can supersede that old intent. On host disposal call
`controller.dispose()` so late requests cannot restore a discarded view.
The controller and callbacks are client-side objects, not Server Component props.

## Files and behavior

- `controller.ts` owns ordered observations, activity, manual lock intent and
  concealment. Its clock only displays deadlines and schedules current-state reads;
  it cannot authorize a server request. A local expired timer reads shared state
  rather than locking another active tab. A lost manual-lock response retains the
  exact sign-in-group intent and stays concealed until reconciled or retried.
- `http-client.ts` uses only same-origin GET status and POST activity/lock. Writes project
  exact server-issued group/revision fields, never browser identity, role, factor
  flags or timestamps. It validates staff-only safe DTOs and sanitizes failures.
- `session-panel.tsx` uses the current Button and theme. The warning offers Keep
  working and Lock now without per-second live announcements. Visibility/focus
  restoration reads current access; a brief hidden tab does not sign out. Trusted
  foreground key/pointer/submit events are debounced30s. Polling and autosave never
  renew activity. Native reauthentication is requested through the host callback.
- The shared reauthentication dialog suspends on hidden/page-hide events without
  cancelling its native sign-in challenge. Its host conceals/aborts resource
  admission; a completed native receipt waits for foreground access checks.
  Explicit Close still cancels that visible intent. Backgrounding does not extend
  the challenge lifetime or bypass current native/session/resource checks.
- A BroadcastChannel carries only an empty `changed` hint. Peers perform their own
  server read; the hint cannot select a session, renew activity or grant access.
  The change is published synchronously before Auth-driven panel cleanup.
- Staff Workspace opts out of window-focus-only reads and routine activity
  broadcasts. Hidden-tab return, local expiry, explicit Keep working, lock and
  Auth changes still reconcile through the server. Other hosts retain their
  configured focus and activity behavior.
- `labels.ts` supplies the isolated paired catalogs. No global provider or existing
  Auth catalog is changed. Swahili remains a draft pending native review.

The default paths are `/api/session-policy/status`, `/activity` and `/lock` under
that same prefix. The application now has three explicit Route Handlers using
the existing server facade and current support-staff eligibility. Their shared
transport check supports the configured localhost/ngrok/deployed origin; this
source wiring is not deployed-runtime acceptance. The dashboard owns composing
these controls into its shared shell. This feature deliberately rejects the
client policy; it does not impose the staff deadline on clients or grant general
staff/admin access.

## Focused verification

From the repository root with existing packages.

```sh
pnpm test staff session-controller
pnpm test staff session-http
pnpm --filter @jambo-finance/web exec eslint src/features/staff-session tests/browser/staff.test.mjs --max-warnings=0
pnpm --filter @jambo-finance/web typecheck
```

The pure tests execute the saved controller and HTTP adapter without an Auth
instance, database or network. They cover warning/expiry, shared-tab renewal,
ten explicit extensions, lost lock outcomes, group changes, revision conflicts,
late success/denial, current account invalidation and malformed transport data.
Browser rendering, assistive-technology and connected backend checks are separate
evidence, not inferred from these tests or source review.
