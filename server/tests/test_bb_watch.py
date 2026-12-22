import json
import time
import tempfile
import unittest
from pathlib import Path

import sys
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "automations"))
import bb_watch as w  # noqa: E402

H = 3600 * 1000
NOW = 1_800_000_000_000


def auto(aid="a1", status="succeeded", last=NOW - H, enabled=True, nxt=NOW + H, err=None, name="Коммит"):
    return {"id": aid, "name": name, "enabled": enabled, "lastRunStatus": status, "lastRunAt": last,
            "nextRunAt": nxt, "lastError": err}


class AutomationAlerts(unittest.TestCase):
    def test_success_is_silent_and_remembered(self):
        alerts, seen = w.automation_alerts([auto()], {}, NOW, first_run=False)
        self.assertEqual(alerts, [])
        self.assertEqual(seen["a1"], NOW - H)

    def test_failure_reported_once_per_run(self):
        a = auto(status="failed", err="exit 1:\n  boom")
        alerts, seen = w.automation_alerts([a], {}, NOW, first_run=False)
        self.assertEqual(alerts, ["«Коммит»: failed — exit 1: boom"])
        again, _ = w.automation_alerts([a], seen, NOW, first_run=False)
        self.assertEqual(again, [])
        later = auto(status="failed", last=NOW - 10)
        third, _ = w.automation_alerts([later], seen, NOW, first_run=False)
        self.assertEqual(len(third), 1)

    def test_first_run_skips_old_failures_but_reports_fresh(self):
        old = auto("old", status="failed", last=NOW - 72 * H)
        fresh = auto("new", status="failed", last=NOW - H, name="Новая")
        alerts, seen = w.automation_alerts([old, fresh], {}, NOW, first_run=True)
        self.assertEqual(alerts, ["«Новая»: failed"])
        self.assertIn("old", seen)

    def test_disabled_and_never_run_are_ignored(self):
        alerts, _ = w.automation_alerts(
            [auto(status="failed", enabled=False), auto("b", status=None, last=None)], {}, NOW, False)
        self.assertEqual(alerts, [])

    def test_missed_schedule_reported_once(self):
        a = auto(nxt=NOW - 3 * H)
        alerts, seen = w.automation_alerts([a], {}, NOW, False)
        self.assertEqual(alerts, ["«Коммит»: не запустилась вовремя"])
        again, _ = w.automation_alerts([a], seen, NOW, False)
        self.assertEqual(again, [])
        soon, _ = w.automation_alerts([auto(nxt=NOW - H)], {}, NOW, False)
        self.assertEqual(soon, [])


class PluginAlerts(unittest.TestCase):
    def test_reports_new_broken_enabled_plugins_once(self):
        plugins = [{"id": "ok", "enabled": True, "status": "running"},
                   {"id": "off", "enabled": False, "status": "disabled"},
                   {"id": "bad", "enabled": True, "status": "degraded", "statusDetail": "service did not stop"}]
        alerts, bad = w.plugin_alerts(plugins, set())
        self.assertEqual(alerts, ["плагин bad: degraded — service did not stop"])
        self.assertEqual(bad, ["bad:degraded"])
        again, _ = w.plugin_alerts(plugins, set(bad))
        self.assertEqual(again, [])

    def test_recovered_plugin_can_alert_again_later(self):
        _, bad = w.plugin_alerts([{"id": "x", "enabled": True, "status": "running"}], {"x:failed"})
        self.assertEqual(bad, [])


