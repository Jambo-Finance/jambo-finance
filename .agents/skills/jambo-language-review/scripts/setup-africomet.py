#!/usr/bin/env python3
"""Explicit network setup for the optional, isolated AfriCOMET evaluator."""

from __future__ import annotations

import argparse
from datetime import datetime, timezone
import hashlib
import importlib.metadata
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

MODEL = "masakhane/africomet-qe-stl"
REVISION = "4744afa8079845e8479fa1ca2a230817b7e9bed2"
CHECKPOINT_SHA256 = "144f1e44ec6f002a5cc15d61600684d719dbc7cb8856c19fb5ed7a140f4e9518"
ENCODER = "Davlan/afro-xlmr-large"
ENCODER_REVISION = "7036fa1ed38d3418a122d3c7e00d5c748ed29f08"
# Python3.11 avoids unsupported host Python3.15; torch<2.6 is needed for this
# upstream Lightning checkpoint, whose publisher-supplied pickle is hash-pinned.
PACKAGES = ["unbabel-comet==2.2.4", "torch==2.2.2", "numpy==1.26.4",
            "transformers==4.44.2", "pytorch-lightning==2.4.0", "huggingface-hub==0.24.6",
            "torchmetrics==0.10.3", "setuptools==80.9.0"]


def digest(path: Path) -> str:
    result = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(1024 * 1024), b""):
            result.update(block)
    return result.hexdigest()


def fetch_artifacts(root: Path) -> None:
    from huggingface_hub import hf_hub_download
    cache = root / "huggingface" / "hub"
    files = []
    checkpoint = None
    for repo, revision, filenames in (
        (MODEL, REVISION, ["checkpoints/model.ckpt", "hparams.yaml", "README.md"]),
        (ENCODER, ENCODER_REVISION, ["config.json", "sentencepiece.bpe.model",
            "special_tokens_map.json", "tokenizer.json", "tokenizer_config.json", "README.md"]),
    ):
        for filename in filenames:
            path = Path(hf_hub_download(repo_id=repo, filename=filename, revision=revision,
                                       cache_dir=str(cache)))
            files.append(path)
            if repo == MODEL and filename == "checkpoints/model.ckpt":
                checkpoint = path
    if checkpoint is None or digest(checkpoint) != CHECKPOINT_SHA256:
        raise RuntimeError("Publisher checkpoint SHA256 does not match pinned value.")
    # The checkpoint names its encoder by repository ID with the default "main"
    # revision. Pin that standard Hugging Face cache reference to the explicitly
    # selected commit so its config/tokenizer resolve with local_files_only=True.
    encoder_reference = cache / "models--Davlan--afro-xlmr-large" / "refs" / "main"
    encoder_reference.parent.mkdir(parents=True, exist_ok=True)
    encoder_reference.write_text(ENCODER_REVISION, encoding="utf-8")
    files.append(encoder_reference)
    artifacts = {str(path.relative_to(root)): {"bytes": path.stat().st_size,
                 "sha256": digest(path)} for path in files}
    versions = {package: importlib.metadata.version(package) for package in
                ("unbabel-comet", "torch", "numpy", "transformers", "pytorch-lightning", "huggingface-hub", "torchmetrics", "setuptools")}
    manifest = {"schema_version": 1, "model": MODEL, "revision": REVISION,
                "checkpoint_sha256": CHECKPOINT_SHA256, "encoder": ENCODER,
                "encoder_revision": ENCODER_REVISION,
                "checkpoint": str(checkpoint.relative_to(root)), "artifacts": artifacts,
                "packages": versions, "python_version": sys.version.split()[0],
                "setup_at_utc": datetime.now(timezone.utc).isoformat(),
                "setup_does_not_establish_language_acceptance": True}
    destination = root / "africomet-manifest.json"
    temporary = root / "africomet-manifest.json.tmp"
    temporary.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    temporary.replace(destination)
    print(json.dumps({"status": "setup_complete", "model": MODEL,
                      "manifest": str(destination), "checkpoint_bytes": checkpoint.stat().st_size,
                      "artifact_bytes": sum(item["bytes"] for item in artifacts.values()),
                      "packages": versions}, separators=(",", ":")))


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--tool-dir", required=True, help="Dedicated absolute runtime/model directory.")
    parser.add_argument("--python", default="python3.11", help="Existing Python3.11 executable; never downloaded.")
    parser.add_argument("--fetch-artifacts", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()
    root = Path(args.tool_dir).expanduser()
    if not root.is_absolute():
        parser.error("--tool-dir must be absolute")
    root = root.resolve()
    if root == Path(root.anchor) or root == Path.home() or root == Path.cwd():
        parser.error("use a dedicated tool directory")
    root.mkdir(parents=True, exist_ok=True)
    os.environ["HF_HOME"] = str(root / "huggingface")
    os.environ["HF_HUB_CACHE"] = str(root / "huggingface" / "hub")
    os.environ["TORCH_HOME"] = str(root / "torch")
    os.environ["XDG_CACHE_HOME"] = str(root / "cache")
    os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"
    os.environ["DO_NOT_TRACK"] = "1"
    for key in ("HF_HUB_OFFLINE", "TRANSFORMERS_OFFLINE", "HF_DATASETS_OFFLINE"):
        os.environ.pop(key, None)
    if args.fetch_artifacts:
        fetch_artifacts(root)
        return 0
    uv = shutil.which("uv")
    python = shutil.which(args.python)
    if not uv or not python:
        parser.error("uv and an existing Python3.11 executable are required")
    check = subprocess.run([python, "-c", "import sys; print('.'.join(map(str,sys.version_info[:2])))"],
                           check=True, capture_output=True, text=True)
    if check.stdout.strip() != "3.11":
        parser.error("the selected Python must be3.11")
    env = {**os.environ, "UV_CACHE_DIR": str(root / "uv-cache"), "UV_PYTHON_DOWNLOADS": "never"}
    venv = root / ".venv"
    if not (venv / "bin" / "python").is_file():
        subprocess.run([uv, "venv", "--python", python, str(venv)], check=True, env=env)
    executable = venv / "bin" / "python"
    subprocess.run([uv, "pip", "install", "--python", str(executable), *PACKAGES], check=True, env=env)
    with (root / "requirements.freeze.txt").open("w", encoding="utf-8") as handle:
        subprocess.run([uv, "pip", "freeze", "--python", str(executable)], check=True, env=env, stdout=handle)
    subprocess.run([str(executable), str(Path(__file__).resolve()), "--tool-dir", str(root),
                    "--fetch-artifacts"], check=True, env=env)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
