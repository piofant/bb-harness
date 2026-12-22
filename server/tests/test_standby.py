"""Запасной узел: копирование на «запасной» в соседнюю папку через ssh-заглушку, снимки SQLite, план активации."""
import os
import sqlite3
import subprocess
import sys
import time
from pathlib import Path

import pytest

STANDBY = Path(__file__).resolve().parents[1] / "standby"
sys.path.insert(0, str(STANDBY))
import main_watch as mw  # noqa: E402


def run(cmd, env=None, **kw):
    return subprocess.run(cmd, env={**os.environ, **(env or {})}, capture_output=True, text=True, **kw)


def live_db(path, rows):
    db = sqlite3.connect(path)
    db.execute("PRAGMA journal_mode=WAL")
    db.execute("CREATE TABLE IF NOT EXISTS t (v TEXT)")
    db.executemany("INSERT INTO t VALUES (?)", [(r,) for r in rows])
    db.commit()
    return db  # открыта: -wal на месте, как у живого сервера


@pytest.fixture
def world(tmp_path):
    home, mirror, state = tmp_path / "home", tmp_path / "mirror", tmp_path / "state"
    for d in (home / ".bb", home / ".cache", home / ".claude/projects/p", home / "bb-backups", mirror):
        d.mkdir(parents=True)
    (home / "notes.txt").write_text("hello")
    (home / ".cache/junk").write_text("junk")
    old = home / ".claude/projects/p/old.jsonl"
    old.write_text("{}")
    os.utime(old, (time.time() - 30 * 86400,) * 2)
    (home / ".claude/projects/p/new.jsonl").write_text("{}")
    for i, name in enumerate(["bb-20260101-010000.tgz", "bb-20260102-010000.tgz"]):
        (home / "bb-backups" / name).write_text(name)
        os.utime(home / "bb-backups" / name, (time.time() - (10 - i) * 3600,) * 2)
    db = live_db(home / ".bb/bb.db", ["a", "b"])
    ssh = tmp_path / "fake-ssh"
    ssh.write_text('#!/bin/sh\nshift\nexec sh -c "$*"\n')  # как ssh: первый аргумент — хост, остальное — команда
    ssh.chmod(0o755)
    filt = tmp_path / "filter.txt"
    filt.write_text(f"- .cache/\n- {home}/.claude/projects/**.jsonl\n- {home}/bb-backups/bb-*.tgz\n")
    env = {"STANDBY_ENV": str(tmp_path / "none.env"), "STANDBY_HOST": "standby", "STANDBY_SSH": str(ssh),
           "STANDBY_MIRROR": str(mirror), "STANDBY_STATE": str(state), "STANDBY_FILTER": str(filt),
           "STANDBY_SOURCES": str(home), "STANDBY_HISTORY_DIRS": str(home / ".claude/projects"),
           "BB_BACKUP_DIR": str(home / "bb-backups"), "STANDBY_REQUIRED_DB": str(home / ".bb/bb.db"),
           "STANDBY_ALERT_ENV": str(tmp_path / "none.env"), "STANDBY_MIN_FREE_GB": "0", "HOME": str(home)}
    yield {"home": home, "mirror": mirror, "state": state, "env": env, "db": db}
    db.close()


def sync(world, *args):
    return run(["bash", str(STANDBY / "standby-sync.sh"), *args], env=world["env"], timeout=120)


def test_sync_copies_files_with_consistent_db_snapshot_and_keep_rules(world):
    result = sync(world)
    assert result.returncode == 0, (world["state"] / "sync.log").read_text()
    m = world["mirror"] / str(world["home"]).lstrip("/")
    assert (m / "notes.txt").read_text() == "hello"
    assert not (m / ".cache").exists()
    assert (m / ".claude/projects/p/new.jsonl").exists() and not (m / ".claude/projects/p/old.jsonl").exists()
    assert sorted(p.name for p in (m / "bb-backups").iterdir()) == ["bb-20260102-010000.tgz"]
    assert not (m / ".bb/bb.db-wal").exists()  # снимок, а не файл на ходу
    snap = sqlite3.connect(m / ".bb/bb.db")
    assert [r[0] for r in snap.execute("SELECT v FROM t ORDER BY v")] == ["a", "b"]
    assert snap.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
    snap.close()
    assert (world["mirror"] / "LAST_SYNC").exists() and not (world["mirror"] / "SYNC_IN_PROGRESS").exists()
    assert "done ok" in (world["state"] / "sync.log").read_text()


