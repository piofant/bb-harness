#!/usr/bin/env python3
"""Сторож bb: упавшие автоматизации и сломанные плагины — пушем на телефон.

Раз в час (автоматизация bb, пример — в server/README.md):
- автоматизация, чей последний запуск не удался (или пропустила время запуска), — пуш один раз на запуск;
- включённый плагин не в статусе running/starting — пуш один раз, пока не починится;
- bb обновился — тесты своих плагинов из $BB_WATCH_PLUGINS_DIR (npm test) и пуш с итогом, даже если всё зелёное.
  Свои — установленные из этой папки (`bb plugin install <путь>`), с npm test и node_modules.
Молчит, когда сообщать нечего. Падение сервера bb и бэкапы — у bb-watchdog (Telegram), сюда не дублируем.
Пуш — встроенным плагином push-notifications (`bb push-notifications send`).

Состояние: ~/.local/state/bb-watch/state.json; журнал каждого запуска: ~/.local/state/bb-watch/log.jsonl.
Пуш не ушёл — состояние не сдвигается, следующий запуск сообщит снова.
Ручной прогон: python3 bb_watch.py --dry-run [--test-plugins]
"""
import argparse
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import time
from pathlib import Path

STATE_DIR = Path(os.environ.get("BB_WATCH_STATE_DIR", Path.home() / ".local/state/bb-watch"))
PLUGINS_DIR = Path(os.environ.get("BB_WATCH_PLUGINS_DIR", Path.home() / "bb-plugins"))
FALLBACK_BB = os.environ.get("BB_CLI") or str(Path.home() / ".local/share/bb-runtime/node_modules/.bin/bb")
OK_RUN_STATUSES = {None, "succeeded", "running", "queued", "skipped"}
OK_PLUGIN_STATUSES = {"running", "starting"}
FIRST_RUN_LOOKBACK_MS = 48 * 3600 * 1000  # при первом запуске старые сбои не поднимаем
MISSED_GRACE_MS = 2 * 3600 * 1000  # «не запустилась»: nextRunAt в прошлом больше чем на 2 часа
PLUGIN_TEST_TIMEOUT_S = 90
TESTS_BUDGET_S = 420  # автоматизация убивает запуск через 600 с; тесты укладываются с запасом
TITLE_MAX, BODY_MAX = 80, 180
ANSI = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")
SECRET_PATTERNS = [
    re.compile(r"(?i)\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}"),
    re.compile(r"(?i)([A-Z0-9_]*(token|secret|password|passwd|api[_-]?key|apikey|auth)[A-Z0-9_]*)\s*[=:]\s*\S+"),
    re.compile(r"\b[A-Za-z0-9_\-]{32,}\b"),
]


# ---------- чистая логика (покрыта тестами) ----------

def is_first_run(state):
    """Первый запуск — пока нет карты сообщённых запусков (в том числе если прошлый пуш не ушёл)."""
    return "seen" not in state


def redact(text):
    """Маскирует похожее на секреты: вывод скриптов уходит на телефон через внешний пуш-сервис."""
    for pattern in SECRET_PATTERNS:
        text = pattern.sub(lambda m: (m.group(1) + " ***") if m.lastindex else "***", text)
    return text


def automation_alerts(automations, seen, now_ms, first_run):
    """Новые сбои автоматизаций. seen: {ключ: lastRunAt/nextRunAt уже сообщённого}. Возвращает (alerts, seen')."""
    alerts, new_seen = [], dict(seen)
    for a in automations:
        if not a.get("enabled"):
            continue
        aid, name = a.get("id"), (a.get("name") or a.get("id") or "?").strip()
        last, status = a.get("lastRunAt"), a.get("lastRunStatus")
        if last and status not in OK_RUN_STATUSES and last > seen.get(aid, 0):
            if not (first_run and now_ms - last > FIRST_RUN_LOOKBACK_MS):
                err = redact(" ".join(str(a.get("lastError") or "").split()))[:90]
                alerts.append(f"«{name}»: {status}" + (f" — {err}" if err else ""))
        # lastRunAt ставится на старте запуска, а сбой меняет только статус: идущий запуск не отмечаем
        if last and status != "running":
            new_seen[aid] = max(seen.get(aid, 0), last)
        nxt = a.get("nextRunAt")
        key = f"missed:{aid}"
        if nxt and now_ms - nxt > MISSED_GRACE_MS and seen.get(key) != nxt:
            alerts.append(f"«{name}»: не запустилась вовремя")
            new_seen[key] = nxt
    return alerts, new_seen


