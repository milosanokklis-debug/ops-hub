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
curl -s https://hub.milovonklis.cc/health                             # {"ok":true}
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
curl -s https://hub.milovonklis.cc/health             # {"ok":true}
```

## 2. Access bypass for /p (Zero Trust dashboard)
One more self-hosted application next to `ops-hub devices` and `ops-hub health` (docs/deploy.md):
Access → Applications → Add an application → Self-hosted. Name `ops-hub public`, hostname `hub` . `milovonklis.cc`,
path `p`. Policy: name `bypass`, action Bypass, Include → Everyone. Save.
Check: `curl -s -o /dev/null -w '%{http_code}\n' -X POST https://hub.milovonklis.cc/p/a/x` prints 401 (not a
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

## 5. Summary email: Cloudflare Email Routing
1. Dashboard → milovonklis.cc → Email → Email Routing → Enable (adds the MX and SPF records).
2. Destination addresses → Add the address the summary goes to → click the link in the verification email.
3. In wrangler.toml, uncomment the `[[send_email]]` block (`name = "MAIL"`), commit, deploy.
4. `PUT /v1/settings {"email_to": "<that address>"}` (the website's settings page or the client).

## 6. GitHub webhook (marks a job done when its PR merges)
1. Make the secret in the password manager. `npx wrangler secret put GITHUB_WEBHOOK_SECRET` and paste it at the prompt.
2. For each repo the controller opens PRs in (or once at the account/org level): Settings → Webhooks → Add webhook.
   Payload URL `https://hub.milovonklis.cc/p/github`, Content type `application/json`, Secret: the same value,
   "Let me select individual events" → only **Pull requests**. Save. GitHub's ping should show a green 200.

## 7. MCP endpoint for both Claude accounts
1. Make two different tokens in the password manager (personal, work). `npx wrangler secret put MCP_TOKEN_PERSONAL`
   and paste the first; `npx wrangler secret put MCP_TOKEN_WORK` and paste the second.
2. Claude Code (each account), with a leading space so the shell does not keep it in history (bash with
   HISTCONTROL=ignorespace; zsh with HIST_IGNORE_SPACE):
   ` claude mcp add --transport http ops-hub-personal https://hub.milovonklis.cc/p/mcp --header "Authorization: Bearer <personal token>"`
   (and `ops-hub-work` with the work token where the work lane is used). The header form is preferred: the token
   stays out of URLs and request logs.
3. Claude apps (claude.ai): Settings → Connectors → Add custom connector → URL
   `https://hub.milovonklis.cc/p/mcp/<token>` (the token in the path, since the form takes only a URL). Treat that
   URL as a secret. OAuth is not built; ask for it if a connector refuses the URL form.

## 8. Nightly export bucket

```bash
npx wrangler r2 bucket create ops-hub-backup   # R2 must be enabled on the account first (dashboard → R2)
```
Keep the bucket private (no public access, no custom domain). It holds tasks, events and settings (email_to).
Uncomment the `[[r2_buckets]]` block in wrangler.toml, commit, deploy. Check the next morning:
`npx wrangler r2 object get ops-hub-backup/backups/<YYYY-MM-DD>/tasks.json --remote --pipe | head -c 200`.
Until then each night logs `backup.skipped`.

## 9. External uptime check on /health
Any free monitor works, e.g. UptimeRobot: New monitor → HTTP(s), URL `https://hub.milovonklis.cc/health`,
interval 5 minutes, alert contact: the owner's email or phone. (The hub cannot watch itself being down.)
