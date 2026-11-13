# Writing and review criteria

Apply the criteria to actual strings in their screen/message context. Report
observable wording problems and why they affect a reader. Avoid generic rewrites
that only express a different stylistic preference.

## Pre-think before writing

Capture a small context brief: surface and audience; task and next action; actual
state; initiator, affected object, recipient and responsible person; surrounding
labels; permitted recovery; language/register; tax year/jurisdiction if relevant.
Read only the project sources needed to verify those facts.

For each new factual claim, identify its current code/requirement source in the
internal brief. A proposal or dated receipt is not proof of current behavior.
If the source does not establish the claim, flag the uncertainty or missing
decision; do not fill the gap with a plausible feature, cause, promise or statistic.
Keep these source notes out of visitor-facing wording.

List protected concepts and approved vocabulary before drafting. In this project,
account verification, current access, case assignment, document custody, taxpayer
identity, review and signing are distinct. Public copy must not promise a provider,
feature, refund, deadline, approval or protection that is not established.

Write a direct English candidate and a natural Swahili candidate for the same
intent, except when the task explicitly requests one language or a brief only.
Never promote unrequested Swahili drafts. Consider one alternative when a phrase is ambiguous or awkward, not a
fixed menu for every label. Keep unresolved domain terms as drafts. Check the
pair's meaning, then fit it to the actual surface without trimming away conditions.
Pre-think reduces avoidable revisions; it cannot promise first-try correctness.

## English usability

Ask whether the reader knows what happened, what they need to do and what follows.
Use action labels that match the actual result. Prefer short connected sentences,
familiar vocabulary and specific recovery instructions. Explain technical concepts
only when the explanation helps a decision.

Identify boilerplate, vague reassuring claims, inflated promises, corporate filler,
repetitive slogans and unnatural fragments. Humanizer-style pattern detection is
a prompt for judgment, not a banned-word regex or permission to rewrite product facts.
Required statutory or approved terms may be the clearest accurate choice.

Vale suggests English spelling, repeated-word, wordiness and stock-phrase
improvements. Whole-text mode adds the pinned Harper grammar/usage rules;
catalog mode checks isolated ICU literals without those sentence-level rules.
Use complete-message context when assessing grammar. Labels and placeholders
are not necessarily sentences, and a rule can be wrong or miss an error.

Treat every severity and suggested replacement as review advice. Preserve
legal/security qualifiers and reviewed terms; shortening a sentence must not
change who may act, what happened or what remains uncertain. Zero findings means
only that the selected checks found no issue. Harper's published comparison with
its upstream test cases does not measure this project's English accuracy,
Swahili naturalness or the percentage of human review replaced.

For uncertain delivery, preserve uncertainty and the safe retry behavior without
exposing idempotency/request-key machinery. Do not invent the cause of an error.
For destructive or consequential actions, retain the real consequence and recovery
limits. Avoid blame, pressure or celebratory wording in sensitive states.

## Business correspondence

Make the recipient's task clear in the subject and opening. State the relevant
business facts once, distinguish documents actually held from documents that
might be requested, and ask questions the recipient can answer directly. Preserve
uncertainty: asking whether a document is required and whether it is sufficient
are separate questions. Do not imply account eligibility, approval, a legal
conclusion or a provider commitment that the sources do not establish.

Read the subject and body together for a natural, professional voice, useful
detail and a clear desired reply. Retain necessary jurisdiction/form names and
expand unfamiliar abbreviations on first use. Review ordinary email placeholders
as text, not catalog ICU. Keep factual-source notes in the brief unless a source
helps the recipient answer. Drafting does not establish sending authorization.

## Metadata, image text and generated content

Within the selected page/message scope, include page titles/descriptions,
Open Graph and Twitter titles/descriptions/image alt text, accessible names,
email subjects/bodies and text newly generated or appended by another chat/helper.
Inventory literals in source as well as catalogs. Mechanical key parity does not
find missing source-only translations or inspect artwork.

For OG/social artwork, read the actual image and its visible words before a
language conclusion. When new artwork is authorized, pre-think its copy before
generation and inspect the rendered result for wording, legibility and accidental
text. Localized alt text does not localize words inside the pixels. Record whether
art is language-neutral, intentionally shared or localized; preserve approved
brand text and asset choices. The homepage's selected shared 1200×630 PNG is not
a rule requiring other page families to use the same artwork. A language review
alone selects no new image, provider, package, preload or publication.

Retain existing Next.js metadata and next-intl ownership, metadataBase, locale
routing and approved image scheduling. Verify the relevant EN/SW rendered head
fields and selected image identity without turning a metadata image into a body
image. Keep taxpayer/account details, recovery codes and request tokens out of
public metadata, artwork and shared URLs.