def plugin_alerts(plugins, known_bad):
    """Включённые плагины не в running/starting. Один пуш на пару плагин:статус. Возвращает (alerts, bad')."""
    bad = {}
    for p in plugins:
        if not p.get("enabled") or p.get("status") in OK_PLUGIN_STATUSES:
            continue
        key = f"{p.get('id')}:{p.get('status')}"
        detail = redact(" ".join(str(p.get("statusDetail") or "").split()))[:80]
        bad[key] = f"плагин {p.get('id')}: {p.get('status')}" + (f" — {detail}" if detail else "")
    alerts = [text for key, text in bad.items() if key not in known_bad]
    return alerts, sorted(bad)


def our_test_dirs(plugins, plugins_dir):
    """Включённые плагины, установленные из нашей папки, у которых есть npm test и node_modules."""
    root = Path(plugins_dir).resolve()
    dirs = []
    for p in plugins:
        source = str(p.get("source") or "")
        if not p.get("enabled") or not source.startswith("path:"):
            continue
        path = Path(source[len("path:"):]).resolve()
        if path == root or root not in path.parents:
            continue
        try:
            scripts = json.loads((path / "package.json").read_text()).get("scripts") or {}
        except (OSError, ValueError):
            continue
        if scripts.get("test") and (path / "node_modules").is_dir():
            dirs.append((p.get("id"), path))
    return sorted(dirs, key=lambda item: str(item[0]))


def summarize_test_output(raw, limit=160):
    """Из вывода тестов — без цветов: строки FAIL и итог «Tests …»; иначе последние слова."""
    lines = [" ".join(ANSI.sub("", line).split()) for line in raw.splitlines()]
    picked = [line for line in lines if line.startswith(("FAIL", "Tests ", "Error:", "AssertionError"))]
    text = "; ".join(dict.fromkeys(picked)) if picked else " ".join(" ".join(lines).split()[-12:])
    return redact(text)[:limit]


def test_alert(result):
    """Строка про упавшие тесты; отдельно — когда тесты даже не запустились (нет vitest и т. п.)."""
    tail = result.get("tail") or ""
    if "not found" in tail or "Cannot find module" in tail:
        return f"тесты {result['plugin']} не запускаются — нет зависимостей (npm install --include=dev)"
    return f"тесты {result['plugin']} упали" + (f": {tail}" if tail else "")


def watch_error_alert(errors, last_error):
    """Сбой самого сторожа: пуш один раз, пока текст ошибки не сменится. Возвращает (alert|None, last')."""
    if not errors:
        return None, None
    text = redact("; ".join(errors))[:120]
    if text == last_error:
        return None, last_error
    return f"сторож не смог проверить: {text}", text


def compose_push(alerts, update_line=None):
    """Заголовок и текст пуша в лимитах push-notifications (80 / 180 символов)."""
    if update_line is None and not alerts:
        return None
    title = update_line or ("bb: сбой" if len(alerts) == 1 else f"bb: сбоев — {len(alerts)}")
    parts = []
    for index, text in enumerate(alerts):
        rest = len(alerts) - index - 1
        reserve = len(f"; ещё {rest}") if rest else 0
        if len("; ".join([*parts, text])) + reserve > BODY_MAX:
            break
        parts.append(text)
    body = "; ".join(parts)
    hidden = len(alerts) - len(parts)
    if hidden and not parts:  # первый сбой сам длиннее лимита — режем его
        body, hidden = alerts[0][: BODY_MAX - 16].rstrip() + "…", hidden - 1
    if hidden:
        body += f"; ещё {hidden}"
    return title[:TITLE_MAX], (body or "Плагины в порядке.")[:BODY_MAX]


# ---------- ввод-вывод ----------

def bb_bin():
    return os.environ.get("BB_CLI") or shutil.which("bb") or FALLBACK_BB


def bb_json(*args, timeout=90):
    out = subprocess.run([bb_bin(), *args, "--json"], capture_output=True, text=True, timeout=timeout)
    if out.returncode != 0:
        raise RuntimeError(f"bb {' '.join(args)}: exit {out.returncode}: {(out.stderr or out.stdout)[:200]}")
    return json.loads(out.stdout)


def bb_version():
    try:
        out = subprocess.run([bb_bin(), "--version"], capture_output=True, text=True, timeout=30)
    except (OSError, subprocess.TimeoutExpired):
        return None
    return out.stdout.strip() or None


def list_automations():
    projects = bb_json("project", "list", "--include-personal")
    result = []
    for project in projects:
        data = bb_json("automation", "list", "--project", project["id"])
        result.extend(data if isinstance(data, list) else data.get("automations", []))
    return result


def list_plugins():
    data = bb_json("plugin", "list")
    return data["plugins"] if isinstance(data, dict) else data


