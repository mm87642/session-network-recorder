#!/usr/bin/env bash
# Builds the zip to upload to the Chrome Web Store (only what the extension needs at run time).
set -euo pipefail
cd "$(dirname "$0")/.."
version=$(python3 -c "import json;print(json.load(open('manifest.json'))['version'])")
mkdir -p dist
out="dist/session-network-recorder-$version.zip"
rm -f "$out"
zip -q -r "$out" manifest.json ui.css icons src popup viewer options LICENSE PRIVACY.md -x '*.DS_Store'
echo "$out"
unzip -l "$out" | tail -1
