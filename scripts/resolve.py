#!/usr/bin/env python3
"""Decide what a run builds, before any package code runs.

Usage: resolve.py, with the inputs in the environment: REPOSITORY, REF, BRANCH, SUBDIR, UNIVERSE, R.

Writes step outputs to $GITHUB_OUTPUT: the exact commit, whether it is its branch's head now, the
package's name and version from that commit's DESCRIPTION, and what its Bioconductor branch decides
(BRANCHES). A commit that is not on the branch it is said to be on is refused. The later jobs and the
record take these from here, never from a job that ran package code. With R (`devel` or `release`), which only
check-package.yml passes, REF is any commit, on whatever branch or pull request, and no branch is
checked. DESCRIPTION is read as text out of git; nothing is checked out or run. Every value is
validated, so it is safe in a file name.
"""
import json
import os
import re
import subprocess
import sys
import tempfile

# One R version per Bioconductor branch. A branch that is not here is not built: a new release needs
# its R version and images chosen by hand. `bioc`, its Bioconductor version, moves with a release: until it does,
# devel's builds would use the release's candidates. `image` is a tag: build-package.yml looks up its digest once per run,
# and refuses it unless it is still `ubuntu`, the release that `distro` names.
BASE = "ghcr.io/r-universe-org/base-image:"
BRANCHES = {
    "devel": {
        "bioc": "3.25", "r": "devel", "r_line": "4.7", "universe": "bioc", "distro": "resolute", "ubuntu": "26.04",
        "image": BASE + "devel",
    },
    "RELEASE_3_24": {
        "bioc": "3.24", "r": "release", "r_line": "4.6", "universe": "bioc-release", "distro": "resolute", "ubuntu": "26.04",
        "image": BASE + "release",
    },
}

CANDIDATES = "https://registry.bioconductor.org/candidates/"  # README, "Dependencies"

SHA = re.compile(r"[0-9a-f]{40}")
# https, no user or password, and a last part that can be a directory name
URL = re.compile(r"https://[A-Za-z0-9.-]+(:\d+)?(/[A-Za-z0-9._~+-]+)*/[A-Za-z0-9][A-Za-z0-9._-]*", re.A)
SUBDIR = re.compile(r"([A-Za-z0-9_][A-Za-z0-9._-]*(/[A-Za-z0-9_][A-Za-z0-9._-]*)*)?")
UNIVERSE = re.compile(r"[a-z0-9][a-z0-9-]*")
PACKAGE = re.compile(r"[A-Za-z][A-Za-z0-9.]{0,98}[A-Za-z0-9]")  # R's rule, and a length
VERSION = re.compile(r"(?=.{1,50}$)\d+([.-]\d+)+", re.A)
OS_TYPE = re.compile(r"(unix|windows)?")


class Refused(Exception):
    pass


def valid(what, pattern, value):
    if not pattern.fullmatch(value):
        raise Refused(f"{what} {value!r} is not valid")  # repr: no line breaks into the job log
    return value


def git(*args, cwd=None):
    """git's output, or None when it fails or takes too long."""
    try:
        done = subprocess.run(["git", *args], cwd=cwd, stdout=subprocess.PIPE, timeout=600,
                              env={**os.environ, "GIT_TERMINAL_PROMPT": "0"})
    except subprocess.TimeoutExpired:
        return None
    return done.stdout.decode("latin-1") if done.returncode == 0 else None


def history(url, head):
    """Every commit that head, a branch's, has behind it, and itself."""
    with tempfile.TemporaryDirectory() as repo:
        git("init", "-q", "--bare", repo)
        # commits alone, from a server that can filter; git.bioconductor.org sends the files too
        fetched = git("fetch", "-q", "--no-tags", "--filter=tree:0", url, head, cwd=repo)
        commits = None if fetched is None else git("rev-list", head, cwd=repo)
    if commits is None:
        raise Refused(f"cannot read the history of {head} from {url}")
    return set(commits.split())


