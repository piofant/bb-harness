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


def fake_rclone(tmp_path, listing, remotes="bbcrypt: crypt\ngdrive: drive", verify_ok=True):
    """rclone-заглушка: пишет вызовы в файл; lsf отдаёт listing, check/cryptcheck — совпавший файл."""
    calls = tmp_path / "rclone-calls"
    script = tmp_path / "bin/rclone"
    script.parent.mkdir(exist_ok=True)
    match = ('inc=""; while [ $# -gt 0 ]; do [ "$1" = --include ] && inc=$2; shift; done; '
             'echo "${inc#/}"' if verify_ok else 'exit 1')
    script.write_text(f'#!/bin/sh\necho "$@" >> {calls}\n'
                      f'[ "$1" = lsf ] && printf "%s\\n" {" ".join(listing)}\n'
                      f'[ "$1" = listremotes ] && printf "{remotes}\\n"\n'
                      f'case "$1" in check|cryptcheck) {match};; esac\nexit 0\n')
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


# --- обновление 21.12: сверка выгрузки, ожидание выгрузки, локальный Bot API ------------------

def seed_backups(backups, names):
    backups.mkdir(exist_ok=True)
    for i, name in enumerate(names):
        (backups / name).write_text("old")
        stamp = time.time() - (10 - i) * 3600
        os.utime(backups / name, (stamp, stamp))


@pytest.mark.parametrize("remote, command", [("bbcrypt:", "cryptcheck"), ("gdrive:bb-backups", "check"),
                                             ("unknown:", "check")])
def test_backup_verifies_upload_with_matching_command(tmp_path, remote, command):
    bindir, calls = fake_rclone(tmp_path, [])
    result = backup(tmp_path, fake_bb(tmp_path), BB_BACKUP_REMOTE=remote, PATH=f"{bindir}:{os.environ['PATH']}")
    assert result.returncode == 0, result.stderr
    verbs = [line.split()[0] for line in calls.read_text().splitlines()]
    assert command in verbs and ({"check", "cryptcheck"} - {command}).isdisjoint(verbs)
    assert " upload ok " in (tmp_path / "backups/backup.log").read_text()


def test_backup_keeps_one_local_copy_after_verified_upload(tmp_path):
    backups = tmp_path / "backups"
    seed_backups(backups, ["bb-20260101-010000.tgz", "bb-20260102-010000.tgz"])
    bindir, _ = fake_rclone(tmp_path, [])
    result = backup(tmp_path, fake_bb(tmp_path), BB_BACKUP_REMOTE="bbcrypt:", PATH=f"{bindir}:{os.environ['PATH']}")
    assert result.returncode == 0, result.stderr
    archives = list(backups.glob("bb-*.tgz"))
    assert len(archives) == 1 and archives[0].read_text() == "data\n"


def test_backup_unverified_upload_fails_and_keeps_local_copies(tmp_path):
    backups = tmp_path / "backups"
    seed_backups(backups, ["bb-20260101-010000.tgz", "bb-20260102-010000.tgz"])
    bindir, calls = fake_rclone(tmp_path, [f"bb-2026010{i}-010000.tgz" for i in range(1, 6)], verify_ok=False)
    result = backup(tmp_path, fake_bb(tmp_path), BB_BACKUP_REMOTE="bbcrypt:", PATH=f"{bindir}:{os.environ['PATH']}")
    assert result.returncode == 1
    assert len(list(backups.glob("bb-*.tgz"))) == 2  # KEEP_LOCAL, а не 1
    assert " upload FAIL " in (backups / "backup.log").read_text()
    assert "deletefile" not in calls.read_text()  # в облаке ничего не удаляем


def test_backup_passes_export_timeout_preload_to_bb(tmp_path):
    script = tmp_path / "fake-bb-env"
    script.write_text('#!/bin/sh\nout=""; while [ $# -gt 0 ]; do [ "$1" = --out ] && out=$2; shift; done\n'
                      f'echo "$NODE_OPTIONS" > {tmp_path}/node-options; echo data > "$out"; echo "{{}}"\n')
    script.chmod(0o755)
    assert backup(tmp_path, script).returncode == 0
    assert (tmp_path / "node-options").read_text().strip() == f"--require={KIT / 'bb-export-timeout.cjs'}"
    assert backup(tmp_path, script, BB_EXPORT_PRELOAD="").returncode == 0
    assert (tmp_path / "node-options").read_text().strip() == ""


