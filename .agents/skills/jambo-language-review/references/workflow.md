# Operating workflow

Resolve the skill directory from the loaded `SKILL.md`; do not assume a global
installation path. Pass the actual repository root and one bounded catalog scope
or plain-text file.
The canonical source lives under `docs/skills/jambo-language-review`; the installed
project-local copy must remain self-contained. Do not import it into application code.

The `.agents/skills/jambo-language-review` installation is a directory copy, not a
live link. During an authorized skill maintenance/install, refresh it from the
canonical directory, preserving unrelated installed files and excluding bytecode:

```sh
rsync -a --exclude '__pycache__/' --exclude '*.pyc' docs/skills/jambo-language-review/ .agents/skills/jambo-language-review/
```

Use the installer permission path when `.agents` is protected; ordinary review
does not write there. Compare source/resource hashes afterward and exercise the
installed command before claiming future chats receive an update.

## Normal invocation

Natural requests such as “draft this form,” “make these errors sound human,”
“draft an email for Jambo Finance,” or “review the Swahili in this screen” can
select the skill. Explicit invocation is
`$jambo-language-review`. UI authoring already authorized by the owner continues
under that scope. Evaluation alone authorizes compact review artifacts, not source
corrections or glossary approval. Never force another generic permission question
for ordinary drafting within an already-selected implementation step.

Use the existing task's context. Resolve meaningful ambiguity from verified project
evidence before asking. If the answer affects legal meaning or actor authority,
keep that question explicit while doing other useful review work.

## Prepare or pre-think

```sh
node <skill-directory>/scripts/review.mjs prethink --root <repository-root> --scope apps/web/message-catalogs/authentication/registration
node <skill-directory>/scripts/review.mjs prethink --root <repository-root> --brief <context-file.json>
node <skill-directory>/scripts/review.mjs prepare --root <repository-root> --scope apps/web/message-catalogs/tax-filing-cases/workspace
```

`prethink` records a context brief and protected concepts before authoring; it does
not draft with a hidden model or edit catalogs. Codex supplies English/Swahili
candidates after reading the rubric, or only the requested language when the task
explicitly narrows its output. `--brief` reads a JSON context file; without
`--scope` it supports a new screen before catalogs exist. `--keys` limits the packet
to selected JSON-pointer prefixes. `--out`
selects a run destination when needed. Keep real taxpayer/customer material out of
synthetic examples and reusable skill files.

`prepare` captures a snapshot of paired catalogs, selected units, relevant context,
source/reference hashes and actually available mechanical checks. A run normally
has one compact `review.json` and one readable `report.md` under
`docs/output/language-review/`. Do not add a large report hierarchy by default.
Preparing a packet is not completion of a language review.

Read the selected units, their related strings and the authoritative behavior
before assessment. Record inferred context as inferred; do not silently treat
existing wording as reviewed policy. If UI source context is absent, mark that
limitation instead of asserting a complete interface review.

## Business correspondence

