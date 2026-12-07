# Functional coverage parity: pi-sydbox vs pi-landstrip

Deep review ordered 2026-12-07, after the teardown-kill gap was declared
high-severity with the requirement that pi-sydbox be at least on par with
pi-landstrip. This document is the review's output: the feature matrix, the
findings with severity and evidence, and the remediation plan (ROADMAP
order P7).

## Method and sources

- pi-landstrip extension: public repository landstrip/pi-landstrip,
  index.ts at the repo root, read in full (2228 lines). The public
  repository tops at 0.16.29; the installed production driver is 0.20.29
  (ROADMAP M1). Line citations below are from the public file;
  0.20.29-specific behavior is marked unverified and has a one-command
  probe in the remediation plan.
- landstrip engine: landstrip/landstrip,
  packages/landstrip/src/platform/linux/container/subreaper.rs (read in
  full).
- pi coding-agent bash tool: vendored copies of the pi monorepo
  (packages/coding-agent/src/core/tools/bash.ts and src/utils/shell.ts,
  read via public forks), cross-checked against this repo's
  test/pi-contract.test.ts.
- pi-sydbox: main at 4e2d9ac, read via the GitHub API. The sandbox had no
  egress this session (codeload, the npm registry and gitlab all
  unreachable), so the syd 3.59.0 source could not be re-fetched;
  syd-side questions are open verifications below.

## Feature matrix

| Dimension | pi-landstrip | pi-sydbox | Verdict |
| --- | --- | --- | --- |
| Enforcement kernel | container engine (namespaces, seccomp, subreaper) | syd: seccomp + Landlock, no namespaces (invariant 1, ADR 0001) | PARITY (different mechanism, both kernel-level; deliberate) |
| bash wrapping | custom bash tool, engine spawned per call | wrap shell under syd, pi's bash backend kept | PARITY |
| read/grep/ls/find tools | gated vs allowRead/denyRead, dialog on gap | ungated, run in the pi process | GAP (F1, critical) |
| write/edit tools | denyWrite hard block, allowWrite dialog | ungated | GAP (F1, critical) |
| Children at call teardown | subreaper SIGKILLs surviving descendants | nothing on normal return | GAP (F2, high) |
| Kill on timeout/abort/shutdown | killChild process group SIGKILL | pi backend kills the process group / tracked children | PARITY |
| Network policy | domain allow/deny lists, in-extension HTTP proxy, command preflight | host:port net rules only | GAP (F3, high) |
| Local bind / unix sockets | allowLocalBinding, allowUnixSockets, allowAllUnixSockets, socksProxyPort | per-target bind/connect grants from deny records | PARTIAL (open verification 3) |
| Denial resolution | seccomp-trap socket, mid-flight allow/deny of the blocked call | post-hoc log parse; current attempt fails, grant applies to the retry | DELIBERATE (F4) |
| Dialog tiers | Abort/Session/Project/Global | Deny/once/session/project/always | PARITY (inventoried, invariant 6) |
| Hard blocks | denyWrite never prompts | policyDenied; no grant can lift an explicit deny line | PARITY |
| Engine absent | falls back to unsandboxed bash with an error warning | bash refuses to start (invariant 7) | DELIBERATE (pi-sydbox stricter) |
| enabled:false | sandbox off, runs unsandboxed with a warning | compiles include_profile off: deny-all lockdown | MISMATCH (F5, undocumented) |
| Config UX | /sandbox TUI viewer, --no-sandbox flag | /sydbox adopt|status, no flag | PARTIAL (F5) |
| Session allowance reset | session_start resets session allowances | session grants in memory, per pi process | PARITY (equivalent) |
| Grant storage | deep-merged into sandbox.json | sibling grants.json owned by the engine (H1, schema non-interference) | DELIBERATE (F6, stronger) |
| Coexistence guard | none | pi-landstrip detection | PARITY+ (pi-sydbox only) |

## Findings

### F1 - file tools ungated (CRITICAL)

pi-sydbox's tool_call handler returns undefined for every non-bash call, so
pi's read, grep, ls, find, write and edit tools run in the pi process with
the host's full privileges. The policy schema (src/compiler.ts,
SandboxPolicy) carries allowRead/denyRead/denyReadAlways and
allowWrite/denyWrite/denyWriteAlways - the same surface landstrip enforces -
but under pi-sydbox those dimensions bind only processes spawned through
bash. The model can read a denyRead path or write a denyWrite path with its
own tools, unchallenged: every filesystem policy dimension is bypassable
without ever touching the engine. landstrip gates exactly these tools
(public index.ts L2016-2063, with the in-code comment: otherwise they run
in-process, unsandboxed, and defeat denyRead).

Remediation: gate in tool_call - read/grep/ls/find against allowRead and
denyRead with the existing dialog, write/edit against denyWrite and the
Always lists as hard blocks (policyDenied semantics) and allowWrite with
the existing dialog tiers, canonicalizing paths against ctx.cwd the way
landstrip does. This must land before the M5 soak: the soak checklist's
zero-unexplained-denials and prompt-storm checks are meaningless while the
model's primary file tools sit outside the policy.

### F2 - no teardown kill of surviving children (HIGH)

