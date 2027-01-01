# AGENTS.md

Builds and checks Bioconductor packages on GitHub Actions with r-universe's container image and
copies of its actions, and pushes finished builds to the Bioconductor registry. Read
[README.md](README.md) first, especially "Trust", and [scheduler/README.md](scheduler/README.md).

## Layout

- `.github/workflows/build-package.yml`: the dispatched build. `rubuild.yml` and `docker.yml` are
  the reusable jobs it calls.
- `.github/workflows/check-package.yml`: the same build for other repositories to call. Its inputs are a
  public interface, and it must never push, write a record or have `id-token`.
- `.github/actions/`: r-universe's actions, vendored; see its README for the local changes.
- `.github/workflows/api-impact*.yml`: predict which packages a new version breaks.
- `scripts/`: Python and shell behind the workflows, with `test_*.py` beside them.
- `scheduler/`: Cloudflare Worker (Hono, one Durable Object) that decides what to build.
- `justfile`: dispatching builds (`just build`, `build-all`, `impact`, `runs`, `fetch`) and checks.

## Checks

```sh
(cd scheduler && npm ci)   # once
just check                 # scheduler typecheck, tests and `wrangler deploy --dry-run`, as CI does
just test                  # tests of scripts/; CI does not run these
```

CI (`.github/workflows/scheduler-test.yml`) covers only `scheduler/`, so run `just test` yourself
when you change `scripts/`. `scripts/test_record.py` uses GNU `sed -i` and fails with macOS's `sed`.

## Rules

- Package code runs in the `build` and `docker` jobs and is assumed to control them. Those jobs
  keep a read-only token, no OIDC token and no caches. Only `push` may have `id-token: write`.
  See README "Trust" before changing a workflow.
- Actions are pinned by commit.
- `record.py` parses job names, and the registry accepts builds from `build-package.yml` on
  `main` only, so renaming jobs or workflows has outside effects.
- `scripts/resolve.py` (`BRANCHES`) names the R version and images per Bioconductor branch; change
  it, and the README table, at a Bioconductor release.
- `scripts/` files are checked out without CRLF conversion (`.gitattributes`); keep it that way.

## Git and PRs

Work on a branch and open a PR into `main`; say what changed, why and how it was tested. `main` is
live: the scheduler dispatches builds from it and Cloudflare deploys from it if connected.
