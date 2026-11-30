import asyncio
import base64
import json
import struct
import time
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from app.leases import create_lease, verify_lease
from app.qwen_live import LiveSession, MODEL, MAX_QUEUED_FRAMES, PCM_FRAME_BYTES, live_url, run_live, match_report_intent


class Browser:
    def __init__(self):
        self.json = []
        self.audio = []

    async def send_json(self, message):
        self.json.append(message)

    async def send_bytes(self, chunk):
        self.audio.append(chunk)


class Upstream:
    def __init__(self):
        self.sent = []

    async def send(self, data):
        self.sent.append(json.loads(data))

    async def close(self):
        pass


class LiveTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.browser = Browser()
        self.session = LiveSession(
            self.browser, "secret", "wss://workspace.cn-beijing.maas.aliyuncs.com"
        )
        self.session.upstream = Upstream()

    async def asyncTearDown(self):
        if self.session.call_timeout:
            self.session.call_timeout.cancel()
            await asyncio.gather(self.session.call_timeout, return_exceptions=True)

    async def test_session_ready_and_audio(self):
        await self.session.handle_event({"type": "session.created"})
        self.assertFalse(self.session.ready.is_set())
        await self.session.handle_event({
            "type": "session.updated", "session": {"model": MODEL}
        })
        self.assertEqual(self.browser.json, [{"type": "start", "model": MODEL}])
        await self.session.handle_event({
            "type": "session.output_audio.delta",
            "delta": base64.b64encode(b"\x01\x02").decode(),
        })
        self.assertEqual(self.browser.audio, [b"\x01\x02"])

    async def test_assistant_rtc_negotiation_and_direct_audio(self):
        session = LiveSession(self.browser, "secret", "wss://workspace.cn-beijing.maas.aliyuncs.com", assistant=True, rtc_offer="offer")
        upstream = Upstream()
        with patch("app.qwen_live.websockets.connect", new=AsyncMock(return_value=upstream)) as dial:
            await session.connect()
        self.assertTrue(dial.await_args.kwargs["additional_headers"]["X-Session-Id"].startswith("sess_"))
        self.assertEqual(upstream.sent[0]["session"]["transport"], {"type": "rtc", "sdp": "offer"})
        await session.handle_event({"type": "session.updated", "session": {"model": MODEL, "transport": {"sdp": "answer"}}})
        self.assertEqual(self.browser.json, [{"type": "assistant.media.answer", "sdp": "answer"}, {"type": "start", "model": MODEL}])
        await session.handle_event({"type": "session.output_audio.delta", "delta": "AQI="})
        self.assertEqual(self.browser.audio, [])

    async def test_rtc_answer_is_required(self):
        session = LiveSession(self.browser, "secret", "wss://workspace.cn-beijing.maas.aliyuncs.com", assistant=True, rtc_offer="offer")
        with self.assertRaises(RuntimeError):
            await session.handle_event({"type": "session.updated", "session": {"model": MODEL}})
        self.assertFalse(session.ready.is_set())
        self.assertEqual(self.browser.json, [])

    async def test_rtc_offer_validation_does_not_dial_or_expose_input(self):
        class OfferBrowser(Browser):
            async def receive(self):
                return {"type": "websocket.receive", "text": json.dumps({"type": "assistant.media.offer", "sdp": "s" * 60001})}

        browser = OfferBrowser()
        with patch("app.qwen_live.websockets.connect", new=AsyncMock()) as dial:
            await run_live(browser, "secret", "wss://workspace.cn-beijing.maas.aliyuncs.com", 2, assistant=True, rtc=True)
        dial.assert_not_awaited()
        self.assertEqual(browser.json, [{"type": "error", "message": "Qwen Audio Live connection failed", "fatal": True}])

    async def test_wrong_model_and_provider_error_are_reported_safely(self):
        with self.assertRaises(RuntimeError):
            await self.session.handle_event({
                "type": "session.updated", "session": {"model": "wrong-model"},
            })
        await self.session.handle_event({
            "type": "error", "error": {"code": "Model.AccessDenied", "message": "private"},
        })
        self.assertEqual(self.browser.json[-1]["message"], "Qwen Audio Live error: Model.AccessDenied")
        await self.session.handle_event({
            "type": "error", "error": {"code": "secret value with spaces"},
        })
        self.assertEqual(self.browser.json[-1]["message"], "Qwen Audio Live error: upstream_error")

    async def test_correlates_deduplicates_and_rejects_concurrent_calls(self):
        def event(call_id, name="ask_hermes"):
            return {"type": "session.event", "event": {"item": {
                "type": "function_call", "name": name, "call_id": call_id,
                "arguments": '{"request":"Check my list"}',
            }}}
        await self.session.handle_event(event("call-1"))
        await self.session.handle_event(event("call-1"))
        await self.session.handle_event(event("call-2"))
        self.assertEqual(self.browser.json, [{
            "type": "delegation.requested", "id": "call-1", "request": "Check my list",
        }])
        self.assertEqual(self.session.upstream.sent[0]["item"]["call_id"], "call-2")
        self.assertIn("already", self.session.upstream.sent[0]["item"]["output"])
        self.assertFalse(await self.session.return_result("call-2", "wrong"))
        self.assertTrue(await self.session.return_result("call-1", "answer"))
        self.assertFalse(await self.session.return_result("call-1", "duplicate"))
        output = self.session.upstream.sent[-1]["item"]
        self.assertEqual(output["call_id"], "call-1")
        self.assertEqual(json.loads(output["output"]), {"result": "answer"})

    async def test_invalid_function_and_timeout_never_execute_hermes(self):
        await self.session.handle_function({
            "call_id": "bad", "name": "something_else",
            "arguments": '{"request":"test"}',
        })
        self.assertEqual(self.browser.json, [])
        self.assertIn("Invalid", self.session.upstream.sent[-1]["item"]["output"])
        await self.session.handle_function({
            "call_id": "slow", "name": "ask_hermes",
            "arguments": '{"request":"test"}',
        })
        self.session.call_timeout.cancel()
        await asyncio.gather(self.session.call_timeout, return_exceptions=True)
        with patch("app.qwen_live.CALL_TIMEOUT_SECONDS", 0):
            await self.session.expire_call("slow")
        self.assertIsNone(self.session.pending)
        self.assertIn("time", self.session.upstream.sent[-1]["item"]["output"])
        self.assertFalse(await self.session.return_result("slow", "late result"))

    async def test_assistant_calls_are_independent_and_reports_are_correlated(self):
        session = LiveSession(self.browser, "secret", "wss://workspace.cn-beijing.maas.aliyuncs.com", assistant=True)
        session.upstream = Upstream()
        try:
            for call_id, request in (("one", "Check calendar"), ("two", "Find proposal"), ("one", "Check calendar")):
                await session.handle_function({"call_id": call_id, "name": "ask_hermes", "arguments": json.dumps({"request": request})})
            self.assertEqual([event["id"] for event in self.browser.json], ["one", "two"])
            self.assertEqual(session.upstream.sent, [])
            self.assertTrue(await session.return_assistant_result("two", "Accepted"))
            self.assertTrue(await session.return_assistant_result("one", "Accepted"))
            self.assertFalse(await session.return_assistant_result("one", "duplicate"))
            self.assertEqual([event["item"]["call_id"] for event in session.upstream.sent], ["two", "one"])
            await session.handle_function({"call_id": "three", "name": "select_report", "arguments": '{"report_id":"report-2"}'})
            self.assertEqual(self.browser.json[-1], {"type": "assistant.report.requested", "id": "three", "report_id": "report-2"})
            self.assertTrue(await session.return_assistant_result("three", "The report result"))
            result = json.loads(session.upstream.sent[-1]["item"]["output"])["result"]
            self.assertIn("substantive finding immediately", result)
            self.assertTrue(result.endswith("The report result"))
        finally:
            session.closed.set()
            await session.close()

    async def test_assistant_browser_events_and_timeout(self):
        class EventBrowser(Browser):
            def __init__(self):
                super().__init__()
                self.messages = asyncio.Queue()

            async def receive(self):
                return await self.messages.get()

        browser = EventBrowser()
        session = LiveSession(browser, "secret", "wss://workspace.cn-beijing.maas.aliyuncs.com", assistant=True)
        session.upstream = Upstream()
        session.ready.set()
        await session.handle_function({"call_id": "one", "name": "ask_hermes", "arguments": '{"request":"Check calendar"}'})
        for event in ({"type": "assistant.accepted", "id": "one"}, {"type": "assistant.text", "text": "How are you?"}, {"type": "assistant.notice", "text": "Report ready"}, {"type": "assistant.report", "text": "Calendar is clear"}, {"type": "stop"}):
            await browser.messages.put({"type": "websocket.receive", "text": json.dumps(event)})
        await session.read_browser()
        outputs = session.upstream.sent
        self.assertIn("accepted", json.loads(outputs[0]["item"]["output"])["result"])
        self.assertEqual(outputs[1]["item"], {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "How are you?"}]})
        self.assertIn("Report ready", outputs[2]["item"]["content"][0]["text"])
        self.assertIn("Calendar is clear", outputs[3]["item"]["content"][0]["text"])
        session.note_assistant_user_input("Check notes", typed=True)
        with patch("app.qwen_live.ASSISTANT_ACK_TIMEOUT_SECONDS", 0):
            await session.handle_function({"call_id": "slow", "name": "ask_hermes", "arguments": '{"request":"Check notes"}'})
            await asyncio.sleep(0)
            await asyncio.sleep(0)
        self.assertIn("error", json.loads(outputs[-1]["item"]["output"]))
        self.assertFalse(await session.return_assistant_result("slow", "late"))
        session.closed.set()
        await session.close()

    async def test_assistant_audio_does_not_expose_conversation_transcripts(self):
        session = LiveSession(self.browser, "secret", "wss://workspace.cn-beijing.maas.aliyuncs.com", assistant=True)
        session.upstream = Upstream()
        try:
            await session.handle_event({"type": "session.input_transcript.delta", "delta": "A private question"})
            await session.handle_event({"type": "session.output_transcript.delta", "delta": "A private answer"})
            await session.handle_event({"type": "session.output_audio.delta", "delta": base64.b64encode(b"\x01\x02").decode()})
            self.assertEqual(self.browser.json, [{"type": "assistant.user.activity"}])
            self.assertEqual(self.browser.audio, [b"\x01\x02"])
            self.assertIn("A private question", session.assistant_user_input)
        finally:
            session.closed.set()
            await session.close()

    async def test_report_intent_uses_private_input_and_rejects_duplicate(self):
        session = LiveSession(self.browser, "secret", "wss://workspace.cn-beijing.maas.aliyuncs.com", assistant=True)
        session.upstream = Upstream()
        session.report_menu = [
            {"id": "amber-id", "title": "Amber arithmetic"},
            {"id": "cobalt-id", "title": "Cobalt arithmetic"},
        ]
        try:
            for text in ("Please open ", "the existing amber ", "report and read me the number."):
                await session.handle_event({"type": "session.input_transcript.delta", "delta": text})
            await asyncio.sleep(0.55)
            self.assertEqual(self.browser.json[-1], {"type": "assistant.report.intent", "report_id": "amber-id"})
            self.assertNotIn("amber", json.dumps(self.browser.json[:-1]).lower())
            session.report_intent_context = "The answer is 43."
            session.report_intent_accepted = True
            session.report_intent_confirmed.set()
            await session.handle_function({"call_id": "selected", "name": "select_report",
                                           "arguments": '{"report_id":"Amber arithmetic"}'})
            await asyncio.gather(*session.report_intent_tool_tasks)
            self.assertEqual(len([event for event in self.browser.json if event["type"] == "assistant.report.requested"]), 0)
            self.assertIn("already heard", json.loads(session.upstream.sent[-1]["item"]["output"])["result"])
        finally:
            session.closed.set()
            await session.close()

    async def test_conflicting_provider_report_cannot_override_local_selection(self):
        session = LiveSession(self.browser, "secret", "wss://workspace.cn-beijing.maas.aliyuncs.com", assistant=True)
        session.upstream = Upstream()
        session.report_menu = [{"id": "amber", "title": "Amber arithmetic"},
                               {"id": "cobalt", "title": "Cobalt arithmetic"}]
        session.report_intent_id = "cobalt"
        session.report_intent_at = time.monotonic()
        try:
            for state in (None, True, False):
                session.report_intent_accepted = state
                await session.handle_function({"call_id": str(state), "name": "select_report",
                                               "arguments": '{"report_id":"Amber arithmetic"}'})
            self.assertEqual(self.browser.json, [])
            self.assertEqual(len(session.upstream.sent), 3)
            self.assertTrue(all("different report" in json.loads(item["item"]["output"])["error"]
                                for item in session.upstream.sent))
        finally:
            session.closed.set()
            await session.close()

    async def test_new_spoken_request_after_picker_stops_can_select_reviewed_report(self):
        session = LiveSession(self.browser, "secret", "wss://workspace.cn-beijing.maas.aliyuncs.com", assistant=True)
        session.upstream = Upstream()
        session.report_menu = [{"id": "amber", "title": "Amber arithmetic"},
                               {"id": "cobalt", "title": "Cobalt arithmetic"}]
        session.report_intent_id = "cobalt"
        session.report_intent_at = time.monotonic()
        session.report_intent_accepted = True
        session.report_fresh_audio_at = time.monotonic()
        try:
            await session.handle_event({"type": "session.input_transcript.delta", "delta": "Open the amber report."})
            await asyncio.sleep(0.05)
            self.assertEqual(self.browser.json[-1], {"type": "assistant.report.intent", "report_id": "amber"})
        finally:
            session.closed.set()
            await session.close()

    async def test_late_matching_transcript_does_not_select_report_again(self):
        session = LiveSession(self.browser, "secret", "wss://workspace.cn-beijing.maas.aliyuncs.com", assistant=True)
        session.report_menu = [{"id": "cobalt", "title": "Cobalt arithmetic"}]
        session.report_intent_id = "cobalt"
        session.report_intent_at = time.monotonic()
        session.report_intent_accepted = True
        try:
            await session.handle_event({"type": "session.input_transcript.delta", "delta": "Open the cobalt report."})
            await asyncio.sleep(0.05)
            self.assertEqual(session.report_intent_id, "cobalt")
            self.assertEqual(self.browser.json, [{"type": "assistant.user.activity"}])
        finally:
            session.closed.set()
            await session.close()

    async def test_fragmented_request_selects_different_reviewed_report(self):
        session = LiveSession(self.browser, "secret", "wss://workspace.cn-beijing.maas.aliyuncs.com", assistant=True)
        session.report_menu = [{"id": "amber", "title": "Amber arithmetic"},
                               {"id": "cobalt", "title": "Cobalt arithmetic"}]
        session.report_intent_id = "cobalt"
        session.report_intent_at = time.monotonic()
        session.report_intent_accepted = True
        session.report_fresh_audio_at = time.monotonic()
        try:
            for text in ("Please open ", "the existing amber ", "report and read me the number."):
                await session.handle_event({"type": "session.input_transcript.delta", "delta": text})
            await asyncio.sleep(0.05)
            self.assertEqual(self.browser.json[-1], {"type": "assistant.report.intent", "report_id": "amber"})
        finally:
            session.closed.set()
            await session.close()

    async def test_later_same_report_request_can_be_replayed(self):
        session = LiveSession(self.browser, "secret", "wss://workspace.cn-beijing.maas.aliyuncs.com", assistant=True)
        session.report_menu = [{"id": "cobalt", "title": "Cobalt arithmetic"}]
        session.report_intent_id = "cobalt"
        session.report_intent_at = time.monotonic()
        session.report_intent_accepted = True
        session.report_fresh_audio_at = time.monotonic()
        try:
            for text in ("Open the ", "cobalt report."):
                await session.handle_event({"type": "session.input_transcript.delta", "delta": text})
            await asyncio.sleep(0.05)
            self.assertEqual(self.browser.json[-1], {"type": "assistant.report.intent", "report_id": "cobalt"})
        finally:
            session.closed.set()
            await session.close()

    async def test_websocket_selection_requires_fresh_voiced_audio(self):
        session = LiveSession(self.browser, "secret", "wss://workspace.cn-beijing.maas.aliyuncs.com", assistant=True)
        session.upstream = Upstream()
        session.report_menu = [{"id": "amber", "title": "Amber arithmetic"},
                               {"id": "cobalt", "title": "Cobalt arithmetic"}]
        session.report_intent_id = "cobalt"
        session.report_intent_at = time.monotonic() - 15
        session.report_intent_accepted = True
        quiet = b"\x00\x00" * 1600
        voiced = (1000).to_bytes(2, "little", signed=True) * 1600
        try:
            # Trailing speech followed by extended silence cannot unlock a pick.
            session.accept_report_audio_evidence(voiced)
            for _ in range(150):
                session.accept_report_audio_evidence(quiet)
            for text in ("Open the amber report.", "Open the cobalt report."):
                await session.handle_event({"type": "session.input_transcript.delta", "delta": text})
            await session.handle_function({"call_id": "late", "name": "select_report",
                                           "arguments": '{"report_id":"amber"}'})
            self.assertEqual([event for event in self.browser.json if event["type"] != "assistant.user.activity"], [])
            self.assertEqual(session.report_intent_id, "cobalt")
            session.muted = True
            session.accept_report_audio_evidence(voiced * 2)
            self.assertEqual(session.report_fresh_audio_at, 0)
            session.muted = False
            session.accept_report_audio_evidence(voiced * 2)
            await session.handle_event({"type": "session.input_transcript.delta", "delta": "Open the amber report."})
            await asyncio.sleep(0.05)
            self.assertEqual(self.browser.json[-1], {"type": "assistant.report.intent", "report_id": "amber"})
            self.assertEqual(session.report_fresh_audio_at, 0)
        finally:
            session.closed.set()
            await session.close()

    async def test_stale_websocket_audio_stays_silent_until_new_speech_or_action(self):
        class EventBrowser(Browser):
            def __init__(self):
                super().__init__()
                self.messages = asyncio.Queue()
            async def receive(self):
                return await self.messages.get()

        browser = EventBrowser()
        session = LiveSession(browser, "secret", "wss://workspace.cn-beijing.maas.aliyuncs.com", assistant=True)
        session.upstream = Upstream()
        session.ready.set()
        session.report_intent_id = "cobalt"
        session.local_picker_listen = False
        output = {"type": "session.output_audio.delta", "delta": base64.b64encode(b"\x01\x02").decode()}
        async def browser_event(event):
            await browser.messages.put({"type": "websocket.receive", "text": json.dumps(event)})
            await browser.messages.put({"type": "websocket.receive", "text": json.dumps({"type": "stop"})})
            await session.read_browser()
        try:
            await browser_event({"type": "assistant.report.context", "report_id": "cobalt", "text": "The answer is 47."})
            await session.handle_event(output)
            self.assertEqual(browser.audio, [])
            session.accept_report_audio_evidence(b"\0\0" * 7200)
            session.accept_report_audio_evidence((1000).to_bytes(2, "little", signed=True) * 1920)
            await session.handle_event(output)
            self.assertEqual(browser.audio, [b"\x01\x02"])
            session.report_fresh_audio_at = time.monotonic() - 30
            await session.handle_event(output)
            self.assertEqual(len(browser.audio), 2)
            session.report_output_blocked = True
            await browser_event({"type": "assistant.text", "text": "Tell me more."})
            await session.handle_event(output)
            self.assertEqual(len(browser.audio), 3)
            session.report_output_blocked = True
            await browser_event({"type": "assistant.report", "text": "Discuss this report."})
            await session.handle_event(output)
            self.assertEqual(len(browser.audio), 4)
        finally:
            session.closed.set()
            await session.close()

    async def test_waiting_provider_call_does_not_reopen_superseded_report(self):
        session = LiveSession(self.browser, "secret", "wss://workspace.cn-beijing.maas.aliyuncs.com", assistant=True)
        session.upstream = Upstream()
        session.report_menu = [{"id": "amber", "title": "Amber arithmetic"},
                               {"id": "cobalt", "title": "Cobalt arithmetic"}]
        session.report_intent_id = "amber"
        session.report_intent_at = 10.0
        try:
            with patch("app.qwen_live.time.monotonic", return_value=10.0):
                await session.handle_function({"call_id": "stale", "name": "select_report",
                                               "arguments": '{"report_id":"Amber arithmetic"}'})
            await asyncio.sleep(0)
            session.report_intent_id = "cobalt"
            session.report_intent_at = 11.0
            session.report_intent_accepted = True
            session.report_intent_confirmed.set()
            await asyncio.gather(*session.report_intent_tool_tasks)
            self.assertEqual(self.browser.json, [])
            self.assertIn("superseded", json.loads(session.upstream.sent[-1]["item"]["output"])["result"])
        finally:
            session.closed.set()
            await session.close()

    async def test_late_conflicting_and_unknown_report_calls_are_rejected(self):
        session = LiveSession(self.browser, "secret", "wss://workspace.cn-beijing.maas.aliyuncs.com", assistant=True)
        session.upstream = Upstream()
        session.report_menu = [{"id": "amber", "title": "Amber arithmetic"},
                               {"id": "cobalt", "title": "Cobalt arithmetic"}]
        session.report_intent_id = "cobalt"
        session.report_intent_at = time.monotonic() - 20
        session.report_intent_accepted = True
        try:
            for call_id, report in (("wrong", "amber"), ("unknown", "existing-report")):
                await session.handle_function({"call_id": call_id, "name": "select_report",
                                               "arguments": json.dumps({"report_id": report})})
            self.assertEqual(self.browser.json, [])
            self.assertIn("different report", json.loads(session.upstream.sent[0]["item"]["output"])["error"])
            self.assertIn("unavailable or ambiguous", json.loads(session.upstream.sent[1]["item"]["output"])["error"])
        finally:
            session.closed.set()
            await session.close()

    async def test_new_local_speech_releases_previous_selection(self):
        session = LiveSession(self.browser, "secret", "wss://workspace.cn-beijing.maas.aliyuncs.com", assistant=True)
        class Picker:
            speech_frames = 0
            def accept(self, audio):
                self.speech_frames = 1
                return None
        session.local_picker = Picker()
        session.report_intent_id = "cobalt"
        session.report_intent_accepted = True
        session.accept_picker_audio(b"test")
        self.assertIsNone(session.report_intent_id)
        self.assertIsNone(session.report_intent_accepted)

    async def test_report_intent_matches_only_clear_single_report(self):
        menu = [{"id": "one", "title": "Amber arithmetic"},
                {"id": "two", "title": "Cobalt arithmetic"},
                {"id": "three", "title": "周报市场"}]
        cases = [
            ("Open the amber report and read the number", "one"),
            ("Read the amber and cobalt reports", None),
            ("Don't open the amber report", None),
            ("Compare amber and cobalt", None),
            ("Open the amber report and check my email", None),
            ("Tell me about amber", None),
            ("Read an amber novel", None),
            ("Read the Amber arithmetic report", "one"),
            ("Read the Amber arithmetic and Cobalt reports", None),
            ("打开周报市场", "three"),
            ("不要打开周报市场", None),
        ]
        for text, expected in cases:
            with self.subTest(text=text):
                self.assertEqual(match_report_intent(text, menu), expected)
        self.assertIsNone(match_report_intent("Open the amber report",
            menu + [{"id": "four", "title": "Amber weather"}]))

    async def test_failed_intent_playback_falls_back_to_provider_selection(self):
        session = LiveSession(self.browser, "secret", "wss://workspace.cn-beijing.maas.aliyuncs.com", assistant=True)
        session.upstream = Upstream()
        session.report_menu = [{"id": "one", "title": "Amber arithmetic"}]
        session.report_intent_id = "one"
        session.report_intent_at = time.monotonic()
        try:
            await session.handle_function({"call_id": "selected", "name": "select_report",
                                           "arguments": '{"report_id":"Amber arithmetic"}'})
            self.assertEqual(self.browser.json, [])
            session.report_intent_accepted = False
            session.report_intent_confirmed.set()
            await asyncio.gather(*session.report_intent_tool_tasks)
            self.assertEqual(self.browser.json, [
                {"type": "assistant.report.requested", "id": "selected", "report_id": "Amber arithmetic"}])
        finally:
            session.closed.set()
            await session.close()

    async def test_provider_selection_wins_before_pending_intent(self):
        session = LiveSession(self.browser, "secret", "wss://workspace.cn-beijing.maas.aliyuncs.com", assistant=True)
        session.upstream = Upstream()
        session.report_menu = [{"id": "one", "title": "Amber arithmetic"}]
        try:
            await session.handle_event({"type": "session.input_transcript.delta", "delta": "Open the amber report"})
            await session.handle_function({"call_id": "selected", "name": "select_report",
                                           "arguments": '{"report_id":"Amber arithmetic"}'})
            await asyncio.sleep(0.55)
            self.assertEqual([event["type"] for event in self.browser.json],
                             ["assistant.user.activity", "assistant.report.requested"])
        finally:
            session.closed.set()
            await session.close()

    async def test_report_menu_is_bounded_and_validated(self):
        session = LiveSession(self.browser, "secret", "wss://workspace.cn-beijing.maas.aliyuncs.com", assistant=True)
        session.update_report_menu([{"id": "one", "title": "Amber"}])
        session.update_report_menu([{"id": "two", "title": "Cobalt", "report": "private"}])
        self.assertEqual(session.report_menu, [{"id": "one", "title": "Amber"}])

    async def test_duplicate_report_calls_are_not_dispatched_twice(self):
        session = LiveSession(self.browser, "secret", "wss://workspace.cn-beijing.maas.aliyuncs.com", assistant=True)
        session.upstream = Upstream()
        session.ready.set()
        def call(call_id, report):
            return {"call_id": call_id, "name": "select_report", "arguments": json.dumps({"report_id": report})}
        try:
            with patch("app.qwen_live.time.monotonic", return_value=100):
                await session.handle_function(call("first", "amber"))
                await session.handle_function(call("duplicate", "amber"))
            self.assertEqual([e["type"] for e in self.browser.json], ["assistant.report.requested"])
            duplicate = session.upstream.sent[-1]
            self.assertEqual(duplicate["item"]["call_id"], "duplicate")
            self.assertIn("already selected", duplicate["item"]["output"])
            await session.handle_event({"type": "error", "error": {"code": "CONFLICT", "event_id": duplicate["event_id"], "message": "Function reply has no pending owner"}})
            self.assertEqual(len(self.browser.json), 1)
            await session.return_assistant_result("first", "The answer is 43")
            with patch("app.qwen_live.time.monotonic", return_value=109):
                await session.handle_function(call("later", "amber"))
                await session.handle_function(call("other", "cobalt"))
            self.assertEqual([e["id"] for e in self.browser.json if e["type"] == "assistant.report.requested"], ["first", "later", "other"])
        finally:
            session.closed.set()
            await session.close()

    async def test_failed_report_selection_can_be_retried_immediately(self):
        session = LiveSession(self.browser, "secret", "wss://workspace.cn-beijing.maas.aliyuncs.com", assistant=True)
        session.upstream = Upstream()
        try:
            for call_id in ("first", "retry"):
                await session.handle_function({"call_id": call_id, "name": "select_report", "arguments": '{"report_id":"amber"}'})
                if call_id == "first":
                    await session.return_assistant_result(call_id, "Report unavailable", error=True)
            self.assertEqual([e["id"] for e in self.browser.json if e["type"] == "assistant.report.requested"], ["first", "retry"])
        finally:
            session.closed.set()
            await session.close()

    async def test_report_context_blocks_autonomous_work_and_allows_new_input(self):
        session = LiveSession(self.browser, "secret", "wss://workspace.cn-beijing.maas.aliyuncs.com", assistant=True)
        session.upstream = Upstream()
        async def call(call_id, request):
            await session.handle_function({"call_id": call_id, "name": "ask_hermes", "arguments": json.dumps({"request": request})})
        try:
            # Both an unsolicited call after a notice and one following a report
            # selection must be resolved without dispatching Hermes.
            session.protect_report_context()
            await call("notice", "Redo the old investigation")
            self.assertEqual(self.browser.json, [])
            self.assertIn("repeat", json.loads(session.upstream.sent[-1]["item"]["output"])["error"])
            rejected = session.upstream.sent[-1]
            session.ready.set()
            await session.handle_event({"type": "error", "error": {
                "code": "CONFLICT", "event_id": rejected["event_id"],
                "message": "Function reply has no pending owner",
            }})
            self.assertIn("repeat", session.upstream.sent[-1]["item"]["content"][0]["text"])
            await session.handle_function({"call_id": "report", "name": "select_report", "arguments": '{"report_id":"r1"}'})
            await session.return_assistant_result("report", "The answer is 43")
            await call("result", "Fetch the report")
            self.assertEqual([e["type"] for e in self.browser.json], ["assistant.report.requested"])

            # A trailing speech fragment is still a report-reading request.
            with patch("app.qwen_live.time.monotonic", return_value=100):
                await session.handle_event({"type": "session.input_transcript.delta", "delta": "Then read me the number."})
                await call("tail", "Read the number from the report")
            self.assertEqual([e["type"] for e in self.browser.json if e["type"] == "delegation.requested"], [])

            # A distinct later speech request may use Hermes, and independent
            # assignments in that same request remain allowed.
            with patch("app.qwen_live.time.monotonic", return_value=104):
                await session.handle_event({"type": "session.input_transcript.delta", "delta": "Check my calendar and find my notes."})
                await call("calendar", "Check my calendar")
                await call("notes", "Find my notes")
            self.assertEqual([e["id"] for e in self.browser.json if e["type"] == "delegation.requested"], ["calendar", "notes"])

            # Generic words used in unrelated assignments do not identify a
            # report readback, even after a report has been selected.
            session.protect_report_context()
            session.note_assistant_user_input("Give me the number of unread messages", typed=True)
            await call("unread", "Give me the number of unread messages")
            session.note_assistant_user_input("Review the budget and send it tomorrow", typed=True)
            await call("budget", "Review the budget and send it tomorrow")
            self.assertEqual([e["id"] for e in self.browser.json if e["type"] == "delegation.requested"][-2:], ["unread", "budget"])

            # Typed input is distinct immediately, even after a report-reading
            # fragment, and a request to retrieve a report stays read-only.
            session.protect_report_context()
            session.note_assistant_user_input("Read the report")
            session.note_assistant_user_input("Check my messages", typed=True)
            await call("typed", "Check my messages")
            self.assertEqual(self.browser.json[-1]["id"], "typed")
            await call("retrieval", "Open the existing report")
            self.assertEqual(self.browser.json[-1]["id"], "typed")
        finally:
            session.closed.set()
            await session.close()

    async def test_mixed_report_and_new_work_and_invalid_choice_fallback(self):
        session = LiveSession(self.browser, "secret", "wss://workspace.cn-beijing.maas.aliyuncs.com", assistant=True)
        session.upstream = Upstream()
        session.ready.set()
        try:
            session.protect_report_context()
            with patch("app.qwen_live.time.monotonic", return_value=200):
                await session.handle_event({"type": "session.input_transcript.delta", "delta": "Open the amber report and check my calendar."})
                await session.handle_function({"call_id": "pick", "name": "select_report", "arguments": '{"report_id":"invalid"}'})
                await session.return_assistant_result("pick", "That report is unavailable. Please choose another.", error=True)
                rejected = session.upstream.sent[-1]
                await session.handle_event({"type": "error", "error": {"code": "CONFLICT", "event_id": rejected["event_id"], "message": "Function reply has no pending owner"}})
                text = session.upstream.sent[-1]["item"]["content"][0]["text"]
                self.assertIn("Please choose another", text)
                self.assertNotIn("user chose this completed report", text)
                await session.handle_function({"call_id": "calendar", "name": "ask_hermes", "arguments": '{"request":"Check my calendar"}'})
                self.assertEqual(self.browser.json[-1]["id"], "calendar")
                await session.handle_function({"call_id": "ambiguous", "name": "ask_hermes", "arguments": '{"request":"Check my notes"}'})
                self.assertEqual(self.browser.json[-1]["id"], "calendar")
                self.assertIn("repeat", json.loads(session.upstream.sent[-1]["item"]["output"])["error"])
        finally:
            session.closed.set()
            await session.close()

    async def test_assistant_retries_only_correlated_conflicts(self):
        session = LiveSession(self.browser, "secret", "wss://workspace.cn-beijing.maas.aliyuncs.com", assistant=True)
        session.upstream = Upstream()
        session.ready.set()
        one = {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "First"}]}
        two = {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "Second"}]}
        try:
            await session.send_assistant_item(one)
            await session.send_assistant_item(two)
            first, second = session.upstream.sent
            with patch("app.qwen_live.asyncio.sleep", new=AsyncMock()):
                await session.handle_event({"type": "error", "error": {"code": "CONFLICT", "event_id": second["event_id"]}})
                await asyncio.gather(*session.item_retry_tasks)
            retried = session.upstream.sent[-1]
            self.assertEqual(len(session.upstream.sent), 3)
            self.assertEqual(retried["item"], two)
            self.assertNotEqual(retried["event_id"], second["event_id"])
            self.assertIn(first["event_id"], session.assistant_items)
            self.assertFalse(session.closed.is_set())
            await session.handle_event({"type": "error", "error": {"code": "CONFLICT"}})
            self.assertEqual(len(session.upstream.sent), 3)
            self.assertFalse(self.browser.json[-1]["fatal"])
            self.assertFalse(session.closed.is_set())
        finally:
            session.closed.set()
            await session.close()

    async def test_assistant_retries_are_bounded_and_cancelled_on_close(self):
        session = LiveSession(self.browser, "secret", "wss://workspace.cn-beijing.maas.aliyuncs.com", assistant=True)
        session.upstream = Upstream()
        session.ready.set()
        item = {"type": "function_call_output", "call_id": "call-1", "output": "accepted"}
        try:
            await session.send_assistant_item(item)
            with patch("app.qwen_live.asyncio.sleep", new=AsyncMock()):
                for _ in range(4):
                    current = session.upstream.sent[-1]
                    await session.handle_event({"type": "error", "error": {"code": "CONFLICT", "event_id": current["event_id"]}})
                    if session.item_retry_tasks:
                        await asyncio.gather(*session.item_retry_tasks)
            self.assertEqual(len(session.upstream.sent), 4)
            self.assertEqual([entry["item"] for entry in session.upstream.sent], [item] * 4)
            self.assertFalse(self.browser.json[-1]["fatal"])
            self.assertFalse(session.closed.is_set())
            await session.send_assistant_item(item)
            await session.handle_event({"type": "error", "error": {"code": "CONFLICT", "event_id": session.upstream.sent[-1]["event_id"]}})
            tasks = tuple(session.item_retry_tasks)
            session.closed.set()
            await session.close()
            self.assertTrue(all(task.done() for task in tasks))
            self.assertFalse(session.assistant_items)
        finally:
            session.closed.set()
            await session.close()

    async def test_assistant_permanent_rejection_does_not_retry(self):
        session = LiveSession(self.browser, "secret", "wss://workspace.cn-beijing.maas.aliyuncs.com", assistant=True)
        session.upstream = Upstream()
        session.ready.set()
        try:
            await session.send_assistant_item({"type": "message", "role": "user", "content": []})
            sent = session.upstream.sent[-1]
            await session.handle_event({"type": "error", "error": {"code": "invalid_event_state", "event_id": sent["event_id"]}})
            self.assertEqual(len(session.upstream.sent), 1)
            self.assertFalse(self.browser.json[-1]["fatal"])
            self.assertFalse(session.closed.is_set())
            await session.handle_event({"type": "error", "error": {"code": "access_denied", "event_id": "unknown"}})
            self.assertTrue(session.closed.is_set())
            self.assertTrue(self.browser.json[-1]["fatal"])
        finally:
            session.closed.set()
            await session.close()

    async def test_expired_and_evicted_items_are_never_resent(self):
        session = LiveSession(self.browser, "secret", "wss://workspace.cn-beijing.maas.aliyuncs.com", assistant=True)
        session.upstream = Upstream()
        session.ready.set()
        item = {"type": "message", "role": "user", "content": []}
        try:
            with patch("app.qwen_live.time.monotonic", return_value=100):
                await session.send_assistant_item(item)
            expired = session.upstream.sent[-1]["event_id"]
            with patch("app.qwen_live.time.monotonic", return_value=131):
                await session.handle_event({"type": "error", "error": {"code": "CONFLICT", "event_id": expired}})
            self.assertFalse(session.item_retry_tasks)
            self.assertEqual(len(session.upstream.sent), 1)
            self.assertFalse(self.browser.json[-1]["fatal"])
            with patch("app.qwen_live.MAX_TRACKED_ITEMS", 2):
                for _ in range(3):
                    await session.send_assistant_item(item)
            self.assertEqual(len(session.assistant_items), 2)
            self.assertNotIn(expired, session.assistant_items)
        finally:
            session.closed.set()
            await session.close()

    async def test_orphaned_report_and_receipt_fall_back_without_reexecuting(self):
        session = LiveSession(self.browser, "secret", "wss://workspace.cn-beijing.maas.aliyuncs.com", assistant=True)
        session.upstream = Upstream()
        session.ready.set()
        try:
            await session.handle_function({"call_id": "report", "name": "select_report", "arguments": '{"report_id":"r1"}'})
            await session.return_assistant_result("report", "Report r1 says 43.")
            sent = session.upstream.sent[-1]
            error = {"type": "error", "error": {"code": "CONFLICT", "event_id": sent["event_id"], "message": "Function reply has no pending owner"}}
            await session.handle_event(error)
            fallback = session.upstream.sent[-1]["item"]
            self.assertEqual(fallback["type"], "message")
            self.assertIn("Report r1 says 43.", fallback["content"][0]["text"])
            self.assertIn("Do not call another tool", fallback["content"][0]["text"])
            self.assertEqual(len(session.upstream.sent), 2)
            await session.handle_event(error)
            self.assertEqual(len(session.upstream.sent), 2)

            session.note_assistant_user_input("Check", typed=True)
            await session.handle_function({"call_id": "job", "name": "ask_hermes", "arguments": '{"request":"Check"}'})
            await session.return_assistant_result("job", "Accepted and running.")
            sent = session.upstream.sent[-1]
            await session.handle_event({"type": "error", "error": {"code": "CONFLICT", "event_id": sent["event_id"], "message": "Function reply has no pending owner"}})
            status = session.upstream.sent[-1]["item"]["content"][0]["text"]
            self.assertIn("Accepted and running.", status)
            self.assertIn("Do not start the assignment again.", status)
            self.assertEqual(len([event for event in self.browser.json if event["type"] == "delegation.requested"]), 1)
        finally:
            session.closed.set()
            await session.close()

    async def test_bursty_browser_pcm_is_sent_at_realtime_pace(self):
        timestamps = []
        pcm_values = []
        enough = asyncio.Event()
        loop = asyncio.get_running_loop()

        async def send(event_type, **fields):
            self.assertEqual(event_type, "session.input_audio.append")
            timestamps.append(loop.time())
            pcm_values.append(base64.b64decode(fields["audio"]))
            if len(timestamps) == 6:
                enough.set()
            if len(timestamps) == 2:
                # A slow provider send must not cause the next frames to burst.
                await asyncio.sleep(0.065)

        self.session.send = send
        source = b"\x01\x02" * (PCM_FRAME_BYTES * 6 // 2)
        self.session.queue_audio(source[:900])
        self.session.queue_audio(source[900:])
        writer = asyncio.create_task(self.session.write_audio())
        try:
            await asyncio.wait_for(enough.wait(), 1)
        finally:
            writer.cancel()
            await asyncio.gather(writer, return_exceptions=True)
        self.assertEqual(b"".join(pcm_values), source)
        self.assertTrue(all(len(frame) == PCM_FRAME_BYTES for frame in pcm_values))
        self.assertTrue(all(b - a >= 0.018 for a, b in zip(timestamps, timestamps[1:])))
        self.assertGreaterEqual(timestamps[2] - timestamps[1], 0.06)

    async def test_queue_discards_silence_then_oldest_speech_and_stays_bounded(self):
        speech = [struct.pack("<h", 1000 + index) * 320 for index in range(201)]
        silence = b"\x00" * PCM_FRAME_BYTES
        original = speech[:100] + [silence] + speech[100:198] + [silence]
        self.session.queue_audio(b"".join(original))
        self.session.queue_audio(b"".join(speech[198:201]))
        self.assertEqual(self.session.audio_queue.qsize(), MAX_QUEUED_FRAMES)
        retained = [self.session.audio_queue.get_nowait()[1] for _ in range(MAX_QUEUED_FRAMES)]
        self.assertEqual(retained, speech[1:201])

    async def test_clear_discards_popped_frame(self):
        self.session.clear_audio()
        self.assertEqual(self.session.audio_queue.qsize(), 0)
        self.session.queue_audio(b"\x01\x02" * PCM_FRAME_BYTES)
        writer = asyncio.create_task(self.session.write_audio())
        try:
            for _ in range(20):
                if self.session.upstream.sent:
                    break
                await asyncio.sleep(0.001)
            self.session.clear_audio()
            await asyncio.sleep(0.04)
        finally:
            writer.cancel()
            await asyncio.gather(writer, return_exceptions=True)
        frames = [e for e in self.session.upstream.sent if e["type"] == "session.input_audio.append"]
        self.assertEqual(len(frames), 1)

    def test_workspace_validation_and_live_lease(self):
        self.assertEqual(
            live_url("wss://workspace.cn-beijing.maas.aliyuncs.com"),
            "wss://workspace.cn-beijing.maas.aliyuncs.com/api-ws/v1/live?model=qwen-audio-3.1-live",
        )
        for value in [
            "wss://attacker.example", "wss://dashscope.aliyuncs.com",
            "wss://workspace.cn-beijing.maas.aliyuncs.com/?model=foo",
            "ws://workspace.cn-beijing.maas.aliyuncs.com",
        ]:
            with self.assertRaises(ValueError):
                live_url(value)
        token = create_lease(secret="secret", mode="live", ttl_seconds=60, jti="j", now=100)
        self.assertEqual(verify_lease(token, secret="secret", expected_mode="live", now=101).mode, "live")

    async def test_browser_audio_and_hermes_result_round_trip(self):
        browser_messages = asyncio.Queue()
        provider_messages = asyncio.Queue()
        browser_audio = asyncio.Event()

        class LiveBrowser(Browser):
            async def receive(self):
                return await browser_messages.get()

            async def send_json(self, message):
                await super().send_json(message)
                if message["type"] == "start":
                    for _ in range(3):
                        await browser_messages.put({"type": "websocket.receive", "bytes": b"\x01\x02" * 32000})
                elif message["type"] == "delegation.requested":
                    await browser_messages.put({"type": "websocket.receive", "text": json.dumps({
                        "type": "speak", "delegation_id": message["id"], "text": "saffron",
                    })})

            async def send_bytes(self, chunk):
                await super().send_bytes(chunk)
                browser_audio.set()

        class LiveUpstream(Upstream):
            def __aiter__(self):
                return self

            async def __anext__(self):
                return json.dumps(await provider_messages.get())

            async def send(self, data):
                await super().send(data)
                event = json.loads(data)
                if event["type"] == "session.update":
                    await provider_messages.put({"type": "session.updated", "session": {"model": MODEL}})
                elif event["type"] == "session.input_audio.append":
                    self.input_audio = base64.b64decode(event["audio"])
                    await provider_messages.put({"type": "session.event", "event": {"item": {
                        "type": "function_call", "call_id": "call-1", "name": "ask_hermes",
                        "arguments": '{"request":"Look up the color"}',
                    }}})
                elif event["type"] == "session.item.create":
                    await provider_messages.put({"type": "session.output_transcript.delta", "delta": "saffron"})
                    await provider_messages.put({"type": "session.output_audio.delta", "delta": "AQI="})
                elif event["type"] == "session.close":
                    await provider_messages.put({"type": "session.closed"})

            async def close(self):
                pass

        browser = LiveBrowser()
        upstream = LiveUpstream()
        with patch("app.qwen_live.websockets.connect", new=AsyncMock(return_value=upstream)):
            task = asyncio.create_task(run_live(
                browser, "secret", "wss://workspace.cn-beijing.maas.aliyuncs.com", 10,
            ))
            await asyncio.wait_for(browser_audio.wait(), 2)
            await browser_messages.put({"type": "websocket.receive", "text": '{"type":"stop"}'})
            await asyncio.wait_for(task, 3)
        self.assertEqual(upstream.input_audio, b"\x01\x02" * 320)
        self.assertEqual(browser.audio, [b"\x01\x02"])
        self.assertFalse(any(event["type"] == "error" for event in browser.json))
        self.assertIn({"type": "assistant.text.delta", "delta": "saffron"}, browser.json)
        outputs = [event["item"] for event in upstream.sent if event["type"] == "session.item.create"]
        self.assertEqual(outputs[0]["call_id"], "call-1")
        self.assertEqual(json.loads(outputs[0]["output"]), {"result": "saffron"})

    async def test_disconnect_during_connect_cancels_dial(self):
        connecting = asyncio.Event()
        cancelled = asyncio.Event()

        class ClosingBrowser(Browser):
            async def receive(self):
                await connecting.wait()
                return {"type": "websocket.disconnect"}

        async def slow_connect(*args, **kwargs):
            connecting.set()
            try:
                await asyncio.Event().wait()
            finally:
                cancelled.set()

        with patch("app.qwen_live.websockets.connect", new=slow_connect):
            await asyncio.wait_for(run_live(
                ClosingBrowser(), "secret", "wss://workspace.cn-beijing.maas.aliyuncs.com", 1800,
            ), timeout=1)
        self.assertTrue(cancelled.is_set())

    async def test_disconnect_before_provider_ready_closes_open_socket(self):
        opened = asyncio.Event()
        closed = asyncio.Event()

        class ClosingBrowser(Browser):
            async def receive(self):
                await opened.wait()
                return {"type": "websocket.disconnect"}

        class OpenUpstream(Upstream):
            async def send(self, data):
                await super().send(data)
                if json.loads(data)["type"] == "session.update":
                    opened.set()

            async def close(self):
                closed.set()

        with patch("app.qwen_live.websockets.connect", new=AsyncMock(return_value=OpenUpstream())):
            await asyncio.wait_for(run_live(
                ClosingBrowser(), "secret", "wss://workspace.cn-beijing.maas.aliyuncs.com", 1800,
            ), timeout=3)
        self.assertTrue(closed.is_set())

    async def test_expiring_lease_authenticates_a_full_live_call(self):
        from app import main
        from starlette.websockets import WebSocketState

        class LeaseBrowser(Browser):
            query_params = {}
            application_state = WebSocketState.CONNECTED

            async def accept(self):
                pass

            async def close(self, **kwargs):
                pass

        config = SimpleNamespace(
            lease_secret="secret", live_api_key="test-key",
            live_ws_base="wss://workspace.cn-beijing.maas.aliyuncs.com",
        )
        token = create_lease(
            secret="secret", mode="live", ttl_seconds=1, jti="j", now=int(time.time()),
        )
        with patch.object(main, "settings", config), patch.object(main, "run_live", new=AsyncMock()) as run:
            await main._voice_ws_handler(LeaseBrowser(), token)
        self.assertEqual(run.await_args.kwargs["duration"], 1800)
        self.assertFalse(run.await_args.kwargs["rtc"])

        browser = LeaseBrowser()
        browser.query_params = {"assistant": "1", "rtc": "1"}
        with patch.object(main, "settings", config), patch.object(main, "run_live", new=AsyncMock()) as run:
            await main._voice_ws_handler(browser, token)
        self.assertTrue(run.await_args.kwargs["assistant"])
        self.assertTrue(run.await_args.kwargs["rtc"])

        browser.query_params = {"rtc": "1"}
        with patch.object(main, "settings", config), patch.object(main, "run_live", new=AsyncMock()) as run:
            await main._voice_ws_handler(browser, token)
        self.assertFalse(run.await_args.kwargs["rtc"])

        expired = create_lease(secret="secret", mode="live", ttl_seconds=1, jti="j", now=1)
        browser = LeaseBrowser()
        with patch.object(main, "settings", config), patch.object(main, "run_live", new=AsyncMock()) as run:
            await main._voice_ws_handler(browser, expired)
        run.assert_not_awaited()
        self.assertEqual(browser.json[-1]["message"], "Lease expired")


if __name__ == "__main__":
    unittest.main()
