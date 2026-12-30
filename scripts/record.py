#!/usr/bin/env python3
"""Write build record v2 (record.json) for one attempt of a build-package.yml run, and stage the
package files it names.

Usage: GH_TOKEN=... record.py list LISTING
       GH_TOKEN=... CONTEXT=... record.py write LISTING ZIPS OUT

`list` saves in LISTING what GitHub's API says of the run's jobs and artifacts, and gives the step output
`ids`: the artifacts to download to ZIPS, as zips, with GitHub's download-artifact. That does not use the
API, whose hourly limit all runs of this repository share. `write` asks the API only for a zip that is not
in ZIPS. When the limit is reached, both wait.

CONTEXT is JSON: `builder`, `repository`, `ref`, `subdir`, `skip`, `resolved`, the outputs of resolve.py, and
`source`, the source job's outputs `artifact` and `sha256`, which every other job was given.
Writes OUT/record.json and OUT/files/<artifact>/<file>.

A job that ran package code may upload anything, under any name. So what a job is (config, platform,
R line, image, distribution) comes from its name and `resolved`, which package code cannot change,
and from an artifact comes one file, of one exact name, copied out of the zip without unpacking it.
From the job itself come three claims, in its step "Conclude: {config}: {R version}: {verdict}:
{artifact id}" (r-universe's convention, docker.yml's too): the R version and the artifact id are
checked here, the verdict cannot be. A step "R revision: {number}" says which R that was, for people:
it is null when the job does not say, and nothing depends on it. A step "Source: {artifact id}: {sha256}", named by the workflow,
says which source package the job was given. All must have been given `source`, and the file read here
must be that too, so a re-run never pairs a binary with a source package it was not built from.

Anything that does not fit raises Rejected: the summary job fails and no record is written. Only a
source job that failed makes a `failed:source` record. Schema: seandavi/bioc-infrastructure#288.
"""
import datetime
import hashlib
import json
import os
import random
import re
import stat
import subprocess
import sys
import tempfile
import time
import zipfile
from pathlib import Path

CONCLUDE = re.compile(r"Conclude: (?P<config>[^:]+): (?P<r>\d+\.\d+\.\d+)?: "
                      r"(?P<verdict>OK|NOTE|WARNING|ERROR|FAILURE|FAIL): *(?P<artifact>\d*) *", re.A)
REVISION = re.compile(r"R revision: (\d{1,9})", re.A)
SOURCE = re.compile(r"Source: (?P<artifact>\d+): (?P<sha256>[0-9a-f]{64})", re.A)
PACKAGE_FILE = re.compile(r"\.(tar\.\w+|tgz|zip)$", re.I)
MAX_BYTES = 1 << 30  # of an artifact or a package file; the registry has its own, lower limit
PATIENCE = 2 * 3600  # seconds to wait for GitHub's rate limits, which are by the hour: in all, below the steps' limits
LIMITED = re.compile(r"rate limit|HTTP 429", re.I)  # in what gh prints
# The artifacts this workflow's jobs make. A package can upload others, and download-artifact makes a
# directory of an artifact's name.
ARTIFACT = re.compile(r"package-\w[\w.-]*|bioc-checks", re.A)
CLOCKS = datetime.timedelta(minutes=1)  # GitHub's job and artifact times may disagree by this much


class Rejected(Exception):
    pass


def expected(run):
    """Name of each job that reports -> what this workflow, not the job, says about it."""
    if not run.get("package"):
        return {}
    stem, r, branch = f"{run['package']}_{run['version']}", run["r"], run["branch"]
    base = {"image": run["image"], "distro": run["distro"]}
    docker = json.loads(run.get("images") or "{}")
    jobs = {
        "build / source": {**base, "config": "source", "artifact": "package-source", "file": f"{stem}.tar.gz"},
        "build / bioc-checks": {**base, "config": "bioc-checks", "artifact": "bioc-checks", "file": None},
    }
    for arch, machine in (("x86_64", "x86_64-pc-linux-gnu"), ("arm64", "aarch64-unknown-linux-gnu")):
        linux = {"os": "linux", "arch": arch, "file": f"{stem}_R_{machine}.tar.gz"}
        for name, job in (
            (f"build / linux-{r}-{arch}", {**base, **linux}),
            (f"docker / docker-{branch}-{arch}", {**base, **linux, "image": docker.get(arch)}),
            (f"build / windows-{r}-{arch}", {"os": "windows", "arch": arch, "file": f"{stem}.zip", "distro": "windows"}),
            (f"build / macos-{r}-{arch}", {"os": "macos", "arch": arch, "file": f"{stem}.tgz", "distro": "macos"}),
        ):
            config = name.split(" / ")[1]
            jobs[name] = {"image": None, **job, "config": config, "artifact": f"package-{config}"}
    return jobs


