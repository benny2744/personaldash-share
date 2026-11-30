import asyncio
import os
from pathlib import Path
import subprocess
import shutil
import unittest
from unittest.mock import patch

from app.report_picker import ReportPicker, aliases_for_reports, match_command
from app.qwen_live import LiveSession

MENU = [{"id": "a", "title": "Amber arithmetic"}, {"id": "c", "title": "Cobalt arithmetic"}]
# Optional acoustic fixtures: mono recordings of the named positive and negative
# cases. Pure grammar and lifecycle tests also run without a downloaded model.
FIXTURES = os.environ.get("ASSISTANT_PICKER_FIXTURES")
MODEL = Path(os.environ.get("ASSISTANT_REPORT_PICKER_MODEL", "/app/models/vosk-model-small-en-us-0.15"))


class PickerUnitTests(unittest.TestCase):
    def test_only_full_unambiguous_commands_match(self):
        aliases = aliases_for_reports(MENU)
        cases = [
            ("please open the existing amber report and read me the number", "a"),
            ("please read the cobalt report first", "c"),
            ("please do not open the amber report", None),
            ("please open the amber report and check my calendar", None),
            ("please open the amber report and [unk]", None),
            ("[unk] open amber report", None),
            ("open amber or cobalt report", None),
        ]
        for text, expected in cases:
            with self.subTest(text=text):
                self.assertEqual(match_command(text, aliases), expected)
        ambiguous = aliases_for_reports(MENU + [{"id": "b", "title": "Amber weather"}])
        self.assertNotIn("amber", ambiguous)

    def test_unsupported_title_does_not_become_misleading_alias(self):
        aliases = aliases_for_reports([{"id": "a", "title": "月度 amber 报告"}])
        self.assertEqual(aliases, {})


@unittest.skipUnless(FIXTURES and MODEL.is_dir() and shutil.which("ffmpeg"), "acoustic fixture directory and model required")
class RecordedPickerTests(unittest.TestCase):
    def test_recorded_commands_and_holdouts(self):
        root = Path(FIXTURES)
        fixtures = [(root / name, expected) for name, expected in (
            ("amber.wav", "a"), ("cobalt.wav", "c"), ("question.wav", None),
            ("negative.aiff", None), ("mixed.aiff", None), ("negative-read.aiff", None),
            ("mixed-action.aiff", None),
        )]
        with patch("app.report_picker.MODEL_PATH", str(MODEL)):
            for path, expected in fixtures:
                with self.subTest(path=path.name):
                    audio = subprocess.check_output([
                        "ffmpeg", "-nostdin", "-loglevel", "error", "-i", str(path),
                        "-ar", "16000", "-ac", "1", "-f", "s16le", "-",
                    ]) + b"\0" * 16000
                    picker = ReportPicker(MENU)
                    found = []
                    for offset in range(0, len(audio), 640):
                        segment = picker.accept(audio[offset:offset + 640])
                        if segment:
                            found.append(picker.resolve(segment))
                    self.assertEqual(found, [expected])


class Browser:
    def __init__(self):
        self.messages = []

    async def send_json(self, message):
        self.messages.append(message)


class PickerIntegrationTests(unittest.IsolatedAsyncioTestCase):
    async def test_menu_setup_and_disable(self):
        browser = Browser()
        session = LiveSession(browser, "fixture", "wss://workspace.cn-beijing.maas.aliyuncs.com", assistant=True)
        sentinel = object()
        with patch("app.qwen_live.ReportPicker", return_value=sentinel):
            session.update_report_menu(MENU)
            await session.local_picker_setup
            self.assertIs(session.local_picker, sentinel)
            self.assertEqual(browser.messages[-1], {"type": "assistant.report.picker", "enabled": True})
            session.report_intent_id = "a"
            session.update_report_menu(MENU, listen=False)
            await session.local_picker_setup
            self.assertIsNone(session.local_picker)
            self.assertEqual(session.report_menu, MENU)
            self.assertEqual(session.report_intent_id, "a")
            self.assertEqual(browser.messages[-1], {"type": "assistant.report.picker", "enabled": False})
        session.closed.set()
        await session.close()

    async def test_picker_selection_survives_late_provider_transcript(self):
        browser = Browser()
        session = LiveSession(browser, "fixture", "wss://workspace.cn-beijing.maas.aliyuncs.com", assistant=True)
        picker = unittest.mock.Mock()
        picker.resolve.return_value = "a"
        session.report_menu = list(MENU)
        session.local_picker = picker
        await session.process_local_utterance(picker, b"audio", 0, 1.0)
        self.assertEqual(browser.messages[-1], {"type": "assistant.report.intent", "report_id": "a"})
        session.local_picker = None
        session.schedule_report_intent("Open the cobalt report")
        self.assertEqual(session.report_intent_id, "a")
        session.closed.set()
        await session.close()