Distinguish public page metadata from internal review metadata. Scores, approval
IDs, diagnostics and implementation notes belong in review artifacts, not visitor
titles/descriptions/alt text. A generated report must record actual execution and
remaining review status; appending text never makes it native/legal-approved.

## Swahili naturalness, before source comparison

Read the Swahili alone in its intended Tanzanian product context. Check whether a
reader can understand the task without reconstructing the English sentence.
Consider information order, rhythm, linking words, noun-class agreement, pronouns,
tense/aspect, register and unnecessary direct address. Flag stiff calques and
accidental mixed language while preserving explicitly approved retained terms.

Do not treat a longer string as defective solely because English is shorter.
English syllable/grade formulas and rules demanding English articles do not apply.
Do not require a literal target for every English word or make every occurrence of
a domain word identical when its meaning or grammar differs.

A reviewer may suggest Swahili improvements but must identify them as drafts.
Where two plausible variants need cultural/linguistic judgment, record uncertainty
and request the existing native/owner review at the appropriate delivery stage.

## Bilingual fidelity and source quality

Compare each pair and related semantic group: headings with helpers; question
stems with answer choices; status families; error plus recovery action; email
subject plus body; permissions and team-role labels across screens.

Check additions, omissions, negation, strength of claims, conditions, certainty,
actor/recipient, ownership, sequence and state versus action. Keep tax return,
tax filing case, account user, taxpayer, uploader and signer distinct.
An invitation to upload for a spouse does not establish spouse review/signature
authority. Support contribution does not automatically replace primary responsibility.

Retain the conceptual value of every number, amount, currency, unit and date.
Do not change USD to TZS, choose a new deadline or reinterpret a tax year because
the UI is Swahili. Formatting changes need the existing formatter/field contract.

If English is ambiguous or false, identify a source issue. Propose a paired
correction if authorized to propose; do not add clarity to one locale by silently
inventing behavior absent from the other.

## Legal and regulated wording checklist

Identify the concrete claim, jurisdiction, tax year/effective period, actor and
governing document before giving a legal finding. Consult relevant current official
sources listed in the reference pack, and the exact applicable provision/form
when needed. The pack is a route to sources, not a frozen statement of law.
Tanzania OAG's Istilahi is a scoped Swahili terminology lookup, not authority for
U.S. tax law. Read the relevant entry before relying on it; an official listing
or PDF link does not establish that the document was retrieved or that its term
matches the U.S. legal concept.

Check that an eligibility question does not decide eligibility; prepared figures
do not guarantee an IRS refund; a filed return, accepted return and paid refund
are different events; account checks do not establish taxpayer/signing authority.
Retain obligations, exceptions, consent scope, signature roles and disclaimers.
Do not invent the missing legal rule, prescribe filing decisions or create a
mandatory identity provider/method while rewriting UI text.

Use `not_applicable` when the unit contains no legal question;
`no_issue_detected` means only no issue found in this bounded review;
`concern` identifies an evidenced or unresolved issue;
`qualified_review_required` records the relevant project review need. None is
a legal approval. Source citations alone do not prove a translation is legally adequate.

## Mechanical and rendered evidence

Mechanical validation covers only what the installed helper actually checks.
Keep catalog shape, keys, placeholders, ICU branches/offsets, rich-text tag
structure, protected tokens and links invariant. A parser unavailable for a syntax
must produce an explicit limitation, not a full structural pass.

Rendered review checks the actual changed screens/messages, accessible labels,
error announcements, long strings, narrow layouts and zoom/reflow where relevant.
Record untested runtime coverage separately. Do not infer UI fit from a word budget.

## Findings and ratings

Use stable finding codes (for example `EN_JARGON`, `SW_CALQUE`, `MEANING_ROLE`,
`SOURCE_AMBIGUITY`, `LEGAL_CLAIM`, `ICU_STRUCTURE`). Each finding needs a severity,
specific note and relevant reference IDs when supported. Do not duplicate the same
defect under several criteria to inflate a score.

- **Minor:** local friction that preserves task meaning and expected behavior.
- **Major:** misleading/unclear task, substantial awkwardness, changed meaning,
  inconsistent domain term or broken recovery instruction.
- **Critical:** plausible loss of a consequential legal/security/consent boundary,
  wrong person/amount/deadline/signature authority, or a structural failure that
  can misrepresent the action. Explain the concrete effect; do not label ordinary
  style differences critical.

English and Swahili ratings use 1 (serious problems), 2 (substantial revision),
3 (usable with material questions), 4 (minor improvement), 5 (no issue detected
in scope). These are reviewer judgments, not calibrated percentages. Preserve
meaning (`preserved`, `concern`, `changed`, `unresolved`) and legal findings
separately; never average them into release approval.
