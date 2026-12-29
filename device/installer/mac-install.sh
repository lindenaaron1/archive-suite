#!/bin/sh
# Archive Suite Helper @VERSION@ for a Mac: installs it, or brings it up to date, for the signed-in user.
#
# It asks for no administrator and no password. It puts on this Mac:
#   ~/Applications/Archive Suite Helper/    the helper: Node.js @NODE_VERSION@ as its makers ship it, and one script
# and the helper itself makes later, when you connect it with your archive:
#   ~/Library/LaunchAgents/archive-suite-helper.plist      the background job
#   ~/Library/Application Support/Archive Suite Helper/    its notes and its log
#   one entry "archive-suite-helper" in your keychain      the key for your archive
# "Remove Archive Suite Helper" in the first folder takes all of it away again.
#
# Everything is inside one function that is called in the last line, so that a download that broke off does nothing.
set -eu

main() {
  NAME="Archive Suite Helper"
  NODE_VERSION="@NODE_VERSION@"
  say() { printf '%s\n' "$*"; }
  fail() { say ""; say "Not installed: $*"; exit 1; }

  [ "$(uname -s)" = "Darwin" ] || fail "this installer is for a Mac."
  [ -n "${HOME:-}" ] && [ -d "$HOME" ] || fail "this user has no home folder."
  [ "$(id -u)" != "0" ] || fail "run it as yourself, not with sudo."
  case "$(uname -m)" in
    arm64) ARCH="arm64"; SHA="@SHA_ARM64@" ;;
    x86_64) ARCH="x64"; SHA="@SHA_X64@" ;;
    *) fail "this kind of Mac is not known to the installer." ;;
  esac
  # Node.js @NODE_VERSION@ starts on macOS 13.5 and newer.
  SYSTEM="$(sw_vers -productVersion 2>/dev/null || echo 0)"
  MAJOR="${SYSTEM%%.*}"
  case "$SYSTEM" in
    *.*) MINOR="${SYSTEM#*.}"; MINOR="${MINOR%%.*}" ;;
    *) MINOR=0 ;;
  esac
  case "$MAJOR$MINOR" in
    ''|*[!0-9]*) fail "the version of macOS could not be read ($SYSTEM)." ;;
  esac
  [ "$MAJOR" -gt 13 ] || { [ "$MAJOR" -eq 13 ] && [ "$MINOR" -ge 5 ]; } || fail "the helper needs macOS 13.5 or newer. This Mac has $SYSTEM."

  APP="$HOME/Applications/$NAME"
  NODE="$APP/node/bin/node"
  TMP="$(mktemp -d "${TMPDIR:-/tmp}/archive-suite-helper.XXXXXX")"
  trap 'rm -rf "$TMP"' EXIT

  say "Installing $NAME @VERSION@ for $(id -un)."

  # Node.js comes from its makers and is used only if it is exactly the file that was expected.
  if [ -x "$NODE" ] && [ "$("$NODE" --version 2>/dev/null || true)" = "v$NODE_VERSION" ]; then
    say "Node.js $NODE_VERSION is here already."
    FRESH_NODE=""
  else
    FILE="node-v$NODE_VERSION-darwin-$ARCH"
    say "Fetching Node.js $NODE_VERSION from nodejs.org (about 50 MB)."
    curl --fail --location --silent --show-error --proto '=https' --tlsv1.2 --retry 3 --output "$TMP/node.tar.gz" "${ARCHIVE_SUITE_HELPER_NODE_FROM:-@NODE_FROM@}/$FILE.tar.gz" || fail "Node.js could not be fetched. Is this Mac online?"
    [ "$(shasum -a 256 "$TMP/node.tar.gz" | cut -d' ' -f1)" = "$SHA" ] || fail "the file from nodejs.org is not the one that was expected. Nothing of it was used."
    tar -xzf "$TMP/node.tar.gz" -C "$TMP" "$FILE/bin/node" "$FILE/LICENSE"
    FRESH_NODE="$TMP/$FILE"
  fi

  # The helper's own script, written out from this file and compared with its fingerprint.
  cat > "$TMP/helper.mjs" <<'END_OF_THE_SCRIPT_OF_ARCHIVE_SUITE_HELPER'
@HELPER_SCRIPT@
END_OF_THE_SCRIPT_OF_ARCHIVE_SUITE_HELPER
  [ "$(shasum -a 256 "$TMP/helper.mjs" | cut -d' ' -f1)" = "@HELPER_SHA256@" ] || fail "this installer is damaged. Download it once more."

  # An older version that is running now is ended first.
  if [ -x "$NODE" ] && [ -f "$APP/helper.mjs" ]; then
    "$NODE" --disable-warning=ExperimentalWarning "$APP/helper.mjs" stop >/dev/null 2>&1 || true
  fi

  mkdir -p "$APP/node/bin"
  if [ -n "$FRESH_NODE" ]; then
    # Put in place in one step. The file keeps the signature of its makers, and with it the permission
    # you gave it in System Settings.
    cp "$FRESH_NODE/bin/node" "$APP/node/bin/node.new"
    chmod 755 "$APP/node/bin/node.new"
    mv -f "$APP/node/bin/node.new" "$NODE"
    cp "$FRESH_NODE/LICENSE" "$APP/LICENSE-Node.js.txt"
  fi
  cp "$TMP/helper.mjs" "$APP/helper.mjs.new"
  mv -f "$APP/helper.mjs.new" "$APP/helper.mjs"
  "$NODE" --disable-warning=ExperimentalWarning "$APP/helper.mjs" version >/dev/null || fail "the helper does not start on this Mac."

  cat > "$APP/NOTICES.txt" <<'END_OF_NOTICES'
