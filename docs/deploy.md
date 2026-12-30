# Deploy

> **Deploys run by themselves on the owner's device.** With `hub_deploy` on, the `opsctl update` pass after a merge backs
> up D1, applies the migrations and deploys. The manual deploy steps below are for a device without it, or after a failed
> pass. Secrets and dashboard steps still need the owner.

The hub is one Worker (`ops-hub`) with one D1 database (`ops-hub`), served at https://hub.example.com.

The hostnames in this guide are placeholders (`hub.example.com`). Put your own hostname, `PUBLIC_BASE_URL`, `EMAIL_FROM` and the D1 `database_id` from `wrangler d1 create` into `wrangler.toml` before you deploy.

wrangler must be logged in (`npx wrangler whoami`). Its OAuth login has no Access scope, so the Access
applications are made in the dashboard (below).

## First deploy (done 2026-11-24)

```bash
npx wrangler d1 create ops-hub            # put the database_id in wrangler.toml
npx wrangler d1 migrations apply ops-hub --remote
npx wrangler deploy                       # custom domain hub.example.com, cron * * * * *
curl -s https://hub.example.com/health # {"ok":true}
```

## Later deploys

```bash
npm test
npx wrangler d1 migrations apply ops-hub --remote   # only when migrations/ changed
npm run deploy
```

Deploy only through `npm run deploy` (`scripts/deploy.sh`): it refuses to deploy while the remote D1 database has pending
migrations, so a deploy can't ship code that needs a column the database lacks (2026-12-01: 0012/0013 were unapplied
and `GET /jobs` returned 500). Apply the migrations (back up first), then rerun it.

Cost totals (contract v3.120) need `migrations/0083_job_usage.sql`: deploy within 2 hours of applying it. Until the deploy the
old Worker deletes runs older than 30 days without keeping their numbers; the migration kept those of the next 2 hours.

Fewer reads and pruning (contract v3.34) need `migrations/0022_more_read_indexes.sql` (indexes only) and
`migrations/0023_prune_renew_events.sql` (lets the hourly prune delete `job.renewed` events older than 7 days):
apply 0022 and 0023, then deploy. Building the indexes reads each indexed table once. Without 0023 the prune loop
logs `events are append-only` every hour and deletes nothing; everything else works.

Bounded list progress (contract v3.47) needs no migration: deploy, then after an hour of normal use check
`npx wrangler d1 insights ops-hub` (target: steady reads under 50k rows an hour).

Lane isolation (contract v3.13) needs `migrations/0008_proposal_lane.sql`: apply the migration first, then deploy;
the new Worker fails on proposals without the `lane` column. Steps: [owner-steps.md](owner-steps.md).

Device commands (contract v3.12) need `migrations/0007_commands.sql`: apply the migration first, then deploy. Until
both are done the hub answers 404 to `POST /d/v1/commands/claim` and `POST /d/v1/updates`, and devices drop their
update results. Steps: [owner-steps.md](owner-steps.md).

## Cloudflare Access (dashboard, one time)

Path-level bypass is done with separate Access applications, one per path. The more specific path wins and
inherits nothing from the main application. All three are new; the calendar planner's application is not reused.

Zero Trust dashboard (one.dash.cloudflare.com), team `<your-team>`:

1. Google sign-in. Settings → Authentication → Login methods. If Google is not listed, Add new → Google and
   follow the page (OAuth client id and secret from Google Cloud). Skip if it is already there.
2. Service token for the smoke checks. Access → Service auth → Service Tokens → Create Service Token.
   Name `ops-hub-smoke`, duration as you like. Copy the Client ID and Client Secret now (the secret is shown
   once). Keep them out of the repo.
3. Main application. Access → Applications → Add an application → Self-hosted.
   - Name `ops-hub`. Public hostname: subdomain `hub`, domain `example.com`, path empty.
   - Login methods: Google only (untick the others, such as One-time PIN).
   - Policy 1: name `owner`, action Allow, Include → Emails → your school address.
   - Policy 2: name `smoke`, action Service Auth, Include → Service Token → `ops-hub-smoke`.
   - Save. Open the application again and copy the **Application Audience (AUD) Tag** (Overview tab).
4. Device lane. Add an application → Self-hosted. Name `ops-hub devices`, hostname `hub` . `example.com`,
   path `d/v1`. Policy: name `bypass`, action Bypass, Include → Everyone. Save.
   Requests here carry a device signature, which the Worker checks. An app path covers its subpaths
   (/d/v1/jobs); smoke check 2 fails with a redirect if it does not.