class TestDirs(unittest.TestCase):
    def test_only_enabled_path_plugins_inside_dir_with_tests(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for name, scripts, modules in [("a", {"test": "vitest run"}, True), ("b", {}, True), ("c", {"test": "x"}, False)]:
                (root / name).mkdir()
                (root / name / "package.json").write_text(json.dumps({"scripts": scripts}))
                if modules:
                    (root / name / "node_modules").mkdir()
            plugins = [{"id": "a", "enabled": True, "source": f"path:{root / 'a'}"},
                       {"id": "a-off", "enabled": False, "source": f"path:{root / 'a'}"},
                       {"id": "b", "enabled": True, "source": f"path:{root / 'b'}"},
                       {"id": "c", "enabled": True, "source": f"path:{root / 'c'}"},
                       {"id": "out", "enabled": True, "source": "path:/elsewhere/x"},
                       {"id": "git", "enabled": True, "source": "git:https://x"}]
            self.assertEqual(w.our_test_dirs(plugins, root), [("a", root / "a")])


class TestAlert(unittest.TestCase):
    def test_missing_runner_is_named_as_setup_problem(self):
        self.assertIn("не запускаются", w.test_alert({"plugin": "chime", "tail": "sh: 1: vitest: not found"}))
        self.assertEqual(w.test_alert({"plugin": "x", "tail": "1 failed"}), "тесты x упали: 1 failed")
        self.assertEqual(w.test_alert({"plugin": "x", "tail": ""}), "тесты x упали")


class ComposePush(unittest.TestCase):
    def test_nothing_to_say(self):
        self.assertIsNone(w.compose_push([]))

    def test_single_and_many_alerts_fit_limits(self):
        self.assertEqual(w.compose_push(["«A»: failed"]), ("bb: сбой", "«A»: failed"))
        many = [f"«Автоматизация номер {i}»: failed — длинная ошибка" for i in range(9)]
        title, body = w.compose_push(many)
        self.assertEqual(title, "bb: сбоев — 9")
        self.assertLessEqual(len(body), w.BODY_MAX)
        self.assertRegex(body, r"; ещё \d+$")

    def test_overlong_first_alert_is_clipped(self):
        title, body = w.compose_push(["x" * 400, "y"])
        self.assertLessEqual(len(body), w.BODY_MAX)
        self.assertTrue(body.endswith("; ещё 1"))

    def test_update_report_even_when_green(self):
        self.assertEqual(w.compose_push([], "bb 0.50.1 → 0.51.0: тесты 5/5 ок"),
                         ("bb 0.50.1 → 0.51.0: тесты 5/5 ок", "Плагины в порядке."))


class WatchErrorRedaction(unittest.TestCase):
    def test_watch_error_is_redacted(self):
        alert, _ = w.watch_error_alert(["plugins: RuntimeError: bb plugin list: TOKEN=abc123secret"], None)
        self.assertNotIn("abc123secret", alert)


if __name__ == "__main__":
    unittest.main()


# ---------- находки ревью 02.12 ----------
from unittest import mock


class ReviewFixes(unittest.TestCase):
    def test_running_then_failed_with_same_start_is_reported(self):
        _, seen = w.automation_alerts([auto(status="running")], {}, NOW, first_run=False)
        alerts, _ = w.automation_alerts([auto(status="failed")], seen, NOW, first_run=False)
        self.assertEqual(alerts, ["«Коммит»: failed"])

    def test_first_run_means_no_seen_map(self):
        self.assertTrue(w.is_first_run({}))
        self.assertTrue(w.is_first_run({"bb_version": None}))
        self.assertFalse(w.is_first_run({"seen": {}}))

    def test_starting_plugin_is_not_an_alert(self):
        alerts, bad = w.plugin_alerts([{"id": "x", "enabled": True, "status": "starting"}], set())
        self.assertEqual((alerts, bad), ([], []))

    def test_test_output_is_decolored_and_names_the_failure(self):
        raw = "\x1b[31m FAIL \x1b[39m test/a.test.ts > parses x\n\x1b[90m 3| \x1b[39mit(...)\n Tests  1 failed | 4 passed (5)\n"
        summary = w.summarize_test_output(raw)
        self.assertNotIn("\x1b", summary)
        self.assertIn("FAIL test/a.test.ts > parses x", summary)
        self.assertIn("Tests 1 failed | 4 passed (5)", summary)

    def test_secrets_in_errors_are_masked(self):
        text = w.redact("exit 1: TOKEN=abc123secret api_key: zzz Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789")
        self.assertNotIn("abc123secret", text)
        self.assertNotIn("zzz", text)
        self.assertNotIn("abcdefghijklmnopqrstuvwxyz0123456789", text)
        self.assertIn("exit 1", text)

    def test_watch_error_is_pushed_once_until_it_changes(self):
        alert, last = w.watch_error_alert(["automations: boom"], None)
        self.assertIsNotNone(alert)
        again, last2 = w.watch_error_alert(["automations: boom"], last)
        self.assertIsNone(again)
        cleared, last3 = w.watch_error_alert([], last2)
        self.assertEqual((cleared, last3), (None, None))

    def test_path_traversal_outside_plugins_dir_is_excluded(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "plugins"
            other = Path(tmp) / "other"
            for d in (root, other):
                d.mkdir()
            (other / "package.json").write_text(json.dumps({"scripts": {"test": "x"}}))
            (other / "node_modules").mkdir()
            plugins = [{"id": "sneaky", "enabled": True, "source": f"path:{root}/../other"}]
            self.assertEqual(w.our_test_dirs(plugins, root), [])


class MainFlow(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        self.patches = [mock.patch.object(w, "STATE_DIR", self.dir),
                        mock.patch.object(w, "bb_version", return_value="0.51.0")]
        for p in self.patches:
            p.start()

    def tearDown(self):
        for p in self.patches:
            p.stop()
        self.tmp.cleanup()

    def state(self):
        path = self.dir / "state.json"
        return json.loads(path.read_text()) if path.exists() else None

    def test_failed_push_keeps_previous_state_so_next_run_retries(self):
        (self.dir / "state.json").write_text(json.dumps({"seen": {}, "plugin_bad": [], "bb_version": "0.51.0"}))
        failing = [auto(status="failed", last=int(time.time() * 1000))]
        with mock.patch.object(w, "list_automations", return_value=failing), \
                mock.patch.object(w, "list_plugins", return_value=[]), \
                mock.patch.object(w, "send_push", return_value=(False, "offline")):
            w.main([])
        self.assertEqual(self.state()["seen"], {})
        with mock.patch.object(w, "list_automations", return_value=failing), \
                mock.patch.object(w, "list_plugins", return_value=[]), \
                mock.patch.object(w, "send_push", return_value=(True, "ok")) as push:
            w.main([])
        push.assert_called_once()

    def test_failed_push_on_first_run_stays_first_run(self):
        with mock.patch.object(w, "list_automations", return_value=[auto(status="failed", last=int(time.time() * 1000))]), \
                mock.patch.object(w, "list_plugins", return_value=[]), \
                mock.patch.object(w, "send_push", return_value=(False, "offline")):
            w.main([])
        self.assertTrue(w.is_first_run(self.state() or {}))

    def test_update_with_broken_plugin_listing_defers_tests_and_version(self):
        (self.dir / "state.json").write_text(json.dumps({"seen": {}, "plugin_bad": [], "bb_version": "0.50.1"}))
        with mock.patch.object(w, "list_automations", return_value=[]), \
                mock.patch.object(w, "list_plugins", side_effect=RuntimeError("cli changed")), \
                mock.patch.object(w, "run_tests") as tests, \
                mock.patch.object(w, "send_push", return_value=(True, "ok")):
            w.main([])
        tests.assert_not_called()
        self.assertEqual(self.state()["bb_version"], "0.50.1")
