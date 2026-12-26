#!/usr/bin/env python3
# /// script
# requires-python = ">=3.12"
# dependencies = ["scip-r"]
#
# [tool.uv.sources]
# scip-r = { git = "https://github.com/seandavi/scip-r", rev = "1845b4cba92186e1f02e309f32b7f94d50485aa3" }
# ///
"""Predict which packages a new version of one package breaks, from source alone.

Usage: uv run --locked scripts/api_impact.py, with the inputs in the environment:
  PACKAGE       the package that changed
  BIOC_VERSION  e.g. 3.25
  OLD, NEW      versions to compare; empty means the published one (the registry's, or bioconductor.org's
                when it has none) and the newest candidate

Compares what the two versions export, then looks for the packages that depend on it directly and
import or use what changed. Nothing is installed and no package code runs. Writes impact.json, and a
summary to $GITHUB_STEP_SUMMARY.

`api_impact.py log EVIDENCE OUT` does this for every new version since the last time: impact_log.py.

It is a prediction. A package that is not listed can still break: README, "What a new version breaks".
"""
import functools
import hashlib
import json
import os
import re
import sys
import tempfile
import time
import urllib.error
import urllib.request
from concurrent.futures import ProcessPoolExecutor, ThreadPoolExecutor
from pathlib import Path

from scipr import __version__ as SCIPR
from scipr.export import index_to_rows
from scipr.package import _arg_values, _name_of, unpack_tarball
from scipr.parser import R_LANGUAGE, build_index
from tree_sitter import Parser

CANDIDATES = "https://registry.bioconductor.org/candidates/{}/src/contrib"
# Where an old version may be, best first. The registry's published repository has no other address yet.
PUBLISHED = [
    "https://bioc-registry-next.seandavi.workers.dev/packages/{}/bioc/src/contrib",
    "https://bioconductor.org/packages/{}/bioc/src/contrib",
]
CRAN = "https://cran.r-project.org/src/contrib"
HARD = ("Depends", "Imports", "LinkingTo")
PACKAGE = re.compile(r"[A-Za-z][A-Za-z0-9.]{0,98}[A-Za-z0-9]", re.A)
VERSION = re.compile(r"(?=.{1,50}$)\d+([.-]\d+)+", re.A)
BIOC = re.compile(r"\d+\.\d+", re.A)
# What R itself attaches (base, methods, stats, utils, graphics, grDevices, datasets), listed by R 4.6.2.
R_NAMES = set(Path(__file__).with_name("r_names.txt").read_text().splitlines())
# What was found about a dependent, surest first.
LEVELS = {
    "import": "Its NAMESPACE imports a name that is gone, so it should fail to install",
    "use": "Its R code uses a name that is gone",
    "internal": "Its R code reaches for an internal name (`:::`) that is gone",
    "base": "It uses a name that is gone and that R also has, so it now gets R's own, which may behave differently",
    "headers": "It compiles against C or C++ headers that changed",
    "arguments": "It calls a function whose arguments changed, which may be harmless",
}


def fetch(url):
    """The bytes at `url`, or None when it is not there. Other failures are tried three times."""
    for attempt in range(3):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "bioc-package-builder"}), timeout=120) as r:
                return r.read()
        except urllib.error.HTTPError as e:
            if e.code in (404, 410):
                return None
            error = e
        except OSError as e:
            error = e
        time.sleep(2**attempt)
    raise error


@functools.cache
def packages(repo):
    """A repository's PACKAGES as {package: fields}; {} when it has none."""
    text = (fetch(f"{repo}/PACKAGES") or b"").decode("utf-8", "replace")
    records = (dict(re.findall(r"^([\w@/.-]+): (.*)$", re.sub(r"\n[ \t]+", " ", r), re.M)) for r in text.split("\n\n"))
    return {r["Package"]: r for r in records if "Package" in r}


def dependencies(record, fields):
    return {re.match(r"[\w.]*", d.strip())[0] for f in fields for d in record.get(f, "").split(",")} - {"", "R"}


def plain(name):
    """A name without the backticks it may be written in: the same name can have them in one version and not in the next."""
    return name[1:-1] if len(name) > 2 and name[0] == name[-1] == "`" else name


def namespace(src):
    """What a NAMESPACE exports and imports, directives inside `if` included: a dict of `exports` (names, methods and
    classes), `whole` (packages imported whole) and `imports` {package: names}."""
    ns = {"exports": set(), "whole": set(), "imports": {}}
    todo = [Parser(R_LANGUAGE).parse(src).root_node]
    while todo:
        node = todo.pop()
        todo += node.children
        fn = node.child_by_field_name("function") if node.type == "call" else None
        if fn is None:
            continue
        directive = src[fn.start_byte:fn.end_byte].decode("utf-8", "replace")
        names = [plain(n) for key, v in _arg_values(src, node) if key is None and (n := _name_of(src, v))]
        if directive in ("export", "exportMethods", "exportClass", "exportClasses"):
            ns["exports"].update(names)
        elif directive == "import":
            ns["whole"].update(names)
        elif directive in ("importFrom", "importMethodsFrom", "importClassesFrom") and names:
            ns["imports"].setdefault(names[0], set()).update(names[1:])
    return ns


