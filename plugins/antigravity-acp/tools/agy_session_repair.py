#!/usr/bin/env python3
"""Repair Antigravity ACP sessions stuck on "could not find doneCh for checkpoint".

The agy server compacts long chats in the background: it writes a checkpoint step
(step_type 23) with status RUNNING (2) and later rewrites it as DONE (3) with a summary.
If the process dies first (bb idle shutdown, a crash, the token wipe), the step stays
RUNNING forever. Any later process that loads the session waits for that checkpoint's
in-memory channel, which no longer exists, and every prompt fails with
"agent executor error: could not find doneCh for checkpoint".

Fix: turn the orphaned checkpoint into a DONE one built from the previous DONE checkpoint
plus a short addendum of what happened between them, and drop the failed tail (error
steps and the prompts they answered). The same fix as a manual repair, made generic.

Usage:
  agy_session_repair.py scan                 list sessions with orphaned checkpoints
  agy_session_repair.py fix <session-id|db> [--on-load]
                                             repair one session (backup kept next to it);
                                             --on-load: called by the ACP wrapper right before
                                             the server opens the session, so no age check
  agy_session_repair.py auto                 repair what changed since the last pass (systemd timer)

Safety: skips a DB that any process has open, a checkpoint younger than MIN_AGE_S (it may
still be finishing; not checked with --on-load), and a checkpoint with no earlier DONE
checkpoint to build from.
Only chat history is touched; credentials are never read.
"""
import datetime as dt
import glob
import json
import os
import re
import sqlite3
import sys
import time

GEMINI_HOME = os.environ.get("GEMINI_HOME") or os.path.expanduser("~/.gemini")
CONV_DIR = os.path.join(GEMINI_HOME, "antigravity-acp", "conversations")
EVENTS = os.path.expanduser("~/.local/state/agy-session-repair.log")
STATE = os.path.expanduser("~/.local/state/agy-session-repair.json")
RESCAN_MARGIN_S = 300    # overlap between timer passes
# A live server keeps the session DB open from load to exit, so "nobody has it open" already
# means the checkpoint is orphaned; the age check only covers a server that is starting up.
MIN_AGE_S = 120          # a real checkpoint finishes in ~30 s
AUTO_RECENT_S = 3 * 86400  # auto mode only looks at sessions touched recently
ADDENDUM_CAP = 20000     # chars of recovered history added to the summary

CHECKPOINT, USER_INPUT, PLANNER, ERROR, TOOL = 23, 14, 15, 17, 21
RUNNING, DONE = 2, 3


# --- minimal protobuf wire format ------------------------------------------------------
def _varint(buf, i):
    v = shift = 0
    while True:
        b = buf[i]
        i += 1
        v |= (b & 0x7F) << shift
        if not b & 0x80:
            return v, i
        shift += 7


def _enc_varint(v):
    out = bytearray()
    while True:
        b = v & 0x7F
        v >>= 7
        if v:
            out.append(b | 0x80)
        else:
            out.append(b)
            return bytes(out)


def parse_pb(buf):
    i, fields = 0, []
    while i < len(buf):
        key, i = _varint(buf, i)
        fn, wt = key >> 3, key & 7
        if wt == 0:
            v, i = _varint(buf, i)
        elif wt == 2:
            ln, i = _varint(buf, i)
            v = buf[i:i + ln]
            i += ln
            if i > len(buf):
                raise ValueError("truncated")
        elif wt == 1:
            v, i = buf[i:i + 8], i + 8
        elif wt == 5:
            v, i = buf[i:i + 4], i + 4
        else:
            raise ValueError(f"wire type {wt}")
        fields.append((fn, wt, v))
    return fields


def encode_pb(fields):
    out = bytearray()
    for fn, wt, v in fields:
        out += _enc_varint((fn << 3) | wt)
        if wt == 0:
            out += _enc_varint(v)
        elif wt == 2:
            out += _enc_varint(len(v)) + v
        else:
            out += v
    return bytes(out)


def get(fields, fn):
    return [v for f, _, v in fields if f == fn]


