"""python3 scripts/test_record.py: record.py and take_source.py on synthetic runs: a good build, a
failed one, a re-run, and artifacts and jobs that lie."""
import copy
import hashlib
import io
import json
import os
import stat
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

import record as script
from record import Rejected, record

sha = lambda b: hashlib.sha256(b).hexdigest()
BASE, DOCKER = "base@sha256:b", {"x86_64": "bioc@sha256:x", "arm64": "bioc@sha256:a"}
CTX = {
    "builder": {"gh_repo": "o/toy", "run_id": 7, "run_attempt": 1}, "repository": "https://x.org/demo", "ref": "devel", "subdir": "", "skip": "",
    "resolved": {"sha": "a" * 40, "branch": "devel", "package": "demo", "version": "1.2.3", "r": "devel", "r_line": "4.7",
                 "image": BASE, "distro": "resolute", "universe": "bioc", "images": json.dumps(DOCKER), "branch_head": "true"},
    "source": {"artifact": "10", "sha256": sha(b"source")},
}
NO_SOURCE = {**CTX, "source": {"artifact": "", "sha256": None}}
SOURCE, WINDOWS = "demo_1.2.3.tar.gz", "demo_1.2.3.zip"
LINUX, ARM = "demo_1.2.3_R_x86_64-pc-linux-gnu.tar.gz", "demo_1.2.3_R_aarch64-unknown-linux-gnu.tar.gz"
at = lambda hour, minute=0: f"2026-12-21T{hour:02}:{minute:02}:00Z"


def job(id, name, conclude=None, conclusion="success", hour=1, given=("10", b"source")):
    """A job whose "Source" step names `given`, as every job's but the first few does."""
    consumer = given and "/" in name and "source" not in name
    steps = [{"name": "Set up job"}, *([{"name": f"Source: {given[0]}: {sha(given[1])}"}] if consumer else []),
             *([{"name": f"Conclude: {conclude}"}] if conclude else [])]
    return {"id": id, "name": name, "conclusion": conclusion, "steps": steps, "started_at": at(hour), "completed_at": at(hour, 30)}


def artifact(id, name, files, hour=1):
    """(what the API lists, the zip); files are name -> bytes, or (name, bytes, unix mode)."""
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        for f in files.items() if isinstance(files, dict) else files:
            info = zipfile.ZipInfo(f[0])
            info.external_attr = (f[2] if len(f) > 2 else stat.S_IFREG | 0o644) << 16
            z.writestr(info, f[1])
    return {"id": id, "name": name, "digest": "sha256:zip", "created_at": at(hour, 10)}, buf.getvalue()


JOBS = [
    job(1, "resolve"),
    job(2, "build / source", "source: 4.7.0: OK: 10"),
    job(3, "build / linux-devel-x86_64", "linux-devel-x86_64: 4.7.0: NOTE: 11"),
    job(4, "docker / docker-devel-arm64", "docker-devel-arm64: 4.7.0: OK: 12"),
    job(5, "build / windows-devel-x86_64", "windows-devel-x86_64: : FAIL: ", "failure"),
    job(6, "build / macos-${{ inputs.r }}-${{ matrix.arch }}", conclusion="skipped"),
    job(7, "build / bioc-checks", "bioc-checks: 4.7.0: ERROR: 13", "failure"),
    job(8, "summary"),
    job(9, "push"),
]
ARTIFACTS = {
    10: artifact(10, "package-source", {SOURCE: b"source", "build.log": b""}),
    # what it says about itself is false, and not read
    11: artifact(11, "package-linux-devel-x86_64", {LINUX: b"linux", "pkgdata.txt": b"TARGET='source'\nIMAGE='evil'\nDISTRO='noble'\n",
                                                    "demo.Rcheck/00check.log": b""}),
    12: artifact(12, "package-docker-devel-arm64", {ARM: b"docker"}),
    13: artifact(13, "bioc-checks", {"output.log": b""}),
}


