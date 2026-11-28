#!/usr/bin/env python3
"""Сторож сервера bb: пишет в Telegram, когда bb упал и когда поднялся, а раз в сутки —
если ночная копия старше 36 часов или не ушла в облако.

Работает отдельно от bb и его плагинов: когда bb лежит, они молчат.
Запуск — bb-watchdog.timer каждые 2 минуты. Настройки — в /etc/bb/watchdog.env:
  TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID — обязательно;
  BB_HEALTH_URL, BB_UNIT, BB_BACKUP_DIR (пусто — не проверять копии) — по желанию.
DRY_RUN=1 печатает сообщения вместо отправки.
"""
import glob
import json
import os
import subprocess
import sys
import tempfile
import time
import urllib.parse
import urllib.request

ENV_FILE = os.environ.get("BB_WATCHDOG_ENV", "/etc/bb/watchdog.env")
STATE = os.environ.get("BB_WATCHDOG_STATE", "/var/lib/bb-watchdog/state.json")


def load_env(path):
    env = {}
    try:
        with open(path) as handle:
            for line in handle:
                line = line.strip()
                if line and not line.startswith("#") and "=" in line:
                    key, value = line.split("=", 1)
                    env[key.strip()] = value.strip().strip("'\"")
    except OSError:
        pass
    return env


CFG = {**load_env(ENV_FILE), **os.environ}
HEALTH = CFG.get("BB_HEALTH_URL", "http://127.0.0.1:38886/health")
UNIT = CFG.get("BB_UNIT", "bb")
BACKUP_DIR = CFG.get("BB_BACKUP_DIR", "/root/bb-backups")
DRY_RUN = CFG.get("DRY_RUN") == "1"


TELEGRAM_API = CFG.get("TELEGRAM_API", "https://api.telegram.org")


def send(text):
    """True, если сообщение ушло. Сбой не роняет сторожа: состояние сохранится, и попытка повторится."""
    if DRY_RUN:
        print(text)
        return True
    data = urllib.parse.urlencode({"chat_id": CFG["TELEGRAM_CHAT_ID"], "text": text}).encode()
    url = f"{TELEGRAM_API}/bot{CFG['TELEGRAM_BOT_TOKEN']}/sendMessage"
    try:
        urllib.request.urlopen(url, data, timeout=15).close()
        return True
    except Exception as exc:  # в журнал — только тип ошибки: в URL лежит токен
        print(f"bb-watchdog: Telegram send failed: {type(exc).__name__} {getattr(exc, 'code', '')}".rstrip(),
              file=sys.stderr)
        return False


def healthy():
    try:
        with urllib.request.urlopen(HEALTH, timeout=10) as response:
            return response.status == 200
    except Exception:
        return False


def save(state):
    os.makedirs(os.path.dirname(STATE), mode=0o700, exist_ok=True)
    with tempfile.NamedTemporaryFile("w", dir=os.path.dirname(STATE), delete=False) as handle:
        json.dump(state, handle)
    os.replace(handle.name, STATE)


def check_backup(state, now):
    backups = sorted(glob.glob(os.path.join(BACKUP_DIR, "bb-*.tgz")), key=os.path.getmtime)
    age_h = (now - os.path.getmtime(backups[-1])) / 3600 if backups else None
    try:
        with open(os.path.join(BACKUP_DIR, "backup.log")) as handle:
            uploads = [line for line in handle if " upload " in line]
    except OSError:
        uploads = []
    upload_failed = bool(uploads) and " upload FAIL " in uploads[-1]
    stale = age_h is None or age_h > 36
    if (stale or upload_failed) and now - state.get("backup_warned", 0) > 86400:
        if age_h is None:
            why = "ни разу не сделана"
        elif stale:
            why = f"не обновлялась {int(age_h)} ч"
        else:
            why = "не ушла в облако"
        if send(f"⚠️ Копия bb {why}. Смотри {BACKUP_DIR}/backup.log"):
            state["backup_warned"] = now


def main():
    if not DRY_RUN and not (CFG.get("TELEGRAM_BOT_TOKEN") and CFG.get("TELEGRAM_CHAT_ID")):
        raise SystemExit(f"bb-watchdog: TELEGRAM_BOT_TOKEN и TELEGRAM_CHAT_ID не заданы в {ENV_FILE}")
    # first_fail — первая неудачная проверка; alerted — тревога ушла и ждёт сообщения о восстановлении
    state = {"first_fail": None, "fails": 0, "alerted": False, "backup_warned": 0}
    try:
        with open(STATE) as handle:
            state.update(json.load(handle))
    except (OSError, ValueError):
        pass
    now = time.time()

    if healthy():
        if state["alerted"]:
            mins = int((now - (state["first_fail"] or now)) / 60)
            if send(f"✅ bb снова работает (лежал ~{mins} мин)."):
                state.update(first_fail=None, fails=0, alerted=False)
        else:
            state.update(first_fail=None, fails=0)
    else:
        state["fails"] += 1
        if state["first_fail"] is None:
            state["first_fail"] = now
        # две проверки подряд, чтобы не шуметь на рестартах; не ушла — повторим в следующий раз
        if state["fails"] >= 2 and not state["alerted"]:
            mins = max(1, int((now - state["first_fail"]) / 60))
            svc = subprocess.run(["systemctl", "is-active", UNIT],
                                 capture_output=True, text=True).stdout.strip()
            if send(f"🔴 bb не отвечает уже {mins}+ мин (служба {UNIT}: {svc}). Задачи агентов стоят."):
                state["alerted"] = True

    if BACKUP_DIR:
        check_backup(state, now)
    save(state)


if __name__ == "__main__":
    main()