def path_get(buf, path):
    """Values at a field path like (20, 7, 3); [] if absent or not a message."""
    vals = [buf]
    for fn in path:
        nxt = []
        for v in vals:
            if isinstance(v, (bytes, bytearray)):
                try:
                    nxt += get(parse_pb(v), fn)
                except Exception:
                    pass
        vals = nxt
    return vals


def text(v, limit):
    try:
        s = v.decode("utf-8")
    except Exception:
        return ""
    s = " ".join(s.split())
    return s if len(s) <= limit else s[:limit] + "…"


# --- reading a session ------------------------------------------------------------------
def user_message(payload):
    """The user's own words from an input step (bb prepends <system_instructions>)."""
    for v in path_get(payload, (19, 2)):
        try:
            s = v.decode("utf-8")
        except Exception:
            continue
        if "</system_instructions>" in s:
            s = s.rsplit("</system_instructions>", 1)[1]
        s = s.strip()
        if s:
            return s
    return ""


def checkpoint_started(payload):
    """Unix time the checkpoint step was created (metadata field 5.1.1), or None."""
    vals = path_get(payload, (5, 1))
    if not vals:
        return None
    try:
        secs = get(parse_pb(vals[0]), 1)
        return secs[0] if secs else None
    except Exception:
        return None


def addendum(steps):
    """Readable account of the steps a lost checkpoint should have summarized."""
    lines = []
    for idx, stype, payload in steps:
        if stype == USER_INPUT:
            msg = user_message(payload)
            if msg:
                lines.append(f"- idx={idx} USER: {text(msg.encode(), 1500)}")
        elif stype == PLANNER:
            for v in path_get(payload, (20, 1)):
                t = text(v, 1200)
                if t:
                    lines.append(f"- idx={idx} ASSISTANT: {t}")
            for v in path_get(payload, (20, 3)):
                t = text(v, 300)
                if t:
                    lines.append(f"- idx={idx} (thinking) {t}")
        elif stype == TOOL:
            for v in path_get(payload, (5, 30)):
                t = text(v, 200)
                if t:
                    lines.append(f"- idx={idx} tool: {t}")
    body = "\n".join(lines)
    if len(body) > ADDENDUM_CAP:  # keep the most recent part, it matters most
        body = "…\n" + body[-ADDENDUM_CAP:]
    first = steps[0][0] if steps else 0
    last = steps[-1][0] if steps else 0
    return (f"\n\n## Addendum (steps {first}-{last}, recovered from an interrupted checkpoint)\n"
            f"The background summary for these steps was lost when the server stopped. "
            f"What happened, in order:\n{body}\n")


def is_doneCh_error(stype, payload, error_details):
    return stype == ERROR and (b"doneCh" in (payload or b"") or b"doneCh" in (error_details or b""))


def db_path(arg):
    """A path only when it looks like one; otherwise a session id inside CONV_DIR."""
    if "/" in arg:
        return os.path.abspath(arg)
    if not re.fullmatch(r"[A-Za-z0-9-]{1,128}", arg):
        raise ValueError(f"bad session id: {arg!r}")
    return os.path.join(CONV_DIR, f"{arg}.db")


def open_by_process(path):
    """True if any process has the DB (or its -wal/-shm) open. Fails closed: a /proc entry
    we may not read (not root) counts as open."""
    real = os.path.realpath(path)
    targets = {real, real + "-wal", real + "-shm"}
    me = str(os.getpid())
    for fd_dir in glob.glob("/proc/[0-9]*/fd"):
        if fd_dir.split("/")[2] == me:
            continue  # our own read-only probes
        try:
            fds = os.listdir(fd_dir)
        except PermissionError:
            if os.geteuid() != 0:
                return True
            continue
        except OSError:
            continue  # the process just exited
        for fd in fds:
            try:
                if os.readlink(os.path.join(fd_dir, fd)) in targets:
                    return True
            except OSError:
                continue
    return False


def orphans(con):
    try:
        return [r[0] for r in con.execute(
            "SELECT idx FROM steps WHERE step_type=? AND status=? ORDER BY idx", (CHECKPOINT, RUNNING))]
    except sqlite3.OperationalError as e:
        if "no such table" in str(e):  # a session created but never written
            return []
        raise


