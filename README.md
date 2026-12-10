# Taro

Taro is a Nuxt 4 Telegram Mini App for Tarot readings. The client verifies
account state through the Nitro API. The API verifies Telegram initData,
stores credit and order changes in PostgreSQL, and uses OpenRouter for
interpretations. The managed generation path reserves a credit in one
transaction and finalizes in another. It calls the model between transactions.
The same reading UUID is used to recover a saved result or close an expired
attempt.

## Setup

Use Node.js 22 LTS, version 22.22.3 or newer within the 22.x line, and install
from the npm lockfile. Nuxt DevTools is disabled. Copy `.env.example` to
`.env` when running against a local or isolated test service. The local mock
can run without service credentials.

```bash
# npm
npm ci

# pnpm
pnpm install

# yarn
yarn install

# bun
bun install
```

## Development Server

Start the development server on `http://localhost:3000`:

```bash
# npm
npm run dev

# pnpm
pnpm dev

# yarn
yarn dev

# bun
bun run dev
```

For local generation in a regular browser, set `NUXT_ENABLE_DEV_READING=true` in
your local environment and start `npm run dev`. Both the running server's
development mode and this flag are required. The browser endpoint returns
HTTP 403 in production, including production previews with the flag enabled.
Keep the flag disabled when exposing a development server through a tunnel.
The browser still lets visitors select spreads and cards and links to the Main
Mini App when `TELEGRAM_BOT_USERNAME` or `NUXT_TELEGRAM_BOT_USERNAME` is configured.

### Managed generation release

Managed generation and scheduled recovery are disabled by default. Follow the
[managed generation rollout runbook](docs/managed-generation-rollout.md)
for migration order, isolated PostgreSQL/Neon verification, read-only financial
checks, the Telegram WebView checklist, cutover and rollback.

### Development with mock data

Run `npm run dev:mock` and open the URL printed by Nuxt. Use `npm run
dev:mock -- --host 127.0.0.1` to bind explicitly to loopback. The standard
pages run with a local mock API and invoice dialog. Telegram, a tunnel, Neon,
and AI credentials are unnecessary. `NUXT_ENABLE_DEV_READING` controls the
regular development endpoint independently.

### Spread catalog

[`shared/data/layouts.json`](shared/data/layouts.json) is the source of truth for
the spread list, the spread page, and both interpretation endpoints. Nuxt and
Nitro include it through [a static import](shared/data/layout-catalog.ts), so
development, production, and Dev Playground use the same entries without an
external catalog request. Keep the IDs stable for saved readings. Position
indices are one-based and follow the JSON array order. Coordinates are percentages
and rotation is in degrees.

The interpretation request still accepts the existing `layout` and `cards`
objects. The server resolves their IDs against the local catalog and deck,
checks the selection count and card uniqueness, and uses the local names and
position labels in the prompt. Previously completed Telegram readings can still
be recovered by reading ID. Run `npm run test:layouts` after editing the catalog.

### Dev Playground scenarios

Open **Dev Playground** to change authorization, balance, referrals, prices,
invoice outcomes, interpretation length or failure, and API latency. Start with
one credit, generate a reading, open a new spread, and replenish the empty
balance through the mock invoice. After payment confirmation, close the purchase
dialog and request the reading with the original selected cards. Reload to test
recovery. The reset button clears only mock data stored under `taro:mock:`.

`app/utils/taro-client.ts` provides the client transport and draft storage.
`app/mock/bootstrap.client.ts` installs the substitute only in development.
`app/mock/backend.ts` serves the existing request paths using `fixtures.ts`,
while `session.ts` binds the mock state to browser storage. Add scenarios to
the backend and Playground and exercise them with `npm run test:mock`.
The simulated network failure affects mock API calls. The local catalog remains
available.
The pages coordinate the flow through `useTelegram`, `useTelegramStars`, and
`useInterpretation`. `TelegramCreditBalance` renders the balance in the referral
panel and on the result page. The invoice dialog uses the existing payment
state machine, including status polling and recovery.

## Telegram Mini App

The client loads Telegram's official WebApp SDK. Server routes validate `Telegram.WebApp.initData` with the bot token and reject data older than one hour. The signed Telegram user ID is the identity used by the credits and referral tables.

