# Gate session 2026-11-30/12-02 — engine-backed corpus + gate, M2 witness, phase 4b

The full scripted machine session (`tools/gate-session.sh`), run on the
end-usage machine (Ubuntu, kernel 6.8.0-151-generic, node v22.22.2,
npm 10.9.7), source checkout and staged clone both at `b0e6faa`. The
session dir is copied through `tools/sanitize-evidence.sh` (paths are
`@HOME@`/`@SHARE@`/`@SCRATCH@`/`@RUNTIME@` placeholders; the tree is a
record, not a runnable harness). No agent surface hosted the engine at any
point (docs/environment.md, Limits): every sandboxed execution below ran
on this machine, on the real syd 3.59.0.

## Timeline

| run | result |
|---|---|
| 2026-11-30 18:45 main session | all scripted phases green, failures=0 (setup, npm ci, RPC probe, corpus+gate on both labels, maintainer smoke, lock diff + verify) |
| 2026-11-30 20:15 phase 4b (first) | corpus+gate green; sysctl red: `apparmor_restrict_unprivileged_userns` still 0, the persistent landstrip-era relaxation `/etc/sysctl.d/99-userns-landstrip.conf` had survived the reboot |
| 2026-12-02 15:04 phase 4b (final) | green, failures=0, sysctl back to 1 (`phase-4b-check.txt`) |

After the green 4b, the maintainer returned the production server to the documented
rollback setting (sysctl 0 restored, the archived conffile moved back),
because landstrip remains in production until the successor ships
(docs/runbook-rollback.md, "After phase 4b"). Both regimes were therefore
exercised: stock sysctl proven by the recorded 4b, production rollback
executed and verified afterwards. The conffile removal moves to M7 with
the decommission.

## What this directory proves

| claim | file |
|---|---|
| the engine-backed corpus + gate run deferred from P1: 15/15 cases classified on BOTH labels, gate PASS (golden rows 3/3, 13/13 D deny verdicts backed by an engine record naming the probed path) | `logs/corpus-p3-gate-distro.log`, `logs/gate-p3-gate-distro.log` (distro engine pair, wrapper `c7f7943…`, binary `700585cd…`), `logs/corpus-m6-canonical.log`, `logs/gate-m6-canonical.log` (maintainer source build `db994415…`) |
| the M2 canonical witness: corpus + gate green with the maintainer binary on kernel 6.8, plus its pedigree smoke | `logs/corpus-m6-canonical.log`, `logs/smoke-maintainer.log` |
| the P6 distro-binary witness: install, corpus + gate green, machine lock regenerated and verified against the installed lock on the six pinned fields | `logs/setup.log`, `logs/lock-diff.log`, `logs/lock-verify.log`, `machine-lock-check.json`, `syd.lock.capture` |
| the P0 auto-deny metric on the machine, uncontaminated: one select, timeout field 120000, measured 120098 ms, both checks true (the probe's hermetic HOME; the operator's `~/.pi` cannot leak into the measurement) | `logs/rpc-probe.log`, `rpc-work/` (every RPC record incl. `rpc-records.jsonl`; `home/` is the fresh probe HOME, its `auth.json` is the empty `{}` the fake provider wrote) |
| the onboarding metric: `make setup` in 33 s on this production server, method scripted drill, excludes clone | `metrics.txt` |
| phase 4b at the stock sysctl: `apparmor_restrict_unprivileged_userns` = 1 after reboot, corpus + gate green | `phase-4b-check.txt`, `logs/corpus-m6-4b.log`, `logs/gate-m6-4b.log` |
| the pre-drill machine state the 4a drill acted on | `apparmor-engine-state.txt` (sysctl 0, `/etc/apparmor.d/landstrip-userns` present, installed engine hashes), `logs/smoke-maintainer.log` |
| preflight and staging provenance | `preflight.txt`, `staging.txt`, `logs/source-pull.log`, `logs/stage-clone.log`, `verdicts.txt` |

`verdicts.txt` holds the final 4b verdict block; the per-run blocks are in
the `logs/` files above. The corpus per-case logs and `summary.tsv` stayed
in the staged clone (they die with the checkout, as documented); the
counts and the gate's integrity audit are in the phase logs.

## The three fixes this session validated

Each was found by an earlier machine run of the same session, fixed on
main, and validated green here (PRs #10-#13):

- `@PROFILE@` placeholder: the profile path now survives every quoting
  layer of `make corpus` (session 20261130-165108: every case died rc=2
  with `-P --`).
- resumable distro download: the 9.6 MB Arch package now resumes from a
  cached partial with stall detection (session 165108: died at 3.9 MB
  under a 120 s cap).
- lock witness `--distro-binary` + lock-verify phase (session 173403:
  false divergence `db994415 -> c7f7943`), loopback connect grant for d06
  and the sanitized corpus PATH + `trace/allow_unsafe_exec_nopie` for d10
  (sessions 173403/180437: unbacked deny verdicts the gate integrity rule
  refused).