# --- the repair --------------------------------------------------------------------------
def plan_repair(con, idx):
    """New payload for the orphaned checkpoint at idx, and the tail idxs to delete."""
    payload = con.execute("SELECT step_payload FROM steps WHERE idx=?", (idx,)).fetchone()[0]
    prev = con.execute(
        "SELECT idx, step_payload FROM steps WHERE step_type=? AND status=? AND idx<? "
        "ORDER BY idx DESC LIMIT 1", (CHECKPOINT, DONE, idx)).fetchone()
    if not prev:
        raise RuntimeError("no earlier finished checkpoint to build from")
    prev_idx, prev_payload = prev
    prev_cp = get(parse_pb(prev_payload), 30)
    if not prev_cp:
        raise RuntimeError(f"checkpoint {prev_idx} has no summary")
    cp = parse_pb(prev_cp[0])

    between = con.execute(
        "SELECT idx, step_type, step_payload FROM steps WHERE idx>? AND idx<? ORDER BY idx",
        (prev_idx, idx)).fetchall()
    new_users = [user_message(p) for _, t, p in between if t == USER_INPUT]
    new_users = [u for u in new_users if u]

    number = (get(cp, 1) or [0])[0] + 1
    new_cp, seen = [], set()
    for fn, wt, v in cp:
        if fn == 1:
            continue
        if fn == 5 and fn not in seen:
            v = (v.decode("utf-8", "replace") + addendum(between)).encode("utf-8")
        elif fn in (11, 12):
            continue
        seen.add(fn)
        new_cp.append((fn, wt, v))
    new_cp = [(1, 0, number)] + new_cp + [(11, 0, prev_idx), (12, 0, idx)]
    new_cp += [(19, 2, u.encode("utf-8")) for u in new_users]
    if 5 not in seen:
        new_cp.append((5, 2, addendum(between).encode("utf-8")))

    outer = []
    for fn, wt, v in parse_pb(payload):
        if fn == 4:
            v = DONE
        elif fn == 30:
            continue
        outer.append((fn, wt, v))
    if not any(fn == 4 for fn, _, _ in outer):
        outer.append((4, 0, DONE))
    outer.append((30, 2, encode_pb(new_cp)))
    new_payload = encode_pb(outer)

    # Failed tail: from the first doneCh error after the checkpoint to the end, but only
    # if it holds nothing except errors and the prompts they failed on.
    tail = con.execute(
        "SELECT idx, step_type, step_payload, error_details FROM steps WHERE idx>? ORDER BY idx",
        (idx,)).fetchall()
    drop = []
    for k, (t_idx, t_type, t_payload, t_err) in enumerate(tail):
        if is_doneCh_error(t_type, t_payload, t_err):
            rest = tail[k:]
            if all(r[1] in (ERROR, USER_INPUT) for r in rest):
                drop = [r[0] for r in rest]
            break
    return new_payload, drop, prev_idx


KEEP_BACKUPS = 3  # per session, newest first


def backup(path):
    """Consistent copy (includes WAL content) next to the DB, under a name nobody else uses."""
    base = f"{path}.bak-{time.strftime('%Y%m%d-%H%M%S')}-{os.getpid()}"
    for k in range(1000):
        dst = base if k == 0 else f"{base}.{k}"
        try:
            os.close(os.open(dst, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o644))
            break
        except FileExistsError:
            continue
    else:
        raise RuntimeError("no free backup name")
    src = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    out = sqlite3.connect(dst)
    try:
        out.execute("PRAGMA journal_mode=DELETE")
        src.backup(out)
    finally:
        src.close()
        out.close()
    ours = [b for b in glob.glob(f"{glob.escape(path)}.bak-*") if re.search(r"\.bak-\d{8}-\d{6}-\d+(\.\d+)?$", b)]
    for old in sorted(ours, key=os.path.getmtime)[:-KEEP_BACKUPS]:
        for f in (old, old + "-wal", old + "-shm"):
            try:
                os.unlink(f)
            except OSError:
                pass
    return dst


