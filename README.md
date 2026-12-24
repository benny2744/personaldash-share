# WorkDash

A self-hosted workspace dashboard over a folder of Markdown notes:

- **Chat** — talk to a [Hermes](https://github.com/hermes) agent gateway (sessions,
  work traces, voice input/output).
- **Native Chat** — an optional chat page (`/chat-native`) that mounts the Hermes
  desktop chat shell in the browser (host file links, tier rows, per-tab session
  auth). Requires a specifically patched Hermes install — see
  [Hermes compatibility](#hermes) below.
- **DingTalk chat** — read and send DingTalk messages in the same chat UI
  (via the [`dws` CLI](https://github.com/DingTalk-Real-AI/dingtalk-workspace-tool)).
- **Calendar** — month/week views merging vault-dated tasks/meetings with a
  read-only CalDAV feed (DingTalk Calendar or any CalDAV server).
- **Kanban** — drag-and-drop task + idea boards over Markdown notes.
- **Projects** — project boards plus an LLM "project chat" that edits the
  backing note.
- **Meetings** — meeting-note timeline, plus an optional audio → structured
  note pipeline (ASR + LLM + formatter agents).
- **Files** — Exchange uploads/downloads, sortable Vault Browse, and Vault
  Search with optional read-only gbrain semantic retrieval and local fallback.
- **Settings** — runtime configuration, provider setup, and conversational
  configuration assistant. Integration status reflects services you configure.
- **Hermes Admin** — in-app iframe at `/hermes-frame`, keeping dashboard
  navigation available. Proxy `/hermes/` to your own Hermes dashboard service
  on the same origin; the iframe uses `/hermes/`.
- **OpenCode** — optional cross-origin iframe at `/opencode-frame`; its origin
  is derived from the public dashboard hostname (`dash.example.com` →
  `https://code-dash.example.com`). Allow the WorkDash origin in the OpenCode
  server's `frame-ancestors` policy.
- **Terminal** — optional browser terminal backed by a separate SSH gateway;
  private keys stay in the gateway container and host keys must be verified
  and pinned before use.

Files replaces the standalone Vault page. The repository contains application
code and placeholder configuration; supply your own vault, identities, and keys.

Vault notes live in Markdown. PostgreSQL indexes those notes and owns records
such as settings, local calendar events, and meeting jobs. Restore those records
from a database backup. Vault editor saves detect conflicting body changes and
preserve the latest frontmatter. To replace an existing note through the API,
send the GET response’s `contentHash` as `baseHash` or in the `If-Match` header.
A missing precondition returns HTTP 428 and a stale one returns HTTP 409.

> **Security:** there is no authentication. Run it behind a reverse proxy
> with TLS on a private network (or add auth at the proxy).

## Quick start (Docker)

Prerequisites: Docker with the compose plugin, a Markdown vault folder, and
(for DingTalk/Hermes features) the host-side tools below.

```sh
cp .env.example .env   # fill in the values
docker compose up -d --build
```

The app serves on `http://127.0.0.1:3003`. Migrations run automatically at
container start (`prisma migrate deploy` via `docker-entrypoint.sh`).

Compose starts `app`, `pipecat-voice` (chat voice), `libreoffice-converter`
(document text extraction), a `terminal-gateway` (when configured), and a
convenience `db` (Postgres 16). Point `DATABASE_URL` at your own Postgres
instead if you prefer.

## Host-side prerequisites

### DingTalk (`dws`)

Install and authenticate the dws CLI on the **host** as the user the app
container maps to:

```sh
# https://github.com/DingTalk-Real-AI/dingtalk-workspace-tool
dws auth login
```

Then set the compose env vars `VAULT_HOST_PATH`, `DWS_HOST_PATH`,
`DWS_CONFIG_HOST_PATH`, `DWS_DATA_HOST_PATH` in `.env` (see
`.env.example` for the layout). Sending messages and downloading media
shell out to `dws` from the container.

**Message sync** (optional): run the collector as a systemd user service to
poll new DingTalk messages into Postgres (needed for the DingTalk sidebar to
show conversations):

```sh
cp deploy/systemd/dingtalk-bridge.service.example ~/.config/systemd/user/dingtalk-bridge.service
# edit WorkingDirectory/Environment to your checkout + DATABASE_URL
systemctl --user daemon-reload && systemctl --user enable --now dingtalk-bridge
```

A nightly backfill (90 days of history) is available as
`deploy/systemd/dingtalk-backfill.{service,timer}.example`. More:
[`services/dingtalk-bridge/`](services/dingtalk-bridge/).

### Hermes

Point `HERMES_DASHBOARD_URL` + `HERMES_DASHBOARD_SESSION_TOKEN` in `.env` at
your Hermes dashboard gateway. If you expose the Hermes SPA same-origin under
a path prefix, set `HERMES_BASE_PATH` (default `/hermes`) and proxy that path
to the gateway. The chat page talks to the gateway over WebSocket
(JSON-RPC) plus a REST bootstrap.

#### Standard Chat screenshots and recovery

In **Chat → Hermes**, pasted PNG, JPEG, and WebP screenshots are staged with
the draft. Screenshot turns require gateway support for `prompt.submit_images`
and a `streaming` acknowledgement; synthetic tests do not establish support on
a particular gateway. The turn-bound path permits up to 10 MiB of image bytes
per turn. Unsupported gateways or definite pre-turn rejections leave the draft
and attachments editable. An ambiguous acknowledgement or failure after turn
activity leaves the outcome unknown: inspect the conversation before retrying to
avoid duplicate sends. There is no automatic retry or fallback image delivery.

When opening a session, a passive recent answer or a read-only cached transcript may appear while history is checked. Keep reading retains a recent answer until you choose Jump to live; the composer unlocks after reconciliation and draft restoration. A failed selection offers a retry for that chat.

On reconnect, pending sends remain owned by the same logical session until its
binding is confirmed. If the session identity cannot be verified, reopen the
session or start a new chat; detached attachments are held only in memory and
must be reattached. See the [custom chat protocol](docs/custom-chat-protocol.md#screenshot-turns-and-session-preferences)
for compatibility, ownership, and recovery details. These are Standard Chat
requirements, separate from Native Chat below.

#### Native Chat compatibility floor

Native Chat does not work against an arbitrary Hermes install. The tested
minimum is:

1. **Dashboard backend: Hermes `v0.23.1` PLUS patch `0005`** from
   [`docs/hermes-native/patches/`](docs/hermes-native/patches/) applied to the
   Hermes checkout, with `HERMES_DASHBOARD_NATIVE_BROWSER=1` in the
   dashboard's environment. **Stock, unpatched v0.23.1 is NOT sufficient** —
   without the opt-in browser API surface (one-use socket tickets, browser
   files, preferences, saved connections), the shell fails at boot. Patch
   `0005` applies cleanly to the `v0.23.1` release tag; restart the dashboard
   service after applying.
2. **Shell bundle: built from Hermes upstream commit
   `415fa335b4d98ecf00e29e88625bb478dc63fb67` with ALL SEVEN patches** in
   [`docs/hermes-native/patches/`](docs/hermes-native/patches/) applied
   (`git am` in filename order), using Node ≥ 26 and pnpm `12.15.0`. The
   seven patches do **not** apply to the `v0.23.1` release tag, so the shell
   cannot be built from the release. Publish the bundle with
   `scripts/publish-native-assets.sh` into the Hermes instance's
   `hermes_cli/web_dist/native-chat-assets/`.
3. **Newer Hermes versions** require re-reviewing the series for conflicts,
   re-running the test gates, and republishing the shell assets after every
   Hermes upgrade (an upgrade rebuilds `web_dist` and wipes the published
   assets).

Full procedure — apply, build, publish, test gates: see
[`docs/hermes-native/README.md`](docs/hermes-native/README.md).

### Meetings audio pipeline (optional)

Audio uploads need S3-compatible storage (`MEETING_S3_*`), a transcription
provider (`QWEN_FILETRANS_*` / `QWEN_ASR_API_KEY`), and a meeting LLM
(`MEETING_LLM_*`, OpenAI-compatible). By default, the meeting model formats notes
using the bundled templates. To use OpenCode formatter agents, set
`MEETING_FORMATTER=opencode` and install the agent definitions on the
OpenCode host as described in the [formatter guide](lib/meetingPipeline/opencode/README.md).
If OpenCode formatting fails, the meeting model uses the bundled template
and leaves entity updates empty.

Validated action items can create proposed task notes. A deadline such as
“early March” stays in the task text until there is a specific date to schedule.
Large uploads use chunked sessions. Transcription and note generation run in
separate workers.

### OpenCode frame (optional)

The frame derives its URL from the public WorkDash hostname: for example,
`dash.example.com` loads `https://code-dash.example.com`. This lets the same
image work across hosts without a build-time URL. Open WorkDash through a public
hostname with a dotted domain; a bare IP address, `localhost`, or a hostname
whose first label already starts with `code-` cannot produce a frame URL. The
OpenCode gateway must permit the WorkDash origin in its `frame-ancestors` policy
and support its iframe session cookie. If framing is blocked, use the direct
OpenCode hostname in a separate tab.

The meeting pipeline's `OPENCODE_SERVER_*` variables configure server-side
formatter agents and are independent of the browser iframe URL.

### Web terminal (optional)

The browser connects to the app, which issues short-lived signed leases. The
`terminal-gateway` sidecar verifies each lease and re-checks host authorization
before opening SSH. It mounts `${TERMINAL_KEYS_HOST_DIR:-./terminal-keys}`
read-only; put private keys there using names like `default_ed25519`, and do not
mount the key directory into the app.

1. Set `TERMINAL_ENABLED=true`, `TERMINAL_LEASE_SECRET` (generate with
   `openssl rand -hex 32`), `TERMINAL_LOCAL_IDENTITY`, and
   `TERMINAL_ADMIN_IDENTITIES` in `.env`. The admin list is comma-separated.
   Start the optional gateway with
   `COMPOSE_PROFILES=terminal docker compose up -d --build`; it is not started
   by the default profile.
2. Route `/api/terminal/ws` through your reverse proxy to
   `http://127.0.0.1:3016`, preserving WebSocket upgrades. The Compose port is
   loopback-only. Expose the dashboard only behind authenticated TLS access;
   WorkDash itself has no built-in authentication.
3. In **Settings → Terminal hosts**, create a host and click **Learn key**.
   Verify the returned SHA256 fingerprint independently on the target host,
   then pin it. Add the intended users to the host allow-list before connecting.

The SSH PTY opens at the fitted xterm viewport dimensions and follows later
resizes. If the browser output buffer backs up, the gateway pauses the SSH
channel and resumes it after the WebSocket drains; SSH output is not intentionally
dropped. During the reconnect grace window, SSH output remains paused until the
browser reattaches or the session expires.

Never disable host-key pin verification or expose the gateway directly to the
public internet. If the reverse proxy supplies a user identity header, configure
`TERMINAL_IDENTITY_HEADER` accordingly; include the authenticated identity in
the admin and host allow-lists.

### Chat voice (optional)

Voice input/output uses the `pipecat-voice` sidecar with Qwen realtime
ASR/TTS (`DASHSCOPE_API_KEY`, `VOICE_LEASE_SECRET`).

### External vault indexer (optional)

If you run a gbrain-style indexer over the same vault, set
`GBRAIN_SYNC_HOOK_URL` and every dashboard write-back will trigger a re-sync.
No-op when unset.

## Chat workspace

In **Chat → Hermes**, type `/` to browse the current profile’s skill and plugin
commands. Use `/skills [search]` and `/plugins [search]` to list commands.
Use `/mcp status [server]`, `/mcp tools <server>`, or `/mcp use <server> <request>`
to inspect and use configured MCP servers. Use `//` to send a literal leading slash.
Commands require an idle composer without staged files. During a reply, use
**Queue next**, **Steer current**, or **Stop**. Change models with the picker
or `/model <model ID> [--provider <provider>]`. A switch accepted during a
reply takes effect on the next turn. Check the transcript before resending an
uncertain submission.

The toolbar opens Sessions and Workspace, including Logs. The composer grows
with the draft and adapts to smaller screens. Vault Markdown paths in Hermes
replies open a preview. Exchange paths download files.

## Files

In Exchange, files and folders under `inbox/` and `outputs/` can be renamed or
moved to an existing directory. A move refuses to overwrite a destination.
Links to the old path may need updating. Exchange and Vault Browse offer
**Copy full path**, and file previews remember their width. The Docker image builds the helper
required for Exchange moves.

## Development

```sh
pnpm install
pnpm dev        # http://localhost:3000
pnpm test
pnpm lint
pnpm build
```

Node 22+, pnpm 10. Set the env vars from `.env.example` first (at minimum
`DATABASE_URL`, `VAULT_PATH`, `MEETING_S3_ENDPOINT`, `MEETING_S3_PUBLIC_BASE`,
`QWEN_FILETRANS_BASE_URL`).

CI uses Node from `.nvmrc` (22) and the pnpm version pinned by the
`packageManager` field in `package.json` (currently 10.33.0); it installs with
the frozen lockfile before lint, test, and build.

## Layout

| Path                              | Purpose                                                                                             |
| --------------------------------- | --------------------------------------------------------------------------------------------------- |
| `app/`                            | Next.js App Router pages + API route handlers                                                       |
| `components/`                     | React UI (shell, kanban, meetings, hermes, dingtalk, calendar)                                      |
| `lib/`                            | indexer, sync worker (frontmatter write-back), caldav, hermes client, meeting pipeline, cache layer |
| `services/dingtalk-bridge/`       | message collector/backfill CLI scripts (raw SQL)                                                    |
| `services/pipecat-voice/`         | Qwen realtime ASR/TTS sidecar                                                                       |
| `services/libreoffice-converter/` | document text extraction sidecar                                                                    |
| `prisma/`                         | schema + migrations (including the hand-written DingTalk chat tables)                               |
| `docs/architecture.md`            | indexer/sync/pipeline design notes                                                                  |

## Note

Meeting types, app name, and model tiers are user-specific and configurable:
see `MEETING_TYPES`, `APP_NAME`, and the `LLM_TIER_*` env vars.
