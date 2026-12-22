import assert from "node:assert/strict";
import { chmod, copyFile, mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import readline from "node:readline";
import test from "node:test";
import { renderWrapperScript } from "../wrapper-script.ts";

// Enough Russian letters for the wrapper to decide the language and start streaming.
const RU = "Собрал файлы и проверил ссылки в отчёте, всё на месте: ";

async function runTurn(script, { load, env = {} } = {}) {
  const root = await mkdtemp(join(tmpdir(), "agy-file-links-"));
  const geminiHome = join(root, "gemini");
  await mkdir(join(geminiHome, "config"), { recursive: true });
  const wrapper = join(root, "agy_acp_server.par");
  await writeFile(wrapper, renderWrapperScript({ nodePath: process.execPath, realBinaryPath: null }), { mode: 0o755 });
  const fake = join(root, "chunk-agent.mjs");
  await copyFile(join(process.cwd(), "test/fixtures/chunk-agent.mjs"), fake);
  await chmod(fake, 0o755);
  const child = spawn(wrapper, [], {
    env: { ...process.env, ANTIGRAVITY_REAL_SERVER_PATH: fake, GEMINI_HOME: geminiHome,
      CHUNK_SCRIPT: JSON.stringify(script), LOAD_SCRIPT: JSON.stringify(load ?? []), ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const lines = [];
  let stderr = "";
  child.stderr.on("data", (c) => { stderr += c; });
  const started = Date.now();
  readline.createInterface({ input: child.stdout }).on("line", (l) => {
    const msg = JSON.parse(l);
    Object.defineProperty(msg, "at", { value: Date.now() - started, enumerable: false });
    lines.push(msg);
  });
  if (load) {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 6, method: "session/load", params: { sessionId: "s1" } }) + "\n");
  }
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "session/prompt",
    params: { sessionId: "s1", prompt: [{ type: "text", text: "hi" }] } }) + "\n");
  child.stdin.end();
  const code = await new Promise((resolve) => child.on("close", resolve));
  assert.equal(code, 0, stderr);
  const chunks = lines.filter((l) => l.params?.update?.sessionUpdate === "agent_message_chunk");
  const thoughts = lines.filter((l) => l.params?.update?.sessionUpdate === "agent_thought_chunk");
  const reply = lines.find((l) => l.id === 7);
  return { lines, chunks, thoughts, reply, text: chunks.map((l) => l.params.update.content.text).join("") };
}

// What the client sees, in order: text of message chunks, "thought:" + text, "tool", "load-done", "end".
function sequence(lines) {
  return lines
    .filter((l) => l.method === "session/update" || l.id === 6 || l.id === 7)
    .map((l) => {
      if (l.id === 6) return "load-done";
      if (l.id === 7) return "end";
      const u = l.params.update;
      if (u.sessionUpdate === "tool_call") return "tool";
      if (u.sessionUpdate === "agent_thought_chunk") return "thought:" + u.content.text;
      return u.content.text;
    });
}

const TOOL = { sessionUpdate: "tool_call", toolCallId: "t1", title: "read", status: "pending" };

// --- file:// links -------------------------------------------------------------------------

test("rewrites file:// link targets to plain absolute paths, even split across chunks", async () => {
  const { text, chunks } = await runTurn([
    RU,
    "[a.md](fi",
    "le:///home/user/x/a.md) и [b](file:///home/user/b.md), ",
    "ещё [c](file://",
    "/home/user/c.md) и [d]",
    "(file:///home/user/d.md).",
  ]);
  assert.equal(text, RU + "[a.md](/home/user/x/a.md) и [b](/home/user/b.md), ещё [c](/home/user/c.md) и [d](/home/user/d.md).");
  assert.ok(chunks.length > 1, "Russian text keeps streaming chunk by chunk");
  assert.ok(chunks.every((l) => !l.params.update.content.text.includes("file://")));
});

