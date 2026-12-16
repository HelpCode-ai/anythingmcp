#!/usr/bin/env bash
# Update a Docker Compose install of AnythingMCP to a released version, with a
# database dump first and an automatic rollback when the new version does not
# come up healthy.
#
#   deploy/selfhosted/update.sh --version v0.55.35 [options]
#
# Options:
#   --version vX.Y.Z   target release (required); must exist on Docker Hub
#   --dir DIR          the install (the checkout with docker-compose.yml and
#                      .env); default: the current directory
#   --project NAME     docker compose project name, when the install was
#                      started with -p NAME (default: compose's own choice)
#   --backup-dir DIR   where the pre-update dump goes (default /root/backups,
#                      or ./backups when not root)
#   --backup-unit UNIT also start this systemd unit before updating (an
#                      off-site backup service of your own) and wait for it
#   --url URL          public address to smoke-test as well (e.g.
#                      https://mcp.example.com); the local port is always tested
#   --dry-run          run every check, change nothing
#   --no-git           do not move the checkout to the release tag
#
# What it does:
#   1. Preflight: target image exists, at least 5 GB free, the app is healthy
#      now. A failed preflight changes nothing.
#   2. Dump the database (pg_dump -Fc; the newest five are kept) and copy docker-compose.override.yml
#      and .env next to themselves as *.bak.pre-<version>-<timestamp>.
#   3. Move the git checkout to the release tag (when it is a clean checkout),
#      so docker-compose.yml matches the image; rebuild the bundled code
#      runner when the release changed it.
#   4. Pin helpcodeai/anythingmcp:<version> in docker-compose.override.yml
#      (created when missing), pull and restart. Migrations run at start-up.
#   5. Smoke test: /health 200, OAuth metadata 200, POST /mcp without
#      credentials 401, the app container runs the target image.
#   6. On failure: restore the previous pin and checkout and restart; restore
#      the dump only when the migrations changed and the old version still
#      does not come up.
#
# Output: progress on stderr, and KEY=VALUE lines on stdout for automation
# (result=updated|unchanged|dry-run|preflight-failed|rolled-back|rollback-failed).
# Exit codes: 0 updated or already on the version, 1 preflight failed
# (nothing changed), 2 update failed and rolled back, 3 rollback failed
# (needs a person).
set -euo pipefail

VERSION="" DIR="$PWD" PROJECT="" BACKUP_DIR="" BACKUP_UNIT="" URL="" DRY_RUN=0 USE_GIT=1
IMAGE_REPO="helpcodeai/anythingmcp"
MIN_FREE_GB=5
HEALTH_TIMEOUT=240

while [ $# -gt 0 ]; do
  case "$1" in
    --version) VERSION="$2"; shift 2 ;;
    --dir) DIR="$2"; shift 2 ;;
    --project) PROJECT="$2"; shift 2 ;;
    --backup-dir) BACKUP_DIR="$2"; shift 2 ;;
    --backup-unit) BACKUP_UNIT="$2"; shift 2 ;;
    --url) URL="${2%/}"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    --no-git) USE_GIT=0; shift ;;
    -h|--help) sed -n '2,42p' "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 64 ;;
  esac
done

log() { echo "[update] $*" >&2; }
out() { echo "$1=$2"; }
fail_pre() { log "preflight failed: $*"; out result preflight-failed; out reason "$*"; exit 1; }

