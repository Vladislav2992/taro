# Managed Telegram generation rollout

The managed path reserves a canonical global reading UUID and one credit in a short transaction. The OpenRouter POST starts after commit, with a fixed 150-second lease, a 105-second AI cap and a 5-second finalization reserve. It holds no database session or advisory lock during AI. Success and referral reward commit together. Failure and credit disposition commit together. Recovery only closes expired managed attempts. A lost response preserves the existing ID. A new attempt requires an explicit user action.

## A. Preparation

The release tree keeps the authenticated user, operator and scheduled recovery
routes, alongside the Neon integration tests. Temporary resilience deployment
settings belong only to the archived Preview branch. Compare the release
branch against the current remote main before opening a pull request. Review
dependency advisories before authorizing production deployment.

1. Inventory the production alias, preview and production deployment URLs, webhook ingress, database role and every deployment that can reach the production database. Identify one compatible build that understands the three managed states, recovery and updated Stars eligibility. Record its exact deployment ID for rollback.
2. Confirm the production database's backup/PITR retention and prove a restore into a separate branch. Record the restore point without restoring or rewriting the live database. Run `vercel inspect $env:TARO_DEPLOYMENT_URL --json` and record the serving function's `timeout`. The project default is under Settings → Functions, with overrides possible per function. The local Node 22 Vercel artifact has no explicit maxDuration. [Vercel function duration](https://vercel.com/docs/functions/configuring-functions/duration#maximum-duration-of-a-deployment)
3. Run the isolated suite and a mobile Telegram WebView pass before cutover. Record cold and warm timings, checkout latency under load, the maximum expired backlog and recovery throughput. The stage probes report acquiring a connection, BEGIN, one SQL round trip and COMMIT separately. A direct Neon branch helps test the same SQL and lock behavior. Test the intended pooler endpoint and Vercel region separately before activation.

```powershell
# Supply these explicitly from an approved, isolated Neon branch.
# For a direct Neon endpoint use its host and database in the allowlist.
$env:TEST_DATABASE_URL = '<isolated Neon connection string>'
$env:TEST_DATABASE_ALLOWLIST = '<canonical-isolated-host>/<isolated-database>'
node --experimental-strip-types --test --test-concurrency=1 tests/telegram-referrals.test.mjs tests/telegram-stars-refunds-postgres.test.mjs tests/telegram-webhook-postgres.test.mjs tests/telegram-checkout-latency.test.mjs
node --test tests/telegram-reading-client.test.mjs tests/telegram-reading-transport.test.mjs tests/taro-mock.test.mjs tests/layout-catalog.test.mjs tests/telegram-stars.test.mjs tests/telegram-stars-client.test.mjs tests/telegram-stars-refunds.test.mjs tests/telegram-webhook.test.mjs
npm exec --yes --package=vue-tsc -- nuxt typecheck
npm exec -- eslint .
npm run build
npm run build -- --preset=vercel
git diff --check
```

The PostgreSQL runner checks both test variables, rejects known application targets and uses temporary schemas. Use a role that can create and drop schemas and inspect its own sessions in pg_stat_activity. Do not use production variables as defaults or print connection strings. The Node and Vercel builds are local commands.

### Focused Neon retests

Keep the same explicitly authorized test variables. Each command creates and cleans its own schema, so one case can be rerun without replaying the full suite.

| Command | Coverage |
| --- | --- |
| `npm run test:neon:fencing` | Owner and lease fencing, no write after expiry, contention and immutable state |
| `npm run test:neon:commit` | Lost acknowledgement, rollback, confirmation reads and AI call count |
| `npm run test:neon:financial` | FIFO, Stars refunds and first-success referral |
| `npm run test:neon:load` | Pool startup, six reservations, AI barrier, financial work and cleanup |
| `npm run test:neon:recovery` | Functional recovery and terminal financial guarantees. The harness grants 120 seconds for batch admission, while preserving production SQL and lock timeouts |
| `npm run test:neon:throughput` | Actual eight-second admission budget and queues of 1, 10, 50 and 63. A partial batch is reported and the test fails if five batches cannot drain a healthy fixture |
| `npm run test:neon:webhook` | Checkout decisions and cold checkout under load with production deadlines |

Set `$env:TARO_TEST_TRACE_PHASES='1'` for a focused run to record driver BEGIN, COMMIT and ROLLBACK dispatch plus transaction elapsed times. Transaction callbacks report acquisition plus BEGIN as one interval. A driver event marks when BEGIN is dispatched so it can be compared with callback entry. Logs contain phase, elapsed time and error classification. The harness keeps the original error internally. For a timed-out run, record the exact schema from the cleanup failure. On the authorized test branch only, a read-only query against `pg_namespace` can list the `telegram_referral_test_` prefix. Review ownership and run provenance before dropping any known stale test schema. Leave all other schemas alone.

```sql
BEGIN READ ONLY;
SELECT nspname FROM pg_namespace WHERE nspname ~ '^telegram_referral_test_[0-9a-f]{32}$';
COMMIT;
```

### Vercel and Neon diagnostics

Use the focused Neon suites above for connection and lock baselines. For deployment smoke checks, use a protected Preview with an isolated database and test bot. Verify the effective function runtime, duration and region in Vercel. For Neon in AWS us-east-2, compare a colocated Preview in cle1. Correlate function timestamps with Neon pooler metrics and the application finalization and recovery logs. The previous one-shot DB route and crash harness are retired.

Before a release, disable the resilience-recover schedule on the archived Preview branch, remove its branch-scoped variables and delete the old test deployments once evidence is retained. Keep the regular authenticated scheduled recovery route and configure a separate schedule only when approved.

The main PostgreSQL connection timeout is 10 seconds. The checkout connection timeout is 2 seconds and its wall budget is 4 seconds. Checkout SQL uses 1.8 seconds per statement and a 0.9-second lock timeout. Expiry recovery uses 1 second per statement and a 0.4-second lock timeout. The managed start and success transactions still rely on the connection, database and function budgets. Validate the function duration against the AI cap plus measured cold startup, reserve and finish overhead and the finalization margin. A quick local query does not establish that a five-second margin covers a cold Neon connection or lock contention.

| Private runtime setting | Default or rollout value |
| --- | --- |
| NUXT_DATABASE_URL | Existing database connection for the chosen environment |
| NUXT_TELEGRAM_READING_STARTS_ENABLED | true. Set false for the paused build |
| NUXT_TELEGRAM_MANAGED_GENERATION_ENABLED | false. Leave false until old traffic is excluded |
| NUXT_TELEGRAM_READING_RECOVERY_SCHEDULED_ENABLED | false. Keep off until the scheduler is approved and validated |
| NUXT_TELEGRAM_READING_RECOVERY_SCHEDULED_SECRET | Empty. External schedulers use a dedicated 43–128 character Bearer secret |
| CRON_SECRET | Existing Vercel path schedule credential, read as fallback if the dedicated scheduler secret is empty |
| NUXT_STARS_OPERATOR_TOKEN and NUXT_STARS_OPERATOR_LABEL | Existing credentials for the manual operator route |
| NUXT_TELEGRAM_BOT_TOKEN and NUXT_TELEGRAM_WEBHOOK_SECRET | Existing Telegram signing and webhook credentials |

For the five-minute target, use a one-minute Vercel Schedules path target with POST and a Bearer CRON_SECRET, or a one-minute external HTTPS scheduler that attaches the dedicated Bearer secret. The worker rejects the Stars operator secret as a scheduler credential. Use one scheduler. Verify the route with the feature off, without authorization and with authorized synthetic work in preview. Set an external request deadline that covers cold connections and one in-flight finalization. Monitor recovered, failed, hasMore and oldestExpiredAgeSeconds, and alert before backlog age reaches five minutes. The admission budget is eight seconds and the worker may be finishing one transaction after that point. Per-statement and row-lock timeouts do not replace a deployed function deadline. Permanently broken rows are deferred for 90 seconds and exact-ID operator and user recovery can still recheck them.

Vercel Schedules is beta. Its Hobby plan allows one run every 15 minutes, while Pro and Enterprise permit one minute with a one-minute jitter window. Legacy Vercel Cron Jobs sends GET and cannot use this POST route directly. Confirm availability in the target project and do not treat the configured interval as a measured SLA. [Vercel Schedules limits](https://vercel.com/docs/schedules/limits), [path target POST and authorization](https://vercel.com/docs/schedules/handle-runs#path-targets), [legacy Cron Jobs](https://vercel.com/docs/schedules/cron-jobs#how-cron-jobs-work)

## B. Stop old starts

1. Use a paused deployment that can read saved results on the **currently installed schema** and serves signed financial webhooks. If the live legacy build has no pause flag, prepare a pause-only bridge from that exact build. Add the gate after its existing saved-result lookup and before any debit. Do not reuse a paused build that already requires columns not yet installed. Test saved-result reads and webhook replay on the bridge before promotion. Block generation POSTs to other deployments at ingress.
2. Protect or retire direct URLs for old Vercel deployments. Inventory external clients and webhook targets. Verify direct requests to every old URL cannot start generation. A flag in a newly built deployment does not change those old deployments. If retiring old credentials is necessary, route webhook through the compatible deployment first and verify retries and order reconciliation.
3. Wait for in-flight legacy calls to drain using the **effective deployed function duration**, plus ingress and observation margin. Check Vercel logs and the legacy advisory-lock sessions in PostgreSQL. Record unresolved old debits for separate review. Do not automatically compensate them.

## C. Migrate and compare

The first five files describe the existing baseline. On an established database, verify that baseline first and apply only missing, approved files.

If the baseline through Stars refunds is already present, the release changes
to verify and apply, in order, are files 6, 7 and 8 below. If all three are
already recorded and their post-migration diagnostics pass, skip DDL. Determine
this from authorized migration records and schema checks in the intended
environment.

1. `server/database/telegram-users.sql`
2. `server/database/migrations/20261009_telegram_referrals_credits.sql`
3. `server/database/migrations/20261202_telegram_stars_credits.sql`
4. `server/database/migrations/20261202_telegram_stars_webhook_incidents.sql`
5. `server/database/migrations/20261205_telegram_stars_refunds.sql`
6. `server/database/migrations/20261207_telegram_reading_generation.sql`
7. `server/database/migrations/20261207_telegram_reading_terminal_guard.sql`
8. `server/database/migrations/20261207_telegram_reading_transition_and_recovery.sql`

For the rollout, use the commands below only after approval and identity verification. The URL for read-only reports may use a different role on the same database. Use identical postgres client timezone and output settings for both snapshots. Store the snapshots securely even though interpretations are hashed. A repeatable-read snapshot gives consistency within one capture. If webhooks change data between captures, reconcile the differences against their exact transactions before proceeding.

```powershell
psql --dbname=$env:TARO_ROLLOUT_READONLY_URL -X -v ON_ERROR_STOP=1 -f server/database/diagnostics/telegram-reading-history.sql
psql --dbname=$env:TARO_ROLLOUT_READONLY_URL -X -A -t -v ON_ERROR_STOP=1 -o rollout-before.txt -f server/database/diagnostics/telegram-reading-rollout-snapshot.sql
# Run the following DDL against the separately verified target, with starts still blocked.
psql --dbname=$env:TARO_ROLLOUT_DDL_URL -X -v ON_ERROR_STOP=1 -c "SET lock_timeout = '2s'" -f server/database/migrations/20261207_telegram_reading_generation.sql
psql --dbname=$env:TARO_ROLLOUT_DDL_URL -X -v ON_ERROR_STOP=1 -c "SET lock_timeout = '2s'" -f server/database/migrations/20261207_telegram_reading_terminal_guard.sql
psql --dbname=$env:TARO_ROLLOUT_DDL_URL -X -v ON_ERROR_STOP=1 -c "SET lock_timeout = '2s'" -f server/database/migrations/20261207_telegram_reading_transition_and_recovery.sql
psql --dbname=$env:TARO_ROLLOUT_READONLY_URL -X -A -t -v ON_ERROR_STOP=1 -o rollout-after.txt -f server/database/diagnostics/telegram-reading-rollout-snapshot.sql
psql --dbname=$env:TARO_ROLLOUT_READONLY_URL -X -v ON_ERROR_STOP=1 -f server/database/diagnostics/telegram-reading-rollout-post.sql
Compare-Object (Get-Content -LiteralPath rollout-before.txt) (Get-Content -LiteralPath rollout-after.txt)
```

| Report | Expected result | Stop condition |
| --- | --- | --- |
| [Historical diagnostics](../server/database/diagnostics/telegram-reading-history.sql) | Existing balances and result ownership are understood. Legacy rows without text or open debits are inventoried. The completion sequence exists and is consistent with used values | Unresolved duplicate or cross-owner financial keys, sequence behind assigned orders, or unexpected debit sources |
| [Before/after snapshot](../server/database/diagnostics/telegram-reading-rollout-snapshot.sql) | Per-row fingerprints agree or every difference matches documented webhook activity. Wallet invariant query is empty | Any unexplained change or purchased/reserved remainder greater than a wallet total |
| [Post-migration checks](../server/database/diagnostics/telegram-reading-rollout-post.sql) | Seven expected columns, identity completion order, three enabled triggers, a validated shape constraint, three ready/valid indexes and no managed debit/closure anomaly | Missing/disabled object, unexpected processing records before activation, or any managed linkage anomaly |

DDL takes table/index locks. Stop on lock timeout or any migration error. Each file commits separately. Record the last completed file and re-run the idempotent missing files after diagnosis. The transition-and-recovery file supersedes the prior trigger definition, so apply the final file last on any full replay. Retain all history.

## D. Deploy paused, then switch

1. Promote the compatible paused build with starts disabled, managed disabled and scheduling disabled. Keep the generation ingress gate. Verify saved-result recovery including legacy, owner isolation, unauthenticated denial on both operator routes, operator dry-run and financial webhook delivery/replay.
2. Prepare a new deployment with managed enabled and starts still disabled. Verify these settings from that build's behavior. Vercel environment changes apply to new deployments, so keep the gate while promoting and ensure old direct URLs remain inaccessible.
3. Promote the single managed deployment with starts enabled, leaving all other generation deployments paused or inaccessible. Remove the ingress generation gate only after the serving alias and all direct routes are verified. Enable the approved schedule only after its separately authenticated preview run and sufficient capacity are confirmed.

## E. Observe after switch

Use one owned test account and one explicit controlled real generation only after approval. Record the UUID, actual start and completion times, opening and closing balance and expected single debit. Repeat recovery for the same UUID and verify the result is stable. Check the post-migration queries, the existing Stars reconciliation procedure and the worker logs. Exercise an approved recovery test fixture in preview before using a production schedule. Watch checkout deadlines, timeouts, referral uniqueness, lease failures and oldestExpiredAgeSeconds.

```powershell
$base = $env:TARO_BASE_URL.TrimEnd('/')
$telegram = @{ 'X-Telegram-Init-Data' = $env:TARO_TEST_INIT_DATA }
$operator = @{ Authorization = "Bearer $env:NUXT_STARS_OPERATOR_TOKEN" }
# Only after approval. Payload is a local JSON fixture with the owned UUID, layout and cards.
$readingId = [guid](Get-Content -Raw -LiteralPath $env:TARO_READING_PAYLOAD_FILE | ConvertFrom-Json).readingId
Invoke-RestMethod -Method Post -Uri "$base/api/telegram/free-reading" -Headers $telegram -ContentType 'application/json' -InFile $env:TARO_READING_PAYLOAD_FILE
Invoke-RestMethod -Method Post -Uri "$base/api/telegram/readings/$readingId/recover" -Headers $telegram
Invoke-RestMethod -Method Post -Uri "$base/api/ops/readings/recover" -Headers $operator -ContentType 'application/json' -Body '{"limit":50}'
```

## Rollback and stop criteria

Stop if there is an unexplained wallet/journal difference, a second debit, foreign data disclosure, a blocked payment path, failed migration, incomplete traffic isolation, significant DB or AI latency regression, rising recovery backlog, or a failed smoke test. Reinstate the generation ingress gate. Promote the recorded compatible paused build, or create a compatible deployment with starts off. Leave the schema, journal, user recovery, operator recovery and financial webhooks in service. Keep a healthy authorized schedule running or switch to bounded manual recovery if the scheduler itself is faulty. Observe remaining processing rows until they finish or expire. Restore traffic only after reconciliation and confirmation that the chosen build understands all managed terminal states. Restoring a database backup or undoing migration fields is an emergency data-recovery decision, separate from application rollback.

## Telegram WebView checklist

- In a small viewport check card selection, first explicit start and stable result after reload, Telegram Back, minimize/reopen and network loss.
- Check a Stars test invoice and return to the same cards. Verify the balance changes after payment and generation waits for a tap.
- Check a failed result and each applicable credit disposition. Confirm double tap and reload preserve one debit. After an explicit retry confirm a different UUID.
- Switch between two test Telegram accounts. Verify previous cards, result and actions do not cross account boundaries.
- Check safe-area controls, Telegram Back and the payment modal on iOS and Android. Use an approved preview and test credentials for pre-launch checks.
