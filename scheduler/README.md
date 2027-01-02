# bioc-scheduler

Decides which Bioconductor packages this repository builds, starts the builds, follows them, and
shows all of it on one live page. It is a Cloudflare Worker with one Durable Object, which holds
the state in SQLite and wakes itself with an alarm. Design:
[ADR 0021](https://seandavi.github.io/bioc-infrastructure/adr/0021-builders-push-finished-builds-the-registry-only-listens.html).

It starts in **dry run**: it watches every software package and records what it would build, and
builds nothing.

## What it does

- **Watches** the packages in Bioconductor's software manifest, on `devel` and the release branch.
  - *Feed*, every 5 minutes: bioconductor.org's commit feeds. An entry is a hint; the scheduler
    asks git for the branch head before it acts.
  - *Sweep*, an hour after the last one ended: the branch heads of every package on git.bioconductor.org, 5 requests at
    a time, 100 packages per alarm. It takes about 11 minutes and finds what the feed missed. If most
    of a batch fails, the sweep tries it three times, 10 minutes apart, then goes on and returns to
    it at the end. Packages it could not read are counted and named on the page.
- **Decides**: a build is wanted when the package's commit or the stream's *epoch* differs from the
  last one acted on. The first sight of a package only records where it stands. Decisions made in
  dry run count as acted on, so going live does not start a backlog.
  - There is one automatic build per package, branch, commit and epoch, ever. The primary key of the
    table `build_keys` enforces it, also when a branch goes back to an earlier commit. Nothing is
    retried on a timer: after a failure, only a build asked for by hand repeats one, or this:
  - **A failed build is started again when a direct dependency has a new version** since it began. Every 5 minutes the
    scheduler reads the registry's [list of these](https://registry.bioconductor.org/api/v1/rebuilds/devel). It starts one only if that was
    the package's last build, it was judged *failed*, and the commit is still the branch's head: once
    after each failed run, and 5 times per commit at most. A new BiocStyle alone starts none: nearly every package uses it, and it
    hardly ever is why one failed. A package that did not fail is rebuilt only for a prediction:
  - **A package that a dependency's new version probably broke is built** to find out. Every 5 minutes the scheduler reads the
    [list](https://github.com/seandavi/bioc-package-builder/tree/evidence/rebuilds) that `api-impact-log.yml` writes ([README](../README.md#the-log)). It starts
    20 such builds in 24 hours at most, and none if the package's last build failed already or was sent after the prediction, whatever it was for.
  - What is queued is dropped when the head, the epoch, the release branch, the manifest or the skip list changes.
    A manual build that has not started follows the branch to the newer commit.
- **Dispatches** `build-package.yml` on `main`, only in live mode, for every
  package in the manifest except those in [`skip-list.json`](skip-list.json). One run at a time per package and branch.
  - Builds asked for by hand go first, then new commits, then rebuilds for a dependency, a prediction or an epoch.
  - Just before it sends a build, the scheduler asks git for the branch head. If that is a newer
    commit, the newer one is built instead. If git does not answer or has no such branch, nothing is
    sent and it asks again 5 minutes later.
  - If a dispatch gets no answer, the scheduler looks for its run by id. If there is none after 10
    minutes, the build **needs review**. It is never sent again by itself, and nothing else is sent
    for that package and branch until a person resolves it (below). Because it may be running, it
    keeps its slot until then, so a few of these stop all building: look at them soon. A run that
    shows up within a day is picked up.
- **Starts `api-impact-log.yml`** every hour in live mode, because GitHub's own schedule runs hours late. It does not follow that run.
- **Follows** runs through GitHub webhooks, and asks GitHub about a run it has not heard of for 10
  minutes. Only runs of that workflow, dispatched on `main`, are taken for its own. A run that has
  ended frees its slot at once. If someone re-runs it on GitHub, the same build is updated. When
  GitHub asks for a pause (`Retry-After` or its rate-limit headers), nothing is asked of it until then.
- **Judges** a run when it has ended, from GitHub's full list of the attempt's jobs. If GitHub has not
  listed them all within a day, the result is *unknown*. BiocCheck is advisory: its result is shown,
  and a run that failed for nothing else has passed.
- **Tells machine failures apart**: the run was cancelled or never started, or a runner was lost, and
  no job failed because of the package. A dispatch that GitHub refused is shown as *did not start*.
  Neither is repeated by itself; use `/admin/build`. A job that stopped at its time limit counts as the
  package's failure.
- **Checks delivery**: asks the registry for its receipt after a run ends, and shows the build as
  undelivered if there is none after 30 minutes. Nothing is decided from this.

The page's columns come from the job names that the builder's README documents (`build / linux-...`,
`docker / docker-...`). Change them together: `stagesOf()` in `src/decide.ts`.

## The page and the API

Everything here is public and read-only.

| Path | What |
|---|---|
| `/` | The dashboard. `/?demo=1`, `?demo=dry` and `?demo=empty` show invented data |
| `/api/state` | What the dashboard shows, as JSON |
| `/api/decisions` | Every decision, newest first; `?limit=` (up to 200), `?before=<next_before>`, `?package=` |
| `/api/dry-run-report` | Feed against git and sweep: agreement, commits seen by each, delays, misses. `would_build_duplicates` must be 0 |
| `/live` | WebSocket: a snapshot, then the sections that changed |

One Durable Object does the scheduling and answers these, so the public is kept away from it:

- The JSON answers come from the cache of the nearest Cloudflare data center: 5 seconds for the state
  and decisions, 60 for the report. Unknown query parameters are ignored. That cache does nothing on
  `workers.dev`, so each instance of the Worker also holds the state and the report that long.
- What this cannot answer, and every connection to `/live`, is limited per data center: to 60
  requests a minute per viewer and route, and to 600 for all viewers together. A viewer is an IPv4
  address or an IPv6 /64.
- The object draws its snapshot once per change and gives the same text to everyone who asks.
- `/live` takes 200 viewers, 8 per address. A page that has not pinged for 3 minutes is dropped, and
  one that sends anything but a ping is cut off. Without a place, the page reads `/api/state` every 15
  seconds and says so.

## Settings

Kept in the Durable Object and changed with `POST /admin/...`, a JSON body and
`Authorization: Bearer <admin key>`.

| Route | Body | |
|---|---|---|
| `/admin/settings` | `{"mode": "live"}` | `dry-run` (default) or `live`. Dry run stops all dispatching at once, manual builds too |
| | `{"paused": true}` | Holds the queue. Manual builds still start |
| | `{"max_active": 3}` | Most runs at a time, 0 to 20 |
| `/admin/epoch` | `{"stream": "devel"}` | Adds 1 to the stream's epoch: every package of the stream is wanted again. For a new R or image. In live mode it is refused with the number of builds it starts; send that back as `"confirm": 12` |
| `/admin/versions` | `{"release": "3.24", "devel": "3.25"}` | After a Bioconductor release. The new branch starts from baselines, and what is queued for the old one is dropped |
| `/admin/build` | `{"package": "limma", "stream": "devel"}` | Build the current head now, whatever was tried before. Not for packages on the skip list. If that commit is already queued, it moves to the front |
| `/admin/resolve` | `{"id": "limma-1a2b3c4d-5e6f7a8b", "action": "adopt", "run_id": 123}` | For a build that needs review: follow this run. The run must carry the id in its title |
| | `{"id": "...", "action": "close"}` | No run started: give it up for good. To build the commit after all, use `/admin/build` next |

Before `close`, look for the id in the titles of the
[workflow's runs](https://github.com/seandavi/bioc-package-builder/actions/workflows/build-package.yml):
a run that turns up afterward is not followed, and its slot has been given away.

The scheduler reads the versions in bioconductor.org's `config.yaml` daily. If they differ from its
own, the dashboard says so and nothing changes until someone calls `/admin/versions`.

`skip-list.json` is an array of package names, e.g. `["limma"]`: they are watched, and never built. It is
empty; it is for a package that disturbs the others. A change takes effect with the next deploy. What is
queued for a package put on it is dropped, and one taken off it is built from its next commit on.

**A Bioconductor release** bumps the version of every package on both branches, which is a new commit for
each: thousands of builds. Decide beforehand: pause first, or let the queue run for days. The queue holds
only each branch's newest commit. For the same reason `/admin/epoch` now starts a build of every package of the stream.

History is kept for a year and up to 50,000 decisions, 50,000 commits and 5,000 builds. What prevents
repeated builds is stored apart and never deleted.

The tables are in `src/schema.ts`. A change that a database in use has to be converted for gets a new
version number and a step in `migrate()`, which runs when the object starts.
`test/fixtures/database-b7e297b.json` is a database made by the first deployed version.

## Secrets

| Name | For |
|---|---|
| `GITHUB_DISPATCH_TOKEN` | Starting and reading runs. A fine-grained token for this repository only, with *Actions: read and write* and nothing else. Live mode is refused without it |
| `GITHUB_WEBHOOK_SECRET` | Checking webhook signatures. Without it `/github/webhook` answers 503 |
| `ADMIN_KEY` | The admin routes. Without it they answer 503 |

A dry run needs none of them.

## Working on it

```sh
npm ci
npm test && npm run typecheck && npm run check:deploy
npm run demo     # the page with invented data, no scheduler
npm run dev      # the real thing in dry run; it does read the feeds and sweep git.bioconductor.org
```

`src/decide.ts` holds the rules, `src/sources.ts` the parsers, `src/core.ts` the scheduler over a SQL
function, a fetch and a clock (so the tests run it on `node:sqlite` without network), and
`src/index.ts` the Worker around it, which `test/runtime.test.ts` runs in Cloudflare's runtime.
`public/` is served as it is; there is no build step.

## Deploying

1. In Cloudflare, connect this repository to a Worker named `bioc-scheduler` (Workers Builds) with
   root directory `scheduler` and deploy command `npx wrangler deploy`. Or run that command by hand.
   The first deploy starts a dry run, with the first sweep recording baselines.
2. Set the admin key: `npx wrangler secret put ADMIN_KEY`.
3. Let it run for some days and read `/api/dry-run-report`.
4. Before going live: check that the builder on `main` has the job names in its README, set `GITHUB_DISPATCH_TOKEN` and `GITHUB_WEBHOOK_SECRET`, and add a webhook to
   this repository: payload URL `https://<worker>/github/webhook`, content type `application/json`,
   the same secret, events *Workflow runs* and *Workflow jobs*.
5. `POST /admin/settings` with `{"mode": "live"}`.

### Moving the builder

`GITHUB_REPO` in `wrangler.jsonc` is the repository the scheduler starts builds in. To move it to another
owner, under the same name:

1. `POST /admin/settings` with `{"mode": "dry-run"}`, and wait until no run is left. A run that is still going
   when the repository moves cannot deliver its build.
2. Transfer the repository on GitHub. Its Actions history goes with it. Make sure that the new owner allows
   Actions, that the environment `registry-push` is still there and still limited to `main`, and that the
   repository variables (`REGISTRY_PUSH`, `REGISTRY`), if any, are set.
3. Make a new `GITHUB_DISPATCH_TOKEN` (a fine-grained token belongs to one owner). Check that the webhook moved
   with the repository, or add it again.
4. Change `GITHUB_REPO`, and deploy.
5. Start one build with `/admin/build` in live mode, with `"paused": true`, and see that it is delivered. Then unpause.

The registry needs no change: it knows the repository by its number. Under a new *name* it is another builder
to the registry, which has to list it first (`BUILDERS` in `src/record.ts` there).

To stop everything, set the mode back to `dry-run`. Runs that already started go on.
