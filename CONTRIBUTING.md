# Contributing

Bug reports, questions and pull requests are welcome.

## Report a problem

[Open an issue](https://github.com/seandavi/bioc-package-builder/issues) with a link to the run, the job that
failed and what you expected. First check whether the package fails the same way with `R CMD check` on your
machine: if it does, the problem is probably in the package or one of its dependencies.

If you found a way to push to the registry from elsewhere, or for one package to affect another's build, do not
open an issue. Write to seandavi@gmail.com.

## Change something

1. For anything larger than a small fix, open an issue first.
2. Read "Trust" in the [README](README.md#trust) before you change a workflow or an action.
3. Work on a branch of your fork and open a pull request into `main`. Say what changed, why, and how you tested it.

`main` is live: builds run from it, and other repositories call `check-package.yml@main`. So its inputs and their
defaults should keep working for the people who already use them.

### Tests

```sh
just test                  # the scripts; needs Python 3.11 or later, uv, and GNU sed
(cd scheduler && npm ci)   # once
just check                 # the scheduler
```

CI runs only the scheduler's tests, so run `just test` yourself after a change in `scripts/`.

### Try a workflow change

In your fork, enable Actions, set the repository variable `REGISTRY_PUSH` to `off`, and build a small package from
your branch:

```sh
gh workflow run build-package.yml --repo <you>/bioc-package-builder --ref <your-branch> \
  -f repository=https://git.bioconductor.org/packages/BiocBaseUtils -f ref=devel
```

For `check-package.yml`, call `<you>/bioc-package-builder/.github/workflows/check-package.yml@<your-branch>` from a
public repository that has a package.

### Actions copied from r-universe

Most of `.github/actions` comes from [r-universe-org/actions](https://github.com/r-universe-org/actions). If a fix would help
r-universe too, propose it there as well. Mark changes here with `Local change` and list them in
[its README](.github/actions/README.md).

## License

Contributions are under the repository's [MIT license](LICENSE).
