"""Регрессионные тесты серверной обвязки bb. Всё во временных папках, живые процессы не трогают."""
import json
import os
import re
import socket
import stat
import subprocess
import sys
import time
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from threading import Thread

import pytest

KIT = Path(__file__).resolve().parents[1]
BUNDLE = "node_modules/bb-app/server/dist/start-server.js"
UNPATCHED = b"const x = 1;\nHOST_RECONNECT_GRACE_MS = LEASE_TIMEOUT_MS;\nconst y = 2;\n"
PATCHED = b"HOST_RECONNECT_GRACE_MS = 600000;"


def run(cmd, env=None, **kw):
    full_env = {**os.environ, **(env or {})}
    return subprocess.run(cmd, env=full_env, capture_output=True, text=True, **kw)


# --- bb-grace-patch-all.sh -------------------------------------------------------------------

def make_bundle(root, content):
    path = root / BUNDLE
    path.parent.mkdir(parents=True)
    path.write_bytes(content)
    return path


def grace_env(tmp_path):
    return {"BB_HOME": str(tmp_path / "bb"), "BB_RUNTIME": str(tmp_path / "runtime"),
            "BB_GRACE_STATE_DIR": str(tmp_path / "state")}


def test_grace_patches_every_installed_version(tmp_path):
    old = make_bundle(tmp_path / "bb/app-versions/0.49.0", UNPATCHED)
    new = make_bundle(tmp_path / "bb/app-versions/0.50.1", UNPATCHED)
    runtime = make_bundle(tmp_path / "runtime", UNPATCHED)

    result = run([str(KIT / "bb-grace-patch-all.sh")], env=grace_env(tmp_path))

    assert result.returncode == 0, result.stderr
    for bundle in (old, new, runtime):
        assert PATCHED in bundle.read_bytes()
    for version in ("0.49.0", "0.50.1", "runtime"):
        receipt = json.loads((tmp_path / "state" / version / "status.json").read_text())
        assert receipt["state"] == "patched"


def test_grace_is_idempotent(tmp_path):
    bundle = make_bundle(tmp_path / "bb/app-versions/0.50.1", UNPATCHED)
    env = grace_env(tmp_path)
    run([str(KIT / "bb-grace-patch-all.sh")], env=env)
    first = bundle.read_bytes()

    result = run([str(KIT / "bb-grace-patch-all.sh")], env=env)

    assert result.returncode == 0
    assert bundle.read_bytes() == first
    assert json.loads((tmp_path / "state/0.50.1/status.json").read_text())["state"] == "already_patched"


def test_grace_refuses_unknown_bundle_but_patches_the_rest(tmp_path):
    unknown = make_bundle(tmp_path / "bb/app-versions/9.9.9", b"HOST_RECONNECT_GRACE_MS = somethingElse;")
    good = make_bundle(tmp_path / "bb/app-versions/0.50.1", UNPATCHED)

    result = run([str(KIT / "bb-grace-patch-all.sh")], env=grace_env(tmp_path))

    assert result.returncode == 1
    assert unknown.read_bytes() == b"HOST_RECONNECT_GRACE_MS = somethingElse;"
    assert PATCHED in good.read_bytes()
    assert json.loads((tmp_path / "state/9.9.9/status.json").read_text())["state"] == "refused"


def test_grace_without_bundles_fails_loudly(tmp_path):
    result = run([str(KIT / "bb-grace-patch-all.sh")], env=grace_env(tmp_path))
    assert result.returncode == 1
    assert "no bb bundles" in result.stderr


# --- bb-oom-guard ----------------------------------------------------------------------------

def oom_pattern():
    text = (KIT / "bb-oom-guard").read_text()
    return re.search(r"pgrep -f '([^']+)'", text).group(1)


@pytest.mark.parametrize("cmdline, expected", [
    # bb 0.50.1: флаги между node и путём к серверу — старый шаблон на этом молча промахивался
    ("/root/.local/share/bb-runtime/node_modules/node/bin/node --use-system-ca --use-env-proxy "
     "/root/.bb/app-versions/0.50.1/node_modules/bb-app/server/dist/index.js", True),
    ("/usr/bin/node /root/.bb/app-versions/0.46.1/node_modules/bb-app/server/dist/index.js", True),
    ("/usr/bin/node /root/.bb/app-versions/0.50.1/node_modules/bb-app/server/dist/index.js --port 1", True),
    ("/usr/bin/node --use-system-ca /root/.bb/app-versions/0.50.1/node_modules/bb-app/host-daemon/dist/daemon-bundle.mjs", False),
    ("/usr/bin/node /root/.local/share/bb-runtime/node_modules/bb-app/dist/bb-app.js --server-port 38886", False),
    ("vim /root/.bb/app-versions/0.50.1/node_modules/bb-app/server/dist/index.js", False),
])
def test_oom_guard_pattern(cmdline, expected):
    result = subprocess.run(["grep", "-Eq", oom_pattern()], input=cmdline, text=True)
    assert (result.returncode == 0) is expected


