#!/usr/bin/env bash
# The stand is a disposable directory. No Docker daemon or database is used here.
set -euo pipefail

bin="$(cd "$(dirname "$0")/../bin" && pwd)"
# Use the version Compose actually gives a recreated backup container.
backup_version="$(sed -n '/^  backup:$/,/^  [^ ]/s/^      FLAGMAN_BACKUP_VERSION: "\([0-9]*\)"$/\1/p' "$bin/../compose.yml")"
export backup_version
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
export STAND_ROOT="$tmp" STAND_REPO_ROOT="$tmp" STAND_REGISTRY=local
export PATH="$tmp:$PATH"
echo POSTGRES_DB=pilot >"$tmp/stand.env"
echo '2026-10-01T00:00:00Z version' >"$tmp/deployed-tags.log"
export dump=flagman-20261001T000000Z.dump

# Exercise real file operations on the test volume. Model a daily rotation (or a new
# dump with the same name) as soon as the restore pins its input.
cat >"$tmp/docker" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
cd "$STAND_ROOT"
case "$*" in
  'image inspect '*'local/flagman-api:version') echo expected; exit 0 ;;
  'container inspect '*)
    if [[ "$scenario" == mismatch && "${!#}" == worker ]]; then echo stale; else echo expected; fi
    exit 0 ;;
