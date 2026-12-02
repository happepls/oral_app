import datetime as dt
import json
from pathlib import Path
import tempfile
import unittest
import uuid
from unittest.mock import patch

from scheduled_report import DAY, UTC, tick


START = dt.datetime(2026, 12, 1, tzinfo=UTC)


class ScheduleTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.events = Path(temp.name, "events.jsonl")
        self.directory = Path(temp.name, "reports")

    def activity(self, day, session):
        common = dict(timestamp=(START + day * DAY).isoformat(), participant_key="1" * 64,
                      session_key=session, variant="omni", assignment="auto")
        with self.events.open("a") as stream:
            for event in ("session_open", "activity", "session_end"):
                print(json.dumps(dict(common, event=event, event_id=str(uuid.uuid4()))), file=stream)

    def tick(self, now, requested=None):
        return tick(self.events, self.directory, now, requested)

    def test_reports_wait_for_deadlines_and_survive_restart(self):
        started = START + dt.timedelta(hours=5)
        self.activity(0, str(uuid.uuid4()))
        self.activity(7, str(uuid.uuid4()))
        self.assertEqual(([], started + 7 * DAY), self.tick(started))
        self.assertEqual(([], started + 7 * DAY), self.tick(START + 7 * DAY))
        self.assertEqual((["week-one.json"], START + 14 * DAY), self.tick(started + 7 * DAY))
        week = self.directory / "week-one.json"
        original = week.read_bytes()
        self.assertEqual(week.stat().st_mode & 0o777, 0o600)
        self.assertEqual(0, json.loads(original)["arms"]["omni"]["retention"]["d7"]["mature_participants"])
        self.assertEqual((["mature-d7.json"], None), self.tick(START + 15 * DAY))
        final = json.loads((self.directory / "mature-d7.json").read_text())
        self.assertEqual(1, final["arms"]["omni"]["retention"]["d7"]["returned"])
        self.assertNotIn("participant_key", json.dumps(final))
        self.events.unlink()  # Completed schedules check published files without reading raw events.
        self.assertEqual(([], None), self.tick(START + 16 * DAY))
        self.assertEqual(original, week.read_bytes())

    def test_missing_source_or_partial_write_never_publishes_a_report(self):
        self.tick(START)
        with self.assertRaises(FileNotFoundError):
            self.tick(START + 8 * DAY)
        self.assertFalse((self.directory / "week-one.json").exists())
        self.events.touch()
        with patch("scheduled_report.os.replace", side_effect=OSError("disk offline")), self.assertRaises(OSError):
            self.tick(START + 8 * DAY)
        self.assertFalse((self.directory / "week-one.json").exists())
        self.assertFalse(list(self.directory.glob(".pending-*")))
        self.assertEqual(["week-one.json", "mature-d7.json"], self.tick(START + 14 * DAY)[0])

    def test_explicit_start_cannot_silently_rebase_existing_trial(self):
        self.tick(START - DAY, requested=START.date())
        with self.assertRaisesRegex(ValueError, "differs"):
            self.tick(START, requested=(START + DAY).date())
        self.assertEqual([], self.tick(START)[0])


if __name__ == "__main__":
    unittest.main()
