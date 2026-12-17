#!/usr/bin/env bash
# Restores the stand database from a daily dump.
#   infra/stand/bin/restore.sh                     lists the dumps
#   infra/stand/bin/restore.sh flagman-<time>.dump replaces the database with that dump
set -euo pipefail
# shellcheck source=infra/stand/bin/common.sh
source "$(dirname "$0")/common.sh"
bin="$(cd "$(dirname "$0")" && pwd)"

STAND_TAG="$(last_deployed_tag)"
if [[ -z "$STAND_TAG" ]]; then
  echo "error: nothing is deployed yet ($STAND_TAGS_LOG is empty)" >&2
  exit 1
fi
export STAND_TAG

# Git Bash must leave the backup container's paths alone.
backup() {
  MSYS2_ARG_CONV_EXCL="/backups${MSYS2_ARG_CONV_EXCL:+;$MSYS2_ARG_CONV_EXCL}" \
    stand_compose exec -T backup "$@"
}
sql() { backup psql -X -qAt -v ON_ERROR_STOP=1 --dbname=postgres "$@"; }

if [[ $# -eq 0 ]]; then
  backup ls -lh /backups
  exit 0
fi
file="$1"
if [[ $# -ne 1 || ! "$file" =~ ^flagman-[0-9]{8}T[0-9]{6}Z\.dump$ ]]; then
  echo "error: expected a name like flagman-20261028T030000Z.dump from the list" >&2
  exit 1
fi
db="$(stand_env POSTGRES_DB)"
case "$db" in
  ''|postgres|template0|template1|flagman_restore_next|flagman_restore_previous)
    echo "error: missing or reserved POSTGRES_DB" >&2
    exit 1 ;;
esac
if [[ "$(backup printenv PGDATABASE)" != "$db" ]]; then
  echo "error: backup and stand disagree on POSTGRES_DB" >&2
  exit 1
fi
# A deploy interrupted before compose up can leave the old loop running. Its
# mv can overwrite the safety copy even when the one-off dump uses the new code.
if [[ "$(backup printenv FLAGMAN_BACKUP_VERSION)" != 2 ]]; then
  echo "error: recreate the backup service with the current compose file before restoring" >&2
  exit 1
fi

# A failed deploy may already have replaced the containers without recording its
# tag. Compose start reuses those containers, while migrate uses the logged tag.
registry="${STAND_REGISTRY:-$(stand_env STAND_REGISTRY)}"
expected="$(docker image inspect --format '{{.Id}}' "$registry/flagman-api:$STAND_TAG")"
for service in api worker; do
  container="$(stand_compose ps -a -q "$service")"
  if [[ -z "$container" || "$(docker container inspect --format '{{.Image}}' "$container")" != "$expected" ]]; then
    echo "error: $service does not match $STAND_TAG. Finish or roll back the deployment before restoring" >&2
    exit 1
  fi
done

# Both renames commit together. A connection still using either database aborts
# the whole switch rather than being killed in the middle of a write.
swap() {
  sql -v live="$db" -v next="$1" -v save="$2" <<'SQL'
BEGIN;
ALTER DATABASE :"live" RENAME TO :"save";
ALTER DATABASE :"next" RENAME TO :"live";
COMMIT;
SQL
}

ready() {
  for _ in {1..60}; do
    if stand_compose exec -T api python -c \
      "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/ready', timeout=2)" \
      >/dev/null 2>&1; then
      return 0
    fi
    sleep 2
  done
  echo "error: restored API did not become ready" >&2
  return 1
}

# A lost reply to COMMIT is ambiguous. Check the catalog before restarting anything.
recover() {
  local previous
  previous="$(sql -c "SELECT count(*) FROM pg_database WHERE datname = 'flagman_restore_previous'")" || return 1
  case "$previous" in
    1)
      stand_compose stop web api worker car-emulator || return 1
      swap flagman_restore_previous flagman_restore_next || return 1 ;;
    0) ;;
    *) return 1 ;;
  esac
  stand_compose start api worker car-emulator web
}

staged=false
paused=false
releasing=false
lock=/backups/.restore
pin="$lock/selected.dump"
cleanup() {
  local code=$?
  trap - EXIT INT TERM HUP
  if $paused && $releasing; then
    # Even a failed start may already have admitted writes. Never discard them.
    stand_compose stop web api worker car-emulator || echo "error: stop writers manually" >&2
    echo "error: check new writes in $db and the original in flagman_restore_previous before restarting" >&2
    code=1
  elif $paused && ! recover; then
    echo "error: automatic recovery failed. Check $db, flagman_restore_previous and flagman_restore_next before restarting" >&2
    code=1
  elif $staged; then
    sql -c 'DROP DATABASE flagman_restore_next' || code=1
  fi
  backup rm -f "$pin" || code=1
  backup rmdir "$lock" || code=1
  exit "$code"
}

# mkdir serializes restores on the volume. A hard link pins the selected inode
# across retention cleanup and a replacement under the same name.
backup mkdir "$lock"
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP
backup ln "/backups/$file" "$pin"
backup test -f "$pin"
backup test ! -L "$pin"
if [[ "$(sql -c "SELECT count(*) FROM pg_database WHERE datname IN ('flagman_restore_next', 'flagman_restore_previous')")" != 0 ]]; then
  echo "error: a recovery database already exists. See docs/08-demo-stand.md" >&2
  exit 1
fi

echo "restore: validating $file in a separate database"
sql -c 'CREATE DATABASE flagman_restore_next TEMPLATE template0'
staged=true
backup pg_restore --no-owner --exit-on-error --dbname=flagman_restore_next "$pin"
# The backup loop can start before the very first migration. Upgrading such a
# valid but uninitialized dump would silently replace the stand with an empty one.
if ! version="$(backup psql -X -qAt -v ON_ERROR_STOP=1 --dbname=flagman_restore_next \
  -c 'SELECT version_num FROM public.alembic_version LIMIT 1')" || [[ -z "$version" ]]; then
  echo "error: the backup has no schema revision" >&2
  exit 1
fi
# The deploy workflow replaces infra/ as a directory. Existing bind mounts may
# still point at an earlier release, so stream both scripts from this checkout.
stand_compose exec -T -e POSTGRES_DB=flagman_restore_next postgres bash -s -- --schema-only \
  <"$bin/../../postgres/bootstrap-roles.sh"
stand_compose run --rm --no-deps -T -e POSTGRES_DB=flagman_restore_next migrate alembic upgrade head

# The safety dump must include the last committed write. No second read of the
# chosen dump: the database that passed the full restore is the one that goes live.
echo "restore: stopping writers and backing up the current database"
paused=true
stand_compose stop web api worker car-emulator
backup sh -s <"$bin/backup.sh"
swap flagman_restore_next flagman_restore_previous
stand_compose start api
ready
releasing=true
stand_compose start worker car-emulator web
staged=false
paused=false
sql -c 'DROP DATABASE flagman_restore_previous'
echo "restore: $file restored, API ready"
