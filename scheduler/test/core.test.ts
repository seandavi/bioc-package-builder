// The scheduler on a real SQLite database, with the network and the clock replaced.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { KEEP_ROWS, PREDICTED_PER_DAY, REBUILDS_PER_COMMIT, SchedulerCore, type GithubRun } from "../src/core.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const sha = (c: string) => c.repeat(40);
const pkt = (line: string) => (line.length + 4).toString(16).padStart(4, "0") + line;

/** The outside world: git heads, feeds, GitHub and the registry, and a scheduler looking at it. */
class World {
  now = Date.UTC(2026, 11, 21, 12);
  devel: Record<string, string> = { limma: sha("a"), edgeR: sha("b") };
  release: Record<string, string> = { limma: sha("c") };
  feed: { package: string; sha: string; at?: string }[] = [{ package: "limma", sha: sha("a") }];
  runs: GithubRun[] = [];
  jobs: any[] = [];
  dispatches: any[] = [];
  /** What GitHub does with a dispatch: start a run and say so, or something worse. */
  onDispatch: (inputs: any) => Response = (inputs) => Response.json({ workflow_run_id: this.start(inputs.run_id).id });
  receipts: Record<string, string> = {};
  /** What the registry says of failed builds whose dependencies have moved, by Bioconductor version. */
  rebuilds: Record<string, any[]> = {};
  /** What the log on the branch "evidence" predicts to be broken, by Bioconductor version. */
  predicted: Record<string, any[]> = {};
  /** When the workflow that writes that log was started. */
  logs: number[] = [];
  logRefused = false;
  registryDown = false;
  /** Packages whose git answer is an HTTP error. */
  gitBroken = (_pkg: string) => false;
  gitRequests = 0;
  githubDown = false;
  /** Something that happens while this request is under way. */
  meanwhile: (url: string) => void = () => {};
  db = new DatabaseSync(":memory:");
  core: SchedulerCore;

  constructor(options: { token?: string; skipList?: string[]; statements?: string[]; now?: number } = {}) {
    for (const statement of options.statements ?? []) this.db.exec(statement);
    this.now = options.now ?? this.now;
    this.core = new SchedulerCore({
      sql: (query, ...args) => this.db.prepare(query).all(...args) as Record<string, any>[],
      fetch: async (url, init) => {
        const response = this.answer(url, init);
        this.meanwhile(url);
        return response;
      },
      now: () => this.now,
      skipList: options.skipList ?? [],
      repo: "o/builder",
      githubToken: "token" in options ? options.token : "t",
    });
  }

  start(id: string): GithubRun {
    const iso = new Date(this.now).toISOString();
    const run = { id: 1000 + this.runs.length, path: ".github/workflows/build-package.yml", event: "workflow_dispatch", head_branch: "main", run_attempt: 1, display_title: `https://git.example/x@y [${id}]`, status: "queued", conclusion: null, created_at: iso, updated_at: iso };
    this.runs.push(run);
    return run;
  }

  answer(url: string, init?: RequestInit): Response {
    if (url.endsWith("config.yaml")) return new Response('release_version: "3.24"\ndevel_version: "3.25"\n');
    if (url.endsWith("software.txt")) {
      const own = Object.keys(url.includes("/devel/") ? this.devel : this.release);
      // Enough names to be believed; they have no repository.
      return new Response([...own, ...Array.from({ length: 1000 }, (_, i) => `zz${i}`)].map((p) => `Package: ${p}\n`).join("\n"));
    }
    if (url.includes("gitlog")) {
      const items = url.includes("release") ? [{ package: "limma", sha: sha("c") }] : this.feed;
      return new Response(`<rss>${items.map((i) => `<item><title>${i.package}</title><description> msg </description><pubDate>2026-12-21 06:59:00 -0500</pubDate><guid>${i.sha}</guid></item>`).join("")}</rss>`);
    }
    if (url.startsWith("https://git.bioconductor.org/")) {
      this.gitRequests++;
      const pkg = url.split("/")[4]!;
      if (this.gitBroken(pkg)) return new Response("", { status: 503 });
      const refs = [["devel", this.devel[pkg]], ["RELEASE_3_24", this.release[pkg]]].filter(([, s]) => s);
      const body = refs.length
        ? `${refs.map(([b, s], i) => pkt(`${s} refs/heads/${b}${i ? "" : "\0agent=git"}\n`)).join("")}0000`
        : pkt(`ERR FATAL: R any packages/${pkg} nobody DENIED by fallthru\n(or you mis-spelled the reponame)\n\n`);
      return new Response(`${pkt("# service=git-upload-pack\n")}0000${body}`, { headers: { "content-type": "application/x-git-upload-pack-advertisement" } });
    }
    if (url.includes("/api/v1/rebuilds/")) return this.registryDown ? new Response("", { status: 503 }) : Response.json({ builds: this.rebuilds[url.split("/").pop()!] ?? [] });
    if (url.includes("/evidence/rebuilds/")) {
      const builds = this.predicted[url.split("/").pop()!.replace(".json", "")];
      return builds ? Response.json({ builds }) : new Response("", { status: 404 });
    }
    if (url.startsWith("https://registry.")) {
      const status = this.receipts[url.split("/").pop()!];
      return status ? Response.json({ status }) : new Response("no", { status: 404 });
    }
    if (url.endsWith("/api-impact-log.yml/dispatches")) {
      this.logs.push(this.now);
      return this.logRefused ? new Response("{}", { status: 422 }) : Response.json({});
    }
    if (url.endsWith("/dispatches")) {
      const body = JSON.parse(String(init!.body));
      this.dispatches.push(body);
      return this.onDispatch(body.inputs);
    }
    if (this.githubDown) throw new Error("connection lost");
    const query = new URL(url).searchParams;
    const page = <T>(all: T[]) => all.slice((Number(query.get("page") ?? 1) - 1) * 100, Number(query.get("page") ?? 1) * 100);
    if (url.includes("/jobs")) {
      const jobs = this.jobs.filter((j) => url.includes(`/runs/${j.run_id}/attempts/${j.run_attempt}/`));
      return Response.json({ total_count: jobs.length, jobs: page(jobs) });
    }
    if (url.includes("/workflows/")) {
      const since = Date.parse(query.get("created")!.slice(2));
      return Response.json({ workflow_runs: page(this.runs.filter((r) => Date.parse(r.created_at) >= since && r.event === query.get("event") && r.head_branch === query.get("branch")).reverse()) });
    }
    const run = this.runs.find((r) => url.endsWith(`/runs/${r.id}`));
    return run ? Response.json(run) : new Response("{}", { status: 404 });
  }

  /** Run every tick that comes due in this stretch of time. */
  async pass(time: number) {
    const end = this.now + time;
    for (let due = this.core.nextDue(); due <= end; due = this.core.nextDue()) {
      this.now = Math.max(due, this.now + 1000);
      await this.core.tick();
    }
    this.now = end;
  }
  /** GitHub reports the end of a run. */
  finish(run: GithubRun, conclusion: string, jobs: { name: string; conclusion: string; steps?: any[] }[] = []) {
    const iso = new Date(this.now).toISOString();
    Object.assign(run, { status: "completed", conclusion, updated_at: iso });
    this.jobs.push(...jobs.map((j, i) => ({ id: run.id * 100 + run.run_attempt * 50 + i, run_id: run.id, run_attempt: run.run_attempt, status: "completed", started_at: iso, completed_at: iso, ...j })));
    for (const j of this.jobs) if (j.run_id === run.id) this.core.onJob(j);
    this.core.onRun(run);
  }
  decisions(kind: string) {
    return this.core.decisions(null, 200, null).decisions.filter((d) => d.kind === kind);
  }
  /** The same database, in a Worker deployed with another skip list. */
  redeploy(skipList: string[]) {
    this.core = new SchedulerCore({ ...(this.core as any).deps, skipList });
  }
  attempts() {
    return this.db.prepare("SELECT * FROM attempts ORDER BY rowid").all() as any[];
  }
}

/** A world whose first sweep is over, in live mode. */
async function live(options?: { skipList?: string[] }) {
  const w = new World(options);
  await w.pass(HOUR);
  w.core.setSettings({ mode: "live" });
  return w;
}
const ownError = [{ name: "build / source", conclusion: "failure", steps: [{ name: "Build", conclusion: "failure" }] }];
/** What was sent, as package and the first letter of the commit. */
const sent = (w: World) => w.dispatches.map((d) => `${d.inputs.repository.split("/").pop()} ${d.inputs.ref[0]}`);
const lostRunner = [{ name: "build / source", conclusion: "failure", steps: [{ name: "Build", conclusion: null }] }];

test("first sight is a baseline; a new commit would build once, whoever finds it", async () => {
  const w = new World();
  await w.pass(HOUR);
  assert.equal(w.core.snapshot().status.last_sweep!.checked, 1002);
  assert.equal(w.core.snapshot().status.last_sweep!.missing, 1000);
  assert.deepEqual(w.core.decisions(null, 50, null).decisions, []);

  w.devel.limma = sha("d");
  w.feed.unshift({ package: "limma", sha: sha("d") });
  await w.pass(10 * MINUTE);
  const [found] = w.decisions("would-build");
  assert.deepEqual([found!.package, found!.stream, found!.sha, found!.reason, found!.signal], ["limma", "devel", sha("d"), "commit", "feed"]);

  w.devel.edgeR = sha("e"); // never in the feed
  await w.pass(9 * HOUR);
  assert.deepEqual(w.decisions("would-build").map((d) => [d.package, d.signal]), [["edgeR", "sweep"], ["limma", "feed"]]);
  assert.equal(w.dispatches.length, 0);

  const report = w.core.dryRunReport();
  assert.equal(report.would_build_duplicates, 0);
  const devel = report.commits.find((r) => r.stream === "devel")!;
  assert.deepEqual([devel.commits, devel.seen_by_both, devel.missed_by_feed], [2, 1, 1]);
});