def test_sync_dry_run_changes_nothing(world):
    result = sync(world, "--dry-run")
    assert result.returncode == 0, (world["state"] / "sync.log").read_text()
    assert list(world["mirror"].iterdir()) == []


def test_sync_refuses_to_overwrite_activated_standby(world):
    (world["mirror"] / "ACTIVATED").touch()
    result = sync(world)
    assert result.returncode == 1
    log = (world["state"] / "sync.log").read_text()
    assert "уже включён вместо основного" in log and "alert not sent" in log
    assert sorted(p.name for p in world["mirror"].iterdir()) == ["ACTIVATED"]


def test_sync_requires_host(world):
    result = run(["bash", str(STANDBY / "standby-sync.sh")], env={**world["env"], "STANDBY_HOST": ""})
    assert result.returncode == 2 and "STANDBY_HOST" in result.stderr


def test_sqlite_snap_skips_stale_and_non_sqlite_files(tmp_path):
    live = tmp_path / "live.db"
    db = live_db(live, ["x"])
    stale = tmp_path / "stale.db"
    sqlite3.connect(stale).execute("CREATE TABLE t (v)").connection.close()
    os.utime(stale, (time.time() - 72 * 3600,) * 2)
    fake = tmp_path / "fake.db"
    fake.write_text("not sqlite")
    out = tmp_path / "snap"
    stdin = f"{live}-wal\n{stale}\n{fake}\n"
    result = run([sys.executable, str(STANDBY / "sqlite_snap.py"), "--out", str(out)], input=stdin)
    db.close()
    assert result.returncode == 0, result.stdout
    assert (out.parent / "snap.list").read_text().split() == [str(live).lstrip("/")]
    assert f"H {live}\nP {live}\n- {live}-wal" in (out.parent / "snap.filter").read_text()


def test_sqlite_snap_fails_when_required_db_is_missing(tmp_path):
    result = run([sys.executable, str(STANDBY / "sqlite_snap.py"), "--out", str(tmp_path / "snap"),
                  "--required", str(tmp_path / "nope.db")], input="")
    assert result.returncode == 1


def activate(tmp_path, mirror, *args):
    env = {"STANDBY_ENV": str(tmp_path / "none.env"), "STANDBY_MIRROR": str(mirror), "HOME": str(tmp_path / "h"),
           "STANDBY_MAIN_ADDR": ""}
    return run(["bash", str(STANDBY / "standby-activate.sh"), *args], env=env)


def test_activate_without_yes_only_prints_plan(tmp_path):
    mirror = tmp_path / "mirror"
    db = mirror / str(tmp_path / "h/.bb/bb.db").lstrip("/")
    db.parent.mkdir(parents=True)
    db.write_text("db")
    (mirror / "LAST_SYNC").write_text("2026-01-01T00:00:00+00:00")
    result = activate(tmp_path, mirror)
    assert result.returncode == 0, result.stderr
    assert "План:" in result.stdout and "только план" in result.stdout
    assert not (mirror / "ACTIVATED").exists()

    (mirror / "SYNC_IN_PROGRESS").touch()
    assert activate(tmp_path, mirror).returncode == 1
    assert activate(tmp_path, mirror, "--partial").returncode == 0


def test_activate_refuses_without_copy(tmp_path):
    result = activate(tmp_path, tmp_path / "empty")
    assert result.returncode == 1 and "нет готовой копии" in result.stderr


def test_main_watch_parses_hosts():
    assert mw.parse_hosts("203.0.113.10:22:публичный адрес, main:2222") == [
        ("203.0.113.10", 22, "публичный адрес"), ("main", 2222, "main")]
    assert mw.parse_hosts("") == []


# --- находки ревью ---------------------------------------------------------------------------

def make_copy(tmp_path):
    mirror = tmp_path / "mirror"
    db = mirror / str(tmp_path / "h/.bb/bb.db").lstrip("/")
    db.parent.mkdir(parents=True)
    db.write_text("db")
    (mirror / "LAST_SYNC").write_text("2026-01-01T00:00:00+00:00")
    return mirror


