# Optional AfriCOMET review signal

AfriCOMET-QE estimates whether a source sentence and translation preserve meaning.
It is an additional triage signal, not a naturalness certificate, Tanzanian-variant
detector, legal opinion, review approval or probability that a string is correct.
Do not turn its score into an uncalibrated pass threshold or an “80% reviewed” claim.

## Source and limits

- Publisher: [Masakhane AfriCOMET](https://github.com/masakhane-io/africomet).
- Selected [reference-free model](https://huggingface.co/masakhane/africomet-qe-stl):
  `masakhane/africomet-qe-stl`, Apache2.0, revision
  `4744afa8079845e8479fa1ca2a230817b7e9bed2`.
- Original checkpoint:2,298,481,124 bytes, SHA256
  `144f1e44ec6f002a5cc15d61600684d719dbc7cb8856c19fb5ed7a140f4e9518`.
- Encoder configuration/tokenizer: `Davlan/afro-xlmr-large`, revision
  `7036fa1ed38d3418a122d3c7e00d5c748ed29f08`. Setup does not download its separate
  weights: COMET loads encoder weights from the AfriCOMET checkpoint. In its
  dedicated Hugging Face cache, the standard encoder `refs/main` pointer is fixed
  to that commit because the upstream checkpoint names the encoder without a
  revision. The pointer is included in the artifact-integrity manifest.
- [Primary evaluation](https://arxiv.org/html/2311.09828v3) includes English→Swahili
  FLORES/Wikipedia text. QE-STL's Swahili Spearman correlation is0.587 (Table3).
  A ranking correlation is neither error recall nor reviewer time saved. The model
  is not independently validated for Jambo UI, Tanzanian naturalness or U.S. tax law.

The runtime is optional, outside application imports, dependencies and production.
Only public/static UI source and target strings belong in its input. Never submit
taxpayer records, correspondence, names, tax identifiers or uploaded document text.

## Explicit setup

Run from any checkout using absolute paths. Existing Python3.11 and `uv` are
required. Setup is the only network/download step; it installs a dedicated virtual
environment and pinned model artifacts in the directory selected by `--tool-dir`.
Keep this directory excluded from Git. It needs several gigabytes of free disk and
CPU memory, so it belongs on a developer machine, not the8GB application VPS.

```sh
python3.11 /ABS/REPO/docs/skills/jambo-language-review/scripts/setup-africomet.py \
  --tool-dir /ABS/TOOLS/jambo-language-review/africomet
```

Setup pins direct compatibility dependencies: COMET2.2.4, torch2.2.2, numpy1.26.4,
transformers4.44.2, Lightning2.4.0, huggingface-hub0.24.6, torchmetrics0.10.3 and
setuptools80.9.0 (the older torchmetrics dependency still imports `pkg_resources`).
It records the actual
resolved environment in `requirements.freeze.txt` and artifact hashes/versions in
`africomet-manifest.json`. The upstream Lightning checkpoint uses Python pickle;
only the explicitly selected publisher checkpoint with the fixed SHA256 is loaded.
Do not substitute arbitrary downloaded `.ckpt` files or disable the integrity check.

## Offline adapter contract

The parent CLI selects the isolated interpreter through
`JAMBO_AFRICOMET_PYTHON=/ABS/TOOLS/jambo-language-review/africomet/.venv/bin/python`.
The adapter itself resolves its sibling setup manifest from that environment's
`sys.prefix`. `--manifest`, `JAMBO_AFRICOMET_MANIFEST`, or
`JAMBO_AFRICOMET_TOOL_DIR` can choose an explicit local manifest.

```sh
/ABS/TOOLS/jambo-language-review/africomet/.venv/bin/python \
  /ABS/REPO/docs/skills/jambo-language-review/scripts/africomet.py \
  --model masakhane/africomet-qe-stl --offline < public-ui-pairs.json
```

Input is UTF8 JSON:

```json
{"units":[{"id":"example.save","source":"Save changes","target":"Hifadhi mabadiliko"}]}
```

The example is an illustrative input, not an approved project translation.
Each batch accepts1–128 unique IDs, at most1MiB of input and8,000 characters per
source/target. Actual tokenizer sequences beyond the encoder limit are rejected
instead of being silently truncated. Split long legal text at meaningful boundaries
and keep the surrounding full text in the main contextual review.

Every normal call forces Hugging Face/Transformers offline and uses only verified
local artifacts, with strict checkpoint/state matching. It never calls `download_model`, installs dependencies, starts a
server or executes shell commands. CPU batch size1 and zero loader workers keep the
optional subprocess bounded. The parent owns a finite timeout and process cleanup.

Stdout is one JSON object. `status:completed` and `executed:true` mean actual
inference returned a finite score for every unit. `scores` contains only IDs and
raw scores; the receipt records input/model/setup hashes and runtime versions.
Raw scores are not clipped or represented as calibrated probabilities. Text is not
echoed. Library chatter and exception messages are suppressed to avoid leaking it.
Each receipt also states `advisory_only:true` and `calibrated_for_project:false`.

Missing runtime/model/integrity yields `status:unavailable` or `status:failed`,
`executed:false`, a reason code and an empty score array. `attempted` distinguishes
an inference attempt from an unavailable setup. Missing or failed signals never
count as completed review. Exit0 means completed; exit2 means any other status.

## Verification

Dependency-free contract checks use explicit model mocks; they establish adapter
validation/failure handling only, never language quality:

```sh
python3.11 /ABS/REPO/docs/skills/jambo-language-review/tests/africomet_test.py
```

Record real inference separately with the exact model/checkpoint hash, package
versions, input hash and result. A successful run demonstrates that the selected
offline backend executed; it does not establish legal or native-language acceptance.

The November7,2026 offline smoke executed six synthetic UI pairs with the selected
runtime and strict state matching. It exposed a material short-text limitation:
for “Save changes”, the illustrative “Hifadhi mabadiliko” scored0.526 while
“Futa akaunti yako” scored0.688. A ready/not-ready pair also received near-equal
scores. These examples are not a native-reviewed gold set, but the reversed
short-label ranking rules out treating a score as UI approval. Keep this backend
optional and advisory; contextual meaning, naturalness, locale and legal review
remain separate work. The isolated environment retains `synthetic-smoke-input.json`
and `synthetic-smoke-inference.json`; the parent review receipt owns portable copies
and the full execution provenance.
