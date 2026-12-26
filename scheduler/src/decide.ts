// What to build, and what a run's events mean. Pure functions: no storage, network or clock.

export type Stream = "devel" | "release";
export const STREAMS: Stream[] = ["devel", "release"];
export type Mode = "dry-run" | "live";
/**
 * dependency: the same commit again, because something it depends on has a new version since it failed.
 * predicted: because something it depends on has a new version that probably breaks it, to find out.
 */
export type Reason = "commit" | "epoch" | "manual" | "dependency" | "predicted";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** What identifies a build of one package in one stream. */
export interface BuildKey {
  sha: string;
  epoch: number;
}

/**
 * The rule: build when the wanted key differs from the last one acted on. `last` is the last
 * attempt's key or, before any attempt, the baseline recorded at first sight.
 */
export function whyBuild(wanted: BuildKey, last: BuildKey): "commit" | "epoch" | null {
  if (wanted.sha !== last.sha) return "commit";
  return wanted.epoch !== last.epoch ? "epoch" : null;
}

// ---- Runs and jobs, as GitHub reports them (webhooks and REST use the same fields) ----

/** Position in queued -> in_progress -> completed. GitHub has several names for "not started". */
export function statusRank(status: string): 0 | 1 | 2 {
  return status === "completed" ? 2 : status === "in_progress" ? 1 : 0;
}

export interface RunState {
  run_attempt: number;
  status: string;
}

/**
 * Whether an event moves a run (or a job) forward. Webhooks are repeated and arrive out of order,
 * so an event only counts if it is from a later attempt, or further along in the same one.
 */
export function isNewer(event: RunState, known: RunState | null): boolean {
  if (!known) return true;
  if (event.run_attempt !== known.run_attempt) return event.run_attempt > known.run_attempt;
  return statusRank(event.status) > statusRank(known.status);
}

export const STAGES = ["source", "linux-x86_64", "linux-arm64", "windows", "macos", "bioccheck", "container"] as const;
export type Stage = (typeof STAGES)[number];

/**
 * The dashboard columns a job of build-package.yml belongs to, by the name prefixes the builder's
 * README documents; empty for the workflow's own jobs (resolve, summary, push). A skipped matrix job
 * keeps its unexpanded name ("build / linux-${{ inputs.r }}-${{ matrix.arch }}") and stands for all of
 * its jobs, as "build" and "docker" do when the whole reusable workflow is skipped.
 */
export function stagesOf(jobName: string): Stage[] {
  if (jobName === "build") return ["source", "linux-x86_64", "linux-arm64", "windows", "macos", "bioccheck"];
  if (jobName === "docker" || jobName.startsWith("docker / docker-")) return ["container"];
  if (jobName === "build / source") return ["source"];
  if (jobName === "build / bioc-checks") return ["bioccheck"];
  if (jobName.startsWith("build / windows-")) return ["windows"];
  if (jobName.startsWith("build / macos-")) return ["macos"];
  if (jobName.startsWith("build / linux-")) return jobName.includes("${{") ? ["linux-x86_64", "linux-arm64"] : [jobName.endsWith("-arm64") ? "linux-arm64" : "linux-x86_64"];
  return [];
}

export interface GithubJob {
  id: number;
  run_id: number;
  run_attempt: number;
  name: string;
  status: string;
  conclusion: string | null;
  created_at?: string | null;
  started_at: string | null;
  completed_at: string | null;
  steps?: { name: string; conclusion: string | null }[];
}

/** A job as stored: enough to draw its cell and to judge the run. */
export interface Job {
  name: string;
  run_attempt: number;
  status: string;
  conclusion: string | null;
  queued_at: number | null;
  started_at: number | null;
  completed_at: number | null;
  /** 1 when the machine failed rather than the package. */
  lost: number;
  /** From the job's "Conclude: config: R: verdict: artifact" step, e.g. OK, NOTE, WARNING, ERROR. */
  verdict: string | null;
}

/**
 * Whether a finished job failed for a reason that says nothing about the package: it was cancelled,
 * its runner never started or was lost (then no step is marked failed), or its container did not
 * start. A job stopped by its own time limit also ends as "cancelled"; the shortest limit in the
 * workflow is an hour, so a job cancelled after that counts as the package's own timeout.
 */
export function isLost(job: GithubJob): boolean {
  if (job.status !== "completed") return false;
  const ran = Date.parse(job.completed_at ?? "") - Date.parse(job.started_at ?? "");
  if (job.conclusion === "cancelled") return !(ran >= HOUR);
  if (job.conclusion === "startup_failure" || job.conclusion === "stale") return true;
  if (job.conclusion !== "failure") return false;
  const failed = job.steps?.find((s) => s.conclusion === "failure");
  return !failed || /^(Set up job|Initialize containers)$/.test(failed.name);
}

/**
 * When a job began to wait for a runner: GitHub creates it once the jobs it needs are done. A queued
 * job's started_at says nothing: it can be set before there is a runner. "Re-run failed jobs" lists the
 * jobs it did not repeat again, created now but started back then: those never waited, so null.
 */
export function queuedAt(job: GithubJob): number | null {
  const created = Date.parse(job.created_at ?? "");
  if (Number.isNaN(created) || (statusRank(job.status) > 0 && Date.parse(job.started_at ?? "") < created)) return null;
  return created;
}

export function jobVerdict(job: GithubJob): string | null {
  for (const step of job.steps ?? []) {
    const m = step.name.match(/^Conclude: [^:]+: [^:]*: ([A-Z]+):/);
    if (m) return m[1]!;
  }
  return null;
}

