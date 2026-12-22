# ops-hub

The hub every other part talks to: tasks, the job queue for coding work, an append-only event log, and device
heartbeats. One Cloudflare Worker with one D1 database, at https://hub.example.com. It uses no model.

- Devices call `/d/v1/*` with an Ed25519 signature (see packages/client/README.md for the string to sign).
- People and websites call `/v1/*` behind Cloudflare Access (Google sign-in, or a service token).
- `GET /health` has no auth.
- A cron every minute returns expired job leases to the queue (dead after 3 attempts) and runs the loops (morning
  summary, progress checks, warnings, evening check-in, ops alerts).
- `/p/*` holds the public routes with their own proof: one-tap links, the GitHub webhook, the MCP endpoint.

The current API (job states, flag kinds, every route) is [docs/api.md](docs/api.md), generated from the code. The
changelog, with the rules and shapes, is the Shared contract in [docs/contract.md](docs/contract.md) (v3: coding jobs
with qualifying, approval, building and review stages, flags, question audiences and a progress log; v1 jobs keep
working unchanged).

A v3 job may be created without a repo: the Qualifier picks the main repo at qualify (`repo` beside
`related_repos`), reads show `repo: null` until then, and approving a job still without one is 409 `no_repo`
(contract v3.51).

## Develop

```bash
npm install
npm test            # vitest: Worker tests in workerd with a local D1, client tests in Node
npm run typecheck
npm run docs:api    # rewrite docs/api.md after a route, state or flag kind change
npx wrangler dev
```

Code: `src/index.ts` (entry, routing, cron), `src/auth.ts` (device signature, Access token), `src/routes/*`
(one file per area), `src/lease.ts` (lease timer), `migrations/` (D1 schema).

## Client package

`@ops-hub/client` in packages/client: typed calls, request signing and the `ops-hub` CLI. It is not on npm;
install it from the GitHub release:

```bash
gh release download client-v0.7.0 -R milosanokklis-debug/ops-hub -p 'ops-hub-client-*.tgz' --clobber
npm install ./ops-hub-client-0.7.0.tgz
```

## Deploy

docs/deploy.md: wrangler steps, the three Access applications, and the live checks (`scripts/smoke.mjs`).
