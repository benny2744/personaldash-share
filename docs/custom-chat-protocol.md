# Custom chat gateway command contract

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
A manual selection can show a recent saved answer while the live session is being resolved. It is passive Markdown: links, images, and task inputs are not interactive, and raw HTML is skipped. Keep reading retains that view after loading; Jump to live returns to the reconciled transcript. A failed selection offers a retry for the selected chat. A manual resume may also show an inert, normalized cached transcript after the live and stored owner are verified. The cache owner version, profile and session must match; neither preview enters reducer history. Cache and session metadata reads overlap, while events, connection or ownership changes, errors and reconciliation discard the cached preview. A verified reconnect may show a scrollable, read-only in-memory history tail while reconciliation runs. Default and named profile entries require a verified profile catalog, an authenticated roster and identity-verified history. They are keyed by profile and stored session ID and bounded by least-recently-used eviction to eight entries, 50 text messages and 256 KiB per entry, without a short time expiry. The full passive tail appears before binding on a return visit and remains visible while a newer short answer is fetched. Entries live only for the mounted chat and are invalidated on denial, roster removal or deletion, including deletion from an inactive profile. The composer remains disabled until reconciliation completes and the owning draft is restored, and while a recent answer is retained.
Superseded switches cannot unlock a newer switch; editing resumes independently
of any subsequent prompt acknowledgement.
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
A failed current session switch restores its prior view and draft; a stale
failure cannot roll back a newer switch. A completed binding is retained if only
the sidebar refresh fails. Rendered browser and live backend acceptance are
separate from offline tests.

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

During a running turn the composer offers text-only **Queue next**, **Steer current**, and **Stop**. Enter queues; Shift+Enter inserts a newline, and composition and command-palette selection take precedence. Staged or processing files, active voice, prompts, offline or switching states and unsafe slash commands block busy input without consuming the draft or files. Stop interrupts the current turn and may discard backend-pending queued input; it does not disarm later-turn refresh tracking. The frozen 76e candidate passed the integrated real-Hermes core and busy/discovery browser checks. Measured performance was explicitly accepted by Alex. Production integration `dc607c8` is deployed; origin smoke did not exercise paid-model send, queue, steer or stop end to end. See `dev-log.md` for evidence and remaining limits.


### Internal guarded canonical history refresh

`history.canonical` accepts `{source: 'rest', complete: true, messages, liveSessionId, storedSessionId, expectedActiveTurnId}` only when the caller obtained a complete authoritative REST snapshot for those captured bindings. The reducer checks the bindings and turn again at dispatch time, refuses switches, running/streaming work and blocking prompts or unfinished tools, validates strictly increasing positive safe-integer row IDs and retains the existing canonical prefix unchanged. A rejected action returns the original state. An identity-covered accepted idle action replaces transcript and history-derived tools; a cache-only acceptance preserves observed live messages and tools without falsely sealing them. Both record their receipt; unrelated status, prompt, connection and usage fields remain intact. IDs and content must be genuine REST rows, never fabricated from gateway data. The hook connects this action to bounded idle REST fetching and caches only after an accepted matching receipt.

The optional `history.canonical` `commitToken` is a nonblank string supplied by the frontend caller. An accepted action records `canonicalRefreshReceipt` with the unchanged token and the current live session, stored session and expected active turn; an accepted action without a valid token sets it to null. A rejected action leaves the state and any previous receipt untouched. This is an internal frontend reducer commit acknowledgement, not a backend admission ID or a canonical message; the idle coordinator supplies it, but the hook verifies its receipt before caching.

The existing 2-second completion cache flush captures runtime, profile, profile and session generations, and live/stored session IDs when scheduled. Before writing it checks those against the current view and refuses an in-flight switch or missing captured session binding. It writes only a fully canonical, idle, unblocked current view with positive row IDs and no cache-only receipt, under the captured profile and stored ID; otherwise it skips the flush rather than overwrite a newer raw REST cache with a partial prefix. This guard is separate from the idle canonical coordinator.

After a terminal turn is hydrated, a late same-terminal `message.complete` body is ignored rather than creating a duplicate provisional row. A matching completion signals another authoritative refresh when eligible, without replaying user input; owner and binding guards apply before persisting real REST rows. Gateway events lack reliable wire turn identity, so a late A completion after B starts cannot safely be identified as A; this action does not solve that ambiguity. Normal resume `history.loaded` remains a separate full-reset operation.

