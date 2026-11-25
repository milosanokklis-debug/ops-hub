# Shared contract v2 (v2.1)

Every repo builds against this API and these rules. ops-hub owns it: a change lands here first, then in the callers.
v2 is v1, the v1 clarifications, and the v2 additions. Nothing in v1 was removed or renamed, and no v1 path or
field changed. These v1 behaviours change or grow, one new status code included; this is the full list:

| v1 route | v2 change | Rule |
|---|---|---|
| POST /tasks/upsert | Never moves done or dropped back to open or in_progress; records intake time; a new task due soon or a changed estimate logs `replan.requested` (and POSTs to replan_url when set) | v2.1, v2.3, v2.5 |
| POST /queue/claim | Also 204 while the lane's usage_state is near_limit | v2.6 |
| GET /events | New filter `type` | v2.3 |
| POST /queue/:id/report | New optional field `pr_url`, so a job in review can be matched when its PR merges | v2.10 |
| Every route except /health | A body over 1 MB is 413 too_large, checked before auth | Errors |

v2.1 adds conversation history (rule v2.13, two new routes; nothing else changed). Client `@ops-hub/client` 0.3.0 has
the typed calls (`getConversation`, `addMessage`).

Client: `@ops-hub/client` 0.2.0, released together with this contract, has a typed call for every route here
(the released 0.2.0 tarball's `ReportInput` type lacks the later `pr_url` field: pass it anyway with a cast, the
body is sent as given; the next client release types it)
(`gh release download client-v0.2.0 -R milosanokklis-debug/ops-hub -p 'ops-hub-client-*.tgz'`, then
`npm install ./ops-hub-client-0.2.0.tgz`).

## Rules for every builder
- Never call the Claude API. Any model work goes through the Claude apps, the way new_ai_setup does it today. No model API keys anywhere.
- Only ops-hub touches the database. Everything else calls the API.
- Each part works alone. It writes results to a local outbox before delivering, has a status command that does not need the hub, and has a run-by-hand command with a print-only mode.
- No secrets in repos. Keys and tokens live in the OS keychain or the platform's secret store.
- Ask, do not guess. Where a handoff says "ask the owner", stop and ask.
- v2: the hub uses no model either. Every message it sends is built from stored data with fixed wording.

## Three kinds of caller

| Caller | Base path | Proof | Sees |
|---|---|---|---|
| Device (controller, PC agents, the phone app) | /d/v1 | Signed request (below) | Its own lane only |
| Person or website | /v1 | Cloudflare Access token in Cf-Access-Jwt-Assertion (Google sign-in or a service token) | Both lanes |
| Public (v2) | /p | Each route carries its own proof: an HMAC link, a GitHub signature, or a per-lane MCP token | See each route |

`/health` has no base path and no proof. `/p/*` sits behind its own Access bypass application, like `/d/v1`.
The phone app is a device: it holds an Ed25519 key and is registered to the personal lane.

## Device signature (v1)
Each device holds an Ed25519 key pair. The private key never leaves the device. Every request carries three headers:
- X-Device-Id: the id returned when the device was registered.
- X-Timestamp: Unix time in seconds.
- X-Signature: base64 of the Ed25519 signature over the string METHOD, PATH, TIMESTAMP and the lowercase hex SHA-256 of the body, joined by newline characters. An empty body hashes the empty string.

PATH is the full path as sent, including the /d/v1 base and the query string (e.g. `/d/v1/tasks?status=open`).
The hub rejects an unknown device, a timestamp more than 60 seconds off, or a bad signature with 401. Each device is registered to one lane, personal or work, and a request touching the other lane gets 403.

## Objects

### Task (v1)

| Field | Type | Notes |
|---|---|---|
| id | string | Set by the hub |
| source | string | canvas, gmail, scholarship or manual |
| source_id | string | Stable id in the source. Unique together with source |
| lane | string | personal or work |
| kind | string | homework, email, application or personal |
| title | string | |
| url | string or null | Link back to the source |
| due_at | string or null | ISO 8601, UTC |
| estimate_min | integer or null | Minutes of work remaining |
| status | string | open, in_progress, done or dropped |
| important | boolean | Used by the morning summary |
| meta | object | Free-form, source-specific |

