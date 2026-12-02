import asyncio
import os
import sys
from unittest.mock import AsyncMock, Mock

import httpx
import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

sys.path.insert(0, os.path.dirname(__file__))
import _omni_stubs

main = _omni_stubs.load_main()
import scene_access

USER = '00000000-0000-4000-8000-000000000001'
ACCESS = {'membership': {'active': True, 'status': 'active', 'source': 'prepaid'}, 'unlocked_count': 4, 'scenarios': []}


@pytest.mark.parametrize('path,payload', [
    ('/generate-scene-image', {'scenario_title': 'fourth'}),
    ('/generate-scenario-image', {'scenario_title': 'fourth', 'goal_id': 7}),
    ('/generate-scenarios', {}), ('/tts', {'text': 'hello'}), ('/translate', {'text': 'hello'}),
])
def test_direct_http_requires_identity_before_paid_calls(monkeypatch, path, payload):
    paid = AsyncMock()
    monkeypatch.setattr(main, '_try_wanx_image', paid)
    response = TestClient(main.app).post(path, json=payload)
    assert response.status_code == 401
    paid.assert_not_called()


@pytest.mark.parametrize('valid_secret', [True, False])
def test_tts_internal_identity_reaches_real_middleware_before_synthesis(monkeypatch, valid_secret):
    monkeypatch.setenv('INTERNAL_AUTH_SECRET', 'tts-internal-test')
    authority = AsyncMock(return_value=ACCESS)
    monkeypatch.setattr(scene_access, 'check_access', authority)
    provider = Mock(return_value=Mock(status_code=200, output={'audio': {'url': 'https://example.com/synthetic.wav'}}))
    monkeypatch.setattr(main.dashscope.MultiModalConversation, 'call', provider)
    download = Mock(return_value=(b'RIFF-synthetic', 'audio/wav'))
    monkeypatch.setattr(main, '_validated_urlopen', download)
    response = TestClient(main.app).post('/tts', json={'text': 'こんにちは'}, headers={
        'X-Guaji-Internal-Auth': 'tts-internal-test' if valid_secret else 'wrong-test-secret',
        'X-Guaji-User-ID': USER,
    })
    if valid_secret:
        assert response.status_code == 200
        assert response.content == b'RIFF-synthetic'
        authority.assert_awaited_once_with(USER, None, None, None, 'generate')
        provider.assert_called_once()
    else:
        assert response.status_code == 401
        authority.assert_not_called()
        provider.assert_not_called()
        download.assert_not_called()


def test_tts_provider_401_is_reported_as_upstream_auth_failure(monkeypatch):
    monkeypatch.setattr(main, 'check_request_access', AsyncMock(return_value=ACCESS))
    monkeypatch.setattr(main.dashscope.MultiModalConversation, 'call', Mock(return_value=Mock(status_code=401)))
    response = TestClient(main.app).post('/tts', json={'text': 'Hello', 'voice': 'Serena'})
    assert response.status_code == 502
    assert response.json()['detail']['code'] == 'dashscope_authentication_failed'
    assert response.json()['detail']['retryable'] is False


def test_http_body_survives_authorization_middleware(monkeypatch):
    access = AsyncMock(return_value=ACCESS)
    paid = AsyncMock(return_value='https://example.com/image.png')
    monkeypatch.setattr(main, 'check_request_access', access)
    monkeypatch.setattr(main, '_try_wanx_image', paid)
    response = TestClient(main.app).post('/generate-scene-image', json={'scenario_title': 'owned-scene'})
    assert response.status_code == 200
    assert access.await_args.args[1] == {'scenario_title': 'owned-scene'}
    assert paid.await_args.args[0] == 'owned-scene'


