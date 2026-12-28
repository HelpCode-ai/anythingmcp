#!/bin/sh
# =============================================================================
# AnythingMCP — container startup script
#
#   ./start.sh            backend + frontend in ONE container (default; the
#                         self-hosted quickstart and docker-compose.yml)
#   ./start.sh backend    NestJS backend only, port 4000
#   ./start.sh frontend   Next.js frontend only, port 3000
#   ./start.sh files-worker  File Search sync worker (ee/), internal port 8891;
#                         never inside the process that answers MCP calls
#
# Why the modes exist: on 2026-09-20 the cloud backend exhausted its heap four
# times in an afternoon. In the single-container layout the liveness loop at
# the bottom of this file did exactly what it was written to do — noticed the
# backend was gone and shut the container down so Docker would restart it —
# and every restart took the frontend, and every tenant's MCP endpoint, down
# with it. A backend crash should restart the backend. The cloud compose file
# therefore runs two containers from this same image, one per mode.
#
# In `backend` and `frontend` mode the process replaces this script (exec): it
# is PID 1, or the only child of Docker's init where the container runs with
# `init: true`, as the cloud backend does. A SIGTERM from `docker stop`, or the
# one the backend sends itself when its heap guard trips, reaches Node either
# way, and when Node exits the container exits and
# `restart: unless-stopped` brings it back. No loop, no trap, nothing to get
# wrong. The `all` mode keeps the original behaviour unchanged.
# =============================================================================

MODE="${1:-all}"

run_migrations() {
  echo "==> Running database migrations..."
  cd /app/backend
  # A failed migration used to be ignored: the backend started anyway, against a
  # schema that was empty or half-applied, and the first query died with a
  # confusing "relation does not exist" a dozen lines later. Fail here instead,
  # where the error still says what actually went wrong. Docker's restart policy
  # retries, which is also the right behaviour when the database is simply not
  # accepting connections yet.
  # The Prisma CLI is called through node, not npx: the runtime image ships
  # without npm (see the Dockerfile's runner stage).
  if ! node node_modules/prisma/build/index.js migrate deploy; then
    echo "==> Migrations failed — refusing to start against an unknown schema." >&2
    exit 1
  fi
}

# Cap the V8 heap so a runaway allocation fails *this* process instead of
# OOM-killing the whole host. Override via NODE_MAX_OLD_SPACE_MB; default 2048
# suits a ~4GB host. The backend's own heap guard (see
# packages/backend/src/common/process-vitals.ts) exits gracefully at a
# percentage of whatever this is, before V8 hits the wall.
#
# A fatal V8 error (e.g. "Zone Allocation failed" on 13 Oct, with the heap at
# a third of its cap) kills the process before any JS handler runs, so the
# log shows no stack. --report-on-fatalerror writes a Node diagnostic report
# (native stack, heap spaces, resource usage, and the JS stack when V8 can
# still produce one) next to the heap snapshots; on Cloud that directory is a
# volume that outlives the restart. The report would include every
# environment variable, secrets too, so it is only switched on where Node can
# leave them out (--report-exclude-env, Node >= 22.13); an older Node, which
# would refuse to start on the unknown flag, runs without it.
REPORT_FLAGS=""
if node --report-exclude-env -e 0 >/dev/null 2>&1; then
  REPORT_FLAGS="--report-on-fatalerror --report-exclude-env --report-compact --report-directory=${HEAP_SNAPSHOT_DIR:-/tmp}"
fi
# Young generation. V8's default semi-space (16 MB) fills several times a
# second under load, so objects that live only as long as one tool call (a
# second or two) survive two scavenges and are promoted to the old space,
# which then needs frequent stop-the-world collections: on Cloud, 1-2 s every
# few minutes with a 4 GB heap, up to 8 s with 6 GB (2026-12-06). A larger
# semi-space lets request garbage die young. Opt-in via NODE_MAX_SEMI_SPACE_MB
# (MB, digits only); unset or 0 keeps V8's default. Costs about three times
# its value in RSS.
SEMI_SPACE_FLAG=""
case "${NODE_MAX_SEMI_SPACE_MB:-}" in
  ''|0|*[!0-9]*) ;;
  *) SEMI_SPACE_FLAG="--max-semi-space-size=${NODE_MAX_SEMI_SPACE_MB}" ;;
