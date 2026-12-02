#!/usr/bin/env bash
# gate-session.sh — one-command scripted part of the gate machine session
# (docs/ROADMAP.md, P4; carries the P3 gate, the M2 canonical witness and the
# M6 state capture). Run from ANY checkout of the repository — including one
# on a noexec mount such as a VirtualBox shared folder — in a plain terminal
# on the gate machine (kernel 6.x band, x86_64, >= 4 GB RAM, build tools):
#
#   cd /path/to/your/pi-sydbox && bash tools/gate-session.sh
#
# (the script pulls the checkout --ff-only and stages a fresh NATIVE clone
# under $HOME itself, so where the checkout lives does not matter)
# Everything is captured under --work (default ~/pi-sydbox-gate-session-<ts>):
#   0. preflight  : tools present, kernel + band, versions, timestamps
#   1. backup     : the maintainer engine is copied to ~/.local/opt/syd-3.59.0
#                   -maintainer FIRST (the distro install overwrites the
#                   prefix); its sha256 is recorded
#   2. setup      : `make setup` (the P3 drill; elapsed time is recorded as
#                   the onboarding metric, method "scripted drill") + npm ci
#   3. probe      : the headless RPC dialog probe (stub engine by design)
#   4. distro     : corpus + `make gate` with the installed 6.x-default engine
#                   (label p3-gate-distro)
#   5. canonical  : M2 witness with the backed-up maintainer binary: smoke,
#                   corpus + gate (label m6-canonical), machine-lock diff
#   6. pin-smoke  : machine-pin smoke — the real extension + the real
#                   machine lock through the real pi binary (2026-12-02
#                   post-mortem item 7): red BEFORE interactive use
#   7. pi-settings: pi's settings.json hashed at preflight, re-hashed here;
#                   the session must leave it exactly as found (post-mortem
#                   item 9; a change is a red, named phase)
#   8. state      : AppArmor/sysctl snapshot (phase-4a input)
#   9. pack       : evidence tarball; its path is printed — attach that file
#
# Deliberately NOT scripted (printed at the end as the human tail):
#   - phase 4a/4b sudo + reboot (docs/design.md phase 4, runbook-rollback.md)
#   - the M4 flip drill sessions (interactive pi use)
#   - the 1-day M5 soak (daily-driver use)
# After the reboot run `bash tools/gate-session.sh --phase-4b` (verifies the
# sysctl, reruns corpus + gate with the installed engine, repacks evidence).
#
#   --skip-setup   engine + machine lock already provisioned (skip step 2's
#                  make setup; npm ci still runs, it is idempotent)
#   --phase-4b     post-reboot verification + repack, nothing destructive
#   --work DIR     evidence directory (default below; --phase-4b without
#                  --work reuses the latest existing session dir)
#
# Staging: invoke the script from ANY checkout, including one on a noexec
# mount (e.g. a VirtualBox shared folder — the share carries no exec bit, so
# npm ci bin links, corpus case exec and the probe cwd break there). If the
# invocation directory is a git work tree, the script first pulls it
# (--ff-only, aborts if that fails) and then runs the whole session from a
# FRESH NATIVE CLONE of it under $HOME (committed state only — the staged
# clone is what the evidence records). If it is not a git work tree, the
# session runs in place. The packed tarball is copied back next to the
# invoking checkout, best-effort.
#
# Exit: 0 every scripted phase green (tar path printed); 1 any phase red
# (the evidence dir is packed anyway); 2 usage.
set -uo pipefail

work="$HOME/pi-sydbox-gate-session-$(date +%Y%m%d-%H%M%S)"
work_given=0
skip_setup=0
phase_4b=0
usage() { sed -n '3,36p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }
while [ "$#" -gt 0 ]; do
  case "$1" in
    --work)       work="${2:?--work needs a value}"; work_given=1; shift 2 ;;
    --skip-setup) skip_setup=1; shift ;;
    --phase-4b)   phase_4b=1; shift ;;
    -h|--help)    usage; exit 0 ;;
    *) printf 'unknown argument: %s\n' "$1" >&2; exit 2 ;;
  esac
