# Deploying SplitRush (P1-4)

Runbook for running SplitRush on **Render** (owner decision, 13 December 2026), with a staging and a
production copy. It covers setup, deploys, migrations, backups, rollback and recovery.

**Status:** the code, the two Render Blueprints (`render.yaml` = staging, `render.production.yaml`) and the GitHub test
workflow are written; the workflow passes on GitHub (since commit 6a4ed5b). **Nothing on Render has been
created or tested yet.** No Render service, database, backup, point-in-time recovery or
restore exists until you set it up (§3). Don't treat any of it as working until you have done the checks in §8.

Render facts below come from Render's documentation as read on 13 December 2026. Plans and prices change,
so check the linked pages before paying.

---

## 0. How it fits together

```
GitHub push ──> GitHub Actions: tests (.github/workflows/test.yml)
                     │ pass
                     ▼
Render (render.yaml = staging / render.production.yaml, autoDeployTrigger: checksPass)
  build      npm ci --omit=dev
  pre-deploy npm run db:deploy      once per deploy, on a separate machine; a failure cancels the deploy
  start      npm start              refuses to start on the wrong database or with migrations missing
  health     GET /health            must answer 200 (database answers SELECT 1) before traffic moves
```

| Environment | Branch | Render service | Database | APP_ENV |
|---|---|---|---|---|
| Local | any | your computer | local PostgreSQL | development |
| Staging | `staging` | `splitrush-staging` | `splitrush-staging-db` | staging |
| Production | `main` | `splitrush` | `splitrush-db` | production |

Staging and production each have their own database, secrets and Paystack keys (test vs live), and their
own Blueprint file: `render.yaml` (staging, the default Render loads first, so the free file never triggers a card request) and `render.production.yaml` (production). Creating one never
creates or bills the other.

**Staging runs on Render's free plans** (owner decision, 13 December 2026): no pre-deploy step, so its start
command is `npm run db:deploy && npm start` (same command and checks; a failure means the new version never
starts); no disk, so uploads are lost on each redeploy; it sleeps after about 15 idle minutes (the next
request wakes it in about a minute, and jobs pause meanwhile); the free database expires after Render's
free-tier limit and has no backups. Production is paid and uses the pre-deploy step and the disk.

---

## 1. Local development

1. Install Node 22 and PostgreSQL 16 (or newer).
2. `npm install`
3. Copy `.env.example` to `.env` and fill it in. `.env` is ignored by git, so never commit it. Use `APP_ENV=development` and a local `DATABASE_URL`, for example `postgres://postgres:yourpassword@localhost:5432/splitrush`.
4. Create the database:
   - **New, empty database:** `createdb splitrush`, then `npm run db:setup`. This builds it from `db/schema.sql` and records every migration as included.
   - **Your existing database from before tracking:** run `npm run db:baseline` (read-only report). If it looks right, run `npm run db:baseline -- --apply`, then `npm run db:migrate`.
5. `npm run dev`, then open http://localhost:3000. `http://localhost:3000/health` should show `{"status":"ok","database":"ok"}`.
6. `npm test` runs the full suite. It creates and drops its own throwaway databases.

---

## 2. Required environment variables

`.env.example` lists every variable with comments. On Render they're set by the Blueprint file (fixed values),
generated (`JWT_SECRET`), or typed into the Dashboard (`sync: false`). **Never put a real secret in a file
in this repository.**