Archive Suite Helper @VERSION@

The helper is open source under the MIT licence (LICENSE.txt). Its source is in the folder "device" of the Archive Suite repository.

This folder also holds Node.js @NODE_VERSION@, unchanged, as published at @NODE_FROM@/ .
Node.js and the software inside it are under the licences in LICENSE-Node.js.txt.
Node.js also holds SQLite, which is in the public domain.
END_OF_NOTICES
  cat > "$APP/LICENSE.txt" <<'END_OF_LICENCE'
@LICENCE@
END_OF_LICENCE

  # A double-click on this opens the helper's page in the browser.
  BUNDLE="$APP/$NAME.app"
  mkdir -p "$BUNDLE/Contents/MacOS"
  cat > "$BUNDLE/Contents/Info.plist" <<'END_OF_INFO'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>Archive Suite Helper</string>
  <key>CFBundleDisplayName</key><string>Archive Suite Helper</string>
  <key>CFBundleIdentifier</key><string>archive-suite.helper</string>
  <key>CFBundleExecutable</key><string>open-helper</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>@VERSION@</string>
  <key>CFBundleVersion</key><string>@VERSION@</string>
  <key>LSUIElement</key><true/>
</dict>
</plist>
END_OF_INFO
  cat > "$BUNDLE/Contents/MacOS/open-helper" <<'END_OF_OPEN'
#!/bin/sh
APP="$HOME/Applications/Archive Suite Helper"
exec "$APP/node/bin/node" --disable-warning=ExperimentalWarning "$APP/helper.mjs" open
END_OF_OPEN
  chmod 755 "$BUNDLE/Contents/MacOS/open-helper"

  cat > "$APP/Remove $NAME.command" <<'END_OF_REMOVE'
#!/bin/sh
# Takes Archive Suite Helper away from this Mac: its background job, its notes, its key in the keychain, and its files.
[ -n "${HOME:-}" ] || exit 1
APP="$HOME/Applications/Archive Suite Helper"
if [ -x "$APP/node/bin/node" ] && [ -f "$APP/helper.mjs" ]; then
  "$APP/node/bin/node" --disable-warning=ExperimentalWarning "$APP/helper.mjs" remove
fi
rm -f "$HOME/Library/LaunchAgents/archive-suite-helper.plist"
# The files of the helper by their names, and each folder only if nothing else is in it: a file of your own that you
# put there stays. ".DS_Store" is a note that the Finder makes in a folder it has shown.
BUNDLE="$APP/Archive Suite Helper.app"
rm -f "$APP/helper.mjs" "$APP/helper.mjs.new" "$APP/NOTICES.txt" "$APP/LICENSE.txt" "$APP/LICENSE-Node.js.txt"
rm -f "$APP/node/bin/node" "$APP/node/bin/node.new"
rm -f "$BUNDLE/Contents/Info.plist" "$BUNDLE/Contents/MacOS/open-helper"
rm -f "$APP/Remove Archive Suite Helper.command"
for FOLDER in "$APP/node/bin" "$APP/node" "$BUNDLE/Contents/MacOS" "$BUNDLE/Contents" "$BUNDLE" "$APP"; do
  [ -d "$FOLDER" ] || continue
  rm -f "$FOLDER/.DS_Store"
  rmdir "$FOLDER" 2>/dev/null || true
done
echo ""
if [ -d "$APP" ]; then
  echo "Archive Suite Helper is removed. Its folder holds files that are not the helper's, so they were left where they are:"
  echo "  $APP"
  echo "What is in your archive stays there."
else
  echo "Archive Suite Helper is removed. What is in your archive stays there."
fi
echo "One thing is left for you: open System Settings, Privacy & Security, Full Disk Access."
echo "If \"node\" stands in the list there, select it and click the Remove button (-)."
echo "Some systems don't show it. Then nothing is left to do: the file that had the right is deleted."
END_OF_REMOVE
  chmod 755 "$APP/Remove $NAME.command"

  # A Mac that was connected before gets its background job again.
  "$NODE" --disable-warning=ExperimentalWarning "$APP/helper.mjs" installed || true

  say ""
  say "$NAME is installed in: $APP"
  if [ "${ARCHIVE_SUITE_HELPER_NO_OPEN:-}" = "1" ]; then
    say "Open \"$NAME\" in that folder to set it up."
  else
    say "Its page opens in your browser now. Paste the line from the web page of your archive there."
    say "Later you find it in Finder: Go, Home, Applications, $NAME."
    open "$BUNDLE" || say "Open \"$NAME\" in that folder to set it up."
  fi
}

main "$@"
