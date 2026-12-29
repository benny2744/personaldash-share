# Chat sidebar tracked activity

The task-status inventory is metadata about tracked turns, delegated work and terminal processes. Its session IDs are owners of those records, not newly created conversations. A last-known unknown outcome or delivery state does not prove that work is currently running, and incomplete coverage must not be relabeled successful.

The sidebar presents this diagnostic inventory in a native, keyboard-accessible **Tracked activity** disclosure, closed by default. The summary retains the session count and projection freshness/uncertainty. Expanding it reveals the per-session status labels in a bounded scroll area, without conversation-selection actions. Only actual recent/search sessions become selectable conversation rows. A source warning remains visible when the projection has no tracked rows.

The normal rows also consume the profile-scoped native live-session roster while connected: a positive turn is **Working**, and a positive child/process count is **Background work**. This ephemeral signal is separate from the persistent inventory and its coverage certificate. It is polled only while visible, refreshed on reconnect/focus/visibility, expires after 30 seconds without a successful poll, and is cleared on disconnect or unsupported RPC. Local events fence older roster replies, using the selected session's live-to-stored binding when their IDs differ; the selected terminal status takes precedence over roster positives. Missing rows and unsupported canonical, remote or compute activity are unknown, not proof of completion. No roster positives are persisted. This does not delete conversations, purge task records, stop background work, or alter certification or collector behavior.

## Verification

The existing three backend roster test files initially passed 8 tests. A metadata-only bare durable-key regression failed before the repair; the final canonical run passed 9 tests:

```sh
HERMES_PYTHON=/home/user/.hermes/installs/292e927a15e6b47c/test-environment/gen-913f2f6225e24618b6f7dd147371e4b2/venv/bin/python scripts/run_tests.sh tests/tui_gateway/test_subagent_roster.py tests/tui_gateway/test_subagent_roster_profiles.py tests/tui_gateway/test_profile_roster_reader_cache.py -v --file-retries 0
```

The targeted frontend nativeActivity, runStatusLifecycle, finalRepair, sessionReadiness and hermesRuntime node tests passed 74 tests; focused ESLint and diff checks passed. One Kimi k3.1-pro-highspeed review identified omitted metadata-only turns and live-ID/stored-ID event fencing; both were repaired and regression tested. The rendered sidebar test uses `renderToStaticMarkup` (SSR), not a mounted browser.

A prior standalone browser fixture exercised disclosure behavior with synthetic records, not leave-and-return restoration. Its selectable diagnostic rows have since been removed. Inactive conversation lights use only fresh roster positives (otherwise **Unknown**), never persisted task running rows. Selected chat running state comes from the live resume response and survives subsequent history hydration; delayed interruption cannot overwrite a newer live running or terminal state. Unknown owners remain diagnostic-only; missing or unsupported activity is not evidence of completion.

## Rollout, live acceptance and limits

The app was deployed from a clean archive of frontend code commit `697bee4526e6f2a68ea162515337509010276489`, as image `sha256:662fded020142f603cb5b5d7d45afd6aac3175467c955915471f1c65fded2664`. This later documentation-only follow-up is not in that immutable image and does not change its provenance. The app-only cutover took 31.82 seconds; runtime settings, mounts, networks and restart policy were preserved, and all 35 migrations and the schema matched the incumbent. Three compiled status API checks passed, including unconfigured/no rows. The retained rollback container `workdash-sidebar-rollback-697bee4526e6` is stopped with restart policy `no`; do not run it alongside the active app.

The initial routed-origin mounted-app Playwright journey passed 3/3: open `/chat`, navigate through Projects and Chat, then reload. It recorded three real roster requests/responses, zero page errors and zero model submissions. Each phase showed 50 conversation indicators as **Unknown**, the tracked disclosure present and collapsed, and no diagnostic buttons. This journey did not observe positive activity. An initial harness that blocked service workers failed in Serwist; the passing run used normal service workers and waited for the populated session list. The failed evidence is retained separately.

Backend commit `d3f1e0d504bfca47f49a8eeac33febdb0c4077f7` is installed: the two runtime file hashes were verified, independent systemd activation reached `backend_live_verified`, and both services restarted active. The live roster RPC and the three browser navigation checks passed. The backend commit is to remain local, not pushed to Nous upstream. The user authorized frontend source publication to the existing `master` branch; publication is not deployment and this documentation follow-up does not change the pinned app image.

Subsequent real DVal test chats on routed loopback `:3001` used four model prompts. A foreground sleep tool showed **Working** on selected and inactive rows, including after Projects → Chat and reselection. On completion the positive light cleared to **Last known Working · incomplete coverage**, not a success certificate. Terminal background work showed **Background work · 1 active** on selected and inactive rows and survived navigation. Independent OS-process correlation found the light positive while the new sleep process was alive and **Unknown** after it disappeared; exit reason and full requested duration were not verified. No page errors occurred; test chats were retained and existing chats were not modified.

The first combined test failed an immediate selected-background assertion against a pre-completion roster. A follow-up required a fresh post-completion roster with `turns=0` and `background>0` and passed; the neutral/last-known interval observed before the next successful poll was 4.882 seconds (polling nominally every 10 seconds). No product fix or timeout relaxation was made to pass. An earlier setup failed to find the new empty session row before submitting any prompt; that evidence is retained.

Safe evidence is under `/home/user/dev/workdash-sidebar-release/`: `build-result.json`, `deployment-result.json`, `journey-result.json`, `journey-serviceworker-blocked-result.json`, `backend-activation-result.json`, and `LIVE-STATUS-RESULT.md`, which indexes the positive, follow-up, process-correlation and setup receipts. Do not commit raw receipts, screenshots or private fixtures, or print private activation journals.

Public Cloudflare SSO, mobile, delegated/subagent lights, remote/compute runtime families, approval/input/error/interruption lights, full repository suites/lint and all-work-success certification were not verified. No database, configuration or certification changes were made; incomplete coverage remains uncertain. Underlying record deletion requires a separate, scoped decision and is not part of this repair.

## Shared chat grouping and current activity

The session list groups unique rows into pinned, today, yesterday, previous seven days and older. Observed active rows appear first in Today, after pins; server order is retained within each partition and search results keep server ranking. Activity uses current scoped status or fresh roster evidence, not cached session activity flags. Search and list responses are generation-scoped so older requests cannot replace a newer query or profile. The composer activity display uses only owned current-turn tool metadata and open child activity, excludes arguments and output, and hides uncertain or disconnected state. The existing task-status inventory and its coverage limits remain unchanged.

Each profile has an independently collapsible list with profile-scoped pins, search and new-chat actions. Selecting a row switches to its profile and opens that conversation. The search control opens the session search field; closing it or changing that section's active ownership clears its search and returns to recent sessions. The composer displays the selected profile.

During a session transition the composer is hidden until the resolved stored identity is known. A changed or unverified identity detaches staged files, while the previous text draft remains available when its session is reopened.