def run(jobs=JOBS, change={}, ctx=CTX, before=()):
    """The record of a run with some jobs or artifacts replaced, and the staged files' content."""
    jobs = [change.get(j["id"], j) for j in jobs]
    made = {**ARTIFACTS, **{k: v for k, v in change.items() if isinstance(v, tuple)}}
    with tempfile.TemporaryDirectory() as tmp:
        tmp = Path(tmp)

        def fetch(a):
            (tmp / str(a["id"])).write_bytes(made[a["id"]][1])
            return tmp / str(a["id"])

        rec = record(ctx, [*before, jobs], [listed for listed, _ in made.values()], tmp / "files", fetch)
        staged = {str(p.relative_to(tmp / "files")): p.read_bytes() for p in (tmp / "files").rglob("*") if p.is_file()}
        assert not any(p.is_symlink() for p in tmp.rglob("*"))
        return rec, staged


def rejected(why, **kwargs):
    try:
        run(**kwargs)
    except Rejected as e:
        assert why in str(e) and "\n" not in str(e), e
    else:
        raise AssertionError(f"not rejected: {why}")


# a good build
r, staged = run()
assert (r["package"], r["version"], r["status"]) == ("demo", "1.2.3", "ok"), r
assert r["skip"] == "", r
assert [j["job_id"] for j in r["jobs"]] == [1, 2, 3, 4, 5, 7], "skipped, summary and push jobs are left out"
resolve, source, linux, docker, windows, checks = r["jobs"]
assert (resolve["config"], resolve["verdict"], resolve["image"]) == (None, None, None), "resolve reports nothing"
assert (windows["verdict"], windows["r_version"], windows["artifact"], windows["image"]) == ("FAIL", None, None, None)
assert checks["verdict"] == "ERROR" and checks["artifact"]["id"] == 13 and checks["artifact"]["sha256"] is None
assert [j["image"] for j in r["jobs"]] == [None, BASE, BASE, DOCKER["arm64"], None, BASE]
assert staged == {f"package-source/{SOURCE}": b"source", f"package-linux-devel-x86_64/{LINUX}": b"linux",
                  f"package-docker-devel-arm64/{ARM}": b"docker"}
assert r["tarball"] == {"file": SOURCE, "sha256": sha(b"source"), "size_bytes": 6, "artifact": "package-source",
                        "artifact_id": 10, "attempt": 1, "inherited": False}
assert [(b["config"], b["os"], b["arch"], b["distro"], b["image"], b["check"], b["job_id"], b["sha256"]) for b in r["binaries"]] == [
    ("linux-devel-x86_64", "linux", "x86_64", "resolute", BASE, "NOTE", 3, sha(b"linux")),
    ("docker-devel-arm64", "linux", "arm64", "resolute", DOCKER["arm64"], "OK", 4, sha(b"docker"))]
assert all((b["source_artifact_id"], b["source_sha256"]) == (10, sha(b"source")) for b in r["binaries"])
assert r["source"]["branch_head"] is True
assert source["artifact"]["file"] == SOURCE and linux["artifact"]["sha256"] == sha(b"linux")

# the revision of R, from the step's name; a job that says none, or something odd, still has its record
for names, want in ((["R revision: 91183"], 91183), ([], None), (["R revision: "], None), (["R revision: x"], None),
                    (["R revision: 1", "R revision: 2"], None)):
    j = {**JOBS[2], "steps": [*JOBS[2]["steps"], *({"name": n} for n in names)]}
    r, _ = run(change={3: j})
    assert r["jobs"][2]["r_revision"] == want and r["jobs"][0]["r_revision"] is None, r["jobs"][2]

# a failed source job makes a failed build's record; anything else without a source package makes none
failed = job(2, "build / source", "source: 4.7.0: ERROR: 10", "failure")
r, staged = run([JOBS[0], failed], {10: artifact(10, "package-source", {"build.log": b"x"})}, NO_SOURCE)
assert (r["status"], r["tarball"], r["package"], staged) == ("failed:source", None, "demo", {})
assert run([JOBS[0], job(2, "build / source", None, "failure")], ctx=NO_SOURCE)[0]["status"] == "failed:source", "a lost runner"
unresolved = {**NO_SOURCE, "resolved": {}}
r, _ = run([job(1, "resolve", None, "failure")], ctx=unresolved)
assert (r["status"], r["source"]["commit"], r["source"]["branch_head"], r["package"]) == ("failed:resolve", None, None, None)
rejected("no source package", jobs=JOBS[:2], change={10: artifact(10, "package-source", {"build.log": b""})}, ctx=NO_SOURCE)
rejected("no source package", jobs=[JOBS[0]], ctx=NO_SOURCE)
rejected("no source package", jobs=[JOBS[0], job(2, "build / source", "source: 4.7.0: OK: ", "failure")], ctx=NO_SOURCE)

