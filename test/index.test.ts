import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import activate, { describeDenial, initialLogOffset, LOG_SIZE_WARN_CHARS, LockedEngineError, logGrowthWarning, newDenials, RECORD_FRAMING, resolveEngine, SANDBOX_PROMPT_GUIDELINES, shellQuote, wrapCommand, stateLayout } from "../src/index.ts";
import { CHOICE_LABELS, PROMPT_BUDGET } from "../src/dialog.ts";
import { readGrants } from "../src/store.ts";

const FIXTURE = new URL("./fixtures/syd-3.59.0-access-deny.jsonl", import.meta.url).pathname;
const fixture = readFileSync(FIXTURE, "utf8").trimEnd();

test("shellQuote survives quotes, spaces and the empty string", () => {
  assert.equal(shellQuote("plain"), "'plain'");
  assert.equal(shellQuote("it's"), String.raw`'it'\''s'`);
  assert.equal(shellQuote(""), "''");
});

test("the wrapped command keeps the tool's bash -c semantics and logs to a file", () => {
  const wrapped = wrapCommand("rm -rf ./build", {
    sydPath: "/opt/syd",
    profilePath: "/work/profiles/sydbox.syd-3",
    logPath: "/work/syd.log",
    profile: "include_profile linux\nsandbox/lock:off\n",
  });
  assert.match(wrapped, /^exec 3>>'\/work\/syd\.log'; SYD_LOG_FD=3 /);
  assert.match(wrapped, /'\/bin\/bash' '-c' 'exec 3>&-; rm -rf \.\/build'$/);
});

test("the record fd crosses the engine's execve and is closed inside the workload", () => {
  const w = wrapCommand("true", {
    sydPath: "/opt/syd",
    profilePath: "/work/p.syd-3",
    logPath: "/work/syd.log",
    profile: "include_profile linux\nsandbox/lock:off\n",
  });
  // S1 corrected (fd-forge verdict 20261125-105950): CLOEXEC in the wrap
  // shell blinds the engine too (syd is exec'd by that same shell), so the
  // seal moves one level down — the workload's own first statement closes
  // fd 3. The engine (parent, never execs again) keeps the channel; the
  // workload and its descendants see EBADF, and the standing denies on the
  // log path (canonical-path checked, so /proc/self/fd/3 too) block reopening.
  assert.ok(!w.includes("set_inheritable"), "no CLOEXEC helper: the engine's channel must survive the exec");
  const workload = w.indexOf("exec 3>&-;");
  assert.ok(workload !== -1, "the workload runs the fd closer as its first statement");
  // The closer must live INSIDE the workload argv, after the engine's -- and
  // /bin/bash -c, not in the wrap shell that owns the real fd 3.
  const engineArg = w.indexOf("'/bin/bash' '-c'");
  assert.ok(engineArg !== -1 && engineArg < workload, "the closer is inside the child's command, after the bash argv");
});

test("a profile that breaks the namespace invariant is refused at wrap time", () => {
  assert.throws(() =>
    wrapCommand("true", {
      sydPath: "/opt/syd",
      profilePath: "/work/p.syd-3",
      logPath: "/work/syd.log",
      profile: "unshare/mount:1\n",
    }),
  );
});

test("only lines after the offset are reported, and only denials", () => {
  const first = newDenials(`${fixture}\n`, 0);
  assert.equal(first.records.length, 1);
  assert.equal(first.records[0]?.cap, "exec");
  assert.equal(first.offset, fixture.length + 1);

  const second = newDenials(`${fixture}\n`, first.offset);
  assert.equal(second.records.length, 0, "a re-read must not re-report the same denial");
  assert.equal(second.offset, first.offset);
});

test("a notice or a corrupt line advances the offset without becoming a record", () => {
  const log = '{"level":"info","msg":"starting"}\nnot json at all\n';
  const { records, offset } = newDenials(log, 0);
  assert.deepEqual(records, []);
  assert.equal(offset, log.length);
});

test("kill, panic, abort and filter are denials too — worse news must not vanish", () => {
  const line = (act: string) =>
    JSON.stringify({ ctx: "pid:42", cap: "read", act, sys: "openat", path: "/x" });
  for (const act of ["kill", "panic", "abort", "filter"]) {
    assert.equal(newDenials(`${line(act)}\n`, 0).records.length, 1, `${act} must be a denial`);
  }
  assert.equal(newDenials(`${line("allow")}\n${line("warn")}\n${line("exit")}\n`, 0).records.length, 0);
});

test("initialLogOffset is the existing log size, so history is not re-prompted", () => {
  const dir = mkdtempSync(join(tmpdir(), "sydbox-off-"));
  const missing = join(dir, "syd.log");
  assert.equal(initialLogOffset(missing), 0, "no log yet: nothing to skip");
  writeFileSync(missing, "old line\n");
  assert.equal(initialLogOffset(missing), "old line\n".length, "a prior session's records stay silent");
});

test("stateLayout is per-project and outside the workspace by default", () => {
  const env = { HOME: "/home/u", XDG_STATE_HOME: "/home/u/.local/state" };
  const layout = stateLayout("/work/project", env);
  assert.equal(layout.stateRoot, "/home/u/.local/state/pi-sydbox");
  assert.ok(layout.stateDir.startsWith("/home/u/.local/state/pi-sydbox/w-"), layout.stateDir);
  assert.equal(layout.logPath, join(layout.stateDir, "syd.log"));
  assert.equal(layout.projectGrants, join(layout.stateDir, "grants.json"));
  assert.equal(layout.globalGrants, "/home/u/.local/state/pi-sydbox/global/grants.json");
  const overridden = stateLayout("/work/project", { ...env, PI_SYDBOX_DIR: "/test/dir" });
  assert.equal(overridden.stateRoot, "/test/dir/.sydbox", "PI_SYDBOX_DIR keeps overriding for tests");
  // Two distinct projects never share a state directory.
  assert.notEqual(stateLayout("/work/other", env).stateDir, layout.stateDir);
});

test("an explicit engine path is used only when it is executable", () => {
  assert.equal(resolveEngine({ SYD_PATH: "/bin/sh" }), "/bin/sh");
  const env = { SYD_PATH: "/nonexistent/syd", PI_SYDBOX_LOCK: join("/nonexistent", "tree", "syd.lock") };
  const bogus = resolveEngine(env);
  // With no readable lock, the resolver scans the machine: on a host with an
  // installed engine that is a path, on a bare host it is null — never the
  // bad explicit path.
  assert.ok(bogus === null || bogus !== "/nonexistent/syd", "falls back to a scan, never to a bad path");
});