done

# --phase-4b without --work: append to the latest existing session dir.
if [ "$work_given" -eq 0 ] && [ "$phase_4b" -eq 1 ]; then
  latest="$(find "$HOME" -maxdepth 1 -type d -name 'pi-sydbox-gate-session-*' -printf '%T@ %p\n' 2>/dev/null | sort -rn | head -n 1 | cut -d' ' -f2-)"
  if [ -n "$latest" ] && [ -d "$latest" ]; then
    work="$latest"
    printf 'reusing session dir: %s\n' "$work"
  fi
fi

src_root="$(pwd -P)"
stage=""
mkdir -p -- "$work/logs" "$work/results" || exit 2
if git -C "$src_root" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  if ! git -C "$src_root" pull --ff-only >"$work/logs/source-pull.log" 2>&1; then
    printf 'source checkout: git pull --ff-only failed — fix it (main, clean) and re-run\n' >&2
    cat "$work/logs/source-pull.log" >&2
    exit 1
  fi
  stage="$HOME/pi-sydbox-gate-clone"
  rm -rf -- "$stage"
  if ! git clone --quiet "$src_root" "$stage" >"$work/logs/stage-clone.log" 2>&1; then
    printf 'staging clone failed\n' >&2
    cat "$work/logs/stage-clone.log" >&2
    exit 1
  fi
  repo_root="$stage"
else
  repo_root="$src_root"
fi
if [ -n "$stage" ]; then
  { printf 'source checkout: %s\n' "$src_root"
    printf 'staged clone:   %s\n' "$repo_root"
    printf 'source HEAD: %s\n' "$(git -C "$src_root" rev-parse HEAD 2>&1)"
    printf 'clone HEAD:  %s\n' "$(git -C "$repo_root" rev-parse HEAD 2>&1)"
  } >"$work/staging.txt"
  cat "$work/staging.txt"
fi
cd "$repo_root" || exit 2

failures=0
verdicts=""
record() { # record <phase> <rc> [note]
  verdicts="${verdicts}$(printf '%-10s rc=%s %s' "$1" "$2" "${3:-}")
"
  [ "$2" -eq 0 ] || failures=$((failures + 1))
}
log_phase() { # run a phase: log_phase <name> <command...>
  local name="$1"; shift
  printf '\n== %s ==\n' "$name"
  "$@" >"$work/logs/$name.log" 2>&1
  local rc=$?
  tail -n 12 "$work/logs/$name.log"
  return $rc
}

# --- 0. preflight ------------------------------------------------------------
{
  printf 'date: %s\n' "$(date -Is)"
  printf 'uname: %s\n' "$(uname -a)"
  printf 'arch: %s\n' "$(uname -m)"
  printf 'node: %s\n' "$(node --version 2>&1)"
  printf 'npm: %s\n' "$(npm --version 2>&1)"
  printf 'repo: %s\n' "$repo_root"
  printf 'band: %s\n' "$(node --experimental-strip-types src/setup.ts band --release "$(uname -r)" 2>&1)"
} >"$work/preflight.txt" 2>&1
cat "$work/preflight.txt"
missing=0
for t in make node npm python3 curl tar git; do
  command -v "$t" >/dev/null 2>&1 || { printf 'missing tool: %s\n' "$t" >&2; missing=1; }
done
tar --zstd -cf /dev/null /dev/null 2>/dev/null || { printf 'missing zstd\n' >&2; missing=1; }
if [ "$missing" -ne 0 ]; then
  printf 'preflight: install the missing tools (sudo apt install build-essential zstd curl nodejs npm python3 git), then re-run\n' >&2
  exit 1
fi
# pi settings snapshot (2026-12-02 post-mortem, item 9): the session must
# leave the operator's pi config exactly as found. `pi install` ADDS entries
# to settings.json — that is how a second sandbox extension ended up active
# in production. Hashed here, re-hashed before pack; written only when
# absent so a --phase-4b rerun keeps the session's ORIGINAL baseline.
pi_settings="$HOME/.pi/agent/settings.json"
if [ ! -f "$work/pi-settings.sha256" ]; then
  if [ -f "$pi_settings" ]; then
    sha256sum "$pi_settings" >"$work/pi-settings.sha256"
  else
    printf 'absent\n' >"$work/pi-settings.sha256"
  fi