BB_NODE = Path.home() / ".local/share/bb-runtime/node_modules/.bin/node"


@pytest.mark.skipif(not BB_NODE.exists(), reason="нет Node из bb-runtime")
def test_export_timeout_preload_applies_only_to_export(tmp_path):
    class Slow(BaseHTTPRequestHandler):
        def do_GET(self):
            time.sleep(1.5)
            try:
                self.send_response(200)
                self.end_headers()
            except OSError:
                pass

        def log_message(self, *args):
            pass

    server = HTTPServer(("127.0.0.1", 0), Slow)
    Thread(target=server.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{server.server_port}"
    js = ("Promise.all(['/api/server/export','/api/other'].map(p=>fetch(process.argv[1]+p)"
          ".then(r=>p+':'+r.status,e=>p+':'+(e.cause&&e.cause.code)))).then(x=>console.log(x.join(' ')))")
    try:
        out = run([str(BB_NODE), f"--require={KIT / 'bb-export-timeout.cjs'}", "-e", js, base],
                  env={"BB_EXPORT_HEADERS_TIMEOUT_MS": "300"}, timeout=30).stdout
    finally:
        server.shutdown()
    assert "/api/server/export:UND_ERR_HEADERS_TIMEOUT" in out  # ожидание задаёт предзагрузка
    assert "/api/other:200" in out  # остальные запросы не тронуты


def test_watchdog_names_cloud_quota_as_upload_failure_reason(tmp_path, health_server):
    backups = tmp_path / "backups"
    backups.mkdir()
    (backups / "bb-20260102-010000.tgz").write_bytes(b"x")
    (backups / "backup.log").write_text(
        "2026-01-01T01:05:00+00:00 ok bb-20260101-010000.tgz 1 bytes\nold storageQuotaExceeded\n"
        "2026-01-02T01:05:00+00:00 ok bb-20260102-010000.tgz 1 bytes\n"
        "ERROR : googleapi: Error 403: The user's Drive storage quota has been exceeded., storageQuotaExceeded\n"
        "2026-01-02T01:06:00+00:00 upload FAIL bb-20260102-010000.tgz\n")
    assert "не ушла в облако: в облаке кончилось место" in watchdog(tmp_path, health_server, backups)


def test_watchdog_alerts_when_local_bot_api_is_down_and_back(tmp_path, health_server):
    dead_api = f"http://127.0.0.1:{free_port()}"
    api_file = tmp_path / "api_url"
    api_file.write_text(dead_api + "\n")
    env = {"DRY_RUN": "1", "BB_HEALTH_URL": health_server, "BB_WATCHDOG_ENV": str(tmp_path / "missing.env"),
           "BB_WATCHDOG_STATE": str(tmp_path / "state.json"), "BB_BACKUP_DIR": "",
           "TELEGRAM_API_FILE": str(api_file), "BOTAPI_UNIT": "bb-test-unit-that-does-not-exist"}
    outs = [run([sys.executable, "-I", str(KIT / "bb-watchdog.py")], env=env).stdout for _ in range(3)]
    assert outs[0] == "" and "🔴 Локальный Telegram Bot API не отвечает" in outs[1] and outs[2] == ""
    api_file.write_text(health_server.rsplit("/", 1)[0])  # ответ 200 на корень — сервер жив
    assert "✅ Локальный Telegram Bot API снова отвечает" in run(
        [sys.executable, "-I", str(KIT / "bb-watchdog.py")], env=env).stdout


def test_watchdog_falls_back_to_cloud_when_local_bot_api_is_down(tmp_path):
    got = []

    class Cloud(BaseHTTPRequestHandler):
        def do_POST(self):
            got.append(self.path)
            self.rfile.read(int(self.headers["Content-Length"]))
            self.send_response(200)
            self.end_headers()

        def log_message(self, *args):
            pass

    cloud = HTTPServer(("127.0.0.1", 0), Cloud)
    Thread(target=cloud.serve_forever, daemon=True).start()
    dead = f"http://127.0.0.1:{free_port()}"
    env = {"BB_HEALTH_URL": dead + "/health", "BB_UNIT": "bb-test-unit-that-does-not-exist",
           "BB_WATCHDOG_ENV": str(tmp_path / "missing.env"), "BB_WATCHDOG_STATE": str(tmp_path / "s.json"),
           "BB_BACKUP_DIR": "", "TELEGRAM_BOT_TOKEN": "123:fake", "TELEGRAM_CHAT_ID": "1", "DRY_RUN": "",
           "TELEGRAM_API": dead, "TELEGRAM_CLOUD_API": f"http://127.0.0.1:{cloud.server_port}",
           "TELEGRAM_CLOUD_FALLBACK": "1"}
    try:
        for _ in range(2):
            result = run([sys.executable, "-I", str(KIT / "bb-watchdog.py")], env=env)
            assert result.returncode == 0, result.stderr
    finally:
        cloud.shutdown()
    assert got and all(path == "/bot123:fake/sendMessage" for path in got)
    assert json.loads((tmp_path / "s.json").read_text())["alerted"] is True


@pytest.mark.parametrize("value", ["0", "-1", "abc"])
def test_backup_rejects_bad_keep_values(tmp_path, value):
    result = backup(tmp_path, fake_bb(tmp_path), BB_BACKUP_KEEP_LOCAL_UPLOADED=value)
    assert result.returncode == 2 and "BB_BACKUP_KEEP_LOCAL_UPLOADED" in result.stderr
    assert not list((tmp_path / "backups").glob("bb-*.tgz"))


def test_backup_logs_missing_preload_and_unknown_remote_type(tmp_path):
    bindir, _ = fake_rclone(tmp_path, [], remotes="")
    result = backup(tmp_path, fake_bb(tmp_path), BB_BACKUP_REMOTE="mystery:", BB_EXPORT_PRELOAD=str(tmp_path / "nope.cjs"),
                    PATH=f"{bindir}:{os.environ['PATH']}")
    assert result.returncode == 0, result.stderr
    log = (tmp_path / "backups/backup.log").read_text()
    assert "WARN preload" in log and "WARN remote type" in log


def test_watchdog_cloud_fallback_is_opt_in(tmp_path):
    got = []

    class Cloud(BaseHTTPRequestHandler):
        def do_POST(self):
            got.append(self.path)
            self.rfile.read(int(self.headers["Content-Length"]))
            self.send_response(200)
            self.end_headers()

        def log_message(self, *args):
            pass

    cloud = HTTPServer(("127.0.0.1", 0), Cloud)
    Thread(target=cloud.serve_forever, daemon=True).start()
    dead = f"http://127.0.0.1:{free_port()}"
    env = {"BB_HEALTH_URL": dead + "/health", "BB_UNIT": "bb-test-unit-that-does-not-exist",
           "BB_WATCHDOG_ENV": str(tmp_path / "missing.env"), "BB_WATCHDOG_STATE": str(tmp_path / "s.json"),
           "BB_BACKUP_DIR": "", "TELEGRAM_BOT_TOKEN": "123:fake", "TELEGRAM_CHAT_ID": "1", "DRY_RUN": "",
           "TELEGRAM_API": dead, "TELEGRAM_CLOUD_API": f"http://127.0.0.1:{cloud.server_port}"}
    try:
        for _ in range(2):
            run([sys.executable, "-I", str(KIT / "bb-watchdog.py")], env=env)
    finally:
        cloud.shutdown()
    assert got == []  # без TELEGRAM_CLOUD_FALLBACK=1 облако не трогаем: бот после logOut живёт на локальном


def test_watchdog_accepts_api_url_with_path_and_rejects_foreign_api_file(tmp_path, health_server):
    api_file = tmp_path / "api_url"
    api_file.write_text(health_server.rsplit("/", 1)[0] + "/tg")
    api_file.chmod(0o666)  # писать может кто угодно — адресу с токеном не доверяем
    env = {"DRY_RUN": "1", "BB_HEALTH_URL": health_server, "BB_WATCHDOG_ENV": str(tmp_path / "missing.env"),
           "BB_WATCHDOG_STATE": str(tmp_path / "state.json"), "BB_BACKUP_DIR": "", "TELEGRAM_API_FILE": str(api_file)}
    result = run([sys.executable, "-I", str(KIT / "bb-watchdog.py")], env=env)
    assert "TELEGRAM_API_FILE" in result.stderr
    api_file.chmod(0o600)
    result = run([sys.executable, "-I", str(KIT / "bb-watchdog.py")], env=env)
    assert result.stderr == ""  # адрес с путём принят