This is the finding that triggered the review. pi's bash tool spawns
detached (own process group) and kills the group on timeout or abort and
tracked children at pi shutdown, but nothing on a normal return; pi-sydbox
adds no teardown of its own. A command like `sleep 60 & echo ok` leaves the
sleep running past the tool call. landstrip's engine sets
PR_SET_CHILD_SUBREAPER and, at each exec's end, SIGKILLs every surviving
descendant (subreaper.rs finish/Drop, cleanup_descendants loop over
/proc/thread-self/children until ECHILD). The gap is a lifecycle leak, not
a policy escape: children inherit the seccomp and Landlock restrictions of
the wrapped shell. On par means the call's process tree dies with the call.

Remediation, two layers:

1. Wrap-shell group sweep (vm, next session): at wrap-shell exit, enumerate
   the process group and SIGKILL every member except the shell, preserving
   the command's exit code. Children that setsid/nohup'd out of the group
   escape the sweep; that is the documented deliberate-background path.
2. Full subreaper parity (double-forked orphans): a shell cannot
   prctl(PR_SET_CHILD_SUBREAPER). Open verification 1 decides whether syd
   can own this; if it cannot, an engine-side or helper approach is a
   design decision for the maintainer.

### F3 - no domain-based network policy (HIGH)

landstrip: when the network is not allowed, an in-extension HTTP proxy runs
and http_proxy/https_proxy/all_proxy are injected into the workload;
CONNECT tunneling and host parsing feed allowedDomains/deniedDomains
wildcard matching; domain grants are written from the prompt;
preflightCommandDomains parses URLs out of bash commands and blocks before
exec; promptNetworkBlock covers the address:port case. pi-sydbox: net
rules are host:port only, so a CDN-backed domain prompts once per distinct
IP. For a daily driver (npm, git, fetch) that is a prompt storm and a real
usability gap against landstrip.

Remediation options, maintainer decision required before the soak:
(a) accept and document the limitation; (b) replicate landstrip's
in-extension proxy (the only option that is actually on par, and the
largest build); (c) a resolve-and-grant helper offering grants for the
denied host's resolved IPs (weaker under CDN rotation).

### F4 - post-hoc resolution vs mid-flight trap (DELIBERATE, recorded)

landstrip's seccomp-trap socket lets a prompt allow the currently blocked
syscall, so the call completes on the first try. pi-sydbox parses the deny
log after the fact: the current attempt fails and the grant applies to the
retry. Documented deliberate (design.md phase 2); the consequence, one
failed attempt per new denial, is model-visible. Open verification 2
decides whether syd offers a usable notify/trap mechanism; if not, the
difference stands as accepted.

### F5 - config surface and enabled:false semantics (MEDIUM)

- enabled:false: landstrip disables the sandbox and runs unsandboxed with
  a warning (public index.ts L1936-1939, L2077-2081). pi-sydbox compiles
  include_profile off, which is the engine with nothing allowed: a
  deny-all lockdown. A user migrating a landstrip sandbox.json with
  enabled:false expects off and gets total lockdown, and no document
  states this (README, environment.md and design.md are silent).
  Maintainer decision: keep fail-closed and document it plus warn at
  activation (recommended, invariant 7's spirit), or refuse activation
  outright. Never silently adopt landstrip's unsandboxed fallback.
- /sandbox TUI config viewer: pi-sydbox has /sydbox adopt|status; a
  read-only config viewer is cheap parity if wanted.
- --no-sandbox flag: pi-sydbox deliberately has none (fail-closed).
  Recorded as deliberate; the stance should be written into
  environment.md when F5 closes.

### F6 - grant storage (DELIBERATE, stronger)

landstrip deep-merges grants into sandbox.json; pi-sydbox writes a sibling
grants.json the engine owns (H1, out-of-tree policy, schema
non-interference). Deliberate and documented; no action.

## Parity rows that hold

Dialog tiers, hard-block semantics, timeout/abort kill, session allowance
lifetime, the coexistence guard (pi-sydbox-only), and engine-absent
refusal (stricter than landstrip's unsandboxed fallback).

## Remediation plan

| Item | Where | Gate |
| --- | --- | --- |
| F1 file-tool gating | vm, code + tests | BEFORE the M5 soak |
| F2 layer 1 group sweep | vm, code + tests | BEFORE the M5 soak |
| F2 layer 2 subreaper parity | design decision, open verification 1 | before P5, maintainer call |
| F3 network domains | maintainer decision | before the soak (recommended) |
| F4 trap parity | open verification 2, else accepted | before P5 |
| F5 enabled:false stance | maintainer decision + docs | before P5 |

## Open verifications

1. syd 3.59/3.60: teardown-kill or subreaper options (the source was
   unreachable this session).
2. syd: a seccomp-notify or trap mechanism usable for mid-flight prompts.
3. syd net rules for unix sockets: the exact rule shape (the mapper
   currently passes targets through).
4. landstrip 0.20.29 deltas vs the public 0.16.29: one probe, to run only
   in a deliberate window on the production server or on any machine
   running landstrip: under landstrip, `sleep 60 & echo ok` in one bash
   call, then `pgrep -f 'sleep 60'` in the next. A live pid pins the
   installed version's teardown behavior; an absent one means 0.20.29
   already kills on teardown and F2's severity assessment is revised.

  