test("the feed is a hint: git decides, and a wrong hint is looked up once", async () => {
  const w = new World();
  await w.pass(10 * MINUTE); // the next sweep starts after what is counted here
  w.feed = [{ package: "limma", sha: sha("9") }]; // e.g. an older commit with a later date
  const before = w.gitRequests;
  await w.pass(30 * MINUTE);
  assert.equal(w.gitRequests - before, 1);
  assert.equal(w.decisions("would-build").length, 0);
  assert.equal(w.core.dryRunReport().feed_named_a_commit_never_seen_as_head, 1);
});

test("a commit the sweep found first is credited when the feed catches up", async () => {
  const w = new World();
  await w.pass(HOUR);
  w.devel.edgeR = sha("e");
  await w.pass(4 * HOUR);
  w.feed.unshift({ package: "edgeR", sha: sha("f") }, { package: "edgeR", sha: sha("e") });
  await w.pass(5 * MINUTE);
  const devel = w.core.dryRunReport().commits.find((r) => r.stream === "devel")!;
  assert.deepEqual([devel.seen_by_both, devel.missed_by_feed], [1, 0]);
});

test("live: dispatches every package that is not on the skip list, with the inputs build-package.yml takes", async () => {
  const w = await live({ skipList: ["edgeR"] });
  w.devel.limma = sha("d");
  w.devel.edgeR = sha("e");
  await w.pass(4 * HOUR);
  assert.equal(w.dispatches.length, 1);
  const id = w.attempts()[0].id;
  assert.match(id, /^limma-dddddddd-[0-9a-f]{8}$/);
  assert.deepEqual(w.dispatches[0], { ref: "main", inputs: { repository: "https://git.bioconductor.org/packages/limma", ref: sha("d"), branch: "devel", run_id: id } });
  assert.deepEqual(w.decisions("would-build").map((d) => d.package), ["edgeR"]);
  assert.deepEqual(w.core.snapshot().commits.map((c: any) => [c.package, c.listed]).sort(), [["edgeR", false], ["limma", true]]);
});

test("no failure is repeated by itself, not even a machine's: a person builds it again", async () => {
  const w = await live();
  const verdicts = [];
  for (const [c, end] of [["d", ownError], ["e", lostRunner], ["f", null]] as const) {
    w.devel.limma = sha(c);
    await w.pass(4 * HOUR);
    if (end) w.finish(w.runs.at(-1)!, "failure", end);
    else w.finish(w.runs.at(-1)!, "cancelled");
    await w.pass(5 * HOUR);
    verdicts.push(w.core.snapshot().recent[0]!.verdict);
  }
  w.onDispatch = () => Response.json({ message: "Unexpected inputs" }, { status: 422 });
  w.devel.limma = sha("1");
  await w.pass(9 * HOUR);
  assert.deepEqual([...verdicts, w.core.snapshot().recent[0]!.verdict], ["failed", "infrastructure", "infrastructure", "dispatch-error"]);
  w.devel.limma = sha("e"); // back to the one a lost machine kept from being built
  await w.pass(5 * HOUR);
  assert.deepEqual(sent(w), ["limma d", "limma e", "limma f", "limma 1"]);
  assert.equal(w.attempts().length, 4, "nor is it queued");
  await w.core.buildNow("limma", "devel");
  await w.pass(MINUTE);
  assert.deepEqual([sent(w).at(-1), w.attempts().at(-1).reason], ["limma e", "manual"]);
});

test("a run that ends before its failing job is reported is judged from GitHub's job list", async () => {
  const w = await live();
  w.devel.limma = sha("d");
  await w.pass(4 * HOUR);
  const run = w.runs[0]!;
  Object.assign(run, { status: "completed", conclusion: "failure" });
  w.jobs = [{ id: 7, run_id: run.id, run_attempt: 1, status: "completed", started_at: null, completed_at: null, ...ownError[0] }];
  w.core.onRun(run); // no job event has arrived
  await w.pass(HOUR);
  assert.equal(w.attempts()[0].verdict, "failed");
  assert.equal(w.dispatches.length, 1);
});

test("a newer commit replaces a queued one, and waits for the package's current run", async () => {
  const w = await live();
  w.devel.limma = sha("d");
  await w.pass(4 * HOUR);
  w.devel.limma = sha("e");
  await w.pass(4 * HOUR);
  w.devel.limma = sha("f");
  await w.pass(4 * HOUR);
  assert.deepEqual(w.attempts().map((a) => a.state), ["running", "superseded", "queued"]);
  assert.equal(w.core.snapshot().queue[0]!.waits_for, "this package's current run");
  w.finish(w.runs[0]!, "success");
  await w.pass(2 * MINUTE);
  assert.deepEqual(w.dispatches.map((d) => d.inputs.ref), [sha("d"), sha("f")]);
});

test("never more active runs than the setting; paused holds all but manual builds; dry-run holds everything", async () => {
  const w = await live();
  w.core.setSettings({ max_active: 1, paused: true });
  w.devel.limma = sha("d");
  w.devel.edgeR = sha("e");
  await w.pass(4 * HOUR);
  assert.equal(w.dispatches.length, 0);
  await w.core.buildNow("edgeR", "devel");
  await w.pass(MINUTE);
  assert.deepEqual(w.dispatches.map((d) => d.inputs.ref), [sha("e")]);
  w.core.setSettings({ paused: false });
  await w.pass(MINUTE);
  assert.equal(w.dispatches.length, 1);
  w.core.setSettings({ mode: "dry-run" });
  w.finish(w.runs[0]!, "success");
  await w.pass(HOUR);
  assert.equal(w.dispatches.length, 1);
  w.core.setSettings({ mode: "live" });
  await w.pass(MINUTE);
  assert.equal(w.dispatches.length, 2);
});

test("the queue: by hand first, then new commits, then what repeats a commit, on the page too", async () => {
  const w = await live();
  w.core.setSettings({ max_active: 0 });
  await w.core.bumpEpoch("release", 1); // limma
  await w.pass(MINUTE);
  w.devel.limma = sha("d");
  await w.pass(2 * HOUR); // within one sweep, without the feed
  await w.core.buildNow("edgeR", "devel");
  assert.deepEqual((w.core.snapshot() as any).queue.map((a: any) => a.reason), ["manual", "commit", "epoch"]);
  w.core.setSettings({ max_active: 3 });
  await w.pass(MINUTE);
  assert.deepEqual(sent(w), ["edgeR b", "limma d", "limma c"]);
});

test("an unanswered dispatch that did start is adopted, not repeated", async () => {
  const w = await live();
  w.onDispatch = (inputs) => {
    w.start(inputs.run_id); // it started, but the answer got lost
    throw new DOMException("timed out", "TimeoutError");
  };
  w.devel.limma = sha("d");
  await w.pass(4 * HOUR);
  assert.equal(w.dispatches.length, 1);
  assert.deepEqual([w.attempts()[0].state, w.attempts()[0].run_id], ["running", 1000]);
});

test("a refused credential keeps the queue and backs off; a refused build is a dispatch error", async () => {
  const w = await live();
  w.onDispatch = () => Response.json({ message: "Bad credentials" }, { status: 401 });
  w.devel.limma = sha("d");
  await w.pass(4 * HOUR);
  assert.equal(w.attempts().length, 1);
  assert.equal(w.attempts()[0].state, "queued");
  assert.match(w.core.snapshot().status.alerts.join(), /Bad credentials/);
  const tries = w.dispatches.length;
  w.onDispatch = () => Response.json({ message: "Unexpected inputs" }, { status: 422 });
  await w.pass(HOUR);
  assert.equal(w.dispatches.length - tries, 1);
  assert.deepEqual(w.attempts().map((a) => a.verdict), ["dispatch-error"]);
});

test("webhooks: repeated and out-of-order events, a job before its run, and a re-run", async () => {
  const w = await live();
  w.onDispatch = (inputs) => { w.start(inputs.run_id); return new Response(null, { status: 204 }); };
  w.devel.limma = sha("d");
  for (let i = 0; !w.dispatches.length && i < 300; i++) await w.pass(MINUTE);
  const run = w.runs[0]!;
  const job = { id: 5, run_id: run.id, run_attempt: 1, name: "build / source", status: "in_progress", conclusion: null, started_at: new Date(w.now).toISOString(), completed_at: null };
  w.core.onJob(job); // before anything has said which run is ours
  w.core.onRun({ ...run, status: "in_progress" });
  const cell = () => w.core.snapshot().inflight[0]!.cells[0]!.state;
  assert.equal(cell(), "running");
  w.core.onJob({ ...job, status: "queued" });
  assert.equal(cell(), "running");
  w.core.onRun({ ...run, status: "completed", conclusion: "success" });
  w.core.onRun({ ...run, status: "in_progress" });
  w.core.onRun({ ...run, status: "completed", conclusion: "success" });
  assert.equal(w.attempts()[0].state, "finished");
  w.core.onRun({ ...run, run_attempt: 2, status: "queued" });
  assert.deepEqual([w.attempts()[0].state, w.attempts()[0].run_attempt, w.attempts()[0].verdict], ["running", 2, null]);
  w.core.onRun({ ...run, id: 77, display_title: "x@y [someone-elses]", status: "completed" });
  assert.equal(w.attempts().length, 1);
});

test("when a job was queued: the earliest time known stays, in any order of events", async () => {
  const w = await live();
  w.devel.limma = sha("d");
  await w.pass(4 * HOUR);
  const run = w.runs[0]!;
  const t = w.now;
  const iso = (minutes: number) => new Date(t + minutes * MINUTE).toISOString();
  const job = (id: number, over: object) => ({ id, run_id: run.id, run_attempt: 1, name: `build / macos-${id}`, conclusion: null, completed_at: null, created_at: iso(0), started_at: iso(0), status: "queued", ...over });
  const started = { status: "in_progress", started_at: iso(23) };
  const done = { ...started, status: "completed", conclusion: "success", completed_at: iso(30) };
  const queued = () => w.db.prepare("SELECT queued_at FROM jobs ORDER BY job_id").all().map((r) => r.queued_at);
  w.core.onJob(job(1, {})); // in order
  w.core.onJob(job(1, started));
  w.core.onJob(job(2, started)); // out of order
  w.core.onJob(job(2, {}));
  w.core.onJob(job(3, {})); // the later one does not say, or says later
  w.core.onJob(job(3, { ...started, created_at: undefined }));
  w.core.onJob(job(4, {}));
  w.core.onJob(job(4, { ...started, created_at: iso(5) }));
  w.core.onJob(job(5, { ...started, created_at: undefined })); // the first one does not say
  assert.deepEqual(queued(), [t, t, t, t, null]);
  assert.equal(w.core.snapshot().inflight[0]!.cells.find((c) => c.stage === "macos")!.waited, 23 * MINUTE);

  // The full list at the end, from the REST API: it has a job no event was seen of, and adds what was missing.
  w.jobs = [1, 2, 3, 4, 5, 6].map((id) => job(id, id === 1 ? { ...done, created_at: undefined } : done));
  w.core.onRun({ ...run, status: "completed", conclusion: "success" });
  await w.pass(5 * MINUTE);
  assert.equal(w.attempts()[0].verdict, "passed");
  assert.deepEqual(queued(), [t, t, t, t, t, t]);
});

