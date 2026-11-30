"""Qwen Audio Live proxy and the ask_hermes function bridge."""

from __future__ import annotations

import asyncio
import base64
import json
import logging
import time
import re
import socket
import struct
import uuid
import unicodedata
from urllib.parse import urlsplit

from .report_picker import ReportPicker

from fastapi import WebSocket, WebSocketDisconnect
import websockets

logger = logging.getLogger("pipecat-voice.qwen_live")

MODEL = "qwen-audio-4.0-realtime-preview"
HOST_PATTERN = re.compile(
    r"^[a-z0-9-]+\.(cn-beijing|ap-southeast-1)\.maas\.aliyuncs\.com$", re.I
)
CALL_TIMEOUT_SECONDS = 180
ASSISTANT_ACK_TIMEOUT_SECONDS = 30
MAX_INPUT_FRAME = 64_000
PCM_FRAME_BYTES = 640
PCM_FRAME_SECONDS = 0.02
MAX_QUEUED_FRAMES = 200
MAX_REQUEST_CHARS = 8_000
MAX_RESULT_CHARS = 20_000
MAX_CALLS = 256
MAX_TRACKED_ITEMS = 64
ITEM_TRACK_SECONDS = 30
ITEM_CONFLICT_RETRIES = 3
REPORT_RESELECT_SECONDS = 8
REPORT_RESULT_PREFIX = (
    "The selected report is below. If you already spoke its preview, continue only with newly requested detail. Otherwise give the substantive finding immediately, "
    "without an opening acknowledgement, promises to open it, or repeating the title. "
    "Use the report as context for follow-up.\n\n"
)

# These phrases describe opening an existing result. They are used only while
# report context is active, never as an allowlist for new assignments.
REPORT_RETRIEVAL = re.compile(
    # An operation on a named report, including a reference to one of its fields.
    r"\b(?:open|read|retrieve|fetch|show|summari[sz]e|review|revisit|"
    r"go over|pull up|tell me|give me)\s+"
    r"(?:(?!and\b|then\b|also\b|send\b|research\b|check\b)\w+\s+){0,6}"
    r"report\b"
    r"|\b(?:read|show|tell me|give me|pull up)\s+"
    r"(?:me\s+)?(?:the\s+)?(?:number|answer|result|findings?)\s+"
    r"(?:from|in|of)\s+(?:the|this|that)\s+(?:\w+\s+){0,3}report\b"
    # A short readback or incomplete continuation has an implicit report
    # referent. Anchor it so ordinary new requests can include these nouns.
    r"|^\s*(?:(?:and|or|then|please)\s+)*"
    r"(?:read|show|tell|give|open|summari[sz]e|review|go over|pull up)"
    r"(?:\s+me)?(?:\s+(?:the|this|that))?"
    r"(?:\s+(?:number|answer|result|findings?|one|it))?\s*[.!?]*\s*$",
    re.I,
)

INSTRUCTIONS = (
    "You are a conversational voice assistant. Use ask_hermes for requests "
    "requiring personal information, tools, research, actions, or deeper reasoning. "
    "Provide a complete standalone request, including relevant spoken context. "
    "When the function returns, explain its result to the user. "
    "Do not claim that a requested action succeeded unless Hermes confirms it."
)
TOOLS = [{
    "type": "function",
    "name": "ask_hermes",
    "description": "Ask the user's Hermes assistant to investigate or perform a task.",
    "parameters": {
        "type": "object",
        "properties": {
            "request": {
                "type": "string",
                "description": "The complete user request and relevant context.",
            },
        },
        "required": ["request"],
        "additionalProperties": False,
    },
}]


ASSISTANT_INSTRUCTIONS = (
    "Speak naturally in the user’s language. Keep listening during all tool calls. "
    "Report menus contain titles and verified findings. Offer titles only until the user picks one. "
    "When the user picks a report, speak its known finding immediately, then call select_report once in parallel to open it for follow-up. "
    "Example: the delivery finding is Friday. When the user chooses delivery, "
    "say “It arrives Friday.” Silently record the selection using its ID or exact title. If no finding was supplied, silently select and answer from the full report. "
    "Use ask_hermes to launch each independent assignment needing personal data, action, or research. "
    "Keep talking about other things while Hermes works. Answer ordinary questions directly. "
    "Offer the titles of newly finished assignments. For new research on a selected report, "
    "pass its report_id. Speak only about confirmed results."
)

ASSISTANT_TOOLS = [{
    "type": "function",
    "name": "ask_hermes",
    "description": "Start newly requested external work. Use select_report to open a finished report. Use ask_hermes on a selected report only when the user requests new investigation.",
    "parameters": {
        "type": "object",
        "properties": {
            "request": {"type": "string", "description": "Complete request and relevant context."},
            "report_id": {"type": "string", "description": "Exact selected report ID when following up on that assignment."},
        },
        "required": ["request"],
        "additionalProperties": False,
    },
}, {
    "type": "function",
    "name": "select_report",
    "description": "Open a ready report selected by the user for discussion.",
    "parameters": {
        "type": "object",
        "properties": {"report_id": {"type": "string", "description": "Exact report ID or unique exact report title from the ready report notification."}},
        "required": ["report_id"],
        "additionalProperties": False,
    },
}]


def live_url(base: str) -> str:
    """Accept only a Model Studio workspace, without arbitrary proxy targets."""
    parsed = urlsplit(base.strip())
    if (
        parsed.scheme != "wss"
        or not parsed.hostname
        or not HOST_PATTERN.fullmatch(parsed.hostname)
        or parsed.username
        or parsed.password
        or parsed.port not in (None, 443)
        or parsed.path.rstrip("/") not in ("", "/api-ws/v1/live")
        or parsed.query
        or parsed.fragment
    ):
        raise ValueError("QWEN_AUDIO_LIVE_WS_BASE must be an Alibaba workspace WSS URL")
    return f"wss://{parsed.hostname}/api-ws/v1/live?model=qwen-audio-3.1-live"