RPC server errors remain `Error` instances with their existing message and explicitly expose server `code` and `data` (including `data.reason`) when supplied. Transport errors need not have either field; this does not classify errors or retry requests.


### Guarded busy input

`useHermesChat` exposes internal `queueMessage(text, context)`, `steerMessage(text, context)`, and generation-owned `busySubmitting`; the composer invokes these using actual attachment, voice and availability context. The hook stages a canonical-scope marker and refreshes when the owned session is eligible; an RPC failure does not itself clear the marker. `lib/hermes/busyInput.js` gates text-only input, captures submission ownership metadata, and makes at most one queue or steer RPC. An acknowledgement is not delivery, ordering, or a queue-count guarantee; ambiguous outcomes require checking the chat before sending again. It does not retry or reconcile canonical transcript state.


### Pure canonical REST snapshot helper

`fetchCanonicalRestSnapshot({ storedSessionId, profile, fetchMessages, isCurrent, limit, maxPages, maxRows })` reads oldest-first pages with explicit limit 500 and offsets. Only limit 500 is accepted; defaults cap the read at 100 pages and 50,000 rows. A short page proves the end under the current dashboard REST pagination and 1:1 projection contract. An exact full page at a cap remains incomplete. The helper validates stable session and owner, page metadata and ordered row IDs; an empty profile learns the owner from the first page. It returns raw messages only for a complete, current snapshot; invalid, incomplete, stale and error results contain no messages. A session-ID mismatch is not rebound. This helper does not update cache or UI, retry, or resume; the idle coordinator uses it in the chat flow.

### Idle canonical refresh coordinator
`createIdleCanonicalRefresh` reacts only to external signals and fetches a bounded, validated REST snapshot for an idle, still-owned marker and turn. It coalesces signals during a flight, invalidates stale or disposed flights, and emits a reducer action with a frontend-only commit token. The hook confirms the actual reducer receipt and current ownership before caching raw rows; it clears the marker only after a successful still-current write. It does not retry errors on its own or invoke input RPCs.

### Queue refresh and persistence limits

An accepted or uncertain Queue arms event-driven, owner-generation-scoped refreshes on subsequent completions; a later Steer or Stop does not disarm it. Tracking continues until the owner or generation boundary, on later genuine eligible completions or other explicit owned signals. The legacy gateway does not correlate queued input with turn IDs, so this is not an exact-delivery guarantee. Refreshes are bounded and do not poll or replay input. Explicit Queue and Steer refusals preserve the draft; accepted and unknown outcomes consume the submitted draft while preserving newer edits. Unknown outcomes require checking before resending.

A complete validated REST snapshot can receive a cache-only receipt when live messages or tools cannot be proven covered by backend IDs. Only raw REST rows enter that cache; observed live rows and tools remain visible until an explicit saved-history reopen and are not sealed or rebound by text matching. Persistence is best effort, not proof of durability; explicit reopening uses canonical stored history and may therefore lack never-persisted warnings or other live observations.


### Chat status indicators

The sidebar, current chat heading, composer strip and browser tab share a conservative presentation of the current owned session. A live terminal `message.complete` with explicit successful status observed for a turn can show **Turn complete**, not task completion; explicit errors and interruptions remain distinct. History and idle snapshots alone never establish success. On disconnect, uncertainty survives automatic reconnect, session binding, history loading and optimistic user input until fresh session information arrives; a connected unbound fresh chat is not uncertain. Starting a new turn or switching sessions clears the prior outcome; a manual switch does not carry the previous session's uncertainty. A connected fresh chat shows **Ready**; historical or unverified idle outcomes remain **Unknown**. The composer alone announces semantic status changes politely; working/compacting detail shows a bounded current tool name and local elapsed time, without arguments or output. Motion respects reduced-motion preferences. The tab uses the bounded current session title and semantic status only, and restores the previous title only while it still owns it.

