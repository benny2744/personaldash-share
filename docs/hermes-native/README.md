# Hermes native chat patches

`/chat-native` mounts the Hermes desktop chat shell in the browser. The shell
does not know about WorkDash. These seven patches, applied on top of a
known Hermes commit, add file links and tier rows, hosted authentication, the
opt-in browser API surface, and the production compatibility fixes.

|          |                                                                           |
| -------- | ------------------------------------------------------------------------- |
| Upstream | `https://github.com/NousResearch/hermes-agent`                            |
| Base     | `415fa335b4d98ecf00e29e88625bb478dc63fb67` (`Merge pull request #154540`) |
| Result   | `b8c40194364748061f52475249d11b7989a816c8`                                |

Apply them in filename order. The full series was replayed with `git am` on
that base and the resulting tree matches the tested Hermes checkout (`982`
insertions, `68` deletions, 30 files). Patches `0004`–`0007` were authored
later against the same base for the production cutover (see the production
apply section below).

## Minimum Hermes version (compatibility floor)

Native Chat does not work against an arbitrary Hermes install. The tested
floor is:

- **Dashboard backend: Hermes `v0.23.1` PLUS patch `0005` and
  `HERMES_DASHBOARD_NATIVE_BROWSER=1`.** Stock v0.23.1 is NOT sufficient:
  without the patch, the dashboard surface refuses the browser contracts the
  shell needs (one-use socket tickets, browser files, UI preferences, saved
  connections) and the mount fails at boot. Patch `0005` applies cleanly to
  stock `v0.23.1` — every pre-image blob hash in the patch matches the clean
  `v0.23.1` tag — so it can be applied to the release as-is (this is exactly
  what the production runtime runs: `v0.23.1` local `69a6ac4d5fc4` + patch
  `0005`). After applying, restart the dashboard service so the surface
  policy takes effect.
- **Shell bundle: built from upstream commit
  `415fa335b4d98ecf00e29e88625bb478dc63fb67` with ALL SEVEN patches applied**
  (this series), using Node ≥ 26 and the `pm/lock.json`-pinned pnpm
  `12.15.0`. The seven patches do not apply to `v0.23.1` — the desktop
  sources they touch changed between the release and the pinned base — so the
  shell cannot be built from the release tag.
- **Newer Hermes versions**: re-review the series for conflicts, re-apply any
  drifted patch, re-run the shell/backend test gates, and REPUBLISH the shell
  assets (`scripts/publish-native-assets.sh`) — a Hermes upgrade rebuilds
  `web_dist` and wipes `native-chat-assets/`.

## What each patch does

1. `0001-feat-desktop-connect-file-adapters-and-tier-rows-in-.patch`
   `mountHermesChat` accepts `adapters` and `modelTiers`. File links resolve
   only for a session whose gateway owner is known. A `tier:*` picker row is
   mapped back to the real provider and model before the native switch runs.
   A new draft can seed from the fast tier. Adds `vite.native-chat.config.ts`.
2. `0002-fix-desktop-keep-unmapped-native-file-paths-as-text.patch`
   A file path the host adapter does not map renders as text. The desktop
   preview card is not used in the hosted shell, because that card cannot
   open a local file from a browser.
3. `0003-fix-desktop-link-a-mapped-path-written-as-inline-cod.patch`
   A code span whose only text is one mapped path becomes a link. Fenced
   code, and a code span that mixes the path with other text, stay inert.
4. `0004-feat-desktop-seed-the-hosted-webapp-session-grant-in.patch`
   `mountHermesChat` accepts `sessionToken`. The hosted shell uses the
   webapp's private-session mode, a per-tab `sessionStorage` grant, the
   `X-Hermes-Session-Token` header, and one-use socket tickets. The standing
   token never appears in SSR HTML or URLs, including WebSocket URLs.
5. `0005-feat-dashboard-opt-into-hosted-native-browser-APIs.patch`
   `HERMES_DASHBOARD_NATIVE_BROWSER=1` enables only the browser APIs the
   hosted shell needs on the existing dashboard: socket tickets, files,
   preferences, plugins, and saved connections. Host terminal, private launch
   handoffs, Web Access, and the default dashboard policy stay unchanged.
6. `0006-fix-desktop-negotiate-hosted-browser-session-wire.patch`
   Hosted-browser sockets wait for `gateway.ready` before choosing canonical
   or legacy session parameters. A backend advertising `session_authority`
   keeps canonical request identity and safe retries; the standalone legacy
   dashboard does not receive its unsupported `request_id`. Private native
   dials still start immediately as canonical.
7. `0007-fix-desktop-wait-for-first-persisted-timeline-prompt.patch`
   A session created in this renderer does not fetch `/timeline` until its
   first optimistic user prompt has a database-backed `rowId`. This closes
   the first-turn window in which the route could briefly return 404.

## Apply

From a Hermes checkout:

```sh
git checkout 415fa335b4d98ecf00e29e88625bb478dc63fb67
git am /path/to/workdash/docs/hermes-native/patches/*.patch
```

`git am` keeps the seven commits. On the first conflict it stops; fix the
file, `git add` it, then `git am --continue`. A later Hermes revision can
still take the series on a branch that starts at `415fa335b4`.

