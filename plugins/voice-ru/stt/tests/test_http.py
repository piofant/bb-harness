"""HTTP-обработчик без модели: transcribe_file подменён, сервер на свободном порту."""
import json
import sys
import threading
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import server  # noqa: E402


@pytest.fixture()
def http(tmp_path, monkeypatch):
    monkeypatch.setattr(server, "LOG_PATH", str(tmp_path / "logs" / "log.jsonl"))  # папки ещё нет: сервис создаёт её сам
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{httpd.server_address[1]}", tmp_path / "logs" / "log.jsonl"
    httpd.shutdown()
    server._ready.clear()


def post(url, body=b"audio"):
    req = urllib.request.Request(url + "/transcribe", data=body, headers={"content-type": "audio/webm"})
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            return r.status, json.load(r)
    except urllib.error.HTTPError as e:
        return e.code, json.load(e)


def log_lines(path):
    """Журнал пишется сразу после ответа — ждём строку до 2 с."""
    import time
    for _ in range(40):
        if path.exists() and path.read_text().strip():
            break
        time.sleep(0.05)
    return [json.loads(l) for l in path.read_text().splitlines()]


def test_ok_returns_text_and_logs_without_transcript(http, monkeypatch):
    url, log = http
    server._ready.set()
    monkeypatch.setattr(server, "transcribe_file", lambda path, started, gone: {
        "text": "Привет", "audio_s": 1.5, "speech_s": 1.2, "mode": "fast"})
    status, body = post(url)
    assert status == 200 and body["text"] == "Привет" and body["mode"] == "fast"
    entry = log_lines(log)[-1]
    assert entry["status"] == "ok" and entry["chars"] == 6 and "Привет" not in json.dumps(entry, ensure_ascii=False)


def test_not_ready_is_503(http):
    url, log = http
    status, body = post(url)
    assert status == 503 and "error" in body
    assert log_lines(log)[-1]["status"] == "not_ready"


def test_internal_error_is_500(http, monkeypatch):
    url, log = http
    server._ready.set()
    def boom(*_):
        raise RuntimeError("decode failed")
    monkeypatch.setattr(server, "transcribe_file", boom)
    status, body = post(url)
    assert status == 500 and "decode failed" in body["error"]
    assert log_lines(log)[-1]["status"] == "error"