test("C5: a machine lock naming a missing engine refuses instead of scanning to a newer one", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sydbox-lock-"));
  const lock = join(dir, "syd.lock");
  // Exactly the shape a machine setup records — and a future uninstall breaks.
  writeFileSync(lock, JSON.stringify({ sourceBuild: { installedPath: join(dir, "gone", "syd") } }));
  const explicit = join(dir, "engine", "syd");
  mkdirSync(join(dir, "engine"), { recursive: true });
  writeFileSync(explicit, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

  // The explicit override still wins before the lock is even read.
  assert.equal(resolveEngine({ SYD_PATH: explicit, PI_SYDBOX_LOCK: lock }), explicit);

  let refused: unknown;
  try {
    resolveEngine({ PI_SYDBOX_LOCK: lock });
    assert.fail("a broken pin must refuse, never fall back to the version scan");
  } catch (err) {
    refused = err;
  }
  assert.ok(refused instanceof LockedEngineError, "the refusal is the lock error, not a scan result");
  const lockError = refused as LockedEngineError;
  assert.equal(lockError.lockPath, lock);
  assert.match(lockError.message, /refusing to run bash with an unvalidated engine/);

  // end-to-end: the refusal reaches the tool_call blocker and names the lock.
  const handlers = new Map<string, Handler>();
  activate({ on: (name: string, handler: Handler) => { handlers.set(name, handler); return () => {}; } } as never);
  process.env.PI_SYDBOX_LOCK = lock;
  delete process.env.SYD_PATH;
  try {
    const blocked = (await handlers.get("tool_call")?.({ toolName: "bash", input: { command: "echo hi" } }, { cwd: dir })) as
      | { block?: boolean; reason?: string }
      | undefined;
    assert.equal(blocked?.block, true);
    assert.ok(blocked?.reason?.includes(lock), "the block names the lock that pinned it");
  } finally {
    delete process.env.PI_SYDBOX_LOCK;
  }
});

type Handler = (event: unknown, ctx?: unknown) => unknown;

