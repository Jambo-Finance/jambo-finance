---
name: jambo-language-review
description: Draft and review natural English and Tanzanian Swahili copy for Jambo Finance interfaces, page/social metadata, text in artwork, accessible labels, transactional messages and business correspondence. Use before authoring or appending product text, drafting Jambo Finance emails or evaluating translations. Separate language findings, factual support and legal review.
metadata:
  short-description: Natural English and Swahili product copy and correspondence
---

# Jambo Finance language review

Briefly name this skill when using it. Read the relevant project authority in the [reference pack](references/reference-pack.json) and check the [glossary](references/glossary.json) before changing terms. Use approved terminology within its recorded scope. Treat existing wording as evidence and unresolved terms as drafts.

- For new UI copy, use [Draft in context](#draft-in-context) within the authorized implementation. Honor a request for one language or a brief only.
- For review, use [Assess and propose](#assess-and-propose). Record concrete issues and proposed corrections for the selected scope.
- To apply a saved review, use [Apply selected corrections](#apply-selected-corrections) with the actual authorization.
- For emails or inquiries, use [Business correspondence](#business-correspondence). For metadata and artwork, use [Metadata, image text and generated content](#metadata-image-text-and-generated-content).
- For Codex project replies and agent handoffs, follow [Project chat writing](#project-chat-writing).
- Run [Vale](#english-style-suggestions-with-vale) explicitly for the selected English text. Use [AfriCOMET](#africomet) when requested or when a full review includes the selected tools.

## Draft in context

Capture the surface, audience, task, next action, actual state, permitted recovery, initiator, affected object, recipient, responsible role, neighboring labels and locale. Include jurisdiction, effective period and tax year when relevant. Ground claims about actions, results, permissions and conditions in current source or requirements. Note missing support or uncertain context in the brief. Keep private identifiers and attachments out of reusable resources and synthetic examples.

Use familiar words, concrete verbs, useful recovery instructions and a calm tone. Match the action label to its result. Preserve uncertainty in a delivery failure and explain safe retry in user terms. Keep the actual consequence and recovery limits of destructive actions. Flag boilerplate, vague reassurance, invented causes and inflated claims when they impair the task. Prefer specific, truthful copy over typography, animation or arbitrary word and line limits from the Taste visual guidance. Visual implementation and canvas changes follow their own authorization.

Read Tanzanian Swahili (`sw-TZ`, catalog and route code `sw`) on its own first. Check information order, rhythm, noun-class agreement, pronouns, tense, register and English calques. Preserve intentionally retained English terms, distinct CTAs and natural differences in length and sentence form. Where cultural or linguistic judgment is still needed, mark the draft for native or owner review at the applicable delivery stage.

Compare related strings in context, including question and choices, label and helper, error and recovery, status families, role names, and subject and body. Check conditions, certainty, negation, actor, ownership, sequence, state and action. Keep tax filing case, prepared return, taxpayer, account user, uploader and signer distinct. Preserve separate permissions for account access, case support, preparation, custody, original export and signing. Flag an ambiguous or false source sentence and propose a paired correction when in scope. Preserve amounts, units, currencies, dates and conditions across both locales.

### Project chat writing

Follow the project's clear English rule in `AGENTS.md`. Before sending a reply,
read it against the user's question and the evidence. Check names, numbers,
singular and plural, and whether a claimed result was actually verified. Use
the glossary for project terms. Mark Swahili examples with `Swahili:` or quote
them. Use Markdown code formatting for commands and file paths.

The project's Codex `Stop` and `SubagentStop` hooks use local Vale and Harper
on the latest available reply. They surface up to three suggestions with line
numbers, without copying reply text, writing a report, or requesting another
turn. They skip missing or oversized replies and continue quietly if Vale is
unavailable. The chat profile omits spelling suggestions because replies can
mix technical terms and Swahili. Read suggestions in context. The hook runs at
completion, so the writing rule also covers progress updates. Existing catalog
and correspondence review commands use their usual profiles.

For a desktop smoke test, open **Settings → Hooks**, review the two project
entries and trust their definitions. In a project chat, request a test-only main
reply and a subagent reply containing `The check check passed.` as plain prose.
Expect an advisory for each and normal turn completion. A clear prose reply
should finish quietly. This is local tooling excluded from production images.

### Business correspondence

Set the recipient, purpose, supplied facts, source support, unresolved questions and desired reply. Review the subject and body as a complete message. Distinguish documents actually held from documents that may be requested, and whether a document is required from whether it would be sufficient. Keep exact jurisdiction and form names and expand unfamiliar abbreviations. Record factual support and legal or provider questions in the brief when they do not help the recipient answer.

Save a UTF-8 draft under the current `docs/output/language-review/` run and run [Vale on the English draft](#english-style-suggestions-with-vale). Treat ordinary email placeholders as text. Record the input hash, actual execution/version, findings and any unavailable check. Deliver the reviewed draft with material uncertainties. Sending, filing and opening an account require their own authority.

### Metadata, image text and generated content

Inventory page titles and descriptions, Open Graph and Twitter fields, image alt text, accessible names, email content, source literals and newly generated copy within scope. Check artwork pixels and visible text directly. Before authorized image generation, review proposed copy, then check the rendered wording, legibility and accidental text. Record whether the image is language neutral, intentionally shared or localized. Keep approved branding and asset choices. The homepage selects its 1200×630 PNG by locale. Check each route against its own metadata and asset choices.

Verify rendered English and Swahili head fields and the selected image. Keep Next.js metadata and next-intl ownership, metadataBase, locale routing and approved image scheduling. Keep private details, recovery codes and request tokens out of metadata, images and shared URLs. Record exact text and paths for source literals and new catalog keys, which need source review and scoped implementation. Catalog replacement checks cover existing paired keys. Review rendered screens, accessible labels, announcements, long strings and narrow or zoomed layouts where relevant. Keep scores and approvals in review records. Link compact evidence, labeling checks that ran and any reused or untested coverage.

## Assess and propose

Resolve the skill directory from the loaded `SKILL.md`. Run the helper with the actual repository root and a bounded scope. `prethink` records the brief and protected concepts, then Codex drafts within scope. `prepare` records selected catalog pairs, relevant inputs and hashes, and available mechanical checks. The helper writes its dated review packet and generated report under `docs/output/language-review/`. Keep exact approval and recovery records where the helper expects them. Fold ongoing guidance into this guide and avoid separate hand-maintained summaries of the same checks.

```sh
node <skill-directory>/scripts/review.mjs prethink --root <repository-root> --scope apps/web/message-catalogs/authentication/registration
node <skill-directory>/scripts/review.mjs prethink --root <repository-root> --brief <context-file.json>
node <skill-directory>/scripts/review.mjs prepare --root <repository-root> --scope apps/web/message-catalogs/tax-filing-cases/workspace
```

Use a JSON object for `--brief`. Optional `files` lists repository-relative application source or project documentation to hash. Brief-only pre-think works before a catalog exists. Use `--keys` for comma-separated JSON pointer prefixes and `--out` to choose the run directory. A completed, adjudicated same-root packet can supply `--changed-since` for follow-up. Reuse unchanged units only when their source context and reference hashes match.

Assess English usability, Swahili naturalness, meaning, legal questions, mechanical integrity and rendered fit. Record one assessment per selected unit, with the real Codex model ID or `unknown`. Mark inferred or unavailable context. Describe each material issue once, using a stable code, specific consequence and actual reference IDs. An empty `refs` list is allowed when no external reference supports a finding. Rate English and Swahili separately from 1 (serious problems) through 2 (substantial revision), 3 (material questions) and 4 (minor improvement) to 5 (no issue detected within scope). Use meaning statuses `preserved`, `concern`, `changed` or `unresolved`. A minor issue adds friction, a major issue can mislead or alter meaning, and a critical issue can compromise a material legal, consent, security or structural boundary. These ratings are reviewer judgments. Record native or qualified review with its actual provenance.

### Legal and regulated wording

Check the exact claim, jurisdiction, effective period, tax year, actor and applicable official authority. Read the relevant provision or form before relying on it. Use the Tanzania Office of the Attorney General's *Istilahi* as a scoped Swahili terminology source after reading the entry and checking its fit with the U.S. legal concept. A language selection keeps the service's U.S. jurisdiction and currency.

Distinguish questions about eligibility from eligibility determinations, account verification from taxpayer identity and signing authority, and preparation, filing, acceptance and refund payment. Preserve consent scope, obligations, exceptions, signature roles and disclaimers. Escalate unsettled legal terms or missing authority at the required qualified review stage. Legal statuses are `not_applicable` for units without a legal question, `no_issue_detected` for a bounded check, `concern` for an evidenced or unresolved issue, and `qualified_review_required` for the applicable review gate.

### Assessment and proposal commands

```sh
node <skill-directory>/scripts/review.mjs assess --run <run-directory> --assessment <assessment-file>
node <skill-directory>/scripts/review.mjs challenge --run <run-directory> --assessment <challenge-file>
node <skill-directory>/scripts/review.mjs adjudicate --run <run-directory> --assessment <final-assessment-file>
node <skill-directory>/scripts/review.mjs propose --run <run-directory> --changes <changes-file>
```

The three assessment inputs share this example shape.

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
      "note": "The wording leaves the authorized participant unclear.",
      "refs": ["requirements"]
    }]
  }]
}
```

Use a blinded model challenge when the wording is ambiguous or consequential. Give the challenger source, target, approved vocabulary and context without primary conclusions. Record its actual model and context. Resolve disagreements against the evidence and retain unresolved issues. Complete the primary assessment and any challenge adjudication before proposing changes. Run any selected AfriCOMET inference before proposals freeze.

Use exact values from the packet to propose replacements. The helper reads the original and computes the digest. Review each changed value with its neighboring strings and both locales. A proposal should explain the concrete defect and the intended improvement. This example represents a legal issue.

```json
{
  "changes": [{
    "id": "C001", "unit": "U001", "locale": "sw",
    "after": "Proposed replacement text",
    "reason": "Explain which role can perform the action.",
    "refs": ["requirements"], "risk": "legal",
    "resolves": ["MEANING_ROLE"]
  }]
}
```

Keep glossary proposals separate for explicit selection. Keep permission, tax-law, routing, design and service changes within their own approved scope.

## Apply selected corrections

Use the owner's exact authorization for the selected replacement IDs. An existing authoring assignment suffices when it clearly covers the change. Evaluation produces findings and proposals. Tool installation and evaluation alone do not establish permission to apply corrections. Run these steps for an authorized saved catalog proposal.

```sh
node <skill-directory>/scripts/review.mjs approve --run <run-directory> --ids C001 --statement '<verbatim user authorization>' --by owner
node <skill-directory>/scripts/review.mjs apply --run <run-directory>
node <skill-directory>/scripts/review.mjs verify --run <run-directory>
```

Recheck catalog, context, reference/glossary, proposal and structural invariants before writing. A stale input requires a refreshed packet and review of any changed evidence. Apply the selected leaves. Preserve next-intl catalog shape, keys, placeholders, ICU arguments and branch contracts, offsets, rich-text structure, protected identifiers and links. Check numbers, roles and legal meaning semantically as well. If the parser cannot support the selected syntax, report the limit and stop the guarded edit. A change requiring different CLDR plural categories needs its own resource-contract scope and runtime tests. Confirm the actual writes in the receipt and verify applicable rendered results.

## English style suggestions with Vale

Use the installed standalone Vale for English wording work. The other helper commands do not run it. Select one bounded catalog scope or one nonempty UTF-8 `.txt` or `.md` file inside the repository. Omit `--binary` when Vale is on PATH.

```sh
node <skill-directory>/scripts/review.mjs vale --root . --scope apps/web/message-catalogs/authentication/registration --binary /opt/homebrew/bin/vale
node <skill-directory>/scripts/review.mjs vale --root . --text-file docs/output/language-review/<run>/draft.txt --binary /opt/homebrew/bin/vale
```

- Catalog mode reads English `en.json` values and optionally accepts `--keys /Metadata,/heading`. It runs independent ICU literals in one invocation using temporary files and removes them afterward. It checks built-in American English spelling and project repetition, wordiness and eight stock phrases. A phrase split by a tag, argument or branch may be missed. Findings give the repository-relative file, JSON pointer, branch, literal and span within that normalized literal. Invalid or unparsed ICU appears in `skipped` and leaves the check `partial`. The catalog helper requires objects and string leaves. For copy in unsupported arrays, save the relevant English text separately and use whole-text mode.
- Whole-text mode also runs pinned Harper v0.1.0 grammar and usage on the complete English draft. It reads text and Markdown literally, with no ICU parsing. It checks a selected file without a companion translation. Findings give file, one-based line and span in the draft after CRLF/CR normalization. The input hash identifies the original decoded UTF-8 text.

Both profiles require the verified full package, including its 547 rule files and part-of-speech dictionary. That dictionary serves Harper's grammar checks, while Vale uses its spelling dictionary and scoped project ignore list for spelling. The helper isolates global configuration and `VALE_*` overrides and rejects symlink selections or root escapes. Checks use local resources and no automatic installs. See the [package manifest](references/vale/harper-package.json), [Apache license](references/vale/Harper.LICENSE), [notice](references/vale/Harper.NOTICE) and [Vale license](https://github.com/vale-cli/vale/blob/master/LICENSE).

The command prints JSON with input hashes, profile, resource fingerprint, actual CLI version, findings and suggested actions. Keep the result beside the current review. `executed: true` records execution. An unavailable binary, failed execution or invalid package returns `unavailable` and exits 1. Treat every severity as advisory and check proposed edits in context. The pinned Harper rules catch the possessive error in “The partnership changed it's policy,” may flag “They doubt it's Tesla this year” incorrectly and can miss “We will filed the return.” Report real outcomes and limits. See [Vale CLI](https://docs.vale.sh/topics/cli), [spelling](https://docs.vale.sh/checks/spelling), [Harper source](https://github.com/vale-cli/Harper) and [its documented differences](https://github.com/vale-cli/Harper/blob/main/DIFFERENCES.md).

## Reference checks and calibration

```sh
node <skill-directory>/scripts/review.mjs references --root <repository-root>
node <skill-directory>/scripts/review.mjs calibration --labels <human-labels-file> --predictions <prediction-file>
```

Reference availability and hashes establish which inputs were present. Read current authority for a legal conclusion. Use separately supplied human labels and a representative held-out Jambo Finance sample for calibration. Report sample size, reviewer provenance and actual recall, precision, false positive rate and any measured effort reduction. Include time spent checking suggestions. Keep examples used for tuning outside the holdout. Treat uncalibrated ratings, synthetic tests and published benchmarks as bounded evidence.

<a id="africomet"></a>
## Offline AfriCOMET

AfriCOMET-QE is an offline advisory meaning signal for public/static UI pairs. Keep taxpayer records, correspondence, names, identifiers and document text out of its input. The selected reference-free model is Apache-2.0 `masakhane/africomet-qe-stl`, revision `4744afa8079845e8479fa1ca2a230817b7e9bed2`. Its 2,298,481,124-byte checkpoint has SHA-256 `144f1e44ec6f002a5cc15d61600684d719dbc7cb8856c19fb5ed7a140f4e9518`. The dedicated cache pins the `Davlan/afro-xlmr-large` config/tokenizer and `refs/main` pointer to `7036fa1ed38d3418a122d3c7e00d5c748ed29f08`. The COMET checkpoint supplies the encoder weights. The primary study reports Swahili Spearman 0.587 on the selected English–Swahili evaluation, a ranking correlation. The November 7 synthetic smoke ranked a destructive answer above an illustrative correct answer to “Save changes.” Contextual meaning, Tanzanian naturalness and qualified review remain separate. [Publisher](https://github.com/masakhane-io/africomet) · [Model](https://huggingface.co/masakhane/africomet-qe-stl) · [Primary study](https://arxiv.org/html/2311.09828v3) · [Smoke input](../../../docs/output/language-review/synthetic-smoke-input.json) · [Smoke receipt](../../../docs/output/language-review/synthetic-smoke-inference.json)

### Local setup and execution

The optional isolated developer runtime lives under `.local/language-review/africomet` in this checkout. It stays outside app dependencies, Git and production. Run setup only when authorized, using existing Python 3.11 and `uv`. Setup downloads the pinned artifacts and needs several gigabytes of disk and CPU memory. The checkpoint uses Python pickle. Load the fixed publisher checkpoint only after integrity checks.

```sh
python3.11 /ABS/REPO/docs/skills/jambo-language-review/scripts/setup-africomet.py \
  --tool-dir /ABS/TOOLS/jambo-language-review/africomet
node <skill-directory>/scripts/review.mjs africomet --run <run-directory>
```

Setup records hashes and actual dependencies in `africomet-manifest.json` and `requirements.freeze.txt`. The direct compatibility pins are COMET 2.2.4, torch 2.2.2, numpy 1.26.4, transformers 4.44.2, Lightning 2.4.0, huggingface-hub 0.24.6, torchmetrics 0.10.3 and setuptools 80.9.0. The last pin supports the older torchmetrics import of `pkg_resources`. Routine runs use verified local artifacts and strict state matching. Use `--python` or `JAMBO_AFRICOMET_PYTHON` to select an already configured interpreter. The adapter finds the sibling manifest through `sys.prefix` or accepts `--manifest`, `JAMBO_AFRICOMET_MANIFEST` or `JAMBO_AFRICOMET_TOOL_DIR`.

```sh
/ABS/TOOLS/jambo-language-review/africomet/.venv/bin/python \
  /ABS/REPO/docs/skills/jambo-language-review/scripts/africomet.py \
  --model masakhane/africomet-qe-stl --offline < public-ui-pairs.json
```

The adapter takes UTF-8 JSON such as `{"units":[{"id":"example.save","source":"Save changes","target":"Hifadhi mabadiliko"}]}`. The example is illustrative. Each batch takes 1–128 unique IDs, up to 1 MiB of input and 8,000 characters per source or target. It rejects tokens beyond the encoder limit. Split larger text at meaningful boundaries and retain full context in the main review. Inference forces offline mode with CPU batch size one and zero loader workers. The parent manages a bounded timeout, selected with `--timeout` in milliseconds if needed.

Stdout is one JSON receipt. `status: completed` and `executed: true` establish actual inference with a finite raw score for each supplied unit. The receipt records IDs, scores, input/model/setup hashes and runtime versions, with no text echo. It declares `advisory_only: true` and `calibrated_for_project: false`. Preserve `not_run`, `unavailable` and `failed` with actual reasons and coverage. `attempted` distinguishes inference attempts from unavailable setup. The adapter exits 0 on completion and 2 otherwise. Mocked adapter tests check contracts and failure behavior. Record actual inference separately.

## Maintain the skill

The canonical source is `docs/skills/jambo-language-review`. The project-local `.agents/skills/jambo-language-review` installation is a self-contained directory copy and stays outside application imports and builds. For an authorized refresh, copy the canonical files while preserving unrelated installed files and excluding bytecode. Explicitly remove retired files within the reviewed scope.

```sh
rsync -a --exclude '__pycache__/' --exclude '*.pyc' docs/skills/jambo-language-review/ .agents/skills/jambo-language-review/
```

Use the permitted installer path when `.agents` is protected. Compare installed and canonical hashes and exercise the installed command. Consolidating the guide changed the reference fingerprint. Prepare a fresh packet and refresh the evidence and approval record before resuming older proposals. Retain dated evidence. For a handoff, share the skill path and relevant scope and record delivery or read status from actual receipts. Adaptation, source pins and upstream notices live in [provenance](references/provenance.json) and [licenses](references/upstream-licenses.txt).

### Verify the maintained suite

From the repository root, use the existing local Node, app ICU parser, standalone Vale and Python 3.11 or newer. Run the whole suite or select a named section.

```sh
node --test .agents/skills/jambo-language-review/tests/language-review.test.mjs
node --test --test-name-pattern='Vale' .agents/skills/jambo-language-review/tests/language-review.test.mjs
node --test --test-name-pattern='AfriCOMET adapter' .agents/skills/jambo-language-review/tests/language-review.test.mjs
```

The sections are Catalog mechanics, Review workflow, Vale and AfriCOMET adapter. Vale covers the reply hook as well as catalog and text checks. The AfriCOMET section runs 22 offline Python contract cases with mocked model inference. Set `JAMBO_VALE_BIN` or `JAMBO_AFRICOMET_TEST_PYTHON` to select an existing binary or interpreter. Record any unavailable tool and the checks it affected.

### Maintenance record

English & Swahili Copy Review owns this skill. The chat ID is `01a1b872-7e40-7592-94f0-518d291e40ef`. Keep ongoing decisions, run instructions and verification summaries in this guide. Preserve the dated source and approval records they cite.

The November 13 local checkpoint `4349cdd` added the pinned Harper package and separate Vale catalog and whole-text profiles. Commit `a54eb5b` consolidated repeated calls in the catalog regression. The dated receipt preserves the exact committed scope, checks and evidence cleanup. [November 13 verification](../../../docs/output/language-review/main-skill-2026-11-13/result.json)

On November 16, the full local suite passed, including the 26 Vale checks. A
separate read-only session in the bundled Codex desktop runtime
(`0.169.0-alpha.11.1`) confirmed both project hooks were trusted. The main and
subagent replies each produced one advisory for a repeated word. A clear reply
finished quietly. All four hook calls completed normally in 706–743 ms. The
direct check confirmed that Harper missed `1 seconds`. The writing guidance
covers number agreement. The build contexts exclude the developer instructions,
hooks and skill.