test("missed webhooks: a silent run is looked up", async () => {
  const w = await live();
  w.devel.limma = sha("d");
  await w.pass(4 * HOUR);
  Object.assign(w.runs[0]!, { status: "completed", conclusion: "success" });
  await w.pass(15 * MINUTE);
  assert.deepEqual([w.attempts()[0].state, w.attempts()[0].verdict], ["finished", "passed"]);
});

test("a run deleted on GitHub gives its slot back", async () => {
  const w = await live();
  w.devel.limma = sha("d");
  await w.pass(4 * HOUR);
  w.runs = [];
  await w.pass(15 * MINUTE);
  assert.deepEqual([w.attempts()[0].state, w.attempts()[0].detail], ["finished", "the run was deleted on GitHub"]);
  await w.pass(HOUR);
  assert.equal(w.dispatches.length, 1);
});

test("a feed problem stays on show until the feed is read again", async () => {
  const w = new World();
  await w.pass(HOUR);
  const answer = w.answer.bind(w);
  w.answer = (url, init) => (url.includes("gitlog.xml") ? new Response("", { status: 500 }) : answer(url, init));
  await w.pass(6 * MINUTE);
  await w.core.tick(); // nothing due
  assert.match(w.core.snapshot().status.alerts.join(), /the devel feed answered 500/);
  w.answer = answer;
  await w.pass(6 * MINUTE);
  assert.deepEqual(w.core.snapshot().status.alerts, []);
});

test("delivery: pending, then undelivered after the grace period, then delivered", async () => {
  const w = await live();
  w.devel.limma = sha("d");
  await w.pass(4 * HOUR);
  w.finish(w.runs[0]!, "success");
  await w.pass(5 * MINUTE);
  assert.equal(w.attempts()[0].delivery, "pending");
  await w.pass(HOUR);
  assert.equal(w.attempts()[0].delivery, "undelivered");
  w.receipts["1000-1"] = "stored";
  await w.pass(HOUR);
  assert.deepEqual([w.attempts()[0].delivery, w.attempts()[0].next_check], ["delivered", null]);
});

test("epoch: every package of the stream is wanted again, once", async () => {
  const w = await live();
  await assert.rejects(async () => w.core.bumpEpoch("devel"), /starts 2 builds.*"confirm": 2/);
  await assert.rejects(async () => w.core.bumpEpoch("devel", 3), /starts 2 builds/);
  assert.equal(w.core.settings.epoch.devel, 1);
  await w.core.bumpEpoch("devel", 2);
  await w.pass(5 * HOUR);
  assert.deepEqual(w.dispatches.map((d) => [d.inputs.ref, d.inputs.branch]), [[sha("b"), "devel"], [sha("a"), "devel"]]);
  assert.deepEqual(w.attempts().map((a) => [a.reason, a.epoch]), [["epoch", 2], ["epoch", 2]]);
});

test("manual: the same commit builds again; packages on the skip list or not in the manifest are refused; dry run only records", async () => {
  const w = await live({ skipList: ["edgeR"] });
  await w.core.buildNow("limma", "devel");
  await w.pass(MINUTE);
  assert.deepEqual(w.dispatches.map((d) => d.inputs.ref), [sha("a")]);
  assert.throws(() => w.core.buildNow("edgeR", "devel"), /skip-list/);
  assert.throws(() => w.core.buildNow("notInTheManifest", "devel"), /manifest/);
  w.core.setSettings({ mode: "dry-run" });
  assert.equal((await w.core.buildNow("limma", "release")).id, null);
  await w.pass(HOUR);
  assert.equal(w.dispatches.length, 1);
});

test("live needs a token, and settings are checked", () => {
  const w = new World({ token: undefined as unknown as string });
  assert.throws(() => w.core.setSettings({ mode: "live" }), /GITHUB_DISPATCH_TOKEN/);
  assert.throws(() => w.core.setSettings({ mode: "on" }), /dry-run/);
  assert.throws(() => w.core.setSettings({ max_active: 1000 }), /max_active/);
  assert.throws(() => w.core.setSettings({}), /nothing/);
  assert.equal(w.core.snapshot().status.mode, "dry-run");
});

test("a new release branch starts from baselines, and is only applied by a person", async () => {
  const w = await live();
  await w.core.setVersions({ release: "3.25", devel: "3.26" });
  assert.match(w.core.snapshot().status.alerts.join(), /still uses 3\.25 and 3\.26/);
  await w.pass(HOUR);
  assert.equal(w.core.branch("release"), "RELEASE_3_25");
  assert.equal(w.dispatches.length, 0);
});

test("live: a commit starts one build, and packages without a new commit start none", async () => {
  const w = new World();
  for (let i = 0; i < 50; i++) w.devel[`p${i}`] = sha("a");
  await w.pass(HOUR);
  w.core.setSettings({ mode: "live" });
  await w.pass(9 * HOUR);
  assert.equal(w.attempts().length, 0, "two sweeps and no commit");
  w.devel.p7 = sha("b");
  await w.pass(9 * HOUR);
  assert.deepEqual(sent(w), ["p7 b"]);
});

test("live: a package that leaves the manifest is no longer built", async () => {
  const w = await live();
  w.core.setSettings({ paused: true });
  w.devel.edgeR = sha("e");
  await w.pass(4 * HOUR);
  assert.equal(w.attempts()[0].state, "queued");
  delete w.devel.edgeR;
  await w.pass(5 * HOUR);
  w.core.setSettings({ paused: false });
  await w.pass(MINUTE);
  assert.deepEqual([w.attempts()[0].state, w.dispatches.length], ["superseded", 0]);
});

test("the skip list names packages, each once", async () => {
  const { default: list } = await import("../skip-list.json", { with: { type: "json" } });
  const { isPackageName } = await import("../src/sources.ts");
  assert.ok((list as string[]).every(isPackageName));
  assert.equal(new Set(list).size, list.length);
});

// ---- The dry-run report ----

test("report: a new feed entry that git confirms counts as agreement, cached comparisons apart", async () => {
  const w = new World();
  await w.pass(HOUR);
  w.devel.limma = sha("d");
  w.feed = [{ package: "limma", sha: sha("d") }, { package: "edgeR", sha: sha("b") }];
  await w.pass(5 * MINUTE);
  const agreement = () => w.core.dryRunReport().feed_agreement[0]!;
  assert.deepEqual(agreement(), { stream: "devel", new_entries_checked_with_git: 1, equal_to_git: 1, other_entries_in_last_check: 1, equal_to_stored_head: 1 });
  w.feed.unshift({ package: "edgeR", sha: sha("9") }); // not the head
  await w.pass(5 * MINUTE);
  assert.deepEqual([agreement().new_entries_checked_with_git, agreement().equal_to_git], [2, 1]);
});

test("report: a commit the feed named before it was the head is counted once it is, with both first times", async () => {
  const w = new World();
  await w.pass(HOUR);
  w.feed = [{ package: "limma", sha: sha("d") }]; // git still says "a"
  await w.pass(5 * MINUTE);
  const row = () => w.db.prepare("SELECT * FROM commits WHERE sha = ?").get(sha("d")) as any;
  const named = row().feed_at;
  assert.deepEqual([row().is_head, row().sweep_at], [0, null]);
  w.devel.limma = sha("d");
  await w.pass(9 * HOUR);
  assert.deepEqual([row().is_head, row().first_signal, row().first_at, row().feed_at], [1, "feed", named, named]);
  assert.ok(row().sweep_at > named && row().sweep_at < named + 5 * HOUR, "the first of two sweeps");
  const devel = w.core.dryRunReport().commits.find((r) => r.stream === "devel")!;
  assert.deepEqual([devel.commits, devel.seen_by_both, devel.missed_by_feed], [1, 1, 0]);
});

// ---- Git answers and the sweep ----

test("sweep: a batch that keeps failing is deferred after three tries, and what stays unread is shown", async () => {
  const w = new World();
  const bad = new Set(["edgeR", "limma", ...Array.from({ length: 1000 }, (_, i) => `zz${i}`)].sort().slice(0, 100));
  w.gitBroken = (pkg) => bad.has(pkg); // the whole first batch
  const start = w.now;
  await w.core.tick();
  assert.match(w.core.snapshot().status.alerts.join(), /failed for 100 of 100 .*503.*tries them again/);
  assert.equal(w.core.snapshot().status.sweep!.checked, 0);
  assert.equal((w.db.prepare("SELECT value FROM kv WHERE key = 'next_sweep'").get() as any).value, String(w.now + 10 * MINUTE));
  await w.pass(23 * MINUTE);
  assert.ok(w.core.snapshot().status.sweep!.checked > 0, "the sweep went on");
  assert.equal(w.core.snapshot().status.sweep!.deferred, 100);
  for (let i = 0; !w.core.snapshot().status.last_sweep && i < 60; i++) await w.pass(MINUTE);
  const last = w.core.snapshot().status.last_sweep!;
  assert.deepEqual([last.checked, last.total, last.unread], [902, 1002, 100]);
  assert.ok(w.now - start < 30 * MINUTE);
  assert.match(w.core.snapshot().status.alerts.join(), /could not read 100 of 1002 packages/);
  w.gitBroken = () => false;
  await w.pass(5 * HOUR);
  assert.deepEqual([w.core.snapshot().status.last_sweep!.unread, w.core.snapshot().status.alerts], [0, []]);
});

