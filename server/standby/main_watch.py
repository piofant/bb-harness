#!/usr/bin/env python3
"""Внешний сторож основного сервера — работает НА ЗАПАСНОМ, таймер main-watch.timer раз в 2 мин.

bb-watchdog живёт на самом основном и падает вместе с ним. Этот сторож смотрит снаружи:
  1. Основной жив? TCP до его адресов (например, SSH по публичному адресу и через Tailscale). Лежит — когда
     не отвечает ни один адрес DOWN_AFTER проверок подряд (~6 мин). Тогда сообщение в Telegram с подсказкой,
     как переключиться, напоминание раз в REMIND_H часов и сообщение, когда основной снова ответил.
     Падение только bb при живой машине ловит bb-watchdog на основном.
  2. Копия свежая? <MIRROR>/LAST_SYNC старше STALE_H часов (или копии нет дольше STALE_H с установки
     сторожа) — сообщение не чаще раза в сутки. Пока основной лежит, про копию не пишем.
Если запасной уже включён вместо основного (<MIRROR>/ACTIVATED), сторож молчит.

Настройки — /etc/bb/main-watch.env (или MAIN_WATCH_ENV):
  MAIN_WATCH_HOSTS="адрес:порт:имя,…" — обязательно, например "203.0.113.10:22:публичный адрес,main:22:Tailscale";
  TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID — обязательно (можно тот же бот, что у bb-watchdog);
  MAIN_WATCH_MIRROR (/srv/mirror), MAIN_WATCH_DIR (/var/lib/main-watch), MAIN_WATCH_SWITCH_HINT — по желанию.
Журнал — <DIR>/log.jsonl, состояние — state.json там же.
  main_watch.py              обычный запуск (таймер)
  main_watch.py --dry-run    проверить и показать, что ушло бы в Telegram; состояние не меняется
  main_watch.py --test-alert отправить пробное сообщение
"""
import json
import os
import re
import socket
import sys
import time
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path



def load_env(path):
    env = {}
    try:
        for line in Path(path).read_text().splitlines():
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                key, value = line.split("=", 1)
                env[key.strip()] = value.strip().strip("'\"")
    except OSError:
        pass
    return env


HOST_RE = re.compile(r"^(\[[0-9A-Fa-f:.]+\]|[^:\[\]]+)(?::(\d*)(?::(.*))?)?$")


def parse_hosts(spec):
    """"адрес:порт:имя,…" → [(адрес, порт, имя)]; порт (22) и имя можно опустить, IPv6 — в [скобках].
    Кривую запись пропускаем с сообщением, а не падаем: сторож должен работать по остальным адресам."""
    hosts = []
    for item in filter(None, (h.strip() for h in (spec or "").split(","))):
        m = HOST_RE.match(item)
        if not m or not (m[2] is None or m[2] == "" or 0 < int(m[2]) < 65536):
            print(f"main_watch: не понял адрес {item!r} — пропускаю", file=sys.stderr)
            continue
        host = m[1].strip("[]")
        hosts.append((host, int(m[2]) if m[2] else 22, m[3] or host))
    return hosts


CFG = {**load_env(os.environ.get("MAIN_WATCH_ENV", "/etc/bb/main-watch.env")), **os.environ}
HOSTS = parse_hosts(CFG.get("MAIN_WATCH_HOSTS"))
DIR = Path(CFG.get("MAIN_WATCH_DIR", "/var/lib/main-watch"))
STATE = DIR / "state.json"
LOG = DIR / "log.jsonl"
LOG_MAX = 5_000_000
MIRROR = Path(CFG.get("MAIN_WATCH_MIRROR", "/srv/mirror"))
DOWN_AFTER = 3      # проверок подряд, когда не отвечают оба пути
REMIND_H = 6
STALE_H = 36
MIRROR_REMIND_H = 24
CONNECT_TIMEOUT = 5
SWITCH = CFG.get("MAIN_WATCH_SWITCH_HINT") or (
    "Если это надолго — включи запасной вместо основного. Сначала план без изменений, на запасном:\n"
    "standby-activate.sh")


def now():
    return datetime.now(timezone.utc)


def fmt(dt):
    return dt.astimezone().strftime("%d.%m %H:%M %Z")


def parse(ts):
    try:
        dt = datetime.fromisoformat(ts.strip())
        return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
    except (AttributeError, ValueError):
        return None


def probe(host, port):
    try:
        with socket.create_connection((host, port), timeout=CONNECT_TIMEOUT):
            return True
    except OSError:
        return False


def send(text):
    """True — если ушло. В журнал только тип ошибки: в тексте исключения бывает адрес с токеном."""
    try:
        data = urllib.parse.urlencode({"chat_id": CFG["TELEGRAM_CHAT_ID"], "text": text,
                                       "disable_web_page_preview": "true"}).encode()
        api = CFG.get("TELEGRAM_API") or "https://api.telegram.org"
        with urllib.request.urlopen(f"{api}/bot{CFG['TELEGRAM_BOT_TOKEN']}/sendMessage", data, timeout=15):
            return True, "sent"
    except Exception as e:  # noqa: BLE001 — любая ошибка = не ушло, попробуем на следующей проверке
        return False, f"failed: {type(e).__name__}"


def load_state():
    try:
        data = json.loads(STATE.read_text())
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def save_state(state):
    DIR.mkdir(parents=True, exist_ok=True)
    tmp = STATE.with_suffix(".tmp")
    tmp.write_text(json.dumps(state, ensure_ascii=False, indent=1))
    tmp.replace(STATE)


