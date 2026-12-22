#!/usr/bin/env python3
"""turn-reminder — хук UserPromptSubmit для Codex и Gemini (Antigravity): короткое напоминание
правил ответа к каждому сообщению пользователя.

Зачем: правила из системного промпта (например, общий блок в `~/.bb/AGENTS.md`) к середине длинного
треда тонут. На реальных тредах Gemini писал статусы по-английски, давал ссылки `file://`
и заканчивал ход кнопками выбора, а Codex раздувал ответы до многих тысяч знаков и нескольких
карточек подряд. Напоминание рядом с последним сообщением держится лучше.

Вход: JSON хука на stdin. Выход: {"hookSpecificOutput": {"hookEventName": "UserPromptSubmit",
"additionalContext": "..."}}. Код выхода всегда 0; любая ошибка — молча ничего.
Кто вызвал, определяется по родительским процессам (Linux, `/proc`): обёртка Antigravity
(`agy_acp_server`) — полное напоминание, иначе (Codex) — только про объём и вопросы.
Выключатели: env TURN_REMINDER=0 или файл-флаг рядом со скриптом `turn_reminder.off`.
"""
from __future__ import annotations

import json
import os
import sys
from pathlib import Path

COMMON = (
    "Ответ — суть первой строкой, по умолчанию до ~15 строк и не больше двух карточек ui/схем; "
    "подробности — в файл со ссылкой. Шаг внутри поручения делай сам: не заканчивай ход вопросом "
    "или кнопками выбора, если ответ очевиден."
)
GEMINI_EXTRA = (
    "Пиши пользователю по-русски, и промежуточные статусы тоже. "
    "Файлы — ссылкой [имя](/абсолютный/путь), без file://. "
)
HEADER = "Напоминание харнесса (не пересказывай его пользователю): "


def caller_is_gemini(max_depth: int = 4) -> bool:
    pid = os.getppid()
    for _ in range(max_depth):
        if pid <= 1:
            return False
        try:
            cmd = Path(f"/proc/{pid}/cmdline").read_bytes().replace(b"\0", b" ").decode("utf-8", "ignore")
            stat = Path(f"/proc/{pid}/stat").read_text()
        except OSError:
            return False
        if "agy_acp_server" in cmd or "antigravity" in cmd:
            return True
        if "codex" in cmd:
            return False
        try:
            pid = int(stat.rsplit(")", 1)[1].split()[1])
        except (IndexError, ValueError):
            return False
    return False


def main() -> None:
    if os.environ.get("TURN_REMINDER") == "0" or (Path(__file__).with_name("turn_reminder.off")).exists():
        return
    try:
        data = json.loads(sys.stdin.read() or "{}")
    except ValueError:
        return
    prompt = data.get("prompt") if isinstance(data, dict) else None
    if not isinstance(prompt, str) or not prompt.strip():
        return
    text = HEADER + (GEMINI_EXTRA if caller_is_gemini() else "") + COMMON
    sys.stdout.write(json.dumps({"hookSpecificOutput": {"hookEventName": "UserPromptSubmit",
                                                        "additionalContext": text}}, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except Exception:  # noqa: BLE001 — a hook must never break the prompt
        pass
    sys.exit(0)
