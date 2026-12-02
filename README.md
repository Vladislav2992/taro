# Taro

Nuxt app for Tarot readings with a Telegram Mini App free-reading flow.

## Setup

Make sure to install dependencies:

```bash
# npm
npm install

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

## Telegram Mini App

The client loads Telegram's official WebApp SDK. Server routes validate `Telegram.WebApp.initData` with the bot token and reject data older than one hour. The signed Telegram user ID is the identity used by the credits and referral tables.

### Environment

Configure these variables locally or in the relevant server environment. Values below are examples, not real credentials:

```dotenv
TELEGRAM_BOT_TOKEN=your_bot_token
TELEGRAM_BOT_USERNAME=your_bot_username
DATABASE_URL=postgresql://user:password@host:5432/database?sslmode=require
VITE_API_BASE_URL=https://your-cards-and-layouts-api.example
DEEPSEEK_API_KEY=your_interpretation_provider_key
```

`TELEGRAM_BOT_TOKEN` and `DATABASE_URL` are server-only. `TELEGRAM_BOT_USERNAME` is used to construct Main Mini App referral links. `VITE_API_BASE_URL` is used by the existing cards/layouts client. The database connection must support PostgreSQL transactions and row/advisory locks; use the provider's pooled URL where required by the runtime.

### Database and behavior

Create the base `telegram_users` table using [`server/database/telegram-users.sql`](server/database/telegram-users.sql), then apply [`server/database/migrations/20261009_telegram_referrals_credits.sql`](server/database/migrations/20261009_telegram_referrals_credits.sql). Apply schema migrations deliberately to the intended database; the application does not run them automatically. The referral migration preserves existing balances and does not issue existing users another initial credit.

On first verified authorization, a new Telegram user receives one free credit. A valid `startapp=ref_<code>` parameter can associate the account with its inviter. The first successfully saved Telegram reading grants the inviter one credit. Credit balance changes and their ledger entries share a transaction. Failed generation returns the credit, and a completed result can be fetched again with the same reading ID.

Telegram readings use `POST /api/telegram/free-reading`. Browser development
and Telegram generation share the interpretation generator.

### Planned Telegram Stars configuration

| Package | Credits | Future private runtime variable | Test | Proposed commercial |
| --- | ---: | --- | ---: | ---: |
| `single` | 1 | `NUXT_STARS_PRICE_SINGLE` | 1 Star | 150 Stars |
| `medium` | 3 | `NUXT_STARS_PRICE_MEDIUM` | 1 Star | 390 Stars |
| `large` | 10 | `NUXT_STARS_PRICE_LARGE` | 1 Star | 990 Stars |

The future server-side TypeScript catalog will own package IDs and credit counts.
Prices will come from private Nuxt runtime config and must be positive integers.
Use explicit test prices with a dedicated test bot and explicit commercial
prices in production. Missing or invalid commercial configuration should disable
order creation. The server will snapshot price and credit count in each order,
using the package ID supplied by the client. Existing orders keep their terms
when catalog prices change. These variables are reserved for the payment phase.

### Local Telegram run

1. Set the development environment variables and run `npm run dev`.
2. Expose the local HTTPS app through a tunnel.
3. Configure the bot's Main Mini App in BotFather with the tunnel URL. Referral links use the Main Mini App format `https://t.me/<bot>?startapp=ref_<code>`.
4. Open the Mini App from Telegram and test a free reading and, if available, a referral using a fresh Telegram account.

## PostgreSQL integration tests

The referral/credit integration test must receive `TEST_DATABASE_URL` explicitly and also requires `TEST_DATABASE_ALLOWLIST`. It does not load `.env`. The allowlist is a comma-separated list of canonical `host/database` identities, for example:

```dotenv
TEST_DATABASE_URL=postgresql://test_user:test_password@test-host.example:5432/neondb?sslmode=require
TEST_DATABASE_ALLOWLIST=test-host.example/neondb
```

Use a dedicated test database branch, never production. The test checks the explicit allowlist before connecting or issuing SQL, refuses a target matching `DATABASE_URL` or `DATABASE_URL_POOLED` when those variables are provided, creates a uniquely named temporary schema, runs the migration and transaction scenarios there, and drops that schema afterward. Neon pooled host names are normalized for the allowlist comparison. Keep passwords out of logs and reports.

Run the test with `npm run test:telegram-referrals`. If either test variable is absent or the database identity is not allowlisted, the PostgreSQL test fails before executing SQL; this is intentional.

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
