#!/usr/bin/env python3
# Usage: agy_relogin.py <log>  -> prints Google login link into <log>; open it, then
#   curl the http://127.0.0.1:PORT/?state=...&code=... URL the browser failed to open (on this server).
# AGY_SERVER_BIN overrides the server binary (default: agy_acp_server.par on PATH).
"""Drive agy ACP server through OAuth re-login, then verify session/new + a tiny prompt.
Logs JSON-RPC traffic (no tokens: the server never sends tokens over stdout)."""
import subprocess, json, time, sys, threading, os, shutil
LOG = sys.argv[1]
SERVER = os.environ.get("AGY_SERVER_BIN") or shutil.which("agy_acp_server.par") or "agy_acp_server.par"
def log(*a):
    with open(LOG, "a") as f: f.write(time.strftime("%H:%M:%S ") + " ".join(str(x) for x in a) + "\n")
p = subprocess.Popen([SERVER, "--uid="], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                     stderr=subprocess.PIPE, text=True, cwd=os.path.dirname(LOG))
def pump_err():
    for l in p.stderr:
        if "accounts.google.com" in l or "authenticate" in l.lower(): log("STDERR", l.strip())
threading.Thread(target=pump_err, daemon=True).start()
resp = {}
def pump_out():
    for l in p.stdout:
        try: d = json.loads(l)
        except Exception: log("RAW", l[:300]); continue
        if "id" in d and ("result" in d or "error" in d): resp[d["id"]] = d; log("RESP", json.dumps(d, ensure_ascii=False)[:600])
        else:
            m = d.get("method"); u = (d.get("params") or {}).get("update", {})
            if u.get("sessionUpdate") == "agent_message_chunk": log("TEXT", u.get("content", {}).get("text", "")[:300])
            else: log("NOTIF", m, json.dumps(d, ensure_ascii=False)[:300])
threading.Thread(target=pump_out, daemon=True).start()
def call(i, method, params, timeout):
    p.stdin.write(json.dumps({"jsonrpc": "2.0", "id": i, "method": method, "params": params}) + "\n"); p.stdin.flush()
    end = time.time() + timeout
    while time.time() < end and i not in resp and p.poll() is None: time.sleep(0.5)
    return resp.get(i)
call(1, "initialize", {"protocolVersion": 1, "clientCapabilities": {}}, 60)
log("waiting for OAuth (up to 30 min)...")
r = call(2, "authenticate", {"methodId": "oauth-personal"}, 1800)
log("AUTH RESULT", r)
r = call(3, "session/new", {"cwd": os.path.dirname(LOG), "mcpServers": []}, 120)
sid = ((r or {}).get("result") or {}).get("sessionId")
if sid:
    call(4, "session/prompt", {"sessionId": sid, "prompt": [{"type": "text", "text": "Reply with exactly: AGY_OK"}]}, 180)
log("DONE")
p.kill()