For a Jambo Finance email or support inquiry, pre-think the recipient, purpose,
facts supplied by the owner, current authoritative sources, unresolved questions
and the reply needed. Keep the brief compact; it may accompany the draft rather
than use a paired-catalog packet. Do not require a Swahili translation for an
English-only request. Review the subject and complete body with the
[correspondence criteria](rubric.md#business-correspondence).

Save the English draft as a UTF-8 `.txt` or `.md` file under the current
`docs/output/language-review/` run and execute `vale --text-file` as described
below. This mode requires no catalog or companion translation. Record the exact
input hash, actual execution/version, findings and any unavailable check beside
the contextual review. Source documents and unresolved legal/provider questions
remain separate from editorial findings. No UI/rendered evidence is needed for
a plain-text email.

Deliver the reviewed draft with any material uncertainty. A draft request does
not authorize sending, filing or opening an account; tool output cannot establish
the recipient's answer or approval. Do not include real identifiers or private
attachments in reusable examples or skill resources.

## Metadata and generated-copy routing

Use the same pre-think/review process when the task adds metadata, generates OG
artwork, appends descriptions or emits product copy through a review/helper.
Follow the selected surface's [criteria](rubric.md#metadata-image-text-and-generated-content)
and the actual page/message/artwork sources. Reuse prior approved wording only
within its recorded scope; newly appended wording needs its own contextual check.
Continue normal already-authorized authoring without a new dialogue for every
field. A review-driven correction still follows the exact approval contract below.

The catalog commands scan paired catalogs, not every source literal or image. Record new
source-only metadata and catalog-key additions with exact proposed text/paths;
do not claim the replacement-only helper validated an unsupported addition.
After authorized implementation, check catalog integrity and the actual EN/SW
metadata/artwork result. Link compact evidence instead of appending full earlier
reports or describing reused results as a newly executed review.

Shared skill instructions apply to project tasks that load them. For a handoff,
provide the skill path and relevant surfaces; claim another chat was notified or
read the guidance only with an actual delivery/read receipt. Updating this file
does not send messages to active chats or authorize external dispatch.

## Assess

Codex performs the English, target-only Swahili, meaning and legal-checklist passes.
Save the assessment input as JSON and run:

```sh
node <skill-directory>/scripts/review.mjs assess --run <run-directory> --assessment <assessment-file>
```

The input contains the actual reviewer and one entry for every selected unit:

```json
{
  "reviewer": {"kind": "codex", "model": "unknown"},
  "units": [{
    "id": "U001",
    "ratings": {"en": 4, "sw": 3},
    "meaning": "concern",
    "legal": "qualified_review_required",
    "findings": [{
      "code": "MEANING_ROLE",
      "severity": "major",
      "note": "The wording needs review of which participant can authorize the action.",
      "refs": ["requirements"]
    }]
  }]
}
```

This is a schema illustration, not an assessment of the current catalogs. Use the
real model identifier only when known. Missing unit assessments remain incomplete;
a reviewer's declaration or a group score does not fill them in. Findings without
external references may use an empty `refs` list; never invent citations.

For a challenge, give another agent the selected units, source context, approved
vocabulary and rubric without primary scores/findings/proposals. Record that it
is a model challenge, including whether it used the same model or context. Review
disagreements on the evidence and preserve unresolved issues. Store a compact
summary in the run; do not claim independent native/legal validation.

```sh
node <skill-directory>/scripts/review.mjs challenge --run <run-directory> --assessment <challenge-file>
node <skill-directory>/scripts/review.mjs adjudicate --run <run-directory> --assessment <final-assessment-file>
```

Both files use the assessment schema above. A completed primary assessment is
required before proposals. If a challenge exists, save explicit final adjudication
before proposing edits; a disagreement is not resolved merely because one score
is higher. No challenge command creates a second reviewer automatically.

## Propose selected changes

```sh
node <skill-directory>/scripts/review.mjs propose --run <run-directory> --changes <changes-file>
```

The input shape is:

```json
{
  "changes": [{
    "id": "C001", "unit": "U001", "locale": "sw",
    "after": "Proposed replacement text",
    "reason": "Concrete explanation of the defect and the intended improvement.",
    "refs": ["requirements"], "risk": "legal",
    "resolves": ["MEANING_ROLE"]
  }]
}
```

The helper obtains the original value from the packet, computes the proposal
digest, and writes proposal artifacts only when proposals exist. Review a proposed
change against unchanged group members and both locales. Do not expand a small
copy correction into permission, tax-law, routing, design or service changes.
Keep glossary proposals separate; a review must never promote them automatically.

## Authorize and apply exact proposals

Use this path for replacements produced by a saved catalog review when the user
selected applying the exact reviewed proposals. Installation itself changes no
application copy. Ordinary approved UI authoring can edit within that existing
assignment and must review its result; it need not manufacture a separate correction
approval for every new label.
An existing authoring assignment can supply that authorization when it clearly
covers these changes; do not ask again merely because a helper has an approval
command. Broad installation/tool permission and evaluation requests do not count.

```sh
node <skill-directory>/scripts/review.mjs approve --run <run-directory> --ids C001 --statement '<verbatim user authorization>' --by owner
node <skill-directory>/scripts/review.mjs apply --run <run-directory>
node <skill-directory>/scripts/review.mjs verify --run <run-directory>
```

Do not invent or paraphrase an authorization statement as a quote. Record the
selected IDs and its actual scope. Before a write, recheck the original catalog,
context, reference/glossary and proposal hashes plus structural invariants. A
stale input requires refreshed evidence and review; never force an old proposal
over concurrent edits. Apply only approved values. Leave all other units and
approval statuses alone. The receipt reports actual writes and validation limits.

Mechanical verification must preserve keys, placeholders/ICU and protected
values. Review roles, numeric values and legal meaning semantically as well;
hash equality cannot understand those concepts. If a parser or invariant check
cannot safely support the selected syntax, stop that edit path and report why.
Do not report complete syntax validation when only a fallback check ran.
These guarded corrections preserve an existing message's branch contract. If a
language needs different CLDR plural categories, treat that as a separately scoped
resource-contract change with actual runtime tests, rather than forcing source
branch parity or bypassing the guard.

## English style suggestions with Vale

Use the already installed standalone Vale CLI, not a new application package.
From the repository root, select the changed English catalog directory or `en.json`:

```sh
node docs/skills/jambo-language-review/scripts/review.mjs vale --root . --scope apps/web/message-catalogs/authentication/registration --binary /opt/homebrew/bin/vale
```

Omit `--binary` when Vale is on PATH. `--keys /Metadata,/heading` optionally selects
JSON-pointer prefixes. For an English email, source-only copy or other draft:

```sh
node docs/skills/jambo-language-review/scripts/review.mjs vale --root . --text-file docs/output/language-review/<run>/draft.txt --binary /opt/homebrew/bin/vale
```

Choose `--text-file` or catalog `--scope`/`--keys`, never both. The selected file
must be a nonempty `.txt` or `.md` within `--root`; symlink paths and root escapes
are rejected. Both extensions are checked as plain English text, including any
Markdown syntax. No ICU parsing, placeholder removal or companion Swahili catalog
is involved. Each text finding has `file`, one-based `line`, Vale's `span`, `rule`,
`match` and `message`. CRLF/CR line endings are normalized to LF for checking;
the input hash identifies the original decoded UTF-8 text. Spans are Vale-reported
positions, not JSON offsets. This mode does not detect the input language; select
English text only. When checking a copied source snippet, coordinates refer to
the snippet file, not the original application source.

Both modes include the source file/hash and print JSON to stdout without changing
source or report files. Catalog mode uses owned temporary files to isolate its
literals in one Vale invocation and removes those files afterward. The command
does not update earlier review packets, approvals, glossary or application copy.
If a saved result is wanted, keep it with the current review under
`docs/output/language-review/`; do not overwrite an earlier receipt.

In catalog mode only English values are read. A selected `sw.json` is rejected. Existing ICU parsing
extracts literal text from each plural/select branch and rich-text body; keys,
arguments and tag names are excluded. Each finding includes repository-relative
`file`, escaped JSON-pointer `key`, `branch`, `literal`, `rule`, `match` and
`literalSpan`. The span is within the extracted literal with newlines replaced by
spaces, not a JSON source column. Each literal has an independent input, so checks
do not join text across values, branches, tags or arguments. A phrase split across
those boundaries can be missed. Invalid ICU or an unavailable parser is reported
in `skipped`, never silently treated as checked. `status: partial` preserves that gap.

`executed: true` and the recorded CLI version establish execution; `complete`
describes the selected extraction/check only, not language approval. Missing/failing
Vale or unavailable rule resources returns `unavailable` and exit1. Findings at
`error`, `warning` and `suggestion` levels remain advisory and do not fail the
command. The result retains available replacement actions/suggestions for review;
the wrapper never applies them.

The two local profiles have deliberately different grammar scope:

- Both use Vale's built-in American English spelling dictionary and project rules
  for repeated words, wordiness and eight stock phrases. The spelling ignore file
  contains only the selected project terms, not a translation glossary or blanket
  approval of names/claims.
- Whole `--text-file` drafts additionally use the full pinned Harper v0.1.0
  grammar/usage package: 547 YAML rules plus its part-of-speech dictionary. Run
  this mode on a complete English message when grammar needs sentence context.
  The spelling dictionary and Harper's tagger dictionary have different roles.
- Catalog `--scope` uses the project profile on independent ICU literals. Harper
  grammar is not run on fragments. Copy/render a complete message into an owned
  English draft when its full grammar needs checking; findings then refer to
  that draft rather than the original catalog offsets.

The full bundled package is an installation precondition for both profiles.
Integrity checks reject missing/corrupt package resources rather than silently
reducing coverage. Results identify the profile, resource fingerprint and
actually executed checks. Routine checks use the installed Vale binary and local
resources only: no `vale sync`, downloads, paid service, application dependency,
English readability score, AI detector or automatic rewrite. The helper disables
global Vale configuration and `VALE_*` environment overrides.

Rules can produce false positives and misses. Observed examples with the pinned
package: it catches the possessive error in `The partnership changed it's policy.`;
it incorrectly suggests a change for `They doubt it's Tesla this year.` and misses
`We will filed the return.` These are bounded canaries, not an accuracy benchmark.
The upstream percentages compare selected Harper test cases; they do not establish
real English accuracy or how much native/qualified review can be replaced.

[Vale CLI/JSON output](https://docs.vale.sh/topics/cli),
[spelling](https://docs.vale.sh/checks/spelling),
[Harper source and limitations](https://github.com/vale-cli/Harper) and its
[differences](https://github.com/vale-cli/Harper/blob/00bb6b38f95f751901a84dfddc89a38d76bc0699/DIFFERENCES.md)
describe the upstream behavior. The bundled [pin manifest](vale/harper-package.json),
[Apache license](vale/Harper.LICENSE) and [notice](vale/Harper.NOTICE) identify the
retained package. Vale itself remains [MIT-licensed](https://github.com/vale-cli/vale/blob/master/LICENSE).

`prethink`, `prepare`, `assess` and `verify` do not run Vale automatically. Invoke
this command explicitly for English wording work and retain an honest execution
receipt. Source-only UI/metadata needs its own selected text input; image pixels,
factual support, permissions and native Tanzanian Swahili remain separate review
work. Every product claim must match verified source/requirements; a style
suggestion never supplies a missing fact.

## Reference checks and calibration

```sh
node <skill-directory>/scripts/review.mjs references --root <repository-root>
node <skill-directory>/scripts/review.mjs calibration --labels <human-labels-file> --predictions <prediction-file>
```

The reference pack identifies project authority and official lookup sources.
Check the current relevant document, tax year, effective date and jurisdiction
before drawing a regulated-content conclusion. Availability/hash checks do not
mean a law or translation has been reviewed.

Calibration needs separately supplied human labels and a representative held-out
Jambo sample. Report sample size, scope, reviewer provenance and the metrics the
helper actually computes. Do not create “human” labels with another model.
Cases used to tune instructions are no longer a fresh holdout. No measured
80% claim follows from installing this skill or running synthetic tests.

The selected AfriCOMET QE adapter and isolated local model/runtime are configured
outside application dependencies under `.local/language-review/africomet` in this
checkout. Setup and model identity are documented in [africomet.md](africomet.md).
Normal language review opts into inference; a full review covering the selected
tools runs the actual adapter before proposals are frozen:

```sh
node <skill-directory>/scripts/review.mjs africomet --run <run-directory>
```

It defaults to the repository's isolated interpreter; `--python` or
`JAMBO_AFRICOMET_PYTHON` may select an already configured local interpreter. Do
not replace missing artifacts with a download during review. Keep batches within
the adapter's documented size/token limits; split larger work into bounded runs
rather than silently dropping strings or truncating text.

`not_run` means no execution. Only the adapter's completed/executed receipt and
finite result for every supplied unit establish actual inference. Preserve
`unavailable` or `failed` plus their reason when setup, integrity, timeout or model
execution fails. A successful QE run still cannot decide Tanzanian naturalness,
legal adequacy or release readiness. Language assessment and native/qualified
review retain separate provenance.

End with the bounded outcome, material findings and remaining native/qualified or
runtime review. Do not turn an unchanged review into a request to approve unrelated
implementation, cloud setup or publication.
