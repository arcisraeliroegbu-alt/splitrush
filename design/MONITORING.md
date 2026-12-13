# Monitoring and alerts (P1-3)

What SplitRush watches, how alerts reach you, and what you must set up by hand. **Nothing here works until
the external accounts below are created and tested.** The code only reports; Sentry and UptimeRobot send
the alerts.

## 1. What is in place (code)

| Piece | Where | What it does |
|---|---|---|
| Sentry reporting | `src/monitoring.js`, started first in `server.js` | Off unless `SENTRY_DSN` is set. Masks data before anything is sent (§4). |
| Express errors | `middleware/errorHandler.js` | Every unexpected 500 is reported with the route pattern (`/api/wallet/withdrawals`), method and member id. Expected errors (validation, 4xx) are not. The client still gets only `Internal server error`. |
| Unhandled errors | Sentry defaults | Uncaught exceptions and unhandled promise rejections are reported, and the process then exits as Node does without Sentry. Your process manager (Render, Railway, systemd, pm2) must restart it. |
| Database | `config/database.js` | A broken idle connection is logged and reported (at most every 15 min) instead of crashing the server. |
| Background jobs | `jobs/index.js` | Each run is under a Postgres advisory lock (one instance at a time) and is skipped while the previous run in this process is still going. A failure is logged every time and reported once an hour per job while it keeps failing. "Recovered" is logged when it works again, and runs that did something (or took over a minute) are logged. One failing job never stops another. |
| Item failures inside jobs | refunds, reconciliation, case auto-resolve, escalation, Paystack account requests/sync | These are logged and the job carries on, as before. Each kind is also reported once an hour. |
| Payment webhooks | `paymentService.processWebhook`, `paystackFundingService.processWebhookEvent` | A processing failure is reported (provider, event type, `webhook_events` id; never the payload), then stored as `failed` with `last_error`, and the provider gets a non-2xx so it retries. |
| Email | `emailService.send` (every email) | Provider errors, network errors and "not configured" are reported without recipient or content, once per 15 min per kind. |
| Daily webhook review | `jobs/failedWebhookSummary.js`, 08:00 Africa/Lagos | If any webhook failed or got stuck in the last 7 days: an admin bell notification + the usual notification email to every active admin, and a Sentry warning. Counts and event types only. |
| Health | `GET /health` | `SELECT 1` against PostgreSQL (§5). |

Business rules, payment paths and the webhook checks themselves are unchanged.

### Already in place before this work (checked)

- **Signatures:** Flutterwave uses `verif-hash` with a constant-time compare. Paystack uses `Paystack-Signature` (HMAC-SHA512 of the raw body, 300 s window). A bad signature gets 401, and the event is not stored.
- **Event storage and duplicates:** every verified event is inserted into `webhook_events` with `UNIQUE (provider, provider_event_id)`. A repeat of a `processed` event does nothing, and only a `failed` one is processed again (`attempts` + 1).
- **No trust in the webhook body:** money effects re-verify with the provider's API (Flutterwave verify / Paystack `GET /transaction/verify`). An API error means "uncertain" and the webhook is retried, never treated as failed money. Crediting uses unique references, so a retry cannot pay twice.
- **Earnings release:** it runs in one transaction. A run that fails halfway rolls back completely, and `EARN-AVAILABLE-<fund id>` is unique, so a retry or a second instance cannot release twice. A test covers both.
- **Reconciliation jobs** re-check pending payments and top-ups with the providers on a back-off schedule.

## 2. Environment variables

```
SENTRY_DSN=            # from Sentry (below). Empty = monitoring off.
SENTRY_ENVIRONMENT=    # production | staging (defaults to APP_ENV)
SENTRY_RELEASE=        # optional, e.g. the git commit; defaults to splitrush@<package.json version>
```

Set these on the hosting platform, never in the repository.

## 3. Set up Sentry (manual)