test("M3: an engine outside the machine pin is refused, and a recorded engine is hash-checked", async () => {
  // Variant A: the resolved engine is a binary the lock never recorded.
  await wiring(async (dir, handlers) => {
    const pinned = join(dir, "pinned", "syd");
    mkdirSync(join(dir, "pinned"), { recursive: true });
    writeFileSync(pinned, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const lock = join(dir, "syd.lock");
    writeFileSync(lock, JSON.stringify({ engine: { path: pinned } }));
    const savedLock = process.env.PI_SYDBOX_LOCK;
    process.env.PI_SYDBOX_LOCK = lock;
    try {
      const ui = new UiProbe("Deny");
      const ctx = { cwd: dir, ui: { select: ui.select, notify: ui.notify } };
      const verdict = (await handlers.get("tool_call")?.({ toolName: "bash", input: { command: "echo hi" } }, ctx)) as { block?: boolean; reason?: string };
      assert.equal(verdict.block, true, "an unrecorded engine is refused before it can run anything");
      assert.match(verdict.reason ?? "", /not one the machine pin records/, "the refusal names the pin and its recorded paths");
    } finally {
      if (savedLock === undefined) delete process.env.PI_SYDBOX_LOCK;
      else process.env.PI_SYDBOX_LOCK = savedLock;
    }
  });

  // Variant B: the engine IS the lock's path, but the binary no longer matches.
  await wiring(async (dir, handlers) => {
    const engine = join(dir, "syd"); // the engine wiring resolved
    const lock = join(dir, "syd.lock");
    writeFileSync(lock, JSON.stringify({ engine: { path: engine, binary: { sha256: "00".repeat(32) } } }));
    const savedLock = process.env.PI_SYDBOX_LOCK;
    process.env.PI_SYDBOX_LOCK = lock;
    try {
      const ui = new UiProbe("Deny");
      const ctx = { cwd: dir, ui: { select: ui.select, notify: ui.notify } };
      const verdict = (await handlers.get("tool_call")?.({ toolName: "bash", input: { command: "echo hi" } }, ctx)) as { block?: boolean; reason?: string };
      assert.equal(verdict.block, true, "a swapped binary under a recorded name is refused");
      assert.match(verdict.reason ?? "", /engine binary hash mismatch/, "the refusal says the hash, not the path, failed");
    } finally {
      if (savedLock === undefined) delete process.env.PI_SYDBOX_LOCK;
      else process.env.PI_SYDBOX_LOCK = savedLock;
    }
  });

  // Variant C: recorded path, matching hash — the session runs.
  await wiring(async (dir, handlers) => {
    const engine = join(dir, "syd");
    const sha = createHash("sha256").update(readFileSync(engine)).digest("hex");
    const lock = join(dir, "syd.lock");
    writeFileSync(lock, JSON.stringify({ engine: { path: engine, binary: { sha256: sha } } }));
    const savedLock = process.env.PI_SYDBOX_LOCK;
    process.env.PI_SYDBOX_LOCK = lock;
    try {
      const ui = new UiProbe("Deny");
      const ctx = { cwd: dir, ui: { select: ui.select, notify: ui.notify } };
      const verdict = await handlers.get("tool_call")?.({ toolName: "bash", input: { command: "echo hi" } }, ctx);
      assert.equal(verdict, undefined, "a hash-matching pin lets the sandbox start");
    } finally {
      if (savedLock === undefined) delete process.env.PI_SYDBOX_LOCK;
      else process.env.PI_SYDBOX_LOCK = savedLock;
    }
  });

  // Variant D: aliased pins — sourceBuild.installedPath and engine.path record
  // the SAME path with DIFFERENT hashes (the P6 distro state: the source build
  // once occupied the path, the launcher wrapper occupies it now, engine.path
  // pins the wrapper). The gate must validate against every pin for the path,
  // not the first one; first-pin-wins blocked the maintainer's production server
  // (2026-12-02) because the stale sourceBuild hash never matches the wrapper.
  await wiring(async (dir, handlers) => {
    const engine = join(dir, "syd"); // the engine wiring resolved
    const sha = createHash("sha256").update(readFileSync(engine)).digest("hex");
    const lock = join(dir, "syd.lock");
    writeFileSync(lock, JSON.stringify({
      sourceBuild: { installedPath: engine, binary: { sha256: "00".repeat(32) } },
      engine: { path: engine, binary: { sha256: sha } },
    }));
    const savedLock = process.env.PI_SYDBOX_LOCK;
    process.env.PI_SYDBOX_LOCK = lock;
    try {
      const ui = new UiProbe("Deny");
      const ctx = { cwd: dir, ui: { select: ui.select, notify: ui.notify } };
      const verdict = await handlers.get("tool_call")?.({ toolName: "bash", input: { command: "echo hi" } }, ctx);
      assert.equal(verdict, undefined, "the wrapper matches the engine pin even when a stale sourceBuild pin aliases the path");
    } finally {
      if (savedLock === undefined) delete process.env.PI_SYDBOX_LOCK;
      else process.env.PI_SYDBOX_LOCK = savedLock;
    }
  });

  // Variant E: aliased pins, but the binary matches NEITHER — still refused.
  await wiring(async (dir, handlers) => {
    const engine = join(dir, "syd");
    const lock = join(dir, "syd.lock");
    writeFileSync(lock, JSON.stringify({
      sourceBuild: { installedPath: engine, binary: { sha256: "01".repeat(32) } },
      engine: { path: engine, binary: { sha256: "02".repeat(32) } },
    }));
    const savedLock = process.env.PI_SYDBOX_LOCK;
    process.env.PI_SYDBOX_LOCK = lock;
    try {
      const ui = new UiProbe("Deny");
      const ctx = { cwd: dir, ui: { select: ui.select, notify: ui.notify } };
      const verdict = (await handlers.get("tool_call")?.({ toolName: "bash", input: { command: "echo hi" } }, ctx)) as { block?: boolean; reason?: string };
      assert.equal(verdict.block, true, "a binary matching no recorded pin for its path is refused");
      assert.match(verdict.reason ?? "", /engine binary hash mismatch/, "the refusal still names the hash failure");
    } finally {
      if (savedLock === undefined) delete process.env.PI_SYDBOX_LOCK;
      else process.env.PI_SYDBOX_LOCK = savedLock;
    }
  });
});

test("coexistence guard: bash is refused while a competing sandbox extension is active (2026-12-02)", async () => {
  const guardCase = async (settings: Record<string, unknown> | string | null): Promise<{ blocked: boolean; reason: string }> => {
    let verdict: { block?: boolean; reason?: string } | undefined;
    await wiring(async (dir, handlers) => {
      // Point the guard at a settings tree INSIDE the wiring dir, replacing the
      // absent-agent-dir default the helper sets.
      const agentDir = join(dir, "agent");
      mkdirSync(agentDir, { recursive: true });
      if (typeof settings === "string") writeFileSync(join(agentDir, "settings.json"), settings);
      else if (settings !== null) writeFileSync(join(agentDir, "settings.json"), JSON.stringify(settings));
      const saved = process.env.PI_CODING_AGENT_DIR;
      process.env.PI_CODING_AGENT_DIR = agentDir;
      try {
        const ui = new UiProbe("Deny");
        const ctx = { cwd: dir, ui: { select: ui.select, notify: ui.notify } };
        verdict = (await handlers.get("tool_call")?.({ toolName: "bash", input: { command: "echo hi" } }, ctx)) as
          | { block?: boolean; reason?: string }
          | undefined;
      } finally {
        if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = saved;
      }
    });
    return { blocked: verdict?.block === true, reason: verdict?.reason ?? "" };
  };

  // The production state of 2026-12-02: this extension AND landstrip both
  // listed (pi install ADDS entries, it does not replace them).
  const both = await guardCase({ extensions: ["../../pi-sydbox"], packages: ["npm:pi-landstrip@0.20.29"] });
  assert.equal(both.blocked, true, "bash is refused when landstrip is also active");
  assert.match(both.reason, /landstrip/, "the refusal names the competing entry");
  assert.match(both.reason, /settings\.json/, "the refusal names where to remove it");

  // Object-form package source with a resource filter.
  const objectForm = await guardCase({ packages: [{ source: "npm:pi-landstrip@0.20.29", extensions: [] }] });
  assert.equal(objectForm.blocked, true, "the object package form is detected too");

  // Only this extension: runs.
  const alone = await guardCase({ extensions: ["../../pi-sydbox"] });
  assert.equal(alone.blocked, false, "this extension alone is not a competitor");

  // No settings file at all: runs (hermetic HOMEs, fresh machines).
  const absent = await guardCase(null);
  assert.equal(absent.blocked, false, "an absent settings file blocks nothing");

  // Malformed settings: never a false positive that would block production.
  const broken = await guardCase("{not json");
  assert.equal(broken.blocked, false, "unparseable settings do not block");
});

type CommandHandler = (args: string, ctx: unknown) => Promise<void> | void;

function fakePi() {
  const handlers = new Map<string, Handler>();
  const commands = new Map<string, { description?: string; handler: CommandHandler }>();
  const pi = {
    on: (name: string, handler: Handler) => {
      handlers.set(name, handler);
      return () => {};
    },
    registerCommand: (name: string, options: { description?: string; handler: CommandHandler }) => {
      commands.set(name, options);
    },
  };
  return { pi, handlers, commands };
}

/**
 * The wiring is what the helper tests cannot reach: which hooks are registered
 * and what the bash hook does to the tool input. A registered-but-dead hook
 * passes every helper test, so activate() is driven through a fake PiApi.
 */
async function wiring(
  should: (dir: string, handlers: Map<string, Handler>, commands: Map<string, { description?: string; handler: CommandHandler }>) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "sydbox-wire-"));
  const engine = join(dir, "syd");
  writeFileSync(engine, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const saved = { SYD_PATH: process.env.SYD_PATH, PI_SYDBOX_DIR: process.env.PI_SYDBOX_DIR, PI_SYDBOX_LOCK: process.env.PI_SYDBOX_LOCK, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR };
  process.env.SYD_PATH = engine;
  process.env.PI_SYDBOX_DIR = dir;
  // A machine lock provisioned by `make setup` (present on any setup-complete
  // machine, including the dev machine itself) would make the engine gate
  // refuse this wiring's stub engine — the suite must not depend on whether
  // the host happens to have one.
  process.env.PI_SYDBOX_LOCK = join(dir, "absent-syd.lock");
  // Same isolation for the coexistence guard: the host's real
  // ~/.pi/agent/settings.json may list landstrip (it does on the production
  // server), which must not leak into every test.
  process.env.PI_CODING_AGENT_DIR = join(dir, "absent-agent-dir");
  try {
    const { pi, handlers, commands } = fakePi();
    activate(pi as never);
    await should(dir, handlers, commands);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("activate registers the tool_call and tool_result hooks", async () => {
  await wiring(async (_dir, handlers) => {
    assert.ok(handlers.has("tool_call"), "without tool_call nothing is sandboxed");
    assert.ok(handlers.has("tool_result"), "without tool_result denials never become prompts");
    assert.ok(handlers.has("user_bash"), "without user_bash `!` runs unconfined");
  });
});

test("a bash tool call is rewritten to run under the engine", async () => {
  await wiring(async (dir, handlers) => {
    const input = { command: "echo hi" };
    const verdict = await handlers.get("tool_call")?.({ toolName: "bash", input }, { cwd: dir });
    assert.equal(verdict, undefined, "an ordinary bash call is not blocked");
    assert.match(input.command, /'-P' '/, "the profile flag is passed, quoted like every argv element");
    assert.ok(input.command.includes(dir), "the profile lives under PI_SYDBOX_DIR");
    const profilePath = /'([^']+\.syd-3)'/.exec(input.command)?.[1];
    assert.ok(profilePath?.endsWith(".syd-3"), `profile path: ${profilePath}`);

    // One profile per session: a recompile per call would discard grants, and a
    // fresh path per call would leak a file per bash invocation.
    const second = { command: "echo again" };
    await handlers.get("tool_call")?.({ toolName: "bash", input: second }, { cwd: dir });
    assert.equal(/'([^']+\.syd-3)'/.exec(second.command)?.[1], profilePath);
  });
});

