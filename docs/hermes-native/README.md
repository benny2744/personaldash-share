# Hermes runtime patch

The retired `/chat-native` route redirects to `/chat`; this patch supports Standard Chat.

## Standalone dashboard runtime patch: attachments and plan previews

`runtime-patches/0008-staged-attachments-and-plans.patch` applies to the **runtime checkout**. On a compatible Hermes runtime it teaches the legacy `file.attach`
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
WorkDash for the preview drawer and path adapter. A failed or out-of-date runtime patch leaves the new preview
unavailable, rather than broadening filesystem access.