1. **Create an account** at sentry.io. The free Developer plan is enough to start: one user and a monthly error quota (check the current plan limits on Sentry's pricing page).
2. **Create a project:** Projects → Create Project → platform **Node.js** (or Express). Name it `splitrush` and pick a team.
3. **Get the DSN:** Project Settings → Client Keys (DSN). Copy the DSN (`https://…@….ingest.sentry.io/…`).
4. **Production:** on the host, set `SENTRY_DSN=<dsn>` and `SENTRY_ENVIRONMENT=production`, then redeploy. The server log then shows `Error monitoring on (Sentry, environment production)`.
5. **Staging (if you have one):** use the same DSN with `SENTRY_ENVIRONMENT=staging`, or a second project. Issues can be filtered by environment, and alert rules can be limited to `production`.
6. **Test it:** on the server (or locally with the DSN in `.env`), run `npm run monitoring:test`. The issue "SplitRush monitoring test" should appear under Issues within a minute. Resolve it afterwards.
7. **Email alerts.** Installing Sentry does **not** guarantee emails. Check all of these:
   - **Personal settings:** User Settings → Notifications → Issue Alerts must be on, and your email verified.
   - **Alert rules:** Alerts → Create Alert → Issues. Suggested rules, each set to "Send a notification to: Member: you (email)" with environment `production`:
     1. **New issue:** "A new issue is created" → email. New projects usually ship a default high-priority rule like this; make sure it exists and is active.
     2. **Money and jobs:** "The event's tags match `area` equals `webhook`" (one rule), and the same for `area` = `job` → email, action interval 1 hour. Failed webhooks and failing jobs are the alerts that matter most.
     3. **Regressions:** "The issue changes state from resolved to unresolved" → email.
     4. **Daily summary:** "Payment webhooks need checking" is sent as a *warning* message with tag `area=webhook`, so rule 2 covers it. Keep it in mind if you filter by level.
   - **Trigger a test:** from an alert rule's page, use "Send Test Notification" and confirm the email arrives (check spam).
8. **Optional:** add a second team member so alerts reach two people.

The SDK sends no performance traces (no `tracesSampleRate`), so only errors use your quota.

## 4. What is never sent to Sentry

- **Removed from the request:** body, cookies and headers. Only method and URL are kept, and the URL loses its query string and any token-like path part (reset links become `/reset-password/:token`).
- **User:** only the member's id (a UUID). No email, IP or name.
- **Masked text:** email addresses become `[email]` and runs of 6+ digits become `[number]` (verification codes, account numbers, phone numbers) in error messages, extra data and breadcrumbs.
- **Not attached at all:** console output and local variables.
- **Webhooks:** payloads are never attached; only provider, event type and our row id.
- **Email:** recipient, subject and content are never attached.

`test/monitoring.test.js` checks this list.

## 5. Health check and UptimeRobot (manual)

`GET /health` →

- `200 {"status":"ok","database":"ok"}`: the app is up and PostgreSQL answered `SELECT 1`.
- `503 {"status":"error","database":"unavailable"}`: the query failed.
- `503 {"status":"error","database":"timeout"}`: no answer within 2 seconds.

Load is minimal. A result is reused for 5 seconds, and simultaneous requests share one query. While a query is stuck, no new one is started. No credentials, errors or stack traces are ever returned.

**How to verify it checks PostgreSQL** (staging or locally, never production):

1. Visit `/health` and expect 200.
2. Stop PostgreSQL, or start the app with a wrong database in `DATABASE_URL`.
3. Wait 5 seconds and visit `/health` again. Expect 503 `unavailable`, and the log line `[health] database check failed`.
4. Bring the database back. You get 200 again, and the log says `[health] database reachable again`.

**UptimeRobot:**

1. Create a free account at uptimerobot.com.
2. Add New Monitor → type **HTTP(s)**, URL `https://<your-domain>/health`, interval 5 minutes (the free tier's shortest).
3. Optional: use the **Keyword** type with keyword `"status":"ok"` ("alert when keyword not exists"). This also catches a proxy page that answers 200.
4. Alert contacts: add and verify your email (and the mobile app for push alerts if you like). Attach it to the monitor.
5. Test: pause the app or use "Test notification", and confirm the email arrives.

## 6. Failed webhooks

**Every day at 08:00 (Lagos):** if anything failed or got stuck in the last 7 days, active admins get a bell notification and an email: "N payment webhook events … need checking". Sentry also gets a warning. "Stuck" means the event is still at `received` after 30 minutes. A failure that the provider later retries successfully becomes `processed` and drops off the list.

**Details:** run on the server (read-only):

```
npm run webhooks:failed          # last 7 days
npm run webhooks:failed -- 30    # last 30 days
```

**The same query, for psql** (read-only; picks out only the provider reference, never the whole payload):

```sql
SELECT id, provider, event_type, processing_status, attempts, last_error,
       COALESCE(payload->'data'->>'reference', payload->'data'->>'tx_ref') AS reference,
       provider_event_id, received_at, processed_at
  FROM webhook_events
 WHERE (processing_status = 'failed'
        OR (processing_status = 'received' AND received_at < now() - interval '30 minutes'))
   AND received_at > now() - interval '7 days'
 ORDER BY received_at DESC
 LIMIT 200;
```

`received_at` is the time of the last delivery (each retry moves it forward). `last_error` is our error code or message, capped at 300 characters.

**What to do with one:**

1. Look the reference up in the provider's dashboard (Paystack or Flutterwave).
2. Check `/admin/money` and the member's wallet history.
3. Usually nothing is needed:
   - the reconciliation jobs re-check pending payments and top-ups;
   - the Paystack account job looks up deposits whose webhook was missed;
   - the provider keeps retrying.
4. Never credit by hand from the webhook body. Held transfers are resolved on `/admin/money`, which re-verifies first.

## 7. Remaining gaps

- **External setup:** nothing alerts until Sentry, its alert rules and UptimeRobot are set up and tested (§3, §5).
- **Job heartbeat:**
  - A job that silently stops running (for example `RUN_JOBS=false` by mistake, or the worker down) is not detected.
  - A Sentry Cron Monitor or an UptimeRobot heartbeat would cover this. Not built.
- **Logs:**
  - Logs are plain console lines, kept only as long as the host keeps them.
  - There is no log search or retention beyond that.
- **Webhooks that never arrive:**
  - If a provider stops sending webhooks, nothing fails, so nothing is reported.
  - The reconciliation jobs still settle payments; only an admin looking at `/admin/money` would notice the delay.
- **Daily summary:**
  - It goes to admins through the normal notification email job, so it needs Resend working.
  - Its Sentry warning is the backup.
- **Error volume:** on the free Sentry plan, a flood of errors can use up the monthly quota. Reports are throttled per job and per email failure kind, but not per HTTP route.
