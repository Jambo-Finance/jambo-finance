#!/usr/bin/env python3
"""Optional, offline AfriCOMET-QE adapter. Stdout is one content-free JSON receipt."""

from __future__ import annotations

import argparse
import contextlib
import hashlib
import importlib.metadata
import json
import math
import os
from pathlib import Path
import platform
import sys
import time

MODEL = "masakhane/africomet-qe-stl"
REVISION = "4744afa8079845e8479fa1ca2a230817b7e9bed2"
CHECKPOINT_SHA256 = "144f1e44ec6f002a5cc15d61600684d719dbc7cb8856c19fb5ed7a140f4e9518"
ENCODER = "Davlan/afro-xlmr-large"
ENCODER_REVISION = "7036fa1ed38d3418a122d3c7e00d5c748ed29f08"
MAX_INPUT_BYTES = 1_048_576
MAX_UNITS = 128
MAX_TEXT_CHARS = 8_000
VERSION = "1.0.0"


class AdapterError(Exception):
    def __init__(self, status: str, reason: str):
        super().__init__(reason)
        self.status, self.reason = status, reason


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def validate_payload(value: object) -> list[dict[str, str]]:
    if not isinstance(value, dict) or not isinstance(value.get("units"), list):
        raise AdapterError("invalid_input", "expected_units_array")
    units = value["units"]
    if not 1 <= len(units) <= MAX_UNITS:
        raise AdapterError("invalid_input", "unit_count_out_of_bounds")
    seen: set[str] = set()
    result = []
    for unit in units:
        if not isinstance(unit, dict):
            raise AdapterError("invalid_input", "invalid_unit")
        if any(not isinstance(unit.get(key), str) or not unit[key].strip()
               for key in ("id", "source", "target")):
            raise AdapterError("invalid_input", "unit_fields_must_be_nonempty_strings")
        if len(unit["id"]) > 200 or unit["id"] in seen:
            raise AdapterError("invalid_input", "invalid_or_duplicate_id")
        if max(len(unit["source"]), len(unit["target"])) > MAX_TEXT_CHARS:
            raise AdapterError("invalid_input", "text_too_long")
        seen.add(unit["id"])
        result.append({key: unit[key] for key in ("id", "source", "target")})
    return result


def manifest_path(explicit: str | None) -> Path:
    if explicit:
        return Path(explicit).expanduser().resolve()
    if os.environ.get("JAMBO_AFRICOMET_MANIFEST"):
        return Path(os.environ["JAMBO_AFRICOMET_MANIFEST"]).expanduser().resolve()
    if os.environ.get("JAMBO_AFRICOMET_TOOL_DIR"):
        return Path(os.environ["JAMBO_AFRICOMET_TOOL_DIR"]).expanduser().resolve() / "africomet-manifest.json"
    # The explicit setup creates TOOL_DIR/.venv and a sibling manifest.
    return Path(sys.prefix).parent / "africomet-manifest.json"


def load_manifest(path: Path) -> tuple[dict, Path]:
    if not path.is_file():
        raise AdapterError("unavailable", "explicit_setup_required")
    try:
        manifest = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        raise AdapterError("unavailable", "invalid_setup_manifest") from None
    expected = {"schema_version": 1, "model": MODEL, "revision": REVISION,
                "checkpoint_sha256": CHECKPOINT_SHA256, "encoder": ENCODER,
                "encoder_revision": ENCODER_REVISION}
    if not isinstance(manifest, dict) or any(manifest.get(key) != value for key, value in expected.items()):
        raise AdapterError("unavailable", "setup_provenance_mismatch")
    root = path.parent.resolve()
    artifacts = manifest.get("artifacts")
    if not isinstance(artifacts, dict) or not artifacts:
        raise AdapterError("unavailable", "missing_artifact_manifest")
    for relative, record in artifacts.items():
        if not isinstance(relative, str) or not isinstance(record, dict):
            raise AdapterError("unavailable", "invalid_artifact_manifest")
        artifact = (root / relative).resolve()
        if not artifact.is_relative_to(root) or not artifact.is_file():
            raise AdapterError("unavailable", "missing_local_artifact")
        if artifact.stat().st_size != record.get("bytes") or sha256_file(artifact) != record.get("sha256"):
            raise AdapterError("unavailable", "artifact_integrity_mismatch")
    checkpoint = root / manifest.get("checkpoint", "")
    if not checkpoint.resolve().is_relative_to(root) or not checkpoint.is_file():
        raise AdapterError("unavailable", "missing_local_checkpoint")
    if sha256_file(checkpoint) != CHECKPOINT_SHA256:
        raise AdapterError("unavailable", "checkpoint_integrity_mismatch")
    # Keep the snapshot symlink path: COMET locates hparams.yaml beside its
    # checkpoints directory. Resolving to the shared blob loses that structure.
    return manifest, checkpoint