def read(tarball):
    """All that is needed of a source package. Runs in a process of its own."""
    with tempfile.TemporaryDirectory() as tmp:
        root = unpack_tarball(tarball, tmp)
        file = root / "NAMESPACE"
        ns = namespace(file.read_bytes() if file.exists() else b"")
        rows = index_to_rows(build_index(root))
        for row in (*rows["symbols"], *rows["occurrences"]):
            row["name"] = plain(row["name"] or "")
        headers = hashlib.sha256()
        for f in sorted((root / "inst" / "include").rglob("*")):
            if f.is_file() and not f.is_symlink():
                headers.update(f"{f.relative_to(root)}\0{f.stat().st_size}\0".encode() + f.read_bytes())
    own = {s["name"] for s in rows["symbols"] if not s["is_member"]}
    return {
        **ns,
        # exportPattern is only known from the names it matches
        "exports": ns["exports"] | {s["name"] for s in rows["symbols"] if s["exported"] and not s["is_member"]},
        "own": own,
        "signatures": {s["name"]: s["signature"] for s in rows["symbols"]
                       if s["is_function"] and not s["is_method"] and not s["is_member"] and s["signature"]},
        "uses": {(o["package"], o["name"]) for o in rows["occurrences"] if not o["is_definition"] and not o["is_local"]},
        "headers": headers.hexdigest(),
    }


def compare(old, new):
    both = old["exports"] & new["exports"]
    a, b = old["signatures"], new["signatures"]
    return {
        "removed": sorted(old["exports"] - new["exports"]),
        "added": sorted(new["exports"] - old["exports"]),
        "internals": sorted(old["own"] - new["own"] - old["exports"] - new["exports"]),  # gone, and never exported
        "arguments": [{"name": n, "old": a[n], "new": b[n]} for n in sorted(both & a.keys() & b.keys()) if a[n] != b[n]],
        "headers": old["headers"] != new["headers"],
    }


def findings(package, change, dep, record, exports_of):
    """What of `change` the dependent `dep` touches, as {level: names}. `exports_of(package)` is what another
    package exports now, or an empty set when that is not known."""
    imported = dep["imports"].get(package, set())
    elsewhere = {n for p, names in dep["imports"].items() if p != package for n in names} | dep["own"]
    whole = package in dep["whole"] or package in dependencies(record, ["Depends"])

    def used(names):
        """The names it takes from `package` for certain, and those it takes from there or from R."""
        direct = {n for p, n in dep["uses"] if p == package and n in names}
        # Without `package::` or importFrom, a name can come from any package that is imported whole.
        bare = {n for _, n in dep["uses"] if n in names and n not in elsewhere} if whole else set()
        for other in sorted(dep["whole"] - {package}) if bare - direct else ():
            bare -= exports_of(other)
        return direct | (bare - R_NAMES), (bare & R_NAMES) - direct

    removed = set(change["removed"])
    gone = imported & removed
    use, base = used(removed - gone)
    found = {
        "import": gone,
        "use": use,
        "internal": {n for p, n in dep["uses"] if p == package} & set(change["internals"]),
        "base": base,
        "headers": {"inst/include"} if change["headers"] and package in dependencies(record, ["LinkingTo"]) else set(),
        "arguments": set().union(*used({c["name"] for c in change["arguments"]})),
    }
    return {level: sorted(names) for level, names in found.items() if names}


def downstream(records, start):
    """Every package that needs one of `start` to install, `start` left out."""
    found, front = set(start), set(start)
    while front:
        front = {p for p, r in records.items() if p not in found and dependencies(r, HARD) & front}
        found |= front
    return sorted(found - set(start))


def code(text):
    """Package text as Markdown code that cannot leave its table cell."""
    return "`" + re.sub(r"\s+", " ", str(text)).replace("`", "'").replace("|", "\\|")[:300] + "`"


