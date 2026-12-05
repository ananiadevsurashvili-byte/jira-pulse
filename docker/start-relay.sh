#!/bin/sh
# ── JiraPulse container entrypoint ──────────────────────────────────────
# Starts the backend relay (Node, localhost only) and then nginx in the
# foreground (PID 1 = nginx, container exits when nginx dies).
# curl smoke after start (from inside the pod):
#   wget -qO- 'http://127.0.0.1:8787/?cmd=ping'
set -e

export JP_PORT="${JP_PORT:-8787}"
export JP_BIND="${JP_BIND:-127.0.0.1}"
export JP_DATA_DIR="${JP_DATA_DIR:-/data/jirapulse}"

# the state dir must be writable; without the mounted volume (envs that run
# persistence off) fall back to the container fs — state resets on restart
if ! mkdir -p "$JP_DATA_DIR" 2>/dev/null || [ ! -w "$JP_DATA_DIR" ]; then
  JP_DATA_DIR="/tmp/jirapulse-data"
  mkdir -p "$JP_DATA_DIR"
  export JP_DATA_DIR
  echo "jirapulse: state dir not writable, falling back to $JP_DATA_DIR (ephemeral)"
fi

node --experimental-strip-types /app/cors-relay-node/server.ts &

exec nginx -g 'daemon off;'