def conclusion(job, want, r_line):
    """What the job says about itself: (R version, verdict, artifact id), each None when it does not say."""
    steps = [s["name"] for s in job.get("steps") or [] if s["name"].startswith("Conclude")]
    if not steps:  # the job was lost before it could
        return None, None, None
    said = CONCLUDE.fullmatch(steps[0])
    if len(steps) != 1 or not said or said["config"] != want["config"]:
        raise Rejected(f"{job['name']}: cannot read {steps!r}")
    if said["r"] and not said["r"].startswith(f"{r_line}."):
        raise Rejected(f"{job['name']}: ran R {said['r']}, not {r_line}")
    return said["r"], said["verdict"], said["artifact"] or None


def revision(job):
    """The Subversion revision of the R a job ran: R-devel has one version for a year. None if it does not say."""
    said = [m[1] for s in job.get("steps") or [] if (m := REVISION.fullmatch(s["name"].strip()))]
    return int(said[0]) if len(said) == 1 else None


def given(job):
    """The (artifact id, sha256) of the source package a job was given; None if it did not get that far."""
    steps = [s["name"] for s in job.get("steps") or [] if s["name"].startswith("Source")]
    if not steps:
        return None
    said = SOURCE.fullmatch(steps[0])
    if len(steps) != 1 or not said:
        raise Rejected(f"{job['name']}: cannot read {steps!r}")
    return said["artifact"], said["sha256"]


def when(text):
    return datetime.datetime.fromisoformat(text)


def claimed(job, want, id, artifacts):
    """The artifact a job says it made, if it can have made it."""
    a = next((a for a in artifacts if str(a["id"]) == id), None)
    if not a or a.get("expired"):
        raise Rejected(f"{job['name']}: this run has no artifact {id}")
    if a["name"] != want["artifact"]:
        raise Rejected(f"{job['name']}: artifact {id} is {a['name']!r}, not {want['artifact']}")
    if not when(job["started_at"]) - CLOCKS <= when(a["created_at"]) <= when(job["completed_at"]) + CLOCKS:
        raise Rejected(f"{job['name']}: artifact {id} was not made while the job ran")
    return a


def members(z):
    """The entries of an artifact's zip, which is refused whole if it holds anything odd."""
    entries = z.infolist()
    for e in entries:
        if e.filename.startswith("/") or ".." in re.split(r"[/\\]", e.filename):
            raise Rejected(f"{e.filename!r} is outside its artifact")
        if stat.S_IFMT(e.external_attr >> 16) not in (0, stat.S_IFREG, stat.S_IFDIR):
            raise Rejected(f"{e.filename!r} is not a regular file")
    return entries


def take(archive, wanted, directory):
    """Copy the package file `wanted` from an artifact's zip into directory; None if there is no
    package file. Nothing else is read, but a zip that holds anything odd is refused whole."""
    with zipfile.ZipFile(archive) as z:
        found = [e for e in members(z) if PACKAGE_FILE.search(e.filename)]
        if not found:
            return None
        if [e.filename for e in found] != [wanted]:
            raise Rejected(f"has {[e.filename for e in found]!r}, not just {wanted}")
        if found[0].file_size > MAX_BYTES:
            raise Rejected(f"{wanted} is too large")
        directory.mkdir(parents=True)
        digest, size = hashlib.sha256(), 0
        with z.open(found[0]) as src, open(directory / wanted, "xb") as out:  # reads file_size bytes at most
            while chunk := src.read(1 << 20):
                out.write(chunk)
                digest.update(chunk)
                size += len(chunk)
    return {"file": wanted, "sha256": digest.hexdigest(), "size_bytes": size}