/** The latest attempt of each job: "re-run failed jobs" repeats only some of them. */
function latestJobs<T extends Job>(jobs: T[]): T[] {
  const byName = new Map<string, T>();
  for (const job of jobs) {
    const known = byName.get(job.name);
    if (!known || job.run_attempt > known.run_attempt) byName.set(job.name, job);
  }
  return [...byName.values()];
}

const failed = (job: Job) => job.conclusion === "failure" || job.conclusion === "timed_out" || job.conclusion === "cancelled" || job.conclusion === "startup_failure" || job.conclusion === "stale";

export type Verdict = "passed" | "failed" | "infrastructure";

/**
 * Judge an attempt from its full job list. BiocCheck is advisory: a run that failed for nothing else
 * has passed, but one that was stopped has not. It is an infrastructure failure when something other
 * than the package stopped it and no job failed on the package's account.
 */
export function judgeRun(conclusion: string | null, jobs: Job[]): Verdict {
  if (conclusion === "success") return "passed";
  const failures = latestJobs(jobs).filter(failed);
  const counted = failures.filter((j) => stagesOf(j.name)[0] !== "bioccheck");
  const stopped = conclusion === "startup_failure" || conclusion === "cancelled" || conclusion === "stale";
  if (conclusion === "failure" && failures.length && !counted.length) return "passed";
  if (counted.some((j) => !j.lost && stagesOf(j.name).length)) return "failed";
  // resolve only looks up a commit that exists, so its failure is never the package's.
  const lost = counted.some((j) => j.name === "resolve" || (j.lost && stagesOf(j.name).length));
  return stopped || lost ? "infrastructure" : "failed";
}

export type CellState = "waiting" | "queued" | "running" | "passed" | "advice" | "failed" | "lost" | "none";
export interface Cell {
  stage: Stage;
  state: CellState;
  verdict: string | null;
  /** The longest that one of its jobs waited for a runner, in ms; null if none has started or it is not known. */
  waited: number | null;
  started_at: number | null;
  completed_at: number | null;
}

const CELL_ORDER: CellState[] = ["failed", "advice", "lost", "running", "queued", "passed", "none"];
const VERDICTS = ["FAIL", "ERROR", "WARNING", "NOTE", "OK"];

function jobCell(job: Job): CellState {
  if (statusRank(job.status) === 0) return "queued";
  if (statusRank(job.status) === 1) return "running";
  if (job.lost) return "lost";
  if (job.conclusion === "skipped") return "none";
  if (job.conclusion === "success" || job.conclusion === "neutral") return "passed";
  return stagesOf(job.name)[0] === "bioccheck" ? "advice" : "failed";
}

/** One cell per stage. Several jobs (two architectures) share one; the worst shows. */
export function stageCells(allJobs: Job[], runDone: boolean): Cell[] {
  const jobs = latestJobs(allJobs);
  const fannedOut = jobs.some((j) => stagesOf(j.name).some((s) => s !== "source"));
  return STAGES.map((stage) => {
    const mine = jobs.filter((j) => stagesOf(j.name).includes(stage));
    if (!mine.length) {
      // A package without compiled code has no arm64 Linux job: known once the other jobs exist.
      const none = runDone || (stage === "linux-arm64" && fannedOut);
      return { stage, state: none ? "none" : "waiting", verdict: null, waited: null, started_at: null, completed_at: null };
    }
    const states = mine.map(jobCell);
    const starts = mine.flatMap((j) => (j.started_at === null || jobCell(j) === "queued" ? [] : [j.started_at]));
    const waits = mine.flatMap((j) => (j.queued_at === null || j.started_at === null || ["queued", "none"].includes(jobCell(j)) ? [] : [j.started_at - j.queued_at]));
    const ends = mine.map((j) => j.completed_at);
    return {
      stage,
      state: CELL_ORDER.find((s) => states.includes(s)) ?? "waiting",
      verdict: VERDICTS.find((v) => mine.some((j) => j.verdict === v)) ?? null,
      waited: waits.length ? Math.max(...waits) : null,
      started_at: starts.length ? Math.min(...starts) : null,
      completed_at: ends.some((e) => e === null) ? null : Math.max(...(ends as number[])),
    };
  });
}

// ---- Delivery ----

export const DELIVERY_GRACE = 30 * MINUTE;

/** When to look for the registry's receipt again; null once it is not worth asking. */
export function nextReceiptCheck(now: number, finishedAt: number): number | null {
  const age = now - finishedAt;
  if (age < 10 * MINUTE) return now + MINUTE;
  if (age < 2 * HOUR) return now + 10 * MINUTE;
  return age < 48 * HOUR ? now + HOUR : null;
}

/** Nearest-rank percentile of an ascending list. */
export function percentile(sorted: number[], p: number): number | null {
  return sorted.length ? sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)]! : null;
}

// ---- Limits ----

/** Until when GitHub wants no more requests, by the headers of an answer; null if it does not say so. */
export function holdUntil({ status, headers }: Pick<Response, "status" | "headers">, now: number): number | null {
  const after = Number(headers.get("retry-after"));
  if (after > 0) return now + Math.min(after * 1000, 24 * HOUR);
  const reset = Number(headers.get("x-ratelimit-reset")) * 1000;
  if (headers.get("x-ratelimit-remaining") === "0" && reset > now) return Math.min(reset, now + 24 * HOUR);
  return status === 429 ? now + MINUTE : null;
}
