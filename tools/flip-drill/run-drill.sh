#!/usr/bin/env bash
# run-drill.sh — the scripted M4 flip drill (2026-12-02 post-mortem, item 8).
#
# The manual drill of 2026-12-02 broke the production server twice: `pi install`
# ADDS settings entries (never replaces them), so both sandbox extensions
# loaded at once and the engines nested (EBUSY); and its verification step —
# a pi session with a bash command on each side — was skipped, letting a
# broken machine-pin gate reach production. This script makes both classes
# impossible to miss:
#
#   - the checkout is PINNED: it refuses a dirty git tree and records HEAD
#     (`pi install .` records a relative path, so the loaded extension is
#     whatever the checkout contained at that moment);
#   - the competitor's settings entries are REMOVED before installing this
#     extension and vice versa (single-active-sandbox, enforced and
#     asserted after every flip);
#   - each side is VERIFIED headless: real pi, settings-driven extension
#     load, one real bash call, the marker asserted on the tool result
#     (tools/flip-drill/bash-smoke.mjs); the pi-sydbox side additionally
#     asserts the state dir was created, so an unsandboxed echo cannot go
#     green;
#   - the drill ENDS ON LANDSTRIP, guaranteed: a trap performs the flip
#     back if anything — failure, Ctrl-C, TERM — leaves the server on
#     pi-sydbox.
#
# THIS SCRIPT RUNS ON THE PRODUCTION SERVER AND EDITS THE PRODUCTION pi SETTINGS. Nothing
# here is executed by any agent without the maintainer's explicit go-ahead.
#
# Usage (from the repo root of a CLEAN checkout, e.g. ~/pi-sydbox):
#   bash tools/flip-drill/run-drill.sh
#
#   --pi PATH              pi cli.js (default: resolved from this
#                          checkout's node_modules, as gate-session does)
#   --competitor-spec SPEC install spec of the production extension
#                          (default npm:pi-landstrip@0.20.29)
#   --competitor-pattern RE  settings pattern of the competitor
#                          (default landstrip)
#   --self-pattern RE     settings pattern of this extension (default
#                          sydbox)
#   --work DIR            evidence dir (default: flip-drill-<ts> next to
#                          the checkout)
#
# Exit: 0 every phase green and the server ends on the competitor (landstrip);
# 1 any phase red (the flip back still runs); 2 usage/environment.
set -uo pipefail

ts="$(date +%Y%m%d-%H%M%S)"
repo_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)"
cd "$repo_root" || exit 2
work="${repo_root}/flip-drill-${ts}"
pi_cli=""
competitor_spec="npm:pi-landstrip@0.20.29"
competitor_pattern="landstrip"
self_pattern="sydbox"
usage() { sed -n '3,44p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }
while [ "$#" -gt 0 ]; do
  case "$1" in
    --pi) pi_cli="$2"; shift 2 ;;
    --competitor-spec) competitor_spec="$2"; shift 2 ;;
    --competitor-pattern) competitor_pattern="$2"; shift 2 ;;
    --self-pattern) self_pattern="$2"; shift 2 ;;
    --work) work="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) printf 'unknown argument: %s\n' "$1" >&2; usage >&2; exit 2 ;;
  esac
done

mkdir -p "$work/logs"
failures=0
verdicts=""
record() { # record <phase> <rc> [note]
  verdicts="${verdicts}$(printf '%-18s rc=%s %s' "$1" "$2" "${3:-}")\n"
  printf '%-18s rc=%s %s\n' "$1" "$2" "${3:-}"
  [ "$2" -eq 0 ] || failures=$((failures + 1))
}

# --- 0. preflight --------------------------------------------------------------
if ! command -v node >/dev/null 2>&1 || ! command -v python3 >/dev/null 2>&1; then
  printf 'preflight: node and python3 are required\n' >&2
  exit 2
fi
if [ -z "$pi_cli" ]; then
  pi_cli="$repo_root/node_modules/@earendil-works/pi-coding-agent/dist/cli.js"
  [ -f "$pi_cli" ] || pi_cli="$repo_root/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js"
