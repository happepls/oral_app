import json
import threading
from types import SimpleNamespace
from unittest.mock import MagicMock, Mock

import pytest
from websockets.sync.server import serve

from app import audio_flash
from app.dashscope_config import DashScopeConfigurationError, audio_flash_endpoint


def test_real_websocket_manual_turn_and_prompt_refresh():
    observed = []
    received = []
    finished = threading.Event()
    closed = threading.Event()

    def provider(ws):
        observed.append((ws.request.path, ws.request.headers["Authorization"]))
        ws.send(json.dumps({"type": "session.created"}))
        observed.append(json.loads(ws.recv(timeout=3)))
        ws.send(json.dumps({"type": "session.updated"}))
        for _ in range(7):
            observed.append(json.loads(ws.recv(timeout=3)))
        for event in ({"type": "response.created", "response": {"id": "r"}},
                      {"type": "response.audio.delta", "response_id": "r", "delta": "AAAA"},
                      {"type": "response.done", "response": {"id": "r", "status": "completed"}}):
            ws.send(json.dumps(event))
        finished.set()

    callback = Mock()
    callback.on_event.side_effect = received.append
    callback.on_close.side_effect = lambda *_: closed.set()
    with serve(provider, "127.0.0.1", 0) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        port = server.socket.getsockname()[1]
        conversation = audio_flash.AudioFlashConversation(callback=callback,
            url=f"ws://127.0.0.1:{port}/api-ws/v1/realtime", api_key="synthetic")
        callback.on_open.side_effect = lambda: conversation.update_session(
            instructions="base", voice="Tina", enable_turn_detection=False)
        conversation.connect()
        conversation.append_audio("AAAA")
        conversation.commit()
        conversation.create_response("one-time coaching")
        conversation.create_response()
        conversation.cancel_response()
        assert finished.wait(3)
        assert closed.wait(3)
    assert observed[0] == ("/api-ws/v1/realtime?model=qwen-audio-3.1-realtime-flash", "Bearer synthetic")
    assert observed[1]["session"] == {
        "voice": "longanlingxin_v3.1", "modalities": ["audio", "text"], "turn_detection": None,
        "instructions": "base", "input_audio_format": "pcm", "output_audio_format": "pcm",
        "enable_input_audio_transcription": True,
    }
    assert [event["type"] for event in observed[2:]] == [
        "input_audio_buffer.append", "input_audio_buffer.commit", "session.update", "response.create",
        "session.update", "response.create", "response.cancel",
    ]
    assert observed[4]["session"] == {"instructions": "base\n\none-time coaching"}
    assert observed[6]["session"] == {"instructions": "base"}
    assert [event["type"] for event in received] == [
        "session.created", "session.updated", "response.created", "response.audio.delta", "response.done",
    ]


@pytest.mark.parametrize("voice,language,expected_voice,code", [
    ("longanhuan_v3.1", "Japanese", "longanhuan_v3.1", "ja"),
    ("xunanchuan_v3.1", "de-DE", "xunanchuan_v3.1", "de"),
    ("longanfengyue_v3.1", "Portuguese", "longanfengyue_v3.1", "pt"),
    ("unexpected", "English", "longanlingxin_v3.1", None),
    (None, "Chinese", "longanlingxin_v3.1", None),
    (None, "Malay", "longanlingxin_v3.1", None),
    (None, "Filipino", "longanlingxin_v3.1", None),
])
def test_selected_voice_and_realtime_language_apply_on_first_update(voice, language, expected_voice, code):
    conn = audio_flash.AudioFlashConversation(callback=Mock(), url="wss://example.invalid",
                                             api_key="test", voice=voice, target_language=language)
    conn._ws = Mock()
    for prompt in ("First task", "Next task"):
        conn.update_session(instructions=prompt, enable_turn_detection=False, voice="Arda")
    first, refresh = [json.loads(call.args[0])["session"] for call in conn._ws.send.call_args_list]
    assert first["voice"] == expected_voice
    assert first.get("output_audio") == ({"language": code} if code else None)
    assert refresh == {"instructions": "Next task"}


