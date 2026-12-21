import re
import unittest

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


if __name__ == "__main__":
    unittest.main()
