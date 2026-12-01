#!/usr/bin/env python3
from datetime import datetime
import fcntl
import hashlib
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile


DESTINATION = Path.home() / "Library/Application Support/Guaji/DatabaseBackups"
REMOTE = "/home/ubuntu/guaji-operations/backups"
HOST = "guaji1"
OPTIONS = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10"]
KEEP_SNAPSHOTS = 3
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
        path = directory / item
        if path.is_symlink() or not path.is_file():
            raise ValueError(f"Missing or invalid archive file: {item}")
        with path.open("rb") as file:
            digest = hashlib.sha256()
            while chunk := file.read(1024 * 1024):
                digest.update(chunk)
            if digest.hexdigest() != expected:
                raise ValueError(f"SHA-256 mismatch for {item}")


def local_manifest(directory):
    if directory.is_symlink() or not directory.is_dir():
        raise ValueError("Invalid backup directory")
    manifest = directory / "SHA256SUMS"
    if manifest.is_symlink() or not manifest.is_file():
        raise ValueError("Missing or invalid local manifest")
    return parse_manifest(manifest.read_bytes())


def fetch_snapshot(name):
    manifest = remote(f"cat {REMOTE}/{name}/SHA256SUMS")
    checks = parse_manifest(manifest)
    final = DESTINATION / name
    if final.exists() or final.is_symlink():
        if local_manifest(final) != checks:
            raise ValueError("Local manifest differs from published backup")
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


def snapshot_time(name):
    if SNAPSHOT.fullmatch(name):
        try:
            return datetime.strptime(name.split("-", 1)[1], "%Y%m%dT%H%M%S%z")
        except ValueError:
            pass
    return None


def sync():
    output = remote(f"find {REMOTE} -maxdepth 1 -type d -printf '%f\\n'")
    published = {name for name in output.decode("ascii", errors="replace").splitlines() if snapshot_time(name)}
    if not published:
        raise RuntimeError("No completed database backup on guaji-1")
    local = {p.name for p in DESTINATION.iterdir() if snapshot_time(p.name)
             and not p.is_symlink() and p.is_dir() and (p / "SHA256SUMS").is_file()}
    # A Mac copy can outlive its server copy. Both sets use the timestamp in
    # the archive name, including monthly snapshots made before the cutover.
    newest = sorted(published | local, key=lambda n: (snapshot_time(n), n), reverse=True)[:KEEP_SNAPSHOTS]
    copied = 0
    for name in newest:
        if name in published:
            copied += fetch_snapshot(name)
        else:
            verify(DESTINATION / name, local_manifest(DESTINATION / name))

    # Verify all retained copies before removing any older archive.
    removed = 0
    for name in sorted(local.difference(newest)):
        directory = DESTINATION / name
        checks = local_manifest(directory)
        allowed = {"SHA256SUMS", ".DS_Store", *checks}
        if any(p.name not in allowed or p.is_symlink() or not p.is_file() for p in directory.iterdir()):
            raise ValueError(f"Unexpected files in {name}; keeping this directory")
        shutil.rmtree(directory)
        removed += 1
    print(f"Mac backups: {len(newest)} verified, {copied} copied, {removed} removed", flush=True)


def main():
    os.umask(0o077)
    DESTINATION.mkdir(mode=0o700, parents=True, exist_ok=True)
    if DESTINATION.is_symlink():
        raise ValueError("Invalid Mac backup destination")
    with (DESTINATION / ".pull.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        sync()


if __name__ == "__main__":
    main()
