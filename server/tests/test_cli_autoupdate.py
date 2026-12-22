"""Тесты автообновления агентских CLI: bb и время подменены, ничего не ставится."""
import sys
from datetime import datetime
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "automations"))
import cli_autoupdate as cu  # noqa: E402


def machine(name, connected=True, **providers):
    return {"host": {"name": name, "status": "connected" if connected else "offline"},
            "providerStatus": providers}


def provider(installed=True, needs=True, kind="update", unsupported=False):
    return {"installed": installed, "needsUpdate": needs, "versionUnsupported": unsupported,
            "installAction": {"kind": kind}, "displayName": "Codex", "currentVersion": "1", "latestVersion": "2"}


def test_candidates_only_installed_outdated_on_connected_machines():
    status = {"machines": [
        machine("main", codex=provider(), pi=provider(installed=False, kind="install"),
                claude=provider(needs=False)),
        machine("mac", connected=False, codex=provider()),
        machine("old", codex=provider(needs=False, unsupported=True)),
    ]}
    assert [(h, p) for h, p, *_ in cu.candidates(status)] == [("main", "codex"), ("old", "codex")]


@pytest.fixture
def fake_bb(monkeypatch):
    box = {"running": [0, 0], "installs": [], "hour": 14}
    status = {"machines": [machine("main", codex=provider())]}

    def bb_json(*args, timeout=180):
        if args[:2] == ("updates", "status"):
            return status
        return {"runningThreadCount": box["running"].pop(0)}

    class Done:
        returncode, stdout, stderr = 0, "{}", ""

    def run(cmd, **kw):
        box["installs"].append(cmd)
        return Done()

    class FakeDatetime(datetime):
        @classmethod
        def now(cls, tz=None):
            return datetime(2026, 1, 1, box["hour"], 0, tzinfo=tz)

    monkeypatch.setattr(cu, "bb_json", bb_json)
    monkeypatch.setattr(cu.subprocess, "run", run)
    monkeypatch.setattr(cu.time, "sleep", lambda s: None)
    monkeypatch.setattr(cu, "datetime", FakeDatetime)
    monkeypatch.setattr(cu.sys, "argv", ["cli_autoupdate.py"])
    return box


def test_day_updates_only_when_idle_twice(fake_bb):
    fake_bb["running"] = [0, 1]  # между проверками кто-то начал работать
    assert cu.main() == 0 and fake_bb["installs"] == []
    fake_bb["running"] = [0, 0]
    assert cu.main() == 0
    assert fake_bb["installs"][0][-5:] == ["main", "codex", "--action", "update", "--json"]


def test_night_updates_even_when_busy(fake_bb):
    fake_bb["hour"], fake_bb["running"] = 4, []
    assert cu.main() == 0 and len(fake_bb["installs"]) == 1