# one source: what the source job's outputs say, what its artifact holds and what each job was given
rejected("but its artifact holds", jobs=JOBS[:2], change={10: artifact(10, "package-source", {SOURCE: b"other"})})
rejected("but its artifact holds", jobs=JOBS[:2], change={10: artifact(10, "package-source", {"build.log": b""})})
rejected("but its artifact holds", jobs=JOBS[:2], ctx=NO_SOURCE)
for other in (("10", b"other"), ("9", b"source")):
    rejected("was given source artifact", change={3: job(3, "build / linux-devel-x86_64", "linux-devel-x86_64: 4.7.0: OK: 11", given=other)})
rejected("does not say which source", change={3: job(3, "build / linux-devel-x86_64", "linux-devel-x86_64: 4.7.0: OK: 11", given=None)})
odd = job(3, "build / linux-devel-x86_64", "linux-devel-x86_64: 4.7.0: OK: 11")
rejected("cannot read", change={3: {**odd, "steps": [*odd["steps"], odd["steps"][1]]}})
rejected("cannot read", change={3: {**odd, "steps": [{"name": "Source: 10: "}, odd["steps"][2]]}})
lost = job(3, "build / linux-devel-x86_64", None, "failure", given=None)  # a runner lost before it got the source
assert len(run(change={3: lost})[0]["binaries"]) == 1

# a re-run of failed jobs: attempt 2 lists the others again under new ids, with their own times
again = [{**copy.deepcopy(j), "id": j["id"] + 100} for j in JOBS]
again[4] = job(105, "build / windows-devel-x86_64", "windows-devel-x86_64: 4.7.0: OK: 14", hour=3)
second = {**CTX, "builder": {**CTX["builder"], "run_attempt": 2}}
new = {14: artifact(14, "package-windows-devel-x86_64", {WINDOWS: b"windows"}, hour=3)}
r, staged = run(again, new, second, [JOBS])
assert [(j["job_id"], j["attempt"], j["inherited"]) for j in r["jobs"]] == [
    (101, 1, True), (102, 1, True), (103, 1, True), (104, 1, True), (105, 2, False), (107, 1, True)]
assert (r["tarball"]["attempt"], r["tarball"]["inherited"]) == (1, True) and r["jobs"][1]["artifact"]["inherited"]
assert [(b["config"], b["attempt"], b["inherited"]) for b in r["binaries"]][2] == ("windows-devel-x86_64", 2, False)
assert staged[f"package-windows-devel-x86_64/{WINDOWS}"] == b"windows"
# the job made nothing this time: its earlier binary, still in the run, is not used
again[2] = job(103, "build / linux-devel-x86_64", "linux-devel-x86_64: 4.7.0: FAIL: ", "failure", hour=3)
r, staged = run(again, new, second, [JOBS])
assert "linux-devel-x86_64" not in [b["config"] for b in r["binaries"]] and f"package-linux-devel-x86_64/{LINUX}" not in staged
again[2] = job(103, "build / linux-devel-x86_64", "linux-devel-x86_64: 4.7.0: OK: 11", hour=3)
rejected("not made while the job ran", jobs=again, change=new, ctx=second, before=[JOBS])
# the source ran again too: a binary of the first attempt was built from another source package
fresh = [{**copy.deepcopy(j), "id": j["id"] + 100} for j in JOBS]
fresh[1] = job(102, "build / source", "source: 4.7.0: OK: 20", hour=3)
resourced = {**second, "source": {"artifact": "20", "sha256": sha(b"source 2")}}
new = {20: artifact(20, "package-source", {SOURCE: b"source 2"}, hour=3)}
rejected("was given source artifact 10", jobs=fresh, change=new, ctx=resourced, before=[JOBS])

