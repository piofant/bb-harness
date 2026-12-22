#!/usr/bin/env node
import readline from "node:readline";

// Streams scripted session updates. CHUNK_SCRIPT is sent on session/prompt, LOAD_SCRIPT on
// session/load (history replay). A step is a string (text chunk), {text, messageId} (text chunk
// of a given message), {sleep: ms} (a pause) or any other update object.
// With NO_RESPONSE=1 the agent exits after the prompt script without answering, like a crash mid-turn.
// ERROR_REPLY (JSON) or STOP_REASON change the reply to session/prompt.
const promptScript = JSON.parse(process.env.CHUNK_SCRIPT || "[]");
const loadScript = JSON.parse(process.env.LOAD_SCRIPT || "[]");
const postScript = JSON.parse(process.env.POST_SCRIPT || "[]"); // sent after the prompt reply
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

function send(message) {
  process.stdout.write(JSON.stringify(message) + "\n");
}

async function stream(sessionId, script) {
  for (const step of script) {
    if (typeof step.sleep === "number") {
      await new Promise((resolve) => setTimeout(resolve, step.sleep));
      continue;
    }
    let update = step;
    if (typeof step === "string") {
      update = { sessionUpdate: "agent_message_chunk", content: { type: "text", text: step } };
    } else if (typeof step.text === "string") {
      update = { sessionUpdate: "agent_message_chunk", messageId: step.messageId, content: { type: "text", text: step.text } };
    }
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
  }
}

async function handle(line) {
  const message = JSON.parse(line);
  const sessionId = message.params?.sessionId;
  if (message.method === "session/load") {
    await stream(sessionId, loadScript);
    send({ jsonrpc: "2.0", id: message.id, result: {} });
  } else if (message.method === "session/prompt") {
    await stream(sessionId, promptScript);
    if (process.env.NO_RESPONSE === "1") process.exit(0);
    // ERROR_REPLY: the prompt is answered with this JSON-RPC error; STOP_REASON: another stop reason.
    if (process.env.ERROR_REPLY) send({ jsonrpc: "2.0", id: message.id, error: JSON.parse(process.env.ERROR_REPLY) });
    else send({ jsonrpc: "2.0", id: message.id, result: { stopReason: process.env.STOP_REASON || "end_turn" } });
    await stream(sessionId, postScript);
  }
}

// Requests are handled one after another, like a real agent, even with pauses in a script.
let chain = Promise.resolve();
rl.on("line", (line) => {
  chain = chain.then(() => handle(line));
});
rl.on("close", () => chain.then(() => process.exit(0)));
