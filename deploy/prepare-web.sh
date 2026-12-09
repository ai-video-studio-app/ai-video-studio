#!/bin/bash
# Copies the current Flutter web build into ./web so the Docker image can serve it.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
SRC=${1:-$HOME/projects/ai-video-studio-app/app/build/web}
rm -rf "$ROOT/web"
mkdir -p "$ROOT/web"
cp -a "$SRC"/. "$ROOT/web"/
echo "web bundle copied from $SRC ($(du -sh "$ROOT/web" | cut -f1))"
