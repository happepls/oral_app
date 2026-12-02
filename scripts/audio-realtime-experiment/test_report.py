import datetime as dt
import hashlib
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
import uuid
from unittest.mock import patch

import report

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "services/ai-omni-service"))
from app.audio_trial_metrics import TrialUsage, region


START = dt.datetime(2026, 12, 1, tzinfo=dt.timezone.utc)
DAY = dt.timedelta(days=1)


class ReportTests(unittest.TestCase):
    def setUp(self):
        self.lines = []

    def row(self, event, variant="omni", person="alice", day=0, session="one", assignment="auto", **fields):
        key = uuid.UUID(int=1)
        row = dict(event=event, event_id=str(uuid.uuid4()), variant=variant, assignment=assignment,
                   participant_key=hashlib.sha256(person.encode()).hexdigest(),
                   session_key=str(uuid.uuid5(key, variant + person + session)),
                   timestamp=(START + day * DAY).isoformat())
        if event.startswith("usage"):
            row.update(response_key=str(uuid.uuid5(key, fields.pop("response", "r1"))))
        self.lines.append(json.dumps(dict(row, **fields)))

    def run_report(self, cutoff=8):
        return report.report(self.lines, START, START + cutoff * DAY)

    def test_per_session_cost_audio_companion_text_and_regions(self):
        for arm, region_name in [("omni", "beijing"), ("audio", "singapore")]:
            self.row("session_open", arm, arm)
            self.row("usage", arm, arm, input_tokens=[100, 200], output_tokens=[50, 100],
                     model=report.MODELS[arm], region=region_name)
            self.row("session_end", arm, arm)
        self.lines.append("[AUDIO_TRIAL] " + self.lines[1])
        data = self.run_report()
        self.assertAlmostEqual(0.002775, data["arms"]["omni"]["cost"]["mean_cny_per_session"])
        self.assertAlmostEqual(0.0028875, data["arms"]["audio"]["cost"]["mean_cny_per_session"])
        self.assertEqual(1, data["quality"]["duplicate_events"])
        self.assertNotIn(hashlib.sha256(b"alice").hexdigest(), json.dumps(data))

    def test_cancelled_or_missing_usage_or_open_session_never_mean_zero_cost(self):
        self.row("session_open")
        self.row("usage_start")
        self.row("usage", response="r2", model=report.MODELS["omni"], region="beijing",
                 input_tokens=[0, 0], output_tokens=[2, 0])
        self.row("session_end")
        self.row("session_open", session="two")
        self.row("usage", session="two", model=report.MODELS["omni"], region="beijing",
                 input_tokens=[0, 0], output_tokens=[0, 0])
        self.row("session_open", session="three")
        self.row("session_end", session="three")
        data = self.run_report()["arms"]["omni"]
        self.assertEqual((3, 2, 0), (data["sessions"], data["closed_sessions"], data["fully_metered_sessions"]))
        self.assertEqual(2, data["cost"]["responses_priced"])
        self.assertIsNone(data["cost"]["mean_cny_per_session"])
        self.assertIsNone(data["cost"]["estimated_total_cny"])
        self.assertGreater(data["cost"]["known_response_subtotal_cny"], 0)

    def test_unknown_prices_are_unmetered_and_text_only_gets_text_tariff(self):
        base = {"model": report.MODELS["audio"], "region": "beijing", "input_tokens": [0, 0], "output_tokens": [100, 0]}
        self.assertAlmostEqual(0.00045, report.response_cost(base, "audio"))
        for change in ({"region": "unknown"}, {"model": "other"}, {"input_tokens": None}, {"output_tokens": [None, 2]}):
            self.assertIsNone(report.response_cost({**base, **change}, "audio"))

    def test_d1_and_d7_only_count_fully_observable_followup_days(self):
        for person, days in [("a", (0, 1, 7)), ("b", (1, 3)), ("c", (6,))]:
            for day in days:
                self.row("session_open", person=person, day=day, session=str(day))
                self.row("activity", person=person, day=day, session=str(day))
        early = self.run_report(7)["arms"]["omni"]["retention"]
        self.assertEqual({"mature_participants": 0, "returned": 0, "rate": None}, early["d7"])
        self.assertEqual({"mature_participants": 2, "returned": 1, "rate": 0.5}, early["d1"])
        late = self.run_report(8)["arms"]["omni"]
        self.assertEqual({"mature_participants": 1, "returned": 1, "rate": 1}, late["retention"]["d7"])
        self.assertEqual(3, late["active_participants_enrolled"])
        self.assertEqual(5, late["sessions"])

    def test_latency_coverage_exclusions_and_privacy(self):
        self.row("session_open")
        for value in (0, 30, None):
            self.row("interrupt", interrupt_ms=value)
        for mode in ("manual", "fallback"):
            self.row("session_open", variant="audio", assignment=mode, session=mode)
            self.row("activity", variant="audio", assignment=mode, session=mode)
        self.lines.append("private-token-or-transcript")
        data = self.run_report()
        self.assertEqual({"attempts": 3, "confirmed": 2, "p50_ms": 0, "p95_ms": 30}, data["arms"]["omni"]["interruption"])
        self.assertEqual(0, data["arms"]["audio"]["sessions"])
        self.assertEqual(1, data["quality"]["manual_sessions_excluded"])
        self.assertEqual(1, data["quality"]["fallback_sessions_excluded"])
        self.assertNotIn("private-token", json.dumps(data))
        self.assertNotIn("participant_key", json.dumps(data))
        self.assertNotIn("session_key", json.dumps(data))

    def test_automatic_crossover_is_excluded(self):
        for arm in report.ARMS:
            self.row("session_open", arm)
            self.row("activity", arm)
        data = self.run_report()
        self.assertEqual(2, data["quality"]["crossover_sessions_excluded"])
        self.assertTrue(all(not arm["sessions"] for arm in data["arms"].values()))


