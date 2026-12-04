#!/usr/bin/env python3
"""Decision-record lint: unique numbers, complete index, headers that match filenames.

Guards any numbered decision-record directory (ADRs here). Stdlib only, so the
file can be copied as-is into another repo that keeps numbered records.

Why this exists: numbers are minted as "highest + 1" on parallel branches, so
collisions land silently. A number that maps to two documents makes every bare
"ADR-NNN" cross-reference in rules and code ambiguous. The index (README) is
what humans and agents trust for discovery, so it must stay complete and
link-valid in both directions.

Checks (all hard failures unless noted):
  1. No two record files share a number prefix (minus --allow-dup legacy list).
  2. Every numbered record file in the directory is linked from the index.
  3. Every relative .md/.html link in the index resolves to a real file.
  4. Each .md record's H1 is "# <PREFIX>-<NNN>:" with NNN matching its filename.
  5. Each .md record has Status and Date lines (WARNING only — legacy tolerance).
  6. A governance rule file exists (default .claude/rules/decision-records.md,
     relative to the working directory) and references the records dir — the
     agent-facing rule that says "every record change updates the index" must
     itself exist in every repo the tool guards, or agents in that repo never
     learn the discipline the lint enforces.

Usage:
  check-decision-records.py --dir docs/adr --prefix ADR \
      [--index README.md] [--allow-dup 036,040] \
      [--rule-file .claude/rules/decision-records.md] [--quiet]
"""

from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path

NUMBERED = re.compile(r"^(\d{3,4})-.+\.(md|html)$")
# any relative link target in the index that looks like a record or companion doc
INDEX_LINK = re.compile(r"\]\(((?:[\w.-]+/)?[\w-]+\.(?:md|html))\)")


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--dir", required=True, help="records directory (scanned non-recursively)")
    ap.add_argument("--prefix", default="ADR", help="record prefix expected in H1 titles (ADR, DDR, ...)")
    ap.add_argument("--index", default="README.md", help="index file, relative to --dir")
    ap.add_argument("--allow-dup", default="", help="comma-separated legacy duplicate numbers to tolerate")
    ap.add_argument("--rule-file", default=".claude/rules/decision-records.md",
                    help="agent governance rule that must exist and reference --dir (relative to cwd)")
    ap.add_argument("--quiet", action="store_true", help="print only failures")
    args = ap.parse_args()

    root = Path(args.dir)
    if not root.is_dir():
        print(f"FAIL: --dir {root} is not a directory")
        return 2
    index_path = root / args.index
    allow_dup = {str(int(n)) for n in args.allow_dup.split(",") if n.strip()}

    errors: list[str] = []
    warnings: list[str] = []

    records: dict[str, list[str]] = {}  # number (no leading zeros) -> filenames
    for f in sorted(root.iterdir()):
        m = NUMBERED.match(f.name)
        if f.is_file() and m:
            records.setdefault(str(int(m.group(1))), []).append(f.name)

    if not records:
        print(f"FAIL: no numbered record files found in {root}")
        return 2

    # An .html sharing a number with an .md is a companion, not a collision: a
    # number is duplicated when 2+ .md records claim it, or when an html-only
    # number has 2+ files.
    for num, files in sorted(records.items(), key=lambda kv: int(kv[0])):
        mds = [f for f in files if f.endswith(".md")]
        dup = mds if len(mds) > 1 else (files if not mds and len(files) > 1 else [])
        if dup and num not in allow_dup:
            errors.append(f"duplicate number {num}: {', '.join(dup)} "
                          f"(pick the next free number; bare {args.prefix}-{num} references are now ambiguous)")
    for num in sorted(allow_dup, key=int):
        if len(records.get(num, [])) <= 1:
            warnings.append(f"--allow-dup {num} no longer duplicated — remove it from the allowlist")

    if not index_path.is_file():
        errors.append(f"index {index_path} missing")
    else:
        index_text = index_path.read_text(encoding="utf-8")
        linked = set(INDEX_LINK.findall(index_text))
        for files in records.values():
            for name in files:
                if name not in linked:
                    errors.append(f"{name} has no row in {args.index}")
        for target in sorted(linked):
            if not (root / target).is_file():
                errors.append(f"{args.index} links to missing file: {target}")

    rule_path = Path(args.rule_file)
    if not rule_path.is_file():
        errors.append(f"governance rule missing: {rule_path} — every decision-record repo carries the "
                      f"agent rule ('any record change updates the index'); create it or pass --rule-file")
    elif str(root) not in rule_path.read_text(encoding="utf-8"):
        errors.append(f"{rule_path} never mentions '{root}' — the rule must reference the records dir it governs")

    # "ADR-001:" is the convention; "ADR 001:" appears in the earliest records,
    # so both are accepted.
    h1_re = re.compile(rf"^#\s+{re.escape(args.prefix)}[- ]0*(\d+)\s*:", re.MULTILINE)
    status_re = re.compile(r"\*\*Status:?\*\*", re.IGNORECASE)
    date_re = re.compile(r"\*\*Date:?\*\*", re.IGNORECASE)
    for num, files in records.items():
        for name in files:
            if not name.endswith(".md"):
                continue
            head = "\n".join((root / name).read_text(encoding="utf-8").splitlines()[:40])
            m = h1_re.search(head)
            if not m:
                errors.append(f"{name}: no '# {args.prefix}-NNN:' H1 in first 40 lines")
            elif str(int(m.group(1))) != num:
                errors.append(f"{name}: H1 says {args.prefix}-{m.group(1)} but filename says {num}")
            if not status_re.search(head):
                warnings.append(f"{name}: no **Status:** line in first 40 lines")
            if not date_re.search(head):
                warnings.append(f"{name}: no **Date:** line in first 40 lines")

    for w in warnings:
        print(f"WARN: {w}")
    for e in errors:
        print(f"FAIL: {e}")
    total = sum(len(v) for v in records.values())
    if errors:
        print(f"BLOCKED: {len(errors)} error(s) across {total} records in {root}")
        return 1
    if not args.quiet:
        print(f"READY: {total} records in {root} — numbers unique (allowing {len(allow_dup)} legacy dups), "
              f"index complete, links resolve")
    return 0


if __name__ == "__main__":
    sys.exit(main())
