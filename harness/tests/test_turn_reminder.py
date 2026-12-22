"""turn_reminder.py: per-prompt reminder hook shared by Codex and the Antigravity proxy."""
import json
import os
import subprocess
import sys
from pathlib import Path

HOOK = Path(__file__).resolve().parent.parent / "hooks" / "turn_reminder.py"


def run(stdin: str, env: dict | None = None, via: Path | None = None) -> subprocess.CompletedProcess:
    e = {k: v for k, v in os.environ.items() if k != "TURN_REMINDER"}
    e.update(env or {})
    cmd = [sys.executable, str(via), str(HOOK)] if via else [sys.executable, str(HOOK)]
    return subprocess.run(cmd, input=stdin, capture_output=True, text=True, env=e, timeout=10)


def context(out: str) -> str:
    data = json.loads(out)
    assert data["hookSpecificOutput"]["hookEventName"] == "UserPromptSubmit"
    return data["hookSpecificOutput"]["additionalContext"]


def test_codex_caller_gets_common_reminder_only():
    r = run(json.dumps({"prompt": "сравни X и Y"}))
    assert r.returncode == 0
    text = context(r.stdout)
    assert "до ~15 строк" in text and "кнопками выбора" in text
    assert "file://" not in text and "по-русски" not in text


def test_gemini_parent_gets_language_and_link_rules(tmp_path):
    # A launcher whose command line looks like the Antigravity proxy runs the hook as its child.
    launcher = tmp_path / "agy_acp_server.par"
    launcher.write_text("import subprocess, sys\n"
                        "r = subprocess.run([sys.executable, sys.argv[1]], input=sys.stdin.read(),"
                        " capture_output=True, text=True)\n"
                        "sys.stdout.write(r.stdout)\n")
    r = run(json.dumps({"prompt": "почему конфиг в yaml, а не в json"}), via=launcher)
    text = context(r.stdout)
    assert "по-русски" in text and "без file://" in text and "до ~15 строк" in text


def test_silent_on_empty_or_bad_input():
    for stdin in ["", "not json", json.dumps({"prompt": "   "}), json.dumps(["x"])]:
        r = run(stdin)
        assert r.returncode == 0 and r.stdout == ""


def test_env_switch_disables():
    r = run(json.dumps({"prompt": "привет"}), env={"TURN_REMINDER": "0"})
    assert r.returncode == 0 and r.stdout == ""


def test_reminder_is_short():
    r = run(json.dumps({"prompt": "x"}))
    assert len(context(r.stdout)) < 400