test("sweep: single failures are read again at the end; a server that is down does not stretch it for hours", async () => {
  const w = new World();
  let failures = 0;
  w.gitBroken = (pkg) => pkg === "edgeR" && failures++ === 0;
  await w.pass(HOUR);
  assert.deepEqual([w.core.snapshot().status.last_sweep!.checked, w.core.snapshot().status.last_sweep!.unread], [1002, 0]);
  w.gitBroken = () => true;
  const before = w.core.snapshot().status.last_sweep!.finished_at;
  await w.pass(5 * HOUR);
  const last = w.core.snapshot().status.last_sweep!;
  assert.ok(last.finished_at > before);
  assert.deepEqual([last.checked, last.unread], [0, 1002]);
});

test("sweep: new heads found in a batch that mostly fails are counted, once", async () => {
  const w = new World();
  await w.pass(HOUR);
  w.devel.edgeR = sha("e");
  w.gitBroken = (pkg) => pkg.startsWith("zz");
  for (let i = 0; !w.core.snapshot().status.sweep && i < 300; i++) await w.pass(MINUTE);
  assert.equal(w.core.snapshot().status.sweep!.checked, 0, "its first pass failed");
  w.gitBroken = () => false;
  await w.pass(HOUR);
  assert.equal(w.core.snapshot().status.last_sweep!.found, 1);
});

test("a git answer that is not an advertisement counts as unread, not as a missing repository", async () => {
  const w = new World();
  const answer = w.answer.bind(w);
  w.answer = (url, init) => (url.includes("/packages/edgeR/") ? new Response("<html>login</html>", { headers: { "content-type": "text/html" } })
    : url.includes("/packages/limma/") ? new Response(answer(url, init).body, { headers: { "content-type": "text/plain" } }) : answer(url, init));
  await w.pass(HOUR);
  const last = w.core.snapshot().status.last_sweep!;
  assert.deepEqual([last.missing, last.unread], [1000, 2]);
});

test("feed: entries git cannot confirm do not keep the others waiting, and are dropped after a few checks", async () => {
  const w = new World();
  const many = Array.from({ length: 60 }, (_, i) => `p${i}`);
  for (const p of many) w.devel[p] = sha("1");
  await w.pass(10 * MINUTE); // the next sweep starts after what is counted here
  for (const p of many) w.devel[p] = sha("2");
  w.feed = many.map((p) => ({ package: p, sha: sha("2") }));
  w.gitBroken = (pkg) => Number(pkg.slice(1)) < 50; // as many as one check looks up
  await w.pass(10 * MINUTE);
  assert.equal(w.decisions("would-build").length, 10);
  await w.pass(20 * MINUTE);
  const before = w.gitRequests;
  await w.pass(20 * MINUTE);
  assert.equal(w.gitRequests, before);
});

// ---- One automatic build per key ----

for (const mode of ["dry-run", "live"] as const) {
  test(`A, B, C, B in ${mode}: B is wanted once`, async () => {
    const w = await live();
    if (mode === "dry-run") w.core.setSettings({ mode });
    for (const c of ["d", "e", "d", "e"]) {
      w.devel.limma = sha(c);
      await w.pass(5 * HOUR);
      for (const run of w.runs) if (run.status !== "completed") w.finish(run, "failure", ownError);
      await w.pass(5 * MINUTE);
    }
    const wanted = mode === "live" ? w.dispatches.map((d) => d.inputs.ref) : w.decisions("would-build").reverse().map((d) => d.sha);
    assert.deepEqual(wanted, [sha("d"), sha("e")]);
    assert.equal(w.core.dryRunReport().would_build_duplicates, 0);
  });
}

test("a dry run does not record a commit that was built before", async () => {
  const w = await live();
  w.devel.limma = sha("d");
  await w.pass(4 * HOUR);
  w.core.setSettings({ mode: "dry-run" });
  for (const c of ["e", "d"]) {
    w.devel.limma = sha(c);
    await w.pass(5 * HOUR);
  }
  assert.deepEqual(w.decisions("would-build").map((d) => d.sha), [sha("e")]);
});

test("the key is unique in the database itself, and a manual build is the exception", async () => {
  const w = await live();
  w.devel.limma = sha("d");
  await w.pass(4 * HOUR);
  const key = w.db.prepare("SELECT * FROM build_keys WHERE sha = ? AND claim = 'auto'").get(sha("d")) as any;
  const take = w.db.prepare("INSERT INTO build_keys VALUES (?, ?, ?, ?, ?, 0)");
  assert.throws(() => take.run(key.package, key.branch, key.sha, key.epoch, "auto"), /UNIQUE/);
  w.core.setSettings({ paused: true });
  w.devel.edgeR = sha("e");
  await w.pass(4 * HOUR);
  take.run("edgeR", "devel", sha("e"), 1, "auto"); // as if it had been sent
  w.core.setSettings({ paused: false });
  await w.pass(MINUTE);
  assert.deepEqual([w.attempts()[1].state, w.dispatches.length], ["superseded", 1]);
  w.finish(w.runs[0]!, "failure", ownError);
  await w.core.buildNow("limma", "devel");
  await w.pass(5 * MINUTE);
  assert.deepEqual(w.dispatches.map((d) => d.inputs.ref), [sha("d"), sha("d")]);
});

test("a commit superseded before it started is built when the branch goes back to it", async () => {
  const w = await live();
  w.core.setSettings({ paused: true });
  for (const c of ["d", "e", "d"]) {
    w.devel.limma = sha(c);
    await w.pass(4 * HOUR);
  }
  w.core.setSettings({ paused: false });
  await w.pass(MINUTE);
  assert.deepEqual(w.attempts().map((a) => a.state), ["superseded", "superseded", "running"]);
  assert.deepEqual(w.dispatches.map((d) => d.inputs.ref), [sha("d")]);
});


// ---- Uncertain dispatches ----

/** A world with one dispatch that got no answer and shows no run, after the grace period. */
async function inReview() {
  const w = await live();
  w.onDispatch = () => new Response("bad gateway", { status: 502 });
  w.devel.limma = sha("d");
  await w.pass(4 * HOUR + 15 * MINUTE);
  w.onDispatch = (inputs) => Response.json({ workflow_run_id: w.start(inputs.run_id).id });
  return { w, id: w.attempts()[0].id as string };
}

test("an unclear dispatch goes to review: it is never sent again, and keeps its slot until a person resolves it", async () => {
  const { w, id } = await inReview();
  w.core.setSettings({ max_active: 1 });
  assert.deepEqual(w.attempts().map((a) => a.state), ["review"]);
  const [shown] = w.core.snapshot().review;
  assert.equal(shown!.id, id);
  assert.match(shown!.detail!, /no run found in 10 minutes/);
  await assert.rejects(w.core.buildNow("limma", "devel"), /resolve it first/);
  w.devel.edgeR = sha("e");
  w.feed.unshift({ package: "edgeR", sha: sha("e") });
  await w.pass(30 * HOUR);
  assert.deepEqual(sent(w), ["limma d"]);
  assert.equal(w.core.snapshot().queue[0]!.waits_for, "a free slot");
  await w.core.resolveReview(id, "close", undefined);
  await w.pass(10 * MINUTE);
  assert.deepEqual(sent(w), ["limma d", "edgeR e"]);
});

test("three unclear dispatches that did start leave no room for a fourth run", async () => {
  const w = await live();
  w.onDispatch = () => { throw new DOMException("timed out", "TimeoutError"); };
  for (const p of ["p1", "p2", "p3", "p4"]) w.devel[p] = sha("a");
  await w.pass(4 * HOUR); // baselines
  for (const p of ["p1", "p2", "p3", "p4"]) w.devel[p] = sha("b");
  w.feed = ["p1", "p2", "p3", "p4"].map((p) => ({ package: p, sha: sha("b") }));
  await w.pass(2 * HOUR);
  assert.deepEqual(w.attempts().map((a) => a.state), ["review", "review", "review", "queued"]);
  assert.equal(w.dispatches.length, 3);
  await w.core.resolveReview(w.attempts()[0].id, "close", undefined);
  await w.pass(MINUTE);
  assert.equal(w.dispatches.length, 4, "a person freed the slot");
});

test("while a package waits for review nothing newer is sent for its branch, but another branch is free", async () => {
  const w = await live();
  w.onDispatch = () => new Response("", { status: 502 });
  w.release.limma = sha("d");
  await w.pass(4 * HOUR + 15 * MINUTE);
  w.onDispatch = (inputs) => Response.json({ workflow_run_id: w.start(inputs.run_id).id });
  w.release.limma = sha("e");
  await w.pass(8 * HOUR);
  assert.deepEqual(w.attempts().map((a) => a.state), ["review", "queued"]);
  assert.match(w.core.snapshot().queue[0]!.waits_for, /a person to review/);
  // A new release: the same package, stream and commit on another branch.
  await w.core.setVersions({ release: "3.25", devel: "3.26" });
  const answer = w.answer.bind(w);
  w.answer = (url, init) => {
    if (!url.includes("/packages/limma/")) return answer(url, init);
    return new Response(`${pkt("# service=git-upload-pack\n")}0000${pkt(`${sha("d")} refs/heads/RELEASE_3_25\0agent=git\n`)}0000`, { headers: { "content-type": "application/x-git-upload-pack-advertisement" } });
  };
  await w.core.buildNow("limma", "release");
  await w.pass(MINUTE);
  assert.deepEqual(w.dispatches.map((d) => [d.inputs.ref[0], d.inputs.branch]), [["d", "RELEASE_3_24"], ["d", "RELEASE_3_25"]]);
});

test("an unclear dispatch while GitHub cannot be asked also ends in review", async () => {
  const w = await live();
  w.onDispatch = () => new Response("", { status: 502 });
  w.githubDown = true;
  w.devel.limma = sha("d");
  await w.pass(5 * HOUR);
  assert.deepEqual([w.attempts()[0].state, w.dispatches.length], ["review", 1]);
  assert.match(w.attempts()[0].detail, /connection lost/);
});