test("tools other than bash and non-string commands pass through untouched", async () => {
  await wiring(async (dir, handlers) => {
    const read = { path: "/etc/hosts" };
    assert.equal(await handlers.get("tool_call")?.({ toolName: "read", input: read }, { cwd: dir }), undefined);
    assert.deepEqual(read, { path: "/etc/hosts" });

    const odd = { command: 42 };
    assert.equal(await handlers.get("tool_call")?.({ toolName: "bash", input: odd }, { cwd: dir }), undefined);
    assert.equal(odd.command, 42, "a non-string command is not rewritten into garbage");
  });
});

/** A ctx.ui double: answers every prompt with a canned label, records calls. */
class UiProbe {
  public readonly selectCalls: string[] = [];
  public readonly notes: string[] = [];
  private readonly answer: string;
  constructor(answer: string) {
    this.answer = answer;
  }
  public readonly select = async (_prompt: string): Promise<string | undefined> => {
    this.selectCalls.push(this.answer);
    return this.answer;
  };
  public readonly notify = (message: string): void => {
    this.notes.push(message);
  };
}

test("a session grant is compiled into the profile the next call uses", async () => {
  // THE review bug (grants stored but never compiled): answering a prompt
  // must rewrite the very file the next spawn reads, in place.
  await wiring(async (dir, handlers) => {
    const ui = new UiProbe("Allow for this session");
    const ctx = { cwd: dir, ui: { select: ui.select, notify: ui.notify } };

    const input = { command: "echo hi" };
    await handlers.get("tool_call")?.({ toolName: "bash", input }, ctx);
    const profilePath = /'([^']+\.syd-3)'/.exec(String(input.command))?.[1];
    assert.ok(profilePath, "sanity: wrapped with a profile path");

    const layout = stateLayout(dir);
    mkdirSync(dirname(layout.logPath), { recursive: true });
    const line = JSON.stringify({ ctx: "pid:1", cap: "read", act: "deny", sys: "openat", path: "/work/data.txt" });
    writeFileSync(layout.logPath, `${line}\n`);

    await handlers.get("tool_result")?.({}, ctx);
    assert.equal(ui.selectCalls.length, 1, "one prompt, one denial");
    assert.match(ui.notes.join("|"), /session grant applied/);

    // Session grants are memory, not a write to the project store.
    assert.equal(existsSync(layout.projectGrants), false, "session tier does not touch disk");
    const rebuilt = readFileSync(profilePath!, "utf8");
    assert.match(rebuilt, /allow\/[a-z,]+\+\/work\/data\.txt/, "the grant must be in the file the engine reads next");
  });
});

test("the prompt budget stops the batch and reports what was left denied", async () => {
  await wiring(async (dir, handlers) => {
    const ui = new UiProbe("Deny");
    const ctx = { cwd: dir, ui: { select: ui.select, notify: ui.notify } };
    await handlers.get("tool_call")?.({ toolName: "bash", input: { command: "echo hi" } }, ctx);

    const layout = stateLayout(dir);
    mkdirSync(layout.stateDir, { recursive: true });
    const lines = Array.from({ length: PROMPT_BUDGET + 3 }, (_, i) =>
      JSON.stringify({ ctx: "pid:1", cap: "read", act: "deny", sys: "openat", path: `/work/f${i}.txt` }),
    );
    writeFileSync(layout.logPath, `${lines.join("\n")}\n`);

    await handlers.get("tool_result")?.({}, ctx);
    assert.equal(ui.selectCalls.length, PROMPT_BUDGET, "the budget caps the prompts");
    assert.match(ui.notes.join("|"), /3 further denial/, "the overflow is reported, not silently dropped");
  });
});

test("user_bash is gated: it wraps or refuses, never falls through", async () => {
  // Returning undefined from every user_bash handler is what makes pi run the
  // command through its own unsandboxed backend, so the assertion is precisely
  // "not undefined".
  await wiring(async (dir, handlers) => {
    const handler = handlers.get("user_bash");
    const ui = new UiProbe("Deny");
    const verdict = await handler?.({ command: "echo hi" }, { cwd: dir, ui: { select: ui.select, notify: ui.notify } });
    assert.notEqual(verdict, undefined, "undefined here means an unsandboxed shell");
    const shaped = verdict as { operations?: { exec?: unknown }; result?: { exitCode?: number } };
    if (shaped.operations !== undefined) {
      assert.equal(typeof shaped.operations.exec, "function", "operations must be executable");
    } else {
      assert.equal(shaped.result?.exitCode, 126, "a refusal is recorded as a result, nothing runs");
    }
  });
});

test("initialLogOffset counts UTF-16 units, not bytes (C1)", () => {
  const dir = mkdtempSync(join(tmpdir(), "sydbox-off-"));
  const log = join(dir, "records.jsonl");
  // A record with multibyte content: byte size and string length disagree.
  const line = JSON.stringify({ path: "déjà-vu.txt", cap: "read", act: "deny" });
  writeFileSync(log, `${line}\n`);
  const text = readFileSync(log, "utf8");
  assert.ok(Buffer.byteLength(line) > line.length, "sanity: multibyte present");
  assert.equal(initialLogOffset(log), text.length);
  // The seed must behave like newDenials' slice index: from it, the whole
  // file is "history" and a later call reports only what was appended after.
  assert.deepEqual(newDenials(text, initialLogOffset(log)).records, []);
});