| Variable | Staging | Production | Notes |
|---|---|---|---|
| `NODE_ENV` | `production` | `production` | from the Blueprint file |
| `APP_ENV` | `staging` | `production` | from the Blueprint file; the database is stamped with it |
| `DATABASE_URL` | from database | from database | Render's **internal** URL (Blueprint `fromDatabase`) |
| `DATABASE_SSL` | `require` | `require` | encrypted; Render's internal certificates can't be verified |
| `UPLOADS_ROOT` | not set (no disk on free) | `/var/data/uploads` | on the persistent disk |
| `APP_URL` | `https://<staging>.onrender.com` | `https://<your domain>` | you type it |
| `JWT_SECRET` | generated | generated | Render generates it |
| `PAYMENT_PROVIDER` | `paystack` | `paystack` | |
| `SEAT_BANK_TRANSFER_ENABLED` | `false` | `false` | wallet-only checkout; no Flutterwave keys needed |
| `PAYSTACK_SECRET_KEY` | `sk_test_…` | `sk_live_…` | you type it |
| `PAYSTACK_WEBHOOK_SIGNING_SECRET` | test `whsec_…` | live `whsec_…` | you type it |
| `PAYSTACK_DVA_PREFERRED_BANK` | `test-bank` | provider slug | production: from Paystack |
| `SUBSCRIPTION_CREDENTIALS_KEY` | its own key | its own key | base64 32 bytes; **keep an offline copy, it can never be lost** |
| `PAYOUT_FINGERPRINT_KEY` | its own key | its own key | **must never change** once used |
| `RESEND_API_KEY`, `EMAIL_FROM` | ✓ | ✓ | production: `EMAIL_FROM` on **your own domain, verified in Resend** (never `@resend.dev`); staging may use the testing sender only with `RESEND_TEST_RECIPIENT` |
| `GOOGLE_CLIENT_ID/SECRET/CALLBACK_URL` | optional | ✓ | callback `https://<domain>/api/auth/google/callback` |
| `SUPPORT_WHATSAPP_NUMBER` | optional | ✓ | |
| `SENTRY_DSN`, `SENTRY_ENVIRONMENT` | ✓ | ✓ | design/MONITORING.md |
| `PAYOUTS_ENABLED` | `true` | `false` until ready | accepts withdrawal requests |
| `RUN_JOBS` | `true` | `true` | one instance, so jobs run there |
| `TRUST_PROXY_HOPS` | `3` | `3` | proxies in front of the app: 3 on Render, measured on staging (15 December 2026); confirm on production, see below |

Generate a key: `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`. Store the
production keys in a password manager. If `SUBSCRIPTION_CREDENTIALS_KEY` is lost, saved login details and
bank account numbers can't be read again.

**Check the visitor address (audit M-9; do this on staging first, then on production).** Sign-in and sign-up
limits count by IP address. If the app sees Render's proxy instead of the visitor, one person's failed
sign-ins would slow everyone down.

1. Sign in as an admin and open `/api/admin/client-ip`. Look up your own public address (search "what is my IP").
2. `addressUsed` must be your public address. If it isn't, find your address in `chain` and set
   `TRUST_PROXY_HOPS` to the `hopsToUseIt` beside it, then redeploy.
3. Check again from a second network (for example mobile data). Never pick a higher number than needed:
   visitors can then fake their address.

**Admin sign-in code.** Admins enter a code emailed to them once per session, so an admin can't work without
email. On staging with Resend's testing sender, the admin's address must be `RESEND_TEST_RECIPIENT`. Keep
at least two admin accounts: appeals and an admin's own records need another admin.

**Safety the code enforces:** staging and production refuse to start, or migrate, against a database on the
same machine (`localhost`), without SSL, or without `NODE_ENV=production`. Each database is stamped with its
environment the first time it is migrated, and a production deploy refuses a database stamped `staging`
(and vice versa). Logs name a database by host and name only, never the password.

**Settings check (audit P1-6, `src/config/productionChecks.js`).** Some missing or wrong settings don't
crash anything; they quietly break a flow. On staging and production the pre-deploy step (`db:deploy`,
before any migration) and the server start refuse these, so the previous version keeps serving:

| Refused | Why it matters |
|---|---|
| `RESEND_API_KEY` or `EMAIL_FROM` missing | Password sign-ups can't be used until the emailed code arrives; resets and notices don't go out. |
| `EMAIL_FROM` on `@resend.dev` (production; staging without `RESEND_TEST_RECIPIENT`) | Resend's testing sender only delivers to one address. |
| `SUBSCRIPTION_CREDENTIALS_KEY` not a base64 32-byte key | Password/Invite-link offers can't take members; payout numbers can't be stored. |
| `PAYOUT_FINGERPRINT_KEY` shorter than 32 characters | Nobody can add a payout account. |
| Paystack: wrong key type (`sk_live_` only in production, never on staging), no `whsec_` signing secret, `test-bank` in production | Webhooks refused / real money on a test site / no dedicated accounts. |
| `DEV_SHOW_EMAIL_CODES=true` in production | Codes would be printed in the logs. |