@pytest.mark.parametrize('path', ['/daily-question/re-answer', '/daily-question/change-question'])
@pytest.mark.parametrize('headers', [{'Authorization': 'Bearer test'}, {'Cookie': 'accessToken=test'}])
def test_bodyless_pro_controls_reach_authority_and_handler(monkeypatch, path, headers):
    access = AsyncMock(return_value=ACCESS)
    monkeypatch.setattr(main, 'check_request_access', access)
    monkeypatch.setattr(main, 'get_user_context', AsyncMock(return_value={'id': USER, 'access': ACCESS}))
    monkeypatch.setattr(main, '_get_redis_client', lambda: Mock(delete=AsyncMock()))
    monkeypatch.setattr(main, 'handle_daily_question', AsyncMock(return_value={'question_text': 'Synthetic question'}))
    monkeypatch.setattr(main, '_advance_daily_qa_pool', AsyncMock(return_value={'question_text': 'Synthetic question'}))
    response = TestClient(main.app).post(path, headers=headers)
    assert response.status_code == 200
    assert response.json()['data']['question_text'] == 'Synthetic question'
    assert access.await_args.args[1:] == ({}, 'pro')


@pytest.mark.parametrize('path', ['/daily-question/re-answer', '/daily-question/change-question'])
@pytest.mark.parametrize('status', [401, 403, 503])
def test_bodyless_pro_controls_fail_closed(monkeypatch, path, status):
    monkeypatch.setattr(main, 'check_request_access', AsyncMock(side_effect=HTTPException(status, 'denied')))
    provider = AsyncMock()
    monkeypatch.setattr(main, 'handle_daily_question', provider)
    monkeypatch.setattr(main, '_advance_daily_qa_pool', provider)
    assert TestClient(main.app).post(path).status_code == status
    provider.assert_not_called()


@pytest.mark.parametrize('content', ['not-json', '[]'])
def test_nonempty_invalid_json_still_rejects_before_authority(monkeypatch, content):
    access = AsyncMock()
    monkeypatch.setattr(main, 'check_request_access', access)
    assert TestClient(main.app).post('/daily-question/re-answer', content=content).status_code == 400
    access.assert_not_called()


