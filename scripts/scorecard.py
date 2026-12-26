#!/usr/bin/env python3
# /// script
# requires-python = ">=3.12"
# dependencies = ["duckdb"]
# ///
"""Judge a month's predictions by what the builds did, and compare our builds with r-universe's.

Usage: uv run --locked scripts/scorecard.py EVIDENCE MONTH OUT
  EVIDENCE  a checkout of the branch `evidence`
  MONTH     YYYY-MM, over for 14 days or more. Before that some outcomes are not in: refused, unless TRIAL is set
  OUT       directory for MONTH.json and MONTH.md

The rules were fixed before there were any predictions: "How to judge the predictions" in bioc-infrastructure,
notes/records/evidence/change-impact/README.md. Change them there first, with a date, and never for a month that was scored.

Reads r-universe's builds from the registry's history of its records, ours from GitHub (`gh`, GH_TOKEN), and the logs of
both from the registry.
"""
import collections
import datetime
import functools
import json
import os
import re
import statistics
import subprocess
import sys
import tempfile
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import duckdb

import resolve

HISTORY = "https://registry.bioconductor.org/data/history/package_changes.parquet"
LOGS = "https://registry.bioconductor.org/raw/logs/{}"
REPO = "repos/seandavi/bioc-package-builder"
# Before this our builder built a few packages, by hand and late: their times say nothing.
EVERY_PACKAGE_SINCE = datetime.datetime(2026, 12, 23, tzinfo=datetime.UTC)
WINDOW = datetime.timedelta(days=14)
BEFORE = datetime.timedelta(days=60)  # how far back a package's last build is looked for in ours
FLAGGED = ("import", "use", "internal")
# ponytail: the universes as they are now. In the month of a Bioconductor release, score before BRANCHES changes.
UNIVERSES = {b["universe"]: b["bioc"] for b in resolve.BRANCHES.values()}

LINES = {b["r"]: b["bioc"] for b in resolve.BRANCHES.values()}

Build = collections.namedtuple("Build", "builder package bioc sha at ok jobs")  # jobs: those that failed, for their logs


def fetch(url):
    with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "bioc-package-builder"}), timeout=120) as r:
        return r.read()


def when(text):
    return datetime.datetime.fromisoformat(text)


# ---- What the builds did ----

def r_universe(parquet, since):
    """Its builds, from every change of its records. A run that ended in two ways, retried, is two builds."""
    rows = duckdb.sql(f"""select universe, package, epoch(obs_ts), json_object('failure', record->'$._failure', 'jobs', record->'$._jobs',
        'created', record->>'$._created', 'url', record->>'$._buildurl', 'commit', record->'$._commit')
        from read_parquet('{parquet}') where record is not null and not coalesce(removed, false) and universe in ('{"','".join(UNIVERSES)}')
        and epoch(obs_ts) >= {since.timestamp()} order by obs_ts""").fetchall()
    builds, commits = {}, {}
    for universe, package, _, text in rows:
        r = json.loads(text)
        for sha in filter(None, (r["commit"], (r["failure"] or {}).get("commit"))):
            commits[sha["id"]] = datetime.datetime.fromtimestamp(sha["time"], datetime.UTC)
        if r["failure"]:  # the source package did not build: no jobs but that one
            f = r["failure"]
            one = Build("r-universe", package, UNIVERSES[universe], f["commit"]["id"], when(f["date"]), False, (f["job"]["job"],))
            builds.setdefault((universe, package, f.get("buildurl") or f["job"]["job"], False), one)
        if r["created"] and r["commit"]:
            linux = [j for j in r["jobs"] or () if j["config"].startswith("linux")]
            bad = tuple(j["job"] for j in linux if j["check"] in ("ERROR", "FAIL"))
            if linux:
                one = Build("r-universe", package, UNIVERSES[universe], r["commit"]["id"], when(r["created"]), not bad, bad)
                builds.setdefault((universe, package, r["url"], True), one)
    return sorted(builds.values(), key=lambda b: b.at), commits


def gh(path):
    return json.loads(subprocess.run(["gh", "api", path], check=True, stdout=subprocess.PIPE).stdout)