test("leaves other text untouched, including file:// outside link targets", async () => {
  const script = [RU, "Путь `file://host/share` и ", "ссылка [x](https://e.com/a](b) ", "конец ]("];
  const { text, chunks } = await runTurn(script);
  assert.equal(text, script.join(""));
  // Once streaming, an unaffected chunk is forwarded byte-for-byte.
  assert.ok(chunks.some((l) => l.params.update.content.text === script[1]));
});

test("a held link tail is flushed before a tool call and before the turn ends", async () => {
  const { lines } = await runTurn([RU + "смотрю [f](fil", TOOL, "e.md) готово ](",]);
  assert.deepEqual(sequence(lines), [RU + "смотрю [f", "](fil", "tool", "e.md) готово ", "](", "end"]);
});

test("history replayed by session/load does not leak into the next turn", async () => {
  const { lines } = await runTurn(["Hello"], { load: [RU + "see a[0]"] });
  assert.deepEqual(sequence(lines), [RU + "see a[0", "]", "load-done", "Hello", "end"]);
});

test("a held tail is not glued into a chunk of a different message", async () => {
  const { chunks } = await runTurn([{ text: RU + "first ](fi", messageId: "m1" }, { text: "le:///x.md)", messageId: "m2" }]);
  assert.deepEqual(chunks.map((l) => [l.params.update.messageId, l.params.update.content.text]),
    [["m1", RU + "first "], ["m1", "](fi"], ["m2", "le:///x.md)"]]);
});

test("held text is flushed when the agent exits mid-turn", async () => {
  const { text } = await runTurn([RU, "see [a]", "(file:///home/user/a.md) and [b]"], { env: { NO_RESPONSE: "1" } });
  assert.equal(text, RU + "see [a](/home/user/a.md) and [b]");
});

test("UNC-style file://// links are left alone", async () => {
  const script = [RU + "share [s](file:///", "/host/share) ok"];
  const { text } = await runTurn(script);
  assert.equal(text, script.join(""));
});

test("links inside a short held message are rewritten too", async () => {
  const { text } = await runTurn(["Готово: [a.md](fi", "le:///home/user/a.md)"]);
  assert.equal(text, "Готово: [a.md](/home/user/a.md)");
});

// --- English statuses and provider errors --------------------------------------------------

test("an English status right before a tool call becomes a thought, not a chat message", async () => {
  const { lines, chunks } = await runTurn(["Running ", "tsc and the affected tests now.", TOOL, RU + "тесты зелёные."]);
  assert.deepEqual(sequence(lines), ["thought:Running tsc and the affected tests now.", "tool", RU + "тесты зелёные.", "end"]);
  assert.ok(chunks.every((l) => !l.params.update.content.text.includes("Running")));
});

test("an English final answer stays a message", async () => {
  const { lines } = await runTurn([TOOL, "Done: the build passed and the report is ready."]);
  assert.deepEqual(sequence(lines), ["tool", "Done: the build passed and the report is ready.", "end"]);
});

test("a Russian status with code and paths is not mistaken for English", async () => {
  const { lines } = await runTurn(["Запускаю `npx vitest run src/lib/router.test.ts` в /srv/project-wt/x", TOOL]);
  assert.deepEqual(sequence(lines), ["Запускаю `npx vitest run src/lib/router.test.ts` в /srv/project-wt/x", "tool", "end"]);
});

const QUOTA = "Usage Limit Reached\n\nYou have reached your current quota for this period. Your limit will reset in 2 days, 11 hours.";
const QUOTA_LEAD = "⚠️ Квота Gemini на этот период кончилась, сброс через 2 дн. 11 ч. Продолжить сейчас можно в Codex.";

test("a quota reply fails the turn: Russian first line and the original text in the error", async () => {
  const { reply, chunks } = await runTurn([QUOTA]);
  assert.equal(chunks.length, 0);
  assert.equal(reply.result, undefined);
  assert.equal(reply.error.message, QUOTA_LEAD + "\n\n" + QUOTA);
});

