> **Deploys run by themselves on the owner's device.** With `hub_deploy` on, the `opsctl update` pass after a merge backs
> up D1, applies the migrations and deploys. The manual deploy steps below are for a device without it, or after a failed
> pass. The steps for secrets, dashboards and the backup timer still need the owner.
> The sections below are the history of past releases, newest first.

# Owner steps for lane isolation (contract v3.13)

Deploy is manual. Back up, apply the migration FIRST, then deploy: the new Worker reads and writes
`proposals.lane`, so it fails on the old schema. 0008 only adds a column with a default, so the Worker running now
keeps working on the new schema. Existing proposals become personal.

```bash
cd projects/ops-hub && git switch main && git pull
npx wrangler d1 export ops-hub --remote --output ops-hub-before-0008.sql   # backup; keep it out of the repo
npx wrangler d1 migrations apply ops-hub --remote                          # 0008_proposal_lane.sql FIRST
npx wrangler deploy                                                        # only after the migration
```

A work-lane device no longer sees personal proposals or the personal permission switches. Turn on
`device_answer_work` / `device_self_approve_work` with `PUT /v1/settings` if a work PC should have those rights.
Client 0.7.0 (lane fields) is released as `client-v0.7.0`:

```bash
cd packages/client && npm pack                                  # ops-hub-client-0.7.0.tgz
gh release create client-v0.7.0 ops-hub-client-0.7.0.tgz --prerelease --title "@ops-hub/client 0.7.0"
```

Rollback: redeploy the previous Worker; the column can stay.

# Owner steps for device commands (contract v3.12)

Deploy is manual. Apply the migration FIRST, then deploy: the new Worker reads and writes the `commands` and
`device_updates` tables. 0007 only adds new tables, so the Worker running now keeps working on the new schema.

```bash
cd projects/ops-hub && git switch main && git pull
npx wrangler d1 export ops-hub --remote --output ops-hub-before-0007.sql   # backup; keep it out of the repo
npx wrangler d1 migrations apply ops-hub --remote                          # 0007_commands.sql FIRST (and 0006 if not yet applied)
npx wrangler deploy                                                        # only after the migration
```

Then the listener's claims stop answering 404 (it retries within an hour) and update results stop being dropped.
Results already in a device's `dropped.log` are lost; nothing replays them. Client 0.6.0 (command calls) is released
as `client-v0.6.0` when callers need it; 0.5.0 was never released, so cut 0.6.0 instead:

```bash
cd packages/client && npm pack                                  # ops-hub-client-0.6.0.tgz
gh release create client-v0.6.0 ops-hub-client-0.6.0.tgz --prerelease --title "@ops-hub/client 0.6.0"
```

Rollback: redeploy the previous Worker; the new tables can stay.

# Owner steps for device permissions (contract v3.11)

Deploy is manual. ORDER IS A HARD RULE: back up, apply the migration FIRST, then deploy. The new Worker reads and
writes `jobs.created_by`, so it fails on the old schema; the Worker running now keeps working on the new schema
(0006 only adds a nullable column).

```bash
cd projects/ops-hub && git switch main && git pull
npx wrangler whoami                                                        # logged in as the owner
npx wrangler d1 export ops-hub --remote --output ops-hub-before-0006.sql   # backup; keep it out of the repo
npx wrangler d1 migrations apply ops-hub --remote                          # 0006_job_created_by.sql FIRST
npx wrangler deploy                                                        # only after the migration
curl -s https://hub.example.com/health                                     # {"ok":true}
```

Then merge and deploy the personal-planner PR (its Settings page shows the two switches only when the hub returns
them). Both switches start off. Client 0.5.0 (device `approveJob` / `rejectJob`, new types) is released as
`client-v0.5.0` when callers need it; until then the docs' download line for 0.5.0 has nothing to fetch:

```bash
cd packages/client && npm pack                                  # ops-hub-client-0.5.0.tgz
gh release create client-v0.5.0 ops-hub-client-0.5.0.tgz --prerelease --title "@ops-hub/client 0.5.0"
```

Rollback: redeploy the previous Worker; it runs on the new schema. The column can stay.

# Owner steps for contract v3 (hub-jobs-v3)

Only the deploy needs the owner. v3 adds no secret and no binding. Push stays off this round.

## v3.1 Back up, migrate, deploy (after the PR merges)

The live database has only `0001_init.sql` applied (checked 2026-11-25 on an export), so this applies 0002, 0003
and 0004 in order. 0004 rebuilds the `jobs` and `questions` tables and keeps every row; it was run on a copy of the
live data first (9 jobs and 3 questions kept, byte for byte, all flow v1).

