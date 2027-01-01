# bioc-package-builder

Builds an R package from the `devel` or release branch of a git URL on GitHub Actions, using
[r-universe](https://github.com/r-universe-org/actions)'s container image and copies of its actions
to install dependencies, build and check, without a universe or r-universe's deploy step.

One dispatch builds one commit on the one R version its Bioconductor branch uses, and pushes the
finished build to the Bioconductor registry. Everything stays as run artifacts too (`package-*`,
`bioc-checks`, `record`, `receipt`, `outputs-receipt`). Two more, `delivery` and `outputs`, hold copies for
the `push` job and are kept a day.

**Have a package?** [Check it in your own repository](#check-your-own-package) with one workflow file.
**Want to help?** See [CONTRIBUTING.md](CONTRIBUTING.md).

## How it fits together

The [scheduler](scheduler/README.md) notices a commit and starts a run of `build-package.yml`. The run
pushes its finished build to the registry, which stores it and decides separately whether to publish it.

<a href="https://seandavi.github.io/bioc-infrastructure/build-system/index.html"><picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://seandavi.github.io/bioc-infrastructure/build-system/architecture-dark.svg">
  <img alt="Commit feeds, git and the manifest feed the scheduler, which starts GitHub Actions runs; a run pushes its build to the registry." src="https://seandavi.github.io/bioc-infrastructure/build-system/architecture-light.svg">
</picture></a>

*Amber: outside services and people. Green: this repository. Violet: the registry. Dashed: switched off.*

[How packages are built and delivered](https://seandavi.github.io/bioc-infrastructure/build-system/index.html) has the rest: triggers, how a package gets in,
authentication with the registry, and the database schema.

## Check your own package

Any public GitHub repository with an R package can run the same build and check on its own commits and pull
requests, without a fork or any secrets:

1. Add the file below to your repository as `.github/workflows/bioc-check.yml`, and change `branches` to yours.
2. Push it, or open a pull request with it. The run is in your repository's Actions tab.
3. If a job fails, open it to read the log. The full check output is in the run's `package-*` and `bioc-checks` artifacts.

```yaml
# .github/workflows/bioc-check.yml
name: Bioconductor check
on:
  push:
    branches: [devel, main]
  pull_request:
permissions:
  contents: read
jobs:
  check:
    uses: seandavi/bioc-package-builder/.github/workflows/check-package.yml@main
    with:
      r: devel       # or release
      # skip: macos windows
      # subdir: path/to/package
      # universe: yours      # take dependencies from <yours>.r-universe.dev alone
      # memory: 12g          # limit of each Linux container
```

| Input | Default | Meaning |
|---|---|---|
| `r` | `devel` | `devel` or `release`: the R version, and the Bioconductor version that goes with it ([Versions](#versions)) |
| `subdir` | the top | Directory of the package in your repository |
| `skip` | none | Any of `linux`, `windows` and `macos`. macOS runs for `release` only |
| `universe` | Bioconductor's | r-universe to take the dependencies from, in place of the registry's candidates and Bioconductor's |
| `memory` | `12g` | Memory limit of each Linux container |

### Examples

Each is a whole workflow file. Call the workflow only once per run, not twice or in a matrix: the calls'
artifacts have the same names and would replace each other.

**Both versions.** Keep the file above for devel, and add a second one for release. If you have a release branch,
list that one here and only your devel branch in the other.

```yaml
# .github/workflows/bioc-check-release.yml
name: Bioconductor check (release)
on:
  push:
    branches: [devel, main]
  pull_request:
permissions:
  contents: read
jobs:
  check:
    uses: seandavi/bioc-package-builder/.github/workflows/check-package.yml@main
    with:
      r: release
```

**Linux only, on pull requests.** Fewer jobs, so a quicker answer. Remove `pull_request` from the file above, which then
checks every platform after the merge.

```yaml
# .github/workflows/bioc-check-pr.yml
name: Bioconductor check (pull request)
on: pull_request
permissions:
  contents: read
jobs:
  check:
    uses: seandavi/bioc-package-builder/.github/workflows/check-package.yml@main
    with:
      r: devel
      skip: macos windows
```

**Every week.** Finds what a change in a dependency broke, when your own code has not changed. It checks your default
branch, and GitHub turns the schedule off after 60 days without activity in the repository.

```yaml
# .github/workflows/bioc-check-weekly.yml
name: Bioconductor check (weekly)
on:
  schedule:
    - cron: '17 6 * * 1'   # Mondays, 06:17 UTC
  workflow_dispatch:        # and a button to run it now
permissions:
  contents: read
jobs:
  check:
    uses: seandavi/bioc-package-builder/.github/workflows/check-package.yml@main
    with:
      r: devel
```

### What to expect

It runs in your repository, on its Actions minutes. The jobs are `resolve` and `build / *` of the
[next section](#jobs), and their packages and check output are artifacts of your run. `main` moves with Bioconductor's releases;
pin a commit instead to choose when to update.

- **Nothing goes to the registry.** The workflow has no push job. [Trust](#trust) says what stops anyone who adds one.
- A private repository does not work: the package is fetched without credentials.
- A `WARNING` does not fail the run, and neither does BiocCheck. An `ERROR` does.

## Jobs

Each job's name ends in its *config*, which is also what the build record calls it. A dashboard can
map a job to a platform by that prefix. A skipped matrix job keeps its unexpanded name
(`build / macos-${{ inputs.r }}-${{ matrix.arch }}`), so match the start, not the whole.

| Job | What it does |
|---|---|
| `resolve` | Turns the ref into a commit; reads the package's name and version; picks the R version and images |
| `build / source` | Source package, with vignettes (`R CMD build`) |
| `build / linux-<r>-<arch>` | Binary and `R CMD check` on Linux |
| `build / windows-<r>-<arch>` | The same on Windows |
| `build / macos-release-<arch>` | The same on macOS, release only |
| `build / bioc-checks` | BiocCheck; advisory, so it can fail in a run that passes |
| `docker / docker-<tag>-<arch>` | Linux binary built in `bioconductor/bioconductor_docker`; off by default |
| `summary` | Writes the build record; collects the jobs' logs and check output |
| `push` | Sends the build, then the logs and check output, to the registry |

`<r>` is `release` or `devel`, `<tag>` is `devel` or `RELEASE_3_xx`, `<arch>` is `x86_64` or
`arm64`. A package without compiled code gets `x86_64` only on Linux and Windows, and `arm64` only
on macOS; the docker jobs always run both. Verdicts are `OK`, `NOTE`, `WARNING`, `ERROR`,
`FAILURE` or `FAIL`: a job can end green with a `WARNING`.

The docker jobs run only while the repository variable `DOCKER_BUILDS` is `on`
(`gh variable set DOCKER_BUILDS --body on`). The registry keeps their binaries as evidence and publishes none
of them, so a build without them counts as complete. The input `skip` is different: the registry neither
publishes a build that skipped something nor uses it as a dependency of others.

## Versions

| Branch | R | Linux image | Dependencies from |
|---|---|---|---|
| `RELEASE_3_24` | release (4.6) | `base-image`, release | the registry's candidates for 3.24, then `bioc-release.r-universe.dev` |
| `devel` | devel (4.7) | `base-image`, devel | the registry's candidates for 3.25, then `bioc.r-universe.dev` |

This table is `BRANCHES` in `scripts/resolve.py`. Any other branch, or a sha without the input
`branch`, fails in `resolve`: a new release needs its R version and images chosen by hand. So does a
sha that is not on that branch in the given repository. The record's `source.branch_head` says whether
the commit was the branch's head when the run started. A run in which a job used another R line than
the table's has no record.

The [candidates](https://github.com/seandavi/bioc-infrastructure/blob/main/packages/registry-next/README.md#candidates) are the newest
version of each package from any trusted builder, this one included, whether its checks passed or not. So a package can be built against a version that
r-universe does not have yet. r-universe is the fallback: for packages the candidates lack, and when the registry does not answer.
CRAN packages come from where r-universe takes them. Windows on ARM installs binaries from r-universe alone and
compiles what the candidates have newer. The record's `candidates` names the repository, and each job's log says where every package came from.
**After a Bioconductor release, change `bioc` in `BRANCHES`**: until then devel builds would use the release's candidates.

There is no macOS job for devel: neither CRAN nor r-universe has package binaries for R-devel on
macOS.

- Actions are pinned by commit. r-universe's are copied into
  [`.github/actions`](.github/actions/README.md), with the actions they call pinned too.
- `ghcr.io/r-universe-org/base-image` is looked up by its tag, `devel` or `release`, when the run starts. All Linux
  jobs of the run use the digest found then, so R on Linux is as new as r-universe's image, and the same within a run. `resolve`
  fails when the image has moved to another Ubuntu release: change `distro` and `ubuntu` in `BRANCHES` then.
- With the docker jobs on, `bioconductor_docker` is resolved from its tag to per-arch digests when the run starts, and `resolve`
  fails unless it gets both. If its Ubuntu release is not the one in the table, the docker job fails.
- Release R for Windows and macOS, and the tools the Windows and macOS jobs download (Rtools for
  arm64, rustup, XQuartz, gfortran, the CRAN libraries, Pandoc, JAGS, Go, and Quarto on macOS), are
  fixed versions whose sha256 is checked (`.github/actions/download.sh`).

What can still differ between two runs of the same commit:

- the dependencies, from the registry's candidates, r-universe, CRAN and Bioconductor, BiocCheck among them, and `pak`, which the
  source job uses to look up system packages;
- the system packages `apt-get` installs;
- R on Linux, with r-universe's image, and R-devel on Windows, the current daily build. They are seldom the same revision;
- Quarto on Windows (Chocolatey's current version), TinyTeX, and the latest Python 3.13;
- the Rust toolchain, when a package has `rustup` fetch one;
- what GitHub's runner images have installed, Rtools for x86_64 and Xcode among them;
- the `bioconductor_docker` tag, though the record names the digests used.

The record names the image each job ran in and each job's full R version.

## The source package

It is what plain `R CMD build` makes from a checkout of the commit: the author's own vignette format,
no added files, no r-universe fields. One thing is added, four `DESCRIPTION` fields in the form
Bioconductor's builders write them, because an installed package is then traceable to its commit and
Bioconductor's `VIEWS` lists them:

```
git_url: https://git.bioconductor.org/packages/BiocBaseUtils
git_branch: devel
git_last_commit: 1a2b3c4
git_last_commit_date: 2026-12-01
```

BiocCheck warns that it does not know these fields, as it does for Bioconductor's own tarballs.

If a vignette fails to build, so does the package, as on Bioconductor's builders. r-universe would
publish it without vignettes. Submodules are not fetched.

`rubuild.yml` started as r-universe's `build.yml`. Its source job is ours
(`scripts/source_checkout.sh`, `scripts/source_info.R`), in place of `r-universe-org/build-source`,
which [rewrites the package](https://seandavi.github.io/bioc-infrastructure/r-universe-tarballs.html).

## The record and the push

Every run, failed ones included, ends with `record.json` (artifact `record`): build record v2
([bioc-infrastructure#288](https://github.com/seandavi/bioc-infrastructure/issues/288)). It names
the commit built, every job with its config, R version, Subversion revision of R (`r_revision`), image and verdict, and every package file
with its artifact, the artifact's id and the file's sha256. Each binary also names the source package
its job was given, by artifact id and sha256. `scripts/record.py` writes it.

The record is of one attempt. After "re-run failed jobs", jobs that did not run again are still
listed, as `"inherited": true` with the `attempt` they ran in, and so are their files. A job that ran
again and made nothing has no file, whatever its earlier attempt left in the run. If the source
package was built again and an inherited binary is from the earlier one, `summary` refuses the run:
start a new one.

`summary` asks GitHub's API for the run's jobs and artifacts and for each job's log: about 10 requests. All
runs of this repository share one hourly limit. GitHub documents 1,000 requests, or 15,000 in an Enterprise
organization; on 2026-12-25 its answers said 5,000 here, and counted the logs apart from the rest. So the
artifacts are downloaded with `actions/download-artifact`, which does not count. When the limit is reached,
`summary` waits for up to 2 hours and then goes on, so the build is late and not lost.

Only a source job that failed makes a `failed:source` record. When an artifact cannot be downloaded,
or is not what its job should have made, `summary` fails and there is no record.

The `push` job then sends the record and those files to the registry
([ADR 0021](https://seandavi.github.io/bioc-infrastructure/adr/0021-builders-push-finished-builds-the-registry-only-listens.html))
with `scripts/push.py`. It identifies itself with the run's GitHub OIDC token, so there is no secret
to store. Once the registry has every file it answers with a receipt, kept as artifact `receipt`.
Stored does not mean published: the registry decides that separately. Without a receipt the job, and so
the run, fails with the reason: a refusal, an answer about another build, a file that no longer matches
the record, or no success within 20 minutes.

- To push again, re-run the `summary` job, not `push`: a token can push only its own attempt, and
  `summary` writes the new attempt's record. Every job's logs and check output go with it again.
- The registry accepts builds from this workflow on `main` only.
- Only runs of `main` push. The job uses the environment `registry-push`, which is limited to `main`
  and which the registry requires in the token. No other job may use it.
- The repository variable `REGISTRY_PUSH` set to `off` turns pushing off, for a fork. Any other value,
  or none, changes nothing. `REGISTRY` overrides the registry's URL.

### Logs and check output

GitHub deletes a run's logs and artifacts after a while, so the registry gets a copy of what people read
([bioc-infrastructure#384](https://github.com/seandavi/bioc-infrastructure/issues/384)). For every job in
the record (all but `summary` and `push`), failed and inherited ones included, `scripts/outputs.py` puts in
artifact `outputs`:

- `<job id>.log.gz`: the job's log;
- `<job id>.check.gz`: a JSON object, file name to text, of the `00check.log`, `00install.out`,
  `*.Rout`, `*.fail`, `00BiocCheck.log`, `build.log` and `environment.tsv` in the job's artifact. A job with none has no
  such file.

`environment.tsv` lists what the job built with: R, then each installed package with its version, the R it was
built under, its repository and, from r-universe, its commit. `.github/actions/environment.R` writes it before
the package's own code runs, and prints it too: a job whose package does not build has no artifact, only a
log. The `docker` jobs have neither this nor `r_revision`.

Longer text loses its middle, and a line in it says how many bytes. The limits are 50 MB for a gzipped log
(and 250 MB before gzip), 4 MB for a check file and 16 MB for all of a job's.

They never hold up the package files. `summary` collects them after it has uploaded `delivery`, and `push`
downloads and sends them, in at most 5 minutes, after it has uploaded `receipt`. Each of these steps may fail
or run out of time, and the run still ends green with its receipt. What would leave less than 2 GB of the
runner's disk free is not collected. The logs together wait for GitHub's rate limit for 5 minutes at most,
and are left out after that: re-run `summary` to send them.

`receipt` is from before they are sent, so its `outputs_missing` lists every log. Artifact `outputs-receipt`
is the registry's answer after them, and lists the logs it still lacks. There is none if the sending was cut
short. A registry whose receipt has no `outputs_missing` does not take logs yet: `push` warns once and sends
none.

## Trust

A package's code runs in `build / *` and `docker / *`, and is assumed to control everything in those
jobs: the files, the artifacts they upload under any name, and what they report. The property we keep
is that **one package cannot affect another package's build**. So:

- Those jobs have a read-only token and cannot request an OIDC token. Only `push` can. The registry
  takes that token as the proof of where a build came from; there is no separate attestation.
- `resolve`, `summary` and `push` run only this repository's code.
- The commit, package, version, R line, image and distribution are decided in `resolve`, before
  package code runs. It reads `DESCRIPTION` as text and accepts only plain values.
- `summary` finds each job's artifact by the id in that job's step list, as GitHub's API reports it,
  and checks its name, time and digest. Only artifacts with a name this workflow gives are downloaded. It copies one file of one exact name out of the zip, without
  unpacking the rest. A link, a path that leads outside, or a second package file refuses the artifact.
- The source job's outputs, an artifact id and a sha256, say what the source package is. Every other job
  takes that one file, checked, to a directory of its own (`.github/actions/get-source`), and nothing
  else the source job uploaded. `summary` checks that the file it reads is that one, and that every job
  was given it.
- Logs and check output are the package's own text, passed on for people to read. `scripts/outputs.py` reads
  the files out of the zip by the same rules, up to a limit, and unpacks nothing to disk. No decision
  depends on them.
- `push` gets those copies (artifacts `delivery` and `outputs`, by the ids `summary` gives), not the package
  jobs' artifacts.
- Other repositories can call `check-package.yml`, which cannot push, and the registry does not rely on that. Its
  allowlist names this repository, by name and id, and the token must be from `build-package.yml` on `main`, started by
  `workflow_dispatch`, in the environment `registry-push`. GitHub writes those claims for the *calling*
  repository, so a caller, a fork or a copy with its own push job gets a 403.
- No job restores or saves a cache, since a package could change what a later build restores.

What this does not check: **a verdict is the package job's own claim**, as it is on r-universe. Package
code could make its job report `OK`. The same goes for the exact R version within its line, for what is
inside a binary, and for a job's word on which source package it was given. That can misreport only the
package itself.

## What a new version breaks

`api-impact.yml` predicts which packages a new version of one package breaks, without building any:

```sh
just impact DelayedArray                 # the newest candidate against the published version, 3.25
just impact DelayedArray 3.25 0.39.8     # against a version you name, if a repository still has it
```

It compares what the two versions export with [scip-r](https://github.com/seandavi/scip-r), then reads the source of
every package that depends on it directly (`Suggests` included). The run's summary lists, surest first:

| `found` | Meaning |
|---|---|
| `import` | Its `NAMESPACE` imports a name that is gone, so it should fail to install. Whatever needs it is in `downstream` |
| `use` | Its R code uses a name that is gone |
| `internal` | Its R code reaches for an internal name (`package:::name`) that is gone |
| `base` | As `use`, for a name R also has: it now gets R's own |
| `headers` | It has the package in `LinkingTo`, and `inst/include` changed |
| `arguments` | It calls a function whose arguments changed, which may be harmless |

Artifact `impact` has the same as JSON, with the address and sha256 of both versions.

**It is a report.** Nothing goes to the registry, and the scheduler neither starts nor follows these runs. It does read [the log](#the-log). **A package it
does not list can still break**: it does not see changed behavior, S4 methods, slots or classes that changed but are still
exported, or code outside `R/` (tests, vignettes, examples). Packages it could not read are named in the summary.

The job runs no package code, has a read-only token and no secrets. scip-r is pinned by commit in `scripts/api_impact.py`
and its test, and everything else in `scripts/api_impact.py.lock`; after changing the pin, run `uv lock --script scripts/api_impact.py`.
`scripts/r_names.txt` is what R 4.6.2 attaches by itself.

### The log

`api-impact-log.yml`, which the scheduler starts, does this every hour, for release and devel, for each new version of a package that a Bioconductor package
depends on: among the registry's candidates, and on CRAN (`origin`). It compares with the version seen before. Each gets a line in
`predictions/<year>-<month>.ndjson` on the branch [`evidence`](https://github.com/seandavi/bioc-package-builder/tree/evidence).

- **It is written before the outcome is known**, so that the predictions can be judged later. Lines are only ever added, and the
  commit gives the time.
- **An update that is predicted to break nothing has a line too** (`affected` is empty), so misses can be counted as well as hits.
  One that could not be compared has an `error`.
- **It starts builds, a few.** `rebuilds/<version>.json` lists the packages that a candidate of the last 7 days probably broke (`import`, `use` or
  `internal`). The [scheduler](scheduler/README.md) builds each once for that version, 20 a day at most, so that a prediction is tested and a break is
  seen now and not at the package's next commit. CRAN's are only logged ([#37](https://github.com/seandavi/bioc-package-builder/issues/37)).
- It holds no outcomes. Those are in the registry, which keeps the build records of every builder.
- **On the 15th, `api-impact-score.yml` judges the month before** and writes `scores/<year>-<month>.md` and `.json` to that branch: right, false
  alarm, missed and not tested, who showed each break first, and our builds against r-universe's for the same commits. The
  [rules](https://github.com/seandavi/bioc-infrastructure/tree/main/notes/records/evidence/change-impact#how-to-judge-the-predictions) were fixed beforehand. A month is scored once.
  At a Bioconductor release, add the new devel version to `DEVEL` in `scripts/scorecard.py`; it refuses to run until then.
- A run stops after 20 minutes; what is left waits for the next one. After a Bioconductor release that takes many runs.

The job that reads package source has a read-only token. A second one, which reads none, checks that it got JSON and commits it.

## Use

```sh
just build https://git.bioconductor.org/packages/BiocBaseUtils   # one package, devel
just build https://git.bioconductor.org/packages/BiocBaseUtils RELEASE_3_24  # release
just build https://github.com/you/pkg devel "macos windows"       # GitHub repo, Linux only
just build-all                                                    # every line in packages.txt
just runs; just fetch <run-id>
```

Dispatching needs write access to the repository. Otherwise fork it, enable the fork's
workflows in its Actions tab, and point `gh` at the fork with
`gh repo set-default <you>/bioc-package-builder`. The registry refuses a fork's builds, so set its
repository variable `REGISTRY_PUSH` to `off`.

[`just`](https://github.com/casey/just) is optional: each recipe is one `gh` command, e.g.
`gh workflow run build-package.yml -f repository=<url> -f ref=<branch|sha>`. The workflow
also takes `subdir`, `skip`, `universe`, `branch` (the branch the commit is on, required when `ref` is
a sha), `memory` and `run_id` (shown in the run name). The URL must be `https`.

Every Linux container (`source`, `linux`, `bioc-checks`, `docker`) may use 12 GB of a runner's 16, as in
r-universe's Bioconductor checks: a package that needs more fails, instead of taking the runner down. The
input `memory` changes that for one run (`-f memory=28g`); on larger runners, change its default in
`build-package.yml`. Windows and macOS jobs have no limit.

`skip` takes any of `linux`, `windows`, `macos` and `docker`. To take dependencies from another
r-universe, add `-f universe=<name>`.

Tests: `just test`.

## License

[MIT](LICENSE). The actions copied from r-universe are by Jeroen Ooms, also under [MIT](.github/actions/LICENSE).