test("quota after some work: the work stays, the turn still fails", async () => {
  const { lines, reply } = await runTurn([RU + "читаю файл.", TOOL, QUOTA]);
  assert.deepEqual(sequence(lines), [RU + "читаю файл.", "tool", "end"]);
  assert.ok(reply.error.message.startsWith(QUOTA_LEAD), reply.error.message);
});

test("a quota message replayed by session/load stays text and the next turn is not failed", async () => {
  const { lines, reply } = await runTurn(["Готово."], { load: [QUOTA] });
  assert.deepEqual(sequence(lines), [QUOTA_LEAD + "\n\n" + QUOTA, "load-done", "Готово.", "end"]);
  assert.equal(reply.result.stopReason, "end_turn");
});

test("a cancelled turn keeps the quota text as a message", async () => {
  const { lines, reply } = await runTurn([QUOTA], { env: { STOP_REASON: "cancelled" } });
  assert.deepEqual(sequence(lines), [QUOTA_LEAD + "\n\n" + QUOTA, "end"]);
  assert.equal(reply.result.stopReason, "cancelled");
});

test("when the server itself answers with an error, the quota text is still shown", async () => {
  const error = { code: -32603, message: "Internal error" };
  const { lines, reply } = await runTurn([QUOTA], { env: { ERROR_REPLY: JSON.stringify(error) } });
  assert.deepEqual(sequence(lines), [QUOTA_LEAD + "\n\n" + QUOTA, "end"]);
  assert.deepEqual(reply.error, error);
});

test("a usage update between the quota text and the reply does not release it", async () => {
  const usage = { sessionUpdate: "available_commands_update", availableCommands: [] };
  const { chunks, reply } = await runTurn([QUOTA, usage]);
  assert.equal(chunks.length, 0);
  assert.ok(reply.error.message.startsWith(QUOTA_LEAD), JSON.stringify(reply));
});

test("a quota message is held until the reply even after the English pause", async () => {
  const { chunks, reply } = await runTurn([QUOTA, { sleep: 10600 }]);
  assert.equal(chunks.length, 0);
  assert.ok(reply.error.message.startsWith(QUOTA_LEAD), reply.error.message);
});

test("account check, lost session and MCP failures get Russian first lines", async () => {
  const cases = [
    ["Agent execution error: Agent execution terminated due to error. (\"request failed (code 403): Verify your account to continue\")", "⚠️ Google просит подтвердить аккаунт Antigravity"],
    ["Agent execution error: could not find doneCh for checkpoint", "⚠️ Сессия Gemini оборвалась"],
    ["Agent connection was lost and could not be re-established: Failed to rebuild agent", "⚠️ Сессия Gemini оборвалась"],
    ["The MCP server 'telegram' failed to initialize. Check its configuration.", "⚠️ Не запустился MCP-сервер «telegram»"],
    ["Agent execution error: something else broke", "⚠️ Gemini завершил ход с ошибкой провайдера"],
  ];
  for (const [original, lead] of cases) {
    const { text } = await runTurn([original]);
    assert.ok(text.startsWith(lead), text);
    assert.ok(text.endsWith(original), text);
  }
});

// --- review findings: no false folding, no long holds ---------------------------------------

test("Russian with file names and identifiers is not mistaken for English", async () => {
  const script = ["Обновил wrapper-script.ts и file-links.test.mjs", TOOL, "Нашёл: в handlePromptResponse не вызывается endMessage", TOOL];
  const { lines, thoughts } = await runTurn(script);
  assert.equal(thoughts.length, 0);
  assert.deepEqual(sequence(lines), [script[0], "tool", script[2], "tool", "end"]);
});

test("a short Russian status is shown at once, not after the slow tool call", async () => {
  const { lines } = await runTurn(["Пишу тест.", { sleep: 900 }, TOOL]);
  const status = lines.find((l) => l.params?.update?.content?.text === "Пишу тест.");
  const tool = lines.find((l) => l.params?.update?.sessionUpdate === "tool_call");
  assert.ok(tool.at - status.at >= 600, `status at ${status.at} ms, tool at ${tool.at} ms`);
});