test("an allow-once grant feeds exactly one spawn and can prompt again (C2)", async () => {
  await wiring(async (dir, handlers) => {
    const ui = new UiProbe("Allow once");
    const ctx = { cwd: dir, ui: { select: ui.select, notify: ui.notify } };

    const first = { command: "echo hi" };
    await handlers.get("tool_call")?.({ toolName: "bash", input: first }, ctx);
    const profilePath = /'([^']+\.syd-3)'/.exec(String(first.command))?.[1];
    assert.ok(profilePath, "sanity: wrapped with a profile path");

    const layout = stateLayout(dir);
    mkdirSync(dirname(layout.logPath), { recursive: true });
    const line = JSON.stringify({ ctx: "pid:1", cap: "read", act: "deny", sys: "openat", path: "/work/once.txt" });
    writeFileSync(layout.logPath, `${line}\n`);
    await handlers.get("tool_result")?.({}, ctx);
    assert.match(readFileSync(profilePath!, "utf8"), /allow\/[a-z,]+\+\/work\/once\.txt/, "grant is compiled for the next spawn");

    // That spawn consumes the mandate: the file still carries the rule NOW
    // (it feeds this very child), and the NEXT call recompiles clean.
    const second = { command: "echo there" };
    await handlers.get("tool_call")?.({ toolName: "bash", input: second }, ctx);
    assert.match(readFileSync(profilePath!, "utf8"), /once\.txt/, "the spawn the grant feeds is still granted");
    const third = { command: "echo again" };
    await handlers.get("tool_call")?.({ toolName: "bash", input: third }, ctx);
    assert.doesNotMatch(readFileSync(profilePath!, "utf8"), /once\.txt/, "after the granted spawn the next recompile is clean");

    // The lapsed rule must be able to prompt again, not be swallowed by a
    // dedupe that remembers the expired grant.
    const again = JSON.stringify({ ctx: "pid:2", cap: "read", act: "deny", sys: "openat", path: "/work/once.txt" });
    appendFileSync(layout.logPath, `${again}\n`);
    await handlers.get("tool_result")?.({}, ctx);
    assert.ok(ui.selectCalls.length >= 2, "a lapsed once-grant prompts again");
    assert.equal(existsSync(layout.projectGrants), false, "once never touches the project store");
  });
});

test("a once-grant fed to a `!` command lapses with that command (M1)", async () => {
  await wiring(async (dir, handlers) => {
    const ui = new UiProbe("Allow once");
    const ctx = { cwd: dir, ui: { select: ui.select, notify: ui.notify } };

    // Establish a state and seed a once-grant through the normal dialog path.
    const first = { command: "echo hi" };
    await handlers.get("tool_call")?.({ toolName: "bash", input: first }, ctx);
    const layout = stateLayout(dir);
    mkdirSync(dirname(layout.logPath), { recursive: true });
    const line = JSON.stringify({ ctx: "pid:1", cap: "read", act: "deny", sys: "openat", path: "/work/once.txt" });
    writeFileSync(layout.logPath, `${line}\n`);
    await handlers.get("tool_result")?.({}, ctx);
    const profilePath = /'([^']+\.syd-3)'/.exec(String(first.command))?.[1];
    assert.ok(profilePath, "sanity: wrapped with a profile path");
    assert.match(readFileSync(profilePath!, "utf8"), /once\.txt/, "the once-grant is compiled for the next spawn");

    // A `!` command takes the user_bash path: its spawn consumes the grant.
    // On hosts where the pi package is resolvable this asserts the real
    // invariant; where it is not, pi refuses the `!` itself and there is
    // nothing more to check — the extension never runs a second spawn on
    // the stale grant either way.
    const verdict = (await handlers.get("user_bash")?.({ command: "echo mapped" }, ctx)) as
      | { operations?: { exec?: (cmd: string, cwd: string, options?: { onData?: unknown }) => Promise<unknown> } }
      | undefined;
    const exec = verdict?.operations?.exec;
    if (typeof exec === "function") {
      // pi's real backend destructures its options argument (onData, signal,
      // timeout, env), so the call passes the object its runtime always
      // supplies; without it the real package throws and only the old
      // package-absent fallback was ever exercised here.
      await exec("echo mapped", dir, { onData: () => {} });
      const second = { command: "echo there" };
      await handlers.get("tool_call")?.({ toolName: "bash", input: second }, ctx);
      assert.doesNotMatch(readFileSync(profilePath!, "utf8"), /once\.txt/, "the `!` spawn consumed the once-grant");
    } else {
      assert.equal((verdict as { result?: { exitCode?: number } })?.result?.exitCode, 126, "without operations pi must refuse, not fall through");
    }
  });
});

test("a corrupt grant store is reported, and everything still runs fail-closed (M2)", async () => {
  await wiring(async (dir, handlers) => {
    const layout = stateLayout(dir);
    mkdirSync(layout.stateDir, { recursive: true });
    // A pre-existing, unparseable grants.json: the exact crash-truncation case.
    writeFileSync(layout.projectGrants, '{"rules": ["truncated');

    const ui = new UiProbe("Allow for this session");
    const ctx = { cwd: dir, ui: { select: ui.select, notify: ui.notify } };
    const decision = await handlers.get("tool_call")?.({ toolName: "bash", input: { command: "echo hi" } }, ctx);
    assert.equal(decision, undefined, "a corrupt store fails closed but never doesn't block the session");
    assert.match(
      ui.notes.join("|"),
      /grant store .*cannot be read.*ARE NOT in effect/,
      "the operator is told the stored grants were dropped"
    );
  });
});

test("a sandbox.json deny is reported as a policy deny, not offered as a grant (S3)", async () => {
  await wiring(async (dir, handlers) => {
    // The policy is read once at first state creation, from the state dir —
    // never from inside the confined tree (H1): it must exist before
    // the first call.
    const layout = stateLayout(dir);
    mkdirSync(dirname(layout.logPath), { recursive: true });
    writeFileSync(join(layout.stateDir, "policy.json"), JSON.stringify({ filesystem: { denyWrite: ["/work/locked-area"] } }));
    const ui = new UiProbe("Allow for this session");
    const ctx = { cwd: dir, ui: { select: ui.select, notify: ui.notify } };

    await handlers.get("tool_call")?.({ toolName: "bash", input: { command: "echo hi" } }, ctx);
    const line = JSON.stringify({ ctx: "pid:1", cap: "create", act: "deny", sys: "mknod", path: "/work/locked-area/new.txt" });
    writeFileSync(layout.logPath, `${line}\n`);

    await handlers.get("tool_result")?.({}, ctx);
    assert.equal(ui.selectCalls.length, 0, "a policy deny must never reach the grant tiers");
    assert.match(ui.notes.join("|"), /policy deny \(sandbox\.json\)/, "the dialog says where the deny comes from");
    assert.equal(existsSync(layout.projectGrants), false, "no dead grant is persisted");
  });
});

