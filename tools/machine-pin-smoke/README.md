# machine-pin-smoke

The scripted drill that exercises the whole production path of one bash call:
the real pi binary, the real pi-sydbox extension, the engine gate
(self-check + machine-pin hash comparison) against the **real machine lock**,
and the engine sandboxing the command. Post-mortem item 7 of the 2026-12-02
incident: both accidents that day (the stale aliased pin refusing every bash
call; the second sandbox extension loading alongside) lived on this exact
path, and both would have made this smoke red before any interactive use.

It is run by `tools/gate-session.sh` (phase `machine-pin-smoke`, main session
only) but is a standalone tool:

```sh
node tools/machine-pin-smoke/run-smoke.mjs \
  --pi node_modules/@earendil-works/pi-coding-agent/dist/cli.js \
  --ext src/index.ts \
  --repo . \
  --work /tmp/pi-sydbox-smoke.XXXX \
  --engine ~/.local/opt/syd-3.59.0/syd \
  --lock ~/.local/opt/syd.lock
```

## What it proves

An in-process fake openai-completions server (no network LLM, port 18771 to
match `tools/rpc-dialog-probe/fake-provider.ts`) scripts a single round:

1. model request 1 answers with a bash tool call `echo <marker>`;
2. the extension's `tool_call` hook runs: coexistence guard, engine gate
   (`--check`, then the pin comparison from the machine lock), profile
   compile, launch wrap — and the engine actually sandboxes the command;
3. model request 2 answers with a plain completion.

The decisive assertion is on request 2's **tool-result content**: the
continuation body replays the conversation, including the assistant's
tool_call arguments — which contain the marker — so the raw body would pass
even when the call was blocked. The smoke parses the request body and asserts
on its `tool` role message only: that message must contain the marker (the
command really ran and its output went back to the model) and must NOT contain
`pi-sydbox:` (no block reason reached the model). RPC records are written for
evidence but never asserted on — same trivially-true contamination.

## Hermetic by design

- `HOME` is a fresh dir under `--work`: the operator's `~/.pi` (global
  extensions, the production landstrip entries, approval settings) must not
  leak into the drill, and the coexistence guard must find no competitors.
- `PI_SYDBOX_DIR` is a fresh state dir under `--work`.
- The project dir has **no** `sandbox.json`: policy `{}` compiles to
  `include_profile linux` + `sandbox/lock:off`, and `echo` needs no grants.

## Validation provenance (evidence honesty)

On agent surfaces the real syd engine cannot run (seccomp `EOPNOTSUPP`,
measured). The harness mechanics are validated there with a **stub engine**
and a **synthetic machine lock**: a stub that passes `--check` and execs the
command, plus an aliased-pin lock (`sourceBuild.installedPath` = stub path
with a stale sha256, `engine.path` = the same path with the stub's real
sha256) — the exact aliased-pins shape fixed in PR #15 — must come out green,
and a lock with a wrong engine pin must come out red. The real-engine run
happens only on the gate machine, in the next gate session.