Other sidebar sessions use fresh metadata-only `subagent.roster` positives, otherwise **Unknown**; persisted running rows never light inactive conversations. The selected chat restores `running` from live resume and preserves it through post-bind history hydration. The PostgreSQL projection remains a separate, collapsed diagnostic inventory, with no conversation-selection actions or record deletion. A gateway-side opt-in journal and bridge capture tracked turn, delegation, process and pending-input transitions; the read API never waits for a gateway connection or resumes sessions. Current matching is exact stored-session ID within a server-authorized deployment/profile partition; compression aliases and unified-runtime/compute-host coverage are not yet reconciled. Old-store terminal outcomes remain in diagnostics with `historical: true`; current-store records take precedence and old active records are fenced out.

Collector freshness and producer health are separate. Cached snapshots are explicitly stale until reconciled; unavailable/dead/stale/mixed producer evidence remains uncertain, and a live browser socket cannot make a stale source fresh. The source/profile cache identity comes from the server-rendered allowlist, not a previous browser cache index. The API reports truncation above500visible records, prioritizing active records; the sidebar includes all returned active owners plus up to10recent completed owners. All persisted indicators currently retain an **incomplete coverage** qualifier: no all-active-task inventory or overall **All tracked work finished** certification is claimed. Execution completion is separate from result delivery; killed work is stopped/interrupted, errors and stalls are failures, and dropped delivery remains explicit. The gateway does not supply reliable per-turn wire identity for all late live events; existing session guards cannot distinguish an earlier turn's completion after a newer turn begins.

### Reconnect and visible history

**CHAT-01.** After reconnect, scope replay to the current session and profile. Keep recovered child work visible even when its parent turn or tool is unknown. Preserve the distinction between transient roster activity and durable transcript rows through grouping and display. Verify both the state transition and what the transcript consumer receives. Only confirmed canonical history belongs in the persistent history cache.

### Startup recovery

The chat retries bootstrap and gateway connection failures with capped reconnect backoff, including failures before a socket exists. Bootstrap requests abort after 10 seconds. A successful initial retry runs the normal profile and sidebar initialization; profile switches and unmounts invalidate the old connection attempt and retry timer. Session ownership and readiness checks still govern composer availability.

Startup reconnects coalesce a retry that fires while initialization or session resume is still in flight; the retry is discarded after recovery or profile cleanup. Automatic recent-session reopening yields to an explicit session selection or creation made during either list refresh.

### Screenshot turns and session preferences

Pasted PNG, JPEG and WebP screenshots are staged with the draft. If a turn contains a pasted image, all images in that turn are encoded together and sent once with `prompt.submit_images`; the gateway must acknowledge `streaming`. Unsupported gateways and definite pre-turn rejections, including image RPC codes 4009, 4121, 5027, 4017 and 4018, preserve the editable draft and attachments. Missing or ambiguous acknowledgements, and failures after observed turn activity (including tool completion), retain the submitted evidence and consume the submitted draft and attachments to avoid duplicate sends. Check the conversation before manually retrying an unknown outcome. No failure falls back to staged image delivery or retries automatically. A turn without pasted images retains the existing picker and `image.attach_bytes` behavior. Mixed turns reject unsupported or oversized images before sending; pasted image selection errors must be dismissed before sending. Image bytes are limited to 10 MiB per turn on the turn-bound path. Session/profile changes invalidate attachment ownership; completion of an old operation cannot restage files in the new composer.

A rejected auto-created turn moves its unchanged new-chat draft to the created session; later edits remain separate. Pending sends, queues, and steers retain ownership across a reconnect to the same logical session and settle after the binding is confirmed. Profile changes, deletion, and different sessions invalidate that ownership.

After a successful deletion, the owning profile's draft and cached transcript are cleared, pending opens and older roster responses are fenced, and a deleted switch origin cannot be restored. Confirmed deletion also invalidates matching captured rollback snapshots, including pending creates and superseded switches, and notifies every mounted list for that exact profile to discard older requests and remove the row. A failed deletion leaves the existing chat and draft intact. A subsequently created session can use the same ID. Authorization denial is scoped to the exact profile key: the launch profile and a named profile called `default` are distinct, and denial fences their respective pending list and history work independently.

A new chat uses the selected profile's model and reasoning defaults unless the user explicitly chooses an override. Optional reasoning changes on a bound idle session use `config.set` and update the displayed value only when the gateway acknowledges the same key and value for the still-owned session. Unsupported or unreported reasoning remains unavailable. Synthetic tests exercise these contracts; they do not establish gateway support.