# artifacts that are not what their job should have made
bad = lambda files: {11: artifact(11, "package-linux-devel-x86_64", files)}
rejected("outside its artifact", change=bad({LINUX: b"x", "../../record.json": b"x"}))
rejected("outside its artifact", change=bad({f"../package-source/{LINUX}": b"x"}))
rejected("outside its artifact", change=bad({"/etc/passwd": b"x"}))
rejected("not a regular file", change=bad([(LINUX, b"/etc/passwd", stat.S_IFLNK | 0o777)]))
rejected("not a regular file", change=bad([(LINUX, b"x"), ("logs", b"/", stat.S_IFLNK | 0o777)]))
rejected("not just", change=bad({LINUX: b"x", ARM: b"x"}))  # an extra package file
rejected("not just", change=bad({LINUX: b"x", SOURCE: b"x"}))  # a second source
rejected("not just", change=bad({SOURCE: b"x"}))
rejected("not just", change=bad({f"sub/{LINUX}": b"x"}))
rejected("not just", change=bad({LINUX.replace("demo", "other"): b"x"}))
rejected("not just", change=bad({LINUX.replace("1.2.3", "1.2.4"): b"x"}))
rejected("File is not a zip", change={11: (ARTIFACTS[11][0], b"junk")})

# jobs that claim what is not theirs
says = lambda text: {3: job(3, "build / linux-devel-x86_64", text)}
rejected("not package-linux-devel-x86_64", change=says("linux-devel-x86_64: 4.7.0: OK: 10"))  # the source, as a binary
rejected("has no artifact", change=says("linux-devel-x86_64: 4.7.0: OK: 99"))
rejected("cannot read", change=says("source: 4.7.0: OK: 11"))
rejected("cannot read", change=says("linux-devel-x86_64: 4.7.0: OK: 11: OK: 12"))
rejected("cannot read", change=says("linux-devel-x86_64: 4.7.0: PERFECT: 11"))
rejected("ran R 4.6.2, not 4.7", change=says("linux-devel-x86_64: 4.6.2: OK: 11"))
rejected("the same name", jobs=[*JOBS, JOBS[1]])  # two sources

# take_source.py, what the other jobs get the source package with: that file alone, or an error
for files, digest, why in (({SOURCE: b"source", "build.log": b"x", "scripts/record.py": b"evil"}, sha(b"source"), None),
                           ({SOURCE: b"other"}, sha(b"source"), "has sha256"), ({SOURCE: b"source"}, "", "has sha256"),
                           ({"build.log": b"x"}, sha(b"source"), "has sha256 None"), ({SOURCE: b"source", LINUX: b"x"}, sha(b"source"), "not just"),
                           (None, sha(b"source"), "0 artifacts")):
    with tempfile.TemporaryDirectory() as tmp:
        Path(tmp, "zip").mkdir()
        if files:
            Path(tmp, "zip", "package-source.zip").write_bytes(artifact(10, "package-source", files)[1])
        done = subprocess.run([sys.executable, Path(__file__).parent / "take_source.py", "zip", SOURCE, digest, "out"],
                              cwd=tmp, capture_output=True, text=True)
        if why:
            assert done.returncode == 1 and why in done.stderr, done
        else:
            assert done.returncode == 0 and {p.name: p.read_bytes() for p in Path(tmp, "out").iterdir()} == {SOURCE: b"source"}, done