def test_first_update_rejection_closes_socket_and_never_reports_configured(monkeypatch):
    ws = Mock()
    ws.recv.side_effect = ['{"type":"session.created"}', '{"type":"error"}']
    monkeypatch.setattr(audio_flash, "connect", lambda *args, **kwargs: ws)
    callback = Mock()
    conversation = audio_flash.AudioFlashConversation(callback=callback, url="wss://example.invalid", api_key="unit")
    with pytest.raises(RuntimeError, match="session configuration failed"):
        conversation.connect()
    assert callback.on_event.call_count == 1
    callback.on_close.assert_called_once()
    ws.close.assert_called_once()


def test_provider_only_welcome_and_late_verified_transcript():
    callback = Mock()
    conversation = audio_flash.AudioFlashConversation(callback=callback, url="wss://example.invalid", api_key="unit")
    socket = conversation._ws = MagicMock()
    conversation.create_tutor_intro("Greet the learner.")
    events = [json.loads(call.args[0]) for call in socket.send.call_args_list]
    item = events[0]["item"]
    assert item["content"][0]["type"] == "input_text"
    assert [event["type"] for event in events] == ["conversation.item.create", "session.update", "response.create"]
    later = [
        {"type": "response.created", "response": {"id": "welcome"}},
        {"type": "response.done", "response": {"id": "previous"}},
        {"type": "response.done", "response": {"id": "welcome"}},
        {"type": "input_audio_buffer.committed", "item_id": "spoken"},
        {"type": "response.done", "response": {"id": "reply"}},
        {"type": "conversation.item.input_audio_transcription.completed", "item_id": "spoken", "transcript": "Coffee."},
        {"type": "error", "error": {"code": "unrelated_error"}},
    ]
    late_cancel = {"type": "invalid_request_error", "code": "invalid_value",
                   "param": "response.cancel", "message": "Conversation has no active response."}
    later.append({"type": "error", "error": {**late_cancel, "param": "response.create"}})
    delete_counts = {}
    def observe(event):
        if event["type"] == "response.done":
            delete_counts[event["response"]["id"]] = sum(
                json.loads(call.args[0])["type"] == "conversation.item.delete" for call in socket.send.call_args_list
            )
    callback.on_event.side_effect = observe
    socket.__iter__.return_value = iter(map(json.dumps, [
        {"type": "conversation.item.created", "item": item}, {"type": "error", "error": late_cancel}, *later,
    ]))
    conversation._receive()
    assert [call.args[0] for call in callback.on_event.call_args_list] == later
    assert delete_counts == {"previous": 0, "welcome": 1, "reply": 1}
    assert json.loads(socket.send.call_args.args[0]) == {"type": "conversation.item.delete", "item_id": item["id"]}


def test_provider_override_pairs_endpoint_with_its_own_credential():
    config = SimpleNamespace(ws_url="wss://workspace.ap-southeast-1.maas.aliyuncs.com/api-ws/v1/realtime")
    env = {"QWEN3_OMNI_API_KEY": "public", "DASHSCOPE_API_KEY": "workspace"}
    assert audio_flash_endpoint(config, env) == (config.ws_url, "workspace")
    public = "wss://dashscope.aliyuncs.com/api-ws/v1/realtime"
    assert audio_flash_endpoint(config, {**env, "AUDIO_FLASH_PROVIDER_WS_URL": public}) == (public, "public")
    for invalid in ("wss://other.example/api-ws/v1/realtime", public + "?model=x", public + "/wrong"):
        with pytest.raises(DashScopeConfigurationError):
            audio_flash_endpoint(config, {**env, "AUDIO_FLASH_PROVIDER_WS_URL": invalid})