To apply the diffs onto a dirty tree without new commits:

```sh
git apply /path/to/workdash/docs/hermes-native/patches/*.patch
```

## Build the hosted bundle

This is a Vite library build of `apps/desktop/src/native-chat/index.tsx`. It
is not the Electron app and not `apps/desktop/dist-webapp`.

Hermes installs web dependencies into `.build/webapp-workspace`, not the
checkout. `pm/lock.json` pins pnpm `12.15.0`. With that pnpm on `PATH`:

```sh
node apps/desktop/scripts/build-webapp.mjs --deps-only
node --input-type=module -e "import { mirrorWebappInputs } from './apps/desktop/scripts/build-webapp.mjs'; mirrorWebappInputs('.', '.build/webapp-workspace');"
cd .build/webapp-workspace/apps/desktop
pnpm exec vite build --config vite.native-chat.config.ts
```

Mirror again after every source change. The first command is only needed
when `node_modules` is missing. A different pnpm version makes
`prepareNodeDependencies` refuse the install; point the mirror at a workspace
that was already installed with pnpm `12.15.0` instead of reinstalling.

The build writes `dist-native-chat/`:

- `native-chat.js` (stable entry name)
- `native-chat.css`
- hashed chunks
- `manifest.json` as `{ "entry": "native-chat.js", "css": ["native-chat.css"] }`; the publish script adds a public `version` content hash used only for cache busting

Publish that directory where the dashboard loads
`/hermes/native-chat-assets/manifest.json`. Since the production cutover
(2026-11-14), both the lab and production publish into the Hermes instance's
own static root — `<hermes-root>/hermes_cli/web_dist/native-chat-assets/` —
which the Dashboard serves under the existing `/hermes/*` route (the SPA
catch-all serves any real file under `web_dist`, with a traversal guard).
Use `scripts/publish-native-assets.sh <dist-native-chat-dir>`: it validates
the bundle, backs the previous directory up to `~/hermes-native-assets/releases/`
before replacing, and prints the manifest. Re-run it after every Hermes
upgrade — a Hermes update rebuilds `web_dist` and wipes the subdirectory.
Hashed chunks change while `native-chat.js` does not. The publisher stamps the
entry's SHA-256 prefix as `manifest.version`; the app fetches the manifest with
`cache: 'no-store'` and appends `?v=<version>` to the stable entry and CSS URLs.
The existing Caddy route also sends `Cache-Control: no-store, no-cache,
must-revalidate` for those three stable files, while hashed chunks remain
cacheable. This prevents a browser or shared cache from retaining a pre-fix
entrypoint after publication; the version is a public content hash, never the
session token. Reload an already-open app once after deploying a new loader.

Run the shell tests from the same mirrored app:

```sh
cd .build/webapp-workspace/apps/desktop
pnpm exec vitest run src/native-chat
```

On this branch, the host mapping tests are:

```sh
node --import ./scripts/register-alias-hooks.mjs --test lib/hermes/nativeIntegration.test.js
```

## Production apply (2026-11-14, live)

Production rides the existing surfaces only — no new Caddy routes, mounts, or
asset paths:

- **Checkout**: a shallow clone of `NousResearch/hermes-agent` at `415fa335`
  plus the seven patches (`git am` in filename order). The native-asset source
  is separate from the production `~/.hermes/hermes-agent` runtime checkout.
- **Toolchain**: the mirrored workspace requires Node ≥ 26 (host default was 22) and pins pnpm `12.15.0` — the cutover used a standalone Node 26.13.1
  and pnpm 12.15.0 under `~/hermes-native-assets/`.
- **Build**: `build-webapp.mjs --deps-only` → `mirrorWebappInputs` →
  `vite build --config vite.native-chat.config.ts` →
  `vitest run src/native-chat` (15/15 gate). The final broader desktop API +
  native-shell + timeline gate passed 221/221, and the patch `0005` backend
  gate passed 104/104.
- **Publish**: `scripts/publish-native-assets.sh` into
  `~/.hermes/hermes-agent/hermes_cli/web_dist/native-chat-assets/`.
- **App**: `/chat-native` is un-gated in production; the sidebar entry is
  **Native Chat**; the gateway base is `/hermes` and the file adapter owner
  is `/hermes` (`prodNativeFiles()` maps the live vault/exchange roots from
  `lib/hostPaths`).
- **Auth**: the shell cannot complete the gated-cookie sign-in a hosted
  mount has no UI for — the first boot died with `401 {"detail":"Unauthorized"}`.
  Patch `0004` adds `sessionToken` to the mount options: it switches the
  shell to the Hermes webapp's private-session mode (`X-Hermes-Session-Token`
  header + one-use WS tickets) and stores the credential as a per-tab
  `sessionStorage` grant (never in a URL). WorkDash fetches the token
  client-side from `/api/hermes/bootstrap` — the same no-store endpoint
  `/chat` uses, so it is the identical credential with identical exposure.
