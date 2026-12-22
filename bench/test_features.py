import json
import os
import re
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import features
import manifest


class Features(unittest.TestCase):
    def test_tool_protocol_adapters_ship_with_the_agent(self) -> None:
        paths = {p.relative_to(manifest.ROOT).as_posix() for p in manifest.SOURCES}
        self.assertIn("protocols/index.ts", paths)
        self.assertIn("protocols/function-tags.ts", paths)

    def test_names_match_features_ts(self) -> None:
        source = (features.ROOT / "features" / "index.ts").read_text()
        self.assertEqual(features.NAMES, ["native_tools", "streaming", "reasoning_replay", "cut_off_retry", "context_management", "loop_detection", "progress_detection", "execution_budgets", "completion_verification", "checkpoints", "cancellation", "adaptive_retry"])
        for name in features.NAMES:
            self.assertRegex(source, rf"\n  {re.escape(name)}: \"")

    def test_everything_is_on_by_default(self) -> None:
        self.assertTrue(all(features.parse("").values()))

    def test_switches_apply_in_order(self) -> None:
        chosen = features.parse("none,+native_tools,+streaming")
        self.assertEqual([n for n, on in chosen.items() if on], ["native_tools", "streaming"])
        self.assertFalse(features.parse("-streaming")["streaming"])
        self.assertTrue(features.parse("-streaming +streaming")["streaming"])

    def test_rejects_unknown_features(self) -> None:
        with self.assertRaisesRegex(ValueError, "unknown feature 'streamng'"):
            features.parse("-streamng")

    def test_harness_labels_name_what_is_off(self) -> None:
        self.assertEqual(features.harness(features.parse("")), "native-tools")
        self.assertEqual(features.harness(features.parse("-native_tools")), "baseline")
        self.assertEqual(features.harness(features.parse("-streaming,-cut_off_retry")), "native-tools-no-streaming-no-cut-off-retry")
        self.assertEqual(features.harness(features.parse("-native_tools,-reasoning_replay")), "baseline-no-reasoning-replay")

    def test_trial_follows_the_tool_format(self) -> None:
        self.assertEqual(features.trial(features.parse("")), "native-tools")
        self.assertEqual(features.trial(features.parse("-native_tools")), "text-and-bash")


class Profiles(unittest.TestCase):
    def use(self, settings: dict, **env: str):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        path = Path(tmp.name) / "My Model.json"
        path.write_text(json.dumps(settings))
        patch = mock.patch.dict(os.environ, {"KEEL_PROFILE": str(path), **env})
        patch.start()
        self.addCleanup(patch.stop)

    def test_no_profile_changes_nothing(self) -> None:
        with mock.patch.dict(os.environ, {}, clear=True):
            self.assertEqual(features.profile(), {})
            self.assertEqual(features.profile_label(), "")
            self.assertEqual(features.overrides({}), {"TRACE": "metrics"})

    def test_profile_switches_apply_before_the_environment(self) -> None:
        self.use({"features": {"streaming": False, "cut_off_retry": False, "planning": True, "context_management": {"control": "off"}}})
        chosen = features.parse("+streaming", features.profile())
        self.assertTrue(chosen["streaming"])
        self.assertFalse(chosen["cut_off_retry"])
        self.assertFalse(chosen["context_management"])
        self.assertNotIn("planning", chosen)

    def test_label_names_the_profile_and_its_contents(self) -> None:
        self.use({"effort": "low"})
        self.assertRegex(features.profile_label(), r"^profile-my-model-[0-9a-f]{8}$")

    def test_a_bad_profile_is_rejected_before_anything_runs(self) -> None:
        self.use({"efort": "low"})
        with self.assertRaisesRegex(ValueError, "unknown profile setting efort"):
            features.profile()

    def test_the_signed_in_connection_stays_on_this_machine(self) -> None:
        self.use({"connection": "claude-code"})
        with self.assertRaisesRegex(ValueError, "containers"):
            features.profile()

    def test_profile_values_hold_unless_overridden(self) -> None:
        self.use({"trace": "full", "contextWindow": 9000}, KEEL_EFFORT="high")
        self.assertEqual(features.overrides(features.profile()), {"EFFORT": "high"})
        self.assertIsNone(features.base_url({"connection": "anthropic"}, "local"))
        self.assertEqual(features.base_url({}, "local"), "local")


if __name__ == "__main__":
    unittest.main()
