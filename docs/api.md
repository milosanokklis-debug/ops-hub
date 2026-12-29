# Hub API

Generated from the code by `scripts/api-doc.ts`; do not edit. `npm run docs:api` rewrites it.
For request and response bodies, fields and rules, search [contract.md](contract.md).

## Bases

- `/d/v1`: a device, with a signed request.
- `/v1`: a person, through Cloudflare Access.

## Job states

`ready`, `claimed`, `questions`, `running`, `draft`, `qualifying`, `needs_answers`, `awaiting_approval`, `approved`, `building`, `review`, `done`, `failed`, `dead`, `cancelled`

## Flag kinds

`stalled`, `question`, `helpmee`, `devops`, `usage`

## Outside the bases

- `GET /health`: no auth.
- `GET POST /p/a/:token`: one-tap link; the token is the proof.
- `POST /p/github`: GitHub webhook, signed by GitHub.
- `POST /p/mcp`, `POST /p/mcp/:token`: MCP endpoint, with an MCP token.

## Routes

Paths follow a base. `[d]`: only a device may call that method. `[p]`: only a person. No mark: both.

- admin: `GET PATCH /admin/auditors`, `PATCH /admin/auditors/:id`, `POST /admin/auditors/:id/selftest`, `POST /admin/auditors/:id/test`, `GET POST /admin/findings`, `POST /admin/findings/:id/fix`, `POST /admin/findings/:id/notes`, `GET /admin/health`, `GET POST /admin/sweeps`, `POST /admin/target-notes`, `GET /admin/usage`
- agents: `GET /agents`
- boards: `GET /boards`, `GET /boards/:id`, `GET /boards/:id/chat`, `POST[d] /boards/:id/log`, `POST[d] /boards/:id/memory`, `POST[d] /boards/:id/memory/:n/remove`, `POST /boards/:id/messages`, `POST[d] /boards/:id/replies`, `GET[d] /boards/messages`, `POST[d] /boards/messages/:n/read`
- branch-repairs: `GET /branch-repairs/:id`, `POST[p] /branch-repairs/:id/approve`, `POST[p] /branch-repairs/:id/decline`, `POST[d] /branch-repairs/:id/result`
- changes: `GET /changes`
- checks: `GET /checks`, `POST[d] /checks/:id/fix`, `POST[d] /checks/:id/release`, `POST[d] /checks/:id/result`, `POST[d] /checks/claim`
- claude-logins: `POST[p] /claude-logins`, `GET[p] /claude-logins/:id`, `POST[p] /claude-logins/:id/cancel`, `POST[p] /claude-logins/:id/code`, `POST[d] /claude-logins/:id/result`, `POST[d] /claude-logins/:id/take-code`, `POST[d] /claude-logins/:id/url`
- commands: `GET[p] POST[p] /commands`, `POST[d] /commands/:id/result`, `POST[d] /commands/claim`
- concierge (:lane = personal, work, hub): `GET[d] /concierge/lanes/:lane/console`, `POST[d] /concierge/lanes/:lane/console/messages`, `GET[d] POST[d] /concierge/lanes/:lane/jobs`, `GET[d] /concierge/lanes/:lane/jobs/:id`, `POST[d] /concierge/lanes/:lane/jobs/:id/approve`, `POST[d] /concierge/lanes/:lane/jobs/:id/cancel`, `POST[d] /concierge/lanes/:lane/jobs/:id/questions/:id/answer`, `POST[d] /concierge/lanes/:lane/jobs/:id/reject`, `POST[d] /concierge/lanes/:lane/jobs/:id/retry`, `POST[d] /concierge/lanes/:lane/jobs/:id/submit`, `GET[d] POST[d] /concierge/lanes/:lane/projects`, `GET[d] /concierge/lanes/:lane/projects/:id`, `POST[d] /concierge/lanes/:lane/projects/:id/jobs`
- connections: `GET[p] POST[d] /connections`, `POST[p] /connections/:id/:id/helpmee`, `POST[p] /connections/test`
- console: `POST[d] /console/archive`, `GET[d] /console/archives`, `GET[d] /console/archives/:id/messages`, `POST[d] /console/claim`, `GET[d] /console/connections`, `POST[d] /console/connections/:id/:id/helpmee`, `POST[d] /console/connections/test`, `POST[d] /console/finish`, `GET[d] POST[d] /console/jobs`, `GET[d] /console/jobs/:id`, `POST[d] /console/jobs/:id/after-merge`, `POST[d] /console/jobs/:id/allow-merge`, `POST[d] /console/jobs/:id/approve`, `POST[d] /console/jobs/:id/board`, `POST[d] /console/jobs/:id/cancel`, `POST[d] /console/jobs/:id/close-unmet`, `POST[d] /console/jobs/:id/drive`, `POST[d] /console/jobs/:id/flags`, `POST[d] /console/jobs/:id/flags/:id/clear`, `POST[d] /console/jobs/:id/infra-approve`, `POST[d] /console/jobs/:id/priority`, `POST[d] /console/jobs/:id/questions/:id/answer`, `POST[d] /console/jobs/:id/reject`, `POST[d] /console/jobs/:id/retry`, `PATCH[d] /console/jobs/:id/schedule`, `POST[d] /console/jobs/:id/submit`, `POST[d] /console/messages`, `GET[d] /console/pending`, `GET[d] /console/project`, `POST[d] /console/project/changes`, `GET[d] POST[d] /console/projects`, `GET[d] /console/projects/:id`, `POST[d] /console/projects/:id/jobs`, `GET[d] POST[d] /console/projects/:id/schedules`, `DELETE[d] PATCH[d] /console/projects/:id/schedules/:id`, `POST[d] /console/renew`, `POST[d] /console/state`
- consoles (:lane = personal, work, hub, concierge): `GET[p] /consoles/:lane`, `GET[p] /consoles/:lane/archives`, `GET[p] /consoles/:lane/archives/:id/messages`, `GET[p] POST[p] /consoles/:lane/messages`, `POST[p] /consoles/:lane/reset`, `POST[p] /consoles/:lane/stop`, `GET[p] POST[p] /consoles/:lane/terminals`, `POST[p] /consoles/:lane/terminals/:n`, `POST[p] /consoles/:lane/terminals/:n/close`
- conversations: `GET /conversations/:id`, `POST /conversations/:id/messages`
- credentials: `POST[p] /credentials`, `GET[p] /credentials/:id`, `POST[p] /credentials/:id/cancel`, `POST[d] /credentials/:id/key`, `POST[d] /credentials/:id/result`, `POST[p] /credentials/:id/sealed`, `POST[d] /credentials/:id/take`
- devices: `GET[p] POST[p] /devices`
- efficiency-proposals: `GET[d] POST[d] /efficiency-proposals`, `POST[d] /efficiency-proposals/:id/decide`
- events: `GET[p] /events`
- fast-fixes: `POST[d] /fast-fixes`, `POST[d] /fast-fixes/:id`
- feeds: `POST[d] /feeds/health`
- heartbeat: `POST[d] /heartbeat`
- infra: `GET /infra/grafana-usage`
- intake: `GET /intake`
- jobs: `GET POST /jobs`, `GET /jobs/:id`, `POST /jobs/:id/after-merge`, `POST[p] /jobs/:id/allow-merge`, `POST /jobs/:id/approve`, `POST /jobs/:id/board`, `GET[p] POST[d] /jobs/:id/branch-repairs`, `POST /jobs/:id/cancel`, `GET POST[p] /jobs/:id/chat`, `GET /jobs/:id/check`, `POST /jobs/:id/close-unmet`, `POST[p] /jobs/:id/drive`, `POST /jobs/:id/flags`, `POST /jobs/:id/flags/:id/clear`, `POST /jobs/:id/infra-approve`, `PUT[d] /jobs/:id/infra-review`, `POST[d] /jobs/:id/owner-todos`, `POST /jobs/:id/priority`, `GET POST /jobs/:id/proofs`, `POST /jobs/:id/prs/settle`, `POST /jobs/:id/reject`, `POST[d] /jobs/:id/reopen`, `POST /jobs/:id/retry`, `PATCH /jobs/:id/schedule`, `POST /jobs/:id/submit`, `GET /jobs/closed`, `GET /jobs/history`
- kit-faults: `POST[d] /kit-faults`
- managed-mode: `GET[p] PUT[p] /managed-mode`
- notifications: `GET /notifications`, `GET /notifications/:id`
- owner-todos: `GET /owner-todos`, `POST[p] /owner-todos/:id/dismiss`, `POST[p] /owner-todos/:id/done`
- pc-agents: `GET /pc-agents`, `PUT /pc-agents/:id/:id`, `GET /pc-agents/:id/:id/history`, `POST /pc-agents/:id/:id/revert`, `POST /pc-agents/:id/:id/run`, `POST /pc-agents/:id/canvas/login`, `GET /pc-agents/requests/:id`, `POST[d] /pc-agents/runs/:id/result`, `POST[d] /pc-agents/seed`, `POST[d] /pc-agents/status`, `GET[d] /pc-agents/sync`
- projects: `GET POST /projects`, `GET PATCH /projects/:id`, `POST /projects/:id/changes`, `GET[p] POST[p] /projects/:id/console`, `PUT /projects/:id/doc`, `POST /projects/:id/drive`, `POST /projects/:id/finish`, `POST /projects/:id/jobs`, `GET POST /projects/:id/schedules`, `DELETE PATCH /projects/:id/schedules/:id`, `PUT /projects/:id/sections`, `POST /projects/:id/sections/:id/retry`, `POST /projects/:id/sections/:id/skip`, `POST /projects/:id/sections/start`, `POST /projects/:id/state`
- proposals: `GET POST /proposals`, `POST[p] /proposals/:id/decide`
- prs: `GET /prs`
- push: `POST /push/register`, `POST /push/unregister`
- questions: `POST /questions/:id/answer`
- queue: `POST[d] /queue/:id/ask`, `POST[d] /queue/:id/chat`, `POST[d] /queue/:id/chat/read`, `POST[d] /queue/:id/complete`, `POST[d] /queue/:id/mode`, `POST[d] /queue/:id/progress`, `POST /queue/:id/project`, `POST[d] /queue/:id/qualify`, `POST[d] /queue/:id/renew`, `POST[d] /queue/:id/report`, `POST[d] /queue/claim`
- quick: `GET /quick/due`, `GET /quick/next`, `GET /quick/today`
- runs: `GET POST[d] /runs`, `GET /runs/summary`
- schedule: `GET PUT[p] /schedule`
- settings: `GET PUT[p] /settings`, `GET[p] PATCH[p] /settings/hub-repos`
- tasks: `GET /tasks`, `PATCH /tasks/:id`, `POST /tasks/:id/progress`, `POST /tasks/upsert`
- updates: `GET[p] POST[d] /updates`
- usage: `GET PUT /usage`, `GET PUT[d] /usage/windows`