### Environment

Configure these variables locally or in the relevant server environment. Values below are examples, not real credentials:

```dotenv
TELEGRAM_BOT_TOKEN=your_bot_token
TELEGRAM_BOT_USERNAME=your_bot_username
DATABASE_URL=postgresql://user:password@host:5432/database?sslmode=require
DEEPSEEK_API_KEY=your_interpretation_provider_key
```

`TELEGRAM_BOT_TOKEN` and `DATABASE_URL` are server-only. `TELEGRAM_BOT_USERNAME` is used to construct Main Mini App referral links. The database connection must support PostgreSQL transactions and row/advisory locks; use the provider's pooled URL where required by the runtime.

### Database and behavior

Create the base `telegram_users` table using [`server/database/telegram-users.sql`](server/database/telegram-users.sql), then apply [`server/database/migrations/20261009_telegram_referrals_credits.sql`](server/database/migrations/20261009_telegram_referrals_credits.sql). Apply schema migrations deliberately to the intended database; the application does not run them automatically. The referral migration preserves existing balances and does not issue existing users another initial credit.

Apply [`20261202_telegram_stars_credits.sql`](server/database/migrations/20261202_telegram_stars_credits.sql)
after the referral migration and before running application code that reads the new schema.
Existing balances are bonus credits until a purchase is recorded. The API's
`freeReadingsBalance` value reports usable credits, excluding balances reserved for a pending Stars refund.

On first verified authorization, a new Telegram user receives one free credit. A valid `startapp=ref_<code>` parameter can associate the account with its inviter. The first successfully saved Telegram reading grants the inviter one credit. Credit balance changes and their ledger entries share a transaction. Failed generation returns the credit, and a completed result can be fetched again with the same reading ID.

Telegram readings use `POST /api/telegram/free-reading`. Browser development
and Telegram generation share the interpretation generator.

### Telegram Stars server configuration

| Package | Credits | Private runtime variable | Test | Proposed commercial |
| --- | ---: | --- | ---: | ---: |
| `single` | 1 | `NUXT_STARS_PRICE_SINGLE` | 1 Star | 150 Stars |
| `medium` | 3 | `NUXT_STARS_PRICE_MEDIUM` | 1 Star | 390 Stars |
| `large` | 10 | `NUXT_STARS_PRICE_LARGE` | 1 Star | 990 Stars |

For local testing with a dedicated test bot, set:

```dotenv
NUXT_STARS_PRICE_SINGLE=1
NUXT_STARS_PRICE_MEDIUM=1
NUXT_STARS_PRICE_LARGE=1
NUXT_STARS_ORDER_TTL_MINUTES=30
```

Set the existing server-only bot token as `NUXT_TELEGRAM_BOT_TOKEN` or
`TELEGRAM_BOT_TOKEN`. Stars prices are private runtime configuration and must
be positive integers. Both the test and proposed commercial prices require
explicit configuration. Missing or invalid prices return HTTP 503 for the
catalog and new orders. The TTL defaults to 30 minutes. Existing orders keep
their price, credit count and expiry when configuration changes.

### Stars order API

Send signed Mini App initialization data in `X-Telegram-Init-Data` to all four
endpoints. Register through `POST /api/auth/telegram` before placing an order.

| Method and path | Result |
| --- | --- |
| `GET /api/telegram/stars/packages` | Package IDs, titles, descriptions, credits, `amountXtr` and currency. |
| `POST /api/telegram/stars/orders` | Supply `packageId` and a stable `requestKey` such as a UUID. The response contains the order and its invoice URL when available. |
| `GET /api/telegram/stars/orders/:id` | Read your order by UUID. Another user's order returns 404. |
| `GET /api/telegram/stars/orders` | Up to 25 own orders, with active purchases first and most recent first within each group. |

