"""Tests for tools/agy_session_repair.py on synthetic session DBs (same wire format)."""
import glob
import os
import sqlite3
import sys
import tempfile
import time
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "tools"))
import agy_session_repair as r  # noqa: E402

NOW = 1_800_000_000


def msg(*fields):
    return r.encode_pb(list(fields))


def started_meta(ts):
    return (5, 2, msg((1, 2, msg((1, 0, ts), (2, 0, 0))), (3, 0, 5)))


def user_step(text):
    # Real input steps: field 19 is a message, the text sits in 19.2 (and again in 19.3.1).
    full = f"<system_instructions>rules</system_instructions> {text}".encode()
    return msg((19, 2, msg((2, 2, full), (3, 2, msg((1, 2, full))))))


def planner_step(answer, thinking="hmm"):
    return msg((20, 2, msg((1, 2, answer.encode()), (3, 2, thinking.encode()))))


def tool_step(title):
    return msg((5, 2, msg((30, 2, title.encode()))))


def done_checkpoint(idx, summary="## Summary\nold work", number=None):
    cp = [(5, 2, summary.encode()), (12, 0, idx), (19, 2, b"first question")]
    if number is not None:
        cp.insert(0, (1, 0, number))
    return msg((1, 0, 23), (4, 0, 3), started_meta(NOW - 9000), (30, 2, msg(*cp)))


def running_checkpoint(ts):
    return msg((1, 0, 23), (4, 0, 2), started_meta(ts), (30, 2, msg((1, 0, 1))))


def error_step(text=b"agent executor error: could not find doneCh for checkpoint"):
    return msg((5, 2, text))


class Holder:
    """Another process with the DB open, like a live server."""

    def __init__(self, path):
        import subprocess
        self.p = subprocess.Popen([sys.executable, "-c",
                                   "import sys,time; f=open(sys.argv[1],'rb'); print('ok', flush=True); time.sleep(60)", path],
                                  stdout=subprocess.PIPE, text=True)
        self.p.stdout.readline()

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.p.kill()
        self.p.wait()


class RepairTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.addCleanup(__import__("shutil").rmtree, self.dir, True)
        self._orig = (r.CONV_DIR, r.STATE, r.EVENTS)
        self.addCleanup(self._restore_globals)
        self.db = os.path.join(self.dir, "sess-1.db")
        r.EVENTS = os.path.join(self.dir, "events.log")
        con = sqlite3.connect(self.db)
        con.execute("CREATE TABLE steps (idx integer, step_type integer NOT NULL DEFAULT 0, "
                    "status integer NOT NULL DEFAULT 0, error_details blob, step_payload blob)")
        con.commit()
        con.close()

    def _restore_globals(self):
        r.CONV_DIR, r.STATE, r.EVENTS = self._orig

    def add(self, rows):
        con = sqlite3.connect(self.db)
        with con:
            for idx, stype, status, payload in rows:
                con.execute("INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?,?,?,?)",
                            (idx, stype, status, payload))
        con.close()

    def steps(self):
        con = sqlite3.connect(self.db)
        try:
            return {i: (t, s, p) for i, t, s, p in
                    con.execute("SELECT idx, step_type, status, step_payload FROM steps ORDER BY idx")}
        finally:
            con.close()

    def standard_session(self, cp_started=NOW - 5000, tail=None):
        rows = [
            (0, 14, 3, user_step("first question")),
            (1, 15, 3, planner_step("first answer")),
            (2, 23, 3, done_checkpoint(2, number=4)),
            (3, 14, 3, user_step("почини quota.ts")),
            (4, 21, 3, tool_step("Read quota.ts")),
            (5, 15, 3, planner_step("Готово, поправил.")),
            (6, 23, 2, running_checkpoint(cp_started)),
            (7, 15, 3, planner_step("after checkpoint")),
        ]
        rows += tail if tail is not None else [
            (8, 17, 3, error_step()),
            (9, 14, 3, user_step("продолжи")),
            (10, 17, 3, error_step()),
        ]
        self.add(rows)

    def test_repairs_orphaned_checkpoint_and_drops_failed_tail(self):
        self.standard_session()
        res = r.repair(self.db, now=NOW, check_open=False)
        self.assertEqual(res["result"], "repaired", res)
        self.assertEqual(res["checkpoints"], [6])
        self.assertEqual(res["built_from"], [2])
        self.assertEqual(res["dropped_tail"], [8, 9, 10])
        self.assertTrue(os.path.exists(res["backup"]))
        steps = self.steps()
        self.assertEqual(max(steps), 7)
        stype, status, payload = steps[6]
        self.assertEqual((stype, status), (23, 3))
        outer = r.parse_pb(payload)
        self.assertEqual(r.get(outer, 4), [3])
        cp = r.parse_pb(r.get(outer, 30)[0])
        self.assertEqual(r.get(cp, 1), [5])          # previous checkpoint was #4
        self.assertEqual(r.get(cp, 11), [2])
        self.assertEqual(r.get(cp, 12), [6])
        summary = r.get(cp, 5)[0].decode()
        self.assertTrue(summary.startswith("## Summary\nold work"))
        self.assertIn("USER: почини quota.ts", summary)
        self.assertIn("tool: Read quota.ts", summary)
        self.assertIn("ASSISTANT: Готово, поправил.", summary)
        self.assertNotIn("first answer", summary)    # already in the old summary
        self.assertIn(b"\xd0\xbf\xd0\xbe\xd1\x87\xd0\xb8\xd0\xbd\xd0\xb8 quota.ts", b"".join(r.get(cp, 19)))
        self.assertEqual(r.orphans(sqlite3.connect(self.db)), [])

    def test_second_run_is_a_no_op(self):
        self.standard_session()
        r.repair(self.db, now=NOW, check_open=False)
        backups = glob.glob(self.db + ".bak-*")
        res = r.repair(self.db, now=NOW, check_open=False)
        self.assertEqual(res["result"], "clean")
        self.assertEqual(glob.glob(self.db + ".bak-*"), backups)

    def test_keeps_tail_with_real_work_after_the_error(self):
        self.standard_session(tail=[
            (8, 17, 3, error_step()),
            (9, 14, 3, user_step("ещё раз")),
            (10, 15, 3, planner_step("some real answer")),
        ])
        res = r.repair(self.db, now=NOW, check_open=False)
        self.assertEqual(res["result"], "repaired")
        self.assertEqual(res["dropped_tail"], [])
        self.assertEqual(max(self.steps()), 10)

    def test_keeps_unrelated_errors(self):
        self.standard_session(tail=[(8, 17, 3, error_step(b"some other failure"))])
        res = r.repair(self.db, now=NOW, check_open=False)
        self.assertEqual(res["dropped_tail"], [])
        self.assertIn(8, self.steps())

    def test_skips_young_checkpoint_unless_on_load(self):
        self.standard_session(cp_started=NOW - 30)
        before = self.steps()
        res = r.repair(self.db, now=NOW, check_open=False)
        self.assertEqual(res["result"], "skipped")
        self.assertIn("30 s old", res["reason"])
        self.assertEqual(self.steps(), before)
        self.assertEqual(glob.glob(self.db + ".bak-*"), [])
        res = r.repair(self.db, now=NOW, min_age=0, check_open=False)
        self.assertEqual(res["result"], "repaired")

    def test_skips_without_earlier_checkpoint(self):
        self.add([
            (0, 14, 3, user_step("hi")),
            (1, 23, 2, running_checkpoint(NOW - 5000)),
            (2, 17, 3, error_step()),
        ])
        before = self.steps()
        res = r.repair(self.db, now=NOW, check_open=False)
        self.assertEqual(res["result"], "skipped")
        self.assertIn("no earlier finished checkpoint", res["reason"])
        self.assertEqual(self.steps(), before)

    def test_skips_db_open_by_a_process(self):
        self.standard_session()
        with Holder(self.db):
            res = r.repair(self.db, now=NOW)
        self.assertEqual(res["result"], "skipped")
        self.assertIn("open", res["reason"])
        self.assertEqual(self.steps()[6][1], 2)
        res = r.repair(self.db, now=NOW)
        self.assertEqual(res["result"], "repaired")

    def test_clean_db(self):
        self.add([(0, 14, 3, user_step("hi")), (1, 23, 3, done_checkpoint(1))])
        self.assertEqual(r.repair(self.db, now=NOW, check_open=False)["result"], "clean")
        self.assertEqual(glob.glob(self.db + ".bak-*"), [])

    def test_two_orphans_are_chained(self):
        self.add([
            (0, 14, 3, user_step("q1")),
            (1, 23, 3, done_checkpoint(1, number=2)),
            (2, 14, 3, user_step("q2")),
            (3, 23, 2, running_checkpoint(NOW - 9000)),
            (4, 14, 3, user_step("q3")),
            (5, 23, 2, running_checkpoint(NOW - 5000)),
            (6, 17, 3, error_step()),
        ])
        res = r.repair(self.db, now=NOW, check_open=False)
        self.assertEqual(res["result"], "repaired", res)
        self.assertEqual(res["built_from"], [1, 3])
        self.assertEqual(res["dropped_tail"], [6])
        steps = self.steps()
        cp3 = r.parse_pb(r.get(r.parse_pb(steps[3][2]), 30)[0])
        cp5 = r.parse_pb(r.get(r.parse_pb(steps[5][2]), 30)[0])
        self.assertEqual((r.get(cp3, 1), r.get(cp3, 11)), ([3], [1]))
        self.assertEqual((r.get(cp5, 1), r.get(cp5, 11)), ([4], [3]))
        summary5 = r.get(cp5, 5)[0].decode()
        self.assertIn("USER: q2", summary5)   # inherited from the repaired checkpoint 3
        self.assertIn("USER: q3", summary5)

    def test_failed_check_restores_the_backup(self):
        self.standard_session()
        before = self.steps()
        real = r.orphans
        r.orphans = lambda con: [6]  # pretend the orphan is still there after the repair
        try:
            res = r.repair(self.db, now=NOW, check_open=False)
        finally:
            r.orphans = real
        self.assertEqual(res["result"], "check-failed-restored")
        self.assertEqual(self.steps(), before)

    def test_waits_for_or_skips_a_running_repair(self):
        import fcntl
        import threading
        self.standard_session()
        r.CONV_DIR = self.dir
        fd = os.open(os.path.join(self.dir, ".agy-session-repair.lock"), os.O_CREAT | os.O_RDWR)
        fcntl.flock(fd, fcntl.LOCK_EX)
        try:
            res = r.repair(self.db, now=NOW, check_open=False)
            self.assertEqual(res["result"], "skipped")
            self.assertIn("another repair", res["reason"])
            threading.Timer(0.4, lambda: os.close(fd)).start()
            res = r.repair(self.db, now=NOW, check_open=False, lock_wait_s=5)
            self.assertEqual(res["result"], "repaired")
        finally:
            try:
                os.close(fd)
            except OSError:
                pass

    def test_session_ids_cannot_escape(self):
        r.CONV_DIR = self.dir
        self.assertEqual(r.db_path("17666acc-a1e3"), os.path.join(self.dir, "17666acc-a1e3.db"))
        for bad in ("x.db", "..", "a b", ""):
            with self.assertRaises(ValueError):
                r.db_path(bad)
        self.assertEqual(r.db_path("/tmp/x.db"), "/tmp/x.db")

    def test_backups_are_pruned_but_manual_ones_kept(self):
        self.standard_session()
        manual = self.db + ".bak-20261209-1950"
        open(manual, "w").close()
        made, t0 = [], time.time() - 1000
        for i in range(5):
            made.append(r.backup(self.db))
            os.utime(made[-1], (t0 + i, t0 + i))  # strictly increasing, all in the past
        left = sorted(glob.glob(self.db + ".bak-*"))
        self.assertIn(manual, left)
        self.assertEqual(sorted(set(left) - {manual}), sorted(made[-3:]))

    def test_db_without_tables_is_clean(self):
        empty = os.path.join(self.dir, "empty.db")
        sqlite3.connect(empty).close()
        self.assertEqual(r.repair(empty, now=NOW, check_open=False)["result"], "clean")

    def test_missing_db(self):
        self.assertEqual(r.repair(os.path.join(self.dir, "nope.db"))["result"], "missing")

    def test_long_history_is_capped(self):
        self.add([(0, 14, 3, user_step("q")), (1, 23, 3, done_checkpoint(1))])
        self.add([(i, 21, 3, tool_step(f"tool number {i} " + "x" * 150)) for i in range(2, 400)])
        self.add([(400, 23, 2, running_checkpoint(NOW - 5000))])
        res = r.repair(self.db, now=NOW, check_open=False)
        self.assertEqual(res["result"], "repaired")
        cp = r.parse_pb(r.get(r.parse_pb(self.steps()[400][2]), 30)[0])
        summary = r.get(cp, 5)[0].decode()
        self.assertLess(len(summary), r.ADDENDUM_CAP + 1000)
        self.assertIn("tool number 399", summary)     # most recent kept

    def _auto_env(self):
        r.CONV_DIR, r.STATE = self.dir, os.path.join(self.dir, "state.json")

    def test_auto_first_pass_only_touches_recent_sessions(self):
        import shutil
        self.standard_session()
        old = os.path.join(self.dir, "old.db")
        shutil.copy(self.db, old)
        os.utime(old, (NOW - 10 * 86400, NOW - 10 * 86400))
        os.utime(self.db, (NOW - 3000, NOW - 3000))
        orig = (r.CONV_DIR, r.STATE)
        self._auto_env()
        try:
            res = r.auto(now=NOW)
        finally:
            r.CONV_DIR, r.STATE = orig
        self.assertEqual([x["session"] for x in res if x["result"] == "repaired"], ["sess-1"])
        self.assertEqual(r.orphans(sqlite3.connect(old)), [6])

    def test_auto_retries_a_session_that_was_open(self):
        self.standard_session()
        os.utime(self.db, (NOW - 3000, NOW - 3000))
        orig = (r.CONV_DIR, r.STATE)
        self._auto_env()
        try:
            with Holder(self.db):
                res = r.auto(now=NOW)
            self.assertEqual([x["result"] for x in res], ["skipped"])
            # Next pass much later: the DB did not change, but it is still pending.
            res = r.auto(now=NOW + 86400)
            self.assertEqual([x["result"] for x in res], ["repaired"])
            self.assertEqual(r.auto(now=NOW + 86400 + 120), [])
        finally:
            r.CONV_DIR, r.STATE = orig


if __name__ == "__main__":
    unittest.main()
