# bb-plugin-google-antigravity-acp

Google Antigravity as a first-class bb agent provider through Antigravity's
official **ACP** server (`agy_acp_server.par`).

> **Fork** of [rawizhere/bb-plugin-antigravity-acp](https://github.com/rawizhere/bb-plugin-antigravity-acp)
> v0.2.5 (MIT, © rawizhere). Added in this fork:
> - Antigravity quota (Gemini, 7-day and 5-hour windows) in bb's «Provider usage»
>   panel — from the Antigravity app, or, on headless hosts without it, from
>   Google using the ACP sign-in (`quota.ts`); a host with the ACP server but no
>   login shows «signed out» instead of dropping out of the panel;
> - Claude subscription limits for headless hosts, read from Anthropic
>   response headers (`claude-limits.ts`);
> - mid-turn steer: a message sent while Gemini works reaches it before its next
>   tool call or right after the turn;
> - an exhausted Gemini quota fails the turn, so a fallback plugin can continue
>   the chat on another provider; file links and English status lines are tidied;
>   reads are no longer shown as failed because of another step's error;
> - model discovery deletes the session it opens; optional tools to repair
>   stuck sessions and keep the ACP login alive (`tools/`).
>
> Install from this repo: `bb plugin install ./plugins/antigravity-acp --yes`.

Registers the `acp-antigravity` provider (family `acp`), exactly like bb's
builtin ACP agents:

- `server.ts` — `bb.providers.register` with the launch spec in
  `experimental_bridgeOptions.acpLaunchSpec`; plugin settings for install
  paths; the `bb google-antigravity-acp status` and
  `bb google-antigravity-acp install` commands.
- `host.ts` — re-exports the canonical ACP provider bridge
  (`@get-bb/plugin-sdk/provider-bridge/acp`, the same bridge the builtin
  `provider-acp` plugin uses) and implements the host RPC the install/status
  commands call, so installs run on the target machine, not on the bb server.
- `install.ts` — shared install logic: resolves the official distribution
  from the ACP registry (pinned to a commit SHA), downloads, safely extracts,
  and links the server binary, usage proxy wrapper, and sandbox helper onto PATH
  (no environment variables needed).
- `icons/google-antigravity.svg` — provider mark (path-shaped, theme-tinted).

## Install the plugin

```sh
bb plugin install .                  # from this directory
bb plugin reload google-antigravity-acp
```

## Install the server binary

```sh
bb google-antigravity-acp install
```

The command runs on the machine that will launch the agent (the current
thread's host, or `--machine <id-or-name>` to pick another enrolled machine):

- detects the platform/arch and takes the official zip URL for it from the
  ACP registry (`agentclientprotocol/registry` → `antigravity-acp`, pinned to
  `REGISTRY_COMMIT` in `install.ts`), falling back to a pinned copy embedded
  in the plugin;
- downloads and extracts into `~/.local/opt/agy-acp-server` (configurable via
  `--install-dir`, or the `installDir` plugin setting). Extraction never uses
  `tar` (bsdtar does not sanitize `../` zip entries); it uses `unzip` or a
  validated `python3` zipfile extraction, and PowerShell's `Expand-Archive`
  on Windows;
- symlinks the raw binary `agy_acp_server_raw.par` and sandbox helper `localharness_external`
  into `~/.local/bin` (configurable via `--bin-dir` / `binDir`), and installs the
  lightweight ACP context usage proxy wrapper as `agy_acp_server.par`; on Windows it
  copies them and only appends the dir to the user PATH when you pass
  `--update-path` (setx permanently edits `HKCU\Environment` — opt in
  explicitly, and be aware of its 1024-character truncation limit);
- makes the binaries executable and records the install in a manifest.

Install once per machine that should run Antigravity threads. The provider
only appears on a machine where the health probe finds `agy_acp_server.par`
on PATH; the ACP server finds the sandbox helper on PATH too (the install
links both into `binDir`), so no per-machine environment variables are
needed.

```sh
bb google-antigravity-acp install --machine macbook        # this machine
bb google-antigravity-acp install --machine other-host     # another enrolled machine
```

The machine's daemon shell must have `binDir` on PATH. The command warns
when it is not; pick a dir that is (e.g. `/usr/local/bin`) with `--bin-dir`.

Useful flags:

```sh
bb google-antigravity-acp install --machine macbook        # install on a specific machine
bb google-antigravity-acp install --force                  # re-download even if already installed
bb google-antigravity-acp install --from ./agy-acp.zip     # explicit source (URL or local file)
bb google-antigravity-acp install --update-path            # also append binDir to the user PATH (Windows)
bb google-antigravity-acp install --json                   # machine-readable output
```

`~/.local/bin` must be on the machine's PATH for the provider health probe to
find the server. The command warns when it is not.

## Verify

```sh
bb google-antigravity-acp status        # where the server is, per machine
bb provider list                        # acp-antigravity appears (visibility: installed)
bb provider models acp-antigravity
bb thread spawn --provider acp-antigravity --prompt 'hi'
```

## Model and reasoning selection

Antigravity exposes effort variants as separate models (`... Low`, `... Medium`,
and `... High`). Select the desired variant in the model picker. BB reasoning
remains `Medium` because Antigravity's ACP server manages it internally; Fast
mode is unavailable.

## Context window usage reporting

Google's official `agy_acp_server.par` tracks exact token usage inside its local conversation database (`~/.gemini/antigravity-acp/conversations/<sessionId>.db`), but omits emitting `usage_update` over the ACP stdio bridge.

The POSIX install renders a lightweight transparent proxy wrapper as `agy_acp_server.par`, pinning the verified Node interpreter and installed real-binary path while keeping the official raw binary intact (`agy_acp_server_raw.par`). Installation verifies an ACP `initialize` handshake before succeeding. Windows currently runs the raw binary without context usage injection. The POSIX wrapper reads token usage metadata in real time from the session database and injects standard ACP `session/update` (`usage_update`) events with `used` and `size` before turn completion.

This enables BB's native context window tracking and context meter plugins (such as `context-meter`) to display live token usage for Antigravity threads.

## Shared prompt hooks

The POSIX wrapper also runs command hooks from
`<GEMINI_HOME>/config/prompt_hooks.json` before `session/prompt` (`GEMINI_HOME`
defaults to `~/.gemini`). The [shared harness](../../harness/README.md) syncs
Codex `UserPromptSubmit` hooks into this file. Antigravity's own hook context
insertion was ignored by its ACP SDK in the tested version; the wrapper adds
`hookSpecificOutput.additionalContext` as a separate
`<hook_context source="UserPromptSubmit">` block.

Hooks receive JSON on stdin with `hook_event_name`, the prompt text without
bb's leading system instructions, `session_id` and `cwd`. All hooks share a
five-second budget and their combined context is capped at 10,000 characters.
Empty, failed or malformed hook output leaves the original prompt unchanged.
The wrapper accepts valid output from a successful hook even if a background
child keeps stdout open until the timeout. Hooks run synchronously, so they
can delay forwarding for the duration of the budget; background descendants
are not guaranteed to be terminated. Use short commands without background
jobs. This is context injection, not an approval hook: hook output does not
block a prompt or authorize tools.

The hooks file grants command execution with the wrapper's user permissions.
Treat it as trusted configuration, just like MCP server commands. Reinstall
the ACP server wrapper after updating this plugin to enable the hooks; a
plugin reload alone does not replace an already installed wrapper. Windows
currently launches the raw binary and does not run these prompt hooks.

## Mid-turn steer

A message sent to a busy Antigravity thread (bb `turn/steer`) is queued per
session in `<GEMINI_HOME>/config/bb-steer-queue/` (`steer-queue.ts`,
`steer-bridge.ts`). Antigravity's ACP server has no steer method, so it is
delivered in two ways:

- before the next tool call: a `PreToolUse` hook (`agy-steer-hook.mjs`, merged
  into `<GEMINI_HOME>/config/hooks.json` on install and on first `initialize`)
  denies that call with the queued text as the reason, and Gemini reads it;
- if the turn ends with no tool call, the wrapper sends the queued text as a
  follow-up `session/prompt` within the same bb turn (at most 20 in a row;
  never after `/compact`).

bb gets an honest answer: steer is accepted only during an active turn,
otherwise it fails with «no active turn». `session/cancel` drops the queue;
stale queue files are pruned after a day. Reinstall the server wrapper after
updating the plugin to enable the hook and the follow-up.

## Message text clean-up (POSIX wrapper)

The wrapper also tidies the agent's message text before bb shows it (tests:
`test/file-links.test.mjs`, `test/read-flush.test.mjs`):

- File links: `[name](file:///abs/path)` becomes `[name](/abs/path)`, which bb
  opens; a link split across stream chunks is rejoined by holding back the
  chunk tail that could start one. `file:////host` (UNC) is left alone.
- English statuses: text with a few Cyrillic letters streams at once. Text
  without Cyrillic is held while a request for the session is in flight; if it
  is a short status (≤400 characters, one paragraph) that ends at a
  `tool_call` or a permission prompt, it is sent as `agent_thought_chunk`, so
  bb folds it like Gemini's own reasoning. Anything else stays a message.
  Undecided text is released after 1.5 s, possible English after 10 s.
- Provider errors: the server's own English texts (quota exhausted, account
  check 403, lost session, MCP server failure, other execution errors) get a
  Russian first line saying what to do; the original text stays below it.
