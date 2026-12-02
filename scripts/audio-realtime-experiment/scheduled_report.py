#!/usr/bin/env python3
"""Generate the local trial's week-one and mature D7 reports, including after restarts."""
import argparse
import datetime as dt
import fcntl
import json
import os
from pathlib import Path
import tempfile
import time

from report import DAY, UTC, report, timestamp


def publish(path, value):
    """Readers see either the previous complete file or the next complete file."""
    fd, temp = tempfile.mkstemp(prefix=".pending-", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            json.dump(value, stream, indent=2)
            stream.write("\n")
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temp, path)
        directory = os.open(path.parent, os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        Path(temp).unlink(missing_ok=True)


def tick(events, directory, now, requested_start=None):
    """Return issued filenames and the next due time. A missing due input is retried."""
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (directory / ".schedule.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        state_path = directory / "enrollment.json"
        if not state_path.exists():
            first_date = requested_start or now.date()
            publish(state_path, {"first_utc_date": first_date.isoformat(), "activated_at": now.isoformat()})
        state = json.loads(state_path.read_text(encoding="utf-8"))
        first_date = dt.date.fromisoformat(state["first_utc_date"])
        if requested_start and requested_start != first_date:
            raise ValueError("enrollment start differs from the stored trial")
        start = dt.datetime.combine(first_date, dt.time.min, UTC)
        activation = timestamp(state["activated_at"])
        week_cutoff = start + 7 * DAY
        # A mid-day first installation still waits seven elapsed days for the first report.
        week_due = activation + 7 * DAY if activation.date() == first_date else week_cutoff
        generated = []
        for filename, cutoff, due in (("week-one.json", week_cutoff, week_due),
                                      ("mature-d7.json", start + 14 * DAY, start + 14 * DAY)):
            path = directory / filename
            if path.exists():
                continue
            if now < due:
                return generated, due
            with events.open(encoding="utf-8") as stream:
                aggregate = report(stream, start, as_of=cutoff)
            aggregate["scheduled_cutoff_utc"] = cutoff.isoformat()
            aggregate["generated_at_utc"] = now.isoformat()
            publish(path, aggregate)
            generated.append(filename)
        return generated, None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--events", type=Path, default=Path("/trial/events.jsonl"))
    parser.add_argument("--reports", type=Path, default=Path("/trial/reports"))
    parser.add_argument("--start", type=dt.date.fromisoformat, help="UTC enrollment date on first launch")
    parser.add_argument("--poll-seconds", type=int, default=300)
    parser.add_argument("--once", action="store_true", help="check deadlines once and exit")
    args = parser.parse_args()
    if not 1 <= args.poll_seconds <= 3600:
        parser.error("--poll-seconds must be between 1 and 3600")
    os.umask(0o077)
    while True:
        now = dt.datetime.now(UTC)
        wait = args.poll_seconds
        try:
            generated, due = tick(args.events, args.reports, now, args.start)
            for name in generated:
                print(f"Published {name}", flush=True)
            if args.once:
                return
            wait = 3600 if due is None else min(wait, max(1, (due - now).total_seconds()))
        except OSError as error:
            if args.once:
                raise SystemExit(f"Report storage unavailable ({type(error).__name__})") from None
            print(f"Report storage unavailable ({type(error).__name__}). Retrying.", flush=True)
        time.sleep(wait)


if __name__ == "__main__":
    main()
