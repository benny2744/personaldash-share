#!/usr/bin/env bash
# Publish a built native-chat bundle into the Hermes Dashboard web root.
#
# The native chat shell is served from
#   <hermes-root>/hermes_cli/web_dist/native-chat-assets/
# which rides the existing /hermes/* route (dashboard-router → 127.0.0.1:9119);
# the SPA catch-all serves any real file under web_dist (with a traversal
# guard), so no new mount or Caddy route is needed.
#
# Hermes upgrades rebuild web_dist and may delete this subdirectory — re-run
# this script after every Hermes upgrade (see docs/hermes-native/README.md).
#
# Usage: publish-native-assets.sh <dist-native-chat-dir>
#   <dist-native-chat-dir> must contain manifest.json + native-chat.js.
set -euo pipefail

SRC="${1:?usage: publish-native-assets.sh <dist-native-chat-dir>}"
HERMES_ROOT="${HERMES_ROOT:-$HOME/.hermes/hermes-agent}"
DEST_PARENT="$HERMES_ROOT/hermes_cli/web_dist"
DEST="$DEST_PARENT/native-chat-assets"
BACKUP_PARENT="${NATIVE_ASSETS_BACKUP_DIR:-$HOME/hermes-native-assets/releases}"

for f in manifest.json native-chat.js; do
  [ -f "$SRC/$f" ] || { echo "error: $SRC/$f missing — not a dist-native-chat dir" >&2; exit 1; }
done
[ -d "$DEST_PARENT" ] || { echo "error: $DEST_PARENT missing — is Hermes installed at $HERMES_ROOT?" >&2; exit 1; }
# Never follow a symlinked destination out of web_dist.
[ ! -L "$DEST" ] || { echo "error: $DEST is a symlink — refusing" >&2; exit 1; }

STAMP="$(date +%Y%m%dT%H%M%S)"
mkdir -p "$BACKUP_PARENT"
if [ -d "$DEST" ]; then
  cp -a "$DEST" "$BACKUP_PARENT/native-chat-assets-$STAMP"
  echo "backed up previous bundle → $BACKUP_PARENT/native-chat-assets-$STAMP"
fi

rm -rf "$DEST.tmp"
mkdir -p "$DEST.tmp"
cp -a "$SRC"/. "$DEST.tmp"/
# The entry and CSS keep stable names, so publish their public content hash as
# the manifest cache-key version. WorkDash appends only this non-secret
# version to asset URLs; hashed chunks keep their own content-addressed names.
ASSET_VERSION="$(sha256sum "$DEST.tmp/native-chat.js" | cut -c1-16)"
ASSET_VERSION="$ASSET_VERSION" node -e '
  const fs = require("node:fs");
  const path = process.argv[1];
  const manifest = JSON.parse(fs.readFileSync(path, "utf8"));
  manifest.version = process.env.ASSET_VERSION;
  fs.writeFileSync(path, `${JSON.stringify(manifest)}\n`);
' "$DEST.tmp/manifest.json"
# Atomic-ish swap: short window, same filesystem.
rm -rf "$DEST.old"
[ ! -d "$DEST" ] || mv "$DEST" "$DEST.old"
mv "$DEST.tmp" "$DEST"
rm -rf "$DEST.old"

echo "published $(ls "$DEST" | wc -l) files → $DEST"
cat "$DEST/manifest.json"
