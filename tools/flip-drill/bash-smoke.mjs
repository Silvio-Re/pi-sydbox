#!/usr/bin/env node
/**
 * bash-smoke: one bash tool call through a SETTINGS-DRIVEN pi session
 * (2026-12-02 post-mortem, item 8: the flip drill's verification step,
 * scripted). Unlike tools/machine-pin-smoke (hermetic HOME, extension
 * forced via -e), this driver runs pi with the CALLER'S real environment
 * and NO -e extension: whatever pi's settings.json has installed is what
 * loads. That is the whole point — the drill verifies the state the
 * production server is actually in, not a hermetic reconstruction.
 *
 * An in-process fake openai-completions server scripts one round: model
 * request 1 answers with a bash tool call `echo <marker>`, request 2 with
 * a plain completion. Approval dialogs (select/confirm) are answered
 * PERMISSIVELY (most permissive option, confirms=true) so the drill does
 * not depend on an interactive human — every dialog is recorded in the
 * evidence logs.
 *
 * Verdict (all must hold):
 *  - the continuation's tool-RESULT message contains the marker (the raw
 *    body would also replay the assistant's tool_call arguments, which
 *    contain the marker — not decisive, see tools/machine-pin-smoke);
 *  - no "pi-sydbox:" refusal anywhere in the body (guard/gate/launch all
 *    clean);
 *  - with --require-sydbox-state: the pi-sydbox state dir for THIS cwd
 *    exists under the state root after the round (sha256(cwd)[:16], the
 *    same slug src/index.ts stateLayout uses). Without this, a session
 *    where pi-sydbox silently failed to load would go green with an
 *    unsandboxed echo — exactly the class the 2026-12-02 post-mortem
 *    exists to close.
 *
 * Usage:
 *   node bash-smoke.mjs \
 *     --pi <path to pi cli.js> \
 *     --provider-ext <path to the fake provider extension> \
 *     --work <scratch dir: project, logs> \
 *     [--marker <string, default flip-drill-bash-ok>] \
 *     [--port <N, default 18771 — must match the fake provider's baseUrl>] \
 *     [--require-sydbox-state]
 *
 * Environment: inherited as-is (HOME, PI_SYDBOX_*, machine lock path).
 * Output: JSON summary on stdout; <work>/rpc-records.jsonl and
 * <work>/model-server.jsonl for evidence. Exit 0 green, 1 red, 2 usage.
 */
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync, appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 ? process.argv[i + 1] : fallback;
}
function hasFlag(name) {
  return process.argv.includes(`--${name}`);
}

const PI = arg("pi");
const PROVIDER_EXT = arg("provider-ext");
const WORK = arg("work");
const MARKER = arg("marker", "flip-drill-bash-ok");
const PORT = Number(arg("port", "18771"));
const REQUIRE_STATE = hasFlag("require-sydbox-state");

if (!PI || !PROVIDER_EXT || !WORK) {
  console.error("missing arguments (pi/provider-ext/work)");
  process.exit(2);
}
mkdirSync(WORK, { recursive: true });
const projectDir = join(WORK, "project");
mkdirSync(projectDir, { recursive: true });
const recordsLog = join(WORK, "rpc-records.jsonl");
const serverLog = join(WORK, "model-server.jsonl");
writeFileSync(recordsLog, "");
writeFileSync(serverLog, "");

// The pi-sydbox state root, resolved exactly as src/index.ts stateLayout:
// PI_SYDBOX_STATE, else PI_SYDBOX_DIR/.sydbox, else XDG_STATE_HOME (default
// ~/.local/state)/pi-sydbox. The slug is sha256(cwd)[:16].
const stateRoot = process.env.PI_SYDBOX_STATE
  ?? (process.env.PI_SYDBOX_DIR !== undefined ? join(process.env.PI_SYDBOX_DIR, ".sydbox") : undefined)
  ?? join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"), "pi-sydbox");
const stateSlugDir = join(stateRoot, `w-${createHash("sha256").update(projectDir).digest("hex").slice(0, 16)}`);

const logRecord = (file, obj) => appendFileSync(file, `${JSON.stringify({ ...obj, ts: new Date().toISOString() })}\n`);