@pytest.mark.parametrize('input_kind', ['text', 'audio', 'uncommitted_audio'])
@pytest.mark.parametrize('exit_kind', ['disconnect', 'authority_denial', 'provider_error'])
def test_exit_settles_committed_input_with_real_redis(monkeypatch, input_kind, exit_kind):
    url = os.getenv('SCENE_ACCESS_TEST_REDIS_URL')
    if not url:
        pytest.skip('SCENE_ACCESS_TEST_REDIS_URL required for actual Redis settlement')
    import redis
    import redis.asyncio as async_redis
    from uuid import uuid4
    user = str(uuid4())
    sync_client = redis.Redis.from_url(url, decode_responses=True)
    authority = AsyncMock(return_value=ACCESS)
    clients = []
    def redis_client():
        if not clients:
            clients.append(async_redis.Redis.from_url(url, decode_responses=True))
        return clients[0]
    for flag in ['SCENE_AUDIO_EVIDENCE_ENABLED', 'SCENE_CURRENT_TURN_TEACHING_ENABLED', 'SCENE_EXPRESSION_FEEDBACK_ENABLED']:
        monkeypatch.setenv(flag, 'false')
    monkeypatch.setattr(main, 'check_token_access', AsyncMock(return_value=ACCESS))
    monkeypatch.setattr(main, 'check_access', authority)
    monkeypatch.setattr(main, 'get_user_context', AsyncMock(return_value={'id': user, 'active_goal': {'id': 7, 'target_language': 'English', 'scenarios': [], 'current_task': {}}}))
    monkeypatch.setattr(main, '_get_redis_client', redis_client)
    monkeypatch.setattr(main.WebSocketCallback, 'upload_audio_to_cos', AsyncMock(return_value=None))
    provider = Mock()
    callbacks = []
    def create_provider(**kwargs):
        callbacks.append(kwargs['callback'])
        callbacks[-1].is_connected = True
        return provider
    monkeypatch.setattr(main, 'OmniRealtimeConversation', create_provider)
    original = httpx.AsyncClient
    monkeypatch.setattr(main.httpx, 'AsyncClient', lambda *a, **kw: original(transport=httpx.MockTransport(lambda req: httpx.Response(404, json={}))))
    counter = main._daily_turn_key(user)
    sync_client.set(counter, main.FREE_DAILY_TURNS - 1)
    claimed_turn = None
    try:
        with TestClient(main.app).websocket_connect(f'/stream?token=test&sessionId=exit-{user}&scenario=fourth') as ws:
            assert ws.receive_json()['type'] == 'phase_transition'
            if exit_kind == 'provider_error':
                provider.create_response.side_effect = RuntimeError('synthetic provider failure')
            if input_kind == 'text':
                ws.send_json({'type': 'text_message', 'payload': {'text': 'Synthetic paid answer'}})
            else:
                ws.send_json({'type': 'audio_stream', 'payload': {'audio': 'AAAA'}})
                if input_kind == 'audio':
                    ws.send_json({'type': 'user_audio_ended', 'payload': {}})
            ws.send_json({'type': 'ping', 'payload': {}})
            assert ws.receive_json()['type'] == 'pong'
            claimed_turn = next(iter(callbacks[0].quota_reservations), None) or callbacks[0].pending_audio_reservation
            assert sync_client.zcard(f'{counter}:pending') == 1
            if exit_kind == 'authority_denial':
                authority.side_effect = HTTPException(403, 'scene_locked')
                # A recording is one protected operation. Revocation is checked
                # at its commit boundary, not on each fragment of its PCM.
                if input_kind == 'uncommitted_audio':
                    ws.send_json({'type': 'user_audio_ended', 'payload': {}})
                else:
                    ws.send_json({'type': 'audio_stream', 'payload': {'audio': 'AAAA'}})
                assert ws.receive_json()['payload']['status'] == 403
                assert ws.receive()['code'] == 1008
            elif exit_kind == 'provider_error':
                # Trigger the generic malformed-message exit after provider failure.
                ws.send_text('{')
                ws.close()
        assert int(sync_client.get(counter)) == main.FREE_DAILY_TURNS - (input_kind == 'uncommitted_audio')
        assert sync_client.zcard(f'{counter}:pending') == 0
        assert provider.create_response.call_count == (input_kind != 'uncommitted_audio')
    finally:
        if claimed_turn:
            import hashlib
            marker = hashlib.sha256(f'{user}\0{claimed_turn}'.encode()).hexdigest()
            sync_client.delete(f'daily_turn_seen:v1:{marker}')
        sync_client.delete(counter, f'{counter}:pending')
        sync_client.close()


@pytest.mark.parametrize('status,reason', [(403, 'scene_locked'), (503, 'authorization_unavailable')])
def test_direct_websocket_denied_before_context_or_provider(monkeypatch, status, reason):
    monkeypatch.setattr(main, 'check_token_access', AsyncMock(side_effect=HTTPException(status, reason)))
    context, paid = AsyncMock(), Mock()
    monkeypatch.setattr(main, 'get_user_context', context)
    monkeypatch.setattr(main, 'OmniRealtimeConversation', paid)
    with TestClient(main.app).websocket_connect('/stream?token=test&sessionId=session1&scenario=fourth') as ws:
        assert ws.receive_json()['payload']['status'] == status
        assert ws.receive()['code'] == (1011 if status == 503 else 1008)
    context.assert_not_called()
    paid.assert_not_called()