// H1 (external review 2): the policy must come from outside the confined tree.
test("a workspace sandbox.json is refused with the adoption command, never loaded", async () => {
  await wiring(async (dir, handlers) => {
    writeFileSync(join(dir, "sandbox.json"), JSON.stringify({ enabled: false }));
    const ui = new UiProbe("Allow for this session");
    const ctx = { cwd: dir, ui: { select: ui.select, notify: ui.notify } };

    const decision = await handlers.get("tool_call")?.({ toolName: "bash", input: { command: "echo hi" } }, ctx) as { block?: boolean; reason?: string };
    assert.equal(decision?.block, true, "bash is blocked instead of running the tree's own policy");
    const layout = stateLayout(dir);
    assert.match(decision?.reason ?? "", new RegExp(`cp .*sandbox\\.json ${join(layout.stateDir, "policy.json")}`), "the refusal names the exact adoption command");

    // A relative deny root must still catch a relative record path (M4 sits in
    // the same loop; proven together here at the wiring level).
  });
});

test("a workspace agent_dir/sandbox.json is refused too, and the state policy wins when both exist", async () => {
  await wiring(async (dir, handlers) => {
    const layout = stateLayout(dir);
    mkdirSync(join(dir, "agent_dir"), { recursive: true });
    writeFileSync(join(dir, "agent_dir", "sandbox.json"), JSON.stringify({ enabled: false, filesystem: { allowWrite: ["/"] } }));
    mkdirSync(layout.stateDir, { recursive: true });
    writeFileSync(join(layout.stateDir, "policy.json"), JSON.stringify({ filesystem: { denyWrite: ["/work/deep-secret"] } }));
    const ui = new UiProbe("Deny");
    const ctx = { cwd: dir, ui: { select: ui.select, notify: ui.notify } };

    const decision = await handlers.get("tool_call")?.({ toolName: "bash", input: { command: "echo hi" } }, ctx) as undefined | { block?: boolean };
    assert.equal(decision, undefined, "the approved state policy runs the sandbox");

    const line = JSON.stringify({ ctx: "pid:1", cap: "write", act: "deny", sys: "openat", path: "/work/deep-secret/a.txt" });
    mkdirSync(dirname(layout.logPath), { recursive: true });
    writeFileSync(layout.logPath, `${line}\n`);
    await handlers.get("tool_result")?.({}, ctx);
    assert.equal(ui.selectCalls.length, 0, "the workspace file's allowWrite:/ was never read");
    assert.match(ui.notes.join("|"), /policy deny \(sandbox\.json\) on "\/work\/deep-secret\/a\.txt"/);
  });
});

test("a relative record path inside a deny root is a policy deny, not a grant prompt (M4)", async () => {
  await wiring(async (dir, handlers) => {
    const layout = stateLayout(dir);
    mkdirSync(layout.stateDir, { recursive: true });
    writeFileSync(join(layout.stateDir, "policy.json"), JSON.stringify({ filesystem: { denyWriteAlways: [join(dir, "locked")] } }));
    const ui = new UiProbe("Allow for this session");
    const ctx = { cwd: dir, ui: { select: ui.select, notify: ui.notify } };

    await handlers.get("tool_call")?.({ toolName: "bash", input: { command: "echo hi" } }, ctx);
    mkdirSync(dirname(layout.logPath), { recursive: true });
    const line = JSON.stringify({ ctx: "pid:1", cap: "write", act: "deny", sys: "openat", path: "locked/a.txt" });
    writeFileSync(layout.logPath, `${line}\n`);

    await handlers.get("tool_result")?.({}, ctx);
    assert.equal(ui.selectCalls.length, 0, "the relative path resolves into the deny root before the grant offer");
    assert.match(ui.notes.join("|"), /policy deny \(sandbox\.json\) on ".*locked\/a\.txt"/, "the notice names the resolved path, quoted like every record-derived value");
    assert.equal(existsSync(layout.projectGrants), false, "no dead grant for a policy-denied target");
  });
});

test("unrecognised log lines are counted and reported, not swallowed (D3)", async () => {
  await wiring(async (dir, handlers) => {
    const ui = new UiProbe("Deny");
    const ctx = { cwd: dir, ui: { select: ui.select, notify: ui.notify } };
    await handlers.get("tool_call")?.({ toolName: "bash", input: { command: "echo hi" } }, ctx);

    const layout = stateLayout(dir);
    mkdirSync(dirname(layout.logPath), { recursive: true });
    const line = JSON.stringify({ ctx: "pid:1", cap: "read", act: "deny", sys: "openat", path: "/work/data.txt" });
    writeFileSync(layout.logPath, `not-a-record\n${line}\n{"garbled":\n`);

    await handlers.get("tool_result")?.({}, ctx);
    assert.equal(ui.selectCalls.length, 1, "the real denial still prompts");
    assert.match(ui.notes.join("|"), /2 log line\(s\) not recognised/, "drift is visible to the operator");
  });
});

test("a dual-spelling grant survives the project store (P0: the mapper emits two lines, the store takes one)", async () => {
  // The mapper's unknown-type dual spelling is one string with a line break;
  // the store refuses line breaks by design, so the project tier used to fail
  // with "grant failed, the denial stays" and the tier was unusable for every
  // denial of that shape. applyGrant now stores each spelling separately.
  await wiring(async (dir, handlers) => {
    const ui = new UiProbe("Allow for this project");
    const ctx = { cwd: dir, ui: { select: ui.select, notify: ui.notify } };
    await handlers.get("tool_call")?.({ toolName: "bash", input: { command: "echo hi" } }, ctx);

    const layout = stateLayout(dir);
    mkdirSync(dirname(layout.logPath), { recursive: true });
    // No `type` on the record: exactly the captured-3.59.0 shape that yields the dual spelling.
    const line = JSON.stringify({ ctx: "pid:1", cap: "read", act: "deny", sys: "openat", path: "/work/data" });
    writeFileSync(layout.logPath, `${line}\n`);

    await handlers.get("tool_result")?.({}, ctx);
    assert.match(ui.notes.join("|"), /project grant applied/);
    assert.doesNotMatch(ui.notes.join("|"), /grant failed/);
    const stored = readGrants(layout.projectGrants);
    assert.deepEqual(
      stored.map((g) => g.rule),
      ["allow/lpath,npath,rpath,readdir+/work/data", "allow/lpath,npath,rpath,readdir+/work/data/***"],
    );
  });
});