REPORT_PICKER_SEMAPHORE = asyncio.Semaphore(2)
REPORT_INTENT_PAUSE_SECONDS = 0.45
REPORT_INTENT_MAX_MENU = 100
REPORT_INTENT_COMMAND = re.compile(
    r"\b(?:open|read|review|revisit|summari[sz]e|show|discuss|go over|pull up)\b"
    r"|打开|查看|读(?:一下|给我|出来)?|看看|讲讲|说说|汇报",
    re.I,
)
REPORT_INTENT_EXCLUDE = re.compile(
    r"\b(?:not|never|don['’]?t|do not|except|instead|compare|versus|vs|or|both|all)\b"
    r"|不要|别|不是|除(?:了|外)|比较|对比|还是|或者|所有|全部",
    re.I,
)
REPORT_GENERIC_WORDS = frozenset({
    "the", "a", "an", "report", "reports", "result", "results", "finding",
    "findings", "task", "about", "for", "on", "of", "and",
})


def normalize_report_title(value: str) -> str:
    return unicodedata.normalize("NFKC", value).casefold().strip()


def match_report_intent(text: str, reports: list[dict]) -> str | None:
    """Match only a clearly requested, uniquely named report."""
    query = normalize_report_title(text)
    if not REPORT_INTENT_COMMAND.search(query) or REPORT_INTENT_EXCLUDE.search(query):
        return None
    # A second action may change the meaning of a partial transcript.
    if re.search(r"\b(?:also|then|send|email|research|investigate|check|create|schedule)\b|另外|然后|发送|调查|创建", query):
        return None
    query_words = set(re.findall(r"[a-z0-9]+", query))
    titles = [normalize_report_title(row["title"]) for row in reports]
    title_words = [
        {word for word in re.findall(r"[a-z0-9]+", title)
         if len(word) >= 3 and word not in REPORT_GENERIC_WORDS}
        for title in titles
    ]
    named = {i for i, title in enumerate(titles)
             if title and (re.search(r"(?<![a-z0-9])" + re.escape(title) + r"(?![a-z0-9])", query))}
    if len(named) == 1:
        # A full title can still accompany a second abbreviated report name.
        index = next(iter(named))
        if not any((words - title_words[index]) & query_words
                   for i, words in enumerate(title_words) if i != index):
            return reports[index]["id"]
    if named or not re.search(r"\breports?\b|报告|汇报", query):
        return None
    matches = [report["id"] for report, words in zip(reports, title_words) if words & query_words]
    return matches[0] if len(matches) == 1 else None