# --- bb-watchdog.py --------------------------------------------------------------------------

def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


@pytest.fixture
def health_server():
    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b"ok")

        def log_message(self, *args):
            pass

    server = HTTPServer(("127.0.0.1", 0), Handler)
    Thread(target=server.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{server.server_port}/health"
    server.shutdown()


def watchdog(tmp_path, health_url, backup_dir=None):
    env = {"DRY_RUN": "1", "BB_HEALTH_URL": health_url, "BB_UNIT": "bb-test-unit-that-does-not-exist",
           "BB_WATCHDOG_ENV": str(tmp_path / "missing.env"),
           "BB_WATCHDOG_STATE": str(tmp_path / "state/state.json"),
           "BB_BACKUP_DIR": "" if backup_dir is None else str(backup_dir)}
    result = run([sys.executable, "-I", str(KIT / "bb-watchdog.py")], env=env)
    assert result.returncode == 0, result.stderr
    return result.stdout


def test_watchdog_alerts_after_two_failures_and_reports_recovery(tmp_path, health_server):
    dead = f"http://127.0.0.1:{free_port()}/health"
    assert watchdog(tmp_path, dead) == ""
    assert "🔴 bb не отвечает" in watchdog(tmp_path, dead)
    assert watchdog(tmp_path, dead) == ""  # не повторяет тревогу каждые 2 минуты
    assert "✅ bb снова работает" in watchdog(tmp_path, health_server)
    assert watchdog(tmp_path, health_server) == ""


def test_watchdog_warns_about_missing_backup_once_a_day(tmp_path, health_server):
    backups = tmp_path / "backups"
    backups.mkdir()
    assert "ни разу не сделана" in watchdog(tmp_path, health_server, backups)
    assert watchdog(tmp_path, health_server, backups) == ""


def test_watchdog_warns_about_stale_backup_and_failed_upload(tmp_path, health_server):
    backups = tmp_path / "backups"
    backups.mkdir()
    old = backups / "bb-20260101-010000.tgz"
    old.write_bytes(b"x")
    two_days_ago = time.time() - 48 * 3600
    os.utime(old, (two_days_ago, two_days_ago))
    assert "не обновлялась 48 ч" in watchdog(tmp_path, health_server, backups)

    fresh_state = tmp_path / "fresh"
    fresh = backups / "bb-20260102-010000.tgz"
    fresh.write_bytes(b"x")
    (backups / "backup.log").write_text("2026-01-02T01:05:00+00:00 upload FAIL bb-20260102-010000.tgz\n")
    assert "не ушла в облако" in watchdog(fresh_state, health_server, backups)


def test_watchdog_without_telegram_settings_exits_with_message(tmp_path):
    env = {"BB_WATCHDOG_ENV": str(tmp_path / "missing.env"), "BB_WATCHDOG_STATE": str(tmp_path / "s.json"),
           "TELEGRAM_BOT_TOKEN": "", "TELEGRAM_CHAT_ID": "", "DRY_RUN": ""}
    result = run([sys.executable, "-I", str(KIT / "bb-watchdog.py")], env=env)
    assert result.returncode != 0
    assert "TELEGRAM_BOT_TOKEN" in result.stderr


# --- bb-backup.sh ----------------------------------------------------------------------------

def fake_bb(tmp_path, ok=True):
    script = tmp_path / "fake-bb"
    body = ('out=""; while [ $# -gt 0 ]; do [ "$1" = --out ] && out=$2; shift; done; '
            'echo data > "$out"; echo "{}"') if ok else 'echo "export failed: boom" >&2; exit 3'
    script.write_text(f"#!/bin/sh\n{body}\n")
    script.chmod(0o755)
    return script


def backup(tmp_path, bb_cli, **extra):
    env = {"BB_BACKUP_DIR": str(tmp_path / "backups"), "BB_CLI": str(bb_cli), "BB_BACKUP_REMOTE": "", **extra}
    return run(["bash", str(KIT / "bb-backup.sh")], env=env)


def test_backup_keeps_two_latest_and_private_permissions(tmp_path):
    backups = tmp_path / "backups"
    backups.mkdir()
    for i, name in enumerate(["bb-20260101-010000.tgz", "bb-20260102-010000.tgz"]):
        (backups / name).write_text("old")
        (backups / (name + ".json")).write_text("{}")
        stamp = time.time() - (10 - i) * 3600
        os.utime(backups / name, (stamp, stamp))

    result = backup(tmp_path, fake_bb(tmp_path))

    assert result.returncode == 0, result.stderr
    archives = sorted(p.name for p in backups.glob("bb-*.tgz"))
    assert len(archives) == 2 and "bb-20260101-010000.tgz" not in archives
    assert not (backups / "bb-20260101-010000.tgz.json").exists()
    assert stat.S_IMODE(backups.stat().st_mode) == 0o700
    newest = max(backups.glob("bb-*.tgz"), key=os.path.getmtime)
    assert stat.S_IMODE(newest.stat().st_mode) == 0o600
    assert " ok " in (backups / "backup.log").read_text()


def test_backup_failure_is_logged_and_leaves_no_archive(tmp_path):
    result = backup(tmp_path, fake_bb(tmp_path, ok=False))

    assert result.returncode == 1
    backups = tmp_path / "backups"
    assert not list(backups.glob("bb-*.tgz"))
    assert "FAIL" in (backups / "backup.log").read_text()


# --- находки ревью ---------------------------------------------------------------------------

def test_backup_unit_uses_bundled_node():
    # bb CLI стартует через `#!/usr/bin/env node`; системный Node 18 его не тянет
    unit = (KIT / "systemd/bb-backup.service").read_text()
    assert re.search(r"^Environment=PATH=/root/\.local/share/bb-runtime/node_modules/\.bin:", unit, re.M)


def test_backup_killed_export_leaves_no_fresh_looking_archive(tmp_path):
    script = tmp_path / "fake-bb-partial"
    script.write_text('#!/bin/sh\nout=""; while [ $# -gt 0 ]; do [ "$1" = --out ] && out=$2; shift; done\n'
                      'echo half > "$out"; echo "{}"; exit 137\n')
    script.chmod(0o755)
    backups = tmp_path / "backups"
    backups.mkdir()
    (backups / ".partial").mkdir()
    (backups / ".partial/bb-20260101-010000.tgz").write_text("left by a killed run")

    result = backup(tmp_path, script)

    assert result.returncode == 1
    assert not list(backups.glob("bb-*.tgz")) and not list(backups.glob("bb-*.json"))
    assert not (backups / ".partial").exists()


def fake_rclone(tmp_path, listing):
    calls = tmp_path / "rclone-calls"
    script = tmp_path / "bin/rclone"
    script.parent.mkdir(exist_ok=True)
    script.write_text(f'#!/bin/sh\necho "$@" >> {calls}\n'
                      f'[ "$1" = lsf ] && printf "%s\\n" {" ".join(listing)}\nexit 0\n')
    script.chmod(0o755)
    return script.parent, calls


@pytest.mark.parametrize("remote, prefix", [("gdrive:bb-backups", "gdrive:bb-backups/"),
                                            ("bbcrypt:", "bbcrypt:"),
                                            ("gdrive:bb-backups/", "gdrive:bb-backups/")])
def test_backup_remote_retention_builds_valid_paths(tmp_path, remote, prefix):
    listing = [f"bb-2026010{i}-010000.tgz" for i in range(1, 6)]
    bindir, calls = fake_rclone(tmp_path, listing)

    result = backup(tmp_path, fake_bb(tmp_path), BB_BACKUP_REMOTE=remote,
                    PATH=f"{bindir}:{os.environ['PATH']}")

    assert result.returncode == 0, result.stderr
    deletes = [line.split()[-1] for line in calls.read_text().splitlines() if line.startswith("deletefile")]
    assert deletes == [prefix + "bb-20260102-010000.tgz", prefix + "bb-20260101-010000.tgz"]


def test_watchdog_retries_alert_when_telegram_send_fails(tmp_path):
    dead = f"http://127.0.0.1:{free_port()}/health"
    env = {"BB_HEALTH_URL": dead, "BB_UNIT": "bb-test-unit-that-does-not-exist",
           "BB_WATCHDOG_ENV": str(tmp_path / "missing.env"),
           "BB_WATCHDOG_STATE": str(tmp_path / "state/state.json"), "BB_BACKUP_DIR": "",
           "TELEGRAM_BOT_TOKEN": "123:fake", "TELEGRAM_CHAT_ID": "1",
           "TELEGRAM_API": f"http://127.0.0.1:{free_port()}", "DRY_RUN": ""}
    for _ in range(2):
        result = run([sys.executable, "-I", str(KIT / "bb-watchdog.py")], env=env)
        assert result.returncode == 0, result.stderr
        assert "123:fake" not in result.stderr  # токен не утекает в журнал
    state = json.loads((tmp_path / "state/state.json").read_text())
    assert state["fails"] == 2 and state["alerted"] is False

    retry = run([sys.executable, "-I", str(KIT / "bb-watchdog.py")], env={**env, "DRY_RUN": "1"})
    assert "🔴 bb не отвечает" in retry.stdout


def test_backup_second_concurrent_run_is_skipped(tmp_path):
    backups = tmp_path / "backups"
    backups.mkdir(mode=0o700)
    lock = subprocess.Popen(["flock", str(backups / ".lock"), "sleep", "5"])
    try:
        time.sleep(0.3)
        result = backup(tmp_path, fake_bb(tmp_path))
    finally:
        lock.kill()
    assert result.returncode == 1
    assert "SKIP" in (backups / "backup.log").read_text()
    assert not list(backups.glob("bb-*.tgz"))