esac
while [[ $# -gt 0 && "$1" != exec && "$1" != run && "$1" != stop && "$1" != start && "$1" != ps && "$1" != up ]]; do shift; done
echo "$*" >>calls
case "$*" in
  'ps -a -q '*) echo "${!#}" ;;
  'exec -T backup '*)
    shift 3
    case "$1" in
      printenv)
        case "$2" in
          PGDATABASE) echo pilot ;;
          FLAGMAN_BACKUP_VERSION) [[ "$scenario" != legacy-loop ]] && echo "$backup_version" ;;
          *) exit 1 ;;
        esac ;;
      mkdir|ln|test|ls|rm|rmdir)
        for arg in "$@"; do
          if [[ "$arg" == /* && "$arg" != /backups* ]]; then exit 90; fi
        done
        command "${@//\/backups/$STAND_ROOT\/backups}"
        if [[ "$1" == ln ]]; then
          case "$scenario" in
            old) rm "backups/$dump" ;;
            collision) echo replacement >new; mv new "backups/$dump" ;;
          esac
        fi ;;
      pg_restore)
        [[ "$*" == *"--dbname=flagman_restore_next"* ]]
        cp "$STAND_ROOT${!#}" staged
        grep -qx selected staged ;;
      sh)
        [[ "$*" == 'sh -s' ]]
        grep 'pg_dump --format=custom' >/dev/null
        [[ "$scenario" != backup-failure ]] || exit 4
        if [[ "$scenario" == old ]]; then rm -f "backups/$dump"; fi
        echo original >backups/safety.dump ;;
      psql)
        case "$*" in
          *'SELECT count('*) if [[ -f previous ]]; then echo 1; else echo 0; fi ;;
          *'FROM public.alembic_version'*) if [[ "$scenario" != empty ]]; then echo 1; fi ;;
          *'CREATE DATABASE'*) touch staged ;;
          *'DROP DATABASE flagman_restore_next'*) rm -f staged ;;
          *'DROP DATABASE flagman_restore_previous'*) rm -f previous ;;
          *'DROP DATABASE'*) touch destructive ;;
          *)
            sql=$(cat)
            [[ "$sql" == 'BEGIN;'*'ALTER DATABASE :"live" RENAME TO :"save";'*'ALTER DATABASE :"next" RENAME TO :"live";'*'COMMIT;' ]]
            [[ "$*" == *'live=pilot '* ]]
            if [[ -f previous ]]; then
              [[ "$*" == *'next=flagman_restore_previous -v save=flagman_restore_next' ]]
              [[ "$scenario" != rollback-failure ]] || exit 8
              mv live staged
              mv previous live
            else
              [[ "$*" == *'next=flagman_restore_next -v save=flagman_restore_previous' ]]
              [[ "$scenario" != switch-failure ]] || exit 7
              mv live previous
              mv staged live
              [[ "$scenario" != lost-ack ]] || exit 9
            fi ;;
        esac ;;
      *) exit 91 ;;
    esac ;;
  *'postgres bash -s -- --schema-only')
    grep 'bootstrap_roles ' >/dev/null
    [[ "$scenario" != roles-failure ]] ;;
  'run '*'alembic upgrade head') [[ "$scenario" != migration-failure ]] ;;
  'stop '*) touch stopped ;;
  'start api') [[ "$scenario" != start-failure || ! -f previous ]] ;;
  'start worker car-emulator web')
    rm -f stopped
    if [[ "$scenario" == partial-start ]]; then echo new-write >>live; exit 10; fi ;;
  'exec -T api python '*)
    if [[ -f previous && ( "$scenario" == readiness-failure || "$scenario" == rollback-failure ) ]]; then exit 1; fi ;;
  'start '* | 'up '*) rm -f stopped ;;
  *) exit 92 ;;
esac
SH
printf '#!/usr/bin/env bash\nexit 0\n' >"$tmp/sleep"
chmod +x "$tmp/docker" "$tmp/sleep"

failed=0
expect() {
  local name="$1" kind="$2"
  shift 2
  case "$kind" in
    before) before "$@" ;;
    called) grep -qF -- "$1" "$tmp/calls" ;;
    not_called) ! grep -qF -- "$1" "$tmp/calls" ;;
    *) "$kind" "$@" ;;
  esac && return 0
  echo "FAIL $scenario: $name" >&2
  failed=1
}
before() {
  local a b
  a="$(grep -nm1 -F -- "$1" "$tmp/calls" | cut -d: -f1)"
  b="$(grep -nm1 -F -- "$2" "$tmp/calls" | cut -d: -f1)"
  [[ -n "$a" && -n "$b" && "$a" -lt "$b" ]]
}

run() {
  export scenario="$1"
  local code=0
  rm -rf "$tmp/backups"
  mkdir "$tmp/backups"
  rm -f "$tmp"/{staged,previous,destructive,stopped}
  : >"$tmp/calls"
  echo original >"$tmp/live"
  echo selected >"$tmp/backups/$dump"
  case "$scenario" in
    missing) rm "$tmp/backups/$dump" ;;
    corrupt) echo truncated >"$tmp/backups/$dump" ;;
    busy) mkdir "$tmp/backups/.restore" ;;
    leftover) touch "$tmp/previous" ;;
  esac
  bash "$bin/restore.sh" "${2:-$dump}" >"$tmp/result" 2>&1 || code=$?
  expect "no destructive replacement of the original" test ! -e "$tmp/destructive"
  case "$scenario" in
    regular|old|collision)
      expect "restore succeeds" test "$code" -eq 0
      expect "selected contents went live" grep -qx selected "$tmp/live"
      expect "full restore before downtime" before 'pg_restore' 'stop web'
      expect "roles on candidate" called 'POSTGRES_DB=flagman_restore_next postgres bash -s -- --schema-only'
      expect "upgrade before downtime" before 'POSTGRES_DB=flagman_restore_next migrate alembic upgrade head' 'stop web'
      expect "backup of the last writes" before 'stop web' 'backup sh -s'
      expect "safety copy retained" grep -qx original "$tmp/backups/safety.dump"
      expect "API ready before releasing writers" before '/ready' 'start worker' ;;
    *)
      expect "restore fails" test "$code" -ne 0
      if [[ "$scenario" != rollback-failure && "$scenario" != partial-start ]]; then
        expect "still on the original" grep -qx original "$tmp/live"
      fi ;;
  esac
  case "$scenario" in
    invalid|missing|corrupt|empty|busy|leftover|mismatch|legacy-loop|roles-failure|migration-failure)
      expect "live services never stopped" not_called 'stop web'
      expect "no rotation" not_called 'backup sh -s' ;;
    backup-failure)
      expect "safety copy attempted" called 'backup sh -s'
      expect "no switch" not_called 'next=flagman_restore_next' ;;
    switch-failure) expect "switch attempted" called 'next=flagman_restore_next' ;;
    lost-ack|start-failure|readiness-failure)
      expect "original swapped back" called 'next=flagman_restore_previous -v save=flagman_restore_next' ;;
    rollback-failure|partial-start)
      expect "original retained" grep -qx original "$tmp/previous"
      if [[ "$scenario" == partial-start ]]; then
        expect "post-switch writes retained" grep -qx new-write "$tmp/live"
      fi
      expect "services kept stopped" test -e "$tmp/stopped"
      expect "operator told which database to recover" grep -q flagman_restore_previous "$tmp/result" ;;
  esac
  case "$scenario" in
    invalid) expect "path rejected before contacting the stand" test ! -s "$tmp/calls" ;;
    legacy-loop)
      expect "old loop rejected before staging" not_called 'CREATE DATABASE'
      expect "operator told to update backup" grep -q 'recreate.*backup' "$tmp/result" ;;
    mismatch) expect "inconsistent deploy reported" grep -q 'worker does not match' "$tmp/result" ;;
    corrupt) expect "archive read" called 'pg_restore' ;;
    empty) expect "revision checked" called 'FROM public.alembic_version' ;;
    roles-failure) expect "ownership repair attempted" called 'postgres bash -s -- --schema-only' ;;
    migration-failure) expect "migration attempted" called 'migrate alembic upgrade head' ;;
    readiness-failure) expect "readiness checked" called '/ready' ;;
  esac
  if [[ "$scenario" != rollback-failure && "$scenario" != partial-start ]]; then
    expect "services running" test ! -e "$tmp/stopped"
    expect "no candidate left" test ! -e "$tmp/staged"
  fi
  if [[ "$scenario" == leftover ]]; then
    expect "existing recovery database untouched" test -e "$tmp/previous"
  elif [[ "$scenario" != rollback-failure && "$scenario" != partial-start ]]; then
    expect "no stale rollback database" test ! -e "$tmp/previous"
  fi
  if [[ "$scenario" == busy ]]; then
    expect "other restore keeps its lock" test -d "$tmp/backups/.restore"
  else
    expect "no pinned copy or lock left" test ! -e "$tmp/backups/.restore"
  fi
}

run invalid "../$dump"
for case_name in missing corrupt empty busy leftover mismatch legacy-loop regular old collision partial-start roles-failure migration-failure \
  backup-failure switch-failure lost-ack start-failure readiness-failure rollback-failure; do
  run "$case_name"
done
if [[ "$failed" == 0 ]]; then echo 'ok   restore preflight, rotation, cutover and recovery'; fi
exit "$failed"
