"""Тесты внешнего сторожа: python3 -m pytest -q test_main_watch.py (сеть и Telegram подменены)."""
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

import sys
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "standby"))
import main_watch as mw  # noqa: E402

T0 = datetime(2026, 12, 8, 10, 0, tzinfo=timezone.utc)


@pytest.fixture
def env(tmp_path, monkeypatch):
    mirror = tmp_path / "mirror"
    mirror.mkdir()
    monkeypatch.setattr(mw, "DIR", tmp_path / "state")
    monkeypatch.setattr(mw, "STATE", tmp_path / "state" / "state.json")
    monkeypatch.setattr(mw, "LOG", tmp_path / "state" / "log.jsonl")
    monkeypatch.setattr(mw, "MIRROR", mirror)
    monkeypatch.setattr(mw.sys, "argv", ["main_watch.py"])
    box = {"t": T0, "up": {"a": True, "b": True}, "sent": [], "ok": True}
    monkeypatch.setattr(mw, "HOSTS", [("a", 22, "публичный адрес"), ("b", 22, "Tailscale")])
    monkeypatch.setattr(mw, "now", lambda: box["t"])
    monkeypatch.setattr(mw, "probe", lambda h, p: box["up"][h])

    def fake_send(text):
        if box["ok"]:
            box["sent"].append(text)
            return True, "sent"
        return False, "failed: URLError"
    monkeypatch.setattr(mw, "send", fake_send)
    (mirror / "LAST_SYNC").write_text(T0.isoformat())

    def run(minutes=2, **up):
        box["t"] += timedelta(minutes=minutes)
        box["up"].update(up)
        before = len(box["sent"])
        mw.main()
        return box["sent"][before:]
    box["run"] = run
    box["mirror"] = mirror
    return box


def test_up_is_quiet(env):
    assert env["run"]() == []
    assert mw.load_state()["fails"] == 0


def test_down_after_three_checks_then_remind_then_recover(env):
    run = env["run"]
    assert run(a=False, b=False) == []
    first_fail = env["t"]
    assert run() == []
    msgs = run()
    assert len(msgs) == 1 and msgs[0].startswith("🔴 Основной сервер не отвечает с")
    assert mw.fmt(first_fail) in msgs[0] and "standby-activate.sh" in msgs[0]
    assert "Копия на запасном — от" in msgs[0]
    for _ in range(10):
        assert run() == []
    assert run(minutes=6 * 60) and "всё ещё не отвечает" in env["sent"][-1]
    msgs = run(a=True)
    assert len(msgs) == 1 and msgs[0].startswith("🟢")
    assert "down_since" not in mw.load_state()


def test_one_path_alive_is_not_down(env):
    run = env["run"]
    for _ in range(5):
        assert run(a=False, b=True) == []
    assert mw.load_state()["fails"] == 0


def test_blip_resets_series(env):
    run = env["run"]
    run(a=False, b=False)
    run()
    assert run(a=True) == []
    assert run(a=False) == [] and run() == []
    assert len(run()) == 1  # новая серия из трёх


def test_failed_send_is_retried(env):
    run = env["run"]
    env["ok"] = False
    run(a=False, b=False); run(); run()
    assert mw.load_state()["pending"]
    env["ok"] = True
    msgs = run()
    assert len(msgs) == 1 and msgs[0].startswith("🔴")
    assert "pending" not in mw.load_state()


def test_queued_alerts_keep_order(env):
    """«Лежит» не отправилось, основной поднялся, Telegram всё ещё недоступен — потом оба приходят по порядку."""
    run = env["run"]
    env["ok"] = False
    run(a=False, b=False); run(); run()
    run(a=True)
    assert [m[:1] for m in mw.load_state()["pending"]] == ["🔴", "🟢"]
    env["ok"] = True
    msgs = run()
    assert [m[:1] for m in msgs] == ["🔴", "🟢"]


def test_mirror_stale_once_a_day(env):
    run = env["run"]
    (env["mirror"] / "LAST_SYNC").write_text((T0 - timedelta(hours=40)).isoformat())
    msgs = run()
    assert len(msgs) == 1 and "устарела" in msgs[0]
    assert run(minutes=60) == []
    assert len(run(minutes=24 * 60)) == 1
    (env["mirror"] / "LAST_SYNC").write_text(env["t"].isoformat())
    assert run() == []
    assert "mirror_alert_at" not in mw.load_state()


def test_no_copy_yet_counts_from_first_seen(env):
    run = env["run"]
    (env["mirror"] / "LAST_SYNC").unlink()
    (env["mirror"] / "SYNC_IN_PROGRESS").touch()
    assert run() == []
    msgs = run(minutes=37 * 60)
    assert len(msgs) == 1 and "нет готовой копии" in msgs[0] and "SYNC_IN_PROGRESS" in msgs[0]


def test_no_mirror_alert_while_main_down(env):
    run = env["run"]
    (env["mirror"] / "LAST_SYNC").write_text((T0 - timedelta(hours=40)).isoformat())
    msgs = [m for m in (run(a=False, b=False) + run() + run())]
    assert len(msgs) == 1 and msgs[0].startswith("🔴")


def test_activated_is_silent(env):
    (env["mirror"] / "ACTIVATED").touch()
    assert env["run"](a=False, b=False) == [] and env["run"]() == [] and env["run"]() == []
    assert not Path(mw.STATE).exists()


def test_dry_run_does_not_save(env, monkeypatch, capsys):
    monkeypatch.setattr(mw.sys, "argv", ["main_watch.py", "--dry-run"])
    env["run"](a=False, b=False)
    assert not Path(mw.STATE).exists()
