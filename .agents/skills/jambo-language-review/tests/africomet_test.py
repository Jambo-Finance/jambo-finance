"""Dependency-free adapter tests. Model outputs here are MOCKED, not language evidence."""

import argparse
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import types
import unittest
from unittest.mock import Mock, patch

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "africomet.py"
spec = importlib.util.spec_from_file_location("jambo_africomet", SCRIPT)
adapter = importlib.util.module_from_spec(spec)
spec.loader.exec_module(adapter)


class AdapterTests(unittest.TestCase):
    def setUp(self):
        environment = patch.dict(os.environ)
        environment.start()
        self.addCleanup(environment.stop)
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.path = self.root / "africomet-manifest.json"
        self.args = argparse.Namespace(model=adapter.MODEL, manifest=str(self.path), offline=True)
        self.units = [{"id": "example", "source": "Save changes", "target": "Hifadhi mabadiliko"}]
        self.raw = json.dumps({"units": self.units}).encode()

    def write_manifest(self):
        self.checkpoint = self.root / "checkpoints" / "model.ckpt"
        self.checkpoint.parent.mkdir()
        self.checkpoint.write_bytes(b"MOCK CHECKPOINT: not a real model")
        self.expected_hash = adapter.sha256_file(self.checkpoint)
        self.manifest = {"schema_version": 1, "model": adapter.MODEL, "revision": adapter.REVISION,
                         "checkpoint_sha256": self.expected_hash, "encoder": adapter.ENCODER,
                         "encoder_revision": adapter.ENCODER_REVISION,
                         "checkpoint": "checkpoints/model.ckpt", "artifacts": {
                             "checkpoints/model.ckpt": {"bytes": self.checkpoint.stat().st_size,
                                                         "sha256": self.expected_hash}}}
        self.path.write_text(json.dumps(self.manifest))
        mocked_hash = patch.object(adapter, "CHECKPOINT_SHA256", self.expected_hash)
        mocked_hash.start()
        self.addCleanup(mocked_hash.stop)

    def fake_model(self, scores=None):
        model = Mock()
        model.requires_references.return_value = False
        model.encoder.tokenizer.encode.return_value = [1, 2, 3]
        model.encoder.max_positions = 512
        model.predict.return_value = types.SimpleNamespace(scores=scores if scores is not None else [0.7])
        return model

    def run_mocked(self, model):
        self.write_manifest()
        module = types.ModuleType("comet")
        module.load_from_checkpoint = Mock(return_value=model)
        with patch.dict(sys.modules, {"comet": module}), patch.object(adapter, "package_versions", return_value={"unbabel-comet": "2.2.4"}):
            result = adapter.run(self.args, self.raw)
        return result, module

    def test_unicode_payload_preserved(self):
        self.assertEqual(adapter.validate_payload({"units": self.units}), self.units)

    def test_duplicate_ids_rejected(self):
        with self.assertRaisesRegex(adapter.AdapterError, "duplicate"):
            adapter.validate_payload({"units": self.units * 2})

    def test_missing_or_empty_field_rejected(self):
        for bad in ({"id": "x", "source": "a"}, {"id": "x", "source": "a", "target": "  "}):
            with self.assertRaises(adapter.AdapterError):
                adapter.validate_payload({"units": [bad]})

    def test_bad_types_rejected(self):
        for bad in (None, [], {"units": "text"}, {"units": [None]}):
            with self.assertRaises(adapter.AdapterError):
                adapter.validate_payload(bad)

    def test_empty_batch_rejected(self):
        with self.assertRaises(adapter.AdapterError):
            adapter.validate_payload({"units": []})

    def test_oversized_text_rejected(self):
        self.units[0]["target"] = "a" * (adapter.MAX_TEXT_CHARS + 1)
        with self.assertRaises(adapter.AdapterError):
            adapter.validate_payload({"units": self.units})

    def test_invalid_json_has_no_execution(self):
        result = adapter.run(self.args, b"NOT JSON")
        self.assertEqual(result["reason"], "invalid_json")
        self.assertFalse(result["executed"])

    def test_oversized_input_rejected_before_json(self):
        result = adapter.run(self.args, b"x" * (adapter.MAX_INPUT_BYTES + 1))
        self.assertEqual(result["reason"], "input_too_large")

    def test_unpinned_model_rejected(self):
        self.args.model = "untrusted/model"
        self.assertEqual(adapter.run(self.args, self.raw)["reason"], "unsupported_unpinned_model")

    def test_missing_setup_is_unavailable(self):
        result = adapter.run(self.args, self.raw)
        self.assertEqual(result["status"], "unavailable")
        self.assertEqual(result["reason"], "explicit_setup_required")
        self.assertFalse(result["attempted"])

    def test_wrong_provenance_rejected(self):
        self.write_manifest()
        self.manifest["revision"] = "changed"
        self.path.write_text(json.dumps(self.manifest))
        self.assertEqual(adapter.run(self.args, self.raw)["reason"], "setup_provenance_mismatch")

    def test_artifact_cannot_escape_tool_directory(self):
        self.write_manifest()
        self.manifest["artifacts"] = {"../../etc/passwd": {"bytes": 1, "sha256": "x"}}
        self.path.write_text(json.dumps(self.manifest))
        self.assertEqual(adapter.run(self.args, self.raw)["reason"], "missing_local_artifact")

    def test_changed_artifact_rejected(self):
        self.write_manifest()
        self.checkpoint.write_bytes(b"modified")
        self.assertEqual(adapter.run(self.args, self.raw)["reason"], "artifact_integrity_mismatch")

    def test_snapshot_symlink_keeps_comet_hparams_directory(self):
        self.write_manifest()
        blob = self.root / "blobs" / self.expected_hash
        blob.parent.mkdir()
        self.checkpoint.replace(blob)
        self.checkpoint.symlink_to(blob)
        with patch.object(adapter, "package_versions", return_value={"unbabel-comet": "2.2.4"}), \
                patch.object(adapter, "evaluate", return_value=[0.7]) as evaluate:
            result = adapter.run(self.args, self.raw)
        self.assertEqual(result["status"], "completed")
        self.assertEqual(evaluate.call_args.args[1].name, "model.ckpt")
        self.assertEqual(evaluate.call_args.args[1].parent.name, "checkpoints")

    def test_mocked_completion_offline_cpu_and_no_text_echo(self):
        with patch.dict(os.environ, {}, clear=True):
            model = self.fake_model()
            result, module = self.run_mocked(model)
            self.assertEqual(os.environ["HF_HUB_OFFLINE"], "1")
            self.assertEqual(os.environ["TRANSFORMERS_OFFLINE"], "1")
        self.assertEqual(result["status"], "completed")
        self.assertTrue(result["executed"])
        self.assertEqual(result["scores"], [{"id": "example", "score": 0.7}])
        module.load_from_checkpoint.assert_called_once_with(str(self.checkpoint.resolve()), local_files_only=True, strict=True)
        self.assertEqual(model.predict.call_args.kwargs["gpus"], 0)
        self.assertEqual(model.predict.call_args.kwargs["num_workers"], 0)
        serialized = json.dumps(result)
        self.assertNotIn(self.units[0]["source"], serialized)
        self.assertNotIn(self.units[0]["target"], serialized)

    def test_nan_score_not_accepted(self):
        result, _ = self.run_mocked(self.fake_model([float("nan")]))
        self.assertEqual(result["reason"], "nonfinite_score")
        self.assertFalse(result["executed"])

    def test_raw_score_is_not_clipped_into_probability(self):
        result, _ = self.run_mocked(self.fake_model([1.02]))
        self.assertEqual(result["scores"][0]["score"], 1.02)
        self.assertTrue(result["advisory_only"])
        self.assertFalse(result["calibrated_for_project"])

    def test_wrong_score_count_not_accepted(self):
        result, _ = self.run_mocked(self.fake_model([0.1, 0.2]))
        self.assertEqual(result["reason"], "invalid_score_count")

    def test_long_tokens_rejected_instead_of_silently_truncated(self):
        model = self.fake_model()
        model.encoder.tokenizer.encode.return_value = [1] * 513
        result, _ = self.run_mocked(model)
        self.assertEqual(result["reason"], "model_token_limit_exceeded")
        model.predict.assert_not_called()

    def test_reference_model_rejected(self):
        model = self.fake_model()
        model.requires_references.return_value = True
        result, _ = self.run_mocked(model)
        self.assertEqual(result["reason"], "reference_free_model_required")

    def test_failure_does_not_echo_exception_or_unit_text(self):
        model = self.fake_model()
        model.predict.side_effect = RuntimeError("PRIVATE " + self.units[0]["target"])
        result, _ = self.run_mocked(model)
        self.assertEqual(result["failure_type"], "RuntimeError")
        self.assertNotIn("PRIVATE", json.dumps(result))
        self.assertFalse(result["executed"])

    def test_cli_unavailable_receipt_is_valid_json(self):
        process = subprocess.run([sys.executable, str(SCRIPT), "--offline", "--manifest", str(self.path)],
                                 input=self.raw, capture_output=True, check=False)
        self.assertEqual(process.returncode, 2)
        self.assertEqual(json.loads(process.stdout)["status"], "unavailable")
        self.assertEqual(process.stderr, b"")


if __name__ == "__main__":
    unittest.main()