def test_member_expiry_in_open_websocket_blocks_next_audio_before_append(monkeypatch):
    monkeypatch.setattr(main, 'check_token_access', AsyncMock(return_value=ACCESS))
    monkeypatch.setattr(main, 'check_access', AsyncMock(side_effect=[ACCESS, HTTPException(403, 'scene_locked')]))
    monkeypatch.setattr(main, 'get_user_context', AsyncMock(return_value={
        'id': USER, 'native_language': 'Chinese', 'active_goal': {'id': 7, 'target_language': 'English',
        'scenarios': [{'title': 'fourth', 'tasks': [{'id': 4, 'text': 'task', 'score': 3, 'interaction_count': 4, 'scoring_generation': 3, 'status': 'pending'}]}],
        'current_task': {'id': 4, 'task_description': 'task', 'score': 3, 'interaction_count': 4, 'scoring_generation': 3}},
    }))
    monkeypatch.setattr(main, '_get_redis_client', lambda: None)
    conversation = Mock()
    monkeypatch.setattr(main, 'OmniRealtimeConversation', Mock(return_value=conversation))
    # No external history/analytics calls during this synthetic session.
    response = httpx.Response(404, json={})
    original = httpx.AsyncClient
    monkeypatch.setattr(main.httpx, 'AsyncClient', lambda *a, **kw: original(transport=httpx.MockTransport(lambda req: response)))
    with TestClient(main.app).websocket_connect('/stream?token=test&sessionId=expiry1&scenario=fourth') as ws:
        assert ws.receive_json()['type'] == 'phase_transition'
        ws.send_json({'type': 'audio_stream', 'payload': {'audio': 'AAAA'}})
        assert ws.receive_json()['payload']['status'] == 403
        assert ws.receive()['code'] == 1008
    conversation.append_audio.assert_not_called()
    conversation.create_response.assert_not_called()


def test_committed_audio_blocks_second_input_before_delayed_asr(monkeypatch):
    monkeypatch.setenv('SCENE_AUDIO_EVIDENCE_ENABLED', 'false')
    monkeypatch.setenv('SCENE_CURRENT_TURN_TEACHING_ENABLED', 'false')
    monkeypatch.setenv('SCENE_EXPRESSION_FEEDBACK_ENABLED', 'false')
    monkeypatch.setattr(main, 'check_token_access', AsyncMock(return_value=ACCESS))
    checks = AsyncMock(return_value=ACCESS)
    monkeypatch.setattr(main, 'check_access', checks)
    monkeypatch.setattr(main, 'get_user_context', AsyncMock(return_value={
        'id': USER, 'active_goal': {'id': 7, 'target_language': 'English', 'scenarios': [], 'current_task': {}},
    }))
    reserve = AsyncMock(return_value=(False, {'limit': 15, 'used': 14, 'pending': 0}))
    monkeypatch.setattr(main, '_reserve_daily_slot', reserve)
    monkeypatch.setattr(main, '_get_redis_client', lambda: None)
    monkeypatch.setattr(main.WebSocketCallback, 'upload_audio_to_cos', AsyncMock(return_value=None))
    conversation = Mock()
    def provider(**kwargs):
        kwargs['callback'].is_connected = True
        return conversation
    monkeypatch.setattr(main, 'OmniRealtimeConversation', provider)
    original = httpx.AsyncClient
    monkeypatch.setattr(main.httpx, 'AsyncClient', lambda *a, **kw: original(transport=httpx.MockTransport(lambda req: httpx.Response(404, json={}))))
    with TestClient(main.app).websocket_connect('/stream?token=test&sessionId=audioflight&scenario=fourth') as ws:
        assert ws.receive_json()['type'] == 'phase_transition'
        ws.send_json({'type': 'audio_stream', 'payload': {'audio': 'AAAA'}})
        ws.send_json({'type': 'user_audio_ended', 'payload': {}})
        # No ASR event yet: the first committed audio still owns the one slot.
        ws.send_json({'type': 'audio_stream', 'payload': {'audio': 'AAAA'}})
        assert ws.receive_json()['payload']['code'] == 'turn_in_progress'
        ws.send_json({'type': 'user_audio_ended', 'payload': {}})
        assert ws.receive_json()['payload']['code'] == 'turn_in_progress'
    assert conversation.append_audio.call_count == 1
    assert conversation.commit.call_count == 1
    assert conversation.create_response.call_count == 1
    assert reserve.await_count == 2
    assert reserve.await_args_list[0].args[3] == reserve.await_args_list[1].args[3]
    assert all(call.args[3] == 7 for call in checks.await_args_list)


