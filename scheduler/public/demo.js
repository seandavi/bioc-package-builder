// Invented data for ?demo=1 (live), ?demo=dry and ?demo=empty, in the shape /live sends.
// It moves by itself, so that the page can be looked at and photographed without a scheduler.

const MIN = 60000;
const STAGES = ["source", "linux-x86_64", "linux-arm64", "windows", "macos", "bioccheck", "container"];
let id = 1000;
const hex = (n) => Array.from({ length: n }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");
const cell = (stage, state, started = null, took = null, verdict = null) =>
  ({ stage, state, verdict, started_at: started, completed_at: took === null ? null : started + took });
const about = (pkg, stream, reason = "commit") => ({
  id: ++id, package: pkg, stream, branch: stream === "devel" ? "devel" : "RELEASE_3_24", sha: hex(40), epoch: 1, reason,
});

export function run(kind, receive) {
  const t = Date.now();
  const dry = kind === "dry";
  const none = kind === "empty";
  const s = {
    status: {
      repo: "seandavi/bioc-package-builder",
      mode: dry ? "dry-run" : "live", paused: false, max_active: 3, feed_every: 5 * MIN,
      streams: [{ stream: "devel", branch: "devel", version: "3.25", epoch: 1 }, { stream: "release", branch: "RELEASE_3_24", version: "3.24", epoch: 1 }],
      feed: ["devel", "release"].map((stream) => ({ stream, checked_at: t - 2 * MIN, changed_at: t - 9 * MIN })),
      sweep: dry ? { started_at: t - 5 * MIN, checked: 900, total: 2545, deferred: 0 } : null,
      last_sweep: { started_at: t - 32 * MIN, finished_at: t - 20 * MIN, checked: 2545, total: 2545, found: none ? 0 : 3, missing: 0, unread: 0 },
      next_sweep: t + 40 * MIN, watching: 2545, skipped: 2,
      alerts: dry || none ? [] : ["bioconductor.org now says release 3.25 and devel 3.26; the scheduler still uses 3.24 and 3.25."],
    },
    today: { since: t, commits: none ? 0 : 23, would_build: dry ? 23 : 17, started: none ? 0 : 6, passed: none ? 0 : 3, failed: none ? 0 : 1, infrastructure: none ? 0 : 1, undelivered: none ? 0 : 1 },
    inflight: [], review: [], queue: [], queued: 0, would_build: [], recent: [], commits: [],
  };
  if (!none) {
    const commit = (pkg, stream, ago, signal, subject, feedAfter = null) => ({
      ...about(pkg, stream), subject, first_signal: signal, first_at: t - ago * MIN,
      feed_at: signal === "feed" ? t - ago * MIN : feedAfter && t - (ago - feedAfter) * MIN, sweep_at: signal === "sweep" ? t - ago * MIN : null, is_head: 1,
      listed: !["rhdf5", "scater"].includes(pkg),
    });
    s.commits = [
      commit("limma", "devel", 2, "feed", "Speed up lmFit for large designs"),
      commit("DESeq2", "devel", 7, "feed", "Fix <NA> handling in results(); bump version"),
      commit("BiocParallel", "release", 31, "feed", "Bump version 1.46.1"),
      commit("rhdf5", "devel", 84, "sweep", null),
      commit("scater", "release", 86, "sweep", "Merge pull request #214 from a-contributor/a-very-long-branch-name-that-does-not-fit-on-one-line-of-a-phone", 25),
      commit("S4Vectors", "devel", 160, "feed", "Export the new method"),
    ];
    s.would_build = [["scater", "release"], ["rhdf5", "devel"], ["ChemmineOB", "devel"], ["SummarizedExperiment", "devel", "epoch"], ["Biostrings", "release"]]
      .map(([p, stream, reason], i) => ({ ...about(p, stream, reason), epoch: reason === "epoch" ? 2 : 1, at: t - (i * 38 + 6) * MIN, signal: "feed" }));
  }
  if (!none && !dry) {
    const build = (a, minutes, cells) => ({ ...a, state: "running", queued_at: t - minutes * MIN, dispatched_at: t - minutes * MIN, run_id: 50401982592, run_attempt: 1, started_at: t - minutes * MIN, finished_at: null, verdict: null, delivery: null, detail: null, cells });
    s.inflight = [
      build(about("DESeq2", "devel"), 19, [
        cell("source", "passed", t - 19 * MIN, 4.2 * MIN), cell("linux-x86_64", "passed", t - 14 * MIN, 7.4 * MIN, "NOTE"), cell("linux-arm64", "failed", t - 14 * MIN, 6.1 * MIN, "ERROR"),
        cell("windows", "running", t - 13.6 * MIN), cell("macos", "none"), cell("bioccheck", "advice", t - 14 * MIN, 5.2 * MIN, "ERROR"), cell("container", "waiting")]),
      build(about("BiocParallel", "release"), 6, [
        cell("source", "passed", t - 6 * MIN, 2.1 * MIN), cell("linux-x86_64", "running", t - 3.5 * MIN), cell("linux-arm64", "none"),
        cell("windows", "running", t - 3.1 * MIN), cell("macos", "lost", t - 3.4 * MIN, 1.2 * MIN), cell("bioccheck", "running", t - 3.5 * MIN), cell("container", "waiting")]),
      build(about("limma", "devel", "manual"), 1, STAGES.map((stage, i) => (i ? cell(stage, "waiting") : cell("source", "running", t - 0.7 * MIN)))),
    ];
    const unclear = about("Rhtslib", "release");
    s.review = [{ ...unclear, id: `Rhtslib-${unclear.sha.slice(0, 8)}-${hex(8)}`, state: "review", dispatched_at: t - 26 * MIN, run_id: null, detail: null }];
    s.queue = [["S4Vectors", "devel", "commit", "a free slot"], ["BiocParallel", "release", "commit", "this package's current run"], ["IRanges", "devel", "epoch", "a free slot"]]
      .map(([p, stream, reason, waits_for], i) => ({ ...about(p, stream, reason), epoch: 2, state: "queued", queued_at: t - (9 - 3 * i) * MIN, waits_for }));
    s.queued = 3;
    const states = (text) => STAGES.map((stage, i) => cell(stage, { p: "passed", a: "advice", f: "failed", l: "lost", "-": "none" }[text[i]], t, 0));
    const done = (a, ago, took, verdict, delivery, text, extra) => ({ ...a, state: "finished", run_id: 50401982592, run_attempt: 1, started_at: t - (ago + took) * MIN, finished_at: t - ago * MIN, verdict, delivery, detail: null, cells: states(text), ...extra });
    s.recent = [
      done(about("GenomicRanges", "devel"), 12, 24, "passed", "pending", "pppp-ap"),
      done(about("edgeR", "release"), 41, 31, "passed", "delivered", "ppppppp"),
      done(about("Rsamtools", "devel"), 66, 38, "failed", "delivered", "ppfp-pp"),
      done(about("SummarizedExperiment", "devel", "epoch"), 95, 17, "passed", "undelivered", "pp-p-pp"),
      done(about("Biostrings", "release"), 118, 22, "unknown", "delivered", "pp-----"),
      done(about("rtracklayer", "devel"), 140, 9, "infrastructure", "delivered", "pp-l-pp"),
      done(about("BiocGenerics", "devel"), 171, 0, "dispatch-error", null, "-------", { run_id: null, started_at: null, detail: "GitHub refused the dispatch: 422 Unexpected inputs" }),
    ];
  }
  const send = (...names) => receive({ type: "delta", now: Date.now(), sections: structuredClone(Object.fromEntries(names.map((n) => [n, s[n]]))) });
  send(...Object.keys(s));

  setInterval(() => {
    s.status.feed.forEach((f) => (f.checked_at = Date.now()));
    if (s.status.sweep) s.status.sweep.checked = (s.status.sweep.checked + 100) % 2545;
    send("status");
  }, 15000);
  if (none) return;
  const names = ["GSVA", "biomaRt", "tximport", "AnnotationDbi", "Gviz"];
  setInterval(() => {
    const a = about(names[Math.floor(Math.random() * names.length)], Math.random() < 0.7 ? "devel" : "release");
    s.commits = [{ ...a, subject: "Update vignette", first_signal: "feed", first_at: Date.now(), feed_at: Date.now(), sweep_at: null, is_head: 1, listed: false }, ...s.commits].slice(0, 12);
    s.would_build = [{ ...a, at: Date.now(), signal: "feed" }, ...s.would_build].slice(0, 12);
    s.today.commits++;
    s.today.would_build++;
    send("commits", "would_build", "today");
  }, 12000);
  if (dry) return;
  // Move one stage of a random build a step along, every few seconds.
  setInterval(() => {
    const b = s.inflight[Math.floor(Math.random() * s.inflight.length)];
    const c = b?.cells.find((x) => ["running", "queued"].includes(x.state)) ?? b?.cells.find((x) => x.state === "waiting");
    if (!c) return;
    if (c.state === "waiting") c.state = "queued";
    else if (c.state === "queued") Object.assign(c, { state: "running", started_at: Date.now() });
    else {
      Object.assign(c, { state: Math.random() >= 0.12 ? "passed" : c.stage === "bioccheck" ? "advice" : "failed", completed_at: Date.now() });
      if (c.stage === "source") b.cells.slice(1, 6).forEach((x) => (x.state = x.stage === "macos" && b.stream === "devel" ? "none" : "queued"));
    }
    if (b.cells.every((x) => x.completed_at || x.state === "none")) {
      s.inflight = s.inflight.filter((x) => x !== b);
      s.recent = [{ ...b, state: "finished", finished_at: Date.now(), delivery: "pending", verdict: b.cells.some((x) => x.state === "failed") ? "failed" : "passed" }, ...s.recent].slice(0, 12);
      send("inflight", "recent");
    } else send("inflight");
  }, 4000);
}