[[ "$VERSION" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail_pre "--version must look like v1.2.3"
cd "$DIR" || fail_pre "no such directory: $DIR"
[ -f docker-compose.yml ] || fail_pre "no docker-compose.yml in $DIR"
command -v docker >/dev/null || fail_pre "docker is not installed"
[ -n "$BACKUP_DIR" ] || { [ "$(id -u)" = 0 ] && BACKUP_DIR=/root/backups || BACKUP_DIR="$DIR/backups"; }

COMPOSE=(docker compose)
[ -n "$PROJECT" ] && COMPOSE+=(-p "$PROJECT")
OVERRIDE=docker-compose.override.yml
TS=$(date -u +%Y%m%dT%H%M%SZ)
TARGET_IMAGE="$IMAGE_REPO:$VERSION"

env_value() { # value of a variable in .env, or $2
  local v
  v=$(grep -E "^$1=" .env 2>/dev/null | tail -1 | cut -d= -f2- | tr -d '"'"'" || true)
  echo "${v:-$2}"
}
BACKEND_PORT=$(env_value BACKEND_PORT 4000)
LOCAL="http://127.0.0.1:$BACKEND_PORT"

app_id() { "${COMPOSE[@]}" ps -q app 2>/dev/null | head -1; }
app_image() { local id; id=$(app_id); [ -n "$id" ] && docker inspect -f '{{.Config.Image}}' "$id" 2>/dev/null || true; }
app_health() { local id; id=$(app_id); [ -n "$id" ] && docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$id" 2>/dev/null || echo missing; }
http_code() { curl -s -o /dev/null -m 10 -w '%{http_code}' "$@" || echo 000; }
pinned_tag() { [ -f "$OVERRIDE" ] && grep -oE "image: *$IMAGE_REPO:[^[:space:]\"']+" "$OVERRIDE" | head -1 | sed 's/.*://' || true; }
migration_count() {
  "${COMPOSE[@]}" exec -T postgres psql -U amcp -d anythingmcp -tAc \
    'select count(*) from _prisma_migrations where finished_at is not null' 2>/dev/null | tr -d '[:space:]' || true
}

# ── 1. Preflight ────────────────────────────────────────────────────────────
CURRENT_IMAGE=$(app_image)
CURRENT_TAG=$(pinned_tag)
out current_image "${CURRENT_IMAGE:-none}"
out target_image "$TARGET_IMAGE"
if [ "$CURRENT_IMAGE" = "$TARGET_IMAGE" ] && [ "$(app_health)" = healthy ]; then
  log "already on $VERSION and healthy"
  out result unchanged
  exit 0
fi
image_exists() {
  docker manifest inspect "$TARGET_IMAGE" >/dev/null 2>&1 \
    || [ "$(http_code "https://hub.docker.com/v2/repositories/$IMAGE_REPO/tags/$VERSION")" = 200 ]
}
image_exists || fail_pre "$TARGET_IMAGE does not exist on Docker Hub"
FREE_GB=$(df -Pk "$DIR" | awk 'NR==2 {print int($4/1048576)}')
[ "$FREE_GB" -ge "$MIN_FREE_GB" ] || fail_pre "only ${FREE_GB} GB free, need $MIN_FREE_GB"
[ "$(app_health)" = healthy ] || fail_pre "the app is not healthy now ($(app_health)); fix that first"
[ "$(http_code "$LOCAL/health")" = 200 ] || fail_pre "$LOCAL/health does not answer 200 (set BACKEND_PORT in .env?)"
if [ -f "$OVERRIDE" ] && [ -z "$CURRENT_TAG" ]; then
  fail_pre "$OVERRIDE exists but pins no $IMAGE_REPO image; add 'image: $IMAGE_REPO:<current version>' under services.app"
fi
GIT_OLD=""
if [ "$USE_GIT" = 1 ] && git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
    log "the checkout has local changes to tracked files: leaving it where it is"
    USE_GIT=0
  else
    GIT_OLD=$(git rev-parse HEAD)
    git fetch -q --tags origin 2>/dev/null || fail_pre "git fetch failed"
    git rev-parse -q --verify "refs/tags/$VERSION" >/dev/null || fail_pre "tag $VERSION not found in the checkout"
  fi
else
  USE_GIT=0
fi
MIGRATIONS_BEFORE=$(migration_count)
out migrations_before "${MIGRATIONS_BEFORE:-unknown}"
log "preflight ok: ${CURRENT_IMAGE:-?} -> $TARGET_IMAGE, ${FREE_GB} GB free, git $( [ "$USE_GIT" = 1 ] && echo "${GIT_OLD:0:8} -> $VERSION" || echo untouched)"

if [ "$DRY_RUN" = 1 ]; then
  out result dry-run
  exit 0
fi

# ── 2. Backup ───────────────────────────────────────────────────────────────
mkdir -p "$BACKUP_DIR"
DUMP="$BACKUP_DIR/anythingmcp-pre-$VERSION-$TS.dump"
log "dumping the database to $DUMP"
"${COMPOSE[@]}" exec -T postgres pg_dump -U amcp -d anythingmcp -Fc > "$DUMP" \
  || { rm -f "$DUMP"; fail_pre "pg_dump failed"; }
[ "$(stat -c %s "$DUMP" 2>/dev/null || stat -f %z "$DUMP")" -gt 10000 ] || fail_pre "the dump is suspiciously small"
chmod 600 "$DUMP"
out dump "$DUMP"
# Keep the newest five pre-update dumps.
ls -1t "$BACKUP_DIR"/anythingmcp-pre-*.dump 2>/dev/null | tail -n +6 | xargs -r rm -f
if [ -n "$BACKUP_UNIT" ]; then
  log "starting $BACKUP_UNIT"
  systemctl start --wait "$BACKUP_UNIT" || fail_pre "$BACKUP_UNIT failed"
fi
[ -f "$OVERRIDE" ] && cp -p "$OVERRIDE" "$OVERRIDE.bak.pre-$VERSION-$TS"
[ -f .env ] && cp -p .env ".env.bak.pre-$VERSION-$TS"

# ── 3 + 4. Checkout, pin, restart ───────────────────────────────────────────
set_pin() { # write $1 as the pinned app image
  if [ -f "$OVERRIDE" ]; then
    sed -i.tmp -E "s#(image: *)$IMAGE_REPO:[^[:space:]\"']+#\1$IMAGE_REPO:$1#" "$OVERRIDE" && rm -f "$OVERRIDE.tmp"
  else
    printf 'services:\n  app:\n    image: %s:%s\n' "$IMAGE_REPO" "$1" > "$OVERRIDE"
  fi
}
restore_old() {
  log "restoring the previous version"
  if [ -f "$OVERRIDE.bak.pre-$VERSION-$TS" ]; then cp -p "$OVERRIDE.bak.pre-$VERSION-$TS" "$OVERRIDE"; else rm -f "$OVERRIDE"; fi
  [ -n "$GIT_OLD" ] && git checkout -q "$GIT_OLD"
  "${COMPOSE[@]}" up -d --remove-orphans >&2
}
wait_healthy() {
  local i=0
  while [ $i -lt "$HEALTH_TIMEOUT" ]; do
    case "$(app_health)" in healthy) return 0 ;; unhealthy|exited|dead) return 1 ;; esac
    sleep 5; i=$((i + 5))
  done
  return 1
}

if [ "$USE_GIT" = 1 ]; then
  log "checking out $VERSION"
  git checkout -q "$VERSION"
  if [ -n "$("${COMPOSE[@]}" config --services 2>/dev/null | grep -x code-runner)" ] \
     && ! git diff --quiet "$GIT_OLD" "$VERSION" -- deploy/code-runner; then
    log "the release changed the code runner: rebuilding it"
    "${COMPOSE[@]}" build code-runner >&2 || { restore_old; out result rolled-back; out reason "code-runner build failed"; exit 2; }
  fi
fi
set_pin "$VERSION"
log "pulling and restarting"
if ! "${COMPOSE[@]}" pull -q app >&2 || ! "${COMPOSE[@]}" up -d --remove-orphans >&2; then
  restore_old; out result rolled-back; out reason "pull or start failed"; exit 2
fi

# ── 5. Smoke test ───────────────────────────────────────────────────────────
smoke() {
  wait_healthy || { echo "app not healthy after ${HEALTH_TIMEOUT}s"; return 1; }
  [ "$(app_image)" = "$TARGET_IMAGE" ] || { echo "app runs $(app_image), not $TARGET_IMAGE"; return 1; }
  local base
  for base in "$LOCAL" ${URL:+"$URL"}; do
    [ "$(http_code "$base/health")" = 200 ] || { echo "$base/health not 200"; return 1; }
    [ "$(http_code "$base/.well-known/oauth-authorization-server")" = 200 ] || { echo "$base OAuth metadata not 200"; return 1; }
    [ "$(http_code -X POST -H 'content-type: application/json' -d '{}' "$base/mcp")" = 401 ] || { echo "$base POST /mcp without credentials not 401"; return 1; }
  done
  return 0
}
if PROBLEM=$(smoke); then
  out migrations_after "$(migration_count)"
  log "updated to $VERSION"
  out result updated
  exit 0
fi
log "smoke test failed: $PROBLEM"
"${COMPOSE[@]}" logs --tail 80 app >&2 2>&1 || true
out reason "$PROBLEM"

# ── 6. Rollback ─────────────────────────────────────────────────────────────
MIGRATIONS_AFTER=$(migration_count)
out migrations_after "${MIGRATIONS_AFTER:-unknown}"
restore_old
if wait_healthy; then
  log "rolled back to ${CURRENT_IMAGE:-the previous version}"
  out result rolled-back
  exit 2
fi
if [ -n "$MIGRATIONS_BEFORE" ] && [ "$MIGRATIONS_AFTER" != "$MIGRATIONS_BEFORE" ]; then
  log "the old version does not start on the migrated database: restoring $DUMP"
  "${COMPOSE[@]}" stop app >&2 || true
  if "${COMPOSE[@]}" exec -T postgres pg_restore -U amcp -d anythingmcp --clean --if-exists --single-transaction < "$DUMP" >&2 \
     && "${COMPOSE[@]}" up -d >&2 && wait_healthy; then
    log "database restored, previous version running"
    out result rolled-back
    out restored_dump "$DUMP"
    exit 2
  fi
fi
log "ROLLBACK FAILED: the app is not healthy. Dump: $DUMP"
out result rollback-failed
exit 3