@pytest.mark.parametrize("restore", ["/etc", "/", "relative/dir", "/usr"])
def test_activate_refuses_dangerous_restore_paths(tmp_path, restore):
    mirror = make_copy(tmp_path)
    env = {"STANDBY_ENV": str(tmp_path / "none.env"), "STANDBY_MIRROR": str(mirror), "HOME": str(tmp_path / "h"),
           "STANDBY_MAIN_ADDR": "", "STANDBY_RESTORE": restore}
    result = run(["bash", str(STANDBY / "standby-activate.sh")], env=env)
    assert result.returncode == 2 and "STANDBY_RESTORE" in result.stderr


def test_activate_yes_without_main_address_needs_explicit_confirmation(tmp_path):
    mirror = make_copy(tmp_path)
    result = activate(tmp_path, mirror, "--yes")
    assert result.returncode == 1 and "STANDBY_MAIN_ADDR" in result.stderr
    assert not (mirror / "ACTIVATED").exists()


def test_sync_does_not_copy_its_own_state_inside_home(world):
    world["env"]["STANDBY_STATE"] = str(world["home"] / ".local/state/standby-sync")
    world["state"] = world["home"] / ".local/state/standby-sync"
    result = sync(world)
    assert result.returncode == 0, (world["state"] / "sync.log").read_text()
    m = world["mirror"] / str(world["home"]).lstrip("/")
    assert (m / "notes.txt").exists() and not (m / ".local/state/standby-sync").exists()


def test_sqlite_snap_handles_uri_special_characters(tmp_path):
    weird = tmp_path / "a#b%c"  # «?» и «*» sqlite_snap пропускает намеренно: их не записать правилом rsync
    weird.mkdir()
    db = live_db(weird / "x.db", ["x"])
    result = run([sys.executable, str(STANDBY / "sqlite_snap.py"), "--out", str(tmp_path / "snap"),
                  "--required", str(weird / "x.db")], input=f"{weird / 'x.db'}-wal\n")
    db.close()
    assert result.returncode == 0, result.stdout


def test_main_watch_skips_bad_hosts_and_supports_ipv6(capsys):
    assert mw.parse_hosts("main:abc:bad,[2001:db8::1]:22:v6") == [("2001:db8::1", 22, "v6")]
    assert "main:abc:bad" in capsys.readouterr().err


def restore_env(tmp_path, mirror, restore):
    return {"STANDBY_ENV": str(tmp_path / "none.env"), "STANDBY_MIRROR": str(mirror), "HOME": str(tmp_path / "h"),
            "STANDBY_MAIN_ADDR": "", "STANDBY_RESTORE": restore}


@pytest.mark.parametrize("restore", ["/usr/lib", "/var/lib/x", "/etc/systemd", "HOME/.ssh"])
def test_activate_refuses_system_subdirs_and_parts_of_home(tmp_path, restore):
    mirror = make_copy(tmp_path)
    restore = restore.replace("HOME", str(tmp_path / "h"))
    result = run(["bash", str(STANDBY / "standby-activate.sh")], env=restore_env(tmp_path, mirror, restore))
    assert result.returncode == 2 and "STANDBY_RESTORE" in result.stderr


def test_activate_plan_stops_on_file_vs_directory_conflict(tmp_path):
    mirror = make_copy(tmp_path)
    target = tmp_path / "app"
    (mirror / str(target).lstrip("/") / "data").mkdir(parents=True)
    target.mkdir()
    (target / "data").write_text("a file where the copy has a directory")
    result = run(["bash", str(STANDBY / "standby-activate.sh")], env=restore_env(tmp_path, mirror, str(target)))
    assert result.returncode == 1 and "data" in result.stderr


def test_sync_ignores_snapshots_left_by_a_killed_run(world):
    state = world["home"] / ".local/state/standby-sync"
    world["env"]["STANDBY_STATE"] = str(state)
    world["state"] = state
    leftover = state / "snap" / str(world["home"]).lstrip("/") / ".bb"
    leftover.mkdir(parents=True)
    live_db(leftover / "bb.db", ["stale"]).close()  # прошлый запуск убили до on_exit
    result = sync(world)
    assert result.returncode == 0, (state / "sync.log").read_text()
    assert "ok 1 of 1" in (state / "sync.log").read_text()
    assert not list(world["mirror"].rglob("standby-sync"))
