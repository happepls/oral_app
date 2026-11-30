import hashlib
from importlib import import_module
from pathlib import Path
import shutil
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch


pull = import_module("pull-backups")
NAMES = [
    "monthly-20261101T031500+0800",
    "daily-20261102T031500+0800",
    "monthly-20261120T031500+0800",
    "daily-20261130T031500+0800",
    "daily-20261130T120000+0800",
]


class PullRetention(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.server = Path(directory.name) / "server"
        self.mac = Path(directory.name) / "mac"
        self.server.mkdir()
        self.mac.mkdir()
        self.copied = []
        for key, value in (("DESTINATION", self.mac), ("remote", self.remote)):
            mock = patch.object(pull, key, value)
            mock.start()
            self.addCleanup(mock.stop)
        scp = patch.object(pull.subprocess, "run", self.scp)
        scp.start()
        self.addCleanup(scp.stop)

    def remote(self, command):
        if command.startswith("find "):
            return "\n".join(p.name for p in self.server.iterdir()).encode()
        name = Path(command.split()[-1]).parent.name
        return (self.server / name / "SHA256SUMS").read_bytes()

    def scp(self, args, **kwargs):
        source = Path(args[-2])
        self.copied.append(source.parent.name)
        shutil.copyfile(self.server / source.parent.name / source.name, args[-1])

    def archive(self, parent, name):
        path = parent / name
        path.mkdir()
        manifest = []
        for item in ("postgres-zeabur.dump.age", "mongo-history.archive.gz.age", "metadata.txt"):
            body = (name + item).encode()
            (path / item).write_bytes(body)
            manifest.append(f"{hashlib.sha256(body).hexdigest()}  {item}\n")
        (path / "SHA256SUMS").write_text("".join(manifest))
        return path

    def test_offline_catch_up_and_retry_keep_latest_three_across_both_prefixes(self):
        for name in NAMES:
            self.archive(self.server, name)
        self.archive(self.mac, NAMES[0])
        pull.sync()
        self.assertEqual(set(NAMES[-3:]), set(self.copied))
        self.assertEqual(set(NAMES[-3:]), {p.name for p in self.mac.iterdir()})
        self.assertEqual(set(NAMES), {p.name for p in self.server.iterdir()})
        self.copied.clear()
        pull.sync()
        self.assertEqual([], self.copied)

    def test_verified_mac_only_copy_can_rank_ahead_of_server_archives(self):
        for name in NAMES[:3]:
            self.archive(self.server, name)
        self.archive(self.mac, NAMES[-1])
        pull.sync()
        self.assertEqual({NAMES[1], NAMES[2], NAMES[-1]}, {p.name for p in self.mac.iterdir()})
        self.assertNotIn(NAMES[0], self.copied)

    def test_corrupt_download_preserves_previous_copies(self):
        for name in NAMES[:3]:
            self.archive(self.mac, name)
        bad = self.archive(self.server, NAMES[-1])
        (bad / "metadata.txt").write_text("damaged")
        with self.assertRaisesRegex(ValueError, "SHA-256"):
            pull.sync()
        self.assertEqual(set(NAMES[:3]), {p.name for p in self.mac.iterdir()})

    def test_short_history_keeps_every_copy_and_ignores_unmanaged_directories(self):
        target = self.archive(self.mac, NAMES[0])
        (self.mac / "personal").mkdir()
        (self.mac / NAMES[1]).symlink_to(target, target_is_directory=True)
        self.archive(self.server, NAMES[-1])
        pull.sync()
        self.assertTrue((self.mac / NAMES[1]).is_symlink())
        self.assertTrue((self.mac / "personal").is_dir())
        self.assertTrue(target.is_dir())
        self.assertTrue((self.mac / NAMES[-1]).is_dir())

    def test_unexpected_contents_in_stale_directory_survive(self):
        old = self.archive(self.mac, NAMES[0])
        (old / "keep.txt").write_text("personal")
        for name in NAMES[-3:]:
            self.archive(self.server, name)
        with self.assertRaisesRegex(ValueError, "Unexpected files"):
            pull.sync()
        self.assertEqual("personal", (old / "keep.txt").read_text())
