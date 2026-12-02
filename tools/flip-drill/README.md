# flip-drill

The scripted M4 flip drill (postmortem item 8,
[docs/postmortem-2026-12-02.md](../../docs/postmortem-2026-12-02.md)).

The manual drill of 2026-12-02 broke production twice: `pi install` ADDS
settings entries, so both sandbox extensions ended up active and the engines
nested (EBUSY); and the verification step — a pi session with a bash command
on each side — was skipped, letting a broken machine-pin gate reach
production. This tool makes both classes mechanical:

```sh
# from the repo root of a CLEAN checkout on the box (e.g. ~/pi-sydbox)
cd ~/pi-sydbox && git pull --ff-only
bash tools/flip-drill/run-drill.sh
```

## What it does

1. **Preflight, aborting on any doubt**: pi cli.js resolved (or `--pi`),
   node + python3 present, the checkout pinned (a dirty git tree is refused;
   HEAD recorded — `pi install .` records a relative path, so the loaded
   extension is whatever the checkout contained), `PI_SYDBOX_*`/`SYD_PATH`
   overrides must be unset (the drill exercises the production engine, lock
   and state resolution), settings backed up to the evidence dir.
2. **Baseline**: the current production state must be sane — the drill
   refuses to start if BOTH sandbox extensions are already active (drift),
   and verifies one real bash call headless before touching anything.
3. **Flip to pi-sydbox**: the competitor's settings entries are removed,
   `pi install .` runs, the settings state is asserted (self present,
   competitor absent), and one bash call is verified headless — with the
   pi-sydbox state dir asserted to exist, so an unsandboxed echo cannot go
   green.
4. **Flip back — ALWAYS**: a trap performs the flip back on any exit
   (failure, Ctrl-C, TERM). The production server ends on the production extension
   (default `npm:pi-landstrip@0.20.29`), verified with one more bash call.

## Safety properties

- **Ends on landstrip, guaranteed**: the restore state is armed the moment
  the competitor's entries are removed — before `pi install .` — so even
  its failure restores the production extension.
- **Settings surgery is evidence-first**: full backup plus before/after
  entry dumps in the work dir; `settings.py scrub` prints every removed
  entry; unparseable settings abort the drill before any change.
- **Single-active-sandbox enforced**: after every install the settings
  state is asserted; the extension's own coexistence guard would refuse
  bash anyway, and the smoke would go red with the refusal as the tool
  result.

## Verification driver (`bash-smoke.mjs`)

Runs real pi in RPC mode with NO `-e` extension and the caller's real
environment: whatever settings.json has installed is what loads. A fake
in-process completions server scripts one `echo <marker>` bash call;
approval dialogs are answered permissively (most permissive option) and
recorded. The verdict: the marker must be in the continuation's
tool-RESULT message (not the raw body — it replays the assistant's
tool_call arguments, which contain the marker), no `pi-sydbox:` refusal
may appear, and with `--require-sydbox-state` the pi-sydbox state dir for
the session cwd must exist after the round.

## Validation provenance

Agent surfaces cannot run the real syd engine (seccomp `EOPNOTSUPP`) and
must never touch the production server. The drill mechanics were validated
in the sandbox against a stub engine, a synthetic machine lock and a
stand-in competitor extension under a fake HOME: the full loop (baseline
verify, flip to, verify, flip back, verify) comes out green and the final
state is the competitor; a both-extensions baseline aborts before any
change. The real drill runs on the production server, by the maintainer, on request.