### Job (v1)

| Field | Type | Notes |
|---|---|---|
| id | string | Set by the hub |
| lane | string | personal or work |
| repo, path | string | Where the work happens. One running job per repo and path |
| title, prompt | string | The prompt becomes the controller's base query |
| idempotency_key | string | Unique. A repeat create returns the existing job |
| state | string | ready, claimed, questions, running, review, done, failed or dead |
| lease_expires_at | string or null | Set on claim and on renew |
| attempts | integer | Incremented when a lease expires or a run fails |
| pr_url, note | string or null | Filled by the controller |
| questions | Question[] | Returned with every job |

Question: id, job_id, text, answer (null until answered), asked_at, answered_at.

Event: id (integer, increasing), at, actor, type, subject_id, data. Append-only. Every write to a task, job, question,
proposal, setting or notification adds one. Actors: `device:<id>`, `person:<email>`, `service:<name>`, `hub`,
`github`, `link`, `mcp:<lane>`.

### Settings (v2)
One object for the whole hub. Times are local `HH:MM` (24 h) in `timezone`.

| Field | Type | Default | Notes |
|---|---|---|---|
| timezone | string | America/New_York | IANA zone; all local times below use it |
| summary_time | string | 07:30 | Morning summary |
| checkin_time | string | 21:00 | Evening check-in |
| quiet_hours | {start, end} | {start: "22:00", end: "07:00"} | Progress prompts and warnings are held inside it. start = end means no quiet hours |
| warn_due_within_hours | integer | 24 | "Due soon with no progress" threshold |
| intake_stale_hours | integer | 12 | The summary says how old intake data is past this |
| heartbeat_stale_min | integer | 5 | A device silent this long gets a "PC offline" push |
| replan_url | string or null | null | Optional URL the hub POSTs replan requests to (below) |
| email_to | string or null | null | Morning summary email address. Null: no email |

### Block and calendar event (v2)
The website owns the plan. It pushes the hub its work blocks and the other calendar events with `PUT /v1/schedule`.

