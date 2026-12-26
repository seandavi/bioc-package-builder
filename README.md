# Evidence

Written by [`api-impact-log.yml`](https://github.com/seandavi/bioc-package-builder/blob/main/.github/workflows/api-impact-log.yml) every hour. Do not edit it by hand.

- `predictions/<year>-<month>.ndjson`: for each new version of a package among the registry's candidates that others depend on, what it was
  predicted to break, written before the builds tell. Lines are only added. An empty `affected` predicts that nothing breaks;
  `error` says why there is no prediction. Fields: the [README](https://github.com/seandavi/bioc-package-builder#what-a-new-version-breaks).
- `seen/<bioc_version>.json`: the versions at the last run.

Not here: what happened. The registry keeps every builder's build records.
