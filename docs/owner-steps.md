# Owner steps for contract v2 (hub-loops)

Everything below needs the owner's accounts. The hub is built and tested with fakes for each. Until a step is done,
its feature waits and says why (a `*.skipped` event, or `last_error` on a notification); nothing breaks.
Never paste a secret into a chat, a commit or a terminal log. Use `wrangler secret put`, which prompts for the value.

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

```bash
openssl rand -base64 32 | npx wrangler secret put LINK_SECRET     # one-tap links
openssl rand -base64 32 | npx wrangler secret put REPLAN_SECRET   # only if settings.replan_url is used
```

## 4. Push: Firebase Cloud Messaging
1. console.firebase.google.com → Add project (e.g. `ops-hub`), no Analytics needed.
2. Project settings → General → Add app → Android, with the phone app's package name (from mobile-basic).
   Download `google-services.json` for the app build (that file is not a secret, but keep it out of this repo).
3. Project settings → Service accounts → Generate new private key. Then, without opening it in an editor:
   `npx wrangler secret put FCM_SERVICE_ACCOUNT < ~/Downloads/<file>.json && shred -u ~/Downloads/<file>.json`
4. Check: register the phone (the app does POST /d/v1/push/register), then create a test proposal
   (`POST /v1/proposals {"kind":"other","title":"Push test"}`): the phone shows Approve/Reject within a minute.

## 5. Summary email: Cloudflare Email Routing
1. Dashboard → milovonklis.cc → Email → Email Routing → Enable (adds the MX and SPF records).
2. Destination addresses → Add the address the summary goes to → click the link in the verification email.
3. In wrangler.toml, uncomment the `[[send_email]]` block (`name = "MAIL"`), commit, deploy.
4. `PUT /v1/settings {"email_to": "<that address>"}` (the website's settings page or the client).

## 6. GitHub webhook (marks a job done when its PR merges)
1. `openssl rand -hex 32` → copy it once, then `npx wrangler secret put GITHUB_WEBHOOK_SECRET` and paste.
2. For each repo the controller opens PRs in (or once at the account/org level): Settings → Webhooks → Add webhook.
   Payload URL `https://hub.milovonklis.cc/p/github`, Content type `application/json`, Secret: the same value,
   "Let me select individual events" → only **Pull requests**. Save. GitHub's ping should show a green 200.

## 7. MCP endpoint for both Claude accounts
1. `openssl rand -hex 32 | npx wrangler secret put MCP_TOKEN_PERSONAL` and the same for `MCP_TOKEN_WORK`
   (two different values; keep each in your password manager).
2. Claude Code (each account): `claude mcp add --transport http ops-hub-personal https://hub.milovonklis.cc/p/mcp --header "Authorization: Bearer <personal token>"`
   (and `ops-hub-work` with the work token where the work lane is used).
3. Claude apps (claude.ai): Settings → Connectors → Add custom connector → URL
   `https://hub.milovonklis.cc/p/mcp/<token>` (the token in the path, since the form takes only a URL). Treat that
   URL as a secret. OAuth is not built; ask for it if a connector refuses the URL form.

## 8. Nightly export bucket

```bash
npx wrangler r2 bucket create ops-hub-backup
```
Uncomment the `[[r2_buckets]]` block in wrangler.toml, commit, deploy. Check the next morning:
`npx wrangler r2 object get ops-hub-backup/backups/<YYYY-MM-DD>/tasks.json --remote --pipe | head -c 200`.
Until then each night logs `backup.skipped`.

## 9. External uptime check on /health
Any free monitor works, e.g. UptimeRobot: New monitor → HTTP(s), URL `https://hub.milovonklis.cc/health`,
interval 5 minutes, alert contact: the owner's email or phone. (The hub cannot watch itself being down.)
