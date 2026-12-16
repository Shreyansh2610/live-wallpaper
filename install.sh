#!/usr/bin/env bash
set -euo pipefail

UUID="live-video-wallpaper@shreyansh.local"
SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEST_DIR="${HOME}/.local/share/gnome-shell/extensions/${UUID}"

echo "Compiling GSettings schemas..."
glib-compile-schemas "${SRC_DIR}/schemas"

echo "Installing extension to ${DEST_DIR}..."
rm -rf "${DEST_DIR}"
mkdir -p "${DEST_DIR}"
cp -r "${SRC_DIR}/metadata.json" "${SRC_DIR}/extension.js" "${SRC_DIR}/prefs.js" \
      "${SRC_DIR}/videoPlayer.js" "${SRC_DIR}/videoWorker.js" "${SRC_DIR}/wallpaperManager.js" \
      "${SRC_DIR}/schemas" "${DEST_DIR}/"

echo "Enabling extension ${UUID}..."
gnome-extensions enable "${UUID}" || echo "Note: Log out and log back in (or restart GNOME Shell) if the extension is not yet loaded."

echo "Done! Extension installed and enabled."
