import importlib.util, os, tempfile, time, unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent.parent / "tools" / "agy_token_guard.py"


def load(tmp):
    os.environ.update(AGY_TOKEN_PATH=f"{tmp}/acp_token.json", AGY_LOG_GLOB=f"{tmp}/agy.log.INFO.*",
                      AGY_GUARD_STATE=f"{tmp}/state.json", BB_BIN="/bin/true")
    spec = importlib.util.spec_from_file_location("g", HERE); m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m); return m


def glog(ts, sev, text):
    return time.strftime(f"{sev}%m%d %H:%M:%S.000000 1 x.py:1] ", time.localtime(ts)) + text


class T(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.mkdtemp(); self.g = load(self.d); self.tok = Path(self.d, "acp_token.json")
        self.sent = []; self.g.notify = lambda t, b: self.sent.append(t)
        self.n = 0

    def write_token(self, s):
        tmp = Path(self.d, "t.tmp"); tmp.write_text(s); os.replace(tmp, self.tok)

    def log(self, ts, sev, text):
        self.n += 1
        name = time.strftime("agy.log.INFO.%Y%m%d-%H%M%S", time.localtime(ts)) + f".{self.n}"
        Path(self.d, name).write_text(glog(ts, sev, text) + "\n")

    def wipe(self, ts):
        self.tok.unlink()
        self.log(ts, "E", "Onboarding failed with terminal error. Wiping credentials.")

    def test_keep_follows_atomic_replace(self):
        self.write_token("a"); self.g.tick({}, time.time())
        self.write_token("b"); self.g.tick({}, time.time())
        self.assertEqual(self.g.KEEP.stat().st_ino, self.tok.stat().st_ino)

    def test_restores_after_onboarding_wipe(self):
        now = time.time()
        self.write_token("x"); st = self.g.tick({}, now)
        self.wipe(now + 1)
        st = self.g.tick(st, now + 3)
        self.assertEqual(self.tok.read_text(), "x"); self.assertEqual(len(st["restores"]), 1)

    def test_deliberate_logout_not_restored(self):
        now = time.time()
        self.write_token("x"); st = self.g.tick({}, now)
        self.tok.unlink(); self.log(now + 1, "I", "Logged out: cleared stored credentials for 'oauth-personal'.")
        st = self.g.tick(st, now + 3)
        self.assertFalse(self.tok.exists()); self.assertIn("missing_since", st)

    def test_logout_after_restore_not_undone(self):
        now = time.time() - 120
        self.write_token("x"); st = self.g.tick({}, now)
        self.wipe(now + 1); st = self.g.tick(st, now + 3)
        self.assertTrue(self.tok.exists())
        st = self.g.tick(st, now + 30)            # token seen after the old marker
        self.tok.unlink()                         # deliberate logout 60 s later
        self.log(now + 60, "I", "Logged out: cleared stored credentials for 'oauth-personal'.")
        st = self.g.tick(st, now + 63)
        self.assertFalse(self.tok.exists())

    def test_keep_dropped_after_deliberate_logout(self):
        now = time.time()
        self.write_token("x"); st = self.g.tick({}, now)
        self.tok.unlink(); st = self.g.tick(st, now + 3)
        self.assertTrue(self.g.KEEP.exists())
        st = self.g.tick(st, now + 3 + self.g.LOG_LOOKBACK_S)
        self.assertFalse(self.g.KEEP.exists())

    def test_alert_after_repeated_restores(self):
        now = time.time() - 60
        self.write_token("x"); st = self.g.tick({}, now)
        for i in range(3):
            self.wipe(now + 10 * i + 1); st = self.g.tick(st, now + 10 * i + 3)
        self.assertEqual(self.sent, ["Антигравити: Google не видит AI Pro"])
        self.wipe(now + 41); self.g.tick(st, now + 43)
        self.assertEqual(len(self.sent), 1)  # cooldown

    def test_missing_alert_once(self):
        st = self.g.tick({}, 1000.0); st = self.g.tick(st, 1601.0); st = self.g.tick(st, 1000.0 + 7 * 3600)
        self.assertEqual(self.sent, ["Антигравити разлогинен"])


if __name__ == "__main__":
    unittest.main()
