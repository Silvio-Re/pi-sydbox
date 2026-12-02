# Post-mortem: the 2026-12-02 production incidents

Status: items 6, 7, 8 and 9 of the mitigation plan are landed (items 6/7/9
in PR #16, squash-merged as f96e13f; item 8 in PR #18). Nothing in the
mitigation ran on the production server: the server is production, not a
test rig, and repo-side work stops at the working tree and the API surface.
Terminology (maintainer decision, 2026-12-02): it is always called the
production server, never "the box" — the casual name invites casual
treatment, and the unscheduled drill it invited is what interrupted the
service.

The response tracked its work under item numbers. Items 1-5 (the immediate
same-day response: the emergency gate fix, the revert to landstrip, the
verification, and the standing rules) are folded into the timeline below;
items 6-9 are the durable hardening and are tracked in the mitigation list.

## Timeline

- 2026-11-30: the machine gate session is fully green (corpus 15/15 and
  gate PASS on both labels, phase-4b green at the stock sysctl; evidence:
  `docs/evidence/gate-session-20261130/`). This is the fact that matters
  below: green, and yet two production failures followed two days later.
- 2026-12-02, first M4 flip drill: `pi install .` from the production server's checkout,
  then production pi use. Incident 1: every bash call refused
  (`pi-sydbox: engine binary hash mismatch`).
- 2026-12-02: emergency fix, PR #15 (squash-merged as 7c3baee): the gate
  reads EVERY pin the machine lock records for the engine's path.
- 2026-12-02, after the gate fix: incident 2, `syd: error loading seccomp
  filter: Device or resource busy`.
- 2026-12-02: revert. landstrip reinstalled as the production extension,
  the added settings entry removed (with a backup), landstrip verified
  again. Production restored.

## Incident 1: a stale aliased machine pin refused every bash call

Symptom: every bash call in a real pi session returned
`pi-sydbox: engine binary hash mismatch` for the installed engine path.

Root cause: on the P6 distro path the machine lock records TWO pins for
the SAME path with DIFFERENT hashes — `sourceBuild.installedPath` holds
the path with the 2026-11-23 source-build hash (kept verbatim by design,
`src/setup.ts`), `engine.path` holds the same path with the launcher
wrapper hash written by setup `--distro-binary`. `gateEngine`'s lookup was
first-match-wins, so it compared the wrapper file against the stale
sourceBuild hash and refused; the correct pin was never consulted. The
alias materialized when the distro install took over the source-build
prefix (2026-11-30); the lookup itself predates P6.

Why nothing caught it: the machine-pin gate path had never been exercised
end-to-end. The corpus + gate phases run the engine directly, without
loading the extension; the RPC probe is hermetic by design (no machine
pin); the flip drill's verification step (a pi session with a bash command)
was skipped. Defects of this class only surface in production use.

Fix (PR #15): the gate collects every pin recorded for the engine's path
and passes iff the file hashes to one of them; matching none still
refuses, same message.

## Incident 2: two sandbox extensions active at once

Symptom: after the gate fix, the next pi bash call failed with
`syd: error loading seccomp filter: Device or resource busy`.

Root cause: `pi install` ADDS entries to `~/.pi/agent/settings.json`; it
does not replace them. The flip drill's `pi install .` had recorded the
local checkout, so pi-sydbox loaded on every pi start ALONGSIDE the
production landstrip extension. The engine then ran inside landstrip's
seccomp filter, and a nested seccomp filter load fails EBUSY — nesting
engines is a documented non-starter (syd.lock notes).

Contributing error: the drill ended on pi-sydbox instead of landstrip.
Corrected as a standing rule (below).

Fix (revert, same day): landstrip reinstalled, the added settings entry
removed, landstrip verified.

## Durable lessons

- A green gate session says nothing about the extension-in-pi runtime
  path. Every scripted phase either bypassed the extension (corpus,
  gate) or was hermetic by design (the RPC probe). The machine-pin smoke
  (item 7) exists to close exactly this gap.
- `pi install` adds settings entries; it never replaces them. Two
  sandbox extensions active at once nest engines, and the nested seccomp
  load fails. Items 6 and 9 watch this class from both sides: refuse at
  call time, and detect the settings drift during a session.
- Standing rule while landstrip is the production driver: every flip
  drill ENDS on landstrip. pi-sydbox never stays active outside a
  deliberate test window.
- `pi install .` records a RELATIVE path, so the "installed" extension is
  whatever the checkout contained at that moment. A flip drill is only
  meaningful with the checkout pinned at a known HEAD, and its
  verification step (a pi session with a bash command on each side) is
  not optional — skipping it is how incident 1 reached production.
- The drill's verification step must be scripted or it will be skipped
  again (item 8).

## Mitigation items

- Item 6 — single-active-sandbox guard: DONE (PR #16). Before any bash
  call (the `tool_call` hook and the `user_bash` handler) the extension
  reads pi's settings.json (`PI_CODING_AGENT_DIR` honored, read-only) and
  refuses bash, naming the competing entry and the file, when a
  landstrip-pattern entry that is not this extension is active
  (top-level `extensions[]` strings and `packages[]`, including the
  `{source, extensions[]}` object form). Absent, unreadable, unparseable
  or foreign-shaped settings never block: only a positive match does.
- Item 7 — machine-pin smoke: DONE (PR #16).
  `tools/machine-pin-smoke/run-smoke.mjs`, run by gate-session as a new
  `machine-pin-smoke` phase (main session only, hermetic HOME): the real
  pi binary in RPC mode, the real extension, the REAL machine lock, the
  engine actually sandboxing one `echo` call. The decisive assertion is
  on the continuation request's tool-result message: the marker must be
  present and no `pi-sydbox:` refusal may be. (Not on the raw body: it
  replays the assistant's tool_call arguments, which contain the
  marker, and would pass even when the call was blocked — found during
  the harness validation.) Both 2026-12-02 failures would have been red
  here before any interactive use.
- Item 8 — scripted flip drill: DONE (PR #18).
  `tools/flip-drill/run-drill.sh`: pins the checkout (a dirty git tree is
  refused, HEAD recorded — `pi install .` records a relative path, the
  2026-12-02 evidence shows `../../pi-sydbox`), removes the competitor's
  settings entries before installing this extension and vice versa
  (single-active-sandbox asserted after every flip), verifies each side
  headless with one real bash call (`tools/flip-drill/bash-smoke.mjs`:
  settings-driven extension load, marker asserted on the tool-result
  message, and on the pi-sydbox side the state dir asserted to exist so
  an unsandboxed echo cannot go green), and ENDS ON LANDSTRIP, trap
  guaranteed: the restore state is armed the moment the competitor's
  entries are removed, before `pi install .`, so even its failure
  restores the production extension. Aborts before touching anything if
  both extensions are already active, if the baseline bash call fails,
  or if any `PI_SYDBOX_*`/`SYD_PATH` override is set (the drill must
  exercise the production engine/lock/state resolution).
- Item 9 — pi-settings check: DONE (PR #16). gate-session hashes
  `~/.pi/agent/settings.json` at preflight (recording `absent` when no
  file) and re-hashes before pack; a change during the session is a red,
  named phase. A `--phase-4b` rerun keeps the session's original
  baseline, so drift across 4a+4b is caught too.

## Validation provenance

Agent surfaces cannot host the syd engine (seccomp `EOPNOTSUPP`,
measured; environment.md, Limits). The item 7 harness mechanics were
therefore validated with a stub engine and synthetic locks, through the
real extension code and the real pi binary: an aliased-pin lock in the
exact PR #15 shape comes out green, a wrong-pin lock red (the block
reason as the tool result), and a landstrip settings entry red (the
guard refusal). The real-engine, real-lock run happens at the next
machine gate session, when the `machine-pin-smoke` and `pi-settings`
phases fire for real.
