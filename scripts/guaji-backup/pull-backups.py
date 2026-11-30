#!/usr/bin/env python3
import hashlib
import os
from pathlib import Path
import re
import subprocess
import tempfile


DESTINATION = Path.home() / "Library/Application Support/Guaji/DatabaseBackups"
REMOTE = "/home/ubuntu/guaji-operations/backups"
HOST = "guaji1"
OPTIONS = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10"]
SNAPSHOT = re.compile(r"(?:daily|monthly)-[0-9]{8}T[0-9]{6}\+0800")
ITEM = re.compile(r"postgres-[A-Za-z0-9_-]+\.dump\.age|postgres-globals\.sql\.age|mongo-history\.archive\.gz\.age|metadata\.txt")


def remote(command):
    return subprocess.check_output(["/usr/bin/ssh", *OPTIONS, HOST, command], timeout=20)


def parse_manifest(blob):
    checks = {}
    for line in blob.decode("ascii").splitlines():
        checksum, item = line.split(maxsplit=1)
        if not re.fullmatch(r"[0-9a-f]{64}", checksum) or not ITEM.fullmatch(item) or item in checks:
            raise ValueError("Unexpected archive manifest entry")
        checks[item] = checksum
    if not {"postgres-zeabur.dump.age", "mongo-history.archive.gz.age", "metadata.txt"} <= checks.keys():
        raise ValueError("Incomplete backup manifest")
    return checks


def verify(directory, checks):
    for item, expected in checks.items():
        with (directory / item).open("rb") as file:
            if hashlib.file_digest(file, "sha256").hexdigest() != expected:
                raise ValueError(f"SHA-256 mismatch for {item}")


def fetch_snapshot(name):
    manifest = remote(f"cat {REMOTE}/{name}/SHA256SUMS")
    checks = parse_manifest(manifest)
    final = DESTINATION / name
    if final.exists():
        verify(final, checks)
        return False
    with tempfile.TemporaryDirectory(prefix=".pull-", dir=DESTINATION) as tmp:
        staging = Path(tmp) / name
        staging.mkdir(mode=0o700)
        for item in checks:
            subprocess.run(
                ["/usr/bin/scp", "-q", *OPTIONS, f"{HOST}:{REMOTE}/{name}/{item}", str(staging / item)],
                timeout=180, check=True,
            )
            (staging / item).chmod(0o600)
        verify(staging, checks)
        (staging / "SHA256SUMS").write_bytes(manifest)
        staging.rename(final)
    return True


def main():
    os.umask(0o077)
    DESTINATION.mkdir(mode=0o700, parents=True, exist_ok=True)
    output = remote(f"find {REMOTE} -maxdepth 1 -type d -printf '%f\\n'")
    names = sorted({name for name in output.decode("ascii").splitlines() if SNAPSHOT.fullmatch(name)})
    if not names:
        raise RuntimeError("No completed database backup on guaji-1")
    copied = sum(fetch_snapshot(name) for name in names)
    print(f"Mac backup verification passed for {len(names)} archives, {copied} copied", flush=True)


if __name__ == "__main__":
    main()
