"""Локальный сервис распознавания речи для голосового ввода bb.

faster-whisper large-v3-turbo на CPU, язык жёстко русский (без автоопределения,
из-за которого bb cloud превращал русскую речь в исландский/хорватский).

POST /transcribe  — тело: аудио (webm/ogg/wav/m4a…), ответ: {"text": ..., ...}
GET  /health      — {"ready": true/false, ...}

Журнал попыток — JSONL без текста речи: время, длительность аудио, время
распознавания, число символов, статус, ошибка.
"""

from __future__ import annotations

import json
import os
import re
import select
import socket
import tempfile
import threading
import time
import zlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import ctranslate2
import numpy as np
from faster_whisper import WhisperModel
from faster_whisper.audio import decode_audio
from faster_whisper.vad import VadOptions, collect_chunks, get_speech_timestamps

HOST = os.environ.get("VOICE_RU_HOST", "127.0.0.1")
PORT = int(os.environ.get("VOICE_RU_PORT", "8791"))
MODEL_NAME = os.environ.get("VOICE_RU_MODEL", "mobiuslabsgmbh/faster-whisper-large-v3-turbo")
LANGUAGE = os.environ.get("VOICE_RU_LANGUAGE", "ru")
THREADS = int(os.environ.get("VOICE_RU_THREADS", str(os.cpu_count() or 4)))


def default_log_path(env=os.environ) -> str:
    """Журнал по умолчанию — в папке состояния пользователя (XDG), не в /var/log."""
    state = env.get("XDG_STATE_HOME") or os.path.join(os.path.expanduser("~"), ".local", "state")
    return os.path.join(state, "bb-voice-ru", "log.jsonl")


LOG_PATH = os.environ.get("VOICE_RU_LOG") or default_log_path()
MAX_BYTES = 25 * 1024 * 1024

# Фразы, которые Whisper выдумывает на тишине и шуме (выучены из субтитров).
# Отбрасываем, только если вся расшифровка состоит из такой фразы.
HALLUCINATIONS = [
    r"продолжение следует",
    r"субтитры (сделал|создавал|делал) \S+",
    r"редактор субтитров \S+(\s+корректор \S+)?",
    r"спасибо за просмотр",
    r"подписывайтесь на канал",
    r"thank you",
    r"thanks for watching",
]
_HALLUCINATION_RE = re.compile(
    r"^\W*(?:" + "|".join(HALLUCINATIONS) + r")\W*$", re.IGNORECASE
)

_model: WhisperModel | None = None
_model_error: str | None = None
_ready = threading.Event()  # модель загружена и прогрета
_lock = threading.Lock()
_log_lock = threading.Lock()


