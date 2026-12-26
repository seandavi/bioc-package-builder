#!/usr/bin/env python3
"""Predict, as each new version arrives, what it breaks, and write that down before the builds tell.

Usage: uv run --locked scripts/api_impact.py log SEEN OUT
  SEEN  directory with what the last run saw, {bioc_version}.json: {package: version}. A version without a
        file is only recorded: there is nothing to compare with yet.
  OUT   directory for the same files brought up to date, and new.ndjson: a line per new version of a package that
        others depend on, also when it is predicted to break nothing

Runs inside api_impact.py's environment, which has scip-r. README, "The log".
"""
import datetime
import json
import sys
import time
from pathlib import Path

import resolve

BUDGET = 20 * 60  # seconds. What is left waits for the next run: a Bioconductor release changes every package.


def updates(seen, records):
    return sorted((p, seen[p], r["Version"]) for p, r in records.items() if p in seen and seen[p] != r["Version"])


def log(api, seen_dir, out_dir, versions, run_url="", budget=BUDGET):
    """Returns how many updates wait for the next run."""
    end, waiting = time.monotonic() + budget, 0
    out_dir.mkdir(parents=True, exist_ok=True)
    with open(out_dir / "new.ndjson", "w") as lines:
        for bioc in versions:
            records = api.packages(api.CANDIDATES.format(bioc))
            if not records:
                raise SystemExit(f"no candidates for {bioc}")
            file = seen_dir / f"{bioc}.json"
            seen = json.loads(file.read_text()) if file.exists() else {}
            needed = set().union(*(api.dependencies(r, (*api.HARD, "Suggests")) for r in records.values()))
            for package, old, new in updates(seen, records):
                if package in needed:
                    if time.monotonic() > end:
                        waiting += 1
                        continue
                    line = {"at": datetime.datetime.now(datetime.UTC).isoformat(timespec="seconds"), "run": run_url}
                    try:
                        line |= api.impact(package, bioc, old, new)
                    except (LookupError, SystemExit) as e:  # a version that is gone stays gone: say so and go on
                        line |= {"schema": 1, "package": package, "bioc_version": bioc, "old": {"version": old}, "new": {"version": new}, "error": str(e)}
                    except Exception as e:  # anything else may work next time
                        print(f"::warning::{package} {new} was not compared: {type(e).__name__}")
                        waiting += 1
                        continue
                    lines.write(json.dumps(line, separators=(",", ":")) + "\n")
                    lines.flush()
                    print(bioc, package, old, "->", new, line.get("error") or f"{len(line['affected'])} of {line['dependents']} flagged")
                seen[package] = new
            seen |= {p: r["Version"] for p, r in records.items() if p not in seen}
            (out_dir / f"{bioc}.json").write_text(json.dumps(seen, indent=0, sort_keys=True) + "\n")
    return waiting


def main(api, seen_dir, out_dir, run_url):
    waiting = log(api, Path(seen_dir), Path(out_dir), sorted(b["bioc"] for b in resolve.BRANCHES.values()), run_url)
    if waiting:
        print(f"::notice::{waiting} updates wait for the next run")
    return 0


if __name__ == "__main__":
    sys.exit(__doc__)