def log(entry):
    DIR.mkdir(parents=True, exist_ok=True)
    try:
        if LOG.stat().st_size > LOG_MAX:  # оставляем свежую половину
            LOG.write_bytes(LOG.read_bytes()[LOG_MAX // 2:].split(b"\n", 1)[-1])
    except OSError:
        pass
    with LOG.open("a") as f:
        f.write(json.dumps(entry, ensure_ascii=False) + "\n")


def last_sync():
    try:
        return parse((MIRROR / "LAST_SYNC").read_text())
    except OSError:
        return None


def check_main(state, t, results):
    """Обновляет счётчик и возвращает текст сообщения или None."""
    if any(results.values()):
        state["fails"] = 0
        state.pop("first_fail_at", None)
        if state.get("down_since"):
            since = parse(state["down_since"]) or t
            mins = int((t - since).total_seconds() // 60)
            state.pop("down_since", None)
            state.pop("down_alert_at", None)
            return f"🟢 Основной сервер снова отвечает (не отвечал около {mins} мин, с {fmt(since)})."
        return None
    state["fails"] = state.get("fails", 0) + 1
    state.setdefault("first_fail_at", t.isoformat())  # первая неудачная проверка из серии
    if state["fails"] < DOWN_AFTER:
        return None
    state.setdefault("down_since", state["first_fail_at"])
    since = parse(state["down_since"]) or t
    last = parse(state.get("down_alert_at") or "")
    if last and t - last < timedelta(hours=REMIND_H):
        return None
    state["down_alert_at"] = t.isoformat()
    sync = last_sync()
    copy = f"Копия на запасном — от {fmt(sync)}." if sync else "Готовой копии на запасном нет."
    if last:
        hours = (t - since).total_seconds() / 3600
        return f"🔴 Основной сервер всё ещё не отвечает (с {fmt(since)}, {hours:.0f} ч).\n{copy}\n\n{SWITCH}"
    paths = ", ".join(n for _, _, n in HOSTS)
    return (f"🔴 Основной сервер не отвечает с {fmt(since)} (проверка с запасного; не отвечают: {paths}).\n"
            f"{copy}\n\n{SWITCH}")


def check_mirror(state, t):
    sync = last_sync()
    base = sync or parse(state.get("first_seen") or "") or t
    if t - base < timedelta(hours=STALE_H):
        state.pop("mirror_alert_at", None)
        return None
    last = parse(state.get("mirror_alert_at") or "")
    if last and t - last < timedelta(hours=MIRROR_REMIND_H):
        return None
    state["mirror_alert_at"] = t.isoformat()
    busy = " Копирование сейчас идёт или оборвалось (лежит SYNC_IN_PROGRESS)." \
        if (MIRROR / "SYNC_IN_PROGRESS").exists() else ""
    if sync:
        return (f"⚠️ Копия основного на запасном устарела: последняя от {fmt(sync)}.{busy} "
                "Журнал на основном: ~/.local/state/standby-sync/sync.log")
    return (f"⚠️ На запасном до сих пор нет готовой копии основного (сторож следит с {fmt(base)}).{busy} "
            "Журнал на основном: ~/.local/state/standby-sync/sync.log")


def main():
    dry = "--dry-run" in sys.argv
    if "--test-alert" in sys.argv:
        ok, how = send("🧪 Пробное сообщение внешнего сторожа: запасной сервер видит основной и умеет писать сюда.")
        print(how)
        return 0 if ok else 1
    if not HOSTS:
        print("main_watch: задай MAIN_WATCH_HOSTS (адрес:порт:имя,…)", file=sys.stderr)
        return 2
    t = now()
    if (MIRROR / "ACTIVATED").exists():
        log({"ts": t.isoformat(), "skip": "activated"})
        return 0
    state = load_state()
    state.setdefault("first_seen", t.isoformat())
    results = {n: probe(h, p) for h, p, n in HOSTS}
    # сообщение, которое в прошлый раз не ушло, отправляем первым
    outbox = list(state.pop("pending", []))
    msg = check_main(state, t, results)
    if msg:
        outbox.append(msg)
    if state.get("fails", 0) == 0:  # про копию — только когда основной точно отвечает
        msg = check_mirror(state, t)
        if msg:
            outbox.append(msg)
    sent, failed = [], False
    for text in outbox:
        if dry:
            print(f"--- would send:\n{text}")
            continue
        if failed:  # порядок важен: «лежит» не должно прийти после «снова отвечает»
            state.setdefault("pending", []).append(text)
            continue
        ok, how = send(text)
        sent.append(how)
        if not ok:
            failed = True
            state.setdefault("pending", []).append(text)
    entry = {"ts": t.isoformat(), "up": results, "fails": state.get("fails", 0)}
    if outbox:
        entry["messages"] = len(outbox)
        entry["send"] = sent or ["dry-run"]
    if dry:
        print(json.dumps(entry, ensure_ascii=False))
        return 0
    pending = state.get("pending", [])
    # не копим бесконечно, если Telegram недоступен; первую тревогу («лежит») не выбрасываем
    state["pending"] = pending if len(pending) <= 5 else pending[:1] + pending[-4:]
    if not state["pending"]:
        state.pop("pending")
    save_state(state)
    log(entry)
    return 0


if __name__ == "__main__":
    sys.exit(main())