// --- 1. Fake model server: request 1 = bash tool call, request 2 = end. ----
const toolContentOf = (body) => {
  let parsed;
  try { parsed = JSON.parse(body); } catch { return undefined; }
  const messages = Array.isArray(parsed?.messages) ? parsed.messages : [];
  return messages
    .filter((m) => m && m.role === "tool")
    .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "")))
    .join("\n");
};
const modelBodies = [];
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
      sse({
        ...chunkBase, choices: [{
          index: 0,
          delta: { role: "assistant", tool_calls: [{ index: 0, id: `call-${index}`, type: "function", function: { name: "bash", arguments: JSON.stringify({ command: `echo ${MARKER}` }) } }] },
          finish_reason: null,
        }],
      });
      sse({ ...chunkBase, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
    } else {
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

// --- 2. Spawn pi in RPC mode. Extensions come from SETTINGS: no -e EXT. ----
const child = spawn(process.execPath, [PI, "--mode", "rpc", "--no-session",
  "--provider", "probe", "--model", "fake-chat",
  "--offline", "--no-skills", "--no-prompt-templates", "--no-themes",
  "-e", PROVIDER_EXT],
  { cwd: projectDir, env: { ...process.env }, stdio: ["pipe", "pipe", "pipe"] });

const stderrTail = [];
child.stderr.on("data", (d) => { stderrTail.push(String(d)); if (stderrTail.length > 40) stderrTail.shift(); });

// Answer approval dialogs permissively so no human is needed; record them.
const selectAnswered = [];
const answerUi = (record) => {
  const response = { type: "extension_ui_response", id: record.id };
  if (record.method === "select" && Array.isArray(record.options) && record.options.length > 0) {
    // Most permissive first: a session/always grant, then once, then any
    // allow/yes, else the first option (order unknown for foreign UIs).
    const pick =
      record.options.find((o) => /session|always/i.test(o))
      ?? record.options.find((o) => /once|one time/i.test(o))
      ?? record.options.find((o) => /allow|yes|approve/i.test(o))
      ?? record.options[0];
    selectAnswered.push({ title: record.title, options: record.options, answered: pick });
    child.stdin.write(`${JSON.stringify({ ...response, value: pick })}\n`);
  } else if (record.method === "confirm") {
    selectAnswered.push({ title: record.title, confirmed: true });
    child.stdin.write(`${JSON.stringify({ ...response, confirmed: true })}\n`);
  } // notify/setStatus/etc. need no response
};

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
    if (record?.type === "extension_ui_request" && (record?.method === "select" || record?.method === "confirm")) {
      answerUi(record);
    }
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

const summary = { pi: PI, marker: MARKER, stateRoot, dialogs: selectAnswered };
const fail = (err) => {
  summary.ok = false;
  summary.error = String(err && err.message ? err.message : err);
  child.kill("SIGKILL");
  console.error(JSON.stringify(summary, null, 2));
  console.error("stderr tail:\n" + stderrTail.join(""));
  process.exit(1);
};

try {
  child.stdin.write(`${JSON.stringify({ id: "p1", type: "prompt", message: "Run the smoke command." })}\n`);
  // Long deadline: a denial dialog auto-denies at 120 s and the round then
  // continues WITHOUT the marker — a red, but it must be reached, not hung.
  try { await waitModelRequest(2, 300_000); } catch (e) { fail(e); }

  const continuation = modelBodies.find((r) => r.index === 2);
  const toolContent = continuation.toolContent;
  const markerInToolResult = typeof toolContent === "string" && toolContent.includes(MARKER);
  const refusalInBody = continuation.body.includes("pi-sydbox:");
  const stateDirExists = !REQUIRE_STATE || existsSync(stateSlugDir);
  summary.continuation = {
    chars: continuation.body.length,
    toolContentParsed: typeof toolContent === "string",
    markerInToolResult,
    refusalInBody,
  };
  if (REQUIRE_STATE) summary.sydboxStateDir = { path: stateSlugDir, exists: stateDirExists };
  summary.ok = markerInToolResult && !refusalInBody && stateDirExists;
  summary.check = summary.ok
    ? "bash ran in the settings-driven session and its output reached the model"
    : typeof toolContent !== "string"
      ? "the continuation body could not be parsed — no tool result to judge (see model-server.jsonl)"
      : !markerInToolResult
        ? refusalInBody
          ? "bash was refused (see the block reason in model-server.jsonl)"
          : "the marker never reached the model (command denied, blocked, or produced no output)"
        : !stateDirExists
          ? "output came back BUT the pi-sydbox state dir was never created — the extension did not load; the echo may have run unsandboxed"
          : "the marker reached the model BUT a pi-sydbox refusal is also present";
  await sleep(800);
  child.kill("SIGTERM");
  console.log(JSON.stringify(summary, null, 2));
  process.exit(summary.ok ? 0 : 1);
} catch (err) {
  fail(err);
}
