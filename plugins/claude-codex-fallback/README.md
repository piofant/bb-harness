# Conversation Fallback for BB

Automatic provider recovery using ordinary native BB threads. After a provider failure, the continuation takes the previous thread's title and sidebar placement; the previous thread moves underneath it with its history intact. BB keeps providers immutable; no BB patch is used. Default chain: Claude → Codex gpt-6.2-sol → Antigravity gemini-3.8-flash, high reasoning, original permissions. When the home provider's limits reset, the chat returns to it.

## Install

Requires BB 0.50.1+ and Plugin SDK 0.6.157+. Set up the Codex provider first; the Gemini hop also requires the Antigravity provider (`acp-antigravity`). Recovery is opt-in: per thread, or for all visible Claude chats via a setting (off by default).

```sh
cd plugins/claude-codex-fallback
npm ci --include=dev
bb plugin build .
bb plugin install . --yes
```

## Use

To enable automatic recovery on new failures in all visible Claude chats:

```sh
bb plugin config claude-codex-fallback set autoEnrollClaude true
```

Use **Автопереход** in a thread header to connect a thread individually or recover a previously failed chat. Per-chat disable overrides automatic enrollment. With a source chat open, the app follows a new continuation automatically. Opening a historical source keeps its history open and shows a link to the active continuation. In a continuation, expand **Предыдущая переписка** above the timeline to read the earlier threads inline.

The sidebar update also applies to earlier plugin-owned continuations: ownership and conversation metadata are matched before a thread is moved.

CLI: `bb conversation-fallback enable <thread-id>`, `status`, `list`, `recover`, `disable` (JSON output).

Recovery waits for the built-in Provider Retry decision. Auth/verification, billing, exhausted rate limits and provider connection/internal failures qualify. Policy, context limits and unknown failures stop for inspection. The plugin does not repair authentication, read credentials, or bypass account verification.

Original permissions must be supported by the destination; they are never widened. Pending approvals/background work block recovery. History transfer is bounded to the recent 500 selected events / 100000 text characters and 12 historical attachments; the entire source remains available by reference. This is not identical provider-internal context. An interrupted action may already have taken effect: the continuation is told to inspect before repeating it.

Queued messages are copied with their contents, attachments, order and schedule. Original rows are retained in the superseded native thread as a recovery archive, with dispatch postponed to year 9999 before copying (the original schedule is kept in SQLite and applied to the copy); do not edit/re-send those originals after transfer. The plugin never deletes user queue rows. Grouped messages and differing per-message permission modes currently stop automatic transfer for review. Ambiguous create results stop rather than blindly retry. A failed handoff can be inspected and retried with **Повторить переход**, which reconciles the operation metadata.

**Disable** stops future handoffs; the current continuation remains active. Superseded originals remain held while this plugin is running, even if recovery is disabled, to avoid replaying archived queue rows. Originals already parked by transfer remain scheduled in year 9999 if the plugin is uninstalled. Before uninstalling, inspect blocked/untransferred queues; the dispatch hook disappears on uninstall. To manually restore an archived original, first ensure its destination copy was not sent, then change its schedule in BB. The plugin never deletes it on your behalf.

## Gemini (Antigravity) quota

Antigravity reports an exhausted quota as text; the `antigravity-acp` wrapper turns it into a failed turn whose error carries that text ("Usage Limit Reached … will reset in 2 days, 11 hours."). BB records it without a category, so the plugin reads the provider error after the failed request and treats the quota as a limit: the chat continues on Codex, and Gemini is tried again after the stated reset plus its smallest shown unit ("reset on <date>" is parsed too; three hours when no time is readable). Unclassified failures are read only for connected chats or threads the settings would connect. With `autoEnrollAntigravity` (off by default) top-level Gemini chats are connected automatically; Gemini threads started by another agent are left to that agent.

```sh
bb plugin config claude-codex-fallback set autoEnrollAntigravity true
```

## Return after limits reset

Each failure records when its provider is worth trying again: the reset time of the blocked limit window (plus a minute), otherwise an hour for limits/auth/billing and 15 minutes for outages. While a chat runs on a fallback and the home provider's time has passed, the next new user or agent message in the active thread is held and starts a new thread on the home provider (Claude) with the fallback's history; that message is parked in the fallback thread as the archived original. If Claude fails again, the chain falls back again; a failing fallback prefers Claude once it is due. A return that cannot complete within a minute is undone and the message runs on the fallback (Claude is retried 30 minutes later). New threads are spawned under the thread they supersede. Network errors (`fetch failed`, timeouts, 5xx) no longer block a chat; a spawn that left no thread is retried after a minute. `exhausted` chats resume when any provider's cooldown has passed. Obsolete BB system notices copied into a continuation queue ("… is no longer a child of this thread") are discarded so they do not block it.

The [telegram-projects](../telegram-projects) bridge asks this plugin's `get` RPC for the active thread and rebinds the Telegram chat to it, so continuation replies reach Telegram.

## Updates

Installed outside BB's versioned app directory, using only the public SDK. Ordinary BB updates do not overwrite plugin sources/state. Compatibility across future breaking SDK changes is not guaranteed: after updating BB run the test/build commands and perform a synthetic recovery check. Validated on BB 0.50.1 / SDK 0.6.157 with 29 backend tests, 22 frontend tests and typecheck; the Claude-failure → Codex continuation was checked live. No custom BB binary is required.

## Develop

`npm install --include=dev`

`npm run test:backend`

`npm run test:app`

`npm run typecheck`

`bb plugin build .`

Local install: `bb plugin install . --yes`.

SQLite state is owned by BB plugin storage. Logs contain thread IDs, provider/model, outcome and timing, not prompt bodies or credentials.