def record(ctx, attempts, artifacts, files, fetch):
    """The record of the last attempt. `attempts` has the jobs of each attempt, the first one's
    first; fetch(artifact) gives the path of an artifact's zip."""
    run, this = ctx["resolved"], len(attempts)
    jobs = [j for j in attempts[-1] if j.get("conclusion") != "skipped" and j["name"] not in ("summary", "push")]
    if len({j["name"] for j in jobs}) != len(jobs):
        raise Rejected("two jobs have the same name")
    want_by_name = expected(run)
    source = ctx["source"]["artifact"] or "", ctx["source"]["sha256"] or ""  # what the source job says it made
    out_jobs, tarball, binaries = [], None, []
    for j in jobs:
        want = want_by_name.get(j["name"])  # none for resolve: recorded, but it reports nothing
        r_version, verdict, id = conclusion(j, want, run["r_line"]) if want else (None, None, None)
        # A re-run of failed jobs lists the others again, with new ids but the times they really ran
        attempt = next(n for n, before in enumerate(attempts, 1)
                       if any((b["name"], b["started_at"]) == (j["name"], j["started_at"]) for b in before))
        origin = {"attempt": attempt, "inherited": attempt < this}
        used = given(j) if want and want["config"] != "source" else None
        if used and used != source:
            raise Rejected(f"{j['name']}: was given source artifact {used[0]} (sha256 {used[1]}), "
                           f"but this run's is {source!r}")
        artifact = facts = None
        if id:
            a = claimed(j, want, id, artifacts)
            if want["file"]:
                try:
                    facts = take(fetch(a), want["file"], files / a["name"])
                except (Rejected, zipfile.BadZipFile) as e:
                    raise Rejected(f"{j['name']}: artifact {id}: {e}")
            # digest is GitHub's, of the zip; file and sha256 are the package file's, null without one
            artifact = {"id": a["id"], "name": a["name"], "digest": a.get("digest"), **origin,
                        "file": facts and facts["file"], "sha256": facts and facts["sha256"]}
        out_jobs.append({
            "job_id": j["id"], "name": j["name"], "conclusion": j.get("conclusion"), **origin,
            "started_at": j.get("started_at"), "completed_at": j.get("completed_at"),
            "runner": j.get("runner_name"), "labels": j.get("labels"), "image": want and want["image"],
            "config": want and want["config"], "r_version": r_version,
            "r_revision": revision(j) if want else None, "verdict": verdict, "artifact": artifact,
        })
        if not facts:
            continue
        facts = {**facts, "artifact": artifact["name"], "artifact_id": artifact["id"], **origin}
        if want["config"] == "source":
            tarball = facts
        else:
            if not used:
                raise Rejected(f"{j['name']}: does not say which source package it was given")
            binaries.append({**facts, **{k: want[k] for k in ("os", "distro", "arch", "config", "image")},
                             "r_version": r_version, "check": verdict, "job_id": j["id"],
                             "source_artifact_id": int(used[0]), "source_sha256": used[1]})

    by_name = {j["name"]: j for j in out_jobs}
    resolve, source_job = by_name.get("resolve"), by_name.get("build / source")
    read = (str(tarball["artifact_id"]), tarball["sha256"]) if tarball else ("", "")
    if read != source:
        raise Rejected(f"the source job's outputs name {source!r}, but its artifact holds {read!r}")
    if tarball:
        status = "ok"
    elif resolve and resolve["conclusion"] != "success":
        status = "failed:resolve"
    elif source_job and source_job["conclusion"] != "success" and source_job["verdict"] != "OK" and not binaries:
        status = "failed:source"
    else:
        raise Rejected("there is no source package, and no failed source job to explain that")
    return {
        "schema_version": "2", "builder": ctx["builder"],
        "package": run.get("package") or None, "version": run.get("version") or None, "status": status,
        "source": {"git_url": ctx["repository"], "ref": ctx["ref"], "branch": run.get("branch") or None,
                   "commit": run.get("sha") or None, "subdir": ctx["subdir"],
                   # whether the commit was its branch's head when the run started
                   "branch_head": {"true": True, "false": False}.get(run.get("branch_head"))},
        "bioc_branch": run.get("branch") or None, "universe": run.get("universe") or None,
        # where dependencies were looked for first, and what the package says it needs
        "candidates": run.get("candidates") or None, "dependencies": json.loads(run.get("dependencies") or "[]"),
        "skip": ctx["skip"],  # as asked for; the registry publishes only builds that skipped nothing
        "tarball": tarball, "jobs": out_jobs, "binaries": binaries,
    }


def until_reset(n):
    """Seconds to wait after the nth answer in a row that a rate limit was reached."""
    # Asking this is free. Nothing is left: the hourly limit. Otherwise it is one that this does not show (logs
    # are counted apart, and there are limits GitHub does not report): a minute, then twice as long each time.
    # The runs that wait do not all come back at once.
    asked = subprocess.run(["gh", "api", "rate_limit", "--jq", '.resources.core | "\\(.remaining) \\(.reset)"'],
                           stdout=subprocess.PIPE, text=True)
    left, reset = (asked.stdout.split() + ["", ""])[:2]
    if left == "0" and reset.isdigit():
        return max(int(reset) - time.time(), 0) + random.uniform(5, 120)
    return 60 * 2 ** n + random.uniform(0, 60)