def log_event(**fields) -> None:
    fields["ts"] = time.strftime("%Y-%m-%dT%H:%M:%S%z")
    line = json.dumps(fields, ensure_ascii=False)
    with _log_lock:
        os.makedirs(os.path.dirname(LOG_PATH) or ".", exist_ok=True)
        fd = os.open(LOG_PATH, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
        with os.fdopen(fd, "a", encoding="utf-8") as f:
            f.write(line + "\n")


def load_model() -> None:
    global _model, _model_error
    started = time.time()
    try:
        _model = WhisperModel(MODEL_NAME, device="cpu", compute_type="int8", cpu_threads=THREADS)
        # Прогрев, чтобы первая настоящая запись не ждала инициализации.
        list(_model.transcribe(np.zeros(16000, dtype=np.float32), language=LANGUAGE)[0])
        _fast_pass(np.zeros(16000, dtype=np.float32))
        _ready.set()
        log_event(event="load", model=MODEL_NAME, status="ok", duration_s=round(time.time() - started, 2))
    except Exception as exc:  # noqa: BLE001
        _model_error = f"{type(exc).__name__}: {exc}"
        log_event(event="load", model=MODEL_NAME, status="error", error=_model_error)
        os._exit(1)  # пусть systemd перезапустит, а не висит вечный 503


def clean(text: str) -> str:
    text = re.sub(r"\s+", " ", text).strip()
    if _HALLUCINATION_RE.match(text):
        return ""
    return text


SAMPLE_RATE = 16000


class ClientGone(Exception):
    """bb закрыл соединение — дальше считать незачем."""
CHUNK_MAX_S = float(os.environ.get("VOICE_RU_CHUNK_MAX_S", "20"))  # длинная речь режется по паузам на куски не длиннее
FAST_PAD_FRAMES = 500  # запас окна энкодера сверх длины куска (кадр = 10 мс)
LOGPROB_THRESHOLD = float(os.environ.get("VOICE_RU_LOGPROB_THRESHOLD", "-0.8"))
# Примерная цена перепроверки полным окном; на 6 ядрах без GPU ~15 с. На быстром CPU можно уменьшить.
FULL_PASS_COST_S = float(os.environ.get("VOICE_RU_FULL_PASS_COST_S", "15"))
# bb обрывает ожидание через 70 с; после бюджета отдаём то, что успели.
DEADLINE_S = float(os.environ.get("VOICE_RU_DEADLINE_S", "55"))
TRUNCATED_MARK = " [дальше не успел распознать]"


def _decode(chunk: np.ndarray, full_window: bool = False) -> tuple[str, float]:
    """Один проход Whisper по куску до 30 с, без температурной лестницы.

    По умолчанию энкодер работает на окне под длину куска вместо 30 с —
    в 3–4 раза быстрее на CPU (тот же приём, что audio_ctx в whisper.cpp).
    full_window=True — классическое окно 30 с: медленнее, но устойчивее к шуму.
    Возвращает текст и среднюю лог-вероятность токена (уверенность модели).
    """
    feats = _model.feature_extractor(chunk)
    n = feats.shape[-1]
    frames = 3000 if full_window else min(3000, ((n + FAST_PAD_FRAMES + 99) // 100) * 100)
    x = np.zeros((feats.shape[0], frames), dtype=np.float32)
    x[:, : min(n, frames)] = feats[:, :frames]
    tok = _model.hf_tokenizer
    prompt = [tok.token_to_id(t) for t in ("<|startoftranscript|>", f"<|{LANGUAGE}|>", "<|transcribe|>", "<|notimestamps|>")]
    eot = tok.token_to_id("<|endoftext|>")
    enc = _model.model.encode(ctranslate2.StorageView.from_array(x[None]), to_cpu=False)
    res = _model.model.generate(enc, [prompt], beam_size=1, max_length=224, return_scores=True)[0]
    ids = [i for i in res.sequences_ids[0] if i < eot]
    # CT2 возвращает сумму лог-вероятностей, уже делённую на длину (length_penalty=1);
    # приводим к avg_logprob faster-whisper: cum / (n + 1).
    return tok.decode(ids).strip(), res.scores[0] * len(ids) / (len(ids) + 1)


def _fast_pass(chunk: np.ndarray) -> tuple[str, float]:
    return _decode(chunk)


def _suspicious(text: str, speech_s: float, avg_logprob: float) -> str | None:
    """Признаки того, что быстрый проход нагаллюцинировал (выверено на тестовых записях)."""
    if avg_logprob < LOGPROB_THRESHOLD:
        return "low_logprob"
    if speech_s >= 2.0 and len(text) / speech_s < 5.0:  # обычная речь ~10–15 символов в секунду
        return "too_short"
    data = text.encode("utf-8")
    if len(data) > 40 and len(data) / len(zlib.compress(data)) > 2.4:
        return "repetitive"
    letters = [c for c in text if c.isalpha()]
    if len(letters) > 20 and sum(c.isupper() for c in letters) / len(letters) > 0.5:
        return "all_caps"
    return None


def transcribe_file(path: str, started: float, client_gone=lambda: False) -> dict:
    """Тишина вырезается, речь режется по паузам на куски до CHUNK_MAX_S.

    Каждый кусок — быстрый проход; при признаках галлюцинации и если есть
    время — перепроверка полным окном. Вышли за бюджет — отдаём распознанное
    с пометкой, а не ошибку.
    """
    assert _model is not None
    audio = decode_audio(path, sampling_rate=SAMPLE_RATE)
    audio_s = len(audio) / SAMPLE_RATE
    stamps = get_speech_timestamps(
        audio, VadOptions(min_silence_duration_ms=700, speech_pad_ms=300, max_speech_duration_s=CHUNK_MAX_S)
    )
    meta: dict = {"audio_s": audio_s, "speech_s": sum(s["end"] - s["start"] for s in stamps) / SAMPLE_RATE}
    if not stamps:
        return {"text": "", **meta, "mode": "silence"}
    chunks, _ = collect_chunks(audio, stamps, sampling_rate=SAMPLE_RATE, max_duration=CHUNK_MAX_S)
    texts: list[str] = []
    fallbacks: list[str] = []
    truncated = False
    for chunk in chunks:
        if not len(chunk):
            continue
        if time.time() - started > DEADLINE_S:
            truncated = True
            break
        if client_gone():
            raise ClientGone()
        chunk_s = len(chunk) / SAMPLE_RATE
        text, avg_logprob = _decode(chunk)
        reason = _suspicious(text, chunk_s, avg_logprob)
        if reason is not None and time.time() - started + FULL_PASS_COST_S < DEADLINE_S:
            fallbacks.append(reason)
            text, _ = _decode(chunk, full_window=True)
        texts.append(clean(text))
    text = clean(" ".join(t for t in texts if t))
    if truncated:
        text += TRUNCATED_MARK
    meta.update(mode="fast+full" if fallbacks else "fast", chunks=len(chunks), done_chunks=len(texts))
    if fallbacks:
        meta["fallback"] = ",".join(fallbacks)
    return {"text": text.strip(), **meta}


class Handler(BaseHTTPRequestHandler):
    server_version = "bb-voice-ru/1"

    def log_message(self, format, *args):  # noqa: A002 — тихий http-лог, свой JSONL ниже
        return

    def _json(self, status: int, body: dict) -> None:
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("content-type", "application/json; charset=utf-8")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):  # noqa: N802
        if self.path.split("?")[0] != "/health":
            return self._json(404, {"error": "not found"})
        if _ready.is_set():
            return self._json(200, {"ready": True, "model": MODEL_NAME, "language": LANGUAGE})
        return self._json(503, {"ready": False, "error": _model_error or "model is loading"})

    def _client_gone(self) -> bool:
        """Тело уже прочитано, поэтому EOF на сокете = клиент закрыл соединение."""
        try:
            ready, _, _ = select.select([self.connection], [], [], 0)
            return bool(ready) and self.connection.recv(1, socket.MSG_PEEK | socket.MSG_DONTWAIT) == b""
        except (BlockingIOError, InterruptedError):
            return False
        except OSError:
            return True

    def _send(self, http_status: int, body: dict, **log) -> None:
        try:
            self._json(http_status, body)
        except ConnectionError:
            log["status"] = "client_gone"
        log_event(event="transcribe", model=MODEL_NAME, **log)

    def do_POST(self):  # noqa: N802
        if self.path.split("?")[0] != "/transcribe":
            return self._json(404, {"error": "not found"})
        started = time.time()
        ctype = self.headers.get("content-type", "")
        try:
            length = int(self.headers.get("content-length") or 0)
        except ValueError:
            length = -1
        if length <= 0 or length > MAX_BYTES:
            self.close_connection = True
            return self._send(400, {"error": f"audio size must be 1..{MAX_BYTES} bytes"},
                              status="rejected", bytes=length, error="bad size")
        audio = self.rfile.read(length)
        if not _ready.is_set():
            return self._send(503, {"error": _model_error or "model is loading"},
                              status="not_ready", bytes=length, error=_model_error)
        tmp = tempfile.NamedTemporaryFile(prefix="bb-voice-", suffix=".audio", delete=False)
        base = {"bytes": length, "content_type": ctype}
        try:
            tmp.write(audio)
            tmp.close()
            with _lock:
                queue_s = time.time() - started
                if self._client_gone():
                    raise ClientGone()
                if queue_s > DEADLINE_S - FULL_PASS_COST_S:
                    return self._send(503, {"error": "распознавание занято предыдущей записью, повторите"},
                                      status="busy", queue_s=round(queue_s, 2), **base)
                result = transcribe_file(tmp.name, started, self._client_gone)
            elapsed = time.time() - started
            text = result.pop("text")
            meta = {k: (round(v, 2) if isinstance(v, float) else v) for k, v in result.items()}
            return self._send(200, {"text": text, "elapsed_s": round(elapsed, 2), **meta},
                              status="ok", queue_s=round(queue_s, 2), elapsed_s=round(elapsed, 2),
                              chars=len(text), **meta, **base)
        except ClientGone:
            log_event(event="transcribe", model=MODEL_NAME, status="client_gone",
                      elapsed_s=round(time.time() - started, 2), **base)
        except Exception as exc:  # noqa: BLE001
            err = f"{type(exc).__name__}: {exc}"[:500]
            return self._send(500, {"error": err}, status="error",
                              elapsed_s=round(time.time() - started, 2), error=err, **base)
        finally:
            try:
                os.unlink(tmp.name)
            except OSError:
                pass


def main() -> None:
    threading.Thread(target=load_model, daemon=True).start()
    httpd = ThreadingHTTPServer((HOST, PORT), Handler)
    httpd.daemon_threads = True
    httpd.serve_forever()


if __name__ == "__main__":
    main()
