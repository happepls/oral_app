#!/usr/bin/env python3
from importlib import import_module
import secrets
import shlex
import subprocess
import sys
from pathlib import Path
import re


pull = import_module("pull-backups")
SSH = ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "guaji1"]
IDENTITY = Path.home() / ".config/guaji-migration/backup.agekey"

POSTGRES = r"""
set -euo pipefail
work="$(mktemp -d)"
cat > "$work/archive"
pg_restore --list "$work/archive" >/dev/null
initdb -D "$work/data" -A trust >/dev/null
pg_ctl -D "$work/data" -l "$work/log" -o "-c listen_addresses='' -c unix_socket_directories=$work -c shared_buffers=48MB" -w start >/dev/null
trap 'pg_ctl -D "$work/data" -w -m fast stop >/dev/null' EXIT
createdb -h "$work" restore_test
pg_restore --exit-on-error --no-owner --no-privileges -h "$work" -d restore_test "$work/archive"
psql -h "$work" -XqAt -v ON_ERROR_STOP=1 -d restore_test -c "
 SELECT (SELECT count(*) FROM pg_tables WHERE schemaname='public') || '|' ||
        (SELECT count(*) FROM users) || '|' || (SELECT count(*) FROM user_tasks)"
"""
MONGO = r"""
set -euo pipefail
work="$(mktemp -d)"
mongod --fork --dbpath "$work" --logpath "$work/log" --bind_ip 127.0.0.1 --wiredTigerCacheSizeGB 0.25 >/dev/null
trap 'mongod --dbpath "$work" --shutdown >/dev/null 2>&1' EXIT
mongorestore --archive --gzip --stopOnError --nsInclude='oral_app_history.*' >/dev/null 2>&1
mongosh --quiet --norc oral_app_history --eval \
  'print(db.conversations.countDocuments({})+"|"+db.conversations.getIndexes().length)'
"""


def restore(snapshot, kind, filename, image, user, memory, program):
    name = "guaji-restore-drill-" + secrets.token_hex(5)
    command = [
        "sudo", "-n", "docker", "run", "--rm", "--name", name, "--network", "none", "-i",
        "--memory", memory, "--user", user, "--entrypoint", "bash", image, "-c", program,
    ]
    try:
        with subprocess.Popen(
            ["age", "-d", "-i", str(IDENTITY), str(snapshot / filename)],
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        ) as plaintext:
            result = subprocess.run(SSH + [shlex.join(command)], stdin=plaintext.stdout,
                                    capture_output=True, timeout=150)
            plaintext.stdout.close()
            if plaintext.wait() or result.returncode:
                raise RuntimeError(f"{kind} isolated restore failed")
        counts = result.stdout.decode().strip().splitlines()[-1]
        if not re.fullmatch(r"[0-9]+(?:\|[0-9]+)+", counts):
            raise RuntimeError(f"{kind} restore verification returned unexpected output")
        print(f"{kind} restored from the verified Mac copy: {counts}", flush=True)
    finally:
        subprocess.run(SSH + [shlex.join(["sudo", "-n", "docker", "rm", "-f", name])],
                       capture_output=True, timeout=15)


def main():
    if len(sys.argv) == 2:
        snapshot = Path(sys.argv[1]).expanduser()
    else:
        snapshot = max((path for path in pull.DESTINATION.iterdir() if pull.SNAPSHOT.fullmatch(path.name)),
                       key=lambda path: path.name.split("-", 1)[1])
    pull.verify(snapshot, pull.parse_manifest((snapshot / "SHA256SUMS").read_bytes()))
    restore(snapshot, "PostgreSQL", "postgres-zeabur.dump.age", "postgres:18.4-bookworm", "postgres", "320m", POSTGRES)
    restore(snapshot, "MongoDB", "mongo-history.archive.gz.age", "mongo:8.0", "mongodb", "480m", MONGO)


if __name__ == "__main__":
    main()
