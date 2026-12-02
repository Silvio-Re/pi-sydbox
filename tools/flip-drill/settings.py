#!/usr/bin/env python3
"""pi settings.json surgery for the flip drill (postmortem item 8).

`pi install` ADDS entries; it never replaces them (the 2026-12-02 incident).
This tool reads and edits ~/.pi/agent/settings.json deterministically so the
drill can guarantee that exactly ONE sandbox extension is ever active.

Entry traversal mirrors src/index.ts competingSandboxEntries: top-level
extensions[] strings and packages[] entries (a string, or an object with a
source and an extensions[] filter list).

Verbs:
  scrub    --file F --pattern RE   remove every matching entry (a package
                                   object whose source matches is removed
                                   whole; otherwise only its matching
                                   nested extensions entries are removed).
                                   Prints {"removed": [...]} and writes the
                                   file only when something was removed.
                                   Absent file: no-op, {} removed.
  require  --file F --pattern RE   exit 0 iff at least one active entry
                                   matches (prints them); exit 1 otherwise.
  dump     --file F                print the active entries as JSON.

Exit: 0 ok; 1 require-not-met; 2 unreadable/unparseable file (the drill
must abort on this: a settings file it cannot read is a state it must not
touch).
"""
import argparse
import json
import re
import sys


def load(path):
    try:
        with open(path, "r", encoding="utf-8") as f:
            text = f.read()
    except FileNotFoundError:
        return None, None
    except OSError as e:
        print(f"error: cannot read {path}: {e}", file=sys.stderr)
        sys.exit(2)
    try:
        data = json.loads(text)
    except json.JSONDecodeError as e:
        print(f"error: {path} is not valid JSON: {e}", file=sys.stderr)
        sys.exit(2)
    if not isinstance(data, dict):
        print(f"error: {path} is not a JSON object", file=sys.stderr)
        sys.exit(2)
    return data, text


def active_entries(data):
    """[(where, kind, value)] for every extension-ish entry."""
    out = []
    exts = data.get("extensions")
    if isinstance(exts, list):
        for e in exts:
            if isinstance(e, str):
                out.append(("extensions", "string", e))
    pkgs = data.get("packages")
    if isinstance(pkgs, list):
        for p in pkgs:
            if isinstance(p, str):
                out.append(("packages", "string", p))
            elif isinstance(p, dict):
                src = p.get("source")
                if isinstance(src, str):
                    out.append(("packages", "source", src))
                nested = p.get("extensions")
                if isinstance(nested, list):
                    for e in nested:
                        if isinstance(e, str):
                            out.append(("packages.extensions", "string", e))
    return out


def matches(pattern, value):
    return re.search(pattern, value, re.IGNORECASE) is not None


def scrub(path, pattern):
    data, _ = load(path)
    if data is None:
        print(json.dumps({"removed": [], "note": "no settings file"}))
        return
    removed = []

    def keep_string(e):
        if isinstance(e, str) and matches(pattern, e):
            removed.append(e)
            return False
        return True

    exts = data.get("extensions")
    if isinstance(exts, list):
        kept = [e for e in exts if keep_string(e) or not isinstance(e, str)]
        # keep non-string entries as-is (unknown shapes are never touched)
        data["extensions"] = kept

    pkgs = data.get("packages")
    if isinstance(pkgs, list):
        kept_pkgs = []
        for p in pkgs:
            if isinstance(p, str):
                if matches(pattern, p):
                    removed.append(p)
                else:
                    kept_pkgs.append(p)
            elif isinstance(p, dict) and isinstance(p.get("source"), str) and matches(pattern, p["source"]):
                removed.append(p["source"])
            elif isinstance(p, dict) and isinstance(p.get("extensions"), list):
                nested_kept = []
                for e in p["extensions"]:
                    if isinstance(e, str) and matches(pattern, e):
                        removed.append(e)
                    else:
                        nested_kept.append(e)
                p["extensions"] = nested_kept
                kept_pkgs.append(p)
            else:
                kept_pkgs.append(p)
        data["packages"] = kept_pkgs

    if removed:
        with open(path, "w", encoding="utf-8") as f:
            json.dump(data, f, indent=2)
            f.write("\n")
    print(json.dumps({"removed": removed}))


def require(path, pattern):
    data, _ = load(path)
    if data is None:
        print(json.dumps({"matches": []}))
        sys.exit(1)
    hits = [(w, k, v) for (w, k, v) in active_entries(data) if matches(pattern, v)]
    print(json.dumps({"matches": [v for (_, _, v) in hits]}))
    sys.exit(0 if hits else 1)


def dump(path):
    data, _ = load(path)
    if data is None:
        print(json.dumps({"entries": []}))
        return
    print(json.dumps({"entries": [{"where": w, "kind": k, "value": v} for (w, k, v) in active_entries(data)]}, indent=2))


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("verb", choices=["scrub", "require", "dump"])
    ap.add_argument("--file", required=True)
    ap.add_argument("--pattern")
    args = ap.parse_args()
    if args.verb in ("scrub", "require"):
        if not args.pattern:
            print("error: --pattern is required for scrub/require", file=sys.stderr)
            sys.exit(2)
    if args.verb == "scrub":
        scrub(args.file, args.pattern)
    elif args.verb == "require":
        require(args.file, args.pattern)
    else:
        dump(args.file)


if __name__ == "__main__":
    main()
