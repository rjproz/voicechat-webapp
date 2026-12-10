#!/usr/bin/env bash
#
# VoiceMesh server bootstrap for an Ubuntu AMD64 (x86_64) machine.
#
# Place this next to voicechat-image.tar.gz and run:
#   ./run.sh
#   ./run.sh -p /voicechat/
#
# It loads the image, starts the container detached, and exits. The container
# keeps running without a login session, but it does not auto-start after a
# reboot or Docker daemon restart (no restart policy).
#
# Usage:
#   ./run.sh [-p|--path <base-path>] [-h|--help]
#
# The optional base path maps the app under a reverse-proxy subpath. Extra
# slashes are ignored: "voicechat", "/voicechat/", and "//voicechat//" all
# become "/voicechat". Requests then live at http://host:6102/voicechat/.
#
# Optional environment:
#   PORT=6102                  host port
#   BASE_PATH=/                public base URI path (the -p flag overrides it)
#   CONTAINER_NAME=voicechat   docker container name
#   IMAGE=voicechat:latest     image tag inside the archive
#   CERT_DIR=/etc/voice-mesh   directory with fullchain.pem + privkey.pem
#                              (enables HTTPS, required for mic on LAN IPs)
#   ROOM_GRACE_MS=90000        reconnect grace before an empty room is wiped
#   MAX_ROOM_SIZE=20           maximum people per room (mesh)
#   STUN_URLS="stun:...,..."   comma-separated STUN servers
#   ALLOW_ANY_ORIGIN=1         allow proxy-rewritten Host headers
#   PUBLIC_ORIGIN=https://...  public scheme + host for canonical/OG/sitemap
#                              (defaults to request headers)

# If started with sh/dash (for example `sh run.sh`), re-exec under bash because
# this script uses bash-only features such as pipefail and arrays.
if [ -z "${BASH_VERSION:-}" ]; then
  if command -v bash >/dev/null 2>&1; then
    exec bash "$0" "$@"
  fi
  echo "[voice-mesh] error: bash is required to run this script." >&2
  exit 1
fi

set -euo pipefail
cd -- "$(dirname -- "$0")"

IMAGE="${IMAGE:-voicechat:latest}"
CONTAINER_NAME="${CONTAINER_NAME:-voicechat}"
HOST_PORT="${PORT:-6102}"
CONTAINER_PORT=6102
BASE_PATH="${BASE_PATH:-/}"

log() { printf '[voice-mesh] %s\n' "$*"; }
die() { printf '[voice-mesh] error: %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
Usage: ./run.sh [options]

Options:
  -p, --path <path>   Serve the app under this URI base path.
                      Extra leading/trailing slashes are normalized.
                      Example: ./run.sh -p /voicechat/
      --path=<path>   Same as --path <path>.
  -h, --help          Show this help.

Environment:
  PORT                Host port (default 6102).
  BASE_PATH           Base URI path when -p is not given (default /).
  CONTAINER_NAME      Docker container name (default voicechat).
  IMAGE               Image tag (default voicechat:latest).
  CERT_DIR            Directory with fullchain.pem + privkey.pem for HTTPS.
  ROOM_GRACE_MS       Reconnect grace (default 90000).
  MAX_ROOM_SIZE       Max people per room (default 20).
  STUN_URLS           Comma-separated STUN URLs.
  ALLOW_ANY_ORIGIN    Set 1 if a reverse proxy rewrites the Host header.
  PUBLIC_ORIGIN       Public scheme + host, e.g. https://hybriona.com.
                      Used for canonical, Open Graph and sitemap URLs.
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    -p | --path)
      [ "$#" -ge 2 ] || die "missing value for $1 (try --help)"
      BASE_PATH="$2"
      shift 2
      ;;
    --path=*)
      BASE_PATH="${1#*=}"
      shift
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      die "unknown argument: $1 (try --help)"
      ;;
  esac
done

command -v docker >/dev/null 2>&1 || die "docker is not installed."
docker info >/dev/null 2>&1 || die "the Docker daemon is not reachable. Try: sudo systemctl start docker"