@pytest.mark.parametrize('input_kind', ['text', 'audio'])
def test_interrupted_paid_submission_keeps_quota_charge(monkeypatch, input_kind):
    for flag in ['SCENE_AUDIO_EVIDENCE_ENABLED', 'SCENE_CURRENT_TURN_TEACHING_ENABLED', 'SCENE_EXPRESSION_FEEDBACK_ENABLED']:
        monkeypatch.setenv(flag, 'false')
    monkeypatch.setattr(main, 'check_token_access', AsyncMock(return_value=ACCESS))
    monkeypatch.setattr(main, 'check_access', AsyncMock(return_value=ACCESS))
    monkeypatch.setattr(main, 'get_user_context', AsyncMock(return_value={
        'id': USER, 'active_goal': {'id': 7, 'target_language': 'English', 'scenarios': [], 'current_task': {}},
    }))
    redis = Mock(zrem=AsyncMock())
    monkeypatch.setattr(main, '_get_redis_client', lambda: redis)
    charged = []
    async def reserve(*args):
        return bool(charged), {'status': 429, 'limit': 15, 'used': 15 if charged else 14, 'pending': 0}
    async def settle(rc, user, turn_id, reservation):
        charged.append((turn_id, reservation))
        return 15
    monkeypatch.setattr(main, '_reserve_daily_slot', reserve)
    monkeypatch.setattr(main, '_finish_reserved_turn', settle)
    monkeypatch.setattr(main.WebSocketCallback, 'upload_audio_to_cos', AsyncMock(return_value=None))
    conversation = Mock()
    def provider(**kwargs):
        kwargs['callback'].is_connected = True
        return conversation
    monkeypatch.setattr(main, 'OmniRealtimeConversation', provider)
    original = httpx.AsyncClient
    monkeypatch.setattr(main.httpx, 'AsyncClient', lambda *a, **kw: original(transport=httpx.MockTransport(lambda req: httpx.Response(404, json={}))))
    with TestClient(main.app).websocket_connect(f'/stream?token=test&sessionId=interrupt-{input_kind}&scenario=fourth') as ws:
        assert ws.receive_json()['type'] == 'phase_transition'
        if input_kind == 'text':
            ws.send_json({'type': 'text_message', 'payload': {'text': 'My paid answer'}})
        else:
            ws.send_json({'type': 'audio_stream', 'payload': {'audio': 'AAAA'}})
            ws.send_json({'type': 'user_audio_ended', 'payload': {}})
        # A forged audio-cancel cannot refund an already admitted text either.
        ws.send_json({'type': 'user_audio_cancelled', 'payload': {}})
        assert ws.receive_json()['payload']['code'] == 'turn_in_progress'
        ws.send_json({'type': 'interrupt', 'payload': {}})
        ws.send_json({'type': 'text_message', 'payload': {'text': 'Repeated answer'}})
        assert ws.receive_json()['type'] == 'daily_limit_reached'
    assert len(charged) == 1
    assert charged[0][0] == charged[0][1]
    assert conversation.create_response.call_count == 1


@pytest.mark.asyncio
async def test_authority_fault_is_503_and_cookie_identity_is_forwarded(monkeypatch):
    original = httpx.AsyncClient
    received = []
    def handler(request):
        received.append(request)
        return httpx.Response(503, json={'reason': 'authorization_unavailable'})
    monkeypatch.setattr(scene_access.httpx, 'AsyncClient', lambda *a, **kw: original(transport=httpx.MockTransport(handler)))
    request = Mock(headers={}, cookies={'accessToken': 'synthetic-cookie'})
    with pytest.raises(HTTPException) as error:
        await scene_access.check_request_access(request, {'user_id': 'attacker', 'scenario': 'fourth'}, 'practice')
    assert error.value.status_code == 503
    assert received[0].headers['cookie'] == 'accessToken=synthetic-cookie'
    assert b'attacker' not in received[0].content