def ours(since, until):
    """Our builds. As for r-universe, only source and Linux jobs count."""
    runs, day = [], since
    while day < until:
        end, page = day + datetime.timedelta(days=1), 1
        while True:
            got = gh(f"{REPO}/actions/workflows/build-package.yml/runs?event=workflow_dispatch&branch=main&status=completed&per_page=100&page={page}"
                     f"&created={day:%Y-%m-%dT%H:%M:%SZ}..{end - datetime.timedelta(seconds=1):%Y-%m-%dT%H:%M:%SZ}")["workflow_runs"]
            runs += got
            if len(got) < 100:
                break
            page += 1
        day = end

    def one(run):
        title = re.match(r"https://git\.bioconductor\.org/packages/([\w.]+)@([0-9a-f]{40})\b", run["display_title"])
        if not title or run["conclusion"] not in ("success", "failure"):
            return None
        jobs = gh(f"{REPO}/actions/runs/{run['id']}/jobs?per_page=100")["jobs"]
        mine = [j for j in jobs if re.match(r"build / (source|linux-)", j["name"]) and j["conclusion"] in ("success", "failure")]
        line = next((LINES[m[1]] for j in jobs if (m := re.match(r"build / \w+-(devel|release)-", j["name"]))), None)
        bad = tuple(j["id"] for j in mine if j["conclusion"] == "failure")
        # The jobs after a source job that failed are skipped, and then no name says which branch it was. The log does.
        if line is None and bad and (m := re.search(r"candidates/(\d+\.\d+)", log(bad[0]) or "")):
            line = m[1]
        return Build("ours", title[1], line, title[2], when(run["updated_at"]), not bad, bad) if mine and line else None

    with ThreadPoolExecutor(8) as pool:
        return sorted((x for x in pool.map(one, runs) if x), key=lambda b: b.at)


@functools.cache
def log(job):
    try:
        text = fetch(LOGS.format(job)).decode("utf-8", "replace")
    except OSError:
        return None
    text = re.sub(r"(?m)^﻿?\d{4}-\d\d-\d\dT[\d:.]+Z ?", "", text)
    return re.sub(r"\x1b\[[0-9;]*[A-Za-z]", "", text)


Q = "[‘’'\"`]"
NOT_EXPORTED = [re.compile(rf"objects? (.{{1,400}}?) (?:is|are) not exported by {Q}namespace:([\w.]+)", re.S),
                re.compile(rf"({Q}?[^\s]+{Q}?) is not an exported object from {Q}namespace:([\w.]+)")]
NOT_FOUND = [re.compile(rf"object {Q}([^\n‘’'\"]{{1,80}}){Q} not found"), re.compile(rf"could not find function {Q}([^\n]{{1,80}}?){Q}(?:\s|$)")]


def missing(text):
    """The names that a log says are missing: {(package, name)}, package None when it does not say from where."""
    out = set()
    for pattern in NOT_EXPORTED:
        for names, package in pattern.findall(text):
            out |= {(package, n.strip("‘’'\"` \n")) for n in names.split(",")}
    return out | {(None, n) for pattern in NOT_FOUND for n in pattern.findall(text)}


# ---- The rules ----

def broken_by(build, line, near):
    """Whether the logs of a failed build name something that this update removed. None: no log to tell. `near`: the package
    is known to need the updated one. If not, the log must also name that one, or the name be one it is hard to have by chance."""
    texts = [t for j in build.jobs if (t := log(j)) is not None]
    if not texts:
        return None
    gone = {*line["change"]["removed"], *line["change"]["internals"]}
    return any(n in gone and (p == line["package"] or p is None and (near or len(n) >= 8)) for t in texts for p, n in missing(t))


def judge(line, package, builds, near=True):
    """(outcome, {builder: hours until its first build that shows the break}) of one package after one update."""
    at, results, shown = when(line["at"]), [], {}
    for builder in ("ours", "r-universe"):
        mine = [b for b in builds.get((package, line["bioc_version"]), ()) if b.builder == builder]
        before = [b for b in mine if b.at < at]
        after = [b for b in mine if at <= b.at <= at + WINDOW]
        if not before or not before[-1].ok or not after:
            continue
        first = after[0]
        broken = False if first.ok else broken_by(first, line, near)
        if broken is not None:
            results.append((first.at, broken))
        if broken:
            shown[builder] = round((first.at - at).total_seconds() / 3600, 1)
    if not results:
        return "not tested", {}
    return ("broken" if min(results)[1] else "not broken"), shown