Block: id (the website's stable id, e.g. the calendar event id), start_at, end_at, title, task_ids (string[]),
job_id (string or null), lane (read-only: `work` when job_id is set, else `personal`), checked_at (read-only, set
by the hub when the block's progress check ran).
Calendar event: start_at, end_at, title. Calendar events are personal lane. Blocks and events are both busy time for
"next free slot". A device sees only its lane's blocks; work devices see no calendar events.

### Notification (v2)
The hub's outbox. Every push the hub sends is one row; it is written first and delivered after.

| Field | Type | Notes |
|---|---|---|
| id | string | |
| kind | string | summary, progress, checkin, warning, proposal, offline or dead |
| dedupe_key | string | Unique. The same key is never queued twice, so nothing repeats |
| title, body | string | Fixed wording, built from stored data |
| actions | Action[] | Buttons for the whole notification (e.g. Approve, Reject) |
| items | Item[] | One per task for progress and check-in: {task_id, title, actions} |
| state | string | queued, held, sent or failed |
| hold_until | string or null | Not delivered before this time (quiet hours, a running block) |
| created_at, sent_at | string, string or null | |
| last_error | string or null | e.g. no_channel when no push channel is set up |

Action: {label, url}. `url` is a signed one-tap link (`/p/a/<token>`). One POST to it is the whole answer.

Progress labels are exactly `Done`, `Partly`, `Not started`. Proposal labels are exactly `Approve`, `Reject`.

### Proposal (v2)
A calendar change that needs the owner's approval: id, kind (add, move, delete or other), title, detail (object,
free-form, e.g. the event and its new time), state (pending, approved or rejected), created_at, created_by,
decided_at, decided_by. The website applies approved proposals; the hub only stores and asks.

## Endpoints
Paths are shown without the base path. "Both" means the route exists under /d/v1 and /v1.

### v1 (unchanged)

| Method and path | Caller | What it does |
|---|---|---|
| POST /tasks/upsert | Both | Creates or updates by source and source_id. Body is a Task without id. Returns the Task. Repeating the call changes nothing. v2.1 status rule below |
| GET /tasks | Both | Filters: status, kind, lane, important, due_before |
| PATCH /tasks/:id | Both | Changes status, estimate_min or due_at |
| POST /jobs | Person | Creates a job in ready |
| GET /jobs | Both | Lists jobs with their questions |
| POST /queue/claim | Device | Returns the oldest ready job in the device's lane under a 10-minute lease, or 204 when there is none. v2: also 204 while the lane's usage_state is near_limit |
| POST /queue/:id/renew | Device | Extends the lease 10 minutes. Returns the job with its questions and any answers. 409 if the lease was lost |
| POST /queue/:id/ask | Device | Body text. Adds a question; state becomes questions |
| POST /questions/:id/answer | Person | Body answer. When no question is open, state returns to running |
| POST /queue/:id/report | Device | Body note, optional state of running or review |
| POST /queue/:id/complete | Device | Body result of done or failed, optional pr_url, note. A failure returns the job to ready until attempts reaches 3, then dead |
| POST /heartbeat | Device | Body running_jobs, disk_free_gb |
| POST /devices | Person | Body name, lane, public_key. Returns the device id |
| GET /devices | Person | Lists devices with last heartbeat |
| GET /events | Person | Filter since. v2: also type |
| GET /health | Anyone | 200 when the hub and database answer. No auth, no base path |

### v2 additions

| Method and path | Caller | Body or query | Returns |
|---|---|---|---|
| POST /tasks/:id/progress | Both | {answer: done, partly or not_started, minutes_left?: integer} | The Task |
| GET /quick/today | Both | none | {text, items} |
| GET /quick/next | Both | none | {text, items} |
| GET /quick/due | Both | none | {text, items} |
| GET /intake | Both | none | [{source, last_seen_at}] |
| POST /push/register | Both | {token, platform: android, ios or web, name?} | {id, platform, name, created_at} |
| GET /settings | Both | none | Settings |
| PUT /settings | Person | Any subset of Settings | Settings (all fields) |
| POST /push/unregister | Both | {token} | {ok: true} (also when the token was not registered) |
| PUT /usage | Both | {state: ok or near_limit, ttl_min?: 1-1440, default 300}; a person also gives lane | {lane, state, set_at, expires_at} |
| GET /usage | Both | none | [{lane, state, set_at, expires_at}] (a device sees its lane only) |
| PUT /schedule | Person | {from, to, blocks: Block[], events: CalendarEvent[]} | Counts: {blocks: n, events: n, synced_at} |
| GET /schedule | Both | from, to (ISO) | Arrays: {blocks: Block[], events: CalendarEvent[], synced_at} |
| POST /proposals | Both | {kind, title, detail?} | Proposal, 201 |
| GET /proposals | Both | state? | Proposal[] |
| POST /proposals/:id/decide | Person | {decision: approve or reject} | Proposal. 409 when already decided |
| GET /notifications | Both | since? (ISO created_at, later ones), state? | Notification[] (oldest first, 200 max) |
| GET /notifications/:id | Both | none | Notification (the full items list, when a push was truncated) |
| GET /conversations/:id | Both | none | ConversationMessage[], oldest first; `[]` for an unknown id (v2.13) |
| POST /conversations/:id/messages | Both | {role: user, assistant or tool, text, data?: object} | ConversationMessage (200); creates the conversation on first use (v2.13) |
| POST /p/a/:token | Public (signed link) | Optional {minutes_left: 0-10000} for a Partly link | {ok: true, applied, reason?, task? or proposal?}; 401 bad, expired or unsigned token |
| GET /p/a/:token | Public | none | A small HTML page with one button that POSTs the same link (for email clients and browsers; GET changes nothing) |
| POST /p/github | Public (GitHub signature) | GitHub webhook payload | 202 queued; 200 for ping; 401 bad signature |
| POST /p/mcp, POST /p/mcp/:token | Public (per-lane MCP token) | MCP JSON-RPC (Streamable HTTP, JSON responses) | JSON-RPC response; 401 bad token |

Errors are JSON with error and detail: 401 bad proof, 403 wrong lane, 404 unknown id or route (also person-only
routes called under /d/v1), 405 a /p route with the wrong method, 409 lease lost, already decided, or progress on a
closed task, 413 body over 1 MB, 422 bad body. 204 has no body (claim with no job).
A once-a-day run (summary, check-in) that fails is tried again the next minute; a failed nightly export is not
(it logs backup.failed). Proposals and settings are readable by both lanes' devices; only a person changes settings.
Notifications and push tokens are personal: work-lane devices get 403 on /push/*, /notifications and /quick routes
show them only their lane.

## v2 rules

### v2.1 Upsert status rule
POST /tasks/upsert never moves a task that is done or dropped back to open or in_progress: the status in the body is
ignored then, every other field still updates. Only PATCH /tasks/:id reopens a task. A feed may still mark a task done.

### v2.2 Progress answers
- done: status done.
- partly: status in_progress; estimate_min becomes minutes_left when given. Requests a replan (reason `partly`).
- not_started: status and estimate unchanged. The task rolls to the evening check-in.
- A task that is done or dropped takes only `done` again (no change); `partly` or `not_started` there is 409
  task_closed. minutes_left is an integer 0-10000 and only goes with partly (else 422).
Each answer also answers that task's open item in any progress or check-in notification. Event `task.progress`.

### v2.3 Replan requests
The hub requests a replan with an event `replan.requested`, subject the task id, data `{task_id, reason}`. Reasons:
`partly` (a Partly answer), `new_due_soon` (an upsert created a task due within 72 hours), `estimate_changed`
(an upsert changed estimate_min of an existing open task; PATCH never requests one, so the website's own edits
cannot loop), `rollover` (the evening check-in rolled the task forward). One request per change, no other dedupe.
- The website picks them up with `GET /v1/events?type=replan.requested&since=<last event id>` and replans. This is
  the main path: the planner is on localhost and the hub cannot reach it.
- Optional push: when `settings.replan_url` is an https URL and the Worker secret REPLAN_SECRET is set, the hub
  also POSTs `{task_id, reason, event_id}` (JSON) there, with header `X-Ops-Hub-Signature-256: sha256=<hex HMAC-
  SHA256 of the body with REPLAN_SECRET>`. The website's route shape is `POST /api/ops/replan` with that body.
  A 2xx logs `replan.sent`; any failure, timeout (5 s) or missing route logs `replan.failed` with the status or
  error. The hub's own request never fails because of it.

### v2.4 Schedule sync
`PUT /v1/schedule` replaces every block and calendar event that starts in [from, to). A block with the same id
keeps its checked_at, so a re-sync never repeats a progress check: a checked block is never checked again, even if
its end_at moves. A block the website moves outside [from, to) must be sent in the sync whose window holds its old
start, or it stays. 422 when: from >= to, more than 31 days apart, more than 500 blocks or events, a duplicate
block id, a start_at >= end_at, or an item starting outside [from, to).

### v2.5 Intake age
Every POST /tasks/upsert call records the time for its source, even when nothing changed. `GET /intake` lists them.
The morning summary says how old the Canvas and Gmail data is when it is older than intake_stale_hours.

### v2.6 Usage flag
A device sets usage_state for its own lane (`PUT /d/v1/usage`); a person may set either lane (`PUT /v1/usage` with
lane). While a lane is near_limit and before expires_at, claim in that lane returns 204. Task upserts, intake and
everything else carry on. `ok` lifts it; so does expires_at (default 300 minutes after set_at), so a device that
dies cannot pause its lane for ever.

### v2.7 Push delivery
Push goes through Firebase Cloud Messaging HTTP v1 to every registered token. Each message is a data message (all
values strings):

```
{ "notification_id": "...", "kind": "progress", "title": "...", "body": "...",
  "actions": "[{\"label\":\"Approve\",\"url\":\"https://hub.milovonklis.cc/p/a/...\"}]",
  "items": "[{\"task_id\":\"...\",\"title\":\"...\",\"actions\":[{\"label\":\"Done\",\"url\":\"...\"}, ...]}]" }
```

The app builds the notification and calls the action url with POST on a tap (one tap is the whole answer; for
Partly it may send `{"minutes_left": n}`). FCM caps a message at 4 KB: when the data would pass 3500 bytes, `items`
is sent as `[]` and `items_truncated` is `"true"`; the app then reads `GET /d/v1/notifications/<id>`.
A token FCM reports as unregistered is dropped. Without FCM secrets (FCM_SERVICE_ACCOUNT) the notification stays
queued with last_error `no_channel` (`no_tokens` when no phone is registered, `no_link_secret` without
LINK_SECRET) and is delivered once that is fixed. After 5 failed tries it is failed; a queued notification that
still has a last_error after 24 hours becomes failed, so a late fix does not flood the phone.
Email (morning summary only) goes through the Worker's send_email binding MAIL from the var EMAIL_FROM to
settings.email_to; without either it logs `email.skipped`.

### v2.8 Signed one-tap links
`/p/a/<payload>.<signature>`: payload is base64url JSON `{n, a, t?, p?, e}` (notification id, action: done,
partly, not_started, approve or reject; task id or proposal id; expiry in Unix seconds, 7 days after the notification was queued).
signature is base64url HMAC-SHA256 of the payload text with the Worker secret LINK_SECRET, checked in constant time.
A bad, expired or unsigned token, or LINK_SECRET unset or empty, returns 401.
- A link is a bearer approval: whoever holds it can use it until it expires. That is the design (the owner's own
  phone and inbox); links are never logged.
- Each different link applies its answer, so the latest tap wins, within the v2.2 rules: after Done, a Not started
  or Partly link comes back `applied: false, reason: "task_closed"` and the task stays done.
- Repeating the same link is 200 with `applied: false, reason: "already_applied"` and changes nothing more.
- A proposal already decided: 200, `applied: false, reason: "already_decided"`.
- The GET page is sent with `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`.

### v2.9 Loops (hub timer, every minute)
- Morning summary at summary_time: one push and one email, three sections only, `Today`, `Canvas`,
  `Important email`. Personal lane only; work jobs and job blocks are left out. Stale intake is named.
- Progress check when a block ends: tasks already done are closed without asking; the rest go in one notification,
  each with Done, Partly, Not started. No daily cap. Held during a running block and quiet hours. Never repeated.
- Missed-deadline warning: when the time left before due_at is less than estimate_min, or a task is due within
  warn_due_within_hours with no progress (status open and no progress answer). Names the task, the deadline and the
  next free slot (first 30 free minutes outside blocks, calendar events and quiet hours). Never for kind email.
  Once per task and deadline.
- Evening check-in at checkin_time: one checklist of every unanswered progress item (answer null or not_started,
  whatever the state of its push); each is rolled forward (rollover replan request) and leaves later check-ins.
- Phone push is optional and off until FCM_SERVICE_ACCOUNT is set; nothing waits on it. Every prompt, warning,
  summary and check-in is a notification the website reads with `GET /v1/notifications` and answers with
  `POST /v1/tasks/:id/progress` and `POST /v1/proposals/:id/decide`. A notification's state and last_error describe
  the phone push only: while push is off they stay queued or held, get last_error `no_channel` when deliver reaches
  them, and may later turn failed (v2.7 retry rule). A prompt rolled by the check-in before its push went out may
  still be pushed later; its links still apply to the task, and the check-in item is the one that records the answer.
- Ops: a device silent for heartbeat_stale_min gets one "PC offline" push per silence; a job that goes dead gets one
  push. Once a day at or after 07:17 UTC the hub exports every table (not push_tokens or link_uses) as a JSON array to
  `backups/<date>/<table>.json` in the R2 bucket BACKUP.

`since` on /events is an event id (later ids) or an ISO time (later events), as in v1. Lists return at most 1000 rows
(200 for notifications); page with since.

### v2.10 GitHub webhook
`POST /p/github` checks `X-Hub-Signature-256` (HMAC-SHA256 of the raw body with GITHUB_WEBHOOK_SECRET, constant
time; unset or empty secret is 401 for every call), stores the
delivery once per `X-GitHub-Delivery`, answers 202, and processes it in the timer. A `pull_request` event with action
`closed` and `merged: true` marks every job whose pr_url equals the PR's html_url, and is not done or dead, done
(actor `github`), in either lane. A closed but unmerged PR changes nothing. Other event types get 202 and are not
stored. The delivery id is not signed, so a replayed signed body with a new id is processed again; that is harmless
because marking a done job done changes nothing. Callers set pr_url to the PR's exact html_url.

### v2.11 MCP endpoint
`POST /p/mcp` with `Authorization: Bearer <token>`, or `POST /p/mcp/<token>` for clients that take only a URL.
The token picks the lane: Worker secrets MCP_TOKEN_PERSONAL and MCP_TOKEN_WORK, compared in constant time; an unset
or empty secret matches nothing (401). One token per lane, used by both Claude accounts. Prefer the header: a token
in the path can end up in client logs. The hub never logs it.
Tools (lane-scoped, actor `mcp:<lane>`): list_tasks, patch_task, task_progress, quick (which: today, next or due),
list_jobs, answer_question. There is no create_job: jobs run prompts on the PCs, so only a person creates them.
JSON-RPC methods: initialize, notifications/initialized, ping, tools/list, tools/call. GET is 405.
Tool errors (unknown id, other lane, bad arguments) come back as `isError: true` results, not HTTP errors.

### v2.12 Quick answers
Fixed wording, local times (`HH:MM`) in settings.timezone, only the caller's lane (a person sees both lanes).
Open means status open or in_progress.
Counts use the singular for 1 (`1 block`, `1 task`). `/quick/next` looks at blocks only, not calendar events.
- `/quick/today`: text `Today: <n> blocks, <m> tasks due.`; items: today's blocks
  `{type: "block", id, title, start_at, end_at}`, then the open tasks due today `{type: "task", id, title, due_at}`.
- `/quick/next`: text `Next: <title> at <HH:MM>.`, or `Nothing scheduled next.`; items: that one block.
- `/quick/due`: text `Due in the next 48 hours: <n>.`; items: open tasks due within 48 hours, soonest first.

### v2.13 Conversations (v2.1)
One thread shared by the website chat (person, /v1) and the PC concierge (device, /d/v1).
- ConversationMessage: `{id, conversation_id, role, text, data, at}`. `id` is a hub-made uuid, `at` the hub's ISO time,
  `data` an object (`{}` when not given). The id in the path is any non-empty string up to 200 characters.
- Messages come back in the order they were stored. `text` is 1 to 100,000 characters; `data` at most 100,000
  characters as JSON. Unknown body fields, a bad role, empty text or a non-object data are 422.
- Conversations are personal lane: a work-lane device gets 403 on both routes. A person sees every conversation.
- Every stored message writes one event `conversation.message` (subject: the message id; data: `{conversation_id, role}`).

## Lease rule (v1)
A hub timer runs every minute. Any job in claimed, questions or running whose lease has expired goes back to ready and its attempts goes up by one. A controller waiting on an answer keeps renewing.

## v1 clarifications (kept)
- A lease expiry that brings attempts to 3 sends the job to dead, the same as a failure.
- For claim's one-job-per-repo-and-path skip, claimed, questions and running count as running; review does not.
- Unknown ids, and person-only routes called under /d/v1, return 404 JSON. Answering an answered question is 422.
- When a job leaves its run (done, failed or lease expired), its open questions get the answer
  "(closed: the job left this run unanswered)" and a question.closed event.
- While a question is open, POST /queue/:id/report returns 200 but leaves the job in questions.
- Lists are bare JSON arrays. Creates return 201.