fi
if [ "$phase_4b" -eq 1 ]; then
  : # post-reboot mode: setup already done
elif [ "$skip_setup" -eq 1 ]; then
  [ -x "$HOME/.local/opt/syd-3.59.0/syd" ] || { printf '--skip-setup: engine missing at ~/.local/opt/syd-3.59.0/syd\n' >&2; exit 1; }
  [ -f "$HOME/.local/opt/syd.lock" ] || { printf '--skip-setup: machine lock missing at ~/.local/opt/syd.lock\n' >&2; exit 1; }
fi

# --- 1. maintainer-engine backup ---------------------------------------------
engine_dir="$HOME/.local/opt/syd-3.59.0"
maint_dir="$HOME/.local/opt/syd-3.59.0-maintainer"
if [ "$phase_4b" -eq 0 ] && [ -d "$engine_dir" ] && [ ! -d "$maint_dir" ]; then
  log_phase backup cp -a "$engine_dir" "$maint_dir" \
    && printf 'maintainer binary sha256: %s\n' "$(sha256sum "$maint_dir/syd" | cut -d' ' -f1)" | tee -a "$work/logs/backup.log"
  record backup $? "copied to $maint_dir"
fi

# --- 2. the P3 drill: make setup + npm ci --------------------------------------
if [ "$phase_4b" -eq 0 ] && [ "$skip_setup" -eq 0 ]; then
  t0=$(date +%s)
  log_phase setup make setup
  setup_rc=$?
  t1=$(date +%s)
  printf 'setup elapsed: %s s (onboarding metric, method: scripted drill, excludes clone)\n' "$((t1 - t0))" \
    | tee "$work/metrics.txt"
  record setup "$setup_rc"
else
  record setup 0 "skipped (--skip-setup or --phase-4b)"
fi
log_phase npm-ci npm ci --no-audit --no-fund
record npm-ci $?

# --- 3. headless RPC probe -----------------------------------------------------
pi_cli="$repo_root/node_modules/@earendil-works/pi-coding-agent/dist/cli.js"
[ -f "$pi_cli" ] || pi_cli="$repo_root/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js"
if [ "$phase_4b" -eq 0 ]; then
  if [ -f "$pi_cli" ]; then
    expect_ms="$(grep -oP 'AUTO_DENY_MS = \K[0-9_]+' src/dialog.ts | tr -d '_')"
    log_phase rpc-probe node tools/rpc-dialog-probe/run-probe.mjs \
      --pi "$pi_cli" --ext "$repo_root/src/index.ts" --repo "$repo_root" \
      --work "$work/rpc-work" --expect-timeout-ms "$expect_ms"
    record rpc-probe $? "expect ${expect_ms}ms"
  else
    record rpc-probe 1 "pi cli.js not found after npm ci"
  fi
fi

# --- 4/5. corpus + gate (distro default, then maintainer canonical) -----------
run_corpus() { # run_corpus <label> <engine-path>
  local label="$1" engine="$2"
  log_phase "corpus-$label" make corpus \
    ENGINE="$engine -P @PROFILE@ --" \
    PROFILE=corpus/profiles/syd-a.profile LABEL="$label"
  local rc=$?
  record "corpus-$label" "$rc"
  if [ "$rc" -eq 0 ] && [ -f "results/$label/summary.tsv" ]; then
    log_phase "gate-$label" make gate RESULTS="results/$label/summary.tsv"
    record "gate-$label" $?
  elif [ "$rc" -ne 0 ]; then
    record "gate-$label" 1 "gate not run (corpus rc=$rc)"
  else
    record "gate-$label" 1 "no summary.tsv"
  fi
  cp -a "results/$label" "$work/results/" 2>/dev/null \
    || printf 'warning: no results/%s to copy\n' "$label" >&2
}
if [ "$phase_4b" -eq 1 ]; then
  sysctl_now="$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>&1)"
  { printf 'apparmor_restrict_unprivileged_userns: %s\n' "$sysctl_now"; uname -a; } >"$work/phase-4b-check.txt"
  cat "$work/phase-4b-check.txt"
  if [ "$sysctl_now" = "1" ]; then
    record sysctl 0 "back to 1"
  else
    record sysctl 1 "expected 1, got $sysctl_now"
  fi
  run_corpus m6-4b "$engine_dir/syd"
