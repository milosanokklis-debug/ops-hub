# ops-hub

The hub: one Cloudflare Worker with one D1 database, serving the device API (`/d/v1`) and the person API (`/v1`).

## Commands
- Install: `npm install`
- One test: `npx vitest run --project worker test/auth.test.ts` (projects: worker, client, scripts)
- Full checks: `bash scripts/verify.sh` (typecheck and every test)
- Local run: `npx wrangler dev`. Deploy only with `npm run deploy` (steps: `docs/deploy.md`).

## Layout
- `src/index.ts`: entry, routing, cron. `src/auth.ts`: device signature and Access token. `src/lease.ts`: lease timer.
- `src/routes/`: one file per area.
- `migrations/`: the D1 schema. `packages/client/`: the client package.
- `test/`: Worker tests in workerd with a local D1. `scripts/`: tooling and its tests.

## Invariants
- `docs/api.md` is generated: run `npm run docs:api` after a route, state or flag kind change.
- An API change gets a section in `docs/contract.md`, the changelog.
- A schema change is a new numbered file in `migrations/`; applied files are not edited.
- A new or changed query stays inside `budget/d1-budget.json`.

## Hub docs
How the hub works: `opsctl docs guide`.
Commands and flags: `opsctl docs opsctl`. Hub API: `opsctl docs api`.
