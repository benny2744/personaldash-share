"""Bounded Qwen HTTP synthesis for the Assistant's short report findings."""

from __future__ import annotations

import asyncio
import base64
import binascii
import io
import json
import re
import wave
from urllib.parse import urlsplit

import httpx
from num2words import num2words

from .pcm import pcm16_to_wav
from .qwen_live import live_url

MODEL = "qwen3-tts-flash"
VOICE = "Cherry"
MAX_TEXT_CHARS = 600
MAX_RESPONSE_BYTES = 4 * 1024 * 1024
TIMEOUT_SECONDS = 25
SYNTHESIS_SLOTS = asyncio.Semaphore(2)


async def synthesize_report_finding(text: str, *, api_key: str, ws_base: str) -> bytes:
    """Return a complete WAV from inline SSE audio, never fetching signed URLs."""
    if not api_key or not isinstance(text, str) or not text.strip() or len(text) > MAX_TEXT_CHARS:
        raise ValueError("Invalid report finding")
    # live_url validates scheme, workspace host, port and path before we build HTTPS.
    host = urlsplit(live_url(ws_base)).hostname
    url = f"https://{host}/api/v1/services/aigc/multimodal-generation/generation"
    # For an unambiguous cardinal answer, say the value first. Spelling it out
    # preserves English when the text otherwise consists entirely of digits.
    finding = text.strip()
    language = "Auto"
    number = re.fullmatch(r"(?:the (?:answer|result|total|count) is |(?:answer|result|total|count):\s*)(-?(?:0|[1-9][0-9]{0,11}))\.?", finding, re.I)
    if number:
        finding = num2words(int(number.group(1)), lang="en").capitalize() + "."
        language = "English"
    payload = {"model": MODEL, "input": {"text": finding, "voice": VOICE, "language_type": language}}
    async with asyncio.timeout(TIMEOUT_SECONDS), SYNTHESIS_SLOTS:
        for attempt in range(2):
            try:
                return await _synthesize_once(url, api_key, payload)
            except httpx.HTTPStatusError as exc:
                if attempt or (exc.response.status_code not in (408, 429) and exc.response.status_code < 500):
                    raise
            except httpx.TransportError:
                if attempt:
                    raise
            await asyncio.sleep(0.5)


async def _synthesize_once(url: str, api_key: str, payload: dict) -> bytes:
    audio = bytearray()
    pending = bytearray()
    received = 0

    async with httpx.AsyncClient(follow_redirects=False, trust_env=False, timeout=TIMEOUT_SECONDS) as client:
        async with client.stream(
            "POST", url,
            headers={"Authorization": f"Bearer {api_key}", "X-DashScope-SSE": "enable"},
            json=payload,
        ) as response:
            response.raise_for_status()
            async for chunk in response.aiter_bytes():
                received += len(chunk)
                if received > MAX_RESPONSE_BYTES:
                    raise ValueError("Report speech exceeded response limit")
                pending.extend(chunk)
                while b"\n" in pending:
                    line, _, rest = pending.partition(b"\n")
                    pending = bytearray(rest)
                    if not line.startswith(b"data:"):
                        continue
                    data = json.loads(line[5:].strip())
                    if data.get("code"):
                        raise RuntimeError("Report speech provider returned an error")
                    value = data.get("output", {}).get("audio", {}).get("data", "")
                    if value:
                        if not isinstance(value, str):
                            raise ValueError("Invalid report speech response")
                        try:
                            audio.extend(base64.b64decode(value, validate=True))
                        except (ValueError, binascii.Error) as exc:
                            raise ValueError("Invalid report speech response") from exc
                        if len(audio) > MAX_RESPONSE_BYTES:
                            raise ValueError("Report speech exceeded audio limit")

    if not audio:
        raise ValueError("Report speech returned empty audio")
    # The streaming WAV header advertises an open-ended length. Rebuild it so
    # browsers can decode the completed byte sequence consistently.
    with wave.open(io.BytesIO(audio), "rb") as source:
        if source.getnchannels() != 1 or source.getsampwidth() != 2 or source.getcomptype() != "NONE":
            raise ValueError("Unsupported report speech format")
        sample_rate = source.getframerate()
        if not 8_000 <= sample_rate <= 48_000:
            raise ValueError("Unsupported report speech sample rate")
        pcm = source.readframes(MAX_RESPONSE_BYTES // 2)
    if not pcm or len(pcm) % 2:
        raise ValueError("Invalid report speech audio")
    return pcm16_to_wav(pcm, sample_rate=sample_rate)
