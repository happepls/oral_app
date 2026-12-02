import asyncio
import unittest
from unittest.mock import Mock, patch

from ._omni_stubs import load_main

omni = load_main()


class WelcomeReadinessTests(unittest.IsolatedAsyncioTestCase):
    def callback(self, history=None):
        callback = omni.WebSocketCallback(Mock(), asyncio.get_running_loop(),
                                         {"target_language": "English"}, "test-token", "test-user", "test-session",
                                         history or [], "English interview")
        callback.conversation = Mock()
        callback.is_connected = True
        return callback

    async def test_created_is_not_ready_until_config_and_client_handshake(self):
        callback = self.callback()
        callback.on_event({"type": "session.created"})
        callback.conversation.create_response.assert_not_called()
        callback.on_event({"type": "session.updated"})
        callback.conversation.create_response.assert_not_called()
        callback.start_client_session({"type": "session_start", "welcomeMuted": False})
        callback.conversation.create_response.assert_called_once()
        callback.conversation.send_raw.assert_not_called()  # no forged learner turn
        callback.on_event({"type": "session.updated"})
        callback.start_client_session({"type": "session_start"})
        callback.conversation.create_response.assert_called_once()
        await asyncio.sleep(0)

    async def test_handshake_before_configuration_still_starts_once(self):
        callback = self.callback()
        callback.start_client_session({"type": "session_start", "payload": {"welcomeMuted": False}})
        callback.on_event({"type": "session.created"})
        callback.conversation.create_response.assert_not_called()
        callback.on_event({"type": "session.updated"})
        callback.conversation.create_response.assert_called_once()
        await asyncio.sleep(0)

    async def test_flash_only_opens_new_unmuted_empty_session_once(self):
        for history, muted, count in [
            ([], False, 1), ([], True, 0), ([{"role": "assistant", "content": "A prior reply"}], False, 0)
        ]:
            callback = self.callback(history)
            callback.conversation = Mock(spec=omni.AudioFlashConversation)
            callback.session_ready = callback.session_configured = True
            for _ in range(2):
                callback.start_client_session({"welcomeMuted": muted})
            self.assertEqual(callback.conversation.create_tutor_intro.call_count, count)
            callback.conversation.create_response.assert_not_called()
            self.assertEqual(callback.messages, history)
            self.assertIsNone(callback.pending_scoring_input)

    async def test_flash_restored_earned_task_does_not_open_before_switch(self):
        callback = self.callback()
        callback.conversation = Mock(spec=omni.AudioFlashConversation)
        callback.user_context["active_goal"] = {"current_task": {"id": 42, "score": 9, "scoring_generation": 3}}
        callback.session_ready = callback.session_configured = True
        callback.start_client_session({"welcomeMuted": False})
        callback.conversation.create_tutor_intro.assert_not_called()

    async def test_flash_reports_business_connection_only_after_provider_accepts_configuration(self):
        callback = self.callback()
        callback.conversation = Mock(spec=omni.AudioFlashConversation)
        callback._announce_connection = Mock()
        callback._safe_send = Mock()
        callback.on_open()
        callback.on_event({"type": "session.created"})
        callback._announce_connection.assert_not_called()
        callback.on_close(1011, "handshake failed")
        self.assertFalse(callback.is_connected)
        callback._safe_send.assert_not_called()
        callback.on_open()
        callback.on_event({"type": "session.updated"})
        callback._announce_connection.assert_called_once()
        await asyncio.sleep(0)

    async def test_muted_and_restored_sessions_never_request_welcome(self):
        for handshake in ({"welcomeMuted": True}, {"payload": {"welcomeMuted": True}}):
            callback = self.callback()
            callback.session_ready = callback.session_configured = True
            callback.start_client_session(handshake)
            self.assertTrue(callback.welcome_muted)
            callback.conversation.create_response.assert_not_called()
        callback = self.callback([{"role": "assistant", "content": "Previous reply"}])
        callback.session_ready = callback.session_configured = True
        callback.start_client_session({})
        callback.conversation.create_response.assert_not_called()

    async def test_failed_send_does_not_claim_welcome_was_sent(self):
        callback = self.callback()
        callback.session_ready = callback.session_configured = True
        callback.conversation.create_response.side_effect = RuntimeError('offline')
        callback.start_client_session({})
        self.assertFalse(callback.welcome_sent)
        self.assertNotIn('welcome_requested', callback._latency_stages)

    def test_only_authenticated_internal_socket_may_supply_trial_identifiers(self):
        ws = Mock(query_params={"trial_variant": "audio"})
        with patch.object(omni.TrialUsage, "from_query") as metrics:
            for configured, supplied in [("", None), ("", "unit"), ("unit", None), ("unit", "mismatch")]:
                ws.headers = {"X-Guaji-Internal-Auth": supplied} if supplied else {}
                with patch.dict("os.environ", {"INTERNAL_AUTH_SECRET": configured}):
                    self.assertIsNone(omni._trusted_trial_usage(ws, "model", "url"))
            metrics.assert_not_called()
            ws.headers = {"X-Guaji-Internal-Auth": "unit"}
            with patch.dict("os.environ", {"INTERNAL_AUTH_SECRET": "unit"}):
                self.assertIs(omni._trusted_trial_usage(ws, "model", "url"), metrics.return_value)
            metrics.assert_called_once_with(ws.query_params, "model", "url")