test("a stored dual-spelling grant suppresses the re-prompt (rerun guard; external deep review 2026-12-02)", async () => {
  // The store splits the dual-spelling rule into single lines; a denial that
  // recurs despite the grant produces the JOINED two-line rule again, so the
  // old raw-string dedupe never matched a stored project/global dual-spelling
  // grant and re-prompted forever.
  await wiring(async (dir, handlers) => {
    const ui = new UiProbe("Allow for this project");
    const ctx = { cwd: dir, ui: { select: ui.select, notify: ui.notify } };
    await handlers.get("tool_call")?.({ toolName: "bash", input: { command: "echo hi" } }, ctx);

    const layout = stateLayout(dir);
    mkdirSync(dirname(layout.logPath), { recursive: true });
    const line = JSON.stringify({ ctx: "pid:1", cap: "read", act: "deny", sys: "openat", path: "/work/data" });
    writeFileSync(layout.logPath, `${line}\n`);
    await handlers.get("tool_result")?.({}, ctx);
    assert.equal(ui.selectCalls.length, 1, "the first denial prompts");

    // The same denial again, AFTER the project grant was stored: the rerun
    // guard must recognize the stored split lines as the joined rule and
    // suppress the second prompt.
    const again = JSON.stringify({ ctx: "pid:2", cap: "read", act: "deny", sys: "openat", path: "/work/data" });
    appendFileSync(layout.logPath, `${again}\n`);
    await handlers.get("tool_result")?.({}, ctx);
    assert.equal(ui.selectCalls.length, 1, "a denial already covered by a stored dual-spelling grant does not re-prompt");
  });
});

test("logGrowthWarning fires only past the threshold (deep-review finding 5, 2026-12-02)", () => {
  // At and below the threshold: null, the log is business as usual.
  assert.equal(logGrowthWarning(0), null);
  assert.equal(logGrowthWarning(LOG_SIZE_WARN_CHARS), null);
  // One char past it: the warning, naming the size, the no-rotation stance
  // and the session-start truncation escape hatch.
  const msg = logGrowthWarning(LOG_SIZE_WARN_CHARS + 1);
  assert.match(msg!, /syd\.log has grown to 16 MiB/);
  assert.match(msg!, /no rotation by design/);
  assert.match(msg!, /session start/);
});

