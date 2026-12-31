# Custom chat gateway command contract

The chat workspace uses `hooks/useChat.js` and `lib/hermes/chat/`.

Source inspection of Hermes runtime `69a6ac4d5f` (not a live capability probe):
`hermes_cli/web_server.py` mounts `web_routers/chat_ws.py` at `/api/ws`;
that route calls `tui_gateway.ws.handle_ws`. Its request dispatcher uses the
session authority when attached, otherwise the legacy dispatcher; selected
unknown authority methods may fall back to legacy subject to its policy. The
same method name therefore does not guarantee identical availability or effects
across modes.

| Method | Request | Notes |
| --- | --- | --- |
| `commands.catalog` | optional `session_id`, `profile` | Catalog is scope-sensitive. Discovery is not authorization. |
| `command.resolve` | `name`, optional `profile` | Legacy registry lookup; authority fallback may be unavailable. |
| `command.dispatch` | `session_id`, `name`, `arg`, optional `profile` | Authority parses these fields; legacy can return exec, alias, plugin, send, skill or prefill directives. Do not blindly execute discovered commands. |
| `slash.exec` | `session_id`, `command` | Result may include a warning or a typed directive; a warning can indicate refused side effects. |
| `mcp.servers.status` | optional `profile` | Returns cached runtime status for configured servers in the profile. |
| `mcp.servers.test` | `name`, optional `profile` | Connects to the named configured server and returns advertised tools or an error. |
| `subagent.roster` | optional `profile` | Native live-session registry only. Returns `sessions` rows with `session_id`, nonnegative `subagents`, `background`, and optional `turns` counts. Missing `turns` means zero for older implementations. Unsupported methods do not imply inactivity. |

The deployed Hermes gateway at `f8fecb85b7` returned both the command catalog and MCP status in an authenticated read-only probe.
In WorkDash chat, typing `/` prioritizes the active profile’s plugins, skills,
and MCP. `/skills [search]` and `/plugins [search]` search command names and
descriptions. Invoke an entry as `/<name> [request]`. The custom client
rechecks the bound session catalog before dispatch. Plugin output appears
in the composer. Skills submit the expanded instructions as a normal turn
and show the invocation in the user bubble. User-defined quick commands and
names shadowed by them are excluded.