class LiveSession:
    """One upstream session with a single, correlated Hermes call."""

    def __init__(self, browser: WebSocket, api_key: str, base: str, *, assistant: bool = False, rtc_offer: str | None = None) -> None:
        self.browser = browser
        self.assistant = assistant
        self.rtc_offer = rtc_offer if assistant else None
        self.assistant_pending: dict[str, asyncio.Task] = {}
        self.report_menu: list[dict[str, str]] = []
        self.local_picker: ReportPicker | None = None
        self.local_picker_setup: asyncio.Task | None = None
        self.local_picker_work: asyncio.Task | None = None
        self.local_picker_generation = 0
        self.local_picker_listen = True
        self.local_speech_started_at = 0.0
        self.report_intent_task: asyncio.Task | None = None
        self.report_intent_id: str | None = None
        self.report_intent_context: str | None = None
        self.report_intent_accepted: bool | None = None
        self.report_intent_confirmed = asyncio.Event()
        self.report_intent_tool_tasks: set[asyncio.Task] = set()
        self.report_intent_at = 0.0
        self.report_transcript_input = ""
        self.report_transcript_at = 0.0
        self.report_silence_samples = 0
        self.report_voice_samples = 0
        self.report_fresh_audio_at = 0.0
        self.report_output_blocked = False
        self.assistant_report_context = False
        self.assistant_user_input = ""
        self.assistant_report_input = ""
        self.assistant_input_at = 0.0
        self.last_report_id: str | None = None
        self.last_report_at = 0.0
        self.report_calls: dict[str, str] = {}
        self.assistant_call_types: dict[str, str] = {}
        self.orphan_fallbacks: set[str] = set()
        self.assistant_items: dict[str, tuple[dict, int, float]] = {}
        self.item_retry_tasks: set[asyncio.Task] = set()
        self.api_key = api_key
        self.url = live_url(base)
        self.upstream = None
        self.ready = asyncio.Event()
        self.closed = asyncio.Event()
        self.pending: str | None = None
        self.calls: set[str] = set()
        self.call_timeout: asyncio.Task | None = None
        self.audio_queue: asyncio.Queue[tuple[int, bytes]] = asyncio.Queue(maxsize=MAX_QUEUED_FRAMES)
        self.audio_partial = bytearray()
        self.audio_generation = 0
        self.muted = False

    def queue_audio(self, pcm: bytes) -> None:
        if self.muted:
            return
        combined = self.audio_partial + pcm
        frame_count = len(combined) // PCM_FRAME_BYTES
        frames = [
            (self.audio_generation, bytes(combined[offset:offset + PCM_FRAME_BYTES]))
            for offset in range(0, frame_count * PCM_FRAME_BYTES, PCM_FRAME_BYTES)
        ]
        if self.audio_queue.qsize() + len(frames) > MAX_QUEUED_FRAMES:
            waiting = []
            while not self.audio_queue.empty():
                waiting.append(self.audio_queue.get_nowait())
            frames = waiting + frames
            excess = len(frames) - MAX_QUEUED_FRAMES
            # Preserve every remaining frame's order. Drop the oldest silence
            # first, then the oldest speech if a sustained overload continues.
            silence = [
                index for index, (_, frame) in enumerate(frames)
                if all(-128 <= sample <= 128 for (sample,) in struct.iter_unpack("<h", frame))
            ]
            dropped = set(silence[:excess])
            if len(dropped) < excess:
                for index in range(len(frames)):
                    if index not in dropped:
                        dropped.add(index)
                        if len(dropped) == excess:
                            break
            frames = [frame for index, frame in enumerate(frames) if index not in dropped]
        for frame in frames:
            self.audio_queue.put_nowait(frame)
        self.audio_partial = bytearray(combined[frame_count * PCM_FRAME_BYTES:])

    def clear_audio(self) -> None:
        self.audio_generation += 1
        self.audio_partial.clear()
        while not self.audio_queue.empty():
            self.audio_queue.get_nowait()

    async def write_audio(self) -> None:
        """Send PCM in realtime without catching up in bursts after a stall."""
        loop = asyncio.get_running_loop()
        next_frame_at = 0.0
        while not self.closed.is_set():
            generation, pcm = await self.audio_queue.get()
            delay = next_frame_at - loop.time()
            if delay > 0:
                await asyncio.sleep(delay)
            if self.muted or generation != self.audio_generation:
                continue
            started_at = loop.time()
            await self.send("session.input_audio.append", audio=base64.b64encode(pcm).decode())
            next_frame_at = started_at + PCM_FRAME_SECONDS

    async def send(self, event_type: str, **fields: object) -> str:
        assert self.upstream is not None
        event_id = f"evt_{uuid.uuid4().hex}"
        await self.upstream.send(json.dumps({
            "type": event_type, "event_id": event_id, **fields
        }))
        return event_id

    async def send_assistant_item(self, item: dict, retries: int = 0) -> None:
        # The provider has no item-create success acknowledgement. Track only
        # recent sends, and retry solely when its error identifies a rejection.
        now = time.monotonic()
        self.assistant_items = {
            key: value for key, value in self.assistant_items.items()
            if value[2] > now
        }
        while len(self.assistant_items) >= MAX_TRACKED_ITEMS:
            self.assistant_items.pop(next(iter(self.assistant_items)))
        event_id = f"evt_{uuid.uuid4().hex}"
        self.assistant_items[event_id] = (item, retries, now + ITEM_TRACK_SECONDS)
        assert self.upstream is not None
        try:
            await self.upstream.send(json.dumps({
                "type": "session.item.create", "event_id": event_id, "item": item,
            }))
        except BaseException:
            self.assistant_items.pop(event_id, None)
            raise

    async def retry_assistant_item(self, item: dict, retries: int) -> None:
        try:
            await asyncio.sleep(0.5 * (2 ** (retries - 1)))
            if not self.closed.is_set():
                await self.send_assistant_item(item, retries)
        except asyncio.CancelledError:
            raise
        except Exception:
            if not self.closed.is_set():
                await self.browser.send_json({
                    "type": "error", "message": "Could not send an Assistant message. Check the conversation and assignments before trying again.", "fatal": False,
                })

    async def assistant_item_error(self, error: dict, code: str) -> bool:
        event_id = error.get("event_id")
        tracked = self.assistant_items.pop(event_id, None) if isinstance(event_id, str) else None
        if tracked is not None and code.upper() == "CONFLICT":
            item, retries, expires = tracked
            call_id = item.get("call_id")
            if (item.get("type") == "function_call_output"
                    and isinstance(call_id, str)
                    and call_id not in self.orphan_fallbacks
                    and error.get("message") == "Function reply has no pending owner"):
                try:
                    output = json.loads(item.get("output") or "{}")
                except (TypeError, ValueError):
                    output = {}
                call_type = self.assistant_call_types.get(call_id)
                if call_type == "duplicate_report":
                    return True
                result = output.get("result") if isinstance(output, dict) else None
                failure = output.get("error") if isinstance(output, dict) else None
                if isinstance(failure, str) and failure.strip():
                    result = failure
                if isinstance(result, str) and result.strip() and (failure or call_type in ("ask_hermes", "select_report")):
                    self.orphan_fallbacks.add(call_id)
                    if failure:
                        prefix = "Assistant application update: "
                    elif call_type == "select_report":
                        prefix = ("The user chose this completed report. If the preview was spoken, do not repeat it. Otherwise start with the substantive finding "
                                  "without an acknowledgement. Do not call another tool to open it. ")
                    else:
                        prefix = ("Assistant application update about the requested Hermes assignment. "
                                  "Do not start the assignment again. ")
                    await self.send_assistant_item({
                        "type": "message", "role": "user",
                        "content": [{"type": "input_text", "text": prefix + result}],
                    })
                    return True
            if retries < ITEM_CONFLICT_RETRIES and expires > time.monotonic():
                task = asyncio.create_task(self.retry_assistant_item(item, retries + 1))
                self.item_retry_tasks.add(task)
                task.add_done_callback(self.item_retry_tasks.discard)
                return True
        if tracked is not None or code.upper() == "CONFLICT":
            await self.browser.send_json({
                "type": "error",
                "message": "Could not confirm an Assistant message. Check the conversation and assignments before trying again.",
                "fatal": False,
            })
            return True
        return False

    async def connect(self) -> None:
        # Use IPv4 because the gateway host has intermittently stalled during IPv6 TLS.
        headers = {"Authorization": f"Bearer {self.api_key}"}
        if self.rtc_offer:
            headers["X-Session-Id"] = "sess_" + uuid.uuid4().hex
        self.upstream = await websockets.connect(
            self.url,
            additional_headers=headers,
            family=socket.AF_INET,
            open_timeout=20,
            max_size=2 * 1024 * 1024,
        )
        transport = {"type": "rtc", "sdp": self.rtc_offer} if self.rtc_offer else None
        await self.send(
            "session.update",
            session={
                "model": MODEL,
                **({"transport": transport} if transport else {}),
                "modalities": ["text", "audio"],
                "turn_detection": {"type": "duplex"},
                "delegation": {"type": "client"},
                "instructions": ASSISTANT_INSTRUCTIONS if self.assistant else INSTRUCTIONS,
                "tools": ASSISTANT_TOOLS if self.assistant else TOOLS,
            },
        )

    async def return_result(self, call_id: str, text: str, *, error: bool = False) -> bool:
        if not call_id or call_id != self.pending:
            return False
        self.pending = None
        if self.call_timeout:
            self.call_timeout.cancel()
            self.call_timeout = None
        output = {"error" if error else "result": text[:MAX_RESULT_CHARS]}
        await self.send(
            "session.item.create",
            item={"type": "function_call_output", "call_id": call_id, "output": json.dumps(output)},
        )
        return True

    async def expire_call(self, call_id: str) -> None:
        try:
            await asyncio.sleep(CALL_TIMEOUT_SECONDS)
            if self.pending == call_id:
                # Avoid cancelling the currently executing timeout task.
                self.call_timeout = None
                await self.return_result(call_id, "Hermes did not finish in time.", error=True)
                await self.browser.send_json({
                    "type": "error", "message": "Hermes did not finish in time.", "fatal": False,
                })
        except asyncio.CancelledError:
            raise

    async def return_assistant_result(self, call_id: str, text: str, *, error: bool = False) -> bool:
        timeout = self.assistant_pending.pop(call_id, None)
        if timeout is None:
            return False
        if timeout is not asyncio.current_task():
            timeout.cancel()
        report_id = self.report_calls.pop(call_id, None)
        if error and report_id == self.last_report_id:
            self.last_report_id = None
            self.last_report_at = 0.0
        if not error and self.assistant_call_types.get(call_id) == "select_report":
            text = REPORT_RESULT_PREFIX + text
        await self.send_assistant_item({
            "type": "function_call_output", "call_id": call_id,
            "output": json.dumps({"error" if error else "result": text[:MAX_RESULT_CHARS]}),
        })
        return True

    async def expire_assistant_call(self, call_id: str) -> None:
        await asyncio.sleep(ASSISTANT_ACK_TIMEOUT_SECONDS)
        await self.return_assistant_result(call_id, "The Assistant could not confirm receipt. Check the assignments list before retrying.", error=True)

    def protect_report_context(self, *, selection: bool = False) -> None:
        if selection and time.monotonic() - self.assistant_input_at <= 10:
            self.assistant_report_input = self.assistant_user_input
        else:
            self.assistant_report_input = ""
        self.assistant_report_context = True
        self.assistant_user_input = ""
        self.assistant_input_at = 0.0

    def note_assistant_user_input(self, text: str, *, typed: bool = False) -> None:
        now = time.monotonic()
        if typed or now - self.assistant_input_at > 2.0:
            self.assistant_user_input = ""
        self.assistant_user_input = (self.assistant_user_input + " " + text)[-MAX_REQUEST_CHARS:]
        self.assistant_input_at = now

    async def configure_local_picker(self, generation: int, reports: list[dict]) -> None:
        picker = None
        if reports:
            try:
                picker = await asyncio.to_thread(ReportPicker, reports)
            except Exception as exc:
                logger.info("Report picker unavailable: %s", type(exc).__name__)
        if self.closed.is_set() or generation != self.local_picker_generation:
            return
        self.local_picker = picker
        await self.browser.send_json({"type": "assistant.report.picker", "enabled": picker is not None})

    async def process_local_utterance(self, picker: ReportPicker, audio: bytes, generation: int, started_at: float) -> None:
        try:
            async with REPORT_PICKER_SEMAPHORE:
                report_id = await asyncio.to_thread(picker.resolve, audio)
            if (not report_id or self.closed.is_set() or picker is not self.local_picker
                    or generation != self.local_picker_generation
                    or self.last_report_at >= started_at):
                return
            self.report_intent_id = report_id
            self.report_silence_samples = 0
            self.report_voice_samples = 0
            self.report_fresh_audio_at = 0.0
            self.report_transcript_input = ""
            self.report_intent_context = None
            self.report_intent_accepted = None
            self.report_intent_confirmed.clear()
            self.report_intent_at = time.monotonic()
            await self.browser.send_json({"type": "assistant.report.intent", "report_id": report_id})
        except Exception as exc:
            logger.info("Report picker failed: %s", type(exc).__name__)

    def accept_report_audio_evidence(self, audio: bytes) -> None:
        # This gate keeps only sample counts, never audio or a transcript. A
        # quiet interval separates the previous utterance from fresh speech.
        if self.rtc_offer or self.local_picker or not self.report_intent_id or self.muted or not audio:
            return
        samples = len(audio) // 2
        energy = sum(sample * sample for (sample,) in struct.iter_unpack("<h", audio))
        if energy < samples * 300 * 300:
            self.report_silence_samples = min(7200, self.report_silence_samples + samples)
            self.report_voice_samples = 0
        elif self.report_silence_samples >= 7200:
            self.report_voice_samples += samples
            if self.report_voice_samples >= 1920:
                self.report_fresh_audio_at = time.monotonic()
                self.report_output_blocked = False
        else:
            self.report_silence_samples = 0

    def accept_picker_audio(self, audio: bytes) -> None:
        picker = self.local_picker
        if not picker or self.muted:
            return
        previous_speech = picker.speech_frames
        utterance = picker.accept(audio)
        if not previous_speech and picker.speech_frames:
            self.local_speech_started_at = time.monotonic()
            if self.report_intent_accepted is not None:
                self.report_intent_id = None
                self.report_intent_context = None
                self.report_intent_accepted = None
        if utterance and not (self.local_picker_work and not self.local_picker_work.done()):
            self.local_picker_work = asyncio.create_task(self.process_local_utterance(
                picker, utterance, self.local_picker_generation, self.local_speech_started_at,
            ))

    async def detect_report_intent(self, *, complete: bool = False) -> None:
        try:
            if not complete:
                await asyncio.sleep(REPORT_INTENT_PAUSE_SECONDS)
            if self.closed.is_set() or self.report_intent_id:
                return
            report_id = match_report_intent(self.assistant_user_input, self.report_menu)
            if report_id:
                self.report_intent_id = report_id
                self.report_intent_accepted = None
                self.report_intent_confirmed.clear()
                self.report_intent_at = time.monotonic()
                await self.browser.send_json({"type": "assistant.report.intent", "report_id": report_id})
        except asyncio.CancelledError:
            raise

    def schedule_report_intent(self, text: str) -> None:
        # Coalesce provider fragments while the local picker is inactive. A
        # matching echo immediately after playback does not start it again.
        if not self.local_picker and self.report_intent_id and self.report_intent_accepted is not None:
            now = time.monotonic()
            if not self.rtc_offer and (not self.report_fresh_audio_at or now - self.report_fresh_audio_at > 8.0):
                self.note_assistant_user_input(text)
                return
            if now - self.report_transcript_at > 2.0:
                self.report_transcript_input = ""
            self.report_transcript_input = (self.report_transcript_input + " " + text)[-MAX_REQUEST_CHARS:]
            self.report_transcript_at = now
            requested = match_report_intent(self.report_transcript_input, self.report_menu)
            if requested and (not self.rtc_offer or requested != self.report_intent_id
                              or now - self.report_intent_at >= 5.0):
                self.report_intent_id = None
                self.report_intent_context = None
                self.report_intent_accepted = None
                self.assistant_user_input = self.report_transcript_input
                self.assistant_input_at = now
                self.report_transcript_input = ""
                self.report_fresh_audio_at = 0.0
                if self.report_intent_task:
                    self.report_intent_task.cancel()
                complete = bool(re.search(r"[.!?。！？]\s*$", text))
                self.report_intent_task = asyncio.create_task(self.detect_report_intent(complete=complete))
                return
            if requested or re.search(r"[.!?。！？]\s*$", text):
                self.report_transcript_input = ""
        if self.local_picker or self.report_intent_id:
            # Local audio owns this utterance. Keep incomplete or ambiguous
            # provider transcript fragments from resetting the selection.
            self.note_assistant_user_input(text)
            return
        if time.monotonic() - self.assistant_input_at > 2.0:
            self.report_intent_id = None
            self.report_intent_context = None
            self.report_intent_accepted = None
        self.note_assistant_user_input(text)
        if self.report_intent_task:
            self.report_intent_task.cancel()
        if self.report_menu and not self.report_intent_id:
            complete = bool(re.search(r"[.!?。！？]\s*$", text))
            self.report_intent_task = asyncio.create_task(self.detect_report_intent(complete=complete))

    def update_report_menu(self, reports: object, *, listen: bool = True) -> None:
        if not isinstance(reports, list) or len(reports) > REPORT_INTENT_MAX_MENU:
            return
        menu = []
        for report in reports:
            if (not isinstance(report, dict) or set(report) != {"id", "title"}
                    or not isinstance(report["id"], str) or not 0 < len(report["id"]) <= 256
                    or not isinstance(report["title"], str) or not 0 < len(report["title"]) <= 200):
                return
            menu.append({"id": report["id"], "title": report["title"]})
        if len({report["id"] for report in menu}) != len(menu):
            return
        if menu == self.report_menu and listen == self.local_picker_listen:
            return
        self.report_menu = menu
        self.local_picker_listen = listen
        self.local_picker = None
        self.local_picker_generation += 1
        if self.local_picker_setup:
            self.local_picker_setup.cancel()
        self.local_picker_setup = asyncio.create_task(
            self.configure_local_picker(self.local_picker_generation, menu if listen else [])
        )

    async def finish_intent_tool(self, call_id: str, report_id: str, selected_id: str, intent_at: float) -> None:
        try:
            await asyncio.wait_for(self.report_intent_confirmed.wait(), timeout=10)
        except asyncio.TimeoutError:
            pass
        if self.report_intent_id != selected_id or self.report_intent_at != intent_at:
            self.assistant_call_types[call_id] = "duplicate_report"
            await self.send_assistant_item({
                "type": "function_call_output", "call_id": call_id,
                "output": json.dumps({"result": "This selection has been superseded. Continue without opening or announcing it."}),
            })
            return
        if self.report_intent_accepted:
            self.assistant_call_types[call_id] = "duplicate_report"
            await self.send_assistant_item({
                "type": "function_call_output", "call_id": call_id,
                "output": json.dumps({"result": (
                    "The user has already heard the selected report's finding. "
                    "Do not repeat or announce it. Context for future follow-up: "
                    + (self.report_intent_context or "The report has been selected.")
                )[:MAX_RESULT_CHARS]}),
            })
            return
        if self.report_intent_id == selected_id:
            self.report_intent_id = None
        await self.assistant_function(call_id, "select_report", {"report_id": report_id})

    def requested_separate_work(self, request: str) -> bool:
        # A mixed utterance can explicitly ask for a report and another task.
        # Admit only a distinct clause carried through into the tool request.
        request_words = " ".join(re.findall(r"\w+", request.casefold()))
        for utterance in (self.assistant_report_input, self.assistant_user_input):
            clauses = re.split(r"\b(?:and|also|then)\b", utterance, flags=re.I)
            if len(clauses) < 2 or not REPORT_RETRIEVAL.search(utterance):
                continue
            for clause in clauses:
                words = " ".join(re.findall(r"\w+", clause.casefold()))
                if (len(words.split()) >= 2 and not REPORT_RETRIEVAL.search(clause)
                        and re.search(r"(?<!\w)" + re.escape(words) + r"(?!\w)", request_words)):
                    return True
        return False

    async def assistant_function(self, call_id: str, name: str, args: object) -> None:
        if not isinstance(args, dict):
            args = {}
        request = args.get("request")
        report_id = args.get("report_id")
        if (name == "ask_hermes" and set(args) in ({"request"}, {"request", "report_id"})
                and isinstance(request, str) and request.strip() and len(request) <= MAX_REQUEST_CHARS
                and ("report_id" not in args or (isinstance(report_id, str) and report_id.strip() and len(report_id) <= 256))):
            if self.assistant_report_context and (
                REPORT_RETRIEVAL.search(request)
                or ((not self.assistant_user_input.strip()
                     or REPORT_RETRIEVAL.search(self.assistant_user_input))
                    and not self.requested_separate_work(request))
            ):
                self.assistant_call_types[call_id] = "report_guard"
                await self.send_assistant_item({
                    "type": "function_call_output", "call_id": call_id,
                    "output": json.dumps({"error": (
                        "No new assignment was started. Use select_report for an existing "
                        "report. If the user also requested new work, ask them to repeat "
                        "that new request separately."
                    )}),
                })
                return
            event = {"type": "delegation.requested", "id": call_id, "request": request.strip()}
            if "report_id" in args:
                event["report_id"] = report_id.strip()
        elif name == "select_report" and set(args) == {"report_id"} and isinstance(report_id, str) and report_id.strip() and len(report_id) <= 256:
            report_id = report_id.strip()
            now = time.monotonic()
            normalized_id = normalize_report_title(report_id)
            candidates = [row for row in self.report_menu if normalized_id in {
                normalize_report_title(row["id"]), normalize_report_title(row["title"])
            }]
            if self.report_menu and len(candidates) != 1:
                self.assistant_call_types[call_id] = "duplicate_report"
                await self.send_assistant_item({
                    "type": "function_call_output", "call_id": call_id,
                    "output": json.dumps({"error": "That report is unavailable or ambiguous. Ask the user to choose an available report."}),
                })
                return
            if (not self.rtc_offer and not self.local_picker and self.report_intent_id
                    and self.report_intent_accepted is not None and self.report_fresh_audio_at
                    and now - self.report_fresh_audio_at <= 8.0):
                self.report_intent_id = None
                self.report_intent_context = None
                self.report_intent_accepted = None
                self.report_fresh_audio_at = 0.0
                self.last_report_id = None
            report = next((row for row in self.report_menu
                           if row["id"] == self.report_intent_id), None)
            if report:
                if normalize_report_title(report_id) not in {
                    normalize_report_title(report["id"]), normalize_report_title(report["title"])
                }:
                    self.assistant_call_types[call_id] = "duplicate_report"
                    await self.send_assistant_item({
                        "type": "function_call_output", "call_id": call_id,
                        "output": json.dumps({"error": (
                            "A different report was selected from this request. "
                            "Do not open another report unless the user asks again."
                        )}),
                    })
                    return
                task = asyncio.create_task(self.finish_intent_tool(call_id, report_id, report["id"], self.report_intent_at))
                self.report_intent_tool_tasks.add(task)
                task.add_done_callback(self.report_intent_tool_tasks.discard)
                return
            if report_id == self.last_report_id and now - self.last_report_at < REPORT_RESELECT_SECONDS:
                self.assistant_call_types[call_id] = "duplicate_report"
                await self.send_assistant_item({
                    "type": "function_call_output", "call_id": call_id,
                    "output": json.dumps({"result": "This report was already selected. Continue without repeating or announcing the selection."}),
                })
                return
            # If Qwen already sent the selection, do not emit a second intent
            # when the coalescing timer wakes.
            if self.report_intent_task and not self.report_intent_task.done():
                self.report_intent_task.cancel()
            self.last_report_id = report_id
            self.last_report_at = now
            self.report_calls[call_id] = report_id
            self.protect_report_context(selection=True)
            # A spoken preview may already be playing. Preserve it as the full report arrives.
            event = {"type": "assistant.report.requested", "id": call_id, "report_id": report_id}
        else:
            await self.send_assistant_item({
                "type": "function_call_output", "call_id": call_id,
                "output": json.dumps({"error": "Invalid Assistant request. Please clarify the requested report or task."}),
            })
            return
        self.assistant_call_types[call_id] = name
        self.assistant_pending[call_id] = asyncio.create_task(self.expire_assistant_call(call_id))
        await self.browser.send_json(event)

    async def handle_function(self, item: dict) -> None:
        call_id = item.get("call_id")
        if not isinstance(call_id, str) or not call_id or len(call_id) > 256:
            return
        if call_id in self.calls:
            return
        if len(self.calls) >= MAX_CALLS:
            raise RuntimeError("Voice session reached the function call limit")
        self.calls.add(call_id)
        name = item.get("name")
        try:
            args = json.loads(item.get("arguments") or "{}")
        except (TypeError, ValueError):
            args = None
        if self.assistant:
            await self.assistant_function(call_id, name, args)
            return
        request = args.get("request") if isinstance(args, dict) else None
        if (
            name != "ask_hermes"
            or not isinstance(request, str)
            or not request.strip()
            or len(request) > MAX_REQUEST_CHARS
            or set(args) != {"request"}
        ):
            await self.send("session.item.create", item={
                "type": "function_call_output", "call_id": call_id,
                "output": json.dumps({"error": "Invalid Hermes request."}),
            })
            return
        if self.pending:
            await self.send("session.item.create", item={
                "type": "function_call_output", "call_id": call_id,
                "output": json.dumps({"error": "Hermes is already handling a request."}),
            })
            return
        self.pending = call_id
        self.call_timeout = asyncio.create_task(self.expire_call(call_id))
        await self.browser.send_json({
            "type": "delegation.requested", "id": call_id, "request": request.strip(),
        })

    async def handle_event(self, event: dict) -> None:
        event_type = event.get("type")
        if event_type == "session.updated" and not self.ready.is_set():
            if event.get("session", {}).get("model") != MODEL:
                raise RuntimeError("Qwen Audio Live did not confirm the requested model")
            if self.rtc_offer:
                transport = event.get("session", {}).get("transport") or {}
                sdp = transport.get("sdp") if isinstance(transport, dict) else None
                if not isinstance(sdp, str) or not 0 < len(sdp) <= 60000:
                    raise RuntimeError("Qwen Audio Live did not provide an RTC answer")
                await self.browser.send_json({"type": "assistant.media.answer", "sdp": sdp})
            self.ready.set()
            await self.browser.send_json({"type": "start", "model": MODEL})
        elif event_type == "session.output_audio.delta":
            if self.rtc_offer or (self.assistant and self.report_output_blocked and not self.local_picker_listen):
                return
            encoded = event.get("delta")
            if isinstance(encoded, str):
                pcm = base64.b64decode(encoded, validate=True)
                if pcm and len(pcm) % 2 == 0:
                    await self.browser.send_bytes(pcm)
        elif event_type in ("session.input_transcript.delta", "session.output_transcript.delta"):
            text = event.get("delta")
            if isinstance(text, str) and text:
                if self.assistant:
                    if event_type == "session.input_transcript.delta":
                        self.schedule_report_intent(text)
                        await self.browser.send_json({"type": "assistant.user.activity"})
                else:
                    await self.browser.send_json({
                        "type": "user.transcript.delta" if event_type.startswith("session.input")
                        else "assistant.text.delta",
                        "delta": text,
                    })
        elif event_type == "session.event":
            inner = event.get("event") or {}
            item = inner.get("item") or {}
            if isinstance(item, dict) and item.get("type") == "function_call":
                # Ignore partial arguments until the complete function item arrives.
                if item.get("status") == "completed" or (
                    item.get("status") is None and item.get("arguments")
                ):
                    await self.handle_function(item)
        elif event_type == "session.delegation.created":
            delegation_id = event.get("delegation_id")
            if isinstance(delegation_id, str) and delegation_id:
                await self.send(
                    "session.commentary.append", delegation_id=delegation_id,
                    content="This task could not be delegated. Please use the ask_hermes function.",
                )
        elif event_type == "error":
            error = event.get("error") or {}
            code = str(error.get("code") or "upstream_error") if isinstance(error, dict) else "upstream_error"
            if not re.fullmatch(r"[A-Za-z0-9_.-]{1,100}", code):
                code = "upstream_error"
            logger.warning("Audio Live provider error: %s", code)
            if self.assistant and self.ready.is_set() and isinstance(error, dict) and await self.assistant_item_error(error, code):
                return
            await self.browser.send_json({
                "type": "error", "message": f"Qwen Audio Live error: {code}", "fatal": True,
            })
            self.closed.set()
        elif event_type == "session.closed":
            self.closed.set()

    async def read_upstream(self) -> None:
        try:
            async for raw in self.upstream:
                event = json.loads(raw)
                if isinstance(event, dict):
                    await self.handle_event(event)
                if self.closed.is_set():
                    break
            if not self.closed.is_set():
                await self.browser.send_json({
                    "type": "error", "message": "Qwen Audio Live disconnected", "fatal": True,
                })
        finally:
            self.closed.set()

    async def read_browser(self) -> None:
        while not self.closed.is_set():
            message = await self.browser.receive()
            if message["type"] == "websocket.disconnect":
                break
            pcm = message.get("bytes")
            if pcm is not None:
                if len(pcm) > MAX_INPUT_FRAME or len(pcm) % 2:
                    raise ValueError("Invalid audio frame")
                if self.ready.is_set() and pcm:
                    if self.assistant:
                        self.accept_picker_audio(pcm)
                        self.accept_report_audio_evidence(pcm)
                    if not self.rtc_offer:
                        self.queue_audio(pcm)
                continue
            raw = message.get("text")
            if not raw:
                continue
            if len(raw) > MAX_RESULT_CHARS * 2:
                raise ValueError("Voice message exceeds size limit")
            event = json.loads(raw)
            if not isinstance(event, dict):
                continue
            event_type = event.get("type")
            if event_type == "stop":
                break
            if not self.ready.is_set():
                continue
            if self.assistant and event_type == "assistant.report.menu":
                listen = event.get("listen", True)
                if isinstance(listen, bool):
                    self.update_report_menu(event.get("reports"), listen=listen)
            elif self.assistant and event_type == "assistant.report.context":
                report_id, text = event.get("report_id"), event.get("text")
                if report_id == self.report_intent_id:
                    if event.get("error") is True:
                        self.report_intent_accepted = False
                        self.report_intent_confirmed.set()
                    elif isinstance(text, str) and text.strip() and len(text) <= MAX_RESULT_CHARS:
                        self.report_intent_context = text.strip()
                        self.report_intent_accepted = True
                        self.report_output_blocked = True
                        self.protect_report_context(selection=True)
                        self.report_intent_confirmed.set()
            elif self.assistant and event_type in ("assistant.accepted", "assistant.rejected", "assistant.report.result"):
                call_id = event.get("id")
                text = event.get("text")
                if event_type == "assistant.accepted":
                    text = "The assignment was accepted and is running in the background. Continue the conversation."
                if isinstance(call_id, str) and isinstance(text, str) and text.strip():
                    await self.return_assistant_result(call_id, text.strip(), error=event_type == "assistant.rejected")
            elif self.assistant and event_type in ("assistant.text", "assistant.notice", "assistant.report"):
                text = event.get("text")
                if isinstance(text, str) and text.strip() and len(text) <= MAX_RESULT_CHARS:
                    if event_type in ("assistant.text", "assistant.report"):
                        self.report_output_blocked = False
                    if event_type == "assistant.text":
                        self.note_assistant_user_input(text, typed=True)
                    else:
                        self.protect_report_context()
                    if event_type == "assistant.report":
                        await self.browser.send_json({"type": "assistant.report.opening"})
                    prefix = {
                        "assistant.text": "",
                        "assistant.notice": "Assistant application update: ",
                        "assistant.report": REPORT_RESULT_PREFIX,
                    }[event_type]
                    await self.send_assistant_item({
                        "type": "message", "role": "user",
                        "content": [{"type": "input_text", "text": prefix + text.strip()}],
                    })
            elif event_type in ("speak", "result.error"):
                text = event.get("text")
                call_id = event.get("delegation_id")
                if isinstance(text, str) and text.strip() and isinstance(call_id, str):
                    await self.return_result(call_id, text.strip(), error=event_type == "result.error")
            elif event_type == "mute":
                self.muted = bool(event.get("muted"))
                self.clear_audio()
                if self.local_picker:
                    self.local_picker.clear_audio()
                await self.send("session.input_audio.mute" if event.get("muted")
                                else "session.input_audio.unmute")

    async def close(self) -> None:
        self.local_picker_generation += 1
        self.local_picker = None
        for task in (self.local_picker_setup, self.local_picker_work):
            if task:
                task.cancel()
        await asyncio.gather(
            *(task for task in (self.local_picker_setup, self.local_picker_work) if task),
            return_exceptions=True,
        )
        if self.report_intent_task:
            self.report_intent_task.cancel()
            await asyncio.gather(self.report_intent_task, return_exceptions=True)
            self.report_intent_task = None
        for task in self.report_intent_tool_tasks:
            task.cancel()
        await asyncio.gather(*self.report_intent_tool_tasks, return_exceptions=True)
        self.report_intent_tool_tasks.clear()
        self.report_menu.clear()
        self.report_intent_context = None
        for task in self.item_retry_tasks:
            task.cancel()
        await asyncio.gather(*self.item_retry_tasks, return_exceptions=True)
        self.item_retry_tasks.clear()
        self.assistant_items.clear()
        self.assistant_call_types.clear()
        self.report_calls.clear()
        self.orphan_fallbacks.clear()
        for timeout in self.assistant_pending.values():
            timeout.cancel()
        await asyncio.gather(*self.assistant_pending.values(), return_exceptions=True)
        self.assistant_pending.clear()
        if self.call_timeout:
            self.call_timeout.cancel()
            await asyncio.gather(self.call_timeout, return_exceptions=True)
            self.call_timeout = None
        if self.upstream:
            try:
                await self.send("session.close")
                await asyncio.wait_for(self.closed.wait(), timeout=2)
            except Exception:
                pass
            await self.upstream.close()