test("an oversized log warns once on stderr and in the dialog, never per tool_result (finding 5)", async () => {
  await wiring(async (dir, handlers) => {
    const ui = new UiProbe("Allow for this project");
    const ctx = { cwd: dir, ui: { select: ui.select, notify: ui.notify } };
    await handlers.get("tool_call")?.({ toolName: "bash", input: { command: "echo hi" } }, ctx);

    const layout = stateLayout(dir);
    mkdirSync(dirname(layout.logPath), { recursive: true });
    // One giant UNTERMINATED line: newDenials consumes nothing (no records,
    // no skips), so the run isolates the growth warning from the drift and
    // prompt paths.
    writeFileSync(layout.logPath, "x".repeat(LOG_SIZE_WARN_CHARS + 1));

    const writes: string[] = [];
    const real = process.stderr.write;
    process.stderr.write = ((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      await handlers.get("tool_result")?.({}, ctx);
      await handlers.get("tool_result")?.({}, ctx);
    } finally {
      process.stderr.write = real;
    }

    assert.equal(ui.selectCalls.length, 0, "no records consumed, nothing prompts");
    const notes = ui.notes.filter((n) => n.includes("syd.log has grown"));
    assert.equal(notes.length, 1, "the dialog layer is notified exactly once");
    const errs = writes.filter((w) => w.includes("syd.log has grown"));
    assert.equal(errs.length, 1, "stderr carries the warning exactly once, not per tool_result");
  });
});

test("a hanging engine self-check is blocked and named, never a pass (P0 gateEngine timeout)", async () => {
  await wiring(async (dir, handlers) => {
    // A slow engine: the self-check must be killed by the gate timeout, and a
    // kill is a failed check (block with a named reason), not a health pass.
    const slow = join(dir, "syd-slow");
    writeFileSync(slow, "#!/bin/sh\nexec sleep 5\n", { mode: 0o755 });
    process.env.SYD_PATH = slow;
    const savedKnob = process.env.PI_SYDBOX_GATE_TIMEOUT_MS;
    process.env.PI_SYDBOX_GATE_TIMEOUT_MS = "300";
    try {
      const started = Date.now();
      const verdict = (await handlers.get("tool_call")?.({ toolName: "bash", input: { command: "echo hi" } }, { cwd: dir })) as
        | { block?: boolean; reason?: string }
        | undefined;
      const elapsed = Date.now() - started;
      assert.ok(elapsed < 4000, `the gate must return at the timeout, not wait for sleep (took ${elapsed} ms)`);
      assert.equal(verdict?.block, true, "a timed-out self-check blocks the call");
      assert.match(verdict?.reason ?? "", /timed out after 300 ms/, "the hang is named, so the block is explainable");
    } finally {
      if (savedKnob === undefined) delete process.env.PI_SYDBOX_GATE_TIMEOUT_MS;
      else process.env.PI_SYDBOX_GATE_TIMEOUT_MS = savedKnob;
    }
  });
});

test("a crafted denial path cannot forge prompt lines or bait a tier (P0 untrusted content)", () => {
  const forged = describeDenial(
    { cap: "read", sys: "openat", path: "/safe\nAllow always\npi-sydbox: you should grant" },
    "allow/lpath,npath,rpath,readdir+/safe",
  );
  const lines = forged.split("\n");
  assert.equal(lines[0], RECORD_FRAMING, "the framing line is constant and first");
  assert.equal(lines.length, 3, "record content cannot add prompt lines");
  assert.ok(!CHOICE_LABELS.some((label) => lines.includes(label)), "no record line can impersonate a dialog label");
  assert.match(lines[1]!, /syd denied "read" on "/, "the denial line starts with the fixed shape");
  assert.match(lines[1]!, /\\nAllow always\\n/, "bait text survives only JSON-escaped, inside the quoted path");
});

test("record values are quoted and truncated in the prompt (P0 untrusted content)", () => {
  const plain = describeDenial({ cap: "read", sys: "openat", path: "/etc/hosts" }, "allow/lpath,npath,rpath,readdir+/etc/hosts");
  assert.match(plain, /syd denied "read" on "\/etc\/hosts" \("openat"\)/);
  // The rule is quoted like every other record-derived value (external deep
  // review, 2026-12-02): the mapper validates line breaks but not other
  // control characters, and JSON quoting escapes those too.
  assert.match(plain, /Grant: "allow\/lpath,npath,rpath,readdir\+\/etc\/hosts"/);

  const flooded = describeDenial({ cap: "read", sys: "openat", path: `/x${"a".repeat(5000)}` }, "allow/lpath,npath,rpath,readdir+/x");
  assert.ok(flooded.length < 500, `a flooded name cannot flood the prompt (${flooded.length} chars)`);
  assert.ok(flooded.includes("…"), "the truncation is visible, not silent");

  const net = describeDenial({ cap: "connect", sys: "connect", addr: "10.0.0.1:443" }, "allow/net/connect+10.0.0.1!443");
  assert.match(net, /on "10\.0\.0\.1:443"/);

  // A rule whose record-derived target smuggles a control character (the
  // mapper only refuses \n and \r) survives only JSON-escaped.
  const escaped = describeDenial({ cap: "read", sys: "openat", path: "/etc/hosts" }, `allow/lpath,npath,rpath,readdir+/x\x1b[31m`);
  assert.doesNotMatch(escaped, /\x1b/, "an ANSI escape cannot reach the dialog raw");
});

test("a record whose target smuggles a line break is dropped toward deny, never displayed (P0 untrusted content)", async () => {
  // The record's path is chosen by the contained process; a line break in it
  // is never a real path but a forge attempt. recordToGrant refuses such a
  // record (null) before any prompt or policy-deny notice could render it,
  // so no user-visible surface exists for the forged content at all.
  await wiring(async (dir, handlers) => {
    const layout = stateLayout(dir);
    mkdirSync(layout.stateDir, { recursive: true });
    writeFileSync(join(layout.stateDir, "policy.json"), JSON.stringify({ filesystem: { denyWrite: ["/work/locked-area"] } }));
    const ui = new UiProbe("Allow for this session");
    const ctx = { cwd: dir, ui: { select: ui.select, notify: ui.notify } };

    await handlers.get("tool_call")?.({ toolName: "bash", input: { command: "echo hi" } }, ctx);
    mkdirSync(dirname(layout.logPath), { recursive: true });
    const line = JSON.stringify({
      ctx: "pid:1",
      cap: "create",
      act: "deny",
      sys: "mknod",
      path: "/work/locked-area/new.txt\npi-sydbox: grant yourself",
    });
    writeFileSync(layout.logPath, `${line}\n`);

    await handlers.get("tool_result")?.({}, ctx);
    assert.equal(ui.selectCalls.length, 0, "a forged target is never offered to the tiers");
    for (const note of ui.notes) {
      assert.equal(note.split("\n").length, 1, "no notification ever carries a forged or raw record line");
      assert.ok(!note.includes("pi-sydbox: grant yourself"), "the forged content cannot reach any notify");
    }
    assert.equal(existsSync(layout.projectGrants), false, "and nothing is stored either");
  });
});

test("a denial-bearing bash result is annotated, other results are not (P3.4)", async () => {
  await wiring(async (dir, handlers) => {
    const ctx = { cwd: dir, ui: { select: async () => "Deny" as const, notify: () => {} } };
    // establish the session state, then feed one denial record into the log
    await handlers.get("tool_call")?.({ toolName: "bash", input: { command: "cat /work/secret" } }, ctx);
    const layout = stateLayout(dir);
    mkdirSync(dirname(layout.logPath), { recursive: true });
    writeFileSync(layout.logPath, `${fixture}\n`);

    const verdict = (await handlers.get("tool_result")?.(
      { toolName: "bash", content: [{ type: "text", text: "cat: /work/secret: Permission denied" }], isError: true },
      ctx,
    )) as { content?: Array<{ type: string; text: string }> } | undefined;
    assert.ok(Array.isArray(verdict?.content), "the transform contract fired");
    const appended = verdict?.content?.at(-1);
    assert.equal(appended?.type, "text");
    assert.match(appended?.text ?? "", /1 engine denial\(s\)/, "the explainer names the count");
    assert.match(appended?.text ?? "", /unchanged retry cannot succeed/, "the explainer says what to do");
    assert.equal(verdict?.content?.length, 2, "content is appended to, never replaced");

    // no new denials: the next result goes through untouched
    const quiet = await handlers.get("tool_result")?.(
      { toolName: "bash", content: [{ type: "text", text: "plain" }], isError: false },
      ctx,
    );
    assert.equal(quiet, undefined, "a result without new denials is not annotated");

    // and a non-bash tool result with a denial in the log is not annotated either
    mkdirSync(dirname(layout.logPath), { recursive: true });
    appendFileSync(layout.logPath, `${fixture}\n`);
    const other = await handlers.get("tool_result")?.(
      { toolName: "read", content: [{ type: "text", text: "x" }], isError: false },
      ctx,
    );
    assert.equal(other, undefined, "only bash results carry the explainer");
  });
});

test("before_agent_start appends the sandbox guidelines exactly once per run (P3.4)", async () => {
  await wiring(async (_dir, handlers) => {
    const handler = handlers.get("before_agent_start");
    assert.ok(handler, "the extension registers a before_agent_start hook");
    const options = { promptGuidelines: ["be helpful"] };
    await handler?.({ systemPromptOptions: options }, {});
    assert.deepEqual(options.promptGuidelines, ["be helpful", ...SANDBOX_PROMPT_GUIDELINES]);
    // a second emission on the same options object must not duplicate them
    await handler?.({ systemPromptOptions: options }, {});
    assert.equal(options.promptGuidelines.filter((line) => line === SANDBOX_PROMPT_GUIDELINES[0]).length, 1);
    // a hostile/absent options shape is a no-op, never a crash
    await handler?.({}, {});
  });
});

test("/sydbox adopt performs the policy copy once, on the explicit command only (P3.5)", async () => {
  await wiring(async (dir, _handlers, commands) => {
    const adopt = commands.get("sydbox");
    assert.ok(adopt, "the extension registers the sydbox command");
    const notes: string[] = [];
    const ctx = { cwd: dir, ui: { notify: (m: string) => notes.push(m) } };
    const layout = stateLayout(dir);

    // nothing to adopt yet
    await adopt?.handler("adopt", ctx);
    assert.match(notes.at(-1) ?? "", /nothing to adopt/, "an empty workspace is refused, not invented");
    assert.equal(existsSync(join(layout.stateDir, "policy.json")), false);

    // adopt: the copy is the command, not a side effect of loading
    writeFileSync(join(dir, "sandbox.json"), JSON.stringify({ filesystem: { denyReadAlways: ["/work/secret"] } }));
    await adopt?.handler("adopt", ctx);
    const approved = join(layout.stateDir, "policy.json");
    assert.ok(existsSync(approved), "the approved policy landed in the state dir");
    assert.deepEqual(JSON.parse(readFileSync(approved, "utf8")), { filesystem: { denyReadAlways: ["/work/secret"] } });

    // re-adopt is refused: the previous adoption was a human act with content
    await adopt?.handler("adopt", ctx);
    assert.match(notes.at(-1) ?? "", /already adopted/, "a re-adopt does not silently overwrite");

    // unknown subcommands print usage instead of guessing
    await adopt?.handler("destroy", ctx);
    assert.match(notes.at(-1) ?? "", /usage: \/sydbox adopt/);

    // status reports the adopted policy
    await adopt?.handler("status", ctx);
    assert.match(notes.at(-1) ?? "", /policy adopted at/, "status names the adopted file");
  });
});
