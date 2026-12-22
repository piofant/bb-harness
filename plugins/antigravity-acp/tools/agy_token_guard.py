#!/usr/bin/env python3
"""Keep the Antigravity ACP login alive across Google-side tier glitches.

Why: agy_acp_server.par deletes ~/.gemini/antigravity-acp/acp_token.json when
Google's loadCodeAssist briefly answers without the paid tier (it then tries the
free tier, which is blocked by location, and treats that as terminal). The
refresh token itself is still valid, so the wipe turns a transient glitch into a
manual re-login.

How (never reads or copies token contents):
- keeps a hard link `.acp_token.keep` to the newest token inode;
- when the token disappears and an agy log line *timestamped after the token was
  last seen* says the wipe came from onboarding failure, restores it by
  hard-linking back;
- any other disappearance (deliberate logout, account switch) is left alone, and
  after LOG_LOOKBACK_S the keep link is dropped so the old login is gone too;
- sends a bb push notification when restores keep repeating (Google really
  dropped the subscription) or once when the login stays missing.
"""
from __future__ import annotations

import datetime as dt
import glob
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path

TOKEN = Path(os.environ.get("AGY_TOKEN_PATH", str(Path.home() / ".gemini/antigravity-acp/acp_token.json")))
KEEP = TOKEN.with_name(".acp_token.keep")
LOG_GLOB = os.environ.get("AGY_LOG_GLOB", "/tmp/agy_acp_server.par.*.log.INFO.*")
STATE = Path(os.environ.get("AGY_GUARD_STATE", str(Path.home() / ".local/state/agy-token-guard.json")))
EVENTS = STATE.with_suffix(".log")
EVENTS_MAX_BYTES = 1_000_000
POLL_S = float(os.environ.get("AGY_GUARD_POLL_S", "3"))
WIPE_MARKERS = ("Onboarding failed with terminal error", "Signing out after onboarding_failed")
LOG_LOOKBACK_S = 300             # how long to wait for a wipe marker before treating it as a logout
RESTORE_ALERT_COUNT = 3          # restores within RESTORE_WINDOW_S -> alert
RESTORE_WINDOW_S = 1800
MISSING_ALERT_S = 600            # login missing this long -> alert (once per missing period)
ALERT_COOLDOWN_S = 6 * 3600
NOTIFY_THREAD = os.environ.get("AGY_GUARD_THREAD", "")
# glog line prefix: "E1214 13:11:00.485479"; year comes from the file name "...20261214-131059..."
_LINE_TS = re.compile(r"^[IWEF](\d{2})(\d{2}) (\d{2}):(\d{2}):(\d{2})\.(\d{6})")
_FILE_YEAR = re.compile(r"\.(\d{4})\d{4}-\d{6}\.")

_last_error = {"text": None}


def event(kind: str, **kw) -> None:
    EVENTS.parent.mkdir(parents=True, exist_ok=True)
    try:
        if EVENTS.stat().st_size > EVENTS_MAX_BYTES:
            os.replace(EVENTS, EVENTS.with_suffix(".log.1"))
    except FileNotFoundError:
        pass
    with EVENTS.open("a") as f:
        f.write(json.dumps({"ts": time.strftime("%Y-%m-%dT%H:%M:%S"), "event": kind, **kw}, ensure_ascii=False) + "\n")


def load_state() -> dict:
    try:
        return json.loads(STATE.read_text())
    except (OSError, ValueError):
        return {}


def save_state(st: dict) -> None:
    STATE.parent.mkdir(parents=True, exist_ok=True)
    tmp = STATE.with_suffix(".tmp")
    tmp.write_text(json.dumps(st))
    os.replace(tmp, STATE)


def inode(p: Path) -> int | None:
    try:
        return p.stat().st_ino
    except FileNotFoundError:
        return None


def refresh_keep() -> bool:
    """Point KEEP at the current token inode. Returns True if it changed."""
    ino = inode(TOKEN)
    if ino is None or ino == inode(KEEP):
        return False
    tmp = KEEP.with_name(KEEP.name + ".new")
    try:
        tmp.unlink(missing_ok=True)
        os.link(TOKEN, tmp)
        os.replace(tmp, KEEP)
        return True
    except FileNotFoundError:  # token replaced/removed between stat and link
        tmp.unlink(missing_ok=True)
        return False


