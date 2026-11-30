#!/usr/bin/env python3
"""Read only a bounded numeric response; never persist failed response bodies."""
import importlib.util
import json
import os
from pathlib import Path
import sys
import urllib.error
import urllib.request

spec = importlib.util.spec_from_file_location("sdlc_monitor", Path(__file__).with_name("sdlc-monitor.py"))
monitor = importlib.util.module_from_spec(spec)
spec.loader.exec_module(monitor)

DAILY_URL = "https://guajiguaji.top/api/users/monitoring/daily"
SOURCE_REASONS = {
    "daily_backup_record_missing", "daily_backup_record_invalid", "daily_coverage_insufficient",
    "daily_heartbeat_stale", "daily_no_requests", "daily_source_timeout", "daily_source_unavailable",
}


class CollectionFailure(ValueError):
    """Carries a fixed diagnostic code safe for Actions and artifacts."""


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def http_failure(response):
    if response.status in (401, 403):
        return CollectionFailure("daily_auth_denied")
    if response.status == 503 and response.headers.get_content_type() == "application/json":
        body = response.read(1025)
        if len(body) <= 1024:
            try:
                data = json.loads(body)
                reason = data.get("reason") if isinstance(data, dict) else None
                if isinstance(reason, str) and reason in SOURCE_REASONS:
                    return CollectionFailure(reason)
            except (ValueError, UnicodeDecodeError):
                pass
    return CollectionFailure("daily_source_unavailable")


def collect(token, opener=None):
    if len(token) < 32:
        raise CollectionFailure("daily_read_token_missing")
    request = urllib.request.Request(DAILY_URL, headers={
        "Authorization": f"Bearer {token}", "Accept": "application/json",
        # Production ingress rejects Python's generic default User-Agent.
        "User-Agent": "oral-app-daily-monitor/1.0",
    })
    opener = opener or urllib.request.build_opener(NoRedirect())
    try:
        response = opener.open(request, timeout=15)
    except urllib.error.HTTPError as error:
        with error:
            raise http_failure(error) from None
    with response:
        if response.status != 200:
            raise http_failure(response)
        if response.headers.get_content_type() != "application/json":
            raise CollectionFailure("daily_invalid_response")
        raw = response.read(16385)
        if len(raw) > 16384:
            raise CollectionFailure("daily_invalid_response")
    try:
        return monitor.validate_aggregate(json.loads(raw))
    except ValueError:
        raise CollectionFailure("daily_invalid_response") from None


def main():
    destination = Path(sys.argv[1] if len(sys.argv) > 1 else "/tmp")
    metrics_path = destination / "daily-metrics.json"
    evaluation_path = destination / "guaji-1-aggregate-evaluation.json"
    metrics_path.unlink(missing_ok=True)
    try:
        metrics = collect(os.environ.get("GUAJI_MONITOR_READ_TOKEN", ""))
        evaluation = monitor.evaluate(metrics, monitor.parse_bands(monitor.ROOT / "bands.yaml"))
        metrics_path.write_text(json.dumps(metrics, sort_keys=True) + "\n")
    except Exception as error:
        # Only CollectionFailure carries a known code. Other exception text may contain credentials.
        reason = str(error) if isinstance(error, CollectionFailure) else "daily_source_unavailable"
        evaluation = {"severity": "diagnose", "reasons": [reason], "redacted_summary": ""}
        evaluation_path.write_text(json.dumps(evaluation) + "\n")
        print(f"guaji-1 daily observation failed ({reason})")
        return 1
    evaluation_path.write_text(json.dumps(evaluation, sort_keys=True) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