else
  run_corpus p3-gate-distro "$engine_dir/syd"
  if [ -x "$maint_dir/syd" ]; then
    log_phase smoke-maintainer bash tools/setup/03-smoke.sh "$maint_dir/syd"
    record smoke-maintainer $?
    run_corpus m6-canonical "$maint_dir/syd"
  else
    record canonical 1 "maintainer backup missing ($maint_dir)"
  fi
  # machine-lock record: the provisioned lock, plus write-lock's printed diff
  cp -- "$HOME/.local/opt/syd.lock" "$work/syd.lock.capture" 2>/dev/null || record lock-capture 1 "no machine lock"
  # P6 distro path: $engine_dir/syd is the launcher wrapper when syd.bin sits
  # beside it, and write-lock must hear that via --distro-binary. Without it
  # the wrapper path satisfies the sourceBuild version-suffix check and the
  # witness overwrites the sourceBuild pin with the wrapper's hash (the
  # 2026-11-30 session diff printed exactly that: sourceBuild.binary.sha256
  # db994415 -> c7f7943, a false divergence — setup.sh passes the flag).
  lock_args=(--repo-lock syd.lock --engine "$engine_dir/syd" --out "$work/machine-lock-check.json")
  if [ -f "$engine_dir/syd.bin" ]; then
    lock_args+=(--distro-binary "$engine_dir/syd.bin")
  fi
  log_phase lock-diff node --experimental-strip-types src/setup.ts write-lock "${lock_args[@]}"
  record lock-diff $?
  # The witness must reproduce the INSTALLED pin, not just any lock: the same
  # six fields the machine lock pins. A mismatch means the installed lock is
  # stale or corrupted (e.g. written by a setup that used a different engine).
  if [ -f "$HOME/.local/opt/syd.lock" ] && [ -f "$work/machine-lock-check.json" ]; then
    log_phase lock-verify python3 - "$HOME/.local/opt/syd.lock" "$work/machine-lock-check.json" <<'PY'
import json, sys

def pick(path):
    d = json.load(open(path))
    e, s, b = d.get("engine") or {}, d.get("sourceBuild") or {}, d.get("distroBuild") or {}
    return [e.get("path"), (e.get("binary") or {}).get("sha256"),
            s.get("installedPath"), (s.get("binary") or {}).get("sha256"),
            b.get("installedPath"), (b.get("binary") or {}).get("sha256")]

names = ["engine.path", "engine.binary.sha256", "sourceBuild.installedPath",
         "sourceBuild.binary.sha256", "distroBuild.installedPath", "distroBuild.binary.sha256"]
a, b = pick(sys.argv[1]), pick(sys.argv[2])
print("lock-verify:", "match" if a == b else "MISMATCH")
for name, x, y in zip(names, a, b):
    if x != y:
        print(f"  {name}: installed={x} witness={y}")
sys.exit(0 if a == b else 1)
PY
    record lock-verify $?
  else
    record lock-verify 1 "installed lock or regenerated witness missing"
  fi
  # Machine-pin smoke (2026-12-02 post-mortem, item 7): the real extension,
  # the real machine lock, the real pi binary — the production path of one
  # bash call, scripted. Both incidents of that day (stale aliased pin;
  # second sandbox extension loaded alongside) would have been red HERE,
  # before any interactive use. Work dir under /tmp: the sandboxed child
  # only needs what include_profile linux already grants there; the
  # harness's own HOME is hermetic, so production pi settings never load.
  if [ -f "$pi_cli" ] && [ -f "$HOME/.local/opt/syd.lock" ] && [ -x "$engine_dir/syd" ]; then
    smoke_work="$(mktemp -d /tmp/pi-sydbox-smoke.XXXXXX)"
    log_phase machine-pin-smoke node tools/machine-pin-smoke/run-smoke.mjs \
      --pi "$pi_cli" --ext "$repo_root/src/index.ts" --repo "$repo_root" \
      --work "$smoke_work" \
      --engine "$engine_dir/syd" --lock "$HOME/.local/opt/syd.lock"
    smoke_rc=$?
    mkdir -p "$work/machine-pin-smoke"
    cp -a "$smoke_work/." "$work/machine-pin-smoke/" 2>/dev/null || true
    rm -rf "$smoke_work"
    record machine-pin-smoke "$smoke_rc"
  else
    record machine-pin-smoke 1 "needs pi cli.js, ~/.local/opt/syd.lock and $engine_dir/syd"
  fi