5. Health. Add an application → Self-hosted. Name `ops-hub health`, hostname `hub` . `example.com`,
   path `health`. Policy: name `bypass`, action Bypass, Include → Everyone. Save.

Then store the AUD tag as a Worker secret (done 2026-11-24). It is an identifier rather than a credential, but
as a secret it stays out of the repo (the secret scanner flags it) and survives every deploy:

```bash
npx wrangler secret put ACCESS_AUD   # paste the AUD tag when asked
```

Until `ACCESS_AUD` is set the Worker refuses every /v1 request.

Optional (contract v3.29): so that owner answers, approvals and chat from the personal-planner Work Mode dashboard
are recorded as the owner rather than its service token, set three more Worker secrets:

```bash
npx wrangler secret put OWNER_FORWARD_CLIENT_IDS   # the planner's service-token client id, e.g. <id>.access
npx wrangler secret put OWNER_FORWARD_AUD          # the AUD tag of the planner's own Access application
npx wrangler secret put OWNER_EMAILS               # the owner's email (comma-separated for more than one)
```

The planner and the hub must use the same Access team. With any of the three unset, those calls stay `service:*`.

Contract v3.70: the owner's own site is listed in the `wrangler.toml` var `OWNER_SITE_CLIENT_IDS` (its Access client
id, not a secret). Its calls that carry `X-Owner-Access-Jwt` are recorded as the owner even with the three secrets
above unset: as `person:<the forwarded email>` when the JWT verifies, otherwise as `person:<first OWNER_EMAILS entry>`
(`person:owner` while `OWNER_EMAILS` is unset). A Worker log warning `X-Owner-Access-Jwt not verified for owner site
service:<id>: <reason>` means `OWNER_FORWARD_AUD` or `OWNER_EMAILS` (or `OWNER_FORWARD_CLIENT_IDS`) needs setting.
When the site's client id changes, update this var and ops-controller's `OWNER_SITE_CLIENTS` (or its conf key
`owner_site_clients`).

## Live checks

```bash
npm run build -w packages/client
OPS_HUB_ACCESS_CLIENT_ID=<id> OPS_HUB_ACCESS_CLIENT_SECRET=<secret> node scripts/smoke.mjs | tee smoke-$(date +%F).log
```

Keep the log for the report (smoke-*.log is gitignored). It runs the brief's Done-when checks against the live hub and prints PASS/FAIL per check. The lease check waits
up to 12 minutes for the cron (`--skip-lease` skips it). It registers three throwaway devices named
`smoke-<lane>-<run>` (their keys exist only in memory) and leaves its jobs done or dead under repo `smoke/ops-hub`.
It refuses to run while a real work job is ready, because it claims from the work lane. Run it only while no
work-lane agent is polling the queue: such an agent could claim a smoke job. A failed run can leave a smoke job
claimed; wait 11 minutes (the lease timer) before the next run, which clears ready smoke jobs itself.

The client check from an empty folder:

```bash
gh release download client-v0.7.0 -R milosanokklis-debug/ops-hub -p 'ops-hub-client-*.tgz' --clobber
npm install ./ops-hub-client-0.7.0.tgz
npx ops-hub health --url https://hub.example.com   # ok https://hub.example.com/health
```

## Contract v2 (hub-loops)

```bash
npm test
npx wrangler d1 migrations apply ops-hub --remote   # adds migrations/0002_loops.sql (new tables only)
npx wrangler deploy
```

Then do the owner steps in [owner-steps.md](owner-steps.md): each feature waits for its secret or binding and says
so (an event, or `last_error` on a notification) until then. Nothing in v1 changes behaviour before they are done,
except the changes listed in the table at the top of docs/contract.md.

Rollback: 0002 only adds tables, so the v1 Worker runs on the v2 database. To go back, redeploy the previous
commit (`git switch --detach 4e0c8ab && npx wrangler deploy`). The new tables can stay; dropping them is not needed.

## Contract v3 (hub-jobs-v3)

```bash
npm test
npx wrangler d1 export ops-hub --remote --output ops-hub-before-v3.sql   # backup, outside the repo
npx wrangler d1 migrations apply ops-hub --remote                       # through 0004_jobs_v3.sql
npx wrangler deploy
```

0004 rebuilds `jobs` and `questions` (SQLite cannot change a CHECK) and keeps every row. The v2 Worker runs on the
v3 schema, so apply the migration before the deploy. Details and rollback: [owner-steps.md](owner-steps.md) v3.1.
