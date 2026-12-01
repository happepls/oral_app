"""Qwen Audio 3.1 Flash WebSocket transport for the isolated scene service."""
import json
import threading
from urllib.parse import urlencode

from websockets.exceptions import ConnectionClosed
from websockets.sync.client import connect


MODEL = "qwen-audio-3.1-realtime-flash"
VOICE = "longanqian_v3.1"
_OPENING_ITEM = "guaji-session-opening"


class AudioFlashConversation:
    def __init__(self, *, callback, url, api_key):
        self.callback = callback
        self.url = url + "?" + urlencode({"model": MODEL})
        self._key = api_key
        self._ws = None
        self._lock = threading.RLock()
        self._closed = threading.Event()
        self._base_prompt = ""
        self._first_update = True
        self._temporary_prompt = False
        self._opening_pending = False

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
                # The provider requires a user-role item for an opening. Keep
                # this application control outside history, scoring and ASR.
                if (event["type"] == "conversation.item.created"
                        and (event.get("item") or {}).get("id") == _OPENING_ITEM):
                    continue
                if event["type"] == "response.done" and self._opening_pending:
                    self._send({"type": "conversation.item.delete", "item_id": _OPENING_ITEM})
                    self._opening_pending = False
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
                session.update(voice=VOICE, modalities=["audio", "text"], turn_detection=None,
                               input_audio_format="pcm", output_audio_format="pcm",
                               enable_input_audio_transcription=True)
            self._send({"type": "session.update", "session": session})
            self._base_prompt = instructions
            self._first_update = False
            self._temporary_prompt = False

    def create_response(self, instructions=None):
        self._create_response({"instructions": instructions})

    def create_welcome_response(self, instructions):
        # Beijing rejects response.create before the first user item, even
        # with a system item. An explicit application cue carries no speech.
        with self._lock:
            self._send({"type": "conversation.item.create", "item": {
                "id": _OPENING_ITEM, "type": "message", "role": "user",
                "content": [{"type": "input_text", "text": "[Application event: lesson opened.]"}],
            }})
            self._opening_pending = True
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
