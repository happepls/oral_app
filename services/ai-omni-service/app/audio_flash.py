"""Qwen Audio 3.1 Flash WebSocket transport for the isolated scene service."""
import json
import threading
from urllib.parse import urlencode
from uuid import uuid4

from websockets.exceptions import ConnectionClosed
from websockets.sync.client import connect


MODEL = "qwen-audio-3.1-realtime-flash"
DEFAULT_VOICE = "longanlingxin_v3.1"
VOICES = {DEFAULT_VOICE, "longanhuan_v3.1", "xunanchuan_v3.1", "longanfengyue_v3.1"}
_OUTPUT_LANGUAGES = {
    "japanese": "ja", "korean": "ko", "french": "fr", "german": "de",
    "portuguese": "pt", "italian": "it", "vietnamese": "vi", "indonesian": "id",
    "arabic": "ar", "spanish": "es", "russian": "ru", "thai": "th",
}
_TUTOR_CUE_PREFIX = "guaji-cue-"


class AudioFlashConversation:
    def __init__(self, *, callback, url, api_key, voice=None, target_language=""):
        self.callback = callback
        self.voice = voice if voice in VOICES else DEFAULT_VOICE
        language = (target_language or "").strip().lower()
        code = language.replace("_", "-").split("-")[0]
        self.output_language = _OUTPUT_LANGUAGES.get(language) or (code if code in _OUTPUT_LANGUAGES.values() else None)
        self.url = url + "?" + urlencode({"model": MODEL})
        self._key = api_key
        self._ws = None
        self._lock = threading.RLock()
        self._closed = threading.Event()
        self._base_prompt = ""
        self._first_update = True
        self._temporary_prompt = False
        # Updated only by the provider event reader, in wire order.
        self._acknowledged_cue = None
        self._response_cues = {}

    def connect(self):
        # Called in the app's connection worker, as is the Omni SDK.
        self._ws = connect(self.url, additional_headers={"Authorization": "Bearer " + self._key},
                           open_timeout=10, close_timeout=2, max_size=4 * 1024 * 1024)
        opened = False
        try:
            created = json.loads(self._ws.recv(timeout=10))
            if created.get("type") != "session.created":
                raise RuntimeError("audio flash session creation failed")
            self.callback.on_event(created)
            opened = True
            self.callback.on_open()  # Builds the existing scene prompt and sends session.update.
            updated = json.loads(self._ws.recv(timeout=10))
            if updated.get("type") != "session.updated":
                raise RuntimeError("audio flash session configuration failed")
            self.callback.on_event(updated)
            threading.Thread(target=self._receive, name="audio-flash-events", daemon=True).start()
        except Exception:
            self.close()
            if opened:
                self.callback.on_close(1011, "audio flash handshake failed")
            raise

    def _receive(self):
        try:
            for raw in self._ws:
                if self._closed.is_set():
                    break
                event = json.loads(raw)
                if event["type"] == "error":
                    error = event.get("error") or {}
                    # Browser audio can still be playing after server inference
                    # finishes. A simultaneous cancel then has already succeeded locally.
                    if (error.get("type") == "invalid_request_error" and error.get("code") == "invalid_value"
                            and error.get("param") == "response.cancel"
                            and error.get("message") == "Conversation has no active response."):
                        continue
                item_id = (event.get("item") or {}).get("id") or ""
                if event["type"] == "conversation.item.created" and item_id.startswith(_TUTOR_CUE_PREFIX):
                    self._acknowledged_cue = item_id
                    continue
                rid = (event.get("response") or {}).get("id")
                if event["type"] == "response.created" and rid and self._acknowledged_cue:
                    self._response_cues[rid] = self._acknowledged_cue
                    self._acknowledged_cue = None
                if event["type"] == "response.done":
                    cue = self._response_cues.pop(rid, None)
                    if cue:
                        self._send({"type": "conversation.item.delete", "item_id": cue})
                self.callback.on_event(event)
        except (ConnectionClosed, OSError, ValueError):
            # The close callback drives reconnection without logging provider payloads.
            pass
        finally:
            intentional = self._closed.is_set()
            self.close()
            self.callback.on_close(1000 if intentional else 1011, "audio flash connection closed")

    def close(self):
        self._closed.set()
        if self._ws is not None:
            self._ws.close()

    def ping(self):
        if self._ws and not self._closed.is_set():
            self._ws.ping()

    def _send(self, event):
        with self._lock:
            self._ws.send(json.dumps(event, ensure_ascii=False))

    def update_session(self, *, instructions, enable_turn_detection, **_omni_options):
        # The existing button controls commit and response creation, including
        # waiting for independent student evidence. Server VAD would reply twice.
        if enable_turn_detection:
            raise ValueError("audio flash scene requires manual turns")
        with self._lock:
            session = {"instructions": instructions}
            if self._first_update:
                session.update(voice=self.voice, modalities=["audio", "text"], turn_detection=None,
                               input_audio_format="pcm", output_audio_format="pcm",
                               enable_input_audio_transcription=True)
                if self.output_language:
                    session["output_audio"] = {"language": self.output_language}
            self._send({"type": "session.update", "session": session})
            self._base_prompt = instructions
            self._first_update = False
            self._temporary_prompt = False

    def create_response(self, instructions=None):
        self._create_response({"instructions": instructions})

    def create_tutor_intro(self, instructions):
        # Both a new session and a cleared subtask have no learner item.
        # This provider-only cue authorizes the intro without inventing speech.
        with self._lock:
            self._send({"type": "conversation.item.create", "item": {
                "id": _TUTOR_CUE_PREFIX + uuid4().hex[:22], "type": "message", "role": "user",
                "content": [{"type": "input_text", "text": "[Application event: introduce the current task.]"}],
            }})
            self.create_response(instructions)

    def send_raw(self, payload):
        event = json.loads(payload)
        if event["type"] == "response.create":
            self._create_response(event.get("response", {}))
        else:
            self._send(event)

    def _create_response(self, response):
        with self._lock:
            # Flash documents per-response overrides for modalities/voice.
            # Use the session prompt for this directive and restore it before
            # the next inference. All inferences are explicitly requested.
            instructions = response.pop("instructions", None)
            if instructions or self._temporary_prompt:
                prompt = self._base_prompt + "\n\n" + instructions if instructions else self._base_prompt
                self._send({"type": "session.update", "session": {"instructions": prompt}})
                self._temporary_prompt = bool(instructions)
            event = {"type": "response.create"}
            if response:
                event["response"] = response
            self._send(event)

    def append_audio(self, audio):
        self._send({"type": "input_audio_buffer.append", "audio": audio})

    def commit(self):
        self._send({"type": "input_audio_buffer.commit"})

    def clear_appended_audio(self):
        self._send({"type": "input_audio_buffer.clear"})

    def cancel_response(self):
        self._send({"type": "response.cancel"})
