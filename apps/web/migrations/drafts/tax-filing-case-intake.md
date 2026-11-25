# C1 tax filing case intake migration draft

**Promoted after separate owner authorization:** these preserved draft bytes were
registered as `0010_tax_filing_case_intake.sql` and its snapshot, then rehearsed
and applied to the existing development Neon on PostgreSQL18.6. The current
execution board and `docs/output/client-account-c1-2026-11-09/development-activation.json`
record that later result. The draft-state description below records preparation;
do not apply this draft independently of the registered migration history.

`tax-filing-case-intake.sql` and `tax-filing-case-intake.snapshot.json` prepare
the two-table schema in
[`tax-filing-case-intake.ts`](../../src/database/tax-filing-case-intake.ts).
The installed Drizzle API generated them from the actual saved
[`0009` snapshot](../meta/0009_snapshot.json) and current schema source.
The snapshot retains all nineteen existing tables; its only existing-table
change adds `intake.created` and `intake.saved` to `audit_action_ck`.
The existing positive-or-null audit revision constraints remain unchanged.

This is a **draft, not an active migration**. It is absent from the active
journal and main Drizzle configuration. It grants no rights and must not be
applied to the retained development Neon database as part of C1 preparation.
The separately owned general-support draft and the saved `0009` migration,
snapshot and journal entry are unchanged by this draft.

`tax_filing_case_intake` stores nullable basic answers and a positive current
revision for one existing case. The service restricts C1 to tax year 2026 and
the current account's authorized DRAFT cases. An existing case with no intake
row has logical revision zero; the table never stores that revision.

`tax_filing_case_intake_command` keys exact retries by actor and request UUID.
It stores a SHA-256 payload hash and explicit frozen result fields, including
the original update time. A logical revision-zero result requires all answers
to be null; a saved result requires a positive revision. Service checks and
insert-only runtime rights preserve command results; no table trigger or
privileged-owner immutability claim is made. Exact replay still requires current
session and case authorization.

Both tables reference existing records with restrictive foreign keys. Nullable
filing-status values use the five C1 contract codes; residence accepts the fifty
state codes and DC; dependent counts are integers from zero through ninety-nine.
These draft answers do not establish tax eligibility, identity approval,
document custody, preparation assignment or filing readiness.

Before activation, separately review the then-current migration tip and source,
register a migration/snapshot/journal and schema configuration together, review
the narrow runtime rights, rehearse a populated disposable upgrade and rollback,
and authorize the retained target's application. Source generation alone proves
neither that rehearsal nor deployed acceptance.