def run_one_test(path, timeout):
    """npm test в своей группе процессов: по тайм-ауту убиваем и vitest-потомков."""
    env = {**os.environ, "NO_COLOR": "1", "FORCE_COLOR": "0"}
    env.pop("CI", None)
    try:
        proc = subprocess.Popen(["npm", "test", "--silent"], cwd=path, stdout=subprocess.PIPE,
                                stderr=subprocess.STDOUT, text=True, env=env, start_new_session=True)
    except OSError as e:
        return False, f"npm не запустился: {type(e).__name__}"
    try:
        output, _ = proc.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        os.killpg(proc.pid, signal.SIGKILL)
        proc.communicate()
        return False, f"тесты дольше {int(timeout)} с"
    return proc.returncode == 0, "" if proc.returncode == 0 else summarize_test_output(output)


def run_tests(dirs):
    results, deadline = [], time.monotonic() + TESTS_BUDGET_S
    for plugin_id, path in dirs:
        left = deadline - time.monotonic()
        if left < 10:
            results.append({"plugin": plugin_id, "ok": False, "seconds": 0, "tail": "не успели: кончилось время на тесты"})
            continue
        started = time.monotonic()
        ok, tail = run_one_test(path, min(PLUGIN_TEST_TIMEOUT_S, left))
        results.append({"plugin": plugin_id, "ok": ok, "seconds": round(time.monotonic() - started, 1), "tail": tail})
    return results


def send_push(title, body):
    try:
        out = subprocess.run([bb_bin(), "push-notifications", "send", "--title", title, "--body", body, "--json"],
                             capture_output=True, text=True, timeout=60)
    except (OSError, subprocess.TimeoutExpired) as e:
        return False, type(e).__name__
    return out.returncode == 0, (out.stdout or out.stderr).strip()[:300]


def load_state(path):
    try:
        data = json.loads(path.read_text())
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def save_state(path, state):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(state, ensure_ascii=False, indent=1))
    tmp.replace(path)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--dry-run", action="store_true", help="печатать пуш вместо отправки, состояние не менять")
    parser.add_argument("--test-plugins", action="store_true", help="прогнать тесты плагинов без обновления bb")
    args = parser.parse_args(argv)

    state_path = STATE_DIR / "state.json"
    original = load_state(state_path)
    state = json.loads(json.dumps(original))
    first_run = is_first_run(state)
    now_ms = int(time.time() * 1000)
    record = {"at": now_ms, "first_run": first_run, "errors": []}

    alerts = []
    try:
        found, seen = automation_alerts(list_automations(), state.get("seen", {}), now_ms, first_run)
        alerts += found
        state["seen"] = seen
    except Exception as e:  # сторож не должен падать из-за одного источника
        record["errors"].append(f"automations: {type(e).__name__}: {e}"[:200])

    plugins = None
    try:
        plugins = list_plugins()
        found, bad = plugin_alerts(plugins, set(state.get("plugin_bad", [])))
        alerts += found
        state["plugin_bad"] = bad
    except Exception as e:
        record["errors"].append(f"plugins: {type(e).__name__}: {e}"[:200])

    version = bb_version()
    previous = state.get("bb_version")
    record["bb_version"] = version
    update_line = None
    changed = bool(version and previous and version != previous)
    if (changed or args.test_plugins) and version and plugins is not None:
        results = run_tests(our_test_dirs(plugins, PLUGINS_DIR))
        record["tests"] = results
        failed = [r for r in results if not r["ok"]]
        alerts += [test_alert(r) for r in failed]
        head = f"bb {previous} → {version}" if changed else f"bb {version}"
        update_line = f"{head}: тесты {len(results) - len(failed)}/{len(results)} ок"
    if version and not (changed and plugins is None):  # без списка плагинов проверку обновления откладываем
        state["bb_version"] = version

    error_alert, state["watch_error"] = watch_error_alert(record["errors"], state.get("watch_error"))
    if error_alert:
        alerts.append(error_alert)
    push = compose_push(alerts, update_line)
    record["alerts"] = alerts
    if push:
        if args.dry_run:
            print(f"[dry-run] {push[0]}\n{push[1]}")
            record["push"] = "dry-run"
        else:
            ok, detail = send_push(*push)
            record["push"] = "sent" if ok else f"failed: {detail}"
            if not ok:
                print(f"bb_watch: пуш не ушёл: {detail}", file=sys.stderr)
                state = original  # ничего не помечаем сообщённым — следующий запуск повторит
    else:
        print("bb_watch: сообщать нечего")

    if args.dry_run:
        print(json.dumps(record, ensure_ascii=False)[:1500])
        return 0
    if state:
        save_state(state_path, state)
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    with open(STATE_DIR / "log.jsonl", "a") as log:
        log.write(json.dumps(record, ensure_ascii=False) + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