# Normalize the base path: collapse duplicate slashes, add a leading slash,
# remove trailing slashes (except for the root path).
BASE_PATH="$(printf '%s' "$BASE_PATH" | sed -e 's#//*#/#g')"
case "$BASE_PATH" in
  /*) ;;
  *) BASE_PATH="/$BASE_PATH" ;;
esac
while [ "$BASE_PATH" != "/" ] && [ "${BASE_PATH%/}" != "$BASE_PATH" ]; do
  BASE_PATH="${BASE_PATH%/}"
done
[ -n "$BASE_PATH" ] || BASE_PATH="/"

case "$BASE_PATH" in
  *[!A-Za-z0-9._~/-]*) die "invalid base path: $BASE_PATH" ;;
esac
case "/$BASE_PATH/" in
  */../* | */./*) die "base path must not contain '.' or '..' segments" ;;
esac

BASE_URL_PATH="$BASE_PATH"
if [ "$BASE_URL_PATH" != "/" ]; then
  BASE_URL_PATH="$BASE_URL_PATH/"
fi

ARCH="$(uname -m)"
case "$ARCH" in
  x86_64 | amd64) ;;
  *)
    log "warning: host architecture is $ARCH but the image targets linux/amd64."
    log "         It may run under emulation; an AMD64 Ubuntu server is recommended."
    ;;
esac

TARBALL="${TARBALL:-}"
if [ -z "$TARBALL" ]; then
  TARBALL="$(ls -1t voicechat*.tar.gz 2>/dev/null | head -n 1 || true)"
fi
[ -n "$TARBALL" ] && [ -f "$TARBALL" ] || die "no voicechat*.tar.gz found next to run.sh"

log "loading $TARBALL ..."
docker load --input "$TARBALL" >/dev/null

log "replacing any existing container named $CONTAINER_NAME ..."
docker rm --force "$CONTAINER_NAME" >/dev/null 2>&1 || true

ARGS=(
  run
  --detach
  --name "$CONTAINER_NAME"
  --publish "${HOST_PORT}:${CONTAINER_PORT}"
  --env "BASE_PATH=${BASE_PATH}"
  --env "ROOM_GRACE_MS=${ROOM_GRACE_MS:-90000}"
  --env "MAX_ROOM_SIZE=${MAX_ROOM_SIZE:-20}"
)

if [ -n "${STUN_URLS:-}" ]; then
  ARGS+=(--env "STUN_URLS=${STUN_URLS}")
fi

if [ -n "${ALLOW_ANY_ORIGIN:-}" ]; then
  ARGS+=(--env "ALLOW_ANY_ORIGIN=${ALLOW_ANY_ORIGIN}")
fi

if [ -n "${PUBLIC_ORIGIN:-}" ]; then
  ARGS+=(--env "PUBLIC_ORIGIN=${PUBLIC_ORIGIN}")
fi

SCHEME="http"
if [ -n "${CERT_DIR:-}" ]; then
  [ -f "$CERT_DIR/fullchain.pem" ] || die "CERT_DIR is set but $CERT_DIR/fullchain.pem is missing."
  [ -f "$CERT_DIR/privkey.pem" ] || die "CERT_DIR is set but $CERT_DIR/privkey.pem is missing."
  ARGS+=(
    --volume "${CERT_DIR}:/certs:ro"
    --env TLS_CERT_FILE=/certs/fullchain.pem
    --env TLS_KEY_FILE=/certs/privkey.pem
  )
  SCHEME="https"
fi

log "starting $IMAGE ..."
docker "${ARGS[@]}" "$IMAGE" >/dev/null

log "running."
log "  container : $CONTAINER_NAME"
log "  image     : $IMAGE"
log "  port      : $HOST_PORT -> $CONTAINER_PORT"
log "  base path : $BASE_PATH"
log "  url       : $SCHEME://<server-ip>:$HOST_PORT$BASE_URL_PATH"
if [ "$SCHEME" = "http" ]; then
  log "note: browsers only allow microphone access on HTTPS or localhost."
  log "      Put this behind TLS, or set CERT_DIR to enable HTTPS."
fi