def score(lines, builds):
    by = collections.defaultdict(list)
    for b in builds:
        by[b.package, b.bioc].append(b)
    count = {k: collections.Counter() for k in ("flagged", "blocked")}
    cases, claimed = [], set()
    updates = [x for x in lines if "error" not in x]
    for line in updates:
        groups = {"flagged": [a["package"] for a in line["affected"] if a["found"].keys() & set(FLAGGED)]}
        groups["blocked"] = [p for p in line["downstream"] if p not in groups["flagged"]]
        for group, packages in groups.items():
            for package in packages:
                outcome, hours = judge(line, package, by)
                count[group][outcome] += 1
                claimed.add((package, line["package"], line["new"]["version"], line["bioc_version"]))
                if outcome != "not tested":
                    cases.append({"group": group, "package": package, "bioc_version": line["bioc_version"], "outcome": outcome, "hours": hours,
                                  "because": f"{line['package']} {line['new']['version']}", "origin": line.get("origin", "bioconductor")})
    # Missed: any other package that newly failed, and whose log names what an update removed.
    for line in updates:
        if not (line["change"]["removed"] or line["change"]["internals"]):
            continue
        for package, bioc in list(by):
            if bioc != line["bioc_version"] or package == line["package"] or (package, line["package"], line["new"]["version"], bioc) in claimed:
                continue
            outcome, hours = judge(line, package, by, near=False)
            if outcome == "broken":
                count.setdefault("missed", collections.Counter())["broken"] += 1
                cases.append({"group": "missed", "package": package, "bioc_version": bioc, "outcome": outcome, "hours": hours,
                              "because": f"{line['package']} {line['new']['version']}", "origin": line.get("origin", "bioconductor")})
    return {
        "updates": len(updates), "not_compared": len(lines) - len(updates),
        "updates_flagging": sum(any(a["found"].keys() & set(FLAGGED) for a in x["affected"]) for x in updates),
        "flagged": {"right": count["flagged"]["broken"], "false_alarm": count["flagged"]["not broken"], "not_tested": count["flagged"]["not tested"]},
        "blocked": {"broken": count["blocked"]["broken"], "not_broken": count["blocked"]["not broken"], "not_tested": count["blocked"]["not tested"]},
        "missed": count.get("missed", {}).get("broken", 0), "cases": cases,
    }


def same_commits(builds, commits, start, end):
    """Commits of the month that both built: how long each took from the commit, and where the results differ."""
    first = {}
    for b in builds:
        first.setdefault((b.package, b.bioc, b.sha), {}).setdefault(b.builder, b)
    rows = []
    for (package, bioc, sha), pair in first.items():
        made = commits.get(sha)
        if len(pair) == 2 and made and start <= made < end:
            rows.append({"package": package, "bioc_version": bioc, "commit": sha, "ours_ok": pair["ours"].ok, "r_universe_ok": pair["r-universe"].ok,
                         "ours_minutes": round((pair["ours"].at - made).total_seconds() / 60), "r_universe_minutes": round((pair["r-universe"].at - made).total_seconds() / 60)})
    # A commit that both saw two days late was pushed late: that says nothing about either.
    timed = [r for r in rows if min(r["ours_minutes"], r["r_universe_minutes"]) < 2880]
    median = lambda key: round(statistics.median(r[key] for r in timed)) if timed else None
    return {"commits": len(rows), "timed": len(timed), "ours_median_minutes": median("ours_minutes"), "r_universe_median_minutes": median("r_universe_minutes"),
            "ours_first": sum(r["ours_minutes"] < r["r_universe_minutes"] for r in timed),
            "differ": [r for r in rows if r["ours_ok"] != r["r_universe_ok"]]}


