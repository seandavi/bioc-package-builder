# Vendored r-universe actions

Copied from [r-universe-org/actions](https://github.com/r-universe-org/actions) at commit
`f2bcdeb07a19d2d92ad1a0524fb197e550753187` (v12), by Jeroen Ooms, MIT license (`LICENSE`). Only the
actions `rubuild.yml` uses are here.

They are copied, not referenced, because upstream saves tool caches after package code has run and
calls other actions by tag. Our changes, each marked `Local change` in the file:

- no `actions/cache` steps (`macos-prep`, `windows-prep`);
- every action they call is pinned by commit;
- the `*-prep` actions do not download the source package. `get-source`, which is ours, does, to
  `source-package/`, so `macos-check`, `windows-check` and `bioc-check` allow for that directory;
- downloads of a fixed version are checked against a sha256 by `download.sh`, also ours, and `rustup` is
  a fixed version; the branches for R versions we do not build on are gone;
- `_R_INSTALL_TIME_PATCHES_` is not set (`windows-prep`): it applied patches from a plain http URL;
- `getdeps.R` also reports R's revision and calls `environment.R`, which is ours, and `store-package` keeps
  the file it writes;
- file names reach the shell as environment variables, not pasted into the script.

To see them all: `diff -r <upstream checkout> .github/actions`. To update, copy the new versions
over these and make the changes again.
