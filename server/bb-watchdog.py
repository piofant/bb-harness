#!/usr/bin/env python3
"""Сторож сервера bb: пишет в Telegram, когда bb упал и когда поднялся, а раз в сутки —
если ночная копия старше 36 часов или не ушла в облако (с причиной, если в облаке кончилось место).
Если бот работает через свой локальный Telegram Bot API, сторож следит и за ним, а когда тот
лежит, по желанию отправляет тревогу через облачный API.

Работает отдельно от bb и его плагинов: когда bb лежит, они молчат.
Запуск — bb-watchdog.timer каждые 2 минуты. Настройки — в /etc/bb/watchdog.env:
  TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID — обязательно;
  BB_HEALTH_URL, BB_UNIT, BB_BACKUP_DIR (пусто — не проверять копии) — по желанию;
  TELEGRAM_API — адрес локального Bot API (по умолчанию облако), или TELEGRAM_API_FILE — файл, в котором
  этот адрес пишет ваш переключатель (файл root или владельца сторожа, писать в него другим нельзя);
  BOTAPI_UNIT — служба локального Bot API (по умолчанию telegram-bot-api);
  TELEGRAM_CLOUD_FALLBACK=1 — когда локальный Bot API лежит, слать тревогу через облако (см. README).
DRY_RUN=1 печатает сообщения вместо отправки.
"""
import glob
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import urllib.error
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
CLOUD_API = CFG.get("TELEGRAM_CLOUD_API", "https://api.telegram.org").rstrip("/")
BOTAPI_UNIT = CFG.get("BOTAPI_UNIT", "telegram-bot-api")
CLOUD_FALLBACK = CFG.get("TELEGRAM_CLOUD_FALLBACK") == "1"
URL_RE = re.compile(r"^https?://[\w.\-:\[\]]+(/[\w.\-/]*)?$")


def trusted(handle):
    """Файлу с адресом (куда уйдёт токен) верим, только если он root или наш и чужим не записать.
    Проверяем уже открытый файл — подменить его между проверкой и чтением нельзя."""
    st = os.fstat(handle.fileno())
    return st.st_uid in (0, os.getuid()) and not st.st_mode & 0o022


def api_base():
    """Куда ходит бот: облако или свой локальный Bot API (файлы до 2 ГБ). Бот, вышедший из облака
    (logOut), облако не принимает — поэтому сторож ходит туда же, куда бот."""
    url = CFG.get("TELEGRAM_API", "")
    path = CFG.get("TELEGRAM_API_FILE")
    if path:
        try:
            with open(path) as handle:
                if trusted(handle):
                    url = handle.read()
                else:
                    print(f"bb-watchdog: TELEGRAM_API_FILE {path} записывают другие пользователи — не верю ему",
                          file=sys.stderr)
        except OSError:
            pass
    url = url.strip().rstrip("/")
    if url and not URL_RE.match(url):
        print("bb-watchdog: адрес Telegram API не похож на http(s)://хост[/путь] — шлю в облако", file=sys.stderr)
    return url if URL_RE.match(url) else CLOUD_API


def local_api_alive(base):
    """Локальный сервер отвечает на любой адрес (404 на корень — тоже ответ)."""
    try:
        urllib.request.urlopen(base + "/", timeout=5).close()
        return True
    except urllib.error.HTTPError:
        return True
    except Exception:
        return False


def send(text):
    """True, если сообщение ушло. Сбой не роняет сторожа: состояние сохранится, и попытка повторится.
    Локальный Bot API лежит, и включён TELEGRAM_CLOUD_FALLBACK — последняя попытка через облако.
    Учти: бот после logOut первые 10 минут облаку не нужен, а потом запрос туда снова заводит его
    в облаке, и локальный сервер перестаёт гарантированно получать обновления (снова logOut)."""
    if DRY_RUN:
        print(text)
        return True
    base = api_base()
    fallback = CLOUD_FALLBACK and base != CLOUD_API and not local_api_alive(base)
    bases = [base] + ([CLOUD_API] if fallback else [])
    data = urllib.parse.urlencode({"chat_id": CFG["TELEGRAM_CHAT_ID"], "text": text}).encode()
    for api in bases:
        try:
            urllib.request.urlopen(f"{api}/bot{CFG['TELEGRAM_BOT_TOKEN']}/sendMessage", data, timeout=15).close()
            return True
        except Exception as exc:  # в журнал — только тип ошибки: в URL лежит токен
            where = "cloud" if api == CLOUD_API else "local Bot API"
            print(f"bb-watchdog: Telegram send failed ({where}): {type(exc).__name__} "
                  f"{getattr(exc, 'code', '')}".rstrip(), file=sys.stderr)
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
        with open(os.path.join(BACKUP_DIR, "backup.log"), errors="replace") as handle:
            lines = handle.read().splitlines()
    except OSError:
        lines = []
    uploads = [line for line in lines if " upload " in line]
    upload_failed = bool(uploads) and " upload FAIL " in uploads[-1]
    stale = age_h is None or age_h > 36
    if (stale or upload_failed) and now - state.get("backup_warned", 0) > 86400:
        if age_h is None:
            why = "ни разу не сделана"
        elif stale:
            why = f"не обновлялась {int(age_h)} ч"
        else:
            why = "не ушла в облако"
            # причина — в ошибках rclone после выгрузки последней копии («… ok bb-<дата>.tgz»)
            last_export = max((i for i, line in enumerate(lines) if " ok bb-" in line), default=0)
            if "storageQuotaExceeded" in "\n".join(lines[last_export:]):
                why += ": в облаке кончилось место"
        if send(f"⚠️ Копия bb {why}. Смотри {BACKUP_DIR}/backup.log"):
            state["backup_warned"] = now


def check_botapi(state):
    """Свой локальный Bot API: через него бот получает сообщения. Две неудачи подряд — тревога."""
    base = api_base()
    if base == CLOUD_API:
        return
    if local_api_alive(base):
        if state.get("botapi_alerted"):
            if send("✅ Локальный Telegram Bot API снова отвечает."):
                state["botapi_alerted"] = False
        state["botapi_fails"] = 0
        return
    state["botapi_fails"] = state.get("botapi_fails", 0) + 1
    if state["botapi_fails"] >= 2 and not state.get("botapi_alerted"):
        svc = subprocess.run(["systemctl", "is-active", BOTAPI_UNIT], capture_output=True, text=True).stdout.strip()
        if send(f"🔴 Локальный Telegram Bot API не отвечает ~4 мин (служба {BOTAPI_UNIT}: {svc}). "
                "Бот не получает сообщения."):
            state["botapi_alerted"] = True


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
    try:
        check(state, now)
    finally:  # состояние сохраняем и при сбое посреди проверки — иначе ушедшие сообщения повторятся
        save(state)


def check(state, now):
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

    check_botapi(state)
    if BACKUP_DIR:
        check_backup(state, now)


if __name__ == "__main__":
    main()
