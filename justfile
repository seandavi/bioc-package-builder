# Dispatch one build: just build https://git.bioconductor.org/packages/BiocBaseUtils
build repository ref="devel" skip="":
    gh workflow run build-package.yml -f repository={{repository}} -f ref={{ref}} -f skip="{{skip}}"

# Dispatch a build per line of packages.txt (name, optional ref)
build-all:
    while read -r pkg ref; do just build "https://git.bioconductor.org/packages/$pkg" "${ref:-devel}"; done < packages.txt

# Predict which packages a new version breaks: just impact DelayedArray
impact package bioc="3.25" old="" new="":
    gh workflow run api-impact.yml -f package={{package}} -f bioc_version={{bioc}} -f old="{{old}}" -f new="{{new}}"

# Recent runs
runs:
    gh run list --workflow build-package.yml --limit 10

# Download every artifact of a run into runs/<id>/
fetch id:
    gh run download {{id}} --dir runs/{{id}}

# What CI runs, for the scheduler (once first: cd scheduler && npm ci). The script tests are `just test`
check:
    cd scheduler && npm run typecheck && npm test && npm run check:deploy

# Unit tests of the scripts
test:
    python3 scripts/test_resolve.py
    python3 scripts/test_record.py
    python3 scripts/test_outputs.py
    python3 scripts/test_push.py
    uv run scripts/test_api_impact.py
    uv run --with duckdb --no-project scripts/test_scorecard.py