# the whole script, with a `gh` that answers from files: a download that fails, or is not what GitHub
# listed, leaves no record; it is not taken for a failed build
PATH = os.environ["PATH"]
slept = []
script.time.sleep = slept.append
FAKE_GH = """#!/bin/sh
echo "$2" >> "$FAKE/asked"
if [ "$2" = rate_limit ]; then cat "$FAKE/rate"; exit; fi
if [ -s "$FAKE/refuse" ]; then
  head -n 1 "$FAKE/refuse" >&2; sed -i 1d "$FAKE/refuse"; echo '{"message": "no"}'; exit 1
fi
case "$2" in
  */attempts/1/jobs*) cat "$FAKE/jobs" ;;
  */runs/7/artifacts*) cat "$FAKE/artifacts" ;;
  */artifacts/*/zip) f="${2%/zip}"; cat "$FAKE/${f##*/}" ;;
esac
"""
PRIMARY, SECONDARY = "gh: API rate limit exceeded for installation. (HTTP 403)\n", "gh: You have exceeded a secondary rate limit. (HTTP 403)\n"
OTHER = "gh: Server Error (HTTP 502)\n"
# what happens -> (what gh is refused with at first, whether the zips were downloaded before)
for broken, (refuse, have) in {None: ("", True), "api": ("", False), "missing": ("", False), "changed": ("", False), "spoiled": ("", True),
                               "hour": (PRIMARY, True), "secondary": (SECONDARY * 2, True), "server": (OTHER * 2, True),
                               "down": (OTHER * 3, True), "never": (PRIMARY * 9, True), "again": (PRIMARY + OTHER + PRIMARY, True)}.items():
    slept.clear()
    script.waited = 0
    with tempfile.TemporaryDirectory() as tmp:
        listed = [{**a, "size_in_bytes": len(z), "digest": f"sha256:{sha(z)}"} for a, z in ARTIFACTS.values()]
        lines = lambda items: "".join(json.dumps(i) + "\n" for i in items)
        for name, data in {"gh": FAKE_GH, "jobs": lines(JOBS), "artifacts": lines(listed)}.items():
            Path(tmp, name).write_text(data)
        for id, (_, z) in ARTIFACTS.items():
            Path(tmp, str(id)).write_bytes(z)
        Path(tmp, "gh").chmod(0o755)
        Path(tmp, "refuse").write_text(refuse)
        Path(tmp, "rate").write_text(f"{0 if PRIMARY in refuse else 900} {int(script.time.time()) + 3000}\n")
        zips = Path(tmp, "zips")
        zips.mkdir()
        if have:
            for id, (a, z) in ARTIFACTS.items():
                Path(zips, a["name"]).mkdir()
                Path(zips, a["name"], "any name").write_bytes(z + b"x" * (broken == "spoiled"))
        if broken == "missing":
            Path(tmp, "10").unlink()
        if broken == "changed":
            Path(tmp, "10").write_bytes(ARTIFACTS[11][1])
        os.environ.update(FAKE=tmp, CONTEXT=json.dumps(CTX), PATH=f"{tmp}:{PATH}", GITHUB_OUTPUT=f"{tmp}/output",
                          GITHUB_REPOSITORY="o/toy", GITHUB_RUN_ID="7", GITHUB_RUN_ATTEMPT="1")
        out = Path(tmp, "out")
        try:
            script.list_run(Path(tmp, "listing"))
            assert Path(tmp, "output").read_text() == "ids=10,11,12,13\n"
            script.write(Path(tmp, "listing"), zips, out)
        except Rejected as e:
            assert {"missing": "did not give", "changed": "digest", "down": "did not give", "never": "did not give"}[broken] in str(e), e
            assert not (out / "record.json").exists()
        else:
            assert broken not in ("missing", "changed", "down", "never")
            asked = Path(tmp, "asked").read_text().splitlines()
            zipped = [a for a in asked if a.endswith("/zip")]
            assert len(zipped) == (3 if broken in ("api", "spoiled") else 0), asked  # else nothing but the two lists
            assert broken or len(asked) == 2, asked
            assert json.loads((out / "record.json").read_text())["status"] == "ok"
            assert (out / "files" / "package-source" / SOURCE).read_bytes() == b"source"
        if broken == "hour":
            assert len(slept) == 1 and 2990 < slept[0] < 3130, slept
        if broken == "secondary":
            assert len(slept) == 2 and 60 <= slept[0] <= 120 <= slept[1] <= 180, slept
        if broken == "again":  # both waits count, whichever request they are for
            assert len(slept) == 3 and script.waited > 6000, slept
        if broken == "never":
            assert sum(slept) <= script.PATIENCE, slept
        if broken in ("server", "down"):
            assert slept == [5, 20], slept

# what to download: only what a job says it made, under a name this workflow gives, and of a size we take
sized = [{**a, "size_in_bytes": 1} for a, _ in ARTIFACTS.values()]
assert script.to_download(JOBS, sized) == [10, 11, 12, 13]
assert script.to_download(JOBS[:2], sized) == [10]
assert script.to_download([], sized) == []
for change in ({"name": "../scripts"}, {"name": ".."}, {"name": "package-../x"}, {"name": "scripts"}, {"size_in_bytes": script.MAX_BYTES + 1}, {"expired": True}):
    assert script.to_download(JOBS, [{**sized[0], **change}, *sized[1:]]) == [11, 12, 13], change
print("ok")
