"""Opt-in scalar usage telemetry for eligible local realtime trial connections."""
import datetime as dt
import json
import logging
import os
import re
import threading
import uuid
from urllib.parse import urlsplit


MODELS = {"qwen3.8-omni-flash-realtime", "qwen-audio-3.1-realtime-flash"}
log = logging.getLogger(__name__)


def region(ws_url):
    host = urlsplit(ws_url or "").hostname or ""
    if host == "dashscope.aliyuncs.com" or host.endswith(".cn-beijing.maas.aliyuncs.com"):
        return "beijing"
    if host == "dashscope-intl.aliyuncs.com" or host.endswith(".ap-southeast-1.maas.aliyuncs.com"):
        return "singapore"
    return "unknown"


def counts(usage, direction):
    details = usage.get(direction + "_tokens_details")
    details = details if isinstance(details, dict) else {}
    total = usage.get(direction + "_tokens")
    text, audio = (details.get(kind + "_tokens") for kind in ("text", "audio"))
    # An explicitly reconciled total can establish that an absent modality consumed zero.
    if type(total) is int and total >= 0:
        if text is None and audio == total:
            text = 0
        if audio is None and text == total:
            audio = 0
    if not all(type(v) is int and v >= 0 for v in (text, audio)):
        return None
    if total is not None and (type(total) is not int or total != text + audio):
        return None
    return [text, audio]


class TrialUsage:
    @classmethod
    def from_query(cls, query, model, ws_url):
        if not os.environ.get("AUDIO_TRIAL_EVENTS_PATH"):
            return None
        participant = query.get("trial_participant_key", "")
        variant = query.get("trial_variant")
        assignment = query.get("trial_assignment")
        if (variant not in ("omni", "audio") or assignment not in ("auto", "manual", "fallback")
                or not re.fullmatch("[0-9a-f]{64}", participant)):
            return None
        try:
            session = uuid.UUID(query.get("trial_session_key", ""))
        except (TypeError, ValueError, AttributeError):
            return None
        return cls(session, participant, variant, assignment, model, region(ws_url))

    def __init__(self, session, participant, variant, assignment, model, billing_region):
        self.session = session
        self.fields = dict(session_key=str(session), participant_key=participant, variant=variant,
                           assignment=assignment, model=model if model in MODELS else "unpriced", region=billing_region)
        self.pending = set()
        self.lock = threading.Lock()

    def emit(self, event, response_id, **fields):
        key = uuid.uuid5(self.session, response_id)
        row = dict(self.fields, event=event, response_key=str(key), event_id=str(uuid.uuid5(key, event)),
                   timestamp=dt.datetime.now(dt.timezone.utc).isoformat(), **fields)
        line = json.dumps(row, separators=(",", ":"))
        log.info("[AUDIO_TRIAL] %s", line)
        path = os.environ.get("AUDIO_TRIAL_EVENTS_PATH")
        if path:
            try:
                fd = os.open(path, os.O_CREAT | os.O_APPEND | os.O_WRONLY, 0o600)
                try:
                    os.write(fd, (line + "\n").encode())
                finally:
                    os.close(fd)
            except OSError:
                log.warning("audio trial usage file unavailable")

    def start(self, response_id):
        if not isinstance(response_id, str) or not response_id:
            return
        with self.lock:
            if response_id in self.pending:
                return
            self.pending.add(response_id)
        self.emit("usage_start", response_id)

    def record(self, response):
        response = response if isinstance(response, dict) else {}
        response_id = response.get("id")
        if not isinstance(response_id, str) or not response_id:
            response_id = str(uuid.uuid4())
        with self.lock:
            self.pending.discard(response_id)
        usage = response.get("usage")
        usage = usage if isinstance(usage, dict) else {}
        self.emit("usage", response_id, input_tokens=counts(usage, "input"),
                  output_tokens=counts(usage, "output"))

    def close(self):
        with self.lock:
            pending, self.pending = self.pending, set()
        for response_id in pending:
            self.emit("usage_unfinished", response_id)