test("review: a run that shows up late is followed, whether by webhook or by search", async () => {
  for (const webhook of [true, false]) {
    const { w, id } = await inReview();
    const run = w.start(id);
    if (webhook) w.core.onRun(run);
    else await w.pass(11 * MINUTE);
    assert.deepEqual([w.attempts()[0].state, w.attempts()[0].run_id], ["running", run.id]);
    assert.equal(w.dispatches.length, 1);
  }
});

test("review: a person adopts the run or closes the build; closed is final", async () => {
  const adopt = await inReview();
  const other = adopt.w.start("limma-dddddddd-00000000");
  const run = { ...adopt.w.start(adopt.id), created_at: "2020-01-01T00:00:00Z" };
  adopt.w.runs[1] = run;
  await assert.rejects(adopt.w.core.resolveReview(adopt.id, "adopt", other.id), /is not the build-package.yml run/);
  assert.equal((await adopt.w.core.resolveReview(adopt.id, "adopt", run.id)).state, "running");

  const { w, id } = await inReview();
  assert.throws(() => w.core.resolveReview(id, "resend", undefined), /"adopt".*"close"/);
  await w.core.resolveReview(id, "close", undefined);
  assert.equal(w.core.snapshot().recent[0]!.verdict, "closed");
  await assert.rejects(w.core.resolveReview(id, "close", undefined), /not waiting for review/);
  w.core.onRun(w.start(id)); // it had started after all
  for (const c of ["e", "d"]) {
    w.devel.limma = sha(c);
    await w.pass(5 * HOUR);
    for (const r of w.runs) if (r.status !== "completed") w.finish(r, "success");
  }
  assert.deepEqual([w.attempts()[0].state, w.attempts()[0].run_id, w.attempts()[0].verdict], ["finished", null, "closed"]);
  assert.deepEqual(sent(w), ["limma d", "limma e"]);
  await w.core.buildNow("limma", "devel");
  await w.pass(MINUTE);
  assert.deepEqual(sent(w), ["limma d", "limma e", "limma d"]);
});

test("the search for a run goes past the first page and is limited to runs since the dispatch", async () => {
  const w = await live();
  w.onDispatch = (inputs) => {
    w.start(inputs.run_id);
    for (let i = 0; i < 130; i++) w.start(`other-${i}`); // newer, so the first page has only these
    throw new DOMException("timed out", "TimeoutError");
  };
  const asked: string[] = [];
  const answer = w.answer.bind(w);
  w.answer = (url, init) => (url.includes("/runs?") && asked.push(url), answer(url, init));
  w.devel.limma = sha("d");
  await w.pass(4 * HOUR);
  assert.deepEqual([w.attempts()[0].state, w.attempts()[0].run_id], ["running", 1000]);
  const since = Date.parse(new URL(asked[0]!).searchParams.get("created")!.slice(2));
  assert.ok(Math.abs(since - w.attempts()[0].dispatched_at) <= 3 * MINUTE);
});

test("only the exact workflow, dispatched on main, is adopted, and only by an attempt that waits for a run", async () => {
  const { w, id } = await inReview();
  const run = w.start(id);
  w.runs = [];
  for (const wrong of [{ path: ".github/workflows/build-package.yml.bak.yml" }, { path: ".github/workflows/build-package.yml@evil.yml" }, { event: "push" }, { head_branch: "push-job" }]) {
    w.core.onRun({ ...run, ...wrong });
    assert.equal(w.attempts()[0].state, "review", JSON.stringify(wrong));
  }
  w.core.onRun({ ...run, path: ".github/workflows/build-package.yml@refs/heads/main" });
  assert.equal(w.attempts()[0].state, "running");

  w.core.setSettings({ paused: true });
  w.devel.edgeR = sha("e");
  await w.pass(4 * HOUR);
  const queued = w.attempts().find((a) => a.package === "edgeR");
  w.core.onRun({ ...run, id: 4242, display_title: `x@y [${queued.id}]` });
  assert.equal(w.attempts().find((a) => a.package === "edgeR").state, "queued");
});

// ---- Stale work ----

test("a commit queued before a dry run is dropped when the dry run sees a newer one", async () => {
  const w = await live();
  w.core.setSettings({ paused: true });
  w.devel.limma = sha("d");
  await w.pass(4 * HOUR);
  w.core.setSettings({ mode: "dry-run", paused: false });
  w.devel.limma = sha("e");
  await w.pass(4 * HOUR);
  w.core.setSettings({ mode: "live" });
  await w.pass(HOUR);
  assert.deepEqual([w.attempts()[0].state, w.dispatches.length], ["superseded", 0]);
});

test("a release roll drops what is queued for the old branch", async () => {
  const w = await live();
  w.release.limma = sha("d");
  w.release.edgeR = sha("1");
  await w.pass(4 * HOUR); // limma runs
  w.core.setSettings({ max_active: 0 });
  w.release.edgeR = sha("2");
  await w.pass(4 * HOUR);
  assert.deepEqual(w.attempts().map((a) => a.state), ["running", "queued"]);
  await w.core.setVersions({ release: "3.25", devel: "3.26" });
  assert.equal(w.attempts()[1].state, "superseded");
  w.core.setSettings({ max_active: 3 });
  w.finish(w.runs[0]!, "failure", lostRunner);
  await w.pass(HOUR);
  assert.deepEqual([w.attempts().length, w.dispatches.length], [2, 1]);
  assert.equal(w.db.prepare("SELECT count(*) AS n FROM heads WHERE branch = 'RELEASE_3_24'").get()!.n, 0);
});

test("just before the request, a queued build is checked against branch, epoch, manifest and the stored head", async () => {
  const breaks: Record<string, string> = {
    "the branch is now at": `UPDATE heads SET sha = '${sha("9")}' WHERE package = 'limma'`,
    "the epoch is now 7": `INSERT OR REPLACE INTO kv SELECT 'settings', json_set(value, '$.epoch.devel', 7) FROM kv WHERE key = 'settings'`,
    "the devel branch is now devel": "UPDATE attempts SET branch = 'old'",
    "on the skip list, or no longer in the manifest": "UPDATE attempts SET package = 'gone'",
  };
  for (const [why, sql] of Object.entries(breaks)) {
    const w = await live();
    w.core.setSettings({ paused: true });
    w.devel.limma = sha("d");
    await w.pass(4 * HOUR);
    w.db.exec(sql);
    w.core.setSettings({ paused: false });
    await w.core.tick();
    assert.deepEqual([w.attempts()[0].state, w.dispatches.length], ["superseded", 0], why);
    assert.ok(w.decisions("superseded")[0]!.detail.startsWith(why), w.decisions("superseded")[0]!.detail);
  }
});

/** limma d is queued and about to be sent; git has not been asked about it since it was found. */
async function aboutToSend() {
  const w = await live();
  w.core.setSettings({ paused: true });
  w.devel.limma = sha("d");
  await w.pass(4 * HOUR);
  w.core.setSettings({ paused: false });
  return w;
}

test("git is asked for the head just before the request: a newer commit goes instead", async () => {
  const w = await aboutToSend();
  w.devel.limma = sha("e"); // no feed or sweep has seen it
  await w.core.tick();
  assert.deepEqual(sent(w), ["limma e"]);
  assert.deepEqual(w.attempts().map((a) => a.state), ["superseded", "running"]);
  assert.equal(w.core.snapshot().commits[0]!.first_signal, "dispatch");
  assert.ok(w.core.dryRunReport().commits.every((r) => r.commits === 1), "it does not count for the feed or the sweep");
});

test("nothing is sent while git does not show the branch, and the others do not wait for it", async () => {
  for (const [name, broken] of Object.entries({
    absent: (w: World) => { delete w.devel.limma; w.release.limma = sha("c"); },
    error: (w: World) => { w.gitBroken = (pkg) => pkg === "limma"; },
  })) {
    const w = await aboutToSend();
    broken(w);
    const before = w.gitRequests;
    await w.pass(MINUTE);
    assert.deepEqual([w.attempts()[0].state, w.dispatches.length, w.gitRequests - before], ["queued", 0, 1], name);
    assert.equal(w.core.snapshot().queue[0]!.waits_for, "git to show its branch");
    await w.core.buildNow("edgeR", "devel");
    await w.pass(MINUTE);
    assert.deepEqual(sent(w), ["edgeR b"], name);
    w.devel.limma = sha("d");
    w.gitBroken = () => false;
    await w.pass(5 * MINUTE);
    assert.deepEqual(sent(w), ["edgeR b", "limma d"], name);
  }
});

test("what changes while git is asked still counts: mode, pause, slots", async () => {
  for (const change of [{ mode: "dry-run" }, { paused: true }, { max_active: 0 }]) {
    const w = await aboutToSend();
    w.meanwhile = (url) => { if (url.includes("/packages/limma/")) w.core.setSettings(change); };
    await w.core.tick();
    assert.deepEqual([w.attempts()[0].state, w.dispatches.length], ["queued", 0], JSON.stringify(change));
  }
  // A person re-runs an earlier build on GitHub at that moment, which takes the only slot.
  const w = await live();
  w.core.setSettings({ max_active: 1 });
  await w.core.buildNow("edgeR", "devel");
  await w.pass(MINUTE);
  w.finish(w.runs[0]!, "success");
  await w.pass(5 * MINUTE);
  await w.core.buildNow("limma", "devel");
  w.meanwhile = (url) => { if (url.includes("/packages/limma/")) w.core.onRun({ ...w.runs[0]!, run_attempt: 2, status: "queued" }); };
  await w.core.tick();
  assert.deepEqual(sent(w), ["edgeR b"]);
});

test("a branch that moves at every look is asked about once a tick, and what git answered is sent", async () => {
  const w = await aboutToSend();
  let asked = 0;
  w.devel.limma = sha("e");
  w.meanwhile = (url) => { if (url.includes("/packages/limma/")) w.devel.limma = sha(++asked % 2 ? "d" : "e"); };
  await w.core.tick();
  assert.deepEqual([asked, sent(w)], [1, ["limma e"]]);
});

test("a deploy that puts a package on the skip list drops what is queued for it, also while paused", async () => {
  const w = await aboutToSend();
  w.core.setSettings({ paused: true });
  w.redeploy(["limma"]);
  assert.equal(w.attempts()[0].state, "superseded");
  w.redeploy([]); // back again
  w.core.setSettings({ paused: false });
  await w.pass(5 * HOUR);
  assert.equal(w.dispatches.length, 0);
});