def target(url, ref, branch):
    """(commit, branch, whether it is the branch's head) for a ref. A full sha is a commit, even if a
    branch has that name."""
    is_sha = SHA.fullmatch(ref)
    branch = branch if is_sha else ref
    if branch not in BRANCHES:
        raise Refused(f"branch {branch!r} has no R version here: pass one of {', '.join(BRANCHES)}"
                      + (" as input `branch`, the branch the commit is on" if is_sha else " or a full commit sha"))
    # ls-remote matches the end of a ref's name, so look for the exact one
    listed = git("ls-remote", url, f"refs/heads/{branch}")
    if listed is None:
        raise Refused(f"cannot read {url}")
    heads = dict(reversed(line.split("\t")) for line in listed.splitlines())
    if f"refs/heads/{branch}" not in heads:
        raise Refused(f"{url} has no branch {branch}")
    head = heads[f"refs/heads/{branch}"]
    sha = ref if is_sha else head
    if sha != head and sha not in history(url, valid("commit", SHA, head)):
        raise Refused(f"commit {sha} is not on branch {branch} of {url}")
    return sha, branch, sha == head


def fields(description):
    """The first record of a DCF file."""
    out, key = {}, None
    for line in description.lstrip().splitlines():
        if not line.strip():
            break
        if line[0] in " \t":
            if key:
                out[key] += "\n" + line.strip()
            continue
        key, _, value = line.partition(":")
        if key in out:
            raise Refused(f"DESCRIPTION has the field {key!r} twice")
        out[key] = value.strip()
    return out


def dependencies(d):
    names = (re.split(r"[\s(]", x.strip(), maxsplit=1)[0]
             for k in ("Depends", "Imports", "LinkingTo", "Suggests") for x in d.get(k, "").split(","))
    return sorted({n for n in names if PACKAGE.fullmatch(n)})


def package(url, sha, subdir):
    """What the commit says about itself."""
    with tempfile.TemporaryDirectory() as repo:
        git("init", "-q", "--bare", repo)
        if git("fetch", "-q", "--depth", "1", url, sha, cwd=repo) is None:
            raise Refused(f"cannot fetch commit {sha} from {url}")
        if (git("rev-parse", "FETCH_HEAD^{commit}", cwd=repo) or "").strip() != sha:
            raise Refused(f"{sha} is not a commit of {url}")
        at = f"{sha}:{subdir}/" if subdir else f"{sha}:"
        text = git("cat-file", "blob", f"{at}DESCRIPTION", cwd=repo)
        if text is None:
            raise Refused(f"no DESCRIPTION in {subdir or 'the repository'} at {sha}")
        compiled = git("ls-tree", "-d", sha, "--", f"{subdir}/src".lstrip("/"), cwd=repo)
    d = fields(text)
    name = valid("Package", PACKAGE, d.get("Package", ""))
    version = valid("Version", VERSION, d.get("Version", ""))
    return {"package": name, "version": version, "sourcepkg": f"{name}_{version}.tar.gz",
            # names alone, and only valid ones: the record's, for the registry to know what a failed build waits for
            "dependencies": json.dumps(dependencies(d)),
            "ostype": valid("OS_type", OS_TYPE, d.get("OS_type", "")), "compiled": "yes" if compiled else ""}


def resolve(url, ref, branch="", subdir="", universe="", r=""):
    valid("repository", URL, url)
    valid("subdir", SUBDIR, subdir)
    if universe:
        valid("universe", UNIVERSE, universe)
    if r:
        chosen = next((b for b in BRANCHES.values() if b["r"] == r), None)
        if not chosen:
            raise Refused(f"r {r!r} is not devel or release")
        sha, branch, is_head = ref, "", False
    else:
        sha, branch, is_head = target(url, ref, branch)
        chosen = BRANCHES[branch]
    valid("commit", SHA, sha)
    return {"sha": sha, "branch": branch, "branch_head": "true" if is_head else "false", **chosen,
            "universe": universe or chosen["universe"],
            # a run told to use another universe uses that alone
            "candidates": "" if universe else CANDIDATES + chosen["bioc"], **package(url, sha, subdir)}


if __name__ == "__main__":
    try:
        outputs = resolve(*(os.environ.get(k, "") for k in ("REPOSITORY", "REF", "BRANCH", "SUBDIR", "UNIVERSE", "R")))
    except Refused as e:
        sys.exit(f"::error::{e}")
    with open(os.environ["GITHUB_OUTPUT"], "a") as f:
        for k, v in outputs.items():
            print(f"{k}={v}")
            print(f"{k}={v}", file=f)