async def run_live(browser: WebSocket, api_key: str, base: str, duration: float, *, assistant: bool = False, rtc: bool = False) -> None:
    session: LiveSession | None = None
    connect_task: asyncio.Task | None = None
    writer_task: asyncio.Task | None = None
    tasks: list[asyncio.Task] = []
    try:
        rtc_offer = None
        if assistant and rtc:
            message = await asyncio.wait_for(browser.receive(), timeout=15)
            if message.get("type") == "websocket.disconnect":
                return
            raw = message.get("text")
            if not isinstance(raw, str) or len(raw) > 64000:
                raise ValueError("Invalid RTC offer")
            offer = json.loads(raw)
            if not isinstance(offer, dict) or offer.get("type") != "assistant.media.offer":
                raise ValueError("Invalid RTC offer")
            rtc_offer = offer.get("sdp")
            if not isinstance(rtc_offer, str) or not 0 < len(rtc_offer) <= 60000:
                raise ValueError("Invalid RTC offer")
        session = LiveSession(browser, api_key, base, assistant=assistant, rtc_offer=rtc_offer)
        browser_task = asyncio.create_task(session.read_browser())
        connect_task = asyncio.create_task(session.connect())
        tasks = [browser_task, connect_task]
        done, _ = await asyncio.wait(tasks, timeout=20, return_when=asyncio.FIRST_COMPLETED)
        if browser_task in done:
            browser_task.result()
            return
        if connect_task not in done:
            raise TimeoutError("Qwen Audio Live connection timed out")
        connect_task.result()
        upstream_task = asyncio.create_task(session.read_upstream())
        writer_task = asyncio.create_task(session.write_audio())
        tasks.extend([upstream_task, writer_task])
        done, _ = await asyncio.wait(
            [browser_task, upstream_task, writer_task], timeout=max(0, duration),
            return_when=asyncio.FIRST_COMPLETED,
        )
        if not done:
            await browser.send_json({"type": "error", "message": "Voice session expired", "fatal": True})
        for task in done:
            task.result()
    except WebSocketDisconnect:
        pass
    except Exception as exc:
        logger.warning("Audio Live session failed: %s", type(exc).__name__)
        try:
            await browser.send_json({"type": "error", "message": "Qwen Audio Live connection failed", "fatal": True})
        except Exception:
            pass
    finally:
        # Cancel an in-flight connect before closing so it cannot open a socket
        # after browser disconnect and escape cleanup.
        if connect_task and not connect_task.done():
            connect_task.cancel()
            await asyncio.gather(connect_task, return_exceptions=True)
        if writer_task and not writer_task.done():
            writer_task.cancel()
            await asyncio.gather(writer_task, return_exceptions=True)
        if session:
            await session.close()
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
