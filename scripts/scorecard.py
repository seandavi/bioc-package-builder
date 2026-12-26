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
REPO = "repos/" + os.environ.get("GITHUB_REPOSITORY", "seandavi/bioc-package-builder")  # Actions sets it
# Before this our builder built a few packages, by hand and late: their times say nothing.
EVERY_PACKAGE_SINCE = datetime.datetime(2026, 12, 23, tzinfo=datetime.UTC)
WINDOW = datetime.timedelta(days=14)
BEFORE = datetime.timedelta(days=60)  # how far back a package's last build is looked for in ours
FLAGGED = ("import", "use", "internal")
# What devel was, newest first, and since when. Add a line at each Bioconductor release, when BRANCHES changes.
DEVEL = [(datetime.datetime.fromisoformat(t + "T00:00:00+00:00"), v) for t, v in (("2026-11-24", "3.25"), ("2026-04-29", "3.24"), ("2000-01-01", "3.23"))]
if DEVEL[0][1] != resolve.BRANCHES["devel"]["bioc"]:
    raise SystemExit("DEVEL has no line for the devel version in resolve.py")

LINES = {b["r"]: b["bioc"] for b in resolve.BRANCHES.values()}

Build = collections.namedtuple("Build", "builder package bioc sha at ok jobs")  # jobs: those that failed, for their logs


def fetch(url):
    with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "bioc-package-builder"}), timeout=120) as r:
        return r.read()


def when(text):
    return datetime.datetime.fromisoformat(text)


# ---- What the builds did ----

def version_at(universe, at):
    """The Bioconductor version that a universe built at that time."""
    n = next(i for i, (since, _) in enumerate(DEVEL) if at >= since)
    return DEVEL[n][1] if universe == "bioc" else DEVEL[n + 1][1] if n + 1 < len(DEVEL) else None


def r_universe(parquet, since):
    """Its builds, from every change of its records: one for each job that failed to make the source package, and one for each package made."""
    rows = duckdb.sql(f"""select universe, package, json_object('failure', record->'$._failure', 'jobs', record->'$._jobs', 'ref', record->>'$.RemoteRef',
        'created', record->>'$._created', 'url', record->>'$._buildurl', 'commit', record->'$._commit')
        from read_parquet('{parquet}') where record is not null and not coalesce(removed, false) and universe in ('bioc', 'bioc-release')
        and epoch(obs_ts) >= {since.timestamp()} order by obs_ts""").fetchall()
    builds, commits = {}, {}
    for universe, package, text in rows:
        r = json.loads(text)
        for commit in filter(None, (r["commit"], (r["failure"] or {}).get("commit"))):
            commits[commit["id"]] = datetime.datetime.fromtimestamp(commit["time"], datetime.UTC)
        if f := r["failure"]:  # retried daily, as another job
            at = when(f["date"])
            builds.setdefault((universe, package, "failed", f["job"]["job"]),
                              Build("r-universe", package, version_at(universe, at), f["commit"]["id"], at, False, (f["job"]["job"],)))
        linux = [x for x in r["jobs"] or () if x["config"].startswith("linux")]
        if r["created"] and r["commit"] and linux:
            bad = tuple(x["job"] for x in linux if x["check"] in ("ERROR", "FAIL"))
            at = when(r["created"])
            ref = re.fullmatch(r"RELEASE_(\d+)_(\d+)", r["ref"] or "")  # a package can be left from the version before
            builds.setdefault((universe, package, r["url"], tuple(x["job"] for x in linux)),
                              Build("r-universe", package, f"{ref[1]}.{ref[2]}" if ref else version_at(universe, at), r["commit"]["id"], at, not bad, bad))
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

    def attempts(run):
        """Each attempt is a build. It ends when its source and Linux jobs have: Windows and containers take longer, and are not compared."""
        title = re.match(r"https://git\.bioconductor\.org/packages/([\w.]+)@([0-9a-f]{40})\b", run["display_title"])
        if not title:
            return []
        by, page = collections.defaultdict(list), 1
        while True:
            got = gh(f"{REPO}/actions/runs/{run['id']}/jobs?filter=all&per_page=100&page={page}")["jobs"]
            for j in got:
                by[j["run_attempt"]].append(j)
            if len(got) < 100:
                break
            page += 1
        names = [j["name"] for jobs in by.values() for j in jobs]
        line = next((LINES[m[1]] for n in names if (m := re.match(r"build / \w+-(devel|release)-", n))), None)
        out = []
        for jobs in by.values():
            mine = [j for j in jobs if re.match(r"build / (source|linux-)", j["name"]) and j["conclusion"] in ("success", "failure")]
            bad = tuple(j["id"] for j in mine if j["conclusion"] == "failure")
            # The jobs after a source job that failed are skipped, and then no name says which branch it was. The log does.
            of = line or (bad and (m := re.search(r"candidates/(\d+\.\d+)", log(bad[0]) or "")) and m[1])
            if mine and of:
                out.append(Build("ours", title[1], of, title[2], max(when(j["completed_at"]) for j in mine), not bad, bad))
        return out

    with ThreadPoolExecutor(8) as pool:
        return sorted((b for found in pool.map(attempts, runs) for b in found), key=lambda b: b.at)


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

def telling(name):
    """Whether a missing name says something without its package: not an `x` or a `gone`."""
    return len(name) >= 8 or re.search(r"[^A-Za-z0-9]", name) is not None