- Exhausted quota fails the turn: when "Usage Limit Reached …" is the last text
  before an ordinary `end_turn` reply to `session/prompt`, the reply becomes a
  JSON-RPC error (code -32000) with the Russian first line and the original
  text, so bb records a failed turn and the
  [claude-codex-fallback](../claude-codex-fallback) plugin can continue the
  chat on Codex. Cancelled turns, server errors and history replayed by
  `session/load` keep it as text.
- Flushed reads: when any step fails, the server marks every open tool call as
  failed with that step's error, and reads stay open until the end of the
  turn. A failed update for an open read whose error names neither its path
  nor its file name is passed on as `completed` without the foreign error.

## Model discovery sessions

The model list is read by starting the server and opening one session
(`host.ts`). That session is deleted once the server exits
(`probe-session.ts`: `conversations/<id>.*` and `brain/<id>`, only a UUID it
opened itself), and a background refresh runs at most hourly. Before this,
every refresh (about once a minute) left an empty conversation on disk.

## Maintenance tools (optional)

Python scripts in `tools/` (tests: `test/agy_*_test.py`), not installed by the
plugin:

- `agy_session_repair.py` — repairs sessions that fail with «could not find
  doneCh for checkpoint» after the server died mid-compaction: the orphaned
  checkpoint is rebuilt from the previous one plus a short addendum, the failed
  tail is dropped, a backup is kept. `scan`, `fix <session>` or `auto` (for a
  timer). Placed next to the real server binary, it is also run by the wrapper
  right before `session/load`/`session/resume`. Skips a DB another process
  holds; only chat history is touched.
- `agy_token_guard.py` — the ACP server deletes its login when Google briefly
  answers without the paid tier. The guard keeps a hard link to the login file
  (never reads its contents) and puts it back only when the server's log shows
  that wipe; a deliberate logout is left alone. Sends a bb push notification if
  it keeps happening or the login stays missing.
- `agy_relogin.py <log>` — drives the server through a Google re-login on a
  headless host and checks it with a tiny prompt.

## Security notes

- The ACP registry is fetched from a **pinned commit** (`REGISTRY_COMMIT`),
  never from an unpinned branch, so a registry compromise cannot inject an
  arbitrary binary onto PATH.
- The download source is explicit: the pinned registry URL, or an explicit
  `--from` flag. There is no environment-variable redirect.
- Extraction validates archive entries and refuses `../`/absolute paths.
- No code from this plugin executes the downloaded file except impossible —
  the server binary itself (`agy_acp_server.par`), which is Google's official
  release, is what the provider runs.

## Auth

Auth is handled in-band by the ACP server (Google account OAuth, Gemini API
key, Agent Platform). First run surfaces a login flow in the thread. State
lives under `~/.gemini/antigravity-acp/settings.json`.
