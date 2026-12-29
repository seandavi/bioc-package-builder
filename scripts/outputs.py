#!/usr/bin/env python3
"""Stage the log and the check output of every job in the build record, for push.py to send.

Usage: GH_TOKEN=... outputs.py RECORD_JSON ZIPS OUT

RECORD_JSON is what record.py wrote, and ZIPS has the artifacts it read. Makes the directory OUT and writes, for each job of the record:

    OUT/<job_id>.log.gz      the job's log, as GitHub's API gives it
    OUT/<job_id>.check.gz    JSON, file name -> text, of the files in the job's artifact that
                             CHECK names; not written for a job that has none

Inherited jobs, which ran in an earlier attempt, are among them: that attempt's push may have failed.
GitHub serves their logs under the ids they have in this attempt, and artifacts belong to the whole run.

These are for people to read and nothing depends on them, so whatever is missing or wrong is a warning
and the rest goes on. Text over the registry's limits (seandavi/bioc-infrastructure#384) loses its
middle, and a line there says how much. A package controls what its jobs print and upload, so no size
it claims is believed, and nothing is unpacked to disk. What would leave less than RESERVE of the disk
free is not downloaded or written, since a runner with a full disk can lose the whole job.
"""
import collections
import gzip
import io
import json
import re
import shutil
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

import record as shared
from record import MAX_BYTES, Rejected, downloaded, fetch, gh, members, patiently

CHECK = re.compile(r"00check\.log|00install\.out|00BiocCheck\.log|build\.log|environment\.tsv|.+\.(Rout|fail)", re.S)
LOG_GZIPPED = 50_000_000  # bytes of a gzipped log; the registry's limits, this one and the next two
CHECK_TEXT = 16_000_000  # of a job's check output, as JSON
CHECK_FILE = 4_000_000  # of one file in it
LOG_TEXT = 250_000_000  # of a log before gzip: ours, for memory. The longest seen from r-universe had 226 MB
SMALLEST = 1000  # a limit below this is no text worth sending
shared.PATIENCE = 300  # seconds in all to wait for GitHub's rate limits: the package files wait for this job
RESERVE = 2 << 30  # bytes of disk to leave free


def need(size, directory):
    """Refuse to put `size` bytes in directory if that would use the reserve."""
    if shutil.disk_usage(directory).free - size < RESERVE:
        raise Rejected("the disk is nearly full")


def shorten(stream, limit, size=None):
    """(what the stream holds, its size), the middle cut out when it is over `limit` bytes. `size` is
    that of the whole text, for a stream of text that was shortened before."""
    text = stream.read(limit + 1)
    if len(text) <= limit:
        return text, size or len(text)
    half = (limit - 100) // 2  # leaves room for the line
    start, end = text[:half], collections.deque([text[half:]])
    seen, kept = len(text), len(text) - half
    while chunk := stream.read(1 << 20):
        end.append(chunk)
        seen += len(chunk)
        kept += len(chunk)
        while kept - len(end[0]) >= half:
            kept -= len(end.popleft())
    size = size or seen
    return start + b"\n[... %d bytes cut here ...]\n" % (size - 2 * half) + b"".join(end)[-half:], size


def log(api, job):
    """A job's log, gzipped."""
    text = size = None

    def ask():
        nonlocal text, size
        # gh refuses a log without the flag, since logs have colors
        with tempfile.TemporaryFile() as said, \
             subprocess.Popen(["gh", "api", "--allow-escape-sequences", f"{api}/jobs/{job['job_id']}/logs"],
                              stdout=subprocess.PIPE, stderr=said) as p:
            text, size = shorten(p.stdout, LOG_TEXT)
            ok = p.wait() == 0
            said.seek(0)
            return ok, said.read().decode("utf-8", "replace")

    if not patiently(ask):
        raise Rejected("GitHub did not give it")
    while len(packed := gzip.compress(text, 6)) > LOG_GZIPPED:
        text, _ = shorten(io.BytesIO(text), len(text) // 2, size)
    return packed


def check_text(archive):
    """The check output in an artifact's zip as JSON, or None. When it is too much, every file gets the
    same lower limit, so the short ones, 00check.log among them, stay whole."""
    with zipfile.ZipFile(archive) as z:
        files = {}
        for e in members(z):
            name = re.split(r"[/\\]", e.filename)[-1]
            if CHECK.fullmatch(name):
                files.setdefault(name, e)  # ponytail: of two with one name the first; R CMD check makes no such pair
        # zipfile reads no more than file_size, and inflates in pieces only these two kinds
        if any(e.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED) for e in files.values()):
            raise Rejected("has an odd kind of compression")
        if sum(e.file_size for e in files.values()) > MAX_BYTES:
            raise Rejected("has too much text")
        limit = CHECK_FILE
        while files and limit >= SMALLEST:
            if sum(min(e.file_size, limit) for e in files.values()) <= CHECK_TEXT:  # so no more is in memory
                texts = {}
                for name, e in files.items():
                    with z.open(e) as f:
                        texts[name] = shorten(f, limit)[0].decode("utf-8", "replace")
                raw = json.dumps(texts, ensure_ascii=False).encode()
                # again, since bytes that are not UTF-8 grow when decoded, and control characters in JSON
                if len(raw) <= CHECK_TEXT and all(len(t.encode()) <= CHECK_FILE for t in texts.values()):
                    return raw
            limit //= 2
    if files:
        raise Rejected(f"has too many files: {len(files)}")
    return None


def check(api, job, zips):
    """A job's check output, gzipped, or None."""
    if not job["artifact"]:
        return None
    if path := zips.get(job["artifact"]["digest"]):
        raw = check_text(path)
        return raw and gzip.compress(raw, 6)
    listed = json.loads(gh(f"{api}/artifacts/{job['artifact']['id']}"))
    with tempfile.TemporaryDirectory() as tmp:
        need(listed["size_in_bytes"], tmp)
        raw = check_text(fetch(api, {**listed, "digest": job["artifact"]["digest"]}, tmp, {}))
    return raw and gzip.compress(raw, 6)


def main(record, zips, out):
    rec = json.loads(Path(record).read_text())
    api = f"repos/{rec['builder']['gh_repo']}/actions"
    have = downloaded(zips)
    directory = Path(out)
    directory.mkdir()
    part = directory / "part"  # so that a step stopped half way leaves no half file under a real name
    # The check output first: it is here already, and the logs may have to wait
    for kind, get in (("check", lambda job: check(api, job, have)), ("log", lambda job: log(api, job))):
        for job in rec["jobs"]:
            try:
                if data := get(job):
                    need(len(data), directory)
                    try:
                        part.write_bytes(data)
                        part.rename(directory / f"{job['job_id']}.{kind}.gz")
                    finally:
                        part.unlink(missing_ok=True)
            except Exception as e:  # whatever a package's zip can make zipfile raise, too
                print(" ".join(f"::warning::{job['name']}: no {kind} output: {type(e).__name__}: {e}".split()))


if __name__ == "__main__":
    main(*sys.argv[1:])
