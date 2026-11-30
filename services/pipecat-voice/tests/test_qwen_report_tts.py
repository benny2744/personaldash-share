import base64
import io
import json
import struct
import unittest
import wave
from unittest.mock import AsyncMock, patch

import httpx

from app.qwen_report_tts import synthesize_report_finding


def wav_bytes():
    output = io.BytesIO()
    with wave.open(output, "wb") as writer:
        writer.setnchannels(1)
        writer.setsampwidth(2)
        writer.setframerate(24000)
        writer.writeframes(b"\x01\x00\x02\x00")
    return output.getvalue()


class ReportSpeechTests(unittest.IsolatedAsyncioTestCase):
    async def test_inline_chunks_return_decodable_wav(self):
        audio = bytearray(wav_bytes())
        # Qwen's SSE sends one WAV header with open-ended RIFF/data lengths,
        # followed by headerless PCM chunks.
        struct.pack_into("<I", audio, 4, 0x7FFFFFBF)
        struct.pack_into("<I", audio, 40, 0x7FFFFF9B)
        events = [
            {"output": {"audio": {"data": base64.b64encode(chunk).decode()}}}
            for chunk in (audio[:20], audio[20:])
        ]
        events.append({"output": {"audio": {"data": "", "url": "https://example.invalid/secret"}}})
        stream = b"".join(b"data: " + json.dumps(event).encode() + b"\n\n" for event in events)
        requests = []

        def handle(request):
            requests.append(request)
            return httpx.Response(200, content=stream, headers={"content-type": "text/event-stream"})

        real_client = httpx.AsyncClient
        with patch("app.qwen_report_tts.httpx.AsyncClient",
                   side_effect=lambda **kwargs: real_client(transport=httpx.MockTransport(handle), **kwargs)):
            result = await synthesize_report_finding(
                "The answer is 43.", api_key="fixture", ws_base="wss://example.cn-beijing.maas.aliyuncs.com",
            )
        self.assertEqual(len(requests), 1)
        self.assertEqual(requests[0].url.host, "example.cn-beijing.maas.aliyuncs.com")
        self.assertEqual(json.loads(requests[0].content)["model"], "qwen3-tts-flash")
        self.assertEqual(json.loads(requests[0].content)["input"]["text"], "Forty-three.")
        with wave.open(io.BytesIO(result), "rb") as reader:
            self.assertEqual(reader.getframerate(), 24000)
            self.assertEqual(reader.readframes(2), b"\x01\x00\x02\x00")

    async def test_transient_provider_failure_retries_preparation(self):
        request = httpx.Request("POST", "https://example.cn-beijing.maas.aliyuncs.com")
        error = httpx.HTTPStatusError("Busy", request=request, response=httpx.Response(429, request=request))
        attempt = AsyncMock(side_effect=[error, b"wav"])
        with patch("app.qwen_report_tts._synthesize_once", attempt):
            result = await synthesize_report_finding(
                "Delivery is Friday.", api_key="fixture", ws_base="wss://example.cn-beijing.maas.aliyuncs.com",
            )
        self.assertEqual(result, b"wav")
        self.assertEqual(attempt.await_count, 2)

    async def test_rejects_untrusted_host_before_sending_key(self):
        with self.assertRaises(ValueError):
            await synthesize_report_finding("hello", api_key="fixture", ws_base="wss://attacker.example")

    async def test_rejects_invalid_or_oversized_text(self):
        for text in ("", "x" * 601):
            with self.subTest(length=len(text)), self.assertRaises(ValueError):
                await synthesize_report_finding(text, api_key="fixture", ws_base="wss://example.cn-beijing.maas.aliyuncs.com")

    async def test_rejects_oversized_stream(self):
        response = httpx.Response(200, content=b"x" * 200)
        real_client = httpx.AsyncClient
        with patch("app.qwen_report_tts.MAX_RESPONSE_BYTES", 100), patch(
            "app.qwen_report_tts.httpx.AsyncClient",
            side_effect=lambda **kwargs: real_client(transport=httpx.MockTransport(lambda request: response), **kwargs),
        ):
            with self.assertRaises(ValueError):
                await synthesize_report_finding("hello", api_key="fixture", ws_base="wss://example.cn-beijing.maas.aliyuncs.com")