waited = 0  # of the patience, by all requests together


def patiently(ask):
    """Whether GitHub answered. ask() is one try, and returns (whether it did, what gh printed)."""
    global waited
    waits, limited = [5, 20], 0
    while True:
        ok, said = ask()
        if ok:
            return True
        print(said.strip(), file=sys.stderr)
        if LIMITED.search(said):
            wait = until_reset(limited)
            limited += 1
            if waited + wait > PATIENCE:
                return False
            waited += wait
            print(f"GitHub's rate limit is reached: waiting {wait / 60:.0f} minutes", file=sys.stderr, flush=True)
        elif waits:
            wait = waits.pop(0)
        else:
            return False
        time.sleep(wait)


def gh(path, *args, stdout=subprocess.PIPE):
    done = None

    def ask():
        nonlocal done
        if stdout != subprocess.PIPE:
            stdout.seek(0)
            stdout.truncate()
        done = subprocess.run(["gh", "api", path, *args], stdout=stdout, stderr=subprocess.PIPE)
        return done.returncode == 0, done.stderr.decode("utf-8", "replace")

    if not patiently(ask):
        raise Rejected(f"GitHub did not give {path}")
    return done.stdout


def downloaded(directory):
    """Digest -> path of the zips in directory. What they are called there does not matter."""
    zips = {}
    for path in Path(directory).rglob("*"):
        if path.is_file():
            with open(path, "rb") as f:
                zips[f"sha256:{hashlib.file_digest(f, 'sha256').hexdigest()}"] = path
    return zips


def fetch(api, a, directory, zips):
    """The path of the zip of artifact `a`, as the API lists it: in `zips`, or else downloaded to directory."""
    if a["size_in_bytes"] > MAX_BYTES:
        raise Rejected("is too large")
    if a.get("digest") in zips:
        return zips[a["digest"]]
    print(f"artifact {a['id']} is not among the downloaded ones: asking the API", file=sys.stderr)
    path = Path(directory, str(a["id"]))
    with open(path, "wb") as f:
        gh(f"{api}/artifacts/{a['id']}/zip", stdout=f)
    with open(path, "rb") as f:
        if f"sha256:{hashlib.file_digest(f, 'sha256').hexdigest()}" != a.get("digest"):
            raise Rejected("is not the zip GitHub has a digest of")
    return path


def to_download(jobs, artifacts):
    """The ids of the artifacts that `jobs` say they made. record() decides whether that is true."""
    said = {c["artifact"] for j in jobs for s in j.get("steps") or [] if (c := CONCLUDE.fullmatch(s["name"]))}
    return [a["id"] for a in artifacts if str(a["id"]) in said and ARTIFACT.fullmatch(a["name"])
            and a["size_in_bytes"] <= MAX_BYTES and not a.get("expired")]


def list_run(listing):
    run = f"repos/{os.environ['GITHUB_REPOSITORY']}/actions/runs/{os.environ['GITHUB_RUN_ID']}"

    def ask(path, key):
        return [json.loads(line) for line in gh(path, "--paginate", "--jq", f".{key}[] | tojson").splitlines()]

    attempts = [ask(f"{run}/attempts/{n}/jobs?per_page=100", "jobs") for n in range(1, int(os.environ["GITHUB_RUN_ATTEMPT"]) + 1)]
    artifacts = ask(f"{run}/artifacts?per_page=100", "artifacts")
    Path(listing).write_text(json.dumps({"attempts": attempts, "artifacts": artifacts}))
    with open(os.environ["GITHUB_OUTPUT"], "a") as f:
        print(f"ids={','.join(map(str, to_download(attempts[-1], artifacts)))}", file=f)


def write(listing, zips, out):
    ctx = json.loads(os.environ["CONTEXT"])
    api = f"repos/{ctx['builder']['gh_repo']}/actions"
    run, have = json.loads(Path(listing).read_text()), downloaded(zips)
    with tempfile.TemporaryDirectory() as tmp:
        rec = record(ctx, run["attempts"], run["artifacts"], Path(out, "files"), lambda a: fetch(api, a, tmp, have))
    Path(out).mkdir(exist_ok=True)
    Path(out, "record.json").write_text(json.dumps(rec, indent=2) + "\n")


if __name__ == "__main__":
    try:
        {"list": list_run, "write": write}[sys.argv[1]](*sys.argv[2:])
    except Rejected as e:
        sys.exit(f"::error::no build record: {e}")
