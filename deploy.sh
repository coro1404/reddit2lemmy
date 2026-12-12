#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF' >&2
Usage: ./deploy.sh <user@host> <directory>

Arguments:
  user@host   SSH destination (e.g. deploy@example.com)
  directory   Target directory on remote host (e.g. /opt/reddit2lemmy or apps/reddit2lemmy)

Transfers only required runtime files to <directory>, preserves any existing
remote .env and data/ directory, and starts/updates the Docker Compose stack.
EOF
  exit 1
}

if [[ $# -ne 2 ]]; then
  usage
fi

TARGET="$1"
RAW_DIR="$2"

if [[ ! "$TARGET" =~ ^[^[:space:]-][^[:space:]]*@[^[:space:]]+$ ]]; then
  echo "Error: First argument must be in the form user@host." >&2
  usage
fi

REMOTE_DIR="${RAW_DIR%/}"
if [[ -z "$REMOTE_DIR" || "$REMOTE_DIR" == "/" || ! "$REMOTE_DIR" =~ ^/?[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*$ ]]; then
  echo "Error: Invalid <directory> '$RAW_DIR'. Use an absolute or relative path (e.g. /opt/reddit2lemmy)." >&2
  exit 1
fi

if [[ "$REMOTE_DIR" == "." || "$REMOTE_DIR" == ".." || "$REMOTE_DIR" =~ (^|/)\.\.?(/|$) ]]; then
  echo "Error: <directory> must not contain '.' or '..' path segments." >&2
  exit 1
fi

for cmd in ssh rsync; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "Error: Required command '$cmd' is not installed." >&2
    exit 1
  fi
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "==> Preparing remote directory ${TARGET}:${REMOTE_DIR}"
ssh "$TARGET" "mkdir -p '${REMOTE_DIR}' '${REMOTE_DIR}/data'"

echo "==> Syncing runtime project files to ${TARGET}:${REMOTE_DIR}"
rsync -az --delete \
  --filter='P .env' \
  --filter='P data/' \
  --filter='P data/**' \
  --include='/Dockerfile' \
  --include='/compose.yaml' \
  --include='/.dockerignore' \
  --include='/.env.example' \
  --include='/package.json' \
  --include='/public/' \
  --include='/public/**' \
  --include='/server/' \
  --exclude='/server/*.test.js' \
  --include='/server/*.js' \
  --exclude='*' \
  "${SCRIPT_DIR}/" "${TARGET}:${REMOTE_DIR}/"

if [[ -f "${SCRIPT_DIR}/.env" ]]; then
  if ssh "$TARGET" "test -f '${REMOTE_DIR}/.env'"; then
    echo "==> Remote ${REMOTE_DIR}/.env already exists — keeping existing config untouched."
  else
    echo "==> Seeding initial ${REMOTE_DIR}/.env (chmod 600)"
    rsync -az --ignore-existing --chmod=F600 "${SCRIPT_DIR}/.env" "${TARGET}:${REMOTE_DIR}/.env"
  fi
else
  echo "==> No local .env found; checking remote ${REMOTE_DIR}/.env"
fi

echo "==> Deploying with Docker Compose on ${TARGET}"
ssh "$TARGET" "set -euo pipefail
cd '${REMOTE_DIR}'
if [ ! -f .env ]; then
  echo 'Error: ${REMOTE_DIR}/.env is missing. Copy .env.example to .env and configure it first.' >&2
  exit 1
fi
chmod 600 .env
if [ \"\$(id -u)\" -eq 0 ]; then
  chown -R 1000:1000 data
fi
docker compose up -d --build --remove-orphans
docker compose ps"

echo "==> Deployment complete: ${TARGET}:${REMOTE_DIR}"