def report(month, s):
    f, b, c = s["flagged"], s["blocked"], s["same_commits"]
    seen = [x for x in s["cases"] if x["hours"]]
    only = lambda who: sum(set(x["hours"]) == {who} for x in seen)
    both = [x["hours"] for x in seen if len(x["hours"]) == 2]
    out = [f"# Scorecard {month}", "",
           "The rules: [How to judge the predictions](https://github.com/seandavi/bioc-infrastructure/tree/main/notes/records/evidence/change-impact#how-to-judge-the-predictions).", "",
           "## Predictions", "",
           f"{s['updates']} updates were compared ({s['not_compared']} could not be), and {s['updates_flagging']} of them flagged a package.", "",
           "| | Broken by the update | Not broken | Not tested |", "|---|---|---|---|",
           f"| Flagged | {f['right']} (right) | {f['false_alarm']} (false alarm) | {f['not_tested']} |",
           f"| Blocked, by one that should not install | {b['broken']} | {b['not_broken']} | {b['not_tested']} |",
           f"| Neither | {s['missed']} (missed) | | |", "",
           "*Not tested*: no build within 14 days, or its last build before had failed too, or there is no log.", "",
           "## Who showed the break first", "",
           f"Of {len(seen)} breaks: seen by both {len(both)} (ours first {sum(h['ours'] < h['r-universe'] for h in both)}), by ours alone {only('ours')}, by r-universe alone {only('r-universe')}.", "",
           "Ours builds what is flagged on purpose, so it is expected to see more of those.", "",
           "## The same commit", "",
           f"{c['commits']} commits of the month were built by both. Median minutes from commit to finished build, for {c['timed']}: ours {c['ours_median_minutes']}, r-universe {c['r_universe_median_minutes']}. Ours was first for {c['ours_first']}.", "",
           "Only commits since our builder builds every package (2026-12-23). Commit dates can be earlier than the push. r-universe's times are those of its records.", "",
           f"The source package or Linux checks ended differently for {len(c['differ'])}. Whose fault each was needs a person:", ""]
    out += [f"- {r['package']} {r['bioc_version']} `{r['commit'][:8]}`: ours {'good' if r['ours_ok'] else 'failed'}, r-universe {'good' if r['r_universe_ok'] else 'failed'}" for r in c["differ"]]
    if s["cases"]:
        out += ["", "## Every tested case", "", "| | Package | Bioconductor | Because of | Outcome | Hours until shown |", "|---|---|---|---|---|---|"]
        out += [f"| {x['group']} | {x['package']} | {x['bioc_version']} | {x['because']}{' (CRAN)' if x['origin'] == 'cran' else ''} | {x['outcome']} | "
                + ", ".join(f"{k} {v}" for k, v in x["hours"].items()) + " |" for x in s["cases"]]
    return "\n".join(out) + "\n"


def main(evidence, month, out):
    if not re.fullmatch(r"\d{4}-(0[1-9]|1[0-2])", month):
        raise SystemExit(f"{month!r} is not a month")
    start = when(f"{month}-01T00:00:00+00:00")
    end = (start + datetime.timedelta(days=32)).replace(day=1)
    if datetime.datetime.now(datetime.UTC) < end + WINDOW and not os.environ.get("TRIAL"):
        raise SystemExit(f"{month} ended less than 14 days ago: some outcomes are not in yet")
    file = Path(evidence) / "predictions" / f"{month}.ndjson"
    lines = [json.loads(x) for x in file.read_text().splitlines()] if file.exists() else []
    with tempfile.TemporaryDirectory() as tmp:
        parquet = Path(tmp) / "history.parquet"
        parquet.write_bytes(fetch(HISTORY))
        theirs, commits = r_universe(parquet, start - 3 * BEFORE)
    until = min(end + WINDOW, datetime.datetime.now(datetime.UTC))
    builds = sorted(theirs + ours(start - BEFORE, until), key=lambda b: b.at)
    result = {"schema": 1, "month": month, **score(lines, builds), "same_commits": same_commits(builds, commits, max(start, EVERY_PACKAGE_SINCE), end)}
    Path(out).mkdir(parents=True, exist_ok=True)
    (Path(out) / f"{month}.json").write_text(json.dumps(result, indent=1) + "\n")
    (Path(out) / f"{month}.md").write_text(report(month, result))
    print(report(month, result))


if __name__ == "__main__":
    if len(sys.argv) != 4:
        raise SystemExit(__doc__)
    main(*sys.argv[1:])