fi
if [ ! -f "$pi_cli" ]; then
  printf 'preflight: pi cli.js not found (run npm ci in the checkout, or pass --pi)\n' >&2
  exit 2
fi
# The checkout is pinned: a dirty tree means the loaded extension is not what
# the HEAD says it is (pi install . records a relative path).
if command -v git >/dev/null 2>&1 && git -C "$repo_root" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  if [ -n "$(git -C "$repo_root" status --porcelain 2>/dev/null)" ]; then
    printf 'preflight: the checkout is DIRTY — commit or stash first; the drill must run at a pinned HEAD\n' >&2
    exit 2
  fi
  drill_head="$(git -C "$repo_root" rev-parse HEAD)"
else
  drill_head="(not a git work tree)"
  printf 'preflight warning: not a git work tree — HEAD cannot be pinned\n' >&2
fi
pi_settings_dir="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
pi_settings="$pi_settings_dir/settings.json"
{
  printf 'date: %s\n' "$(date -Is)"
  printf 'repo: %s\n' "$repo_root"
  printf 'HEAD: %s\n' "$drill_head"
  printf 'pi: %s\n' "$pi_cli"
  printf 'competitor: %s (pattern %s)\n' "$competitor_spec" "$competitor_pattern"
  printf 'settings: %s\n' "$pi_settings"
  printf 'env SYD_PATH=%s PI_SYDBOX_LOCK=%s PI_SYDBOX_DIR=%s PI_SYDBOX_STATE=%s\n' \
    "${SYD_PATH:-}" "${PI_SYDBOX_LOCK:-}" "${PI_SYDBOX_DIR:-}" "${PI_SYDBOX_STATE:-}"
} >"$work/preflight.txt"
cat "$work/preflight.txt"
if [ -n "${SYD_PATH:-}" ] || [ -n "${PI_SYDBOX_LOCK:-}" ] || [ -n "${PI_SYDBOX_DIR:-}" ] || [ -n "${PI_SYDBOX_STATE:-}" ]; then
  printf 'preflight: PI_SYDBOX_*/SYD_PATH are set — unset them: the drill must exercise the production engine/lock/state resolution, not an override\n' >&2
  exit 2
fi
# The settings backup is the recovery point: if anything goes wrong beyond
# this script's own flip-back, restore from it manually.
if [ -f "$pi_settings" ]; then
  cp -- "$pi_settings" "$work/settings.json.pre-drill"
  printf 'settings backup: %s (sha256 %s)\n' \
    "$work/settings.json.pre-drill" "$(sha256sum "$work/settings.json.pre-drill" | cut -d' ' -f1)"
fi
python3 tools/flip-drill/settings.py dump --file "$pi_settings" >"$work/settings.entries.pre-drill.json" 2>"$work/logs/preflight.log" \
  || { printf 'preflight: settings unreadable — aborting before touching anything\n' >&2; exit 2; }
cat "$work/settings.entries.pre-drill.json"

# --- helpers -------------------------------------------------------------------
scrub() { # scrub <pattern> : settings-only removal, evidence to stdout
  python3 tools/flip-drill/settings.py scrub --file "$pi_settings" --pattern "$1"
}
require_active() { # require_active <pattern> <name>
  python3 tools/flip-drill/settings.py require --file "$pi_settings" --pattern "$1" >/dev/null 2>&1
}
smoke() { # smoke <name> <extra args...>
  local name="$1"; shift
  rm -rf "$work/smoke-$name"
  mkdir -p "$work/smoke-$name"
  node tools/flip-drill/bash-smoke.mjs \
    --pi "$pi_cli" \
    --provider-ext "$repo_root/tools/rpc-dialog-probe/fake-provider.ts" \
    --work "$work/smoke-$name" "$@"
}

