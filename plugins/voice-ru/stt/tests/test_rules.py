import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import server  # noqa: E402


def test_clean_drops_whole_hallucinations():
    for phrase in ["Продолжение следует...", "Спасибо за просмотр!", "Thank you.",
                   "Субтитры сделал SubMaster", "Редактор субтитров А.Иванова Корректор Б.Петрова",
                   "Подписывайтесь на канал!"]:
        assert server.clean(phrase) == "", phrase


def test_clean_keeps_real_speech_with_same_words():
    for text in ["Продолжение следует обсудить завтра с командой",
                 "Корректор опять пропустил ошибку, поправь",
                 "Подписывайтесь на канал, там будет разбор"]:
        assert server.clean(text) == text
    assert server.clean("  Привет,\n  как дела?  ") == "Привет, как дела?"


def test_suspicious_accepts_normal_dictation():
    # Значения avg_logprob — замеры быстрого прохода на чистой речи (−0.15…−0.46).
    text = "Привет, Алекс. Сегодня созвон в 5 вечера, а отчёт уже готов на 3 листа."
    assert server._suspicious(text, 6.0, -0.15) is None
    assert server._suspicious("Ну ладно. Список готов, просто осталось проверить ссылки.", 5.7, -0.46) is None
    assert server._suspicious("Да.", 0.6, -0.3) is None  # короткий ответ — не повод для отката
    assert server._suspicious("Глянь PR в API, там JSON и HTTP ломаются", 4.0, -0.3) is None  # аббревиатуры


def test_suspicious_flags_hallucination_patterns():
    assert server._suspicious("Возвращение к морю", 8.0, -0.3) == "too_short"
    assert server._suspicious("Возьмите, что все были в ТКБ, не принято с ровного", 4.0, -1.27) == "low_logprob"
    assert server._suspicious("я не знаю, " * 20, 10.0, -0.2) == "repetitive"
    assert server._suspicious("УЗНАЕМ ЧТО ВСЕ ГОВОРЯТ В ТКБ НИКО ПОРТИНЯ СЛАДНОГО", 4.0, -0.2) == "all_caps"


def test_default_log_path_follows_xdg_state_home():
    assert server.default_log_path({"XDG_STATE_HOME": "/tmp/state"}) == "/tmp/state/bb-voice-ru/log.jsonl"
    assert server.default_log_path({}).endswith("/.local/state/bb-voice-ru/log.jsonl")