- **Dashboard opt-in**: patch `0005` is applied to the production runtime's
  `hermes_cli/web_server_surface.py` and `hermes_cli/web_server_chat.py`, and
  `~/.hermes/.env` contains the standalone `HERMES_DASHBOARD_NATIVE_BROWSER=1`.
  Only `hermes-dashboard.service` was restarted for this backend change. The
  default surface policy and the host-terminal/private-launch/Web Access
  capabilities remain off; re-apply the runtime patch and preserve the env
  flag after a Hermes upgrade.
- **Protocol compatibility**: production's `gateway.ready` omits
  `session_authority`. Patch `0006` therefore selects legacy create parameters
  instead of prematurely sending canonical `request_id`; canonical backends
  still use the canonical wire. The expected `409` from
  `/api/sessions/owner-backfill` is intentionally suppressed by the shell and
  is not a startup failure.
- **First-turn timeline**: patch `0007` waits for the first persisted prompt
  `rowId`, eliminating the new session's transient timeline 404 without
  suppressing API errors or adding a retry loop.
- **Rebuild trigger**: `docker compose up -d --build workdash` — assets
  are NOT in the image, so shell updates only need the publish script; app
  changes need the rebuild.

## How this branch mounts the shell

`app/chat-native/page.js` is available in production and the lab (the lab
adds synthetic branding and read-only gating via `PERSONALDASH_LAB_MODE`).
The server calls `listTiers()` and passes the rows into `NativeChatClient`.
The client calls `mountHermesChat` with the options from
`lib/hermes/nativeMount.js`:

- `gatewayBasePath: '/hermes'`
- `adapters` from `createNativeFileAdapters(nativeFilesConfig(labMode))`
- `modelTiers` from `createNativeModelTiers(tiers)`

One mount per page. The shell clears the tier catalog when the mount is
disposed or fails.

`lib/hermes/nativeFileLinks.js` is the file adapter. `owner` must be
`/hermes` (the same-origin gateway the `/chat` page already uses), and only
for a session that has a stored or runtime id.
The adapter rejects traversal, hidden segments, `Secrets`, and query strings.
Returned hrefs must be same-origin paths.

| Path                                                                                             | Opens                                    |
| ------------------------------------------------------------------------------------------------ | ---------------------------------------- |
| Vault `*.md`                                                                                     | `/files?preview=<relative>`              |
| Other vault file                                                                                 | `/api/vault/download?path=<relative>`    |
| Previewable exchange file (`.md`, `.txt`, `.csv`, `.json`, `.html`, image, `.pdf`, audio, video) | `/files?exchange=<relative>`             |
| Other exchange file                                                                              | `/api/exchange/download?path=<relative>` |
| Anything outside the vault and exchange roots                                                    | Plain text                               |

`lib/hermes/nativeModelTiers.js` is the tier adapter. It only reshapes the
catalog. The shell still owns `config.set`, the confirm handshake, and the
pick ledger.

- `decorateModelOptions` prepends a `tier` provider whose model ids are
  `tier:fast`, `tier:cheap`, `tier:balanced`, `tier:deep`, and
  `tier:advanced`, and only when the live catalog lists the configured model.
- `resolveSelection({ provider: 'tier', model: 'tier:fast' })` returns the
  real `{ provider, model }`.
- `defaultModel()` is the fast row after decorate has run, and `null` before
  that. Pass that object through as-is. Empty `model` or `provider` strings
  replace the profile default.

`/api/llm-tiers` stays off the lab allowlist. The page reads tiers on the
server. The sidebar entry is **Native Chat**. This branch does not link out
to the full Hermes webapp.

## Standalone dashboard runtime patch: attachments and plan previews

`runtime-patches/0008-staged-attachments-and-plans.patch` is separate from the
seven shell-build patches: apply it to the **runtime checkout**, not the shell
checkout. On a compatible Hermes runtime it teaches the legacy `file.attach`
handler to redeem browser upload receipts only for the session's own profile.
It also adds an authenticated, browser-files-policy-gated plan read endpoint.
Only regular `.md` and `.txt` files under `$HERMES_HOME/.hermes/plans` are
served; descendant symlinks, hidden paths, `Secrets` and files over 8 MiB are
rejected. The app's `NEXT_PUBLIC_HOST_HOME` must match the host whose default
`HERMES_HOME` is `$HOME/.hermes`. Other host paths stay plain text.

After a Hermes upgrade, inspect the runtime checkout and apply the patch only
after `git apply --check` succeeds. Run the tests in an isolated test home:

```sh
cd ~/.hermes/hermes-agent
git apply --check ~/personal_dash/docs/hermes-native/runtime-patches/0008-staged-attachments-and-plans.patch
git apply ~/personal_dash/docs/hermes-native/runtime-patches/0008-staged-attachments-and-plans.patch
PYTHONPATH="$PWD" ./venv/bin/python -m pytest -p tests.conftest -q ~/personal_dash/docs/hermes-native/runtime-tests
```

Restart `hermes-dashboard.service` only when active chats can be interrupted;
the running Python process otherwise continues serving its old code. Rebuild
WorkDash for the preview drawer and path adapter; the native bundle itself
does not change. A failed or out-of-date runtime patch leaves the new preview
unavailable, rather than broadening filesystem access.