Draft consumption is scoped to the originating profile, session and draft revision. In-memory draft ownership remains authoritative when browser storage is stale or unavailable. Late completions of known earlier tools cannot count as evidence for a new submission. Unknown submission outcomes leave the visible conversation evidence in place, release the provisional busy state, and require inspection before retrying. Paste errors have their own dismissible warning and continue to block send, queue and steer while later file operations finish.

On same-session reconnect, observed rows and tools are retained by their existing IDs, including events received while history is loading. Saved messages and uncorrelated provisional observations are shown separately as unverified earlier activity; matching captions or assistant prefixes do not establish identity. Repeated refreshes retain one copy of each observation and only authoritative REST rows are cached. The gateway does not provide a reliable correlation between these observations and saved rows, so the user should inspect the conversation before retrying. A verified live-ID rotation updates event routing while each in-flight RPC keeps its original destination. Switching to another session or profile does not carry these observations. Known older tools may complete on their original turn without serving as evidence for a new submission. Drafts are stored per profile and session, and a newly created session consumes the originating new-chat draft on acceptance or an unknown outcome while preserving later edits.

A resumed session retains the previous composer only when the stored owner is verified as the same session. Verification accepts an explicit nonconflicting stored ID with no conflicting profile evidence, or the cold resume contract: a live ID and matching explicit `session_key` and `resumed` target, with no conflicting known owner or profile. A different or unverified identity detaches staged attachments; the origin text draft remains under its original profile and session. If identity is missing or conflicting, retry opening the session or start a new chat. Files are held only in memory and must be reattached after detachment. Transcript cache entries carry a profile and stored-session owner; older entries and aliases without matching ownership are ignored and fetched again. Session lists are fetched from the service rather than restored from disk. The launch default and a named `default` profile use distinct encoded cache namespaces; ambiguous older namespaces are treated as misses.

During resume, hydration is fenced by the active profile, verified stored owner, transition, connection lifecycle and a local event watermark. A bounded pre-bind buffer retains at most 128 observations, with terminal observations prioritized; accepted post-bind events stay in the reducer projection without rerunning gateway side effects. If the limit is exceeded, the client makes at most one additional full canonical fetch and displays a recovery notice even if that fetch fails. The notice and unverified observations are separate from the normal transcript and cannot be replayed. A newer session or connection invalidates the pending hydration. This does not establish identity between live output and saved rows.

Create responses require explicit nonconflicting live and stored IDs. Resume requires an explicit live ID and either a nonconflicting stored ID or the cold resume pair described above; a live or requested ID alone is not a stored-owner fallback. Once a resume RPC has been issued, a failed or interrupted binding detaches the view and blocks submission until a verified bind or clean creation. A close during the earlier descendant lookup retains the last verified retry target. Session-mutating events require a top-level `session_id`: the gateway client passes the event's `frame.params` through unchanged. Unscoped events are discarded because they cannot be attributed safely. Pre-bind overflow also prioritizes tool starts as well as completions, within the same bounded buffer. Compatibility with gateways that omit these identities requires separate verification.

An explicit creation from an existing session starts with an empty draft; it does not inherit a hidden new-chat draft. Creation from the new-chat view hands off its draft, and acknowledgements consume only the submitted revision so later edits remain owned by their session.

Transcript REST responses are consumed only when the envelope identifies the requested stored session and a nonempty serving profile. A named profile must match; the default profile accepts the returned serving name, which must remain stable across all pages, probes, fallback reads and any overflow refetch in the same hydration. Message rows may belong to compression ancestors, so row session IDs do not establish ownership. Missing or conflicting envelope identity fails closed and cannot trigger cache or RPC fallback; ordinary transport failures may still use the already scoped cache or the projection from a verified resume binding.

A current 401 or 403 from session history or its roster invalidates cached history and the active composer for that profile, including the default profile. A retry must retrieve fresh, identity-verified history before cached content or sending is enabled again. Late responses from superseded requests cannot revoke a newer view.

Authorization state uses the exact runtime profile key: the launch profile uses the empty key, while a distinct profile named `default` uses `default`. The profile catalog maps its `isDefault` row to the launch key, including when that row is named `default`.
