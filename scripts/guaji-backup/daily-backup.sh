#!/usr/bin/env bash
set -euo pipefail
umask 077

ops="$(cd -- "$(dirname -- "$0")" && pwd -P)"
destination="$ops/backups"
mkdir -p -m 700 "$destination"
recipient="$(< "$ops/backup-recipient")"
[[ "$recipient" =~ ^age1[0-9a-z]+$ ]]

exec 9>"$ops/monthly-backup.lock"
flock -n 9
stamp="$(TZ=Asia/Shanghai date +%Y%m%dT%H%M%S%z)"
staging="$(mktemp -d "$destination/.daily-$stamp.XXXXXX")"
trap 'rm -rf -- "$staging"' EXIT

pg() {
    sudo -n docker exec guaji-migration-postgres-1 "$@"
}

names="$(pg psql -U postgres -XAt -v ON_ERROR_STOP=1 -d postgres \
    -c 'SELECT datname FROM pg_database WHERE datallowconn AND NOT datistemplate ORDER BY datname')"
mapfile -t databases <<< "$names"
[[ -n "$names" ]]
for database in "${databases[@]}"; do
    [[ "$database" =~ ^[A-Za-z0-9_-]+$ ]]
    pg pg_dump -U postgres -Fc --no-owner --no-privileges --lock-wait-timeout=15s -d "$database" \
        | age -r "$recipient" -o "$staging/postgres-$database.dump.age"
done
pg pg_dumpall -U postgres --globals-only --no-role-passwords \
    | age -r "$recipient" -o "$staging/postgres-globals.sql.age"

sudo -n docker exec -i guaji-migration-mongo-1 bash -s <<'MONGO' \
    | age -r "$recipient" -o "$staging/mongo-history.archive.gz.age"
set -euo pipefail
umask 077
config="$(mktemp)"
trap 'rm -f -- "$config"' EXIT
MONGO_BACKUP_CONFIG="$config" mongosh --nodb --quiet --eval '
  const fs = require("fs");
  const password = process.env.MONGO_INITDB_ROOT_PASSWORD;
  if (!password) quit(1);
  fs.writeFileSync(process.env.MONGO_BACKUP_CONFIG, JSON.stringify({ password }), { mode: 0o600 });
' >/dev/null 2>&1
if ! mongodump --config="$config" --host=127.0.0.1 --username="$MONGO_INITDB_ROOT_USERNAME" \
    --authenticationDatabase=admin --db=oral_app_history --archive --gzip 2>/dev/null; then
    printf '%s\n' 'MongoDB history backup failed' >&2
    exit 1
fi
MONGO

printf 'host=guaji-1\nsnapshot=%s\npostgres=%s\nmongo=oral_app_history\n' \
    "$stamp" "$(printf '%s ' "${databases[@]}")" > "$staging/metadata.txt"
(
    cd -- "$staging"
    sha256sum -- *.age metadata.txt > SHA256SUMS
    sha256sum --quiet -c SHA256SUMS
)
test ! -e "$destination/daily-$stamp"
mv -- "$staging" "$destination/daily-$stamp"
trap - EXIT
# Only a verified, atomically published snapshot can refresh the 26-hour gate.
pg psql -X -U postgres -d zeabur -v ON_ERROR_STOP=1 -c '
    INSERT INTO monitor_backup_success (singleton, completed_at) VALUES (TRUE, clock_timestamp())
    ON CONFLICT (singleton) DO UPDATE SET completed_at = GREATEST(
        monitor_backup_success.completed_at, EXCLUDED.completed_at);' >/dev/null
printf 'Encrypted backup verified and published: %s\n' "daily-$stamp"