`/mcp [status] [server]` reads the profile's cached server status.
`/mcp tools <server>` probes a configured server and lists its advertised
tools. `/mcp use <server> <request>` starts a chat turn asking Hermes to
use that server. Tool execution follows the session’s normal permissions
and tool trace. Existing local shortcuts remain available when typed.
Local commands remain available if discovery fails. Scope changes, reconnects, and gateway skill or command-catalog change events refresh the catalog.
Unknown slash inputs are rejected; `//` sends a literal leading slash. Commands
with staged attachments are rejected without consuming them. Definite pre-turn
rejections retain attachments in the same view, including after automatic session
creation; uncertain outcomes retain the submitted evidence instead.
If a session or profile switch supersedes an in-flight submission, its files are
not moved to the new view; reattach them if needed. Notices are local,
not transcript rows. The status strip shows available connection, session,
submission, attachment, waiting and tool information without estimating progress.
A selected chat shows a saved copy or a light preview while Hermes confirms it,
and is read-only until then (see [Saved history](#saved-history-before-verification)).
Work events update a local last-progress timestamp; usage ticks and heartbeats do
not. Elapsed time is local, and 30 seconds of silence is informational, not a
failure. `status.update` kinds `compacting`/`compressing` activate compaction
even while idle; `compacted`/`ready` clear it. History reloads, disconnects,
interruptions and terminal events discard transient status. Announcements omit
the ticking clock and are throttled. Unknown server requests must remain unclaimed; live/provisional rows
must not be written as canonical transcript cache rows.

## Model switching

The picker and `/model <model ID> [--provider <provider>]` use a session-scoped
`config.set` request. When Hermes returns `confirm_required`, the composer
keeps the current model and waits for a decision. Confirming retries the same
request with `confirm_expensive_model: true`. Cancelling or leaving the chat
discards the pending decision. An unsent message stays in the draft.

The picker distinguishes models by both ID and provider. A deferred switch is
labeled as queued until the next turn. If Hermes drops the queued pick, the
composer shows the gateway's warning. Fresh chats still pass the selected
model and provider into `session.create` when the gateway accepts the pair.

## Session rename and failed switches

Rename obtains an authenticated, profile-scoped mutation snapshot and PATCHes
with its revision, generation and a request UUID. Missing or malformed snapshots
fail closed. A possibly committed write keeps its identity for a later explicit
retry of the same principal, profile, session and payload; explicit rejection is
surfaced without automatic retry. This does not bypass the backend owner guard.
Selecting another chat replaces the open chat object, so a failed open does not
restore a prior chat over a newer selection. The failed chat can be retried
explicitly without replaying a message or mutation. Sidebar refresh failures do
not undo a successful binding.

## Work and usage presentation

Existing work disclosures display only validated gateway progress or bounded messages;
progress is optional and a tool start/finish is not evidence of a percentage.
The session panel labels a gateway snapshot latest only after an accepted usage
receipt for the current open connection and turn; it is last-known when idle,
disconnected, or awaiting a new receipt after reconnect or a new turn. Opening a
connection alone cannot refresh it. Same-session rename preserves the snapshot;
session/profile changes clear it. The local receipt time is browser receipt time,
not server work time or proof of progress. Merged token totals retain the saved
plus post-resume delta accounting. Presentation accepts finite nonnegative numbers
and unpadded decimal numeric strings (including zero); booleans, blank strings,
arrays, objects, negative and non-finite values are unavailable. Missing context
limits, percentages, and counters are unavailable rather than measured zero;
percentages above 100 are unavailable. These are presentation semantics, not
additional backend telemetry or polling.

Tool output is rendered as inert React text: strings remain strings and structured
JSON results or errors are formatted as text, never executable HTML or links.
Zero and false are valid output; empty strings are treated as absent and fall
back to the next available result or summary. Errors take display priority.
Collapsed summaries are bounded; expanded output starts at 1,200 characters
and offers Show all. Name-only `tool.generating` events describe argument
generation, not an identified call, and do not create a tool row. Actual starts
and completions retain their gateway call IDs; unidentified unfinished calls
are not presumed successful. Numeric inputs are validated independently in live,
saved, and baseline sources before the established accounting formula is applied.


The composer is bounded by its available chat-column height. Status, notices,
command results, staged files and slash suggestions share a scrollable auxiliary
region when space is tight; the draft and action toolbar remain outside it.
Manual draft resizing is constrained by that available space. Responsive real-browser checks passed in the frozen 76e lab candidate;
Alex accepted the measured performance tradeoff. Production integration `dc607c8` was deployed and origin-smoke verified on 2026-11-17; see the release evidence and limitations in `dev-log.md` below. The lab-only WIP report is not part of this production checkout.

## Busy input

During a running turn the composer offers text-only **Queue next**, **Steer
current**, and **Stop**. Enter queues; Shift+Enter inserts a newline. Composition
and command-palette selection take precedence. Staged or processing files,
active voice, prompts, offline or switching states and unsafe slash commands
block busy input without consuming the draft or files.

`eligibleBusyInput` (`lib/hermes/busyInput.js`) checks the actual composer
context; `useChat` checks the open chat again before issuing one RPC. Queue uses
`prompt.submit` with `queued: true`; steer uses `session.steer`. Explicit
refusals leave the draft intact. An accepted or ambiguous result consumes only
the unchanged draft that was submitted. An acknowledgement is not proof of
delivery or of order. Stop interrupts the current turn; the gateway can discard
its pending input. There is no automatic resend.

RPC server errors remain `Error` instances with their existing message and
expose the server `code` and `data` when supplied. This does not classify errors
or retry requests.

### Edit and regenerate

Editing one of your messages, or regenerating the latest answer, replaces Hermes history from that message on. Both are off until the server environment sets `HERMES_CHAT_HISTORY_REWRITE=1`. Without it the bootstrap response reports `historyRewrite: false`, the controls are hidden, and the runtime refuses any `prompt.submit` that carries a `truncate_*` or `confirm_*` field.

Turn it on only after checking your gateway with a disposable chat: edit an earlier message and confirm that the stored history is cut at that message, with nothing appended after the old turns. A gateway may ignore fields it does not know and run the text as a new turn. Some Hermes session modes refuse the fields instead, which leaves history unchanged and shows the refusal.

Both use `prompt.submit` with `truncate_before_row_id` set to your message's stored row ID and `confirm_truncate`. `confirm_deep_truncate` is added when later exchanges are dropped and `confirm_empty_truncate` when the first message is replaced. A send's receipt supplies `user_row_id`; history supplies it after a reload. **Edit message** is offered on your messages and **Regenerate answer** on the latest answer only.

Both are hidden while Hermes is working or the chat is not bound, for rows without a stored ID, and for messages that carried an image, which a text resend would drop. A message that Hermes stored in a different form from what you typed (a skill command or attached files) can be regenerated but not edited until the chat is reopened. The editor leaves the composer draft alone. When later exchanges would be dropped, a second tap is required; the warning states how many and that completed files and actions are not undone.

Hermes may only warn about deep cuts, so the client is the gate. Before submitting, it refuses in these cases and reloads where it can:

- Compression has continued the chat under a new session ID.
- The target is gone from stored history.
- A later message of yours is stored but not on screen, for example after another device continued the chat. This is judged by position in history, not by row ID.

If Hermes cannot be asked, nothing is submitted. Rows are removed only after Hermes accepts. A refusal changes nothing and keeps the edited text. A lost or unreadable reply reloads stored history and is never resent. After a replacement or an unknown result, the chat's memory and IndexedDB transcript copies are discarded. Artifacts and to-dos from replaced turns stay in the workspace panel.

### Chat status indicators

The sidebar, current chat heading, composer strip and browser tab share a conservative presentation of the current owned session. A live terminal `message.complete` with explicit successful status observed for a turn can show **Turn complete**, not task completion; explicit errors and interruptions remain distinct. History and idle snapshots alone never establish success. On disconnect, uncertainty survives automatic reconnect, session binding, history loading and optimistic user input until fresh session information arrives; a connected unbound fresh chat is not uncertain. Starting a new turn or switching sessions clears the prior outcome; a manual switch does not carry the previous session's uncertainty. A connected fresh chat shows **Ready**; historical or unverified idle outcomes remain **Unknown**. The composer alone announces semantic status changes politely; working/compacting detail shows a bounded current tool name and local elapsed time, without arguments or output. Motion respects reduced-motion preferences. The tab uses the bounded current session title and semantic status only, and restores the previous title only while it still owns it.

Other sidebar sessions use fresh metadata-only `subagent.roster` positives, otherwise **Unknown**; persisted running rows never light inactive conversations. The selected chat restores `running` from live resume and preserves it through post-bind history hydration. The PostgreSQL projection remains a separate, collapsed diagnostic inventory, with no conversation-selection actions or record deletion. A gateway-side opt-in journal and bridge capture tracked turn, delegation, process and pending-input transitions; the read API never waits for a gateway connection or resumes sessions. Current matching is exact stored-session ID within a server-authorized deployment/profile partition; compression aliases and unified-runtime/compute-host coverage are not yet reconciled. Old-store terminal outcomes remain in diagnostics with `historical: true`; current-store records take precedence and old active records are fenced out.

Collector freshness and producer health are separate. Cached snapshots are explicitly stale until reconciled; unavailable/dead/stale/mixed producer evidence remains uncertain, and a live browser socket cannot make a stale source fresh. The source/profile cache identity comes from the server-rendered allowlist, not a previous browser cache index. The API reports truncation above500visible records, prioritizing active records; the sidebar includes all returned active owners plus up to10recent completed owners. All persisted indicators currently retain an **incomplete coverage** qualifier: no all-active-task inventory or overall **All tracked work finished** certification is claimed. Execution completion is separate from result delivery; killed work is stopped/interrupted, errors and stalls are failures, and dropped delivery remains explicit. The gateway does not supply reliable per-turn wire identity for all late live events; existing session guards cannot distinguish an earlier turn's completion after a newer turn begins.

### Reconnect and visible history

**CHAT-01.** After reconnect, scope replay to the current session and profile. Keep recovered child work visible even when its parent turn or tool is unknown. Preserve the distinction between transient roster activity and durable transcript rows through grouping and display. Verify both the state transition and what the transcript consumer receives. Only confirmed canonical history belongs in the persistent history cache.

One chat object owns the selected profile, stored session ID, live binding and
timeline. Selecting a different chat disposes that object; late reads, retries
and events cannot change its successor. `resolveResumeTarget` checks
continuation candidates before `session.resume` attaches with messages omitted.
A binding requires a live ID and a consistent stored ID, or matching
`session_key` and `resumed` fields when no stored ID is supplied. Profile names
in the reply must match the selected profile. REST history pages must name the
stored owner and a serving profile; a named profile must match, and every page
must agree. Message rows may belong to compression ancestors and row IDs need
not increase across those boundaries. Identity and continuity are never
inferred from message text.

`sync()` is the one catch-up path for opening, reconnecting, gaps, new or
finished turns and uncertain writes. It replays `session.events.since` after the
last sequence seen for the live binding. Duplicate events are ignored, events
that arrive during replay are held, and a new log epoch or truncated replay
restarts from the start of the log. If the gateway has no event log, the client
uses REST history and the resume snapshot. User input is never replayed. A
terminal receipt's `persisted_turn` supplies the stored row IDs that replace the
corresponding live output. If Hermes reports idle after a restart but did not
save an acknowledged message, the client marks its outcome unknown. Voice reads
the saved answer to its own submission, not the latest assistant message.

Subagent details are recovered with `subagent.list` for the bound live ID.
Replay or roster data can show work without a known parent; neither is written
into the durable history cache. Live artifacts and to-dos survive a reconnect of
the same chat but are not restored from a saved copy after a reload. Unknown
server requests remain unclaimed.

### Saved history before verification

A memory or IndexedDB copy for the same profile can appear immediately, labelled
**Saved history · checking for updates**. Without one, the client can show a
light preview while it fetches the latest 32 rows. Older rows are then loaded,
up to 500 displayed rows. Copies contain REST rows, never partial streams. The
last ten copies are kept in memory, and recent inactive chats can be fetched
ahead once the open chat has settled. Older entries without a matching profile
and session owner are ignored. The launch profile and a named `default` profile
use distinct cache namespaces.

A reconnect keeps the current transcript on screen while the client catches up.
The message box stays usable, but sending waits for a verified binding and a
completed catch-up. A 401 or 403 from history, the session list or bootstrap
deletes that profile's copies, forgets its last chat and disables its composer
until a chat is reopened and its history is read back. Other profiles are not
affected. Offline copies remain readable until the server next refuses a
request.

### Reopening after a reload

The last chat is remembered per profile once it has been opened, or once the
first message of a new chat is accepted. **New chat** forgets it. Before
resuming a remembered ID the client checks that it still exists; a 404 forgets
it instead of creating an empty session. Reopening does not wait for the session
list, and a manual selection wins over it. A browser `online` event reconnects
the socket without reloading the page.

### Startup recovery

The chat retries bootstrap and gateway connection failures with capped reconnect backoff, including failures before a socket exists. Bootstrap requests abort after 10 seconds. A successful initial retry runs the normal profile and sidebar initialization; profile switches and unmounts invalidate the old connection attempt and retry timer. Session ownership and readiness checks still govern composer availability.

### Screenshot turns and session preferences

Pasted PNG, JPEG and WebP screenshots are staged with the draft. If a turn
contains a pasted image, all images in that turn are encoded together and sent
once with `prompt.submit_images`; the gateway must acknowledge `streaming`.
Unsupported gateways and definite pre-turn rejections, including image RPC codes
4009, 4121, 5027, 4017 and 4018, keep the draft and attachments editable. A
missing or ambiguous acknowledgement consumes them and asks the user to check
the conversation before retrying. There is no fallback to staged delivery and no
automatic retry. A turn without pasted images uses `image.attach_bytes` for
picked images and then `prompt.submit`; it is refused if the live session
changes in between. Mixed turns reject unsupported or oversized images before
sending. Pasted image selection errors must be dismissed before sending. Image
bytes are limited to 10 MiB per turn on the turn-bound path.

Drafts are stored per profile and session ID, and a new chat's draft moves to the
session created for it. Files are held only in memory. Switching chats detaches
them with a notice, and completion of an older operation cannot restage files in
the new composer. Deleting a chat removes its draft and cached history and drops
list responses and prefetches that were already in flight.

A new chat uses the selected profile's model and reasoning defaults unless the user explicitly chooses an override. Optional reasoning changes on a bound idle session use `config.set` and update the displayed value only when the gateway acknowledges the same key and value for the still-owned session. Unsupported or unreported reasoning remains unavailable. Synthetic tests exercise these contracts; they do not establish gateway support.
