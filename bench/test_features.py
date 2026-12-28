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
        self.assertEqual(features.NAMES, ["native_tools", "streaming", "reasoning_replay", "cut_off_retry", "context_management", "loop_detection", "progress_detection", "execution_budgets", "completion_verification", "checkpoints", "cancellation", "adaptive_retry", "skills_support", "personal_instructions", "starting_snapshot", "time_awareness", "check_before_finishing", "change_of_approach", "early_draft", "interactive_bash", "image_view"])
        for name in features.NAMES:
            self.assertRegex(source, rf"\n  {re.escape(name)}:")

    def test_on_by_default(self) -> None:
        defaults = features.parse("")
        # These are on by default and should stay on when no spec is given.
        for name in features.NAMES:
            if name not in features.OFF_BY_DEFAULT:
                self.assertTrue(defaults[name], f"{name} should be on by default")
        # These are off by default.
        for name in features.OFF_BY_DEFAULT:
            if name in defaults:
                self.assertFalse(defaults[name], f"{name} should be off by default")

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

    def test_harness_labels_off_by_default_features_when_on(self) -> None:
        # Off-by-default features that are on should appear as with-<name>.
        for name in features.OFF_BY_DEFAULT:
            if name == "native_tools":
                continue
            label = features.harness(features.parse(f"+{name}"))
            self.assertIn(f"with-{name.replace('_', '-')}", label, f"{name} on should add with-{name}")
        # Every single-feature-on setup should have a unique label (benchmark distinguishability).
        labels = {features.harness(features.parse(f"+{n}")) for n in features.OFF_BY_DEFAULT}
        self.assertEqual(len(labels), len(features.OFF_BY_DEFAULT), "each off-by-default feature on should produce a distinct label")

    def test_harness_includes_budget_when_set(self) -> None:
        no_budget = features.harness(features.parse(""))
        with_budget = features.harness(features.parse(""), budget_ms=120000)
        self.assertNotEqual(no_budget, with_budget)
        self.assertIn("budget-120000", with_budget)

    def test_off_by_default_matches_typescript(self) -> None:
        # OFF_BY_DEFAULT is derived from features/index.ts; verify every entry is a known feature name.
        for name in features.OFF_BY_DEFAULT:
            self.assertIn(name, features.NAMES, f"OFF_BY_DEFAULT contains {name!r} which is not in NAMES")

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
        self.assertTrue(chosen["planning"])
        self.assertFalse(features.parse("-planning", features.profile())["planning"])

    def test_labels_differ_when_a_profile_feature_is_overridden(self) -> None:
        self.use({"features": {"planning": True}})
        self.assertNotIn("planning", features.profile_label())
        self.assertRegex(features.profile_label("-planning"), "^without-planning-profile-")

    def test_labels_name_overridden_limits(self) -> None:
        self.use({"effort": "low"}, KEEL_MAX_STEPS="20", KEEL_CONTEXT_WINDOW="8192", KEEL_BASE_URL="http://h/v1")
        self.assertRegex(features.profile_label(), r"^steps-20-window-8192-server-[0-9a-f]{12}-profile-")

    def test_long_profile_labels_still_fit_in_a_folder_name(self) -> None:
        self.use({"features": {"planning": True}})
        names = [features.harness(features.parse(spec, features.profile()), features.profile_label(spec)) for spec in ("none", "none,+streaming")]
        self.assertNotEqual(*names)
        for name in names:
            self.assertLess(len(name), 151)
            self.assertRegex(name, "-settings-[0-9a-f]{16}-profile-")

    def test_an_override_can_fix_a_clash(self) -> None:
        self.use({"features": {"native_tools": False}, "tools": {"native": "bash"}}, KEEL_FEATURES="+native_tools")
        features.profile()
        self.assertRegex(features.profile_label("+native_tools"), "^profile-")

    def test_the_pinned_copy_keeps_the_file_private(self) -> None:
        self.use({"systemPrompt": {"text": f"private {os.getpid()}"}})
        Path(os.environ["KEEL_PROFILE"]).chmod(0o600)
        self.assertEqual(features.profile_path().stat().st_mode & 0o777, 0o600)

    def test_settings_that_clash_are_rejected_before_anything_runs(self) -> None:
        self.use({"tools": {"native": "bash"}}, KEEL_FEATURES="-native_tools")
        with self.assertRaisesRegex(ValueError, "tools.native requires native_tools"):
            features.profile()

    def test_a_profile_with_a_time_limit_is_checked_at_once(self) -> None:
        self.use({"limits": {"milliseconds": 900000}})
        with mock.patch.object(features.subprocess, "run", side_effect=lambda *a, real=features.subprocess.run, **k: real(*a, **{**k, "timeout": 10})):
            self.assertEqual(features.profile()["limits"], {"milliseconds": 900000})

    def test_the_profile_is_pinned_when_the_run_starts(self) -> None:
        self.use({"effort": "low"})
        source = Path(os.environ["KEEL_PROFILE"])
        label, pinned = features.profile_label(), features.profile_path()
        source.write_text('{"effort": "high"}')
        self.assertEqual(features.profile(), {"effort": "low"})
        self.assertEqual(features.profile_label(), label)
        os.environ["KEEL_PROFILE"] = str(pinned)
        self.assertEqual(features.profile_label(), label)

    def test_a_profile_address_is_used_from_inside_the_container(self) -> None:
        for url, seen in [
            ("https://models.example/v1", "https://models.example/v1"),
            ("http://127.0.0.1:11434/v1", "http://host.docker.internal:11434/v1"),
            ("http://localhost/v1", "http://host.docker.internal/v1"),
        ]:
            self.assertEqual(features.base_url({"baseUrl": url}, "local"), seen)

    def test_label_names_the_profile_and_its_contents(self) -> None:
        self.use({"effort": "low"})
        first = features.profile_label()
        self.assertRegex(first, r"^profile-my-model-[0-9a-f]{16}$")
        self.use({"effort": "high"})
        self.assertNotEqual(features.profile_label(), first)

    def test_a_bad_profile_is_rejected_before_anything_runs(self) -> None:
        self.use({"efort": "low"})
        with self.assertRaisesRegex(ValueError, "unknown profile setting efort"):
            features.profile()

    def test_the_signed_in_connection_stays_on_this_machine(self) -> None:
        self.use({"connection": "claude-code"})
        with self.assertRaisesRegex(ValueError, "containers"):
            features.profile()

    def test_a_graph_in_a_separate_file_is_refused(self) -> None:
        self.use({"verificationGraph": "checks.json"})
        with self.assertRaisesRegex(ValueError, "inside the profile"):
            features.profile()

    def test_profile_values_hold_unless_overridden(self) -> None:
        self.use({"trace": "full", "contextWindow": 9000}, KEEL_EFFORT="high")
        self.assertEqual(features.overrides(features.profile()), {"EFFORT": "high"})
        self.assertIsNone(features.base_url({"connection": "anthropic"}, "local"))
        self.assertEqual(features.base_url({}, "local"), "local")


if __name__ == "__main__":
    unittest.main()
