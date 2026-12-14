#!/bin/bash
# Remove the nightly findmeajob description sync from this Mac.
set -uo pipefail
LABEL="com.findmeajob.descriptions"
REPO_DIR="${FINDMEAJOB_DIR:-$HOME/.findmeajob-sync}"
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null
rm -f "$HOME/Library/LaunchAgents/$LABEL.plist"
# The sync clone is only used by this job; remove it (it never holds your own changes).
if [ -d "$REPO_DIR/.git" ] && [ "$(basename "$REPO_DIR")" = ".findmeajob-sync" ]; then
  rm -rf "$REPO_DIR"
fi
echo "Uninstalled. The log stays at ~/Library/Logs/findmeajob-descriptions.log (delete it if you like)."
