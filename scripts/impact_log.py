#!/usr/bin/env python3
"""Predict, as each new version arrives, what it breaks, and write that down before the builds tell.

Usage: uv run --locked scripts/api_impact.py log EVIDENCE OUT
  EVIDENCE  a checkout of the branch `evidence`: seen/, what the last run saw, and predictions/
  OUT       directory for what is to be added to it:
              new.ndjson             a line per new version of a package that others depend on, also when it is predicted
                                     to break nothing
              seen/<repo>.json       {package: version}, brought up to date. <repo> is a Bioconductor version, for the
                                     registry's candidates, or cran-<version>, for the CRAN packages those depend on.
                                     One without a file is only recorded: there is nothing to compare with yet
              rebuilds/<version>.json  what the scheduler may build to find out: the packages that a new candidate of
                                     the last days probably broke

Runs inside api_impact.py's environment, which has scip-r. README, "The log".
"""
import datetime
import json
import time
from pathlib import Path

import resolve

BUDGET = 20 * 60  # seconds. What is left waits for the next run: a Bioconductor release changes every package.
REBUILD_DAYS = 7  # how long a prediction stays on the list
# Sure enough to build for. In a replay of 338 updates the others did not point to breaks: bioc-infrastructure,
# notes/records/evidence/change-impact.
REBUILD_FOR = ("import", "use", "internal")


def updates(seen, records):
    return sorted((p, seen[p], r["Version"]) for p, r in records.items() if p in seen and seen[p] != r["Version"])


def log(api, evidence, out, versions, run_url="", budget=BUDGET):
    """Returns how many updates wait for the next run."""
    end, waiting = time.monotonic() + budget, 0
    (out / "seen").mkdir(parents=True, exist_ok=True)
    on_cran = None
    with open(out / "new.ndjson", "w") as lines:
        # All of Bioconductor first: those predictions start builds
        for cran, bioc in [(False, b) for b in versions] + [(True, b) for b in versions]:
            candidates = api.packages(api.CANDIDATES.format(bioc))
            if not candidates:
                raise SystemExit(f"no candidates for {bioc}")
            if cran and on_cran is None:  # asked for once, and not when the time is up
                try:
                    on_cran = api.packages(api.CRAN) if time.monotonic() < end else {}
                except Exception:
                    on_cran = {}
                if not on_cran:  # Bioconductor's predictions are not lost for it, and CRAN's next version is compared with the same one
                    print("::warning::CRAN's list of packages was not read")
            records = on_cran if cran else candidates
            if not records:
                continue
            needed = set().union(*(api.dependencies(r, (*api.HARD, "Suggests")) for r in candidates.values()))
            if cran:  # a package that is in both is Bioconductor's
                records = {p: r for p, r in records.items() if p in needed and p not in candidates}
            name = f"cran-{bioc}.json" if cran else f"{bioc}.json"
            file = evidence / "seen" / name
            seen = json.loads(file.read_text()) if file.exists() else {}
            for package, old, new in updates(seen, records):
                if package in needed:
                    if time.monotonic() > end:
                        waiting += 1
                        continue
                    line = {"at": datetime.datetime.now(datetime.UTC).isoformat(timespec="seconds"), "run": run_url}
                    try:
                        line |= api.impact(package, bioc, old, new, cran)
                    except (LookupError, SystemExit) as e:  # a version that is gone stays gone: say so and go on
                        line |= {"schema": 1, "package": package, "origin": "cran" if cran else "bioconductor", "bioc_version": bioc,
                                 "old": {"version": old}, "new": {"version": new}, "error": str(e)}
                    except Exception as e:  # anything else may work next time
                        print(f"::warning::{package} {new} was not compared: {type(e).__name__}")
                        waiting += 1
                        continue
                    lines.write(json.dumps(line, separators=(",", ":")) + "\n")
                    lines.flush()
                    print(name[:-5], package, old, "->", new, line.get("error") or f"{len(line['affected'])} of {line['dependents']} flagged")
                seen[package] = new
            seen |= {p: r["Version"] for p, r in records.items() if p not in seen}
            (out / "seen" / name).write_text(json.dumps(seen, indent=0, sort_keys=True) + "\n")
    return waiting


def rebuilds(api, evidence, out, versions, now=None):
    """The packages worth a build, from the predictions of the last days and the new ones."""
    since = ((now or datetime.datetime.now(datetime.UTC)) - datetime.timedelta(days=REBUILD_DAYS)).isoformat(timespec="seconds")
    files = [*sorted((evidence / "predictions").glob("*.ndjson"))[-2:], out / "new.ndjson"]  # a month and the one before
    lines = [json.loads(text) for f in files for text in f.read_text().splitlines()]
    (out / "rebuilds").mkdir(exist_ok=True)
    for bioc in versions:
        current = {p: r["Version"] for p, r in api.packages(api.CANDIDATES.format(bioc)).items()}
        listed = [{"package": a["package"], "at": x["at"], "because": {"package": x["package"], "version": x["new"]["version"]}}
                  for x in lines
                  # Not CRAN's yet: what our builds install can be older than CRAN (#37). And not for a version that was replaced.
                  if x["bioc_version"] == bioc and x["at"] >= since and x.get("origin") != "cran" and current.get(x["package"]) == x["new"]["version"]
                  for a in x.get("affected", ()) if a["found"].keys() & set(REBUILD_FOR)]
        (out / "rebuilds" / f"{bioc}.json").write_text(json.dumps({"bioc_version": bioc, "builds": listed}, indent=1) + "\n")


def main(api, evidence, out, run_url):
    evidence, out, versions = Path(evidence), Path(out), sorted(b["bioc"] for b in resolve.BRANCHES.values())
    waiting = log(api, evidence, out, versions, run_url)
    rebuilds(api, evidence, out, versions)
    if waiting:
        print(f"::notice::{waiting} updates wait for the next run")
    return 0