test("a manual request moves the queued automatic build to the front and replaces nothing", async () => {
  const w = await live();
  w.core.setSettings({ max_active: 0 });
  w.devel.edgeR = sha("e");
  w.devel.limma = sha("d");
  await w.pass(4 * HOUR);
  const auto = w.attempts().find((a) => a.package === "limma");
  assert.equal((await w.core.buildNow("limma", "devel")).id, auto.id);
  assert.deepEqual(w.attempts().map((a) => a.state), ["queued", "queued"]);
  w.core.setSettings({ max_active: 1 });
  await w.pass(MINUTE);
  assert.deepEqual(w.dispatches.map((d) => d.inputs.run_id), [auto.id]);
});

test("a manual build that has not started follows the branch to a newer commit", async () => {
  const w = await live();
  w.core.setSettings({ paused: true, max_active: 0 });
  await w.core.buildNow("limma", "devel");
  w.devel.limma = sha("d");
  await w.pass(4 * HOUR);
  w.core.setSettings({ max_active: 1 }); // still paused: only manual builds start
  await w.pass(MINUTE);
  assert.deepEqual(w.dispatches.map((d) => d.inputs.ref), [sha("d")]);
});

// ---- Settling ----

test("a lost job reported first does not hide a package failure whose event is missing", async () => {
  const w = await live();
  w.devel.limma = sha("d");
  await w.pass(4 * HOUR);
  const run = w.runs[0]!;
  const iso = new Date(w.now).toISOString();
  const job = (id: number, name: string, steps: any[]) => ({ id, run_id: run.id, run_attempt: 1, name, status: "completed", conclusion: "failure", started_at: iso, completed_at: iso, steps });
  const lost = job(1, "build / windows-devel-x86_64", []);
  w.jobs = [lost, job(2, "build / linux-devel-x86_64", [{ name: "R CMD check", conclusion: "failure" }])];
  w.core.onJob(lost); // the only event that arrives
  Object.assign(run, { status: "completed", conclusion: "failure" });
  w.core.onRun(run);
  assert.equal(w.attempts()[0].verdict, null);
  await w.pass(HOUR);
  assert.deepEqual([w.attempts()[0].verdict, w.dispatches.length], ["failed", 1]);
});

test("no verdict until GitHub lists every job once; the slot is free and the receipt is looked for meanwhile", async () => {
  const w = await live();
  w.core.setSettings({ max_active: 1 });
  w.devel.limma = sha("d");
  await w.pass(4 * HOUR);
  const run = w.runs[0]!;
  Object.assign(run, { status: "completed", conclusion: "failure", updated_at: new Date(w.now).toISOString() }); // and no webhook says so
  const page = Array.from({ length: 100 }, (_, i) => ({ id: i, run_id: run.id, run_attempt: 1, name: "build / source", status: "completed", conclusion: "success", started_at: null, completed_at: null }));
  let list = () => new Response("", { status: 500 });
  const answer = w.answer.bind(w);
  w.answer = (url, init) => (url.includes("/jobs") ? list() : answer(url, init));
  await w.core.buildNow("edgeR", "devel");
  await w.pass(15 * MINUTE);
  assert.deepEqual([w.attempts()[0].state, w.attempts()[0].verdict], ["finished", null]);
  assert.deepEqual(sent(w), ["limma d", "edgeR b"], "the slot was given to the next");
  list = () => Response.json({ total_count: 101, jobs: page }); // the same page over and over
  w.receipts["1000-1"] = "stored";
  await w.pass(3 * HOUR);
  assert.deepEqual([w.attempts()[0].verdict, w.attempts()[0].delivery], [null, "delivered"]);
  list = () => Response.json({ total_count: 100, jobs: page });
  await w.pass(11 * MINUTE);
  assert.deepEqual([w.attempts()[0].verdict, w.attempts()[0].next_check], ["failed", null]);
});

test("after a day without its jobs a run's result is unknown, and its receipt is still looked for", async () => {
  const w = await live();
  w.devel.limma = sha("d");
  await w.pass(4 * HOUR);
  w.finish(w.runs[0]!, "failure", lostRunner);
  const answer = w.answer.bind(w);
  w.answer = (url, init) => (url.includes("/jobs") ? Response.json({ total_count: 12, jobs: [] }) : answer(url, init));
  await w.pass(23 * HOUR);
  assert.equal(w.attempts()[0].verdict, null);
  await w.pass(2 * HOUR);
  assert.deepEqual([w.attempts()[0].verdict, w.attempts()[0].delivery, w.dispatches.length], ["unknown", "undelivered", 1]);
  assert.match(w.decisions("finished")[0]!.detail, /^unknown: .*incomplete/);
  w.receipts["1000-1"] = "stored";
  await w.pass(2 * HOUR);
  assert.deepEqual([w.attempts()[0].verdict, w.attempts()[0].delivery], ["unknown", "delivered"]);
});

test("a slow GitHub is given up on within the tick, and builds are sent all the same", async () => {
  const list = Array.from({ length: 10 }, (_, i) => `p${i}`);
  const w = await live();
  for (const p of list) w.db.exec(`INSERT INTO packages VALUES ('${p}', 1, 0)`);
  w.core.setSettings({ max_active: 11 });
  for (const p of list) {
    w.devel[p] = sha("1");
    await w.core.buildNow(p, "devel");
  }
  await w.pass(MINUTE);
  assert.equal(w.dispatches.length, 10);
  await w.pass(9 * MINUTE);
  await w.core.buildNow("limma", "devel");
  w.now += 2 * MINUTE; // all are due for a question
  let asked = 0;
  w.githubDown = true;
  const answer = w.answer.bind(w);
  w.answer = (url, init) => {
    if (/\/runs\/\d+$/.test(url)) {
      asked++;
      w.now += 20_000; // until it times out
    }
    return answer(url, init);
  };
  await w.core.tick();
  assert.equal(asked, 3);
  assert.equal(sent(w).at(-1), "limma a");
});

test("GitHub's Retry-After and rate-limit headers stop all requests to it until then", async () => {
  for (const [limit, wait] of [
    [() => new Response("{}", { status: 403, headers: { "retry-after": "1800" } }), 30],
    [(w: World) => Response.json({ workflow_runs: [] }, { headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(w.now / 1000 + 45 * 60) } }), 45],
  ] as [(w: World) => Response, number][]) {
    const w = await live();
    w.devel.limma = sha("d");
    await w.pass(4 * HOUR);
    const answer = w.answer.bind(w);
    const asked: number[] = [];
    w.answer = (url, init) => {
      if (!url.startsWith("https://api.github.com/repos/o/builder/actions/")) return answer(url, init);
      asked.push(w.now);
      return asked.length === 1 ? limit(w) : answer(url, init);
    };
    for (let i = 0; !asked.length && i < 30; i++) await w.pass(MINUTE);
    await w.core.buildNow("edgeR", "devel");
    await w.pass(2 * HOUR);
    assert.match(w.decisions("queued")[0]!.package, /edgeR/);
    assert.ok(asked[1]! - asked[0]! >= wait * MINUTE && asked[1]! - asked[0]! < (wait + 2) * MINUTE, `${(asked[1]! - asked[0]!) / MINUTE} minutes`);
    assert.deepEqual(sent(w), ["limma d", "edgeR b"]);
  }
});

test("a run that is re-run on GitHub updates its build and touches nothing else", async () => {
  const w = await live();
  w.devel.limma = sha("d");
  await w.pass(4 * HOUR);
  const run = w.runs[0]!;
  w.finish(run, "failure", lostRunner);
  await w.pass(5 * MINUTE);
  w.core.setSettings({ paused: true });
  w.devel.limma = sha("e");
  await w.pass(4 * HOUR);
  const queued = w.attempts()[1];
  w.finish(Object.assign(run, { run_attempt: 2 }), "success"); // only its end is reported
  await w.pass(5 * MINUTE);
  assert.deepEqual([w.attempts()[0].run_attempt, w.attempts()[0].verdict], [2, "passed"]);
  assert.deepEqual([w.attempts()[1], w.attempts().length], [queued, 2]);
});

test("a re-run is judged by its own attempt", async () => {
  const w = await live();
  w.devel.limma = sha("d");
  await w.pass(4 * HOUR);
  const run = w.runs[0]!;
  w.finish(run, "failure", ownError);
  await w.pass(5 * MINUTE);
  w.core.onRun(Object.assign(run, { run_attempt: 2, status: "in_progress", conclusion: null }));
  w.finish(run, "failure", [{ name: "build / linux-devel-x86_64", conclusion: "failure", steps: [] }]);
  await w.pass(5 * MINUTE);
  assert.equal(w.attempts()[0].verdict, "infrastructure");
  assert.equal(w.dispatches.length, 1);
});

test("a run whose only failure is BiocCheck has passed (real jobs of run 50939841189)", async () => {
  const w = await live();
  w.devel.limma = sha("d");
  await w.pass(4 * HOUR);
  const { default: real } = await import("./fixtures/jobs.json", { with: { type: "json" } });
  w.finish(w.runs[0]!, "failure", (real as any[]).filter((j) => j.run_id === 50939841189).map(({ id, run_id, run_attempt, ...j }) => j));
  await w.pass(5 * MINUTE);
  const [done] = w.core.snapshot().recent;
  assert.equal(done!.verdict, "passed");
  assert.deepEqual(done!.cells.map((c) => [c.stage, c.state, c.verdict]), [
    ["source", "passed", "OK"], ["linux-x86_64", "passed", "OK"], ["linux-arm64", "passed", "OK"], ["windows", "passed", "OK"],
    ["macos", "passed", "OK"], ["bioccheck", "advice", "ERROR"], ["container", "passed", "OK"]]);
  assert.equal(w.dispatches.length, 1);
});

// ---- Resilience and storage ----

test("a dashboard that cannot be drawn does not stop the scheduler", async () => {
  const w = new World();
  (w.core as any).deps.changed = () => { throw new Error("no"); };
  const quiet = console.error;
  console.error = () => {};
  try {
    await w.pass(HOUR);
  } finally {
    console.error = quiet;
  }
  assert.equal(w.core.snapshot().status.last_sweep!.checked, 1002);
});