# --- the flip back: idempotent, trap-guarded, ALWAYS the exit state -----------
state="start" # start -> self-active -> restoring -> restored
flip_back() {
  [ "$state" = "self-active" ] || return 0
  state="restoring"
  printf '\n== flip-back (to %s) ==\n' "$competitor_spec"
  if ! scrub "$self_pattern" >"$work/logs/flip-back-scrub.log" 2>&1; then
    record flip-back 2 "scrub failed — RESTORE $work/settings.json.pre-drill MANUALLY"
    return 0
  fi
  cat "$work/logs/flip-back-scrub.log"
  if node "$pi_cli" install "$competitor_spec" >"$work/logs/flip-back-install.log" 2>&1; then
    record flip-back-install 0
  else
    record flip-back-install 1 "install failed — RESTORE $work/settings.json.pre-drill MANUALLY"
    return 0
  fi
  if require_active "$competitor_pattern" && ! require_active "$self_pattern"; then
    record flip-back-state 0 "competitor active, self absent"
  else
    record flip-back-state 1 "RESTORE $work/settings.json.pre-drill MANUALLY"
    return 0
  fi
  state="restored"
  if smoke competitor >"$work/logs/verify-competitor.log" 2>&1; then
    record verify-competitor 0
  else
    record verify-competitor 1 "see logs/verify-competitor.log"
  fi
}
trap flip_back EXIT INT TERM

# --- 1. baseline: the production state must be sane BEFORE anything runs -----
# If both sandbox extensions are already active (drift, the 2026-12-02
# state), abort: flipping would only hide it.
if require_active "$self_pattern" && require_active "$competitor_pattern"; then
  printf 'baseline: BOTH patterns are active in settings — fix the settings first (see %s); the drill refuses to start from a broken state\n' \
    "$work/settings.entries.pre-drill.json" >&2
  record baseline 1 "both extensions already active"
  exit 1
fi
if smoke baseline >"$work/logs/verify-baseline.log" 2>&1; then
  record verify-baseline 0 "production healthy before the drill"
else
  rc=$?
  record verify-baseline "$rc" "production baseline UNHEALTHY — nothing was changed; see logs/verify-baseline.log"
  exit "$rc"
fi
record baseline 0

# --- 2. flip to pi-sydbox: scrub the competitor, install self, verify ---------
# From the moment the competitor's entries are removed, the server is NOT in
# its production state: any exit from here on must restore the competitor,
# so the state flips BEFORE `pi install .` (its failure still restores).
if ! scrub "$competitor_pattern" >"$work/logs/flip-to-scrub.log" 2>&1; then
  record flip-to 2 "scrub failed"
  exit 1
fi
state="self-active"
cat "$work/logs/flip-to-scrub.log"
if node "$pi_cli" install . >"$work/logs/flip-to-install.log" 2>&1; then
  record flip-to-install 0
else
  record flip-to-install 1 "see logs/flip-to-install.log"
  exit 1
fi
if require_active "$self_pattern" && ! require_active "$competitor_pattern"; then
  record flip-to-state 0 "self active, competitor absent"
else
  record flip-to-state 1 "settings state wrong after install — see logs/flip-to-install.log"
  exit 1
fi
if smoke self --require-sydbox-state >"$work/logs/verify-self.log" 2>&1; then
  record verify-self 0
else
  record verify-self 1 "see logs/verify-self.log (the flip back runs next)"
fi

# --- 3. flip back to the production extension (ALWAYS) -------------------------
flip_back

# --- 4. summary ----------------------------------------------------------------
python3 tools/flip-drill/settings.py dump --file "$pi_settings" >"$work/settings.entries.post-drill.json" 2>/dev/null || true
{
  printf 'work=%s\nHEAD=%s\nfailures=%s\n' "$work" "$drill_head" "$failures"
  printf 'final state: %s\n' "$state"
  printf 'settings backup: %s\n' "$work/settings.json.pre-drill"
} | tee "$work/summary.txt"
if [ "$state" != "restored" ]; then
  printf 'THE PRODUCTION SERVER MAY NOT BE ON %s — restore settings from %s and verify\n' \
    "$competitor_spec" "$work/settings.json.pre-drill" >&2
fi
if [ "$failures" -ne 0 ]; then
  printf 'drill: %s phase(s) red — evidence in %s\n' "$failures" "$work" >&2
  exit 1
fi
printf 'drill: all phases green — the server ends on %s\n' "$competitor_spec"
exit 0
