#!/usr/bin/env bash
# Build the Python posture server as a PyInstaller one-dir bundle and copy it
# into the Tauri app's resources folder, where tauri.conf.json bundles it.
#
# Run from the repo root:   scripts/build-server.sh
set -euo pipefail

if [[ ! -f server.py ]]; then
    echo "error: run this from the repo root (server.py not found)" >&2
    exit 1
fi

PYINSTALLER=.venv/bin/pyinstaller
if [[ ! -x "$PYINSTALLER" ]]; then
    echo "error: $PYINSTALLER not found; run: .venv/bin/pip install -r requirements-dev.txt" >&2
    exit 1
fi

DEST=pet-window/src-tauri/resources/posture-server

# The old one-file build left a FILE at dist/posture-server. The one-dir build
# needs a folder there, so clear both build/ and that path first.
rm -rf build dist/posture-server

"$PYINSTALLER" --onedir --name posture-server --collect-data cv2 --noconfirm server.py

# Replace any old copy. cp -R keeps the relative symlinks in _internal/ as
# symlinks and keeps file modes, so the executable bit survives.
rm -rf "$DEST"
mkdir -p "$(dirname "$DEST")"
cp -R dist/posture-server "$DEST"

echo
echo "Copied to $DEST"
du -sh "$DEST"
if [[ -x "$DEST/posture-server" ]]; then
    echo "OK: $DEST/posture-server is executable"
else
    echo "error: $DEST/posture-server is missing or not executable" >&2
    exit 1
fi