fi

# --- 8. AppArmor/sysctl state (phase-4a input) --------------------------------
{
  printf 'apparmor_restrict_unprivileged_userns: %s\n' \
    "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>&1)"
  if compgen -G '/etc/apparmor.d/*landstrip*' >/dev/null; then
    ls -la /etc/apparmor.d/*landstrip*
  else
    printf '(no landstrip conffiles in /etc/apparmor.d)\n'
  fi
  printf 'engine wrapper sha256: %s\n' "$(sha256sum "$engine_dir/syd" 2>/dev/null | cut -d' ' -f1)"
  printf 'engine binary sha256: %s\n' "$(sha256sum "$engine_dir/syd.bin" 2>/dev/null | cut -d' ' -f1)"
  "$engine_dir/syd" --version 2>&1 | head -n 2
} >"$work/apparmor-engine-state.txt" 2>&1

# --- 7. pi settings unchanged (2026-12-02 post-mortem, item 9) ---------------
# Compared against the preflight baseline (the FIRST one when --phase-4b
# reused the session dir, so drift across 4a+4b is caught too). A change is
# red with both values named: it means something edited pi's settings during
# the session — the exact mechanism of the 2026-12-02 coexistence incident.
pi_settings_start="$(cut -d' ' -f1 "$work/pi-settings.sha256" 2>/dev/null || printf 'absent')"
if [ -f "$pi_settings" ]; then
  pi_settings_now="$(sha256sum "$pi_settings" | cut -d' ' -f1)"
else
  pi_settings_now="absent"
fi
if [ "$pi_settings_now" = "$pi_settings_start" ]; then
  record pi-settings 0 "unchanged ($pi_settings_now)"
else
  record pi-settings 1 "$pi_settings_start -> $pi_settings_now"
fi

# --- 9. pack -------------------------------------------------------------------
printf '\n== verdicts ==\n%s' "$verdicts" | tee "$work/verdicts.txt"
tar czf "$work.tar.gz" -C "$work" . 2>/dev/null || tar czf "$work.tar.gz" "$work"
if [ -n "$stage" ] && cp -- "$work.tar.gz" "$src_root/" 2>/dev/null; then
  printf 'copy next to the source checkout: %s\n' "$src_root/$(basename -- "$work.tar.gz")"
fi
printf '\n<SYD-GATE-SESSION>\nwork=%s\ntar=%s\nfailures=%s\n</SYD-GATE-SESSION>\n' \
  "$work" "$work.tar.gz" "$failures"
printf 'human tail (NOT scripted):\n'
printf '  phase 4a/4b: docs/design.md phase 4 + docs/runbook-rollback.md (sudo, reboot),\n'
printf '               then: bash tools/gate-session.sh --phase-4b\n'
printf '  M4 flip drill: pi install ./pi-sydbox <-> pi install npm:pi-landstrip@0.20.29\n'
printf '               (both sessions green, twice; second can ride the soak)\n'
printf '  M5 soak (1 day, daily pi-web): checklist in docs/ROADMAP.md P4\n'
if [ "$failures" -ne 0 ]; then
  printf 'session: %s phase(s) red — attach the tar anyway\n' "$failures"
  exit 1
fi
printf 'session: all scripted phases green — attach %s\n' "$work.tar.gz"
exit 0