```bash
cd projects/ops-hub && git switch main && git pull
npx wrangler whoami                                                   # logged in as the owner
npx wrangler d1 export ops-hub --remote --output ops-hub-before-v3.sql   # backup; keep it out of the repo
npx wrangler d1 migrations apply ops-hub --remote                     # 0002, 0003, 0004
npx wrangler deploy
curl -s https://hub.example.com/health                             # {"ok":true}
```

Migrate first, then deploy: the Worker running now keeps working on the v3 schema (every v1 state stays valid and
every new column has a default), so the opsctl controller keeps claiming and completing v1 jobs throughout. Then do
the v2 steps below that are not done yet (Access bypass for /p, secrets); v3 itself needs none of them.

Rollback: redeploy the previous Worker (`git switch --detach <previous main sha> && npx wrangler deploy`); it runs on
the v3 schema. To undo the data change too, D1 Time Travel restores the database to before the migration
(`npx wrangler d1 time-travel restore ops-hub --timestamp <ISO time before the apply>`).

## v3.2 Client 0.4.0
Released by the builder as `client-v0.4.0` on GitHub. Callers update with
`gh release download client-v0.4.0 -R milosanokklis-debug/ops-hub -p 'ops-hub-client-*.tgz'`.

# Owner steps for contract v2 (hub-loops)

Everything below needs the owner's accounts. The hub is built and tested with fakes for each. Until a step is done,
its feature waits and says why (a `*.skipped` event, or `last_error` on a notification); nothing breaks.
Never paste a secret into a chat, a commit or a terminal log. Make each secret in your password manager (its
generator, 32+ random characters), then paste it at the hidden prompt of `npx wrangler secret put <NAME>`.

## 1. Deploy the v2 code (after PR merge)

```bash
cd projects/ops-hub && git switch main && git pull
npx wrangler whoami                                   # logged in as the owner
npx wrangler d1 migrations apply ops-hub --remote     # 0002_loops.sql: new tables only
npx wrangler deploy
curl -s https://hub.example.com/health             # {"ok":true}
```

## 2. Access bypass for /p (Zero Trust dashboard)
One more self-hosted application next to `ops-hub devices` and `ops-hub health` (docs/deploy.md):
Access → Applications → Add an application → Self-hosted. Name `ops-hub public`, hostname `hub` . `example.com`,
path `p`. Policy: name `bypass`, action Bypass, Include → Everyone. Save.
Check: `curl -s -o /dev/null -w '%{http_code}\n' -X POST https://hub.example.com/p/a/x` prints 401 (not a
redirect to the Access login).

## 3. Link and replan secrets

LINK_SECRET is never read again, so it can go straight in without being shown:

```bash
openssl rand -base64 32 | npx wrangler secret put LINK_SECRET     # one-tap links
```
REPLAN_SECRET only matters if settings.replan_url is used. The website needs the same value, so make it in the
password manager and paste it at `npx wrangler secret put REPLAN_SECRET` and into the website's settings.

## 4. Push: Firebase Cloud Messaging (optional; skipped this round)
Phone push is off until this step is done, and nothing waits on it: the website shows every prompt, warning and
summary from `GET /v1/notifications`. Do these steps only when a phone app comes back.

1. console.firebase.google.com → Add project (e.g. `ops-hub`), no Analytics needed.
2. Project settings → General → Add app → Android, with the phone app's package name (from mobile-basic).
   Download `google-services.json` for the app build (that file is not a secret, but keep it out of this repo).
3. Project settings → Service accounts → Generate new private key. Save it to a temporary folder outside any
   synced or repo folder, then, without opening it in an editor:
   `npx wrangler secret put FCM_SERVICE_ACCOUNT < /tmp/<file>.json && rm /tmp/<file>.json`
4. Check: register the phone (the app does POST /d/v1/push/register), then create a test proposal
   (`POST /v1/proposals {"kind":"other","title":"Push test"}`): the phone shows Approve/Reject within a minute.
5. Web push (contract v3.88) needs nothing new on the hub beyond `FCM_SERVICE_ACCOUNT`; the website's Firebase web
   config must come from the same Firebase project.

