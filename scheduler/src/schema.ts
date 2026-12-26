// The scheduler's tables, and how a database made by an earlier version is brought up to date.

export type Value = string | number | null;
export type Sql = (query: string, ...args: Value[]) => Record<string, any>[];

/** Goes up with every change that a database in use has to be converted for: see migrate(). */
const VERSION = 3;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  // The watch list: which streams' manifests name the package.
  `CREATE TABLE IF NOT EXISTS packages (package TEXT PRIMARY KEY, devel INTEGER NOT NULL, release INTEGER NOT NULL)`,
  // last_sha and last_epoch: the key last acted on (attempt, would-build, or the baseline).
  `CREATE TABLE IF NOT EXISTS heads (package TEXT, branch TEXT, sha TEXT NOT NULL, seen_at INTEGER NOT NULL,
     last_sha TEXT NOT NULL, last_epoch INTEGER NOT NULL, PRIMARY KEY (package, branch)) WITHOUT ROWID`,
  // Commits seen since the baseline, with the time each signal first showed them. is_head: git
  // confirmed it as a branch head (0: the feed named it, but the head was another commit).
  `CREATE TABLE IF NOT EXISTS commits (id INTEGER PRIMARY KEY, package TEXT NOT NULL, stream TEXT NOT NULL,
     branch TEXT NOT NULL, sha TEXT NOT NULL, subject TEXT, committed_at INTEGER, first_signal TEXT NOT NULL,
     first_at INTEGER NOT NULL, feed_at INTEGER, sweep_at INTEGER, is_head INTEGER NOT NULL, UNIQUE (package, branch, sha))`,
  `CREATE INDEX IF NOT EXISTS commits_at ON commits (first_at)`,
  `CREATE TABLE IF NOT EXISTS decisions (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL,
     package TEXT, stream TEXT, branch TEXT, sha TEXT, epoch INTEGER, reason TEXT, signal TEXT, detail TEXT)`,
  `CREATE INDEX IF NOT EXISTS decisions_kind ON decisions (kind, at)`,
  `CREATE INDEX IF NOT EXISTS decisions_package ON decisions (package, id)`,
  // At most one automatic build of a key, ever: the primary key is what enforces it. claim: auto,
  // written with the state "dispatching", or would (a dry run's would-build). And at most one after each failed run
  // for a dependency's new version, with the claim "after <run id>-<run attempt>", written like auto.
  // And at most one for each version of a dependency that was predicted to break it: "predicted <package> <version>",
  // written when it is queued.
  `CREATE TABLE IF NOT EXISTS build_keys (package TEXT, branch TEXT, sha TEXT, epoch INTEGER, claim TEXT, at INTEGER NOT NULL,
     PRIMARY KEY (package, branch, sha, epoch, claim)) WITHOUT ROWID`,
  // One row per build. state: queued -> dispatching -> running -> finished, or superseded; from
  // dispatching to review when GitHub never said whether a run started. verdict: null until judged.
  // next_check: when followAttempts() has something to do for the row; what depends on the state.
  // While queued: when to ask git for the head again, after it did not say.
  `CREATE TABLE IF NOT EXISTS attempts (id TEXT PRIMARY KEY, package TEXT NOT NULL, stream TEXT NOT NULL,
     branch TEXT NOT NULL, sha TEXT NOT NULL, epoch INTEGER NOT NULL, reason TEXT NOT NULL,
     state TEXT NOT NULL, queued_at INTEGER NOT NULL, dispatched_at INTEGER, run_id INTEGER, run_attempt INTEGER,
     run_status TEXT, started_at INTEGER, finished_at INTEGER, conclusion TEXT,
     verdict TEXT, detail TEXT, delivery TEXT, delivered_at INTEGER, next_check INTEGER)`,
  `CREATE INDEX IF NOT EXISTS attempts_state ON attempts (state, queued_at)`,
  `CREATE INDEX IF NOT EXISTS attempts_run ON attempts (run_id)`,
  `CREATE INDEX IF NOT EXISTS attempts_check ON attempts (next_check)`,
  `CREATE INDEX IF NOT EXISTS attempts_finished ON attempts (finished_at)`,
  `CREATE INDEX IF NOT EXISTS attempts_package ON attempts (package, stream)`,
  // By run id, not attempt id: a job event may arrive before its run is known to be ours.
  // queued_at: see queuedAt(); null also for jobs stored before version 3.
  `CREATE TABLE IF NOT EXISTS jobs (job_id INTEGER PRIMARY KEY, run_id INTEGER NOT NULL, run_attempt INTEGER NOT NULL,
     name TEXT NOT NULL, status TEXT NOT NULL, conclusion TEXT, started_at INTEGER, completed_at INTEGER,
     lost INTEGER NOT NULL, verdict TEXT, seen_at INTEGER NOT NULL, queued_at INTEGER)`,
  `CREATE INDEX IF NOT EXISTS jobs_run ON jobs (run_id)`,
];

/**
 * Create the tables, or convert those of an earlier version, keeping their data. Every step can be
 * repeated, and in the Durable Object all of them are stored together or not at all, because nothing
 * is awaited.
 */
export function migrate(sql: Sql) {
  for (const statement of SCHEMA) sql(statement);
  // Version 1 (commit b7e297b) stored no version. A new database has nothing to convert.
  const from = JSON.parse(sql("SELECT value FROM kv WHERE key = 'schema'")[0]?.value ?? "1") as number;
  if (from < 2) {
    // It had automatic retries, and took a key when a build was queued, not when it was sent. Its columns
    // attempts.claim, retry_of and settled stay behind, unused.
    sql("UPDATE attempts SET state = 'superseded' WHERE state = 'queued' AND reason = 'retry'");
    sql(`DELETE FROM build_keys WHERE claim = 'auto' AND EXISTS (SELECT 1 FROM attempts a WHERE a.state = 'queued'
      AND a.package = build_keys.package AND a.branch = build_keys.branch AND a.sha = build_keys.sha AND a.epoch = build_keys.epoch)`);
  }
  // A new database counts as version 1, but has the column already.
  if (from < 3 && !sql("SELECT 1 FROM pragma_table_info('jobs') WHERE name = 'queued_at'").length) sql("ALTER TABLE jobs ADD COLUMN queued_at INTEGER");
  sql("INSERT OR REPLACE INTO kv VALUES ('schema', ?)", JSON.stringify(VERSION));
}
