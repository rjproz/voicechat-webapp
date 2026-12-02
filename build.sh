#!/usr/bin/env bash
#
# Builds the VoiceMesh Docker image for a linux/amd64 (Ubuntu AMD) server and
# writes the deployable image into ./build.
#
#   build/voicechat-image.tar.gz
#   build/run.sh                 (maintained launcher, not generated)
#
# Usage:
#   ./build.sh
#
# Overridable:
#   IMAGE     image tag            (default voicechat:latest)
#   PLATFORM  target platform      (default linux/amd64)
#   OUT_DIR   output directory     (default build)

# If started with sh/dash (for example `sh build.sh`), re-exec under bash.
if [ -z "${BASH_VERSION:-}" ]; then
  if command -v bash >/dev/null 2>&1; then
    exec bash "$0" "$@"
  fi
  echo "[build] error: bash is required to run this script." >&2
  exit 1
fi

set -euo pipefail
cd -- "$(dirname -- "$0")"

IMAGE="${IMAGE:-voicechat:latest}"
PLATFORM="${PLATFORM:-linux/amd64}"
OUT_DIR="${OUT_DIR:-build}"
TARBALL_NAME="voicechat-image.tar.gz"
RUN_SH_SRC="$PWD/build/run.sh"
README_SRC="$PWD/build/README.md"

log() { printf '[build] %s\n' "$*"; }
die() { printf '[build] error: %s\n' "$*" >&2; exit 1; }

command -v docker >/dev/null 2>&1 || die "docker is not installed."
docker info >/dev/null 2>&1 || die "the Docker daemon is not running."

[ -f app/package-lock.json ] || die "app/package-lock.json is missing. Run 'npm install' inside app/ first."
[ -f "$RUN_SH_SRC" ] || die "build/run.sh is missing."
[ -f "$README_SRC" ] || die "build/README.md is missing."

ARCH="$(uname -m)"
if [ "$ARCH" != "x86_64" ] && [ "$ARCH" != "amd64" ]; then
  log "host is $ARCH; building $PLATFORM with emulation (buildx)."
fi

mkdir -p "$OUT_DIR"

log "building $IMAGE for $PLATFORM ..."
if docker buildx version >/dev/null 2>&1; then
  docker buildx build \
    --platform "$PLATFORM" \
    --tag "$IMAGE" \
    --load \
    app
else
  log "buildx not found; falling back to docker build."
  docker build --platform "$PLATFORM" --tag "$IMAGE" app
fi

log "exporting image to $OUT_DIR/$TARBALL_NAME ..."
# Write to a temp file first so an interrupted export never leaves a broken image.
docker save "$IMAGE" | gzip -9 > "$OUT_DIR/$TARBALL_NAME.tmp"
mv "$OUT_DIR/$TARBALL_NAME.tmp" "$OUT_DIR/$TARBALL_NAME"

# build/run.sh is the maintained launcher. Only copy it when building into a
# different output directory, and never overwrite the source with itself.
RUN_SH_DEST="$OUT_DIR/run.sh"
if [ ! -f "$RUN_SH_DEST" ] || ! cmp -s "$RUN_SH_SRC" "$RUN_SH_DEST"; then
  install -m 0755 "$RUN_SH_SRC" "$RUN_SH_DEST"
fi

README_DEST="$OUT_DIR/README.md"
if [ ! -f "$README_DEST" ] || ! cmp -s "$README_SRC" "$README_DEST"; then
  install -m 0644 "$README_SRC" "$README_DEST"
fi

log "done."
log "deploy with:"
log "  scp -r $OUT_DIR ubuntu@your-server:~/"
log "  ssh ubuntu@your-server 'cd ~/$OUT_DIR && ./run.sh -p /voicechat/'"
printf '\n'
ls -lh "$OUT_DIR/$TARBALL_NAME" "$OUT_DIR/run.sh" "$OUT_DIR/README.md"