@pytest.mark.asyncio
async def test_atomic_concurrent_reservations_and_idempotent_settlement():
    url = os.getenv('SCENE_ACCESS_TEST_REDIS_URL')
    if not url:
        pytest.skip('SCENE_ACCESS_TEST_REDIS_URL required for actual Redis Lua')
    import redis.asyncio as redis
    from uuid import uuid4
    client = redis.from_url(url, decode_responses=True)
    user = str(uuid4())
    counter = main._daily_turn_key(user)
    try:
        await client.set(counter, main.FREE_DAILY_TURNS - 1)
        results = await asyncio.gather(*(main._reserve_daily_slot(client, user, {}, str(i)) for i in range(10)))
        winners = [i for i, (blocked, _) in enumerate(results) if not blocked]
        assert len(winners) == 1
        winner = str(winners[0])
        count = await main._finish_reserved_turn(client, user, 'stable-turn', winner)
        assert count == main.FREE_DAILY_TURNS
        assert await main._finish_reserved_turn(client, user, 'stable-turn', winner) == count
        assert await client.zcard(f'{counter}:pending') == 0
        assert (await main._reserve_daily_slot(client, user, {}, 'late'))[0] is True
        # Expiry/downgrade uses the refreshed authority rather than Stripe fields.
        assert main._daily_turn_limit({'stripe_subscription_status': 'active', 'access': {'membership': {'active': False}}}) == main.FREE_DAILY_TURNS
    finally:
        import hashlib
        marker = hashlib.sha256(f'{user}\0stable-turn'.encode()).hexdigest()
        await client.delete(counter, f'{counter}:pending', f'daily_turn_seen:v1:{marker}')
        await client.aclose()


@pytest.mark.asyncio
async def test_membership_downgrade_preserves_used_turns_and_blocks_over_free_limit():
    url = os.getenv('SCENE_ACCESS_TEST_REDIS_URL')
    if not url:
        pytest.skip('SCENE_ACCESS_TEST_REDIS_URL required for actual Redis downgrade')
    import redis.asyncio as redis
    import hashlib
    from uuid import uuid4
    client = redis.from_url(url, decode_responses=True)
    user = str(uuid4())
    counter = main._daily_turn_key(user)
    marker = hashlib.sha256(f'{user}\0paid-turn'.encode()).hexdigest()
    try:
        used = main.FREE_DAILY_TURNS + 1
        assert used < main.PRO_DAILY_TURNS, 'rehearsal requires a larger Pro limit'
        await client.set(counter, used)
        member = {'access': {'membership': {'active': True}}}
        assert (await main._reserve_daily_slot(client, user, member, 'paid-input'))[0] is False
        assert await main._finish_reserved_turn(client, user, 'paid-turn', 'paid-input') == used + 1
        # Keep a stale Stripe field to ensure refreshed authority wins.
        downgraded = {'stripe_subscription_status': 'active', 'access': {'membership': {'active': False}}}
        blocked, info = await main._reserve_daily_slot(client, user, downgraded, 'after-expiry')
        assert blocked is True
        assert info == {'status': 429, 'tier': 'free', 'used': used + 1, 'pending': 0, 'limit': main.FREE_DAILY_TURNS}
        assert int(await client.get(counter)) == used + 1
        assert await client.zcard(f'{counter}:pending') == 0
    finally:
        await client.delete(counter, f'{counter}:pending', f'daily_turn_seen:v1:{marker}')
        await client.aclose()


@pytest.mark.asyncio
async def test_quota_dependency_failure_fails_closed():
    with pytest.raises(HTTPException) as error:
        await main._reserve_daily_slot(None, USER, {}, 'reservation')
    assert error.value.status_code == 503