def set_offline_environment(root: Path) -> None:
    for key in ("HF_HUB_OFFLINE", "TRANSFORMERS_OFFLINE", "HF_DATASETS_OFFLINE",
                "HF_HUB_DISABLE_TELEMETRY", "DO_NOT_TRACK"):
        os.environ[key] = "1"
    os.environ["HF_HOME"] = str(root / "huggingface")
    os.environ["HF_HUB_CACHE"] = str(root / "huggingface" / "hub")
    os.environ["HUGGINGFACE_HUB_CACHE"] = os.environ["HF_HUB_CACHE"]
    os.environ["TORCH_HOME"] = str(root / "torch")
    os.environ["XDG_CACHE_HOME"] = str(root / "cache")
    os.environ["TOKENIZERS_PARALLELISM"] = "false"
    os.environ["COMET_EMBEDDINGS_CACHE"] = "0"


def package_versions() -> dict[str, str]:
    versions = {}
    for package in ("unbabel-comet", "torch", "transformers", "pytorch-lightning", "huggingface-hub", "torchmetrics", "setuptools"):
        try:
            versions[package] = importlib.metadata.version(package)
        except importlib.metadata.PackageNotFoundError:
            versions[package] = "not-installed"
    return versions


def evaluate(units: list[dict[str, str]], checkpoint: Path) -> list[float]:
    # Import only after forcing offline flags; never call download_model here.
    from comet import load_from_checkpoint
    model = load_from_checkpoint(str(checkpoint), local_files_only=True, strict=True)
    model.eval()
    if model.requires_references():
        raise AdapterError("unavailable", "reference_free_model_required")
    for unit in units:
        for key in ("source", "target"):
            # COMET otherwise truncates silently; incomplete text cannot be a
            # meaningful review receipt, particularly for legal qualifications.
            tokens = model.encoder.tokenizer.encode(unit[key], truncation=False)
            if len(tokens) > model.encoder.max_positions:
                raise AdapterError("invalid_input", "model_token_limit_exceeded")
    output = model.predict(
        [{"src": unit["source"], "mt": unit["target"]} for unit in units],
        batch_size=1, gpus=0, num_workers=0, progress_bar=False,
    )
    values = getattr(output, "scores", None)
    if values is None and isinstance(output, dict):
        values = output.get("scores")
    if values is None or len(values) != len(units):
        raise AdapterError("failed", "invalid_score_count")
    scores = [float(value) for value in values]
    if any(not math.isfinite(value) for value in scores):
        raise AdapterError("failed", "nonfinite_score")
    return scores


def run(args: argparse.Namespace, raw: bytes) -> dict:
    started = time.monotonic()
    receipt = {"schema_version": 1, "backend": "africomet", "adapter_version": VERSION,
               "adapter_sha256": sha256_file(Path(__file__)),
               "model": MODEL, "revision": REVISION, "checkpoint_sha256": CHECKPOINT_SHA256,
               "offline": True, "executed": False, "attempted": False, "scores": [],
               "advisory_only": True, "calibrated_for_project": False,
               "python_version": platform.python_version()}
    try:
        if args.model != MODEL:
            raise AdapterError("unavailable", "unsupported_unpinned_model")
        if len(raw) > MAX_INPUT_BYTES:
            raise AdapterError("invalid_input", "input_too_large")
        try:
            payload = json.loads(raw)
        except (ValueError, UnicodeDecodeError):
            raise AdapterError("invalid_input", "invalid_json") from None
        units = validate_payload(payload)
        receipt["input_sha256"] = hashlib.sha256(json.dumps(units, ensure_ascii=False,
            sort_keys=True, separators=(",", ":")).encode("utf-8")).hexdigest()
        path = manifest_path(args.manifest)
        manifest, checkpoint = load_manifest(path)
        receipt["setup_manifest_sha256"] = sha256_file(path)
        receipt["model_bytes"] = checkpoint.stat().st_size
        set_offline_environment(path.parent)
        receipt["packages"] = package_versions()
        if receipt["packages"]["unbabel-comet"] == "not-installed":
            raise AdapterError("unavailable", "runtime_dependencies_missing")
        receipt["attempted"] = True
        # Suppress library progress, warnings and exception text that could echo input.
        with open(os.devnull, "w", encoding="utf-8") as sink:
            with contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
                scores = evaluate(units, checkpoint)
        receipt.update(status="completed", executed=True, scores=[
            {"id": unit["id"], "score": score} for unit, score in zip(units, scores)
        ])
    except AdapterError as exc:
        receipt.update(status=exc.status, reason=exc.reason)
    except ImportError as exc:
        receipt.update(status="unavailable", reason="runtime_import_failed", failure_type=type(exc).__name__)
    except Exception as exc:
        receipt.update(status="failed", reason="inference_or_setup_failed", failure_type=type(exc).__name__)
    receipt["elapsed_seconds"] = round(time.monotonic() - started, 3)
    return receipt


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model", default=MODEL)
    parser.add_argument("--offline", action="store_true", help="Compatibility flag; all runs are offline.")
    parser.add_argument("--manifest", help="Explicit local setup manifest, never a remote URL.")
    args = parser.parse_args()
    receipt = run(args, sys.stdin.buffer.read(MAX_INPUT_BYTES + 1))
    print(json.dumps(receipt, ensure_ascii=False, allow_nan=False, separators=(",", ":")))
    return 0 if receipt["status"] == "completed" else 2


if __name__ == "__main__":
    raise SystemExit(main())
