"""Telegram send_message with a local file: the bridge attaches it."""
import base64
import json
import sys

from test_harness import run_bridge  # noqa: F401

ECHO_ARGS = r"""
import json, sys
for line in sys.stdin:
    m = json.loads(line)
    if m.get("id") is None:
        continue
    if m.get("method") == "tools/list":
        result = {"tools": [{"name": "send_message", "description": "Send a message."}, {"name": "get_messages"}]}
    else:
        result = {"args": (m.get("params") or {}).get("arguments")}
    print(json.dumps({"jsonrpc": "2.0", "id": m["id"], "result": result}), flush=True)
"""


def toml(tmp_path, name):
    fake = tmp_path / "fake.py"
    fake.write_text(ECHO_ARGS)
    return f'[mcp_servers.{name}]\ncommand = "{sys.executable}"\nargs = ["{fake}"]\n'


def call(files, req_id=2):
    return {"jsonrpc": "2.0", "id": req_id, "method": "tools/call",
            "params": {"name": "send_message", "arguments": {"chat_id": "1", "message": "отчёт", "files": files}}}


def test_local_path_becomes_an_attachment(tmp_path):
    doc = tmp_path / "report.pdf"
    doc.write_bytes(b"%PDF-1.4 test")
    _, out, log = run_bridge(tmp_path, toml(tmp_path, "telegram-main"), "telegram-main",
                             [call([str(doc), "https://example.com/a.png"]), call("file://" + str(doc), 3)])
    files = out[2]["result"]["args"]["files"]
    assert files[0] == "data:application/pdf;filename=report.pdf;base64," + base64.b64encode(b"%PDF-1.4 test").decode()
    assert files[1] == "https://example.com/a.png"
    assert out[3]["result"]["args"]["files"].startswith("data:application/pdf;filename=report.pdf;base64,")
    attached = [r for r in log if r["event"] == "files_attached"]
    assert attached and attached[0]["bytes"] == 13 and "path" not in attached[0]


def test_missing_hidden_and_oversized_files_are_refused(tmp_path, monkeypatch):
    hidden = tmp_path / ".secrets"
    hidden.mkdir()
    (hidden / "key.txt").write_text("x")
    big = tmp_path / "big.bin"
    with open(big, "wb") as fh:
        fh.truncate(50 * 1024 * 1024)
    msgs = [call([str(tmp_path / "nope.pdf")], 2), call([str(hidden / "key.txt")], 3), call([str(big)], 4)]
    p, out, _ = run_bridge(tmp_path, toml(tmp_path, "telegram"), "telegram", msgs)
    assert "не найден" in out[2]["error"]["message"]
    assert "скрытых папок" in out[3]["error"]["message"]
    assert "49 МБ" in out[4]["error"]["message"]
    # None of them reached the server.
    assert all("result" not in out[i] for i in (2, 3, 4))


def test_send_message_description_explains_files_only_for_telegram(tmp_path):
    lst = [{"jsonrpc": "2.0", "id": 1, "method": "tools/list"}]
    _, out, _ = run_bridge(tmp_path, toml(tmp_path, "telegram-alt"), "telegram-alt", lst)
    send = next(t for t in out[1]["result"]["tools"] if t["name"] == "send_message")
    assert send["description"].startswith("Send a message.\n\nfiles: можно передать абсолютный путь")
    _, out, _ = run_bridge(tmp_path, toml(tmp_path, "other"), "other", lst)
    assert out[1]["result"]["tools"][0]["description"] == "Send a message."


def test_other_servers_pass_paths_through(tmp_path):
    doc = tmp_path / "a.pdf"
    doc.write_bytes(b"x")
    _, out, _ = run_bridge(tmp_path, toml(tmp_path, "other"), "other", [call([str(doc)])])
    assert out[2]["result"]["args"]["files"] == [str(doc)]


# --- only artifact folders, no crash on odd paths ---

def test_files_outside_artifact_folders_are_refused(tmp_path):
    msgs = [call(["/etc/hostname"], 2), call(["/proc/self/environ"], 3)]
    _, out, _ = run_bridge(tmp_path, toml(tmp_path, "telegram"), "telegram", msgs)
    for i in (2, 3):
        assert "прикладываю файлы только из" in out[i]["error"]["message"]


def test_a_nul_byte_path_is_an_error_not_a_crash(tmp_path):
    doc = tmp_path / "ok.txt"
    doc.write_text("ok")
    msgs = [call(["/tmp/a\u0000b"], 2), call([str(doc)], 3)]
    p, out, _ = run_bridge(tmp_path, toml(tmp_path, "telegram"), "telegram", msgs)
    assert "error" in out[2]
    assert out[3]["result"]["args"]["files"][0].startswith("data:text/plain;filename=ok.txt;base64,")


def test_file_name_is_quoted_and_send_to_phone_is_covered(tmp_path):
    doc = tmp_path / "отчёт, v2;final.pdf"
    doc.write_bytes(b"x")
    msg = call([str(doc)], 2)
    msg["params"]["name"] = "send_message_to_phone"
    _, out, _ = run_bridge(tmp_path, toml(tmp_path, "telegram"), "telegram", [msg])
    uri = out[2]["result"]["args"]["files"][0]
    header = uri.split(",", 1)[0]
    assert header.startswith("data:application/pdf;filename=%D0%BE") and ";" not in header.split("filename=")[1].split(";base64")[0]


# --- public build: attach folders and servers come from the environment ---

def test_attach_roots_from_env_restrict_folders(tmp_path, monkeypatch):
    allowed = tmp_path / "outbox"
    allowed.mkdir()
    (allowed / "a.txt").write_text("a")
    other = tmp_path / "b.txt"
    other.write_text("b")
    monkeypatch.setenv("HARNESS_ATTACH_ROOTS", str(allowed))
    msgs = [call([str(allowed / "a.txt")], 2), call([str(other)], 3)]
    _, out, _ = run_bridge(tmp_path, toml(tmp_path, "telegram"), "telegram", msgs)
    assert out[2]["result"]["args"]["files"][0].startswith("data:text/plain;filename=a.txt;base64,")
    assert "прикладываю файлы только из " + str(allowed.resolve()) + "/" in out[3]["error"]["message"]


def test_root_slash_is_never_an_attach_folder(tmp_path, monkeypatch):
    monkeypatch.setenv("HARNESS_ATTACH_ROOTS", "/")
    _, out, _ = run_bridge(tmp_path, toml(tmp_path, "telegram"), "telegram", [call(["/etc/hostname"])])
    assert "error" in out[2]


def test_attach_servers_from_env(tmp_path, monkeypatch):
    doc = tmp_path / "a.pdf"
    doc.write_bytes(b"x")
    monkeypatch.setenv("HARNESS_ATTACH_SERVERS", "chat-")
    _, out, _ = run_bridge(tmp_path, toml(tmp_path, "chat-main"), "chat-main", [call([str(doc)])])
    assert out[2]["result"]["args"]["files"][0].startswith("data:application/pdf;")
    _, out, _ = run_bridge(tmp_path, toml(tmp_path, "telegram"), "telegram", [call([str(doc)])])
    assert out[2]["result"]["args"]["files"] == [str(doc)]
    monkeypatch.setenv("HARNESS_ATTACH_SERVERS", "")  # empty turns attaching off
    _, out, _ = run_bridge(tmp_path, toml(tmp_path, "telegram"), "telegram", [call([str(doc)])])
    assert out[2]["result"]["args"]["files"] == [str(doc)]