test("history is bounded by age and count; the keys that prevent repeated builds stay, whatever their branch and epoch", async () => {
  const w = await live();
  w.devel.limma = sha("d");
  await w.pass(4 * HOUR);
  w.finish(w.runs[0]!, "failure", ownError);
  await w.pass(5 * MINUTE);
  w.db.exec("BEGIN");
  w.db.prepare("UPDATE attempts SET dispatched_at = ? WHERE package = 'limma'").run(w.now - 9 * 24 * HOUR); // what was sent lately stays
  const attempt = w.db.prepare("INSERT INTO attempts (id, package, stream, branch, sha, epoch, reason, state, queued_at) VALUES (?, 'x', 'devel', 'devel', 'x', 1, 'commit', 'superseded', ?)");
  for (let i = 0; i < KEEP_ROWS.attempts + 10; i++) attempt.run(`x${i}`, w.now + i);
  const job = w.db.prepare("INSERT INTO jobs VALUES (?, 5, 1, 'test', 'completed', 'success', 0, 0, 0, NULL, ?, NULL)");
  for (let i = 0; i < KEEP_ROWS.jobs + 10; i++) job.run(i, w.now + i);
  const decision = w.db.prepare("INSERT INTO decisions (at, kind) VALUES (?, 'old')");
  for (let i = 0; i < KEEP_ROWS.decisions + 10; i++) decision.run(w.now + i);
  w.db.prepare("INSERT INTO commits (package, stream, branch, sha, first_signal, first_at, is_head) VALUES ('x', 'devel', 'devel', 'x', 'feed', ?, 1)").run(w.now - 366 * 24 * HOUR);
  w.db.exec("INSERT INTO build_keys VALUES ('limma', 'RELEASE_3_20', 'x', 1, 'auto', 0), ('limma', 'devel', 'x', 0, 'auto', 0)");
  w.db.exec("COMMIT");
  await w.pass(24 * HOUR);
  const count = (from: string) => w.db.prepare(`SELECT count(*) AS n FROM ${from}`).get()!.n as number;
  assert.equal(count("attempts"), KEEP_ROWS.attempts);
  assert.equal(count("jobs WHERE run_id = 5"), KEEP_ROWS.jobs);
  assert.ok(count("decisions") <= KEEP_ROWS.decisions + 5);
  assert.equal(count("commits WHERE package = 'x'"), 0);
  assert.equal(count("attempts WHERE package = 'limma'"), 0, "its row is gone");
  assert.equal(count(`build_keys WHERE sha = '${sha("d")}'`), 1);
  assert.equal(count("build_keys WHERE sha = 'x'"), 2);
  for (const c of ["e", "d"]) {
    w.devel.limma = sha(c);
    await w.pass(5 * HOUR);
    for (const run of w.runs) if (run.status !== "completed") w.finish(run, "success");
  }
  assert.deepEqual(w.dispatches.map((d) => d.inputs.ref), [sha("d"), sha("e")]);
});

// ---- Coming from an earlier version ----

/** A database made by the code of commit b7e297b (its own tests' World, after a dry run and a live phase), and its feed report. */
const old = JSON.parse(readFileSync(new URL("fixtures/database-b7e297b.json", import.meta.url), "utf8")) as { now: number; report: any; statements: string[] };

test("a database of the first version goes on with its data, and no build is lost or repeated", async () => {
  const w = new World({ statements: old.statements, now: old.now });
  const table = (name: string, db = w.db) => db.prepare(`SELECT * FROM ${name}`).all();
  const before = new DatabaseSync(":memory:");
  for (const statement of old.statements) before.exec(statement);
  for (const name of ["heads", "commits", "packages"]) assert.deepEqual(table(name), table(name, before), name);
  assert.deepEqual(table("jobs").map((j) => ({ ...j })), table("jobs", before).map((j) => ({ ...j, queued_at: null })));
  assert.deepEqual(JSON.parse(JSON.stringify(w.core.dryRunReport())), old.report);
  const of = (pkg: string) => w.attempts().filter((a) => a.package === pkg).map((a) => [a.sha[0], a.reason, a.state]);
  assert.deepEqual(of("IRanges"), [["6", "commit", "finished"], ["6", "retry", "superseded"]]);
  assert.deepEqual(w.core.snapshot().queue.map((q) => q.package), ["limma", "edgeR"]);

  const rows = () => [table("attempts"), table("build_keys"), table("kv")];
  const once = rows();
  w.redeploy([]);
  assert.deepEqual(rows(), once, "a second start changes nothing");

  // The world as it was: the running build ends, and the queue goes out, each once.
  Object.assign(w.devel, { limma: sha("7"), edgeR: sha("9"), DESeq2: sha("3"), Biobase: sha("4"), S4Vectors: sha("5"), IRanges: sha("6") });
  const running = w.start(w.attempts().find((a) => a.package === "S4Vectors").id);
  running.id = 1001;
  w.finish(running, "success");
  w.core.setSettings({ paused: false });
  await w.pass(9 * HOUR);
  assert.deepEqual(sent(w), ["limma 7", "edgeR 9"]);
  assert.deepEqual(of("Biobase"), [["4", "commit", "review"]]);
  assert.equal(w.core.snapshot().status.last_sweep!.unread, 0, "the sweep that was under way was finished");
});

test("a database of version 2 gets jobs.queued_at and keeps its jobs", () => {
  // Version 2 had the tables of today without that column.
  const w = new World({ statements: old.statements, now: old.now });
  w.db.exec("ALTER TABLE jobs DROP COLUMN queued_at; UPDATE kv SET value = '2' WHERE key = 'schema'");
  const dump = () => ["attempts", "build_keys", "commits", "decisions", "heads", "jobs", "packages"].map((t) => w.db.prepare(`SELECT * FROM ${t}`).all().map((row) => ({ ...row })));
  const before = dump();
  assert.equal(before[5]!.length, 2);
  before[5] = before[5]!.map((j) => ({ ...j, queued_at: null }));
  for (const start of ["first", "second"]) {
    w.redeploy([]);
    assert.deepEqual(dump(), before, `${start} start`);
    assert.equal(w.db.prepare("SELECT value FROM kv WHERE key = 'schema'").get()!.value, "3");
  }
  const at = new Date(w.now).toISOString();
  w.core.onJob({ id: 9, run_id: 1, run_attempt: 1, name: "build / source", status: "queued", conclusion: null, created_at: at, started_at: at, completed_at: null });
  assert.equal(w.db.prepare("SELECT queued_at FROM jobs WHERE job_id = 9").get()!.queued_at, w.now);
});

test("a failed build is started again when the registry says a dependency has a new version, once after each failure", async () => {
  const w = await live();
  const named = (run: GithubRun, commit = w.devel.limma) => ({ package: "limma", commit, build_id: `${run.id}-${run.run_attempt}`, because: [{ package: "S4Arrays", version: "1.15.6" }] });
  w.devel.limma = sha("d");
  await w.core.buildNow("limma", "devel");
  await w.pass(MINUTE);
  const first = w.runs.at(-1)!;
  w.rebuilds["3.25"] = [named(first)];
  await w.pass(10 * MINUTE);
  assert.equal(w.runs.length, 1, "not while it runs");
  w.finish(first, "failure", ownError);
  await w.pass(10 * MINUTE);
  assert.deepEqual(sent(w), ["limma d", "limma d"]);
  assert.equal(w.attempts().at(-1).reason, "dependency");
  assert.match(w.decisions("queued")[0]!.detail, /: S4Arrays 1\.15\.6$/);

  // The list still names the run before; then the new one fails too, and is not named.
  const second = w.runs.at(-1)!;
  w.finish(second, "failure", ownError);
  await w.pass(HOUR);
  assert.equal(w.runs.length, 2);

  // Every run named after it failed: up to the bound.
  for (let i = 0; i < 10; i++) {
    const last = w.runs.at(-1)!;
    if (last.status !== "completed") w.finish(last, "failure", ownError);
    w.rebuilds["3.25"] = [named(last)];
    await w.pass(20 * MINUTE);
  }
  assert.equal(w.runs.length, 1 + REBUILDS_PER_COMMIT);

  // A new commit counts afresh; one that is no longer the head is left alone.
  w.devel.limma = sha("e");
  await w.pass(5 * HOUR);
  const fresh = w.runs.at(-1)!;
  w.finish(fresh, "failure", ownError);
  w.rebuilds["3.25"] = [named(fresh, sha("d"))];
  await w.pass(20 * MINUTE);
  assert.equal(w.runs.at(-1), fresh);
  w.rebuilds["3.25"] = [named(fresh)];
  await w.pass(20 * MINUTE);
  assert.notEqual(w.runs.at(-1), fresh);
});

test("a new BiocStyle alone starts no rebuild, and does not stand in the way of one for another dependency", async () => {
  const w = await live();
  w.devel.limma = sha("d");
  await w.core.buildNow("limma", "devel");
  await w.pass(MINUTE);
  const failed = w.runs.at(-1)!;
  w.finish(failed, "failure", ownError);
  const named = (...because: string[]) => [{ package: "limma", commit: sha("d"), build_id: `${failed.id}-1`, because: because.map((p) => ({ package: p, version: "2.0" })) }];
  w.rebuilds["3.25"] = named("BiocStyle");
  await w.pass(HOUR);
  assert.equal(w.runs.length, 1);
  w.rebuilds["3.25"] = named("BiocStyle", "S4Arrays");
  await w.pass(10 * MINUTE);
  assert.deepEqual(sent(w), ["limma d", "limma d"]);
});

