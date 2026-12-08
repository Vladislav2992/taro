# Taro — временная проверка остановки функций Vercel

Используйте ветку `test/vercel-resilience` только в отдельном Vercel-проекте с включённой Deployment Protection. Подключите тестового бота, закройте доступ посторонним и используйте уникальный URL каждого Preview. Пара `telegramId` и `readingId` задаётся на сервере. Маршруты сохраняют штатную авторизацию.

## Изоляция и фактическая длительность

1. Подготовьте в отдельном проекте Neon в AWS `us-east-2` базу `taro_resilience_<суффикс>` с актуальной схемой приложения и SQL-ролью `taro_resilience`. У роли должны быть штатные прикладные права только в этой изолированной базе. Сверьте идентичность базы с Vercel Preview в настройках проекта и используйте отдельную read-only роль для снимков. Используйте тестового Telegram-пользователя без реферала и Stars-пакетов, с доступным бонусным кредитом. Снимите исходный баланс. Для следующих опытов используйте новый UUID и проверьте баланс заново.
2. Внесите переменные ниже только в Preview, включите системные переменные Vercel и проверьте, что цель отличается от production, работающего Mini App и ветки `autotests`. Разрешите доступ к Preview через Deployment Protection. В штатный Vercel-проект и в ветки релиза тестовую сборку не направляйте.
3. После отдельного согласования создайте Preview в `cle1` через `vercel deploy --regions cle1` в проверенном связанном проекте. Сохраните уникальный URL. `vercel inspect <url> --json` или раздел Functions у **конкретного deployment** должен показать для Nitro-функции, обслуживающей `/api/telegram/free-reading`, **45 секунд** и регион `cle1`. Локально это значение записывается в `.vercel/output/functions/__fallback.func/.vc-config.json` при сборке с флагом. Перед каждым опытом проверьте значение на платформе. Ожидание на точке остановки — **55 секунд**. Если платформа не остановит запрос, приложение запишет `platform_timeout_missing` и вернёт 503. Такой опыт считается недействительным. [Vercel inspect](https://vercel.com/docs/cli/inspect) · [Максимальная длительность](https://vercel.com/docs/functions/configuring-functions/duration) · [Vercel regions](https://vercel.com/docs/regions)

Исходные параметры бизнес-логики — верхний тайм-аут LLM 105 с, аренда 150 с, резерв под финализацию 5 с. На этой сборке для выбранного запроса используется фиксированный синтетический ответ. Существующий deployment нужно проверять отдельно по метаданным конкретной функции.

| Приватная переменная Preview | Значение |
| --- | --- |
| `TARO_RESILIENCE_BUILD` | `1` во время сборки. Без него Nitro компилирует код с выключенной диагностикой и без тестового лимита. |
| `TARO_RESILIENCE_ENABLED` | `true`. В дополнение к этому приложение требует системные `VERCEL=1` и `VERCEL_ENV=preview`. |
| `TARO_RESILIENCE_DB_IDENTITY` | Точный host/database из отдельного проекта Neon, без `-pooler`. Например `ep-example.us-east-2.aws.neon.tech/taro_resilience_trial`. |
| `NUXT_DATABASE_URL` | URL pooled Neon в `us-east-2` для роли `taro_resilience`, без query-параметров. Проверка TLS включена клиентом. |
| `TARO_RESILIENCE_TELEGRAM_ID` | Числовой ID тестового пользователя. |
| `TARO_RESILIENCE_READING_ID` | Новый UUID в нижнем регистре для конкретного опыта. |
| `TARO_RESILIENCE_STAGE` | `after_reserve_commit`, `before_save` или `after_success_commit`. |
| `NUXT_TELEGRAM_BOT_TOKEN` | Секрет тестового бота. |
| `NUXT_TELEGRAM_MANAGED_GENERATION_ENABLED` | `true`. |
| `NUXT_TELEGRAM_READING_STARTS_ENABLED` | `true`. |
| `TARO_RESILIENCE_SCHEDULER` и `NUXT_TELEGRAM_READING_RECOVERY_SCHEDULED_ENABLED` | Оставить выключенными для ручных опытов. Включить обе через `true` только для отдельного опыта с расписанием. |
| `CRON_SECRET` | Только для планировщика. Отдельный случайный секрет длиной 43–128 символов из `[A-Za-z0-9_-]`. |

## Ручной запуск

На каждый опыт создайте новый Preview с нужными значениями stage и UUID. Используйте свежий `window.Telegram.WebApp.initData` из тестового Mini App и штатный JSON тела генерации с валидными `layout` и `cards`. Храните строку авторизации и, если нужен, секрет обхода Deployment Protection в окружении локального процесса PowerShell 7. Для основного запроса клиент ждёт 75 секунд.

```powershell
$base = $env:TARO_RESILIENCE_PREVIEW_URL.TrimEnd('/')
$id = ([guid]$env:TARO_RESILIENCE_READING_ID).ToString()
$headers = @{ 'X-Telegram-Init-Data' = $env:TARO_TEST_INIT_DATA }
if ($env:TARO_VERCEL_PROTECTION_BYPASS) {
  $headers['x-vercel-protection-bypass'] = $env:TARO_VERCEL_PROTECTION_BYPASS
}
$payload = Get-Content -Raw -LiteralPath $env:TARO_READING_PAYLOAD_FILE | ConvertFrom-Json -AsHashtable
$payload.readingId = $id
$response = Invoke-WebRequest -SkipHttpErrorCheck -Method Post -TimeoutSec 75 `
  -Uri "$base/api/telegram/free-reading" -Headers $headers -ContentType 'application/json' `
  -Body ($payload | ConvertTo-Json -Depth 30 -Compress)
[pscustomobject]@{ HTTP = [int]$response.StatusCode
  VercelTimeout = $response.Content -match 'FUNCTION_INVOCATION_TIMEOUT' }
```

Сопоставьте UUID, `stop_reached` и тайм-аут в логах Vercel. Общий 504 без нужной точки остановки не подтверждает сценарий. Снимите состояние БД сразу после тайм-аута, затем после recovery. `B` — исходный доступный баланс.

| Точка | После 504 | После восстановления |
| --- | --- | --- |
| `after_reserve_commit` | `processing`, текста нет, lease и владелец сохранены. Баланс `B−1`, один `free_credit_spend=-1`. | До истечения аренды — 202. После — `failed/lease_expired`, `credited`, баланс `B`, ровно одна `generation_refund=+1`. |
| `before_save` | Те же БД и журнал. Лог подтверждает достижение точки после получения синтетического текста. | Тот же исход после истечения аренды. |
| `after_success_commit` | `completed`, сохранённый синтетический текст. Lease и владелец очищены. Баланс `B−1`, одна операция списания. | 200 и тот же текст при каждом повторе. Компенсации нет, баланс `B−1`. |

Дождитесь истечения по `clock_timestamp()` в Neon. Для одного `processing` после истечения отправьте пять запросов параллельно. Для `completed` выполните этот же блок отдельно. Он выводит HTTP, состояние, результат компенсации и число различных хешей сохранённого текста без вывода самого текста.

```powershell
$uri = "$base/api/telegram/readings/$id/recover"
$runs = 1..5 | ForEach-Object -Parallel {
  $h = $using:headers
  $reply = Invoke-WebRequest -Method Post -Uri $using:uri -Headers $h -TimeoutSec 60 -SkipHttpErrorCheck
  $state = if ($reply.StatusCode -in 200,202) { $reply.Content | ConvertFrom-Json }
  $digest = if ($state.interpretation) {
    [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData(
      [Text.Encoding]::UTF8.GetBytes($state.interpretation)))
  }
  [pscustomobject]@{ Http = [int]$reply.StatusCode; Status = $state.status
    CreditOutcome = $state.creditOutcome; Digest = $digest }
} -ThrottleLimit 5
$runs | Select-Object Http, Status, CreditOutcome
@($runs.Digest | Where-Object { $_ } | Sort-Object -Unique).Count
```

При конкуренции отдельный 503 допустим, если контрольный вызов после снятия блокировки подтвердит терминальное состояние и единственную компенсацию. Для успешного случая ожидаются пять `completed` и один хеш. Выполните затем ещё одно контрольное чтение. Сверьте баланс и журнал по строкам `telegram_users`, `telegram_readings` и `telegram_credit_transactions` через read-only роль. Для журнала ограничьте запрос одновременно владельцем и `source_id` выбранного UUID, зафиксируйте тип, сумму и количество строк. Для расклада снимите состояние, причину, наличие текста, наличие владельца, `lease_expires_at` и `finalized_at`.

Снимок через `psql` с параметрами `-v reading_id=<UUID> -v telegram_id=<ID>`. Для тестового пользователя без Stars `free_readings_balance` совпадает с доступным балансом.

```sql
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SELECT current_database(), clock_timestamp() AS db_now;
SELECT free_readings_balance FROM telegram_users WHERE telegram_id = :'telegram_id';
SELECT generation_state, failure_reason, NULLIF(interpretation, '') IS NOT NULL AS has_text,
       generation_owner IS NOT NULL AS has_owner, lease_expires_at, finalized_at
FROM telegram_readings WHERE reading_id = :'reading_id'::uuid AND telegram_id = :'telegram_id';
SELECT operation_type, amount, count(*) AS rows
FROM telegram_credit_transactions WHERE telegram_id = :'telegram_id' AND source_id = :'reading_id'
GROUP BY operation_type, amount ORDER BY operation_type, amount;
COMMIT;
```

## Отдельный запуск по расписанию

1. Используйте новый UUID и `after_reserve_commit`. Включите обе переменные планировщика. Оставьте приватный секрет `NUXT_TELEGRAM_READING_RECOVERY_SCHEDULED_SECRET` пустым, чтобы штатный обработчик использовал передаваемый Vercel `CRON_SECRET`.
2. Для этого Preview в конфигурации **только временного проекта** объявите Vercel Schedules path target. Например, добавьте временный `vercel.json` с `{"schedules":{"resilience-recover":{"schedule":"*/15 * * * *","path":"/api/internal/readings/recover","requestMethod":"POST"}}}`. До запуска подтвердите, что расписание привязано к нужному Preview и настройка Deployment Protection допускает вызов планировщиком. Legacy Vercel Cron использует GET. [Vercel Schedules в Preview](https://vercel.com/changelog/vercel-schedules-is-now-in-public-beta) · [Path target и CRON_SECRET](https://vercel.com/docs/schedules/handle-runs#path-targets)
3. Получите 504 генерации и подтвердите `processing` в read-only снимке. Дождитесь истечения аренды и первого фактического запуска по расписанию после неё без клиентских или операторских recovery-вызовов. Зафиксируйте запись расписания, лог `scheduled_recovery` по тому же UUID, `recovered=1` и состояние `failed/lease_expired` с одной компенсацией. До появления записи возможен `not_found`, до истечения аренды — нулевое восстановление. Следующий запуск не должен создать вторую компенсацию.
4. Если в проекте недоступен защищённый path target, внешний планировщик может отправить тот же POST с заголовками Bearer и Deployment Protection bypass. Результат такого прогона относится к доставке внешним планировщиком.

## Журнал и удаление

Фильтруйте логи по `taro_vercel_resilience` и UUID. `acquire` измеряет получение соединения из пула, включая подключение при холодном пуле. `sql` измеряет каждую операцию без вывода текста запроса или параметров. `transaction` охватывает BEGIN, тело и COMMIT либо ROLLBACK, `transaction_body` — тело. Ожидание остановки начинается после выхода из транзакции. `recovery_result` показывает итог пользовательского или запланированного восстановления.

После проверки выключите расписание, удалите все аварийные Preview по их уникальным URL, удалите тестовые переменные, отзовите доступ к базе, токены и выделенный bypass, затем удалите изолированное окружение после сохранения обезличенных замеров. Удалите временный `vercel.json`, если он создавался. Ветка предназначена для удаления целиком после проверки. Release-сборку создавайте с обычной ветки.
