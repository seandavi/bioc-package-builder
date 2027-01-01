"""python3 scripts/test_resolve.py: resolve.py and source_checkout.sh on a local git repository."""
import json
import os
import re
import subprocess
import tempfile
from pathlib import Path

import resolve
from resolve import Refused

URL = resolve.URL
resolve.URL = re.compile(r"/.*")  # the repository here is a local directory
HERE = Path(__file__).parent


def refused(why, *args, **kwargs):
    try:
        resolve.resolve(*args, **kwargs)
    except Refused as e:
        assert why in str(e) and "\n" not in str(e), e
    else:
        raise AssertionError(f"not refused: {args} {kwargs}")


with tempfile.TemporaryDirectory() as tmp:
    repo = f"{tmp}/demo"

    def git(*args):
        return subprocess.run(["git", "-c", "user.name=x", "-c", "user.email=x@x", *args], cwd=repo, check=True,
                              capture_output=True, text=True).stdout.strip()

    def commit(description, **files):
        for name, text in {"DESCRIPTION": description, **files}.items():
            path = Path(repo, name.replace("__", "/"))
            path.parent.mkdir(exist_ok=True)
            path.unlink(missing_ok=True)
            path.write_bytes(text.encode()) if isinstance(text, str) else path.symlink_to(text)
        git("add", "-A")
        git("commit", "-qm", "x")
        return git("rev-parse", "HEAD")

    os.mkdir(repo)
    git("init", "-q", "-b", "devel")
    git("config", "uploadpack.allowAnySHA1InWant", "true")
    plain = commit("Package: demo\nVersion: 1.2.3\nTitle: x\n  Version: 9.9\n\nVersion: 2.0\n")
    compiled = commit("Package: demo\nVersion: 1.2.4\nOS_type: unix\n", src__a="int x;", sub__DESCRIPTION="Package: sub\nVersion: 0.1\n")

    # a branch, a sha on a branch, a subdirectory, another universe
    r = resolve.resolve(repo, "devel")
    assert (r["sha"], r["package"], r["version"], r["ostype"], r["compiled"]) == (compiled, "demo", "1.2.4", "unix", "yes")
    assert (r["r"], r["r_line"], r["universe"], r["sourcepkg"]) == ("devel", "4.7", "bioc", "demo_1.2.4.tar.gz")
    assert r["branch_head"] == "true"
    git("branch", "RELEASE_3_24", plain)
    r = resolve.resolve(repo, plain, "RELEASE_3_24")
    assert (r["sha"], r["version"], r["compiled"], r["r"], r["branch"]) == (plain, "1.2.3", "", "release", "RELEASE_3_24")
    assert r["branch_head"] == "true"

    # a sha must be on the branch it comes with: its head, or behind it
    r = resolve.resolve(repo, plain, "devel")
    assert (r["sha"], r["branch"], r["branch_head"]) == (plain, "devel", "false")
    refused(f"commit {compiled} is not on branch RELEASE_3_24", repo, compiled, "RELEASE_3_24")
    git("update-ref", "-d", "refs/heads/RELEASE_3_24")
    refused("no branch RELEASE_3_24", repo, plain, "RELEASE_3_24")
    assert resolve.resolve(repo, "devel", subdir="sub", universe="mine")["package"] == "sub"
    r = resolve.resolve(repo, "devel", universe="mine")
    assert (r["universe"], r["candidates"]) == ("mine", ""), "another universe is used alone"
    assert resolve.resolve(repo, "devel")["candidates"] == "https://registry.bioconductor.org/candidates/3.25"

    # a full sha is that commit, even when a branch has its name; and a longer ref does not stand in
    git("branch", plain, compiled)
    assert resolve.resolve(repo, plain, "devel")["sha"] == plain
    git("update-ref", "refs/heads/x/refs/heads/RELEASE_3_24", plain)
    refused("no branch RELEASE_3_24", repo, "RELEASE_3_24")

    # only branches with a chosen R version
    refused("has no R version here", repo, "main")
    refused("has no R version here", repo, "RELEASE_3_25")
    refused("has no R version here", repo, plain)
    refused("has no R version here", repo, plain, "RELEASE_9_99")
    refused("is not on branch", repo, "0" * 40, "devel")
    refused("cannot read", f"{tmp}/gone", plain, "devel")
    refused("no DESCRIPTION", repo, "devel", subdir="src")
    for subdir in ("../x", "a/../../x", "/etc", "-x", "a//b", "a\nb", "a b", "$(id)"):
        refused("subdir", repo, "devel", subdir=subdir)
    refused("universe", repo, "devel", universe="x.evil.example/")

    # a chosen R version: any commit, as a pull request's, on no branch that is known here
    git("checkout", "-q", "--detach")
    loose = commit("Package: demo\nVersion: 1.2.5\n")
    git("checkout", "-q", "devel")
    refused("is not on branch", repo, loose, "devel")
    for line, bioc, universe in (("devel", "3.25", "bioc"), ("release", "3.24", "bioc-release")):
        r = resolve.resolve(repo, loose, r=line)
        assert (r["sha"], r["version"], r["branch"], r["r"], r["bioc"], r["universe"]) == (loose, "1.2.5", "", line, bioc, universe)
    refused("is not devel or release", repo, loose, r="4.6")
    refused("commit 'devel' is not valid", repo, "devel", r="devel")
    refused("cannot fetch", repo, "0" * 40, r="devel")

    # what it depends on: names alone, and nothing that is not one
    sha = commit("Package: demo\nVersion: 1.0\nDepends: R (>= 4.6), S4Arrays(>= 1.15.6),\n  methods\nImports: a.b, $(id), x y\nSuggests: S4Arrays, knitr\nEnhances: other\n")
    assert json.loads(resolve.resolve(repo, sha, "devel")["dependencies"]) == ["S4Arrays", "a.b", "knitr", "methods"]

    # a DESCRIPTION that would change an output, a file name or a command
    for bad in ("Package: a/../b\nVersion: 1.0\n", "Package: demo;id\nVersion: 1.0\n", "Package: demo\n sha=1\nVersion: 1.0\n",
                "Package: demo\nVersion: 1.0 $(id)\n", "Package: demo\nVersion: 1\n", "Version: 1.0\n",
                "Package: demo\nPackage: other\nVersion: 1.0\n", "Package: demo\nVersion: 1.0\nOS_type: unix\n x=y\n"):
        sha = commit(bad)
        refused("DESCRIPTION has" if "other" in bad else "is not valid", repo, sha, "devel")
    sha = commit(Path("/etc/hostname"))
    refused("is not valid", repo, sha, "devel")  # a link's target is text, not followed

    # source_checkout.sh: whole git_* fields are replaced, and only in the first record
    sha = commit("\nPackage: demo\ngit_url: old\n  continued\n\tand again\nVersion: 1.0\ngit_branch:\n    old\nTitle: a\n  b\n\nOther: record\ngit_url: kept")
    subprocess.run([HERE / "source_checkout.sh", repo, sha, "devel", f"{tmp}/out"], check=True)
    day = git("log", "-1", "--date=short", "--format=%cd")
    assert Path(tmp, "out", "DESCRIPTION").read_text() == (
        f"Package: demo\nVersion: 1.0\nTitle: a\n  b\ngit_url: {repo}\ngit_branch: devel\n"
        f"git_last_commit: {sha[:7]}\ngit_last_commit_date: {day}\n\nOther: record\ngit_url: kept\n")
    wrong = subprocess.run([HERE / "source_checkout.sh", repo, "devel", "devel", f"{tmp}/out2"])
    assert wrong.returncode, "only the exact commit is checked out"
    # a file of the package that has the name of a temporary file stays; the mode does too
    sha = commit("Package: demo\nVersion: 1.0\n", **{"DESCRIPTION.new": "mine"})
    subprocess.run([HERE / "source_checkout.sh", repo, sha, "", f"{tmp}/out3"], check=True)
    assert Path(tmp, "out3", "DESCRIPTION.new").read_text() == "mine"
    assert not subprocess.run(["git", "diff", "--quiet", "--", "DESCRIPTION.new"], cwd=f"{tmp}/out3").returncode
    assert Path(tmp, "out3", "DESCRIPTION").stat().st_mode == Path(tmp, "out3", "DESCRIPTION.new").stat().st_mode
    # a DESCRIPTION that is a link, or behind one, is not written through
    Path(tmp, "victim").write_text("Package: demo\nVersion: 1.0\n")
    linked = commit(Path(tmp, "victim"))
    Path(repo, "elsewhere").symlink_to("sub")
    behind = commit("Package: demo\nVersion: 1.0\n")
    for out, sha, subdir in (("out4", linked, ""), ("out5", behind, "elsewhere")):
        done = subprocess.run([HERE / "source_checkout.sh", repo, sha, "devel", f"{tmp}/{out}", subdir], capture_output=True, text=True)
        assert done.returncode and "is not a regular file" in done.stdout, done
    assert Path(tmp, "victim").read_text() == "Package: demo\nVersion: 1.0\n"

resolve.URL = URL
for good in ("https://git.bioconductor.org/packages/BiocBaseUtils", "https://github.com/you/pkg.git"):
    assert URL.fullmatch(good)
for bad in ("http://github.com/you/pkg", "https://user:pw@github.com/you/pkg", "--upload-pack=x", "ext::sh -c id",
            "https://github.com/you/..", "https://github.com/you/pkg\nx", "https://x.org/a?b", "file:///etc", "https://x.org/a;id"):
    refused("repository", bad, "devel")
print("ok")
