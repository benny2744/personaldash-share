# Qwen realtime voice sidecar

Authenticated media proxy that connects browsers to DashScope Qwen realtime ASR/TTS.

WorkDash issues short-lived HMAC leases. This service never exposes `DASHSCOPE_API_KEY` to the browser and does not own Hermes sessions, tools, or history.

## Endpoints

| Path | Purpose |
| --- | --- |
| `GET /healthz` | Liveness + model config |
| `WS /ws?token=...` | Browser streaming ASR/TTS and Live |
| `POST /v1/transcribe` | Internal one-shot PCM ASR |
| `POST /v1/speak` | Internal one-shot WAV TTS |
| `POST /v1/report-finding-speech` | Internal WAV synthesis for a selected or soon-to-be-offered finding |

## Browser protocol

1. `POST /api/hermes/voice/lease` on WorkDash with `{ "mode": "asr" | "tts" | "live" }`
2. Connect to `ws(s)://…/api/hermes/voice/ws?token=…`
3. For ASR and TTS, wait for `{ "type": "ready", … }`. Live sessions use `start` as described below.
4. ASR: stream `{ type: "audio.append", audio: base64pcm16 }` at 16 kHz, then `commit` / `finish`
   - Upstream Qwen `*.input_audio_transcription.text` events carry a confirmed prefix in `text` and a revisable suffix in `stash`. This sidecar forwards `text + stash` as `transcript.partial`.
   - `*.input_audio_transcription.completed` → `transcript` is forwarded as `transcript.final`.
5. TTS: send `{ type: "text.append", text }` then `finish`; play `audio.delta` PCM at 24 kHz

## Environment

- `DASHSCOPE_API_KEY` (required)
- `VOICE_LEASE_SECRET` (required, shared with WorkDash)
- `QWEN_REALTIME_WS_BASE` (default China: `wss://dashscope.aliyuncs.com/api-ws/v1/realtime`)
- `QWEN_ASR_REALTIME_MODEL` (default `qwen3-asr-flash-realtime`)
- `QWEN_TTS_REALTIME_MODEL` (default `qwen3-tts-instruct-flash-realtime`)
- `QWEN_TTS_VOICE` (default `Cherry`)

## Qwen Audio Live

Set `QWEN_AUDIO_LIVE_WS_BASE` to the workspace WSS origin, such as
`wss://workspace.cn-beijing.maas.aliyuncs.com`. Set `QWEN_AUDIO_LIVE_API_KEY`
for the workspace, or reuse `DASHSCOPE_API_KEY`. `VOICE_LEASE_SECRET` must
match WorkDash. Beijing and Singapore workspace endpoints are supported.
The WebSocket URL selects the `qwen-audio-3.1-live` service. The initial
`session.update` selects `qwen-audio-4.0-realtime-preview` with duplex audio
and the `ask_hermes` function. The browser becomes ready when Alibaba confirms
the requested model. [Alibaba Audio Live quickstart](https://help.aliyun.com/en/model-studio/qwen-audio-live)

Request a lease with mode `live` and connect to its `wsPath`. After `start`,
send mono 16 kHz PCM16 as binary frames. The service returns mono 24 kHz PCM16
as binary frames. It emits `delegation.requested` with an `id` and a complete
`request`. Return the single completed result using `speak` with `delegation_id`
and `text`, or `result.error` with the same fields for failures. `mute` toggles
the upstream input and `stop` closes the session. The lease must be presented
within two minutes. A connected Live session is limited to 30 minutes.

### Assistant workspace

The WorkDash Assistant page uses the same live lease, provider configuration
and microphone stream as Chat. The Assistant client opts into background
assignments with `assistant=1` on the leased WebSocket. Each independent
`ask_hermes` opens its own session for the active Hermes profile. The bridge
returns a receipt to Qwen once Hermes accepts the prompt. Completed report text
comes from the matching user turn in that session’s persisted Hermes history.

The browser keeps the assignment list and review state in profile-scoped local
storage. Ending the call releases the microphone and leaves assignments in
progress. Once reports arrive, the user can discuss one by name or from its
card. A delegated follow-up can resume the selected Hermes session. Ordinary
conversation stays in audio. The workspace displays Hermes tasks and reports.

The Assistant attempts WebRTC media when the browser supports it and falls back
to the leased WebSocket audio path if negotiation fails. While a report awaits
review, the sidecar can process a copy of the microphone audio in memory with
a local English phrase recognizer. A matching request such as “open the Amber
report” selects a report ID. Qwen can also select a report by tool call.

For a voice selection,
the browser prepares a short finding from the canonical report with the report
speech endpoint. It plays the finding and then passes the report context to
Qwen for follow-up. A successful voice playback marks the assignment reviewed.
If playback fails, the report remains available and the page asks the user to
choose it again. The report card also offers a direct discussion action.

In the WorkDash checkout, `scripts/voice-bench/assistant-ui-smoke.mjs`
exercises desktop and mobile layouts on a disposable origin and records actual
speaker output for verification. Set `ASSISTANT_TEST_URL` and
`ASSISTANT_TEST_WAV`; optionally set `ASSISTANT_TASK_WAV_DIR` to exercise
parallel spoken assignments.