## 5. Summary email: Cloudflare Email Routing
1. Dashboard → example.com → Email → Email Routing → Enable (adds the MX and SPF records).
2. Destination addresses → Add the address the summary goes to → click the link in the verification email.
3. In wrangler.toml, uncomment the `[[send_email]]` block (`name = "MAIL"`), commit, deploy.
4. `PUT /v1/settings {"email_to": "<that address>"}` (the website's settings page or the client).

## 6. GitHub webhook (marks a job done when its PR merges)
1. Make the secret in the password manager. `npx wrangler secret put GITHUB_WEBHOOK_SECRET` and paste it at the prompt.
2. For each repo the controller opens PRs in (or once at the account/org level): Settings → Webhooks → Add webhook.
   Payload URL `https://hub.example.com/p/github`, Content type `application/json`, Secret: the same value,
   "Let me select individual events" → only **Pull requests**. Save. GitHub's ping should show a green 200.

## 7. MCP endpoint for both Claude accounts
1. Make two different tokens in the password manager (personal, work). `npx wrangler secret put MCP_TOKEN_PERSONAL`
   and paste the first; `npx wrangler secret put MCP_TOKEN_WORK` and paste the second.
2. Claude Code (each account), with a leading space so the shell does not keep it in history (bash with
   HISTCONTROL=ignorespace; zsh with HIST_IGNORE_SPACE):
   ` claude mcp add --transport http ops-hub-personal https://hub.example.com/p/mcp --header "Authorization: Bearer <personal token>"`
   (and `ops-hub-work` with the work token where the work lane is used). The header form is preferred: the token
   stays out of URLs and request logs.
3. Claude apps (claude.ai): Settings → Connectors → Add custom connector → URL
   `https://hub.example.com/p/mcp/<token>` (the token in the path, since the form takes only a URL). Treat that
   URL as a secret. OAuth is not built; ask for it if a connector refuses the URL form.

## 8. Nightly local backup (no paid product)

The hub no longer backs itself up (R2 needs a paid subscription). The owner's PC does it, as the owner's user.
`scripts/backup-local.sh` runs `npx wrangler d1 export ops-hub --remote`, gzips the result into
`~/backups/ops-hub/ops-hub-<UTC date>.sql.gz` and keeps the newest 14. If it fails it exits non-zero, logs
`backup failed` to the journal and writes `~/backups/ops-hub/FAILED` (removed by the next success). Nothing reads FAILED yet: check `journalctl --user -u ops-hub-backup` or that file; a Watchdog check on it is a follow-up.

The repo path must have no spaces. The export briefly blocks writes to the database while it runs (a second or two at this size). Install (needs `npx wrangler login` done once as this user). `scripts/install-backup-timer.sh` writes both units to `~/.config/systemd/user` with this checkout's path and a PATH that finds `npx` (nvm too), makes `~/backups/ops-hub` and runs `systemctl --user daemon-reload` and `systemctl --user enable --now ops-hub-backup.timer`; a re-run changes nothing, and `--dry-run` prints what it would do. The owner-PC `setup.sh` (ops-controller) runs it in its `hub` step, and `opsctl doctor` reports the timer when it is not enabled.
```bash
cd ~/code/ops-hub && npm ci
scripts/install-backup-timer.sh
loginctl enable-linger "$USER"        # run even when not logged in (sudo loginctl enable-linger "$USER" if it asks)
systemctl --user start ops-hub-backup.service && ls -l ~/backups/ops-hub   # test now
systemctl --user list-timers ops-hub-backup.timer                          # next run 03:30
```

### Restore
1. First choice, D1 Time Travel (built in, no extra cost, to the minute; how far back depends on the plan: 7 days free, 30 days paid):
```bash
npx wrangler d1 time-travel info ops-hub
npx wrangler d1 time-travel restore ops-hub --timestamp <ISO time before the damage>
```
2. Second choice, the local file. Restore into a fresh or empty database (create one with
   `npx wrangler d1 create <name>`, then use that name below instead of `ops-hub`); running it on a database that
   still has the tables fails on CREATE TABLE. Afterwards put the new `database_id` in wrangler.toml and redeploy.
```bash
gunzip -k ~/backups/ops-hub/ops-hub-<YYYY-MM-DD>.sql.gz
npx wrangler d1 execute ops-hub --remote --file ~/backups/ops-hub/ops-hub-<YYYY-MM-DD>.sql
```

## 9. External uptime check on /health
Any free monitor works, e.g. UptimeRobot: New monitor → HTTP(s), URL `https://hub.example.com/health`,
interval 5 minutes, alert contact: the owner's email or phone. (The hub cannot watch itself being down.)

## Job repos and cancelling a job

When you create a job, send the repo as `owner/name` (or paste the GitHub URL; the hub keeps `owner/name`). A bare name such
as `personal-planner` is refused with a 422, because the PC listener cannot clone it. To retire a stuck or old job, call
`POST /v1/jobs/<id>/cancel` as the person (client: `cancelJob(id, note)`); the job reads as `cancelled` (stored
as `failed` with a note starting "cancelled"). Real failures still read `failed`. Repeating the call does nothing.