def restore(bak, path):
    src = sqlite3.connect(f"file:{bak}?mode=ro", uri=True)
    out = sqlite3.connect(path)
    try:
        src.backup(out)
    finally:
        src.close()
        out.close()


class _Lock:
    """One repair at a time across the timer and every wrapper. on-load waits for a running
    repair to finish (so the server never opens a half-repaired session); others skip."""

    def __init__(self, wait_s):
        self.wait_s = wait_s
        self.fd = None

    def __enter__(self):
        import fcntl
        os.makedirs(CONV_DIR, exist_ok=True)
        self.fd = os.open(os.path.join(CONV_DIR, ".agy-session-repair.lock"), os.O_CREAT | os.O_RDWR, 0o644)
        deadline = time.time() + self.wait_s
        while True:
            try:
                fcntl.flock(self.fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                return True
            except BlockingIOError:
                if time.time() >= deadline:
                    return False
                time.sleep(0.1)

    def __exit__(self, *exc):
        os.close(self.fd)


def log_event(**kw):
    os.makedirs(os.path.dirname(EVENTS), exist_ok=True)
    kw = {"ts": dt.datetime.now().isoformat(timespec="seconds"), **kw}
    with open(EVENTS, "a") as f:
        f.write(json.dumps(kw, ensure_ascii=False) + "\n")


def repair(path, now=None, min_age=MIN_AGE_S, check_open=True, lock_wait_s=0):
    """Repair one DB. Returns a dict describing what happened (never raises for skips)."""
    now = time.time() if now is None else now
    sid = os.path.basename(path)[:-3]
    if not os.path.exists(path):
        return {"session": sid, "result": "missing"}
    ro = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    try:
        if not orphans(ro):
            return {"session": sid, "result": "clean"}
    finally:
        ro.close()
    with _Lock(lock_wait_s) as locked:
        if not locked:
            return {"session": sid, "result": "skipped", "reason": "another repair is running"}
        return _repair_locked(path, sid, now, min_age, check_open)


def _repair_locked(path, sid, now, min_age, check_open):
    if check_open and open_by_process(path):
        return {"session": sid, "result": "skipped", "reason": "open by a running server"}
    con = sqlite3.connect(path, isolation_level=None)
    bak, done, dropped = None, [], []
    try:
        con.execute("BEGIN IMMEDIATE")  # nobody may write between planning and applying
        found = orphans(con)
        if not found:
            con.execute("ROLLBACK")
            return {"session": sid, "result": "clean"}
        for idx in found:
            payload = con.execute("SELECT step_payload FROM steps WHERE idx=?", (idx,)).fetchone()[0]
            started = checkpoint_started(payload)
            if started is not None and now - started < min_age:
                con.execute("ROLLBACK")
                return {"session": sid, "result": "skipped",
                        "reason": f"checkpoint {idx} is only {int(now - started)} s old"}
        bak = backup(path)  # reads the committed state; our transaction has written nothing yet
        # In order, each applied before the next is planned, so a later orphan builds on the
        # repaired earlier one (right number, previous-checkpoint link and summary).
        for idx in found:
            try:
                new_payload, drop, prev_idx = plan_repair(con, idx)
            except RuntimeError as e:
                con.execute("ROLLBACK")
                return {"session": sid, "result": "skipped", "reason": f"checkpoint {idx}: {e}"}
            con.execute("UPDATE steps SET status=?, step_payload=? WHERE idx=?", (DONE, new_payload, idx))
            done.append((idx, prev_idx))
        if drop:  # only the last orphan has a tail
            con.executemany("DELETE FROM steps WHERE idx=?", [(d,) for d in drop])
            dropped = drop
        con.execute("COMMIT")
        ok = con.execute("PRAGMA integrity_check").fetchone()[0]
        left = orphans(con)
    except BaseException:
        if con.in_transaction:
            con.execute("ROLLBACK")
        raise
    finally:
        con.close()
    result = "repaired"
    if ok != "ok" or left:
        restore(bak, path)
        result = "check-failed-restored"
    res = {"session": sid, "result": result, "checkpoints": [d[0] for d in done],
           "built_from": [d[1] for d in done], "dropped_tail": dropped, "backup": bak, "integrity": ok}
    log_event(event="repair", **res)
    return res


def candidates(recent_s=None, now=None):
    now = time.time() if now is None else now
    for path in sorted(glob.glob(os.path.join(CONV_DIR, "*.db"))):
        try:
            if recent_s is not None and now - os.path.getmtime(path) > recent_s:
                continue
            ro = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
            try:
                if orphans(ro):
                    yield path
            finally:
                ro.close()
        except (sqlite3.Error, OSError):
            continue


def main(argv):
    if len(argv) < 2 or argv[1] not in ("scan", "fix", "auto"):
        print(__doc__)
        return 2
    cmd = argv[1]
    if cmd == "scan":
        for path in candidates():
            ro = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
            print(os.path.basename(path)[:-3], "orphaned checkpoints:", orphans(ro),
                  "mtime:", time.strftime("%Y-%m-%d %H:%M", time.localtime(os.path.getmtime(path))))
            ro.close()
        return 0
    if cmd == "fix":
        if len(argv) < 3:
            print("fix needs a session id or db path")
            return 2
        on_load = "--on-load" in argv[3:]
        try:
            path = db_path(argv[2])
        except ValueError as e:
            print(json.dumps({"result": "error", "reason": str(e)}))
            return 2
        # On load the wrapper's own server has not opened the DB yet; wait for a running
        # timer pass instead of loading a session that is being rewritten.
        res = repair(path, min_age=0 if on_load else MIN_AGE_S, lock_wait_s=8 if on_load else 0)
        print(json.dumps(res, ensure_ascii=False))
        return 0 if res["result"] in ("repaired", "clean") else 1
    results = auto()
    for res in results:
        if res["result"] not in ("clean", "skipped"):
            print(json.dumps(res, ensure_ascii=False))
    return 1 if any(res["result"] in ("check-failed-restored", "error") for res in results) else 0


def _mtime(path):
    times = [os.path.getmtime(path)]
    if os.path.exists(path + "-wal"):
        times.append(os.path.getmtime(path + "-wal"))
    return max(times)


def _load_state():
    try:
        with open(STATE) as f:
            st = json.load(f)
        return st if isinstance(st, dict) else {}
    except (OSError, ValueError):
        return {}


def _save_state(st):
    os.makedirs(os.path.dirname(STATE), exist_ok=True)
    tmp = STATE + ".tmp"
    with open(tmp, "w") as f:
        json.dump(st, f)
    os.replace(tmp, STATE)


def auto(now=None):
    """Incremental pass for the timer: sessions written since the last pass, plus the ones a
    previous pass had to leave (still open or too young). The first pass looks back
    AUTO_RECENT_S. Opening every session each time would cost seconds; this costs a stat each."""
    now = time.time() if now is None else now
    st = _load_state()
    since = float(st.get("last_scan", now - AUTO_RECENT_S)) - RESCAN_MARGIN_S
    paths = {p for p in st.get("pending", []) if isinstance(p, str)}
    for path in glob.glob(os.path.join(CONV_DIR, "*.db")):
        try:
            if _mtime(path) >= since:
                paths.add(path)
        except OSError:
            continue
    results, pending = [], []
    for path in sorted(paths):
        try:
            ro = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
            try:
                if not orphans(ro):
                    continue
            finally:
                ro.close()
            res = repair(path, now=now)
        except Exception as e:  # one broken DB must not stop the others
            res = {"session": os.path.basename(path)[:-3], "result": "error", "reason": repr(e)}
            log_event(event="repair", **res)
        results.append(res)
        # Open or young: retry next pass. Nothing to build from: retry only if it changes.
        if res["result"] == "skipped" and "no earlier finished checkpoint" not in res.get("reason", ""):
            pending.append(path)
    _save_state({"last_scan": now, "pending": pending})
    return results


if __name__ == "__main__":
    sys.exit(main(sys.argv))
