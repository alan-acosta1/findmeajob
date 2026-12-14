#!/bin/bash
# Install the nightly findmeajob description sync on this Mac (runs at 2:30 AM, or on wake if asleep).
#   curl -fsSL https://raw.githubusercontent.com/alan-acosta1/findmeajob/main/pipeline/mac/install.sh | bash
set -euo pipefail

LABEL="com.findmeajob.descriptions"
REPO_DIR="${FINDMEAJOB_DIR:-$HOME/.findmeajob-sync}"
REMOTE="${FINDMEAJOB_REMOTE:-https://github.com/alan-acosta1/findmeajob.git}"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG="$HOME/Library/Logs/findmeajob-descriptions.log"

[ "$(uname)" = "Darwin" ] || { echo "This installer is for macOS."; exit 1; }
command -v git >/dev/null || { echo "git is missing. Run: xcode-select --install   then run this installer again."; exit 1; }
[ -x /usr/bin/python3 ] && /usr/bin/python3 -c 'import ssl' 2>/dev/null || {
  echo "Python 3 is missing. Run: xcode-select --install   then run this installer again."; exit 1; }

if [ ! -d "$REPO_DIR/.git" ]; then
  echo "Cloning the repo into $REPO_DIR ..."
  git clone -q "$REMOTE" "$REPO_DIR"
else
  git -C "$REPO_DIR" fetch -q origin main && git -C "$REPO_DIR" reset -q --hard origin/main
fi

echo "Checking that this Mac can push to GitHub ..."
if ! git -C "$REPO_DIR" push --dry-run -q origin HEAD:main 2>/dev/null; then
  cat <<MSG
This Mac can't push to GitHub yet. Sign in once, then run the installer again:
  brew install gh && gh auth login        (choose GitHub.com, HTTPS, and "Login with a web browser")
  gh auth setup-git
No Homebrew? Install it from https://brew.sh first.
MSG
  exit 1
fi

mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
cat > "$PLIST" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/bin/caffeinate</string><string>-i</string>
    <string>/bin/bash</string><string>$REPO_DIR/pipeline/mac/sync.sh</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>FINDMEAJOB_DIR</key><string>$REPO_DIR</string>
    <key>FINDMEAJOB_REMOTE</key><string>$REMOTE</string>
  </dict>
  <key>StartCalendarInterval</key>
  <dict><key>Hour</key><integer>2</integer><key>Minute</key><integer>30</integer></dict>
  <key>StandardOutPath</key><string>$LOG</string>
  <key>StandardErrorPath</key><string>$LOG</string>
  <key>LowPriorityIO</key><true/>
  <key>Nice</key><integer>10</integer>
</dict>
</plist>
PL

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"

cat <<MSG
Installed. It runs every night at 2:30 AM (or when the Mac wakes up, if it was asleep).
  Run it now:   launchctl kickstart gui/$(id -u)/$LABEL
  Watch it:     tail -f "$LOG"
  Uninstall:    bash "$REPO_DIR/pipeline/mac/uninstall.sh"
MSG
