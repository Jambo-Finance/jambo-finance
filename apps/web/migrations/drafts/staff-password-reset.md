# Staff password-reset audit draft

`staff-password-reset.sql` adds the `staff.password_reset_requested` action to
the existing Staff Workspace event constraint. It creates no table and changes
no native password, session, verification, membership or permission data.
The Admin request, native reset-token issuance and attributable event must commit
together. The existing Auth sender receives its private reset mail only after
that commit. A repeated request ID does not issue or mail another link.

This is a draft, absent from the active migration journal. Historical migration
`0009` and its snapshot remain intact. Registration, a populated upgrade rehearsal
and application against the reviewed development target are separate steps. Apply
the complete draft in one transaction; a partially applied constraint replacement
must not be retained.

The source checks the current login's native password-completion rights before
new issuance and rejects an unavailable audit action before generating a link.
The existing profile supplies event INSERT, but native completion also needs the
two account column UPDATE rights prepared in
[`password-reset-permissions.md`](../../scripts/password-reset-permissions.md).
This draft grants no privilege. Actual target readiness and retained-account
acceptance are not established by source or disposable tests.