The request key accepts 1–128 ASCII letters, digits, underscores and hyphens.
Retry the original key after a network or storage failure. It identifies one
order per user, and changing its package returns HTTP 409. The server commits
the pending order before calling Telegram's
[`createInvoiceLink`](https://core.telegram.org/bots/api#createinvoicelink).
Telegram receives one XTR price, an empty provider token and only the order UUID
as payload. The request has an eight-second timeout. Telegram or transport
errors return HTTP 502, and timeouts return HTTP 504.

Concurrent retries or ambiguous network outcomes may produce multiple Telegram
links with the same payload. PostgreSQL keeps the first stored link. A pending
order whose TTL has elapsed is reported as expired with no link. A new purchase
requires a new key. Checkout-approved orders retain their status after the
original expiration. Terminal orders also return without an invoice URL.

The Mini App opens the invoice from its shared purchase dialog. The dialog
queries the order after the Telegram callback and refreshes the account after
the server reports `paid`. It polls for up to 20 seconds with a two-second
interval, then offers a manual status check. It keeps the request key and invoice
attempt scoped to the Telegram user. Payment confirmation does not start a
waiting reading. The user can explicitly continue with the same selected cards
and reading ID. Keep the flow on a test bot until refund reconciliation and
payment support are operational.

Run `npm run test:telegram-stars` for catalog, authorization, order orchestration
and mocked Bot API tests. The PostgreSQL suite below also covers actual order
persistence, concurrent retries and recovery from invoice or storage failures.
Run `npm run test:telegram-stars-client` for mocked Mini App invoice callbacks,
retry, account isolation and balance-refresh scenarios.

### Stars refunds and payment support

Apply `server/database/migrations/20261205_telegram_stars_refunds.sql` after the
Stars credits and webhook incident migrations and before deploying this code.
It adds the refund attempt and reconciliation incident tables. Only
`stars_refund` may record a zero credit delta, for a fully used package.
The operation retains its order-scoped idempotency key. Existing balances,
packages and purchase history are preserved.

Set these values privately in the server deployment:

| Variable | Purpose |
| --- | --- |
| `NUXT_TELEGRAM_PAYMENT_SUPPORT` | Public-facing support contact displayed by `/paysupport` in the bot's private chat. Set it before accepting payments. |
| `NUXT_STARS_OPERATOR_TOKEN` | Separate random base64url bearer credential, at least 32 random bytes encoded without padding. Keep it in the operator's password manager and Vercel private environment. |
| `NUXT_STARS_OPERATOR_LABEL` | Non-sensitive audit label for the deployment's operator credential. Allowed characters are ASCII letters, digits, underscore and hyphen. |

Without both operator settings the routes return `404`. With settings they
require the separate bearer credential. Mini App credentials grant no operator
privileges. Keep the operator credential out of command arguments and logs.
Load it into a PowerShell header with a hidden prompt:

```powershell
$taroOperatorSecret = Read-Host 'Stars operator token' -AsSecureString
$taroOperatorHeaders = @{
  Authorization = 'Bearer ' + [System.Net.NetworkCredential]::new('', $taroOperatorSecret).Password
}
$taroOperatorBase = 'https://<verified-preview-host>/api/ops/stars'
$taroOrderId = '<internal-order-uuid>'
$taroRequestId = [guid]::NewGuid().ToString()
Invoke-RestMethod -Method Post -Uri "$taroOperatorBase/refund" -Headers $taroOperatorHeaders -ContentType 'application/json' -Body (
  @{ orderId = $taroOrderId } | ConvertTo-Json -Compress
)
Invoke-RestMethod -Method Post -Uri "$taroOperatorBase/reconcile" -Headers $taroOperatorHeaders -ContentType 'application/json' -Body '{"maxPages":3}'
```

Both requests above are dry runs. To execute an authorized full refund, POST
`orderId`, `confirmation` equal to that order ID, and the generated
`requestId` to `/refund`. Keep that UUID with the case and use it for an
interrupted request. Clear the headers and secret from the terminal session
after use. The operator request accepts only the internal order identifier
and confirmation fields. The server loads the payer and charge from the order.

The transaction locks the user before the order. Refunds initiated here
require an unused paid package and no unresolved debit. The order moves to
`refund_pending` before the Telegram call, so its credits become unavailable.
No SQL transaction remains open across the call. A durable `reserved` attempt
can be resumed with the same UUID. Once it is marked `dispatched`, further
requests only report its state. A crash between dispatch and the actual send
is indistinguishable from a lost response, so the reservation stays in place.

Telegram `true`, a validated `refunded_payment`, and matching positive ledger
evidence all use one idempotent finalizer. It removes only the unspent credits
of that order, records `stars_refund`, and completes the attempt. An authenticated
Bot API `401` response with its matching error envelope is handled as a refusal.
Other errors, including timeout, broken JSON and a generic `400`, keep the
reservation. After a confirmed rejection, use a new UUID for a separately
authorized attempt. External refunds can revoke partially or fully used
packages. Previously provided readings remain available.

Reconciliation pages from offset zero using up to 100 records per request.
`maxPages` is limited to 1–10, with an additional anchor recheck when the scan
reaches an empty page. Inspect `complete`, `telegramReadFailed`, and
`localTruncated` before interpreting missing confirmations. Overlapping
entries or a changed anchor make coverage incomplete. Telegram does not
provide a snapshot cursor. One charge can appear twice, once as incoming
and once as outgoing. The bot balance is shown separately and can include
unrelated activity. A reservation older than 15 minutes is marked stalled.

For positive, unambiguous refunds, POST `{"maxPages":3,"confirmation":"apply-confirmed-refunds"}`
to `/reconcile`. This finalizes up to 25 verified refunds and records conflicts
for review. Repeat the report to see remaining work. It does not issue Telegram
refunds, apply purchase repairs, or release an unresolved reservation. Do not
treat missing history as proof a refund did not happen. If the provider cannot
confirm the result, leave the order reserved for manual investigation.

Before enabling operator credentials in Vercel, use a Preview deployment with
a separate test bot and allowlisted database. Check `/paysupport`, dry-run a
refund, exercise one authorized refund with a controlled order, confirm the
Telegram and credit balances, then rerun the dry-run and inspect operator logs.
The relevant checks are `npm run test:telegram-stars-refunds` and
`npm run test:telegram-stars-refunds-postgres`. The latter uses the existing
`TEST_DATABASE_URL` and `TEST_DATABASE_ALLOWLIST` guard and temporary schema.
In Dev Playground, buy a mock package and select it under **Тестовые возвраты**.
Spend one purchased credit before selecting **Внешний возврат остатка** to
exercise the partially used case.

### Telegram webhook

#### Diagnosing a pending Stars order on Vercel

Record the internal order ID, UTC time and client `[stars checkout]` events.
`invoice_callback: failed` with a server `pending` status means the Mini App
received a failure callback and the last read saw no persisted checkout approval.
Use the webhook evidence to determine where the payment stopped. The structured
events below exist only on builds containing this instrumentation. For earlier
deployments, use the original request and function error logs.

For the bot used by that deployment, run this read-only PowerShell check in a
private terminal. The token is entered without echo, and the command prints only
selected fields. Inspect any reported error text locally before sharing it.

```powershell
$taroBotSecret = Read-Host 'Bot token for this deployment' -AsSecureString
try {
  $taroBotToken = [System.Net.NetworkCredential]::new('', $taroBotSecret).Password
  $taroWebhook = Invoke-RestMethod -Uri ("https://api.telegram.org/bot{0}/getWebhookInfo" -f $taroBotToken) -ErrorAction Stop
  if (-not $taroWebhook.ok) { throw 'Bot API returned an error' }
  $taroWebhook.result | Select-Object url, allowed_updates, pending_update_count,
    @{n='last_error_utc';e={if ($_.last_error_date) {[DateTimeOffset]::FromUnixTimeSeconds($_.last_error_date).UtcDateTime}}},
    last_error_message
} catch {
  Write-Warning 'getWebhookInfo failed. Verify the token and Bot API connectivity privately.'
} finally {
  Remove-Variable taroBotToken,taroBotSecret,taroWebhook -ErrorAction SilentlyContinue
}
```

1. Compare the URL with the stable deployment hostname and exact
   `/api/telegram/webhook` path. If Telegram returns an explicit subscription
   list, check that it includes `pre_checkout_query` and `message`. The
   default subscription includes both types. Compare the last error timestamp with
   the purchase and check whether the pending count is growing.
2. Check the public endpoint without a secret using
   `curl.exe -sS -o NUL -w "%{http_code}\n" -X POST "https://<deployment-host>/api/telegram/webhook"`.
   Expect `401` from Nitro. Follow no redirects during this check. A 3xx, a
   protection challenge, or an HTTP error with no matching `received` log
   points to the hostname, Deployment Protection, firewall, redirects or
   middleware before Nitro. Keep the application-level secret check in place.
3. In **Vercel → Project → Logs**, select the deployment and environment,
   filter to `POST /api/telegram/webhook`, set the purchase time window, and
   search for `[stars webhook]` and the internal order ID. If the request never
   reached the route, it will have no order ID in the logs.
4. `secret_rejected` with `401` means the incoming header failed validation.
   A `503` at the secret stage means the environment variable is missing or
   invalid. Compare the deployment's private `NUXT_TELEGRAM_WEBHOOK_SECRET`
   with the secret used when registering that bot, without copying either value
   to logs. A `404` points to routing and a `403` may be produced by the edge
   or access controls. A `500` reached by Nitro requires the runtime error
   details from the same invocation.
5. Trace `checkout_started` → `acquire_and_begin` →
   `sql_and_commit` → `checkout_decision` → `answer_started` →
   `answer_accepted`. A rejected decision leaves the order pending.
   An approval commits before the Bot API call, so it can leave
   `checkout_approved` if the answer fails. Compare the 4-second database
   budget, 2.5-second Bot API timeout, and Telegram's 10-second checkout window.
   The timings separate transaction entry (including acquisition and BEGIN)
   from SQL and transaction completion. `database_error` contains only a
   SQLSTATE where available. `502` or `504` at the answer stage correspond
   to a Bot API failure or timeout.
6. Find the later `successful_payment` event for the same order. Follow
   `payment_started` to `payment_processed`, or `incident_saved` for an
   event requiring reconciliation. A `503` at payment confirmation leaves
   Telegram free to redeliver. Only the server transaction marks the order
   paid and credits the account.

These checks do not register a webhook or perform a payment.

Apply [`20261202_telegram_stars_webhook_incidents.sql`](server/database/migrations/20261202_telegram_stars_webhook_incidents.sql)
after the Stars credits migration and before accepting webhook traffic. The
incident table stores only the update ID, a reason and the invoice, payer,
charge, amount and currency fields available for payment reconciliation.
Restrict database access to these records. A payment conflict or refund update
is acknowledged only after its evidence is saved. A temporary database error
returns HTTP 503, including an error while saving evidence. Reconcile incidents
with Telegram's [Stars transactions](https://core.telegram.org/bots/api#getstartransactions).
Telegram retains undelivered updates for at most 24 hours. A longer outage
requires reconciliation against Telegram transaction history.

Generate a random secret in PowerShell 7 and configure the same value privately
on the server and as Telegram's `secret_token`:

```powershell
$env:NUXT_TELEGRAM_WEBHOOK_SECRET = [Convert]::ToHexString(
  [Security.Cryptography.RandomNumberGenerator]::GetBytes(32)
).ToLowerInvariant()
```

`POST /api/telegram/webhook` requires `X-Telegram-Bot-Api-Secret-Token` before
reading a JSON body of at most 256 KiB. Use an HTTPS URL containing no secret.
Before registration, call [`getWebhookInfo`](https://core.telegram.org/bots/api#getwebhookinfo)
with the intended test bot. If a webhook or polling consumer exists, coordinate
how updates are routed before replacing it. Telegram permits only one webhook
per bot and disables `getUpdates` while one is active.

When authorized to register the test bot, POST the following JSON to the Bot
API [`setWebhook`](https://core.telegram.org/bots/api#setwebhook) method:

```json
{
  "url": "https://taro-test.example.invalid/api/telegram/webhook",
  "secret_token": "<value of NUXT_TELEGRAM_WEBHOOK_SECRET>",
  "allowed_updates": ["pre_checkout_query", "message"],
  "drop_pending_updates": false
}
```

Keep the bot token and secret out of command history and request logs. Check
that the registration response reports `ok: true` and `result: true`. Call
`getWebhookInfo` again to verify the URL and subscriptions. For delivery
problems inspect `pending_update_count`, `last_error_date` and
`last_error_message`. Preserve any additional update types the bot's existing
consumer needs. The payment handler ignores unrelated messages. The
[`/paysupport` requirement](https://core.telegram.org/bots/payments-stars#faq)
must be addressed before enabling commercial payments.

Checkout uses one separate database connection per application instance, with a
two-second connection timeout, a 900 ms lock timeout, a 1.8-second SQL statement
timeout and a four-second database wall budget. A second in-flight checkout on
the same instance fails fast with HTTP 503. Telegram's checkout response has a
separate 2.5-second timeout, leaving headroom in its
[ten-second deadline](https://core.telegram.org/bots/api#answerprecheckoutquery)
for request transit and startup. Measure cold starts and budget for up to six
database connections per instance across both pools before enabling payments.

The first approval uses a conditional UPDATE. If it affects no row, a fresh
read checks whether the same query already won. PostgreSQL lock timeout
(`55P03`) returns HTTP 503 without answering the checkout or changing its
business decision. At the database wall deadline the app closes the dedicated
pool and stops issuing SQL. A four-second transaction-local idle timeout is
a backstop. The local slot remains busy until the operation settles. A COMMIT
already sent to PostgreSQL can still have succeeded, so a replay must inspect
the stored checkout ID.

An approved checkout is sticky. If the database commits but the HTTP or Bot API
response is lost, only a replay of that query ID can reuse the approval.
Telegram may reject a replay if it has already answered or expired the query.
Keep the original order available for late payment reconciliation. A user can
create an independent order with a new request key if no payment occurred.
Resolve uncertain charges using Telegram records before instructing a customer
to retry. Refund updates are recorded for reconciliation and do not change balances
at this stage.

Run `npm run test:telegram-webhook` for webhook and Bot API tests with mocks.
With the same guarded test database environment described below, run
`npm run test:telegram-webhook-postgres` for the isolated SQL scenarios.
To run only the checkout-pool load scenario in PowerShell:

```powershell
$env:TARO_TEST_WEBHOOK_SCENARIO = 'pool-load'
try { npm.cmd run test:telegram-webhook-postgres }
finally { Remove-Item Env:TARO_TEST_WEBHOOK_SCENARIO }
```

Use `checkout-decisions` for competing checkout IDs and replay, or
`lock-replay` for an intentional row lock, rollback and a lost Bot API answer.
The filter applies only to the isolated entrypoint.

The PostgreSQL suite also exercises checkout races, replay, charge conflicts
and refund recording. Its load fixture holds five simulated reading
transactions open and reports connection acquisition, SQL and checkout time
for the separate pool. It calls no paid generation provider.

### Checkout latency matrix on a dedicated test branch

Set the guarded `TEST_DATABASE_URL` and `TEST_DATABASE_ALLOWLIST` described below,
then run `npm run test:telegram-checkout-latency`. The test reuses the temporary
schema harness. It applies the existing migrations only inside that schema and
uses a separate pending order for each sample. It issues no Telegram or AI
requests and asserts that no credits were added.

`TARO_CHECKOUT_LATENCY_REPEATS` defaults to 5 and accepts integers from 1 to 30.
The test runs A (cold, free), B (warm, free), C (cold, five active reading
transactions), and D (warm, five active reading transactions), alternating
the group order between repeats. Each mode has two independent profiles:

- `diagnostic` permits a 15-second connection timeout and a 20-second checkout
  wall limit. SQL statement and lock limits stay at 1.8 seconds and 900 ms.
- `production` uses the current two-second connection limit and the
  four-second database budget. Warmup is reported and excluded from checkout
  time. The success rate of this profile is the relevant database budget check.

Cold means a new client connection. Fixture setup may already have woken the
Neon compute, so the matrix does not measure waking a suspended compute.

TAP diagnostics include JSON events for configuration, setup, individual
samples, summaries, and median differences. Connection time measures driver
acquisition as a whole. It includes a cold client handshake or warm pool
acquisition as applicable. DNS, TCP, TLS and login are combined. Each sample
also reports BEGIN, temporary-schema setup, checkout SQL, COMMIT, checkout
wall time, and release. Full sample time includes warmup and cleanup.
The temporary-schema statement is test overhead and is included in the
measured checkout budget. The summary includes successful and failed counts,
error codes and min, median, max and mean for successful samples. Compare
timeouts alongside medians because a timed-out sample has no completion time.
Five open pooled client connections do not necessarily mean five PostgreSQL
backends outside the active transactions.

Confirm the Neon region in the project dashboard and the Vercel Functions
region in project settings and deployment logs. Use a Vercel region near Neon.
A laptop run also includes its network route and may have different connection
reuse and cold starts. For a regional comparison, run this diagnostic as an
authorized, one-off job in an isolated test environment in the same region as
the test Functions, with credentials restricted to the test database. Keep
the diagnostic out of public HTTP routes.

### Local Telegram run

1. Set the development environment variables and run `npm run dev`.
2. Expose the local HTTPS app through a tunnel.
3. Configure the bot's Main Mini App in BotFather with the tunnel URL. Referral links use the Main Mini App format `https://t.me/<bot>?startapp=ref_<code>`.
4. Open the Mini App from Telegram and test a free reading and, if available, a referral using a fresh Telegram account.

## PostgreSQL integration tests

For a local release check, run TypeScript, ESLint, a production build and the
offline suites. Use an empty dotenv path when checking a production build
locally without service credentials:

```powershell
npx nuxt typecheck --dotenv .env.release-check
npx eslint .
npm run build -- --preset=vercel --dotenv .env.release-check
node --test tests/layout-catalog.test.mjs tests/taro-mock.test.mjs tests/telegram-auth.test.mjs tests/telegram-reading-client.test.mjs tests/telegram-reading-transport.test.mjs tests/telegram-stars.test.mjs tests/telegram-stars-client.test.mjs tests/telegram-stars-refunds.test.mjs tests/telegram-webhook.test.mjs
```

The typecheck uses the project's local TypeScript and `vue-tsc`. The transport test uses a loopback HTTP
server. The checklist uses an unused dotenv filename so it can be run with
service credentials absent from the shell. Repeat the focused Neon correctness
suites from the rollout runbook on their explicitly allowlisted test branch.

The referral/credit integration test must receive `TEST_DATABASE_URL` explicitly and also requires `TEST_DATABASE_ALLOWLIST`. It does not load `.env`. The allowlist is a comma-separated list of canonical `host/database` identities, for example:

```dotenv
TEST_DATABASE_URL=postgresql://test_user:test_password@test-host.example:5432/neondb?sslmode=require
TEST_DATABASE_ALLOWLIST=test-host.example/neondb
```

Use a dedicated test database branch, never production. The test checks the explicit allowlist before connecting or issuing SQL, refuses a target matching `NUXT_DATABASE_URL`, `DATABASE_URL` or `DATABASE_URL_POOLED` when those variables are provided, creates a uniquely named temporary schema, runs the migration and transaction scenarios there, and drops that schema afterward. Neon pooled host names are normalized for the allowlist comparison. Keep passwords out of logs and reports.

Run the test with `npm run test:telegram-referrals` and allow up to 900 seconds
in the calling process or job. If either test variable is absent or the database
identity is not allowlisted, the PostgreSQL test fails before executing SQL.

The test also applies the Stars migration twice in the temporary schema and
exercises purchases, spending, and compensation. To apply the migration manually,
first verify the host and database against the dedicated test branch and its
allowlisted identity. Use a test role or connection profile and verify the active
connection with `\conninfo` in `psql`. From the repository root, run
`\set ON_ERROR_STOP on` and
`\i server/database/migrations/20261202_telegram_stars_credits.sql`
in that verified session. For a fresh database, apply the base schema
and referral migration first.

## Vercel Preview checklist

Use the Nuxt framework preset with the Node.js runtime. Select Node.js 22.x
in Preview and confirm the deployment build logs show 22.22.3 or newer.
Vercel selects the minor and patch within the major. See the [supported Vercel Node.js
versions](https://vercel.com/docs/functions/runtimes/node-js/node-js-versions).
Configure Preview variables for a dedicated bot and Neon branch.
The variables below are read by the server, with the bot username also used in
public links. The spread catalog requires no environment variables.

| Scope | Variables |
| --- | --- |
| Required for Telegram Stars | `NUXT_DATABASE_URL`, `NUXT_TELEGRAM_BOT_TOKEN`, `NUXT_TELEGRAM_BOT_USERNAME`, `NUXT_TELEGRAM_WEBHOOK_SECRET`, `NUXT_STARS_PRICE_SINGLE`, `NUXT_STARS_PRICE_MEDIUM`, `NUXT_STARS_PRICE_LARGE` |
| Required for interpretation | `DEEPSEEK_API_KEY` (alternatively `API_KEY`, which takes precedence) |
| Optional | `NUXT_STARS_ORDER_TTL_MINUTES` (defaults to 30), `NUXT_TELEGRAM_PAYMENT_SUPPORT` |
| Operator routes | `NUXT_STARS_OPERATOR_TOKEN`, `NUXT_STARS_OPERATOR_LABEL` |
| Generation rollout | `NUXT_TELEGRAM_READING_STARTS_ENABLED`, `NUXT_TELEGRAM_MANAGED_GENERATION_ENABLED` |
| Automatic recovery | `NUXT_TELEGRAM_READING_RECOVERY_SCHEDULED_ENABLED` and a distinct `NUXT_TELEGRAM_READING_RECOVERY_SCHEDULED_SECRET` or `CRON_SECRET` |
| Local development only | `NUXT_ENABLE_DEV_READING`, `TARO_DEV_MOCK` (set by the mock launcher) |
| Integration tests only | `TEST_DATABASE_URL`, `TEST_DATABASE_ALLOWLIST`, optional `TARO_TEST_TRACE_PHASES`, `TARO_TEST_CHECKOUT_LATENCY`, `TARO_CHECKOUT_LATENCY_REPEATS`, `TARO_TEST_WEBHOOK_ONLY`, `TARO_TEST_WEBHOOK_SCENARIO`, `TARO_TEST_READING_SCENARIO`, `TARO_TEST_REFUNDS_ONLY`, and `DATABASE_URL_POOLED` for rejecting a known application target |
| Compatibility aliases | `DATABASE_URL`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_BOT_USERNAME` |

The provider reads the OpenRouter credential directly from `API_KEY` or
`DEEPSEEK_API_KEY`. `NUXT_DEEPSEEK_API_KEY` alone does not configure this call.

The retired Preview variables `TARO_RESILIENCE_*` and
`TARO_PREVIEW_PG_DIAGNOSTICS_*` have no role in the release build.
The server publishes the bot link and the
derived development-reading flag to the browser.

1. Verify the test Neon database identity. Apply `telegram-users.sql`, then
   `20261009_telegram_referrals_credits.sql`, `20261202_telegram_stars_credits.sql`,
   and `20261202_telegram_stars_webhook_incidents.sql` in that order.
2. Configure Preview variables, using the test bot, test database and the test
   price table above. Choose the closest supported Functions region to Neon.
   Verify the effective region and duration in Vercel. Telegram AI generation
   can wait up to 105 seconds before database and response overhead. Set an
   effective Functions duration with headroom. The documented Node.js default
   with Fluid Compute is 300 seconds, including on Hobby. Verify the actual
   Preview configuration, especially for older projects, and check cold starts
   separately against Telegram's 10-second checkout deadline. See the [Vercel
   Functions limits](https://vercel.com/docs/functions/limitations).
3. Deploy to a stable HTTPS Preview URL accessible to Telegram. Set that URL
   as the separate bot's Main Mini App in BotFather. Follow the webhook
   registration steps above and verify the URL, allowed updates, pending count,
   and recent errors with `getWebhookInfo`. Check that deployment protection
   permits Telegram to reach the webhook without an interactive login.
4. Verify the free reading, referral, catalogue and checkout, confirm the
   order and balance after the webhook, and reopen the app to check recovery.
   Treat Stars spent with a regular Telegram bot as real even at a low price.

Known limits include a long database transaction during AI generation, the
separate checkout latency budget, and the absence of a refund initiation UI.
Mock runs exercise the browser flow. Live Telegram delivery, Neon latency,
Vercel cold starts and financial transactions need separate Preview checks.

## Production

Build the application for production:

```bash
# npm
npm run build

# pnpm
pnpm build

# yarn
yarn build

# bun
bun run build
```

Locally preview production build:

```bash
# npm
npm run preview

# pnpm
pnpm preview

# yarn
yarn preview

# bun
bun run preview
```

Check out the [deployment documentation](https://nuxt.com/docs/getting-started/deployment) for more information.