Warnings only: no `SENTRY_DSN`; in production no `SUPPORT_WHATSAPP_NUMBER` or `SUPPORT_EMAIL`.
Check any environment yourself with `APP_ENV=production NODE_ENV=production npm run config:check` (with
that environment's variables): read-only, prints variable names, never values.

**Keys kept forever.** `SUBSCRIPTION_CREDENTIALS_KEY` and `PAYOUT_FINGERPRINT_KEY` are created once per
environment and never changed (the first only through `npm run credentials:rotate`). Save each in a password
manager the day you create it, labelled with the environment. Losing the first makes saved login details and
bank numbers unreadable; changing the second stops duplicate-account detection from matching old accounts.

---

## 3. First-time setup on Render (staging first, then production)

Costs: staging is free. For production, the pre-deploy step and the disk need a **paid web service**, and
backups/recovery need a **paid database**. Free databases have no recovery at all. Render asks for a card
(billed in US dollars) before creating anything paid.

1. **GitHub:**
   - The repository, a `staging` branch and the "tests" workflow (GitHub → Actions) are in place; the workflow passes.
2. **Render account:** sign up, then connect your GitHub account (Render asks for access to this repository).
3. **Apply the staging Blueprint:**
   - Render Dashboard → New → Blueprint → choose the repository, branch `staging`; leave **Blueprint Path** as `render.yaml` (the staging file). Render lists 1 free web service and 1 free database.
   - Type every `sync: false` value (§2) with **test** Paystack keys.
   - The region is Frankfurt (closest to Nigeria). It can't be changed later.
   - Production later: the same with branch `main` and **Blueprint Path** `render.production.yaml`, live keys, and a paid database.
4. **First deploy:** Render builds, then `npm run db:deploy` runs (staging: as the start command begins; production: as the pre-deploy step). On the new, empty database it creates the schema from `schema.sql` and stamps the environment. Watch the deploy log for `Created the schema and recorded … migrations` and `[startup] database … ready (staging)`.
5. **Check staging** with §8.
6. **Webhooks:**
   - **Paystack:** Dashboard → Settings → API Keys & Webhooks. Set the test-mode URL to `https://<staging>/api/webhooks/paystack` and the live-mode URL to `https://<production domain>/api/webhooks/paystack`.
   - Copy each mode's **webhook signing secret** (`whsec_…`) into that environment's `PAYSTACK_WEBHOOK_SIGNING_SECRET`.
   - **Flutterwave:** none needed while seat bank transfers are off. If you switch `SEAT_BANK_TRANSFER_ENABLED` on later: Flutterwave Dashboard → Settings → Webhooks, URL `https://<domain>/api/webhooks/flutterwave`, secret hash = `FLW_SECRET_HASH`.
   - **Resend:** Domains → Add domain → add the DNS records it shows → wait for "Verified". Then set `EMAIL_FROM` to an address on that domain. Send yourself a sign-up code on staging to confirm.
7. **Custom domain** (production): service → Settings → Custom Domains. Add your domain, create the DNS records Render shows you, and wait for the certificate. Then set `APP_URL` and `GOOGLE_CALLBACK_URL` to it and redeploy.
8. **Google sign-in:** add the production callback URL in Google Cloud Console.
9. **Monitoring:** Sentry and UptimeRobot on `https://<domain>/health` (design/MONITORING.md).
10. **Backups:** do §7.1 now, before real money flows.

**If the production database already exists from before migration tracking** (created by hand with
`schema.sql` and migrations), the first deploy stops with "Run `npm run db:baseline` first". Then:

1. Run `DATABASE_URL=<its external URL> APP_ENV=production NODE_ENV=production npm run db:baseline` from your computer. To reach the database, add your IP under the database's Access Control first, and remove it afterwards.
2. Read the report. If it's right, run it again with `-- --apply`.
3. Redeploy.

---

## 4. Everyday deploys from GitHub

1. Work on a branch and open a pull request into `staging`. GitHub runs the tests.
2. Merge into `staging`. Once the tests pass, Render deploys `splitrush-staging`.
3. Check staging (§8, short version).
4. Open a pull request from `staging` into `main` and merge it. Render deploys production.
5. **Tag the release** on the commit that is now on `main`: `git tag -a vX.Y.Z -m "<what changed>" && git push origin vX.Y.Z`. Each production version is then a named, auditable point in history.
6. Watch the production deploy log, then run the §8 checks.

**Releases and tags.** Render deploys a *branch* (`main` → production), not a tag, so "deploy only from a
tag" means: `main` only ever moves to a commit that was checked on staging, and that commit is tagged
(`git tag --contains <commit>` shows which release is live; Render's deploy list shows the commit). Never
commit straight to `main`. To roll back to a release, use Render's **Rollback** on that deploy (§9), or
`git revert` the newer commits on `main`; don't force-push `main` to an old tag.

A deploy that fails (pre-deploy error, start refused, `/health` not 200 within Render's limit) is cancelled,
and **the previous version keeps serving**. With a disk attached, Render can't do zero-downtime deploys, so
expect a short pause during each production deploy.

---

## 5. Database migrations

**Rules (unchanged from CLAUDE.md, plus tracking):**
- Every schema change is a new file `db/migrations/NNN_name.sql` **and** the same DDL in `db/schema.sql`.
- Never edit a migration that has been applied anywhere. Fix it with a new one. `db:status` flags edited files.
- Wrap each file in `BEGIN; … COMMIT;`. The runner replaces those with its own transaction that also records the file, so a failure leaves nothing behind.
- A file that can't run in a transaction (`CREATE INDEX CONCURRENTLY`) starts with `-- migrate:no-transaction`.
- **Keep changes additive** (add columns/tables; remove old ones in a later release). Then an app rollback (§9) still works with the newer schema.

**Commands** (run locally, or against staging/production with that environment's variables):

| Command | What it does |
|---|---|
| `npm run db:status` | Read-only: every file, applied when and how, pending ones, the environment stamp. |
| `npm run db:deploy` | The pre-deploy step. Empty database → create it from schema.sql. Tracked → apply pending. Untracked → refuse. |
| `npm run db:migrate` | Apply pending migrations, in order, one transaction each. Exit code 1 on any failure. |
| `npm run db:baseline` | For a database from before tracking: checks each migration's tables, columns, indexes, constraints and triggers against the real schema. Read-only unless `-- --apply`. |
| `npm run db:setup` | Empty database only: schema.sql + every migration recorded. (`db:init` does the same.) |
| `npm run db:verify` | Read-only counts, money totals and newest timestamps, for comparing a backup or restore. |

Only one migration run can work at a time (a PostgreSQL advisory lock); a second one waits up to 60 seconds.
Each migration waits at most 15 seconds for a busy table, then fails cleanly; retry the deploy at a quieter
time. The app itself **never** runs migrations. On start it only checks: staging/production refuse to start
while any migration is pending or the database is stamped for another environment, and development only warns.

**Baseline verdicts:**
- `present`: every object the file creates exists (and everything it drops is gone).
- `absent`: none are there yet. Left for `db:migrate`.
- `partial`: some are there. Never recorded automatically: check by hand, then `--accept <file>`.
- `unknown -> …`: the file only changes data (e.g. 012). It follows the next checkable file.
- Data changes (UPDATE/INSERT) can't be verified. The report marks those files.
- Known case: a database built from `schema.sql` before 13 December 2026 shows **006 partial**, because its owner rule had an automatic name. Accept 006 (`--accept 006_admin_mvp.sql`); migration 024 then gives the rule its proper name.

---

## 6. Database connection and SSL

- **Use Render's internal URL.** Render fills `DATABASE_URL` from `fromDatabase`, and the database's `ipAllowList: []` blocks the internet entirely.
- **SSL on Render:**
  - The internal connection optionally supports TLS with self-signed certificates.
  - External connections are always encrypted, and Render rejects `sslmode=disable`.
- **SSL in the app:** `DATABASE_SSL=require` makes the app always encrypt and not verify the certificate. Verification isn't possible on the internal URL.
- **SSL settings in the URL:** they're removed when `DATABASE_SSL` decides, so the two can never conflict. In development, the URL alone decides.
- **Another provider** (Neon, Supabase, DigitalOcean): use its connection string as `DATABASE_URL`, with `DATABASE_SSL=verify`. If its certificate isn't publicly trusted, add `DATABASE_SSL_CA=<their CA PEM>`.
- **Not yet verified:** that the internal connection really is encrypted. Check on staging once with `SELECT ssl, version FROM pg_stat_ssl WHERE pid = pg_backend_pid();`, using Render's database Shell or psql from the web service Shell. Expect `ssl = t`.

---

## 7. Backups and restore

### 7.1 What to switch on (manual, Render Dashboard)

| What | Where | Render says (13 Dec 2026) |
|---|---|---|
| **Point-in-time recovery (PITR)** | Paid database plans only | Hobby workspace: past **3 days**; Pro or higher: past **7 days**. Not within the last 10 minutes. |
| **Logical backups (exports)** | Database → Recovery → Create export | Kept **7 days** whatever the plan. Download as `.dir.tar.gz`. Not for free databases. |
| **Disk snapshots** (uploads) | Automatic for disks | Every 24 hours, kept 7 days. |

**Recommendations:**
- Use a **paid** production database. A free database has no recovery at all.
- Use a **Pro workspace** if 7 days of PITR matters to you; Hobby gives 3 days.
- **Your own off-Render copy**, because Render keeps exports for only 7 days, and *"Render does not retain backups or snapshots of a deleted database instance"*:
  - At least weekly, and before every risky change, click **Create export**.
  - Download it and store it encrypted outside Render (an encrypted cloud drive), kept for at least 90 days.
  - Delete older copies on a schedule. Exports contain personal and financial data.
- **Never delete the production database.** Lock down who can do that in the Render workspace.

### 7.2 Taking a backup now

Render Dashboard → `splitrush-db` → Recovery → **Create export**. Wait, then **Download** (`.dir.tar.gz`).
Only one export can run at a time.

### 7.3 Restoring into a SEPARATE database (never over production)

**From PITR:**
1. Database → Recovery → choose a time.
2. Render creates a **new** database instance. Production is untouched.

**From an export file:**
1. Create a new empty database: a new Render Postgres in Frankfurt, or locally with `createdb splitrush_restore`.
2. Unpack the export (`tar -xzf <file>.dir.tar.gz`). It unpacks to a directory.
3. Run `pg_restore --no-owner --no-acl --dbname "<restore database URL>" <unpacked directory>`. Use pg_restore from the same PostgreSQL major version or newer.

### 7.4 Checking the restored copy

1. Point a terminal at the restored copy: `DATABASE_URL=<restored URL> APP_ENV=<environment it came from> NODE_ENV=production npm run db:verify`. Use `APP_ENV=development` and no `NODE_ENV` for a local copy.
2. Run the same against production (or keep the output from just before the incident) and compare:
   - user and wallet counts;
   - the spending/earnings/pending totals;
   - ledger and wallet-transaction counts and totals;
   - the newest timestamps. They show the moment the copy stops.
3. Run `npm run db:status`: no pending migrations, and the environment stamp is right.
4. Optionally, start the app locally against the copy (`APP_ENV=development`, `RUN_JOBS=false`!) and look at a few accounts.

**Practise this once on staging before launch**, and write down how long it took.

---

## 8. Deployment verification checklist

After every production deploy (✓ quick, ★ also after setup changes):

- ✓ Render deploy log: `db:deploy` says "Up to date" or lists the migrations applied, and there's no `FAILED`.
- ✓ Log line `[startup] database <host>/<name> ready (production)`.
- ✓ `https://<domain>/health` → 200 `{"status":"ok","database":"ok"}`.
- ✓ The home page loads and you can sign in; Explore shows offers.
- ✓ Sentry: no new errors in the 10 minutes after the deploy.
- ✓ The deployed commit is tagged (`git tag --contains <commit>`).
- ★ `npm run config:check` (with production variables) shows no problems.
- ★ A real sign-up on production receives its 6-digit code from your own domain.
- ★ Paystack → Webhooks shows the last delivery to `/api/webhooks/paystack` as successful (200).
- ★ `npm run db:status` (with production variables) shows 0 pending and stamp `production`.
- ★ SSL check from §6 shows `ssl = t`.
- ★ Upload a category icon in admin, redeploy, and check that it's still there (the disk works).
- ★ Paystack test (staging): Add money with the test bank and check the wallet is credited.
- ★ UptimeRobot shows the monitor up; the Sentry test (`npm run monitoring:test`) arrived.
- ★ An export exists (§7.2) and has been downloaded at least once.

---

## 9. Rolling back the application

1. Render Dashboard → the service → Events/Deploys → pick the last good deploy → **Rollback**. Or revert the commit on `main` and let it deploy.
2. **Migrations aren't undone by a rollback.** The older code runs on the newer schema, which works when migrations are additive (§5). The older code's start check only looks for its *own* migration files, so newer recorded ones don't stop it.
3. If a migration itself was the problem, write a **new forward migration** that fixes it, and deploy that. Never delete rows from `schema_migrations` or edit applied files.
4. If data was damaged, go to §10.

---

## 10. Database recovery (production)

1. **Stop changes:**
   - Service → Settings → **Maintenance mode** on, so visitors see a maintenance page.
   - Or suspend the service, and set `RUN_JOBS=false` so no job writes.
2. **Find the time** just before the damage (Sentry, logs, `audit_logs`).
3. **Recover into a new database** (§7.3, PITR at that time) and **check it** (§7.4).
4. **Switch over:**
   - In the service's Environment, point `DATABASE_URL` at the recovered database's internal URL.
   - Update `render.production.yaml`'s `fromDatabase.name` too, so the next Blueprint sync agrees.
   - The recovered copy keeps the `production` stamp, so the app accepts it.
5. **Deploy** (pre-deploy runs `db:deploy`; nothing should be pending), check §8, then turn maintenance mode off.
6. **Reconcile the gap.** Anything that happened between the recovery time and the switch-over is **not** in the recovered database:
   - **Paystack top-ups:** compare Paystack's dashboard (Transactions) with `paystack_deposits` after the recovery time. The Paystack account job and the requery look missed deposits up again, but check each one.
   - **Withdrawals paid by hand** after that time: re-approve them in `/admin/withdrawals` with the same bank reference.
   - **Sign-ups, joins and refunds** in the gap: users may need to repeat them. Contact affected users.
   - Keep the old database until you're sure; then delete it deliberately.
7. Write down what happened and how long each step took.

---

## 11. Troubleshooting

| Message | Meaning and fix |
|---|---|
| `FAILED: This database was set up before migrations were tracked` | Run `db:baseline` (§3, §5) once. |
| `FAILED: This database is empty` (from `db:migrate`) | Use `db:deploy` or `db:setup`. |
| `FAILED: … failed at line N: …. It was rolled back` | The migration has an error. Nothing from it was applied; fix it with a new commit (it was never applied, so editing it is fine) and redeploy. |
| `… (a table was busy; try again in a quieter moment)` | A long query held a lock for 15 s. Redeploy later. |
| `Another migration run is still in progress` | Two deploys overlapped. Wait and redeploy. |
| `This database belongs to "staging", but APP_ENV is "production"` | Wrong `DATABASE_URL`. Fix the environment; nothing was changed. |
| `APP_ENV=production must not use a database on this machine` | `DATABASE_URL` points at localhost. Use Render's database URL. |
| `[startup] database not ready: migrations not applied …. Not starting.` | The pre-deploy step didn't run or failed. Check the pre-deploy command is `npm run db:deploy` (paid plan). |
| `does not support SSL connections` | Local database with `DATABASE_SSL=require`. Leave `DATABASE_SSL` empty in development. |
| `self-signed certificate` | `DATABASE_SSL=verify` against Render's internal URL. Use `require`. |
| `/health` 503 `unavailable` / `timeout` | The database is down or unreachable: check the database's status page in Render. |
| Uploaded icons disappear after a deploy | `UPLOADS_ROOT` isn't set or the disk isn't attached (paid plan). |
| `Missing required env var: …` at start | Set it in the service's Environment and redeploy. |
| `FAILED: Settings to fix before this deploy:` (pre-deploy) | Listed variables are missing or wrong (§2 settings check). Fix them in the Environment and redeploy; nothing was migrated. |
| Sign-up codes never arrive | `EMAIL_FROM` is not on a domain verified in Resend, or Resend shows a bounce: Resend → Emails/Logs. |
| Paystack deposits only appear after a delay | Webhooks are refused or not configured: check `PAYSTACK_WEBHOOK_SIGNING_SECRET` matches the mode's `whsec_` and the webhook URL (§3 step 6). The polling job still credits them. |
| Deploy waits on GitHub checks | The tests failed or are still running: see GitHub → Actions. |

---

## 12. Still open before launch (manual)

- Create the Render workspace and the staging Blueprint (free), then production (paid service, database and disk).
- Verify on staging: the SSL check and a Paystack test top-up. Staging is free (no disk, no backups), so do the disk check and a full restore drill (§7.3–7.4) on production before opening it to the public.
- Set up a regular off-Render export copy (§7.1).
- Decide whether production needs a Pro workspace (7-day PITR) or Hobby (3-day).
- Verify a sending domain in Resend and set `EMAIL_FROM` on it (§3 step 6).
- Create both permanent keys per environment and store them in a password manager (§2).
- Set the Paystack webhook URL and signing secret in test mode (staging) and live mode (production).
