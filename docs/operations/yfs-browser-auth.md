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
minutes. Canceling or expiring a session closes the browser context. A session
that is already being verified owns the profile until the verifier completes;
this prevents a timeout/cancel race from interrupting enrollment.

## Runtime contract

The API and worker mount the existing `yfs_chrome_profile` volume at
`/app/.bot_profile`; no new credential store or public browser endpoint is
introduced. Relay routes are reachable only through the internal Compose
network and the existing integration-admin authorization boundary. The YFS
service reads `YFS_ACCOUNT_ID`, `YFS_EXPECTED_PARK_IDS` and the existing
`STORAGESTATE_ENC_KEY`; values must be provisioned by the production operator
without being copied into CRM or logs.

`verify:session` remains the only path that can set `Account.ACTIVE` and
`storageStateVerifiedAt`. It requires positive provider evidence for each
configured park and clears stale verification on any failure.

## Rollback

Disable the browser-auth UI route at the application release boundary and
restore the prior CRM/YFS image pair. Do not delete `yfs_db` or
`yfs_chrome_profile`; the existing account state and encrypted session remain
recoverable. If verification fails, the normal fail-closed state is
`NEED_REAUTH`; no manual state update is permitted.
