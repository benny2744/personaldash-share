# Persistent Hermes task status

## Architecture and truthful scope

An explicitly configured, metadata-only Hermes journal and canonical inventory feed the optional status bridge. The bridge maintains a PostgreSQL read model; the profile-scoped GET endpoint and browser cache/polling can render status before the interactive gateway connects and after work continued with the browser closed.

Execution outcome, result delivery, pending input, producer identity, collector freshness and inventory coverage are independent. Idle transport, silence and a completed assistant turn never prove all finite work is finished. Certificates expire after 30 seconds and cannot precede the applied event cursor. A newer locally observed turn fences an older certificate until its exact producer run ID is projected. Local failure/interruption and input waits retain priority. Compression aliases do not merge forks or delegated sessions.

Positive completion is currently supported only for instrumented **local legacy-TUI tracked sessions**. Native admissions, remote/compute continuations, ambiguous legacy ownership and unproven notification consumers remain uncertified or pending/unknown. Explicit terminal-ID service classification is display-only: services remain visible, and unclassified work remains finite and blocking.

## Backend and API contracts

- Explicit profile-home opt-in; new journals use schema version 3. Existing journals are not silently migrated.
- Terminal execution and result delivery settle separately. A notified process exit remains pending until native full-result consumption or monitored continuation admission. Legacy native receipts remain retrievable even when newer provenance metadata is absent; their delivery evidence remains conservative.
- Server `HERMES_STATUS_PARTITIONS` contains public `{source, profile, uiProfile}` identities only. Filesystem paths and credentials are not sent to the browser.
- GET `/api/hermes/task-status?profile=<uiProfile>` accepts only a configured partition and returns `Cache-Control: no-store`. Deployment authentication remains authoritative; there is no write endpoint.
- Cached status is stale until refreshed. Missing, corrupt, capped, dirty or unsupported evidence cannot grant completion. The API limits its visible inventory to 500 rows and reports truncation.

The executable operator/configuration contract is [the bridge README](../services/hermes-status-bridge/README.md).

## Verification and limitations

The reviewed development gate passed 32 direct isolated backend checks, 105 frontend regressions, 14 real PostgreSQL/API status tests with no skips, and 9 mounted desktop/mobile checks with no page errors. Suites overlap and must not be added together. Actual producer/process calls covered child work, pending delegated and terminal results, closed-browser completion, visible services, producer death, restart recovery, profile isolation, legacy result loading and run correlation. Scoped independent reviews closed the reported defects.

The backend checks were sanitized direct checks, not full canonical CI. No paid model call or mounted interactive-local-WebSocket conversation is claimed by that development gate. Unsupported runtime-family coverage remains an explicit limitation, not a configurable success override.

## Production rollout and rollback

The authorization recorded here applied to the November 2026 rollout. Obtain current authorization for each subsequent production change. Prepare a pinned application image and backend branch, preserve incumbent environment/mount/network settings and unrelated source changes, back up relevant state privately, and validate the four additive status migrations before maintenance. Apply migrations through the normal tracked migration entrypoint; do not repair or fabricate migration history.

Fence admissions before any runtime replacement, drain already admitted work, and retain the incumbent application and backend-file checkpoint for rollback. Initialize only the explicitly selected profile journals and install a bridge with explicit home/profile/source mappings. Keep credentials in restricted operator inputs, never source control or command arguments.

Read back the running image, source revisions, migrated schema and bridge/API health before reopening. A rollback restores application/backend code and owned runtime configuration while retaining the authoritative database; do not restore an older database merely to roll back this additive feature. Record actual cutover and smoke results separately after execution. Branch commits are not remote publication, and a deployed feature branch does not advance the default source branch.

### Recorded rollout and source follow-up (2026-11-18)

The sanitized operator record at `/home/user/dev/workdash-task-status-release/RELEASE-RESULT.md` reports the completed app-only cutover: application revision `19698e38b2a2e831ffc957008e8943776d141d99`, image `sha256:2b6afc9f9ff26fe95f1536e86629f5f8303986f7846fb4578c9924fa973786b1`, and 22.52 seconds of maintenance. Four additive migrations were applied without repairing historical migration rows. Backend revision `b11b949c84280d185ca74f460368f3f3992f5001` and collectors for the default and D-Val profiles were verified separately. These are recorded rollout results, not a new live inspection by the documentation follow-up.

Routed status API and hydrated-browser checks passed independently of interactive agent WebSockets. Both projections reported uncertain coverage/producer health; fresh collectors did not upgrade them to complete. Authenticated public Cloudflare SSO and a paid interactive conversation were not exercised. The operator also recorded gateway restart cycling; this follow-up neither diagnoses nor changes that service.

The original application commit exists on `feat/persistent-task-status`. The user subsequently resolved the source-target mismatch by explicitly selecting the existing default branch **`master`** rather than creating `main`, and authorized committing, merging and pushing the status/recovery branch. Source promotion is separate from production activation; it does not rebuild or restart the running app. Do not build from an older checkout merely because it is on the default branch.

### Superseding startup-recovery deployment (2026-11-18)

The current application image is `sha256:9330c042aa692b530134abbabf0f1eb771ff71db6860035ff7887ff7bbdcc41e`. It contains the status release plus the reviewed startup-recovery patch `a9c7d70bbdfe814760df68bef4c3b63462ad75cdf77cbf5f4db12d81718ee271` over source base `a7f675a3c3cce50be6d18f746e67dc4bbec31c2f`; the base commit alone does **not** contain that repair. The image was built from a clean archive with ten frozen source/test/documentation paths overlaid before the repair was committed. Publication does not retroactively change these immutable image labels or its build provenance.

The app-only switch took 22.73 seconds, preserved environment/mounts/networks, and retained the previous image stopped with automatic restart disabled for rollback. Compiled configured/unconfigured API and page-partition checks passed. A live routed-browser check then injected exactly one client-local bootstrap503: the deployed frontend retried, opened a real WebSocket and restored editing. No model message, new migration or status-certification expansion was involved. The separate gateway policy/login repair is complete and user-confirmed; see the latest `dev-log.md` entry. Earlier uncertain-coverage and unsupported-runtime limits still apply.
