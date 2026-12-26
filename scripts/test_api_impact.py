# /// script
# requires-python = ">=3.12"
# dependencies = ["scip-r"]
#
# [tool.uv.sources]
# scip-r = { git = "https://github.com/seandavi/scip-r", rev = "1845b4cba92186e1f02e309f32b7f94d50485aa3" }
# ///
"""uv run scripts/test_api_impact.py: api_impact.py on repositories of small packages in a local directory."""
import io
import json
import tarfile
import tempfile
from pathlib import Path

import api_impact
import impact_log

# the test runs what the script pins
pin = lambda f: [l for l in Path(__file__).with_name(f).read_text().splitlines() if l.startswith("# scip-r =")]
assert pin("api_impact.py") == pin("test_api_impact.py")


def repository(root, packages):
    """packages: (name, version, DESCRIPTION fields, NAMESPACE, R code, other files)"""
    root.mkdir(parents=True)
    index = []
    for name, version, fields, ns, r, *more in packages:
        desc = "".join(f"{k}: {v}\n" for k, v in {"Package": name, "Version": version, **fields}.items())
        index.append(desc)
        if r is None:  # listed, but its file is missing
            continue
        with tarfile.open(root / f"{name}_{version}.tar.gz", "w:gz") as t:
            for path, text in {"DESCRIPTION": desc, "NAMESPACE": ns, "R/a.R": r, **(more[0] if more else {})}.items():
                info = tarfile.TarInfo(f"{name}/{path}")
                info.size = len(text.encode())
                t.addfile(info, io.BytesIO(text.encode()))
    (root / "PACKAGES").write_text("\n".join(index))


CODE = "hidden <- function(x) x\ngone <- function(x) x\nkept <- function(x, n = 1) x\nt <- function(x) x\n"
D = {"Imports": "Core (>= 1.0),\n    methods"}

