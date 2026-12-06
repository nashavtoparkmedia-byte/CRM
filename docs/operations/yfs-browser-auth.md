# Browser-only Yandex Fleet authorization

The Yandex Fleet browser session is owned by `yandex-fleet-scraper`. CRM only
relays an on-demand browser view from the existing `/app/.bot_profile` volume
through the already protected `/settings/api` page. CRM never stores provider
credentials, Playwright storage state, screenshots, or input events.

## Owner flow

1. Sign in to CRM with the existing Integration Admin/Staff Session.
2. Open `/settings/api` and select **Авторизоваться в Яндексе**.
3. Use the embedded Yandex page to complete login and MFA. The password is
   entered into the provider page, not into a CRM form.
4. Select **Я вошёл — проверить доступ**. The YFS service runs the existing
   `enroll:session` contract and then the read-only `verify:session` contract.
5. The account is shown as `ACTIVE` only when the verifier proves every
   configured park. A failed or expired session remains `NEED_REAUTH`.

The relay is single-account, single-session, in-memory and expires after 15
minutes. Each session is bound to the initiating verified Staff Session; other
operators cannot read its screenshot or send input. The CRM-to-YFS hop carries
the dedicated Compose secret at `/run/secrets/yfs_browser_auth_relay` and a bounded operator id, and
the YFS API rejects direct peer calls without both headers. Canceling or
expiring a session closes the browser context and clears its timer. A session
that is already being verified owns the profile until the verifier completes;
this prevents a timeout/cancel race from interrupting enrollment.
The mounted profile is copied into an ephemeral session directory; cancellation
or failure removes that copy, so unverified cookies are not written back to the
persistent volume. The Chromium browser-level Fetch controller checks every
request before network I/O, including redirect hops, background requests,
out-of-process frames and worker targets. WebSockets are explicitly closed
during the ceremony because Chromium handles their handshakes outside the
Fetch URL-loader path. WebTransport is also disabled because the login
ceremony does not require it. Popup/worker creation is disabled and the
relay's frame policy is fail-closed. Fleet operational pages and APIs are not relayed;
entering an operational page ends the ceremony and invokes
enrollment/verification. The relay nonce is kept in an HttpOnly CRM cookie and
is never returned in browser-visible JSON.

## Runtime contract

The API and worker mount the existing `yfs_chrome_profile` volume at
`/app/.bot_profile`; no new credential store or public browser endpoint is
introduced. Relay routes are reachable only through the internal Compose
network, require the service relay secret, and require the existing verified
Staff Session plus integration-admin capability. The YFS service reads
`YFS_ACCOUNT_ID`, the non-empty `YFS_EXPECTED_PARK_IDS` scope and the existing
`STORAGESTATE_ENC_KEY`; values must be provisioned by the production operator
without being copied into CRM or logs.

Before starting the stack, the deployment environment supplies
`YFS_BROWSER_AUTH_RELAY_SECRET` to the Compose secret source (not to any container
environment). Compose materializes the secret only into `crm-gravity-mvp`
and `crm-yfs-api`; the bearer is never placed in the shared `.env.production`
file and is readable regardless of either image's internal UID/GID. Rotating it
requires recreating only these two consumers.

`verify:session` remains the only path that can set `Account.ACTIVE` and
`storageStateVerifiedAt`. It requires positive provider evidence for each
configured park and clears stale verification on any failure.

## Rollback

Disable the browser-auth UI route at the application release boundary and
restore the prior CRM/YFS image pair. Do not delete `yfs_db` or
`yfs_chrome_profile`; the existing account state and encrypted session remain
recoverable. If verification fails, the normal fail-closed state is
`NEED_REAUTH`; no manual state update is permitted.