class ProducerTests(unittest.TestCase):
    def test_trial_usage_to_stdout_and_optional_local_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp, "events.jsonl")
            query = dict(trial_session_key=str(uuid.uuid4()), trial_participant_key="a" * 64,
                         trial_variant="audio", trial_assignment="auto")
            args = query, report.MODELS["audio"], "wss://ws.ap-southeast-1.maas.aliyuncs.com/api-ws/v1/realtime"
            with patch.dict(os.environ, {"AUDIO_TRIAL_EVENTS_PATH": ""}):
                self.assertIsNone(TrialUsage.from_query({}, *args[1:]))
                with self.assertLogs(TrialUsage.__module__, level="INFO") as logs:
                    TrialUsage.from_query(*args).record({"id": "private-provider-id"})
                row, = report.parse_rows(logs.output, {})
                self.assertEqual(("usage", "singapore"), (row["event"], row["region"]))
                self.assertNotIn("private-provider-id", logs.output[0])
            with patch.dict(os.environ, {"AUDIO_TRIAL_EVENTS_PATH": str(path)}):
                writer = TrialUsage.from_query(*args)
                writer.start("private-provider-id")
                writer.record({"id": "private-provider-id", "output": [{"content": "private sentence"}],
                               "usage": {"input_tokens": 4, "input_tokens_details": {"text_tokens": 4},
                                         "output_tokens": 5, "output_tokens_details": {"text_tokens": 2, "audio_tokens": 3}}})
                writer.start("interrupted-connection")
                writer.close()
                writer.start("reconnected")
                writer.record({"id": "reconnected", "status": "cancelled"})
                writer.close()
            raw = path.read_text()
            self.assertNotIn("private", raw)
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            rows = list(report.parse_rows(io.StringIO(raw), {}))
            self.assertEqual(["usage_start", "usage", "usage_start", "usage_unfinished", "usage_start", "usage"], [r["event"] for r in rows])
            self.assertEqual([4, 0], rows[1]["input_tokens"])
            self.assertEqual([2, 3], rows[1]["output_tokens"])
            self.assertIsNone(rows[-1]["output_tokens"])
            self.assertAlmostEqual((4*1.677 + 3*13.636)/1e6, report.response_cost(rows[1], "audio"))

    def test_endpoint_region_requires_an_official_hostname(self):
        self.assertEqual("beijing", region("wss://dashscope.aliyuncs.com/api-ws/v1/realtime"))
        self.assertEqual("singapore", region("wss://dashscope-intl.aliyuncs.com/api-ws/v1/realtime"))
        self.assertEqual("unknown", region("wss://local.example/?redirect=dashscope.aliyuncs.com"))


if __name__ == "__main__":
    unittest.main()