test("no rebuild of what passed, of a machine failure or in a dry run; a registry that is down stops nothing else", async () => {
  const w = await live();
  await w.core.buildNow("limma", "devel");
  await w.core.buildNow("edgeR", "devel");
  await w.pass(MINUTE);
  const [passed, lost] = w.runs as [GithubRun, GithubRun];
  w.finish(passed, "success");
  w.finish(lost, "cancelled", [{ name: "build / source", conclusion: "cancelled" }]);
  w.rebuilds["3.25"] = [["limma", "a", passed], ["edgeR", "b", lost]].map(([p, c, r]: any) => ({ package: p, commit: sha(c), build_id: `${r.id}-1`, because: [] }));
  await w.pass(HOUR);
  assert.equal(w.runs.length, 2);
  w.registryDown = true;
  w.devel.limma = sha("d");
  await w.pass(5 * HOUR);
  assert.equal(sent(w).at(-1), "limma d");
  assert.ok(w.core.snapshot().status.alerts.some((a: string) => a.includes("/rebuilds/")));
  w.registryDown = false;
  w.finish(w.runs.at(-1)!, "failure", ownError);
  w.core.setSettings({ mode: "dry-run" });
  w.rebuilds["3.25"] = [{ package: "limma", commit: sha("d"), build_id: `${w.runs.at(-1)!.id}-1`, because: [] }];
  await w.pass(HOUR);
  assert.equal(w.runs.length, 3);
});

test("the log of predictions is started every hour, in live mode only; a refusal is shown and stops nothing", async () => {
  const w = await live();
  const before = w.logs.length;
  await w.pass(5 * HOUR);
  assert.equal(w.logs.length - before, 5);
  w.logRefused = true;
  await w.pass(HOUR);
  assert.ok(w.core.snapshot().status.alerts.some((a: string) => a.includes("api-impact-log.yml")));
  await w.core.buildNow("limma", "devel");
  await w.pass(MINUTE);
  assert.deepEqual(sent(w), ["limma a"]);
  w.core.setSettings({ mode: "dry-run" });
  const live_ = w.logs.length;
  await w.pass(3 * HOUR);
  assert.equal(w.logs.length, live_);
});

test("a package that a dependency's new version probably broke is built once for that version", async () => {
  const w = await live();
  const named = (pkg: string, version = "0.41.2", at = w.now) => ({ package: pkg, at: new Date(at).toISOString(), because: { package: "DelayedArray", version } });
  w.predicted["3.25"] = [named("limma"), named("nosuch")];
  await w.pass(10 * MINUTE);
  assert.deepEqual(sent(w), ["limma a"]); // never built here before, and only on the branch of that version
  assert.equal(w.attempts().at(-1).reason, "predicted");
  assert.match(w.decisions("queued")[0]!.detail, /: DelayedArray 0\.41\.2$/);
  w.finish(w.runs.at(-1)!, "success");
  await w.pass(HOUR);
  assert.equal(w.runs.length, 1, "once for a version");

  w.predicted["3.25"] = [named("limma", "0.41.3", w.now - 2 * HOUR)];
  await w.pass(HOUR);
  assert.equal(w.runs.length, 1, "it was built since the prediction");
  w.predicted["3.25"] = [named("limma", "0.41.3")];
  await w.pass(HOUR);
  assert.equal(w.runs.length, 2);
  w.finish(w.runs.at(-1)!, "failure", ownError);
  await w.pass(5 * MINUTE);
  w.predicted["3.25"] = [named("limma", "0.41.4")];
  await w.pass(HOUR);
  assert.equal(w.runs.length, 2, "it is broken already");

  w.core.setSettings({ mode: "dry-run" });
  w.predicted["3.25"] = [named("edgeR")];
  await w.pass(HOUR);
  assert.equal(w.runs.length, 2);
});

test("a prediction's build that GitHub refuses waits, and no key is touched", async () => {
  const w = await live();
  w.onDispatch = () => Response.json({ message: "no" }, { status: 403 });
  w.predicted["3.25"] = [{ package: "limma", at: new Date(w.now).toISOString(), because: { package: "S4Arrays", version: "2" } }];
  w.db.prepare("INSERT INTO build_keys VALUES ('limma', 'devel', ?, 1, 'auto', 0)").run(sha("a"));
  await w.pass(6 * MINUTE);
  assert.equal(w.attempts().at(-1).state, "queued");
  assert.equal(w.db.prepare("SELECT count(*) AS n FROM build_keys WHERE package = 'limma'").get()!.n, 1);
  w.onDispatch = (inputs) => Response.json({ workflow_run_id: w.start(inputs.run_id).id });
  await w.pass(HOUR);
  assert.equal(w.runs.length, 1);
});

test("a prediction is checked again when its build is sent, and waits for the last build's result", async () => {
  const w = await live();
  const named = (at = w.now) => ({ package: "limma", at: new Date(at).toISOString(), because: { package: "S4Arrays", version: "2" } });
  w.core.setSettings({ paused: true });
  w.predicted["3.25"] = [named()];
  await w.pass(10 * MINUTE);
  assert.equal(w.attempts().at(-1).state, "queued");
  w.predicted["3.25"] = []; // the version was replaced
  await w.pass(10 * MINUTE);
  w.core.setSettings({ paused: false });
  await w.pass(10 * MINUTE);
  assert.equal(w.runs.length, 0);
  assert.equal(w.attempts().at(-1).state, "superseded");

  await w.core.buildNow("limma", "devel");
  await w.pass(MINUTE);
  await w.pass(MINUTE);
  w.predicted["3.25"] = [named()];
  await w.pass(10 * MINUTE);
  assert.equal(w.runs.length, 1, "it is running");
  w.githubDown = true; // finished, and not judged
  w.finish(w.runs[0]!, "failure", ownError);
  await w.pass(10 * MINUTE);
  assert.equal(w.attempts().filter((a) => a.state === "queued").length, 0);
  w.githubDown = false;
  await w.pass(HOUR);
  assert.equal(w.runs.length, 1, "it had failed already");
});

test("one bad entry, a missing list or an old one stops nothing", async () => {
  const w = await live();
  const old = { package: "edgeR", at: new Date(w.now - 9 * 24 * HOUR).toISOString(), because: { package: "S4Arrays", version: "2" } };
  w.predicted["3.25"] = [null, {}, { package: "../x", at: 1 }, { package: "limma", at: "soon" }, { ...old, at: { toString: null } }, old, { ...old, package: "limma", at: new Date(w.now).toISOString() }];
  await w.pass(10 * MINUTE);
  assert.deepEqual(sent(w), ["limma a"]);
  assert.ok(!w.core.snapshot().status.alerts.some((a: string) => a.includes("evidence")));
});

test("a prediction from the future, or for the version before, starts nothing, and a withdrawn one leaves the queue", async () => {
  const w = await live();
  const named = (at: number) => ({ package: "limma", at: new Date(at).toISOString(), because: { package: "S4Arrays", version: "2" } });
  w.predicted["3.25"] = [named(w.now + 24 * HOUR)];
  await w.pass(HOUR);
  assert.equal(w.runs.length, 0);
  w.core.setSettings({ max_active: 0 });
  w.predicted["3.25"] = [named(w.now)];
  await w.pass(10 * MINUTE);
  assert.equal(w.attempts().at(-1).state, "queued");
  w.gitBroken = () => true;
  w.predicted["3.25"] = [];
  await w.pass(10 * MINUTE);
  assert.equal(w.attempts().at(-1).state, "superseded");
});

test("what was sent lately is not pruned, so that no prediction is built twice", async () => {
  const w = await live();
  w.predicted["3.25"] = [{ package: "limma", at: new Date(w.now).toISOString(), because: { package: "S4Arrays", version: "2" } }];
  await w.pass(10 * MINUTE);
  w.finish(w.runs[0]!, "success");
  const add = w.db.prepare("INSERT INTO attempts (id, package, stream, branch, sha, epoch, reason, state, queued_at) VALUES (?, 'x', 'devel', 'devel', 'x', 1, 'commit', 'superseded', ?)");
  for (let i = 0; i <= KEEP_ROWS.attempts; i++) add.run(`x${i}`, w.now + 1000);
  await w.pass(26 * HOUR);
  assert.equal(w.runs.length, 1);
});

test("no more than so many builds a day for predictions", async () => {
  const w = await live();
  w.core.setSettings({ max_active: 20 });
  const many = Array.from({ length: PREDICTED_PER_DAY + 5 }, (_, i) => `p${i}`);
  for (const p of many) w.devel[p] = sha("f");
  await w.pass(26 * HOUR); // the manifest and the heads
  const before = w.runs.length;
  w.predicted["3.25"] = many.map((p) => ({ package: p, at: new Date(w.now).toISOString(), because: { package: "S4Arrays", version: "2" } }));
  const go = async (time: number) => {
    for (const end = w.now + time; w.now < end; ) {
      await w.pass(10 * MINUTE);
      for (const r of w.runs) if (r.status !== "completed") w.finish(r, "success");
    }
  };
  w.core.setSettings({ max_active: 0 }); // two days' worth must not pile up and start together
  await go(30 * HOUR);
  w.core.setSettings({ max_active: 20 });
  await go(20 * HOUR);
  assert.equal(w.runs.length - before, PREDICTED_PER_DAY);
  await go(8 * HOUR);
  assert.equal(w.runs.length - before, many.length);
});

test("a rebuild that never started can be asked for again, and does not start once the failed run has passed", async () => {
  const w = await live();
  await w.core.buildNow("limma", "devel");
  await w.pass(MINUTE);
  const run = w.runs.at(-1)!;
  w.finish(run, "failure", ownError);
  await w.pass(5 * MINUTE);
  w.core.setSettings({ paused: true });
  w.rebuilds["3.25"] = [{ package: "limma", commit: sha("a"), build_id: `${run.id}-1`, because: [] }];
  await w.pass(10 * MINUTE);
  assert.equal(w.attempts().filter((a) => a.state === "queued").length, 1, "queued once");
  w.devel.limma = sha("d");
  await w.pass(5 * HOUR);
  w.devel.limma = sha("a");
  await w.pass(5 * HOUR);
  assert.deepEqual(w.attempts().filter((a) => a.state === "queued").map((a) => [a.sha[0], a.reason]), [["a", "dependency"]]);

  Object.assign(run, { run_attempt: 2, status: "queued", conclusion: null });
  w.core.onRun(run);
  w.finish(run, "success");
  await w.pass(5 * MINUTE);
  w.core.setSettings({ paused: false });
  await w.pass(HOUR);
  assert.equal(w.runs.length, 1);
  assert.match(w.decisions("superseded")[0]!.detail, /not a failed one now/);
});
