"""Short-lived, constrained offline recognition for explicit report choices.

Only completed, unambiguous command phrases are returned. Audio and recognized
phrases stay in memory and are discarded as soon as the decision is made.
"""
from __future__ import annotations

import audioop
import json
import os
import re
import threading

MODEL_PATH = os.environ.get("ASSISTANT_REPORT_PICKER_MODEL", "/app/models/vosk-model-small-en-us-0.15")
SAMPLE_RATE = 16000
FRAME_BYTES = 640
MIN_SPEECH_FRAMES = 4
SILENCE_FRAMES = 18
MAX_FRAMES = 500
MAX_REPORTS = 100
GENERIC = frozenset({
    "the", "a", "an", "report", "reports", "result", "results", "finding",
    "findings", "task", "about", "for", "on", "of", "and",
})
VOCABULARY = [
    "please", "open", "read", "review", "show", "summarize", "discuss",
    "go", "over", "pull", "up", "the", "existing", "report", "result",
    "first", "me", "number", "answer", "finding", "findings", "and",
    "not", "never", "do", "dont", "instead", "or", "both", "all",
    "also", "then", "check", "send", "email", "my", "calendar", "[unk]",
]
_model = None
_model_lock = threading.Lock()


def get_model():
    global _model
    with _model_lock:
        if _model is None:
            import vosk
            vosk.SetLogLevel(-1)
            if not os.path.isdir(MODEL_PATH):
                raise RuntimeError("Report picker model unavailable")
            _model = vosk.Model(MODEL_PATH)
        return _model


def aliases_for_reports(reports: list[dict]) -> dict[str, str]:
    words_per_title = []
    for report in reports[:MAX_REPORTS]:
        title = report.get("title", "").lower()
        # Unsupported scripts fall back to Qwen; don't reinterpret their labels.
        if not title.isascii():
            words_per_title.append([])
            continue
        words_per_title.append(re.findall(r"[a-z]+", title)[:12])
    owners = {}
    for index, words in enumerate(words_per_title):
        for word in set(words) - GENERIC:
            if len(word) >= 3:
                owners.setdefault(word, set()).add(index)
    result = {}
    for index, words in enumerate(words_per_title):
        if not words:
            continue
        title = " ".join(words)
        if sum(" ".join(other) == title for other in words_per_title) == 1:
            result[title] = reports[index]["id"]
        for word in set(words) - GENERIC:
            if len(word) >= 3 and owners.get(word) == {index}:
                result[word] = reports[index]["id"]
    return result


def match_command(text: str, aliases: dict[str, str]) -> str | None:
    if not text or "[unk]" in text or len(text) > 600:
        return None
    value = " ".join(text.lower().split())
    # Whole phrase matching makes extra tasks, negation, and comparisons abstain.
    for alias in sorted(aliases, key=len, reverse=True):
        escaped = re.escape(alias)
        pattern = (
            r"(?:please )?(?:(?:open|read|review|show|summarize|discuss) "
            r"|go over |pull up )(?:me )?(?:the )?(?:existing )?"
            + escaped
            + r"(?: report| result)?(?: first)?"
            r"(?: and (?:read|tell|show) (?:me )?(?:the )?(?:number|answer|result|finding|findings))?"
        )
        if re.fullmatch(pattern, value):
            return aliases[alias]
    return None


class ReportPicker:
    def __init__(self, reports: list[dict]):
        from vosk import KaldiRecognizer

        self.aliases = aliases_for_reports(reports)
        if not self.aliases:
            raise ValueError("No supported report names")
        self.model = get_model()
        self.recognizer_type = KaldiRecognizer
        words = list(dict.fromkeys(VOCABULARY + [
            word for alias in self.aliases for word in alias.split()
        ]))
        self.grammar = json.dumps(words)
        self.partial = bytearray()
        self.utterance = bytearray()
        self.speech_frames = 0
        self.silence_frames = 0
        self.overlong = False

    def clear_audio(self) -> None:
        self.partial.clear()
        self.utterance.clear()
        self.speech_frames = 0
        self.silence_frames = 0
        self.overlong = False

    def accept(self, audio: bytes) -> bytes | None:
        self.partial.extend(audio)
        completed = None
        while len(self.partial) >= FRAME_BYTES:
            frame = bytes(self.partial[:FRAME_BYTES])
            del self.partial[:FRAME_BYTES]
            speech = audioop.rms(frame, 2) >= 300
            if speech:
                self.speech_frames += 1
                self.silence_frames = 0
            elif self.speech_frames:
                self.silence_frames += 1
            if self.speech_frames:
                if len(self.utterance) < MAX_FRAMES * FRAME_BYTES:
                    self.utterance.extend(frame)
                else:
                    self.overlong = True
            if self.silence_frames >= SILENCE_FRAMES:
                if self.speech_frames >= MIN_SPEECH_FRAMES and not self.overlong:
                    completed = bytes(self.utterance)
                self.utterance.clear()
                self.speech_frames = 0
                self.silence_frames = 0
                self.overlong = False
        return completed

    def resolve(self, audio: bytes) -> str | None:
        recognizer = self.recognizer_type(self.model, SAMPLE_RATE, self.grammar)
        recognizer.AcceptWaveform(audio)
        text = json.loads(recognizer.FinalResult()).get("text", "")
        return match_command(text, self.aliases)
