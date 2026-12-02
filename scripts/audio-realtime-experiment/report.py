#!/usr/bin/env python3
"""Aggregate seven UTC enrollment days from the local audio experiment's JSONL."""
import argparse
from collections import Counter, defaultdict
import datetime as dt
import json
import math
from pathlib import Path
import re
import sys
import uuid


UTC = dt.timezone.utc
DAY = dt.timedelta(days=1)
ARMS = ("omni", "audio")
MODELS = {"omni": "qwen3.8-omni-flash-realtime", "audio": "qwen-audio-3.1-realtime-flash"}
# Mainland billing account list prices, CNY / million tokens, verified 2026-12-01.
# Order: input text, input audio, output text, output audio.
RATES = {"beijing": (1.5, 6, 4.5, 12), "singapore": (1.677, 6.781, 5.104, 13.636)}
EVENTS = {"session_open", "session_end", "activity", "interrupt", "usage_start", "usage", "usage_unfinished"}


def timestamp(value):
    moment = dt.datetime.fromisoformat(value.replace("Z", "+00:00"))
    if moment.utcoffset() is None:
        raise ValueError("timestamp requires UTC offset")
    return moment.astimezone(UTC)


def parse_rows(lines, stats):
    seen = set()
    for line in lines:
        if "[AUDIO_TRIAL] " in line:
            line = line.partition("[AUDIO_TRIAL] ")[2]
        try:
            row = json.loads(line)
            if not isinstance(row, dict) or row.get("event") not in EVENTS:
                continue
            event_id = uuid.UUID(row["event_id"])
            row["session_key"] = str(uuid.UUID(row["session_key"]))
            if (row.get("variant") not in ARMS or row.get("assignment") not in ("auto", "manual", "fallback")
                    or not re.fullmatch("[a-f0-9]{64}", row["participant_key"])):
                raise ValueError
            row["time"] = timestamp(row["timestamp"])
            if row["event"].startswith("usage"):
                row["response_key"] = str(uuid.UUID(row["response_key"]))
        except (ValueError, TypeError, KeyError, AttributeError):
            stats["invalid_lines"] += 1
            continue
        if event_id in seen:
            stats["duplicate_events"] += 1
            continue
        seen.add(event_id)
        yield row


def response_cost(row, variant):
    if row.get("model") != MODELS[variant] or row.get("region") not in RATES:
        return None
    inp, out = row.get("input_tokens"), row.get("output_tokens")
    if not all(isinstance(pair, list) and len(pair) == 2 and
               all(type(n) is int and 0 <= n <= 10**12 for n in pair) for pair in (inp, out)):
        return None
    text, audio = out
    if variant == "audio" and audio > 0:
        text = 0  # accompanying text in speech output is free on Qwen-Audio 3.1
    return sum(n * rate for n, rate in zip((*inp, text, audio), RATES[row["region"]])) / 1_000_000


def ratio(value, denominator):
    return round(value / denominator, 9) if denominator else None


def arm_report(variant, sessions, active_days, start, end, as_of):
    attempts = []
    interruptions = 0
    enrolled_sessions = 0
    closed_sessions = 0
    costs = []
    known_subtotal = 0
    known_responses = 0
    response_count = 0
    orphan_sessions = 0
    for events in sessions:
        opened = min((r["time"] for r in events if r["event"] == "session_open"), default=None)
        if opened is None:
            if any(start <= r["time"] < end for r in events):
                orphan_sessions += 1
            continue
        if not start <= opened < end:
            continue
        enrolled_sessions += 1
        closed = any(r["event"] == "session_end" and r["time"] >= opened for r in events)
        closed_sessions += int(closed)
        responses = {}
        for r in events:
            if r["event"] == "interrupt":
                interruptions += 1
                value = r.get("interrupt_ms")
                if type(value) in (int, float) and math.isfinite(value) and value >= 0:
                    attempts.append(value)
            elif r["event"].startswith("usage"):
                key = r["response_key"]
                responses.setdefault(key, None)
                if r["event"] == "usage":
                    responses[key] = response_cost(r, variant)
        priced = [v for v in responses.values() if v is not None]
        known_subtotal += sum(priced)
        response_count += len(responses)
        known_responses += len(priced)
        if closed and responses and len(priced) == len(responses):
            costs.append(sum(priced))
    attempts.sort()
    retention = {}
    enrollments = [days for days in active_days if start.date() <= min(days) < end.date()]
    for lag in (1, 7):
        eligible = [days for days in enrollments if min(days) + (lag + 1) * DAY <= as_of.date()]
        returned = sum(min(days) + lag * DAY in days for days in eligible)
        retention[f"d{lag}"] = {"mature_participants": len(eligible), "returned": returned,
                                 "rate": ratio(returned, len(eligible))}
    mean = ratio(sum(costs), len(costs))
    complete = len(costs) == enrolled_sessions and not orphan_sessions
    return {
        "sessions": enrolled_sessions, "closed_sessions": closed_sessions, "fully_metered_sessions": len(costs),
        "sessions_missing_open": orphan_sessions, "active_participants_enrolled": len(enrollments),
        "cost": {"mean_cny_per_session": mean if complete else None,
                 "mean_cny_per_fully_metered_session": mean,
                 "estimated_total_cny": round(known_subtotal, 9) if enrolled_sessions and complete else None,
                 "known_response_subtotal_cny": round(known_subtotal, 9) if known_responses else None,
                 "responses_observed": response_count, "responses_priced": known_responses},
        "interruption": {"attempts": interruptions, "confirmed": len(attempts),
                         "p50_ms": attempts[math.ceil(0.50 * len(attempts)) - 1] if attempts else None,
                         "p95_ms": attempts[math.ceil(0.95 * len(attempts)) - 1] if attempts else None},
        "retention": retention,
    }