def summary(r):
    c = r["change"]
    listed = lambda names: ", ".join(map(code, names[:30])) + (f" and {len(names) - 30} more" if len(names) > 30 else "")
    out = [f"# What {r['package']} {r['new']['version']} may break", "",
           f"Compared with {r['old']['version']}, in Bioconductor {r['bioc_version']}. "
           f"**{len(r['affected'])} of {r['dependents']} packages that depend on it directly are flagged**; "
           f"{len(r['downstream'])} more need one that should fail to install.", "",
           "A prediction from source: a package that is not listed can still break.", ""]
    if r["not_read"]:
        out += [f"**Could not be read, so not checked:** {listed(sorted(r['not_read']))}", ""]
    out += ["## What changed", "", f"- Exports removed: {listed(c['removed']) or 'none'}", f"- Exports added: {listed(c['added']) or 'none'}",
            f"- Headers in `inst/include`: {'changed' if c['headers'] else 'not changed'}", f"- Functions with other arguments: {len(c['arguments'])}", ""]
    if c["arguments"]:
        out += ["| Before | After |", "|---|---|"] + [f"| {code(a['old'])} | {code(a['new'])} |" for a in c["arguments"][:50]] + [""]
    for level, meaning in LEVELS.items():
        rows = [a for a in r["affected"] if level in a["found"]]
        if rows:
            out += [f"## {meaning} ({len(rows)})", "", "| Package | Version | Names |", "|---|---|---|"]
            out += [f"| {a['package']} | {a['version']} | {listed(a['found'][level])} |" for a in rows] + [""]
    if r["downstream"]:
        out += [f"## Need one that should fail to install ({len(r['downstream'])})", "", listed(r["downstream"]), ""]
    return "\n".join(out)


def impact(package, bioc, old="", new="", cran=False):
    """What a new version of `package` breaks in Bioconductor `bioc`. `cran`: it is a package of CRAN's, not one of the candidates."""
    candidates = CANDIDATES.format(bioc)
    records = packages(candidates)
    home = CRAN if cran else candidates
    if package not in packages(home):
        raise SystemExit(f"{package} is not in {home}")
    published = [f"{CRAN}/Archive/{package}"] if cran else [p.format(bioc) for p in PUBLISHED]
    new = new or packages(home)[package]["Version"]
    old = old or next((r[package]["Version"] for r in map(packages, published) if package in r), None)
    if not old:
        raise SystemExit(f"{package} is not published in {bioc}: say which version to compare with (OLD)")
    if old == new:
        raise SystemExit(f"Nothing to compare: {package} {new} is both the old and the new version")

    with tempfile.TemporaryDirectory() as tmp, ProcessPoolExecutor() as pool:
        def get(name, version, repos):
            for repo in repos:
                data = fetch(url := f"{repo}/{name}_{version}.tar.gz")
                if data is not None:
                    file = Path(tmp) / f"{name}_{version}.tar.gz"
                    file.write_bytes(data)
                    return pool.submit(read, file).result(), {"version": version, "url": url, "sha256": hashlib.sha256(data).hexdigest()}
            raise LookupError(f"{name} {version} is in none of {', '.join(repos)}")

        (a, old_is), (b, new_is) = get(package, old, [*published, home]), get(package, new, [home, *published])
        change = compare(a, b)

        direct = sorted(p for p, r in records.items() if p != package and package in dependencies(r, (*HARD, "Suggests")))
        not_read = {}

        def dependent(name):
            try:
                return get(name, records[name]["Version"], [candidates])[0]
            except Exception as e:  # one unreadable package must not hide the others; it is reported
                not_read[name] = f"{type(e).__name__}: {e}"[:300]

        # Most updates change nothing of this, and then there is nothing to look for.
        matters = any(change[k] for k in ("removed", "internals", "arguments", "headers"))
        with ThreadPoolExecutor(8) as threads:
            read_all = dict(zip(direct, threads.map(dependent, direct))) if matters else {}

        known = {}

        def exports_of(name):
            if name not in known:
                got = read_all.get(name) or (dependent(name) if name in records else None)
                known[name] = got["exports"] if got else set()
            return known[name]

        affected = []
        for name in direct:
            if read_all.get(name) and (found := findings(package, change, read_all[name], records[name], exports_of)):
                hard = package in dependencies(records[name], HARD)
                affected.append({"package": name, "version": records[name]["Version"], "hard": hard, "found": found})

    fails = {a["package"] for a in affected if "import" in a["found"]}
    return {"schema": 1, "package": package, "origin": "cran" if cran else "bioconductor", "bioc_version": bioc, "scip_r": SCIPR, "old": old_is, "new": new_is, "change": change,
            "dependents": len(direct), "affected": affected, "downstream": downstream(records, fails), "not_read": not_read}


def main():
    if sys.argv[1:2] == ["log"]:
        import impact_log
        return impact_log.main(sys.modules[__name__], *sys.argv[2:4], os.environ.get("RUN_URL", ""))
    env = {k: os.environ.get(k, "").strip() for k in ("PACKAGE", "BIOC_VERSION", "OLD", "NEW")}
    for key, pattern in (("PACKAGE", PACKAGE), ("BIOC_VERSION", BIOC), ("OLD", VERSION), ("NEW", VERSION)):
        if not (pattern.fullmatch(env[key]) or (key in ("OLD", "NEW") and not env[key])):
            raise SystemExit(f"{key} {env[key]!r} is not valid")
    result = impact(env["PACKAGE"], env["BIOC_VERSION"], env["OLD"], env["NEW"])
    Path("impact.json").write_text(json.dumps(result, indent=1) + "\n")
    text = summary(result)
    print(text)
    if path := os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(path, "a") as f:
            f.write(text + "\n")


if __name__ == "__main__":
    sys.exit(main())