def test():
    with tempfile.TemporaryDirectory() as tmp:
        tmp = Path(tmp)
        api_impact.CANDIDATES = f"file://{tmp}/candidates/{{}}"
        api_impact.PUBLISHED = [f"file://{tmp}/registry/{{}}", f"file://{tmp}/published/{{}}"]
        # a missing file: a URL answers 404, a file does not
        real = api_impact.fetch
        api_impact.fetch = lambda url: real(url) if Path(url.removeprefix("file://")).exists() else None

        repository(tmp / "published/3.25", [("Core", "1.0.0", {}, "export(gone, kept, t)\nexportClasses(Old)", CODE, {"inst/include/a.h": "int a;"})])
        repository(tmp / "candidates/3.25", [
            ("Core", "1.1.0", {}, "export(kept, fresh)", "kept <- function(x, m, n = 1) x\nfresh <- function() 1\n", {"inst/include/a.h": "long a;"}),
            ("ImportsUnused", "1.0.0", D, "importFrom(Core, gone)", "f <- function() 1\n"),
            ("ImportsClass", "1.0.0", D, "if (TRUE) importClassesFrom(Core, Old)", "f <- function() 1\n"),
            ("Qualified", "1.0.0", {"Suggests": "Core"}, "", "f <- function(x) Core::gone(x)\n"),
            ("Whole", "1.0.0", D, "import(Core)", "f <- function(x) t(gone(x))\n"),
            ("Attached", "1.0.0", {"Depends": "R (>= 4.0), Core"}, "", "f <- function(x) gone(x)\n"),
            ("OwnName", "1.0.0", D, "import(Core)", "gone <- function(x) x\nf <- function(x) gone(x)\n"),
            ("OtherName", "1.0.0", {"Imports": "Core, Provider"}, "import(Core)\nimportFrom(Provider, gone)", "f <- function(x) gone(x)\n"),
            ("OtherWhole", "1.0.0", D, "import(Core)\nimport(Provider)", "f <- function(x) gone(x)\n"),
            ("Provider", "1.0.0", {}, "export(gone)", "gone <- function(x) x\n"),
            ("Arguments", "1.0.0", D, "importFrom(Core, kept)", "f <- function(x) kept(x, 2)\n"),
            ("Compiled", "1.0.0", {"LinkingTo": "Core"}, "", "f <- function() 1\n"),
            ("Reaches", "1.0.0", D, "", "f <- function(x) Core:::hidden(x)\n"),
        ("SameHidden", "1.0.0", D, "import(Core)", "hidden <- function(x) x\nf <- function(x) hidden(x)\n"),
        ("Untouched", "1.0.0", D, "importFrom(Core, fresh)", "f <- function() fresh()\n"),
            ("NoFile", "1.0.0", D, "", None),
            ("Below", "1.0.0", {"Imports": "ImportsUnused"}, "", "f <- function() 1\n"),
            ("Below2", "1.0.0", {"Imports": "Below"}, "", "f <- function() 1\n"),
            ("UsesCran", "1.0.0", {"Imports": "FromCran"}, "importFrom(FromCran, a)", "f <- function() 1\n"),
        ("Unrelated", "1.0.0", {"Imports": "CoreTools"}, "", "f <- function() 1\n"),
        ])
        r = api_impact.impact("Core", "3.25")
        assert (r["old"]["version"], r["new"]["version"]) == ("1.0.0", "1.1.0")
        assert r["change"]["removed"] == ["Old", "gone", "t"] and r["change"]["added"] == ["fresh"] and r["change"]["headers"]
        assert r["change"]["arguments"] == [{"name": "kept", "old": "kept(x, n = 1)", "new": "kept(x, m, n = 1)"}]
        found = {a["package"]: a["found"] for a in r["affected"]}
        assert found == {
            "ImportsUnused": {"import": ["gone"]},
            "ImportsClass": {"import": ["Old"]},
            "Qualified": {"use": ["gone"]},
            "Whole": {"use": ["gone"], "base": ["t"]},
            "Attached": {"use": ["gone"]},
            "Reaches": {"internal": ["hidden"]},
        "Arguments": {"arguments": ["kept"]},
            "Compiled": {"headers": ["inst/include"]},
        }, found
        assert [a["package"] for a in r["affected"] if not a["hard"]] == ["Qualified"]
        assert r["downstream"] == ["Below", "Below2"]
        assert list(r["not_read"]) == ["NoFile"] and r["dependents"] == 14
        text = api_impact.summary(r)
        assert "**8 of 14 packages" in text and "Could not be read, so not checked:** `NoFile`" in text

        for args, why in ((("Core", "3.25", "1.1.0"), "Nothing to compare"), (("Nope", "3.25"), "is not in"), (("Below", "3.25"), "is not published")):
            try:
                api_impact.impact(*args)
            except SystemExit as e:
                assert why in str(e), e
            else:
                raise AssertionError(args)

        # CRAN: the old version is in its archive, and its dependents are Bioconductor's
        api_impact.CRAN = f"file://{tmp}/cran"
        repository(tmp / "cran", [("FromCran", "2.0", {}, "export(b)", "b <- 1\n"), ("Unused", "2.0", {}, "", ""), ("Core", "9.9", {}, "", "")])
        repository(tmp / "cran/Archive/FromCran", [("FromCran", "1.0", {}, "export(a, b)", "a <- 1\nb <- 1\n")])
        c = api_impact.impact("FromCran", "3.25", "1.0", "2.0", cran=True)
        assert c["origin"] == "cran" and c["change"]["removed"] == ["a"] and [(x["package"], x["found"]) for x in c["affected"]] == [("UsesCran", {"import": ["a"]})]

        # the same name, written in another way
        repository(tmp / "published/3.26", [("Ops", "1.0", {}, 'export("%a%", `f<-`)', '`%a%` <- function(x, y) x\n"f<-" <- function(x, value) x\n')])
        repository(tmp / "candidates/3.26", [("Ops", "1.1", {}, 'export(`%a%`, "f<-")', '"%a%" <- function(x, y) x\n`f<-` <- function(x, value) x\n')])
        c = api_impact.impact("Ops", "3.26")["change"]
        assert not any(c.values()), c

        # the log: a line per new version that others depend on, flagged or not, and nothing the first time
        ev, out = tmp / "evidence", tmp / "out"
        (ev / "seen").mkdir(parents=True)
        (ev / "predictions").mkdir()
        read = lambda name: json.loads((out / name).read_text())
        assert impact_log.log(api_impact, ev, out, ["3.25"]) == 0 and (out / "new.ndjson").read_text() == ""
        now = read("seen/3.25.json")
        assert now["Core"] == "1.1.0" and len(now) == 20
        assert read("seen/cran-3.25.json") == {"FromCran": "2.0"}  # not what nobody uses, nor what Bioconductor has itself
        before = {**now, "Core": "1.0.0", "Unrelated": "0.9.0", "Provider": "0.9.0"}
        del before["Below"]
        (ev / "seen/3.25.json").write_text(json.dumps(before))
        (ev / "seen/cran-3.25.json").write_text('{"FromCran": "1.0"}')
        assert impact_log.log(api_impact, ev, out, ["3.25"], "url", budget=-1) == 3  # no time: they wait, and are still due
        assert read("seen/3.25.json") == {**now, "Core": "1.0.0", "Provider": "0.9.0"} and read("seen/cran-3.25.json") == {"FromCran": "1.0"}
        assert impact_log.log(api_impact, ev, out, ["3.25"], "url") == 0
        core, provider, cran = map(json.loads, (out / "new.ndjson").read_text().splitlines())
        assert core["run"] == "url" and core["at"] and core["affected"] == r["affected"] and core["old"]["version"] == "1.0.0"
        assert provider["package"] == "Provider" and "0.9.0 is in none of" in provider["error"]
        assert (cran["package"], cran["origin"], len(cran["affected"])) == ("FromCran", "cran", 1)
        assert read("seen/3.25.json") == now and read("seen/cran-3.25.json") == {"FromCran": "2.0"}

        # CRAN cannot be read: Bioconductor's part is still written, and CRAN's is left for the next time
        def down(repo, packages=api_impact.packages):
            if repo == api_impact.CRAN:
                raise OSError
            return packages(repo)
        ok, api_impact.packages = api_impact.packages, down
        assert impact_log.log(api_impact, ev, tmp / "out2", ["3.25"]) == 0
        api_impact.packages = ok
        assert (tmp / "out2/seen/3.25.json").exists() and not (tmp / "out2/seen/cran-3.25.json").exists()
        assert len((tmp / "out2/new.ndjson").read_text().splitlines()) == 2

        # what is worth a build: found surely enough, from a Bioconductor package, recent, and still the newest version
        both = {**core, "origin": "cran"}  # even if a candidate has that name and version
        old, gone = {**core, "at": "2020-01-01T00:00:00+00:00"}, {**core, "new": {"version": "1.0.5"}}
        (ev / "predictions/2020-01.ndjson").write_text("".join(json.dumps(x) + "\n" for x in (old, gone, both)))
        impact_log.rebuilds(api_impact, ev, out, ["3.25"])
        builds = read("rebuilds/3.25.json")["builds"]
        assert [b["package"] for b in builds] == ["Attached", "ImportsClass", "ImportsUnused", "Qualified", "Reaches", "Whole"]
        assert builds[0] == {"package": "Attached", "at": core["at"], "because": {"package": "Core", "version": "1.1.0"}}

    assert api_impact.code("a|`b`\n<c>") == "`a\\|'b' <c>`"
    print("ok")


if __name__ == "__main__":  # the worker processes import this file
    test()
