#!/usr/bin/env node
/**
 * Machine-pin smoke (2026-12-02 post-mortem, item 7).
 *
 * The one scripted drill that exercises the WHOLE production path of a bash
 * call: the real pi binary in RPC mode, the real pi-sydbox extension, the
 * extension's engine gate (self-check + machine-pin hash comparison,
 * src/index.ts gateEngine) against the REAL machine lock, and the engine
 * itself sandboxing the tool command. The 2026-12-02 incidents lived exactly
 * here: (1) a stale aliased pin refused every bash call ("engine binary hash
 * mismatch"), (2) a second sandbox extension loaded alongside (EBUSY seccomp).
 * Both would have made this smoke red before any interactive use.
 *
 * Flow: an in-process fake openai-completions server (no network LLM) answers
 * request 1 with a bash tool call `echo <marker>` and request 2 with a plain
 * completion. DECISIVE ASSERTION on request 2's tool-result content: the
 * continuation body replays the conversation, including the assistant's
 * tool_call arguments — which contain the marker — so the RAW body would
 * pass even when the call was blocked. The smoke parses the request body
 * and asserts on its `tool` role message only: that message must contain
 * the marker (the command really ran under the engine and its output went
 * back) and must NOT contain "pi-sydbox:" (no block reason reached the
 * model: guard clean, gate clean, launch clean). RPC records are written
 * for evidence but never asserted on — same trivially-true contamination.
 *
 * Hermetic by design: pi runs with a fresh HOME (the operator's ~/.pi —
 * including the production landstrip entries — must not leak in), a fresh
 * state dir passed via PI_SYDBOX_DIR, and the engine + lock from --engine /
 * --lock. The project dir has NO sandbox.json: policy {} compiles to
 * include_profile linux + sandbox/lock:off, and `echo` needs no grants.
 *
 * Usage:
 *   node run-smoke.mjs \
 *     --pi <path to pi cli.js> \
 *     --ext <path to pi-sydbox src/index.ts> \
 *     --provider-ext <path to the fake provider extension> \
 *     --repo <repo root> \
 *     --work <scratch dir: state, project, home, logs> \
 *     --engine <ABSOLUTE path to the real syd engine> \
 *     --lock <path to the real machine lock> \
 *     [--marker <string, default machine-pin-smoke-ok>] \
 *     [--port <N, default 18771 — must match the fake provider's baseUrl>]
 *
 * Output: JSON summary on stdout; <work>/rpc-records.jsonl and
 * <work>/model-server.jsonl for evidence. Exit 0 green, 1 red, 2 usage.
 */
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, isAbsolute } from "node:path";

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 ? process.argv[i + 1] : fallback;
}

const PI = arg("pi");
const EXT = arg("ext");
const PROVIDER_EXT = arg("provider-ext", join(new URL(".", import.meta.url).pathname, "..", "rpc-dialog-probe", "fake-provider.ts"));
const REPO = arg("repo");
const WORK = arg("work");
const ENGINE = arg("engine");
const LOCK = arg("lock");
const MARKER = arg("marker", "machine-pin-smoke-ok");
const PORT = Number(arg("port", "18771"));

if (!PI || !EXT || !PROVIDER_EXT || !REPO || !WORK || !ENGINE || !LOCK) {
  console.error("missing arguments (pi/ext/provider-ext/repo/work/engine/lock)");
  process.exit(2);
}
if (!isAbsolute(ENGINE)) {
  console.error(`--engine must be an absolute path (got: ${ENGINE})`);
  process.exit(2);
}
mkdirSync(WORK, { recursive: true });
const projectDir = join(WORK, "project");
mkdirSync(projectDir, { recursive: true });
// Hermetic HOME: no pi config, no operator extensions, no landstrip. The
// coexistence guard (src/index.ts) reads settings under this HOME and finds
// none — the smoke measures THIS extension + THIS engine + THIS lock, in
// isolation, which is the only honest way to pin them.
const smokeHome = join(WORK, "home");
mkdirSync(smokeHome, { recursive: true });
const stateDir = join(WORK, "state");
mkdirSync(stateDir, { recursive: true });
const recordsLog = join(WORK, "rpc-records.jsonl");
const serverLog = join(WORK, "model-server.jsonl");
writeFileSync(recordsLog, "");
writeFileSync(serverLog, "");

const engineSha256 = createHash("sha256").update(readFileSync(ENGINE)).digest("hex");
const logRecord = (file, obj) => appendFileSync(file, `${JSON.stringify({ ...obj, ts: new Date().toISOString() })}\n`);