def _line_time(line: str, year: int) -> float | None:
    m = _LINE_TS.match(line)
    if not m:
        return None
    mo, d, h, mi, s, us = (int(x) for x in m.groups())
    try:
        return dt.datetime(year, mo, d, h, mi, s, us).timestamp()  # glog writes local time
    except ValueError:
        return None


def latest_wipe_marker(now: float) -> float | None:
    """Newest onboarding-failure wipe time found in recently modified agy logs."""
    recent = []
    for f in glob.glob(LOG_GLOB):
        try:
            mt = os.stat(f).st_mtime
        except OSError:
            continue
        if now - mt < LOG_LOOKBACK_S:
            recent.append((mt, f))
    best = None
    for _, f in sorted(recent, reverse=True)[:40]:
        ym = _FILE_YEAR.search(os.path.basename(f))
        year = int(ym.group(1)) if ym else time.localtime(now).tm_year
        try:
            with open(f, "r", errors="replace") as fh:
                for line in fh:
                    if any(m in line for m in WIPE_MARKERS):
                        t = _line_time(line, year)
                        if t is not None and (best is None or t > best):
                            best = t
        except OSError:
            continue
    return best


def notify(title: str, body: str) -> None:
    cmd = [os.environ.get("BB_BIN", "bb"), "push-notifications", "send", "--title", title, "--body", body]
    if NOTIFY_THREAD:
        cmd += ["--thread", NOTIFY_THREAD]
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=30)
        event("notify", title=title, rc=r.returncode, err=r.stderr[-300:])
    except (OSError, subprocess.SubprocessError) as e:
        event("notify_failed", title=title, error=str(e)[:300])


def maybe_alert(st: dict, key: str, title: str, body: str, now: float) -> None:
    last = st.get("alerts", {}).get(key)
    if last is None or now - last >= ALERT_COOLDOWN_S:
        notify(title, body)
        st.setdefault("alerts", {})[key] = now


def tick(st: dict, now: float) -> dict:
    if inode(TOKEN) is not None:
        if refresh_keep():
            event("keep_updated")
        st["last_present"] = now
        st.pop("missing_since", None)
        st.pop("missing_alerted", None)
        return st

    last_present = st.get("last_present")
    if inode(KEEP) is not None and last_present is not None:
        marker = latest_wipe_marker(now)
        # Only a wipe logged after we last saw the token counts; an older marker
        # must not undo a later deliberate logout.
        if marker is not None and marker >= last_present - POLL_S - 2:
            try:
                os.link(KEEP, TOKEN)
            except FileExistsError:
                return st
            st["last_present"] = now
            restores = [t for t in st.get("restores", []) if now - t < RESTORE_WINDOW_S] + [now]
            st["restores"] = restores
            st.pop("missing_since", None)
            event("restored", restores_in_window=len(restores))
            if len(restores) >= RESTORE_ALERT_COUNT:
                maybe_alert(st, "tier", "Антигравити: Google не видит AI Pro",
                            "Вход возвращаю, но Google снова отказал. Проверь подписку на one.google.com.", now)
            return st

    st.setdefault("missing_since", now)
    missing_for = now - st["missing_since"]
    if missing_for >= LOG_LOOKBACK_S and inode(KEEP) is not None:
        KEEP.unlink(missing_ok=True)  # deliberate logout: don't keep the old login around
        event("keep_dropped")
    if missing_for >= MISSING_ALERT_S and not st.get("missing_alerted"):
        notify("Антигравити разлогинен",
               "Нужен повторный вход Google: tools/agy_relogin.py в плагине antigravity-acp.")
        st["missing_alerted"] = True
    return st


def main() -> None:
    event("start", token=str(TOKEN))
    st = load_state()
    while True:
        try:
            st = tick(st, time.time())
            save_state(st)
            _last_error["text"] = None
        except Exception as e:  # keep the guard alive; record each distinct failure once
            text = repr(e)[:300]
            if text != _last_error["text"]:
                event("error", error=text)
                _last_error["text"] = text
        time.sleep(POLL_S)


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "--once":
        save_state(tick(load_state(), time.time()))
    else:
        main()