def report(lines, start, as_of=None):
    stats = Counter()
    rows = list(parse_rows(lines, stats))
    if as_of is None:
        as_of = max((r["time"] for r in rows), default=start)
    end = start + 7 * DAY
    by_session = defaultdict(list)
    participant_arms = defaultdict(set)
    for row in rows:
        if row["time"] > as_of:
            continue
        by_session[row["session_key"]].append(row)
        if row["assignment"] == "auto":
            participant_arms[row["participant_key"]].add(row["variant"])
    days = {arm: defaultdict(set) for arm in ARMS}
    sessions = {arm: [] for arm in ARMS}
    for events in by_session.values():
        identities = {(r["participant_key"], r["variant"], r["assignment"]) for r in events}
        if len(identities) != 1:
            stats["mixed_sessions_excluded"] += 1
            continue
        participant, variant, assignment = identities.pop()
        if assignment != "auto" or len(participant_arms[participant]) != 1:
            if any(start <= r["time"] < end for r in events):
                stats[f"{assignment if assignment != 'auto' else 'crossover'}_sessions_excluded"] += 1
            continue
        sessions[variant].append(events)
        for r in events:
            if r["event"] == "activity":
                days[variant][participant].add(r["time"].date())
    arms = {arm: arm_report(arm, sessions[arm], days[arm].values(), start, end, as_of) for arm in ARMS}

    def difference(*path):
        left, right = arms["audio"], arms["omni"]
        for key in path:
            left, right = left[key], right[key]
        return None if left is None or right is None else round(left - right, 9)

    return {"start_utc": start.isoformat(), "enrollment_end_exclusive_utc": end.isoformat(),
            "as_of_utc": as_of.isoformat(), "seven_days_elapsed": as_of >= end,
            "cost_basis": "CNY realtime model list price, 2026-12-01", "arms": arms,
            "audio_minus_omni": {"mean_cny_per_session": difference("cost", "mean_cny_per_session"),
                                 "p95_interrupt_ms": difference("interruption", "p95_ms"),
                                 "d1_rate": difference("retention", "d1", "rate"),
                                 "d7_rate": difference("retention", "d7", "rate")},
            "quality": dict(stats)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--start", required=True, type=dt.date.fromisoformat, help="first UTC enrollment date")
    parser.add_argument("--as-of", type=timestamp, help="observation cutoff; defaults to last observed trial event")
    parser.add_argument("paths", nargs="*", type=Path, help="JSONL files; defaults to stdin")
    args = parser.parse_args()
    if args.as_of is not None and args.as_of > dt.datetime.now(UTC):
        parser.error("--as-of must be an observed time in the past")
    def lines():
        if not args.paths:
            yield from sys.stdin
        for path in args.paths:
            with path.open(encoding="utf-8") as source:
                yield from source
    print(json.dumps(report(lines(), dt.datetime.combine(args.start, dt.time.min, UTC), args.as_of), indent=2))


if __name__ == "__main__":
    main()
