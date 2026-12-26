"""uv run --with duckdb --no-project scripts/test_scorecard.py: the rules of scorecard.py on made-up builds and logs."""
import datetime

import scorecard
from scorecard import Build

T0 = datetime.datetime(2027, 1, 10, tzinfo=datetime.UTC)
day = lambda n: T0 + datetime.timedelta(days=n)
LOGS = {
    1: "Error: objects ‘gone’, ‘read_block’ are not exported by 'namespace:Core'\nExecution halted",
    2: "Error: 'gone' is not an exported object from 'namespace:Core'",
    3: "Error in f() : object 'hidden_helper' not found",
    4: "Error in f() : object 'x' not found",
    5: "Error: objects ‘gone’ are not exported by 'namespace:Other'",
    6: "Error in g() : could not find function \"gone\"\n",
}
scorecard.log = LOGS.get

assert scorecard.missing(LOGS[1]) == {("Core", "gone"), ("Core", "read_block")}
assert scorecard.missing(LOGS[2]) == {("Core", "gone")}
assert scorecard.missing(LOGS[3]) == {(None, "hidden_helper")} and scorecard.missing(LOGS[6]) == {(None, "gone")}

line = {"at": T0.isoformat(), "package": "Core", "bioc_version": "3.25", "new": {"version": "2.0"}, "origin": "bioconductor",
        "change": {"removed": ["gone"], "internals": ["hidden_helper"]}, "downstream": ["Blocked"],
        "affected": [{"package": p, "found": {"import": ["gone"]}} for p in ("Right", "Alarm", "Unrelated", "Late", "Broken", "NoLog", "Never", "Fixed")]
        + [{"package": "Arguments", "found": {"arguments": ["kept"]}}]}
ok = lambda p, n, who="ours": Build(who, p, "3.25", f"{p}{n}", day(n), True, ())
bad = lambda p, n, job, who="ours": Build(who, p, "3.25", f"{p}{n}", day(n), False, (job,))
builds = [
    ok("Right", -5), bad("Right", 0.5, 1), ok("Right", -9, "r-universe"), bad("Right", 6, 2, "r-universe"),
    ok("Alarm", -5), ok("Alarm", 1),
    ok("Unrelated", -5), bad("Unrelated", 1, 4),  # it failed, for another reason: not broken by the update
    ok("Late", -5), bad("Late", 15, 1),
    bad("Broken", -5, 4), bad("Broken", 1, 1),  # it had failed before
    ok("NoLog", -5), bad("NoLog", 1, 99),
    ok("Fixed", -5), ok("Fixed", 1), bad("Fixed", 2, 1),  # the first build counts
    ok("Blocked", -5), bad("Blocked", 1, 3),
    ok("Missed", -5), bad("Missed", 1, 1),
    ok("MissedToo", -5), bad("MissedToo", 1, 3),  # an unusual name
    ok("ShortName", -5), bad("ShortName", 1, 6),  # the name alone says too little about a package that is not known to need Core
    ok("OtherCause", -5), bad("OtherCause", 1, 5),
    ok("Arguments", -5), bad("Arguments", 1, 1),
]
s = scorecard.score([line, {"error": "gone", "at": T0.isoformat()}], builds)
assert s["flagged"] == {"right": 1, "false_alarm": 3, "not_tested": 4}, s["flagged"]
assert s["blocked"] == {"broken": 1, "not_broken": 0, "not_tested": 0}
assert (s["updates"], s["not_compared"], s["updates_flagging"]) == (1, 1, 1)
assert sorted(x["package"] for x in s["cases"] if x["group"] == "missed") == ["Arguments", "Missed", "MissedToo"] and s["missed"] == 3
assert next(x for x in s["cases"] if x["package"] == "Right")["hours"] == {"ours": 12.0, "r-universe": 144.0}

pair = [Build("ours", "P", "3.25", "c1", day(1.1), True, ()), Build("r-universe", "P", "3.25", "c1", day(1.4), False, (4,)),
        Build("ours", "Q", "3.25", "c2", day(9), True, ()), Build("r-universe", "Q", "3.25", "c2", day(9.5), True, ())]
c = scorecard.same_commits(pair, {"c1": day(1), "c2": day(1)}, T0, day(20))
assert (c["commits"], c["timed"], c["ours_first"], c["ours_median_minutes"], c["r_universe_median_minutes"]) == (2, 1, 1, 144, 576)
assert [x["package"] for x in c["differ"]] == ["P"]
text = scorecard.report("2027-01", {**s, "same_commits": c})
assert "| Flagged | 1 (right) | 3 (false alarm) | 4 |" in text and "seen by both 1 (ours first 1)" in text
print("ok")
