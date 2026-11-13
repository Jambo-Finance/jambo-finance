---
name: jambo-language-review
description: Draft and review natural English and Tanzanian Swahili copy for Jambo Finance interfaces, page/social metadata, text in artwork, accessible labels, transactional messages and business correspondence. Use before authoring or appending product text, drafting Jambo Finance emails or evaluating translations; separate language findings, factual support and legal review.
metadata:
  short-description: Natural English and Swahili product copy and correspondence
---

# Jambo Finance language review

Use this skill during Jambo Finance UI and correspondence work, including work in another chat. Explain
briefly that it is being used. It supplies a writing/review process, not another
permission gate when the owner has already authorized the current authoring step.

Read [workflow.md](references/workflow.md) for commands and artifact contracts and
[rubric.md](references/rubric.md) for drafting or assessment. Read the project
references relevant to the actual surface from [reference-pack.json](references/reference-pack.json).
Check [glossary.json](references/glossary.json) before changing terminology.

Before drafting a product claim, locate current code or requirements supporting
the actor, action, result and conditions; record that source in the internal brief.
If support is missing, flag the gap instead of inventing a feature, protection or
outcome. Describe the actual task in plain words; preserve uncertainty and qualifiers.

## Choose the requested outcome

- **New or changed UI:** pre-think first. Establish the task, audience, actual
  behavior, actor/recipient, locale, jurisdiction and protected concepts. Produce
  concise English and Swahili candidates in context before fitting them to the
  component. Continue already-authorized authoring without forced dialogue for
  every phrase. Review the saved result; an early draft is not native/legal approval.
  Honor an explicit single-language or brief-only request; do not generate or
  promote Swahili wording when the owner requested English candidates only.
- **Evaluate or audit:** prepare a bounded catalog packet, assess it, and save
  compact findings. Evaluation leaves application copy, glossary and approval
  statuses unchanged. Suggested text is a proposal, not an edit instruction.
- **Apply selected review corrections:** use the exact proposal/authorization/hash
  workflow in `workflow.md` for replacements from a saved catalog review. Ordinary
  UI implementation may draft and edit within its already-selected scope. Never manufacture
  copy approval from broad tool permission, an audit request or a model score.
- **Business correspondence:** establish the recipient, purpose, supplied facts,
  unresolved questions and desired reply before drafting the subject and body.
  Use only the requested language. Review the complete message in context and run
  Vale on the saved English draft before delivery, following the
  [correspondence workflow](references/workflow.md#business-correspondence).
  A draft request does not authorize sending it.

The normal reusable tool is `node <skill-directory>/scripts/review.mjs`; it uses
the selected repository and scope explicitly. Reports go under
`docs/output/language-review/`. It does not supply a language model or call a paid
translation service. Codex performs the linguistic work and records its actual
reviewer identity or `unknown`.

Use the installed standalone Vale CLI for the selected English catalog scope or
saved plain-text draft when reviewing wording. This is a required workflow step,
not an automatic background check: `prethink`, `prepare`, `assess` and `verify` do
not invoke Vale. The [Vale workflow](references/workflow.md#english-style-suggestions-with-vale)
returns suggestions without changing source text, glossary or approvals. Report
actual execution or its failure; never imply an unavailable check passed.
Both modes suggest English spelling, repeated-word and clarity improvements.
Whole-text mode also runs the pinned Harper grammar/usage rules; catalog mode
checks isolated ICU literals without claiming complete-sentence grammar coverage.
Review suggestions in context, preserve factual/legal qualifiers and keep
Tanzanian Swahili assessment separate. Zero findings is not language approval.

For page/social metadata, OG artwork or generated/appended text, use the
[metadata and image criteria](references/rubric.md#metadata-image-text-and-generated-content)
and the workflow's matching route. Catalog coverage alone does not inspect
source-only metadata or words embedded in an image.

## Apply these project decisions

- Write to help someone finish a real task. Prefer familiar words, concrete verbs,
  useful recovery actions and a calm human voice. Remove implementation details
  such as request keys from visitor copy while retaining their user-relevant effect.
- Review Swahili as Tanzanian Swahili (`sw-TZ`); the existing catalog/route code is
  `sw`. Read it on its own before comparing with English. Check noun-class and
  agreement, natural information order, register and English calques. These are
  review prompts, not claims of Swahili expertise or proven model coverage.
- Translate intent and effect rather than English word order. Do not force equal
  word counts, English articles, English readability grades or identical syntax.
  Preserve approved intentional English terms and deliberately different CTAs.
- Language is separate from jurisdiction. Jambo's current service concerns U.S.
  tax preparation. Swahili does not select Tanzanian law or TZS. Preserve amounts,
  currencies, dates, deadlines, obligations, qualifiers, uncertainty and actor roles.
- Distinguish account access, case support, preparation, document access, original
  export and signing authority. An upload/invitation/verification does not silently
  grant another capability. Do not simplify a security or legal boundary away.
- Existing catalog text is evidence, not blanket linguistic approval. The seeded
  glossary contains only bounded owner-approved choices; drafts remain separate.
  A source-copy problem must be identified instead of silently repaired in Swahili.
- Use existing next-intl catalogs. Keep keys, JSON structure, ICU arguments and
  branches, rich-text tags, protected identifiers and links intact. A mechanical
  check cannot establish naturalness; a source check cannot establish rendered fit.

## Review and report honestly

Assess English usability, target-only Swahili, bilingual meaning/roles/claims,
legal questions, mechanical integrity and runtime fit as separate evidence.
Record one assessment per selected unit. A group score must not imply that its
unreviewed strings passed. Explain material changes with a concrete reason.

Use a blinded challenge pass when useful for ambiguous or consequential wording.
Give it the source, target and approved context without the primary conclusions.
A fresh same-model agent may find omissions but is not an independent native or
legal expert. Adjudicate disagreements using evidence; keep unresolved cases visible.

English/Swahili ratings are uncalibrated review aids. They are not a pass mark,
legal certificate, native approval or evidence that 80% of review work is covered.
Human/native/qualified review retains its actual provenance and project gates.
The selected local AfriCOMET QE adapter supplies an optional offline diagnostic.
Normal language reviews run it on request with `africomet --run`; a full review
request covering the selected tools includes it. Routine review never downloads
models or installs dependencies. Read [africomet.md](references/africomet.md) for
the pinned runtime, actual execution receipts, limits and recovery behavior.
See the workflow for calibration; model scores remain separate from approval.

For visual authoring, retain the project Taste integration and applicable pinned
guidance. Here its concrete contribution is plain, specific copy and truthful
claims. Public-page typography, layout, animation, quotas and arbitrary word/line
limits do not control operational wording. Do not modify the canvas through this skill.

Original adaptation, source pins and license notices are recorded in
[provenance.json](references/provenance.json) and
[upstream-licenses.txt](references/upstream-licenses.txt). The bundled Harper rule
package retains its [Apache license](references/vale/Harper.LICENSE) and
[notice](references/vale/Harper.NOTICE). Routine review uses these local pinned
resources offline; it neither downloads styles nor calls a paid service.