def cause(build, updates):
    """The one update that a failed build's logs blame: the index in `updates`, None for none of them, "no log" when there is none to read.
    The same for every package, whether it was predicted to break or not."""
    texts = [t for j in build.jobs if (t := log(j)) is not None]
    if not texts:
        return "no log"
    names = set().union(*map(missing, texts))
    best = None
    for i, line in enumerate(updates):
        if line["bioc_version"] != build.bioc or not when(line["at"]) <= build.at <= when(line["at"]) + WINDOW:
            continue
        gone = {*line["change"]["removed"], *line["change"]["internals"]}
        named = any(p == line["package"] and n in gone for p, n in names)
        if named or any(p is None and n in gone and telling(n) for p, n in names):
            best = max(best or (False, "", 0), (named, line["at"], i))  # one that is named comes first, then the latest
    return best and best[2]


def judge(i, package, builds, causes, updates):
    """(outcome, {builder: hours until its first build that shows the break}) of one package after one update. Both builders' builds
    are one row in time: what counts is the last one before the update and the first one after it, whoever made them."""
    line = updates[i]
    at, mine = when(line["at"]), builds.get((package, line["bioc_version"]), ())
    before, after = [b for b in mine if b.at < at], [b for b in mine if at <= b.at <= at + WINDOW]
    if not before or not before[-1].ok or not after or (not after[0].ok and causes(after[0]) == "no log"):
        return "not tested", {}
    if after[0].ok or causes(after[0]) != i:
        return "not broken", {}
    shown = {}
    for b in after:
        if not b.ok and b.builder not in shown and causes(b) == i:
            shown[b.builder] = round((b.at - at).total_seconds() / 3600, 1)
    return "broken", shown


def score(lines, builds):
    by = collections.defaultdict(list)
    for b in builds:
        by[b.package, b.bioc].append(b)
    count = {k: collections.Counter() for k in ("flagged", "blocked")}
    cases, claimed = [], set()
    updates = [x for x in lines if "error" not in x]
    causes = functools.cache(lambda build: cause(build, updates))
    for i, line in enumerate(updates):
        groups = {"flagged": [a["package"] for a in line["affected"] if a["found"].keys() & set(FLAGGED)]}
        groups["blocked"] = [p for p in line["downstream"] if p not in groups["flagged"]]
        for group, packages in groups.items():
            for package in packages:
                outcome, hours = judge(i, package, by, causes, updates)
                count[group][outcome] += 1
                claimed.add((package, line["package"], line["new"]["version"], line["bioc_version"]))
                if outcome != "not tested":
                    cases.append({"group": group, "package": package, "bioc_version": line["bioc_version"], "outcome": outcome, "hours": hours,
                                  "because": f"{line['package']} {line['new']['version']}", "origin": line.get("origin", "bioconductor")})
    # Missed: any other package that newly failed, and whose log names what an update removed.
    for i, line in enumerate(updates):
        if not (line["change"]["removed"] or line["change"]["internals"]):
            continue
        for package, bioc in list(by):
            if bioc != line["bioc_version"] or package == line["package"] or (package, line["package"], line["new"]["version"], bioc) in claimed:
                continue
            outcome, hours = judge(i, package, by, causes, updates)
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
    seen = [set(pair) for pair in first.values() if start <= min(b.at for b in pair.values()) < end]
    return {"commits": len(rows), "only_ours": seen.count({"ours"}), "only_r_universe": seen.count({"r-universe"}), "timed": len(timed), "ours_median_minutes": median("ours_minutes"), "r_universe_median_minutes": median("r_universe_minutes"),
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
           f"{c['commits']} commits of the month were built by both. {c['only_ours']} more were built by ours alone and {c['only_r_universe']} by r-universe alone, older commits built again included. Median minutes from commit to the end of the source and Linux jobs, for {c['timed']}: ours {c['ours_median_minutes']}, r-universe {c['r_universe_median_minutes']}. Ours was first for {c['ours_first']}.", "",
           "Only commits since our builder builds every package (2026-12-23). Commit dates can be earlier than the push. r-universe's times are those of its records, which can be before its checks ended: that favors r-universe.", "",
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
    # By the time in each line: one made at midnight can be in the next month's file.
    files = sorted((Path(evidence) / "predictions").glob("*.ndjson"))
    if f"{month}.ndjson" not in [f.name for f in files]:
        raise SystemExit(f"no predictions for {month}")
    lines = [x for f in files for text in f.read_text().splitlines() if start <= when((x := json.loads(text))["at"]) < end]
    with tempfile.TemporaryDirectory() as tmp:
        parquet = Path(tmp) / "history.parquet"
        parquet.write_bytes(fetch(HISTORY))
        theirs, commits = r_universe(parquet, start - 3 * BEFORE)
    until = min(end + WINDOW, datetime.datetime.now(datetime.UTC))
    builds = sorted((b for b in theirs + ours(start - BEFORE, until) if b.at < until), key=lambda b: b.at)  # the same end for both
    result = {"schema": 1, "month": month, **score(lines, builds), "same_commits": same_commits(builds, commits, max(start, EVERY_PACKAGE_SINCE), end)}
    Path(out).mkdir(parents=True, exist_ok=True)
    (Path(out) / f"{month}.json").write_text(json.dumps(result, indent=1) + "\n")
    (Path(out) / f"{month}.md").write_text(report(month, result))
    print(report(month, result))


if __name__ == "__main__":
    if len(sys.argv) != 4:
        raise SystemExit(__doc__)
    main(*sys.argv[1:])