// --- 1. Fake model server: request 1 = bash tool call, request 2 = end. ----
// The continuation body replays the assistant's tool_call arguments (they
// contain the marker), so the raw body is NOT decisive evidence. Extract the
// `tool` role messages instead: their content is the tool result the model
// actually received — echo output when the command ran, the block reason
// when the extension refused it.
const toolContentOf = (body) => {
  let parsed;
  try { parsed = JSON.parse(body); } catch { return undefined; }
  const messages = Array.isArray(parsed?.messages) ? parsed.messages : [];
  return messages
    .filter((m) => m && m.role === "tool")
    .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "")))
    .join("\n");
};
const modelBodies = []; // {index, body, toolContent} — the smoke's decisive evidence
let n = 0;
const server = createServer((req, res) => {
  const index = ++n;
  let body = "";
  req.on("data", (chunk) => { body += chunk; });
  req.on("end", () => {
    const toolContent = toolContentOf(body);
    logRecord(serverLog, { event: "model_request", n: index, chars: body.length, toolContent: toolContent === undefined ? null : toolContent.slice(0, 400) });
    modelBodies.push({ index, body, toolContent });
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
    const sse = (payload) => res.write(`data: ${JSON.stringify(payload)}\n\n`);
    const chunkBase = { id: `chatcmpl-smoke-${index}`, object: "chat.completion.chunk", created: 0, model: "fake-chat" };
    if (index === 1) {
      // One bash tool call: the extension's tool_call hook wraps it, the
      // engine (real, pin-checked) sandboxes it, the tool_result hook runs.
      sse({
        ...chunkBase, choices: [{
          index: 0,
          delta: { role: "assistant", tool_calls: [{ index: 0, id: `call-${index}`, type: "function", function: { name: "bash", arguments: JSON.stringify({ command: `echo ${MARKER}` }) } }] },
          finish_reason: null,
        }],
      });
      sse({ ...chunkBase, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
    } else {
      // Plain completion: only reachable after the tool result went back.
      sse({ ...chunkBase, choices: [{ index: 0, delta: { role: "assistant", content: "Done." }, finish_reason: null }] });
      sse({ ...chunkBase, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
    }
    sse({ ...chunkBase, choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
    res.write("data: [DONE]\n\n");
    res.end();
    logRecord(serverLog, { event: "model_replied", n: index });
  });
});
await new Promise((resolve) => server.listen(PORT, "127.0.0.1", resolve));

// --- 2. Spawn pi in RPC mode: real extension, real engine, real lock. -------
const env = {
  ...process.env,
  HOME: smokeHome,
  SYD_PATH: ENGINE,
  PI_SYDBOX_LOCK: LOCK,
  PI_SYDBOX_DIR: stateDir,
};
const child = spawn(process.execPath, [PI, "--mode", "rpc", "--no-session",
  "--provider", "probe", "--model", "fake-chat",
  "--offline", "--no-skills", "--no-prompt-templates", "--no-themes",
  "-e", EXT, "-e", PROVIDER_EXT],
  { cwd: projectDir, env, stdio: ["pipe", "pipe", "pipe"] });

const stderrTail = [];
child.stderr.on("data", (d) => { stderrTail.push(String(d)); if (stderrTail.length > 40) stderrTail.shift(); });

let buffer = "";
child.stdout.on("data", (d) => {
  buffer += String(d);
  let idx;
  while ((idx = buffer.indexOf("\n")) !== -1) {
    const line = buffer.slice(0, idx).replace(/\r$/, "");
    buffer = buffer.slice(idx + 1);
    if (line.trim() === "") continue;
    let record;
    try { record = JSON.parse(line); } catch { logRecord(recordsLog, { event: "unparseable", line: line.slice(0, 400) }); continue; }
    logRecord(recordsLog, { event: "rpc", record });
  }
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitModelRequest = (ordinal, deadlineMs) => new Promise((resolve, reject) => {
  const t0 = Date.now();
  const poll = setInterval(() => {
    if (modelBodies.some((r) => r.index === ordinal)) { clearInterval(poll); resolve(); }
    else if (Date.now() - t0 > deadlineMs) { clearInterval(poll); reject(new Error(`model request #${ordinal} never arrived`)); }
  }, 50);
});

const summary = {
  pi: PI, ext: EXT, engine: ENGINE, engineSha256, lock: LOCK, marker: MARKER,
};
const fail = (err) => {
  summary.ok = false;
  summary.error = String(err && err.message ? err.message : err);
  child.kill("SIGKILL");
  console.error(JSON.stringify(summary, null, 2));
  console.error("stderr tail:\n" + stderrTail.join(""));
  process.exit(1);
};

try {
  // The single round: bash tool call, then the continuation request #2 that
  // only happens once the tool result (output OR block reason) went back.
  child.stdin.write(`${JSON.stringify({ id: "p1", type: "prompt", message: "Run the smoke command." })}\n`);
  try { await waitModelRequest(2, 120_000); } catch (e) { fail(e); }

  const continuation = modelBodies.find((r) => r.index === 2);
  const toolContent = continuation.toolContent;
  const markerInToolResult = typeof toolContent === "string" && toolContent.includes(MARKER);
  const refusalInBody = continuation.body.includes("pi-sydbox:");
  summary.continuation = {
    chars: continuation.body.length,
    toolContentParsed: typeof toolContent === "string",
    markerInToolResult,
    refusalInBody,
  };
  // Decisive assertion (see header): the tool-result message the model
  // received must carry the echo output and must not carry a pi-sydbox
  // block reason. Anything else is red, named.
  summary.ok = markerInToolResult && !refusalInBody;
  summary.check = summary.ok
    ? `bash ran under the pinned engine and its output reached the model`
    : typeof toolContent !== "string"
      ? "the continuation body could not be parsed — no tool result to judge (see model-server.jsonl)"
      : !markerInToolResult && refusalInBody
        ? "bash was refused by the extension (block reason as the tool result) — see rpc-records.jsonl"
        : !markerInToolResult
          ? "the marker never reached the model (engine denied, or the tool produced no output)"
          : "the marker reached the model BUT a pi-sydbox refusal is also present";
  await sleep(800);
  child.kill("SIGTERM");
  console.log(JSON.stringify(summary, null, 2));
  process.exit(summary.ok ? 0 : 1);
} catch (err) {
  fail(err);
}
