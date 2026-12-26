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

assert [scorecard.version_at("bioc", day(-n)) for n in (0, 60)] == ["3.25", "3.24"] and scorecard.version_at("bioc-release", T0) == "3.24"

line = {"at": T0.isoformat(), "package": "Core", "bioc_version": "3.25", "new": {"version": "2.0"}, "origin": "bioconductor",
        "change": {"removed": ["gone"], "internals": ["hidden_helper"]}, "downstream": ["Blocked"],
        "affected": [{"package": p, "found": {"import": ["gone"]}} for p in ("Right", "Alarm", "Unrelated", "Late", "Broken", "NoLog", "Never", "Fixed", "Other", "Unnamed")]
        + [{"package": "Arguments", "found": {"arguments": ["kept"]}}]}
ok = lambda p, n, who="ours": Build(who, p, "3.25", f"{p}{n}", day(n), True, ())
bad = lambda p, n, job, who="ours": Build(who, p, "3.25", f"{p}{n}", day(n), False, (job,))
builds = [
    ok("Right", -5), bad("Right", 0.5, 1), ok("Right", -9, "r-universe"), bad("Right", 6, 2, "r-universe"),
    ok("Other", -9), bad("Other", -5, 4, "r-universe"), bad("Other", 1, 1),  # the last build before failed, though the other builder's
    ok("Unnamed", -5), bad("Unnamed", 1, 6),  # "gone" without its package says too little, for a flagged one as for any
    ok("Alarm", -5), ok("Alarm", 1),
    ok("Unrelated", -5), bad("Unrelated", 1, 4),  # it failed, for another reason: not broken by the update
    ok("Late", -5), bad("Late", 15, 1),
    bad("Broken", -5, 4), bad("Broken", 1, 1),  # it had failed before
    ok("NoLog", -5), bad("NoLog", 1, 99),
    ok("Fixed", -5), ok("Fixed", 1), bad("Fixed", 2, 1),  # the first build counts
    ok("Blocked", -5), bad("Blocked", 1, 3),
    ok("Missed", -5), bad("Missed", 1, 1),
    ok("MissedToo", -5), bad("MissedToo", 1, 3),  # an unusual name
    ok("ShortName", -5), bad("ShortName", 1, 6),
    ok("OtherCause", -5), bad("OtherCause", 1, 5),
    ok("Arguments", -5), bad("Arguments", 1, 1),
]
s = scorecard.score([line, {"error": "gone", "at": T0.isoformat()}], builds)
assert s["flagged"] == {"right": 1, "false_alarm": 4, "not_tested": 5}, s["flagged"]
assert s["blocked"] == {"broken": 1, "not_broken": 0, "not_tested": 0}
assert (s["updates"], s["not_compared"], s["updates_flagging"]) == (1, 1, 1)
assert sorted(x["package"] for x in s["cases"] if x["group"] == "missed") == ["Arguments", "Missed", "MissedToo"] and s["missed"] == 3
assert next(x for x in s["cases"] if x["package"] == "Right")["hours"] == {"ours": 12.0, "r-universe": 144.0}

# Two updates that removed the same name: the failure counts once, for the one that the log names, or else the latest.
second = {**line, "at": day(0.2).isoformat(), "package": "Second", "change": {"removed": ["hidden_helper", "gone"], "internals": []}, "affected": [], "downstream": []}
two = scorecard.score([line, second], builds)
assert two["flagged"]["right"] == 1 and [x["package"] for x in two["cases"] if x["because"] == "Second 2.0"] == ["Blocked", "MissedToo"], two["cases"]

pair = [Build("ours", "P", "3.25", "c1", day(1.1), True, ()), Build("r-universe", "P", "3.25", "c1", day(1.4), False, (4,)),
        Build("ours", "Q", "3.25", "c2", day(9), True, ()), Build("r-universe", "Q", "3.25", "c2", day(9.5), True, ())]
c = scorecard.same_commits(pair, {"c1": day(1), "c2": day(1)}, T0, day(20))
assert (c["commits"], c["timed"], c["ours_first"], c["ours_median_minutes"], c["r_universe_median_minutes"]) == (2, 1, 1, 144, 576)
alone = scorecard.same_commits([Build("ours", "R", "3.25", "c3", day(2), True, ())], {}, T0, day(20))
assert (alone["commits"], alone["only_ours"], alone["only_r_universe"]) == (0, 1, 0)
assert [x["package"] for x in c["differ"]] == ["P"]
text = scorecard.report("2027-01", {**s, "same_commits": c})
assert "| Flagged | 1 (right) | 4 (false alarm) | 5 |" in text and "seen by both 1 (ours first 1)" in text
print("ok")
