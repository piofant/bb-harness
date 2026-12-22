#!/usr/bin/env python3
"""Автообновление агентских CLI (Codex, Claude Code, ...) на всех машинах bb.

Обновляет только уже установленные CLI (штатный `bb updates apply` заодно
ставит не установленные — Pi, Grok; здесь этого нет).

Когда обновляет:
  * днём — если в bb нет ни одного работающего треда (две проверки подряд
    с паузой IDLE_RECHECK_SEC), то есть CLI сейчас не заняты;
  * ночью (CLI_AUTOUPDATE_NIGHT_HOURS, по умолчанию 3,4,5 — по часам CLI_AUTOUPDATE_TZ,
    по умолчанию по часам сервера) — в любом случае: обновление не рвёт уже
    запущенные процессы, они доработают на старой версии.
Машина офлайн — пропускается, догонит в следующий запуск.

Нечего обновлять или всё занято — молчит (тихий тик автоматизации).
Запуск руками: python3 cli_autoupdate.py [--dry-run] [--force]
"""
import json
import os
import subprocess
import sys
import time
from datetime import datetime
from zoneinfo import ZoneInfo

NIGHT_HOURS = {int(h) for h in os.environ.get("CLI_AUTOUPDATE_NIGHT_HOURS", "3,4,5").split(",") if h.strip()}
IDLE_RECHECK_SEC = 120
TZ = ZoneInfo(os.environ["CLI_AUTOUPDATE_TZ"]) if os.environ.get("CLI_AUTOUPDATE_TZ") else None
BB = os.environ.get("BB_CLI") or "bb"


def bb_json(*args, timeout=180):
    out = subprocess.run([BB, *args, "--json"], capture_output=True, text=True, timeout=timeout)
    try:
        return json.loads(out.stdout)
    except json.JSONDecodeError:
        raise RuntimeError(f"bb {' '.join(args)}: {out.stderr.strip() or out.stdout.strip()}")


def candidates(status):
    res = []
    for m in status.get("machines", []):
        host = m["host"]
        if host.get("status") != "connected" or not m.get("providerStatus"):
            continue
        for pid, p in m["providerStatus"].items():
            action = p.get("installAction") or {}
            if p.get("installed") and (p.get("needsUpdate") or p.get("versionUnsupported")) \
                    and action.get("kind") == "update":
                res.append((host["name"], pid, p["displayName"], p.get("currentVersion"), p.get("latestVersion")))
    return res


def running_threads():
    st = bb_json("updates", "app", "status")
    return int(st.get("runningThreadCount") or 0)


def main():
    dry = "--dry-run" in sys.argv
    force = "--force" in sys.argv
    status = bb_json("updates", "status")
    todo = candidates(status)
    if not todo:
        return 0

    hour = datetime.now(TZ).hour if TZ else datetime.now().astimezone().hour
    night = hour in NIGHT_HOURS
    if not (force or night):
        if running_threads() > 0:
            return 0
        time.sleep(0 if dry else IDLE_RECHECK_SEC)
        if running_threads() > 0:
            return 0

    reason = "force" if force else ("ночь" if night else "bb простаивает")
    print(f"Обновляю {len(todo)} CLI ({reason}):")
    failed = 0
    for host, pid, name, cur, new in todo:
        line = f"  {name} на {host}: {cur} → {new}"
        if dry:
            print(line + " (dry-run)")
            continue
        r = subprocess.run([BB, "machine", "provider-cli", "install", host, pid, "--action", "update", "--json"],
                           capture_output=True, text=True, timeout=600)
        if r.returncode == 0:
            print(line + " — ок")
        else:
            failed += 1
            err = (r.stdout.strip() or r.stderr.strip()).splitlines()[-1:] or ["?"]
            print(line + f" — ошибка: {err[0][:300]}")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