esac
BACKEND_CMD="node --max-old-space-size=${NODE_MAX_OLD_SPACE_MB:-2048} ${SEMI_SPACE_FLAG} ${REPORT_FLAGS} dist/src/main.js"
# BACKEND_MCP_WORKERS=N (0 or unset = off) runs the backend as N+1 processes:
# one for the dashboard, API and OAuth on port 4000 and N that answer /mcp on
# ports 4001 to 4000+N, so one busy or collecting process cannot stop everybody
# (packages/backend/src/backend-supervisor.ts). Something in front has to send
# /mcp to those ports, as deploy/cloud/Caddyfile does. The supervisor is
# exec'd in place of this script and passes SIGTERM on. Heap sizes are then per process:
# WEB_MAX_OLD_SPACE_MB and MCP_WORKER_MAX_OLD_SPACE_MB.
case "${BACKEND_MCP_WORKERS:-0}" in
  0|*[!0-9]*) ;;
  *)
    export BACKEND_NODE_FLAGS="${SEMI_SPACE_FLAG} ${REPORT_FLAGS}"
    BACKEND_CMD="node --max-old-space-size=64 dist/src/backend-supervisor.main.js"
    ;;
esac

case "$MODE" in
  backend)
    run_migrations
    echo "==> Starting backend (port 4000)..."
    cd /app/backend
    exec $BACKEND_CMD
    ;;

  files-worker)
    # File Search (#1379): sync, setup scans and File Share sweeps. The app
    # container runs the migrations; this one only waits for the schema.
    echo "==> Starting files-worker (internal port ${FILES_WORKER_PORT:-8891}) as PID 1..."
    cd /app/backend
    exec node --max-old-space-size=${FILES_WORKER_MAX_OLD_SPACE_MB:-512} dist/src/ee/file-search/files-worker.main.js
    ;;

  frontend)
    echo "==> Starting frontend (port 3000) as PID 1..."
    # Next.js standalone in a monorepo preserves the workspace directory structure
    cd /app/frontend/packages/frontend
    HOSTNAME=0.0.0.0 PORT=3000 exec node server.js
    ;;

  all)
    # Trap to clean up child processes on exit
    cleanup() {
      echo "==> Shutting down..."
      kill "$BACKEND_PID" "$FRONTEND_PID" 2>/dev/null || true
      wait "$BACKEND_PID" "$FRONTEND_PID" 2>/dev/null || true
      exit 0
    }
    trap cleanup TERM INT

    run_migrations

    echo "==> Starting backend (port 4000)..."
    cd /app/backend
    $BACKEND_CMD &
    BACKEND_PID=$!

    echo "==> Starting frontend (port 3000)..."
    cd /app/frontend/packages/frontend
    HOSTNAME=0.0.0.0 PORT=3000 node server.js &
    FRONTEND_PID=$!

    echo "==> AnythingMCP running — backend PID=$BACKEND_PID, frontend PID=$FRONTEND_PID"

    # If EITHER process dies (e.g. the backend is OOM-killed), exit so Docker's
    # `restart: unless-stopped` brings the container back — instead of leaving a
    # half-broken container up (a dead backend behind a live frontend serving 502s,
    # which previously needed a manual restart). POSIX `wait pid1 pid2` waits for
    # BOTH to exit, so we poll liveness instead.
    while kill -0 "$BACKEND_PID" 2>/dev/null && kill -0 "$FRONTEND_PID" 2>/dev/null; do
      sleep 5
    done
    echo "==> A process exited unexpectedly, shutting down so the container restarts..."
    cleanup
    ;;

  *)
    echo "Usage: $0 [all|backend|frontend]  (got: '$MODE')" >&2
    exit 64
    ;;
esac
