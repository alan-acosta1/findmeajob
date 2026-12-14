#!/bin/bash
# findmeajob: read Workday job descriptions from this Mac and push them to the repo.
# Workday refuses GitHub's servers but answers home connections, so this runs nightly via launchd
# (see install.sh). It reads slowly (one posting every 3 seconds), stops if Workday asks it to slow
# down, skips postings that already have a description, and commits only the description files:
#   pipeline/state/descriptions.json and web/data/desc/*.json
# The 6-hourly GitHub Action copies the new skills onto the jobs at its next run.
set -euo pipefail

REPO_DIR="${FINDMEAJOB_DIR:-$HOME/.findmeajob-sync}"
REMOTE="${FINDMEAJOB_REMOTE:-https://github.com/alan-acosta1/findmeajob.git}"
MAX="${FINDMEAJOB_MAX:-800}"        # postings per night (about 40 minutes at 3 s each)
PY=/usr/bin/python3
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"

echo "=== $(date) findmeajob description sync"
if [ ! -d "$REPO_DIR/.git" ]; then
  git clone -q "$REMOTE" "$REPO_DIR"
fi
cd "$REPO_DIR"
git fetch -q origin main
git reset -q --hard origin/main    # this clone is only for the sync; never edit it by hand

RESULTS="$(mktemp "${TMPDIR:-/tmp}/findmeajob.XXXXXX")"
trap 'rm -f "$RESULTS"' EXIT
"$PY" pipeline/descriptions.py collect --results "$RESULTS" --max "$MAX"

# Merge onto the newest main and push; if the GitHub Action pushed meanwhile, redo on top of it.
for attempt in 1 2 3 4 5; do
  git fetch -q origin main
  git reset -q --hard origin/main
  added=$("$PY" pipeline/descriptions.py apply --results "$RESULTS")
  git add pipeline/state/descriptions.json web/data/desc
  if git diff --cached --quiet; then
    echo "Nothing new to push."
    exit 0
  fi
  git -c user.name="findmeajob-mac" -c user.email="findmeajob-mac@users.noreply.github.com" \
    commit -q -m "Add ${added} job descriptions read from Mac ($(date +%Y-%m-%d))"
  if git push -q origin HEAD:main; then
    echo "Pushed ${added} new descriptions."
    exit 0
  fi
  echo "Push rejected (the repo changed meanwhile); retrying."
  sleep $((attempt * 30))
done
echo "Gave up pushing after 5 tries." >&2
exit 1