test("undecided text (only code) goes out after a short pause", async () => {
  const code = "\x60\x60\x60\nls -la\n\x60\x60\x60";
  const { lines } = await runTurn([code, { sleep: 2600 }, TOOL]);
  const block = lines.find((l) => l.params?.update?.content?.text === code);
  const tool = lines.find((l) => l.params?.update?.sessionUpdate === "tool_call");
  assert.equal(block.params.update.sessionUpdate, "agent_message_chunk");
  assert.ok(tool.at - block.at >= 700, `code at ${block.at} ms, tool at ${tool.at} ms`);
});

test("a long English answer before a tool call stays a message", async () => {
  const answer = "Here is the plan.\n\nFirst I will check the router, then the prompt, then rerun the eval.";
  const { lines } = await runTurn([answer, TOOL]);
  assert.deepEqual(sequence(lines), [answer, "tool", "end"]);
});

test("Gemini's own thought in the middle of a status does not split it", async () => {
  const thought = { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } };
  const { lines } = await runTurn(["Running ", thought, "tsc now.", TOOL]);
  assert.deepEqual(sequence(lines), ["thought:thinking", "thought:Running tsc now.", "tool", "end"]);
});

test("an answer that only mentions an error gets no Russian error line", async () => {
  const answer = "The repair tool handles the case when Session not found appears after a crash.";
  const { text } = await runTurn([answer]);
  assert.equal(text, answer);
});

test("reset time with several units is translated", async () => {
  const original = "Usage Limit Reached\n\nYou have reached your current quota for this period. Your limit will reset in 1 hour, 5 minutes.";
  const { reply } = await runTurn([original]);
  assert.ok(reply.error.message.startsWith("⚠️ Квота Gemini на этот период кончилась, сброс через 1 ч 5 мин. "), reply.error.message);
});

// --- second review: fold only at a tool start, never hold between turns ----------------------

test("a tool_call_update does not fold the text before it", async () => {
  const update = { sessionUpdate: "tool_call_update", toolCallId: "t0", status: "completed" };
  const { chunks, thoughts } = await runTurn(["Done, all green.", update]);
  assert.equal(thoughts.length, 0);
  assert.deepEqual(chunks.map((l) => l.params.update.content.text), ["Done, all green."]);
});

test("a chunk that arrives after the reply streams at once", async () => {
  const { lines } = await runTurn(["Готово."], { env: { POST_SCRIPT: JSON.stringify(["Late note.", { sleep: 1500 }]) } });
  const reply = lines.find((l) => l.id === 7);
  const late = lines.find((l) => l.params?.update?.content?.text === "Late note.");
  assert.equal(late.params.update.sessionUpdate, "agent_message_chunk");
  assert.ok(late.at - reply.at < 700, `reply at ${reply.at} ms, late chunk at ${late.at} ms`);
});

test("the pause for undecided text runs from the first chunk", async () => {
  const { lines } = await runTurn(["Вот:", { sleep: 700 }, "\n\x60\x60\x60\na=1\n", { sleep: 700 }, "b=2\n", { sleep: 700 }, "\x60\x60\x60", TOOL]);
  const first = lines.find((l) => l.params?.update?.sessionUpdate === "agent_message_chunk");
  const tool = lines.find((l) => l.params?.update?.sessionUpdate === "tool_call");
  assert.ok(first.at < 1900, `first text at ${first.at} ms`);
  assert.ok(first.at < tool.at);
});

test("reset time stops at the end of its sentence", async () => {
  const original = "Usage Limit Reached\n\nYou have reached your current quota for this period. Your limit will reset in 2 hours. Try again later.";
  const { reply } = await runTurn([original]);
  assert.ok(reply.error.message.startsWith("⚠️ Квота Gemini на этот период кончилась, сброс через 2 ч. Продолжить сейчас можно в Codex.\n\n"), reply.error.message);
});
