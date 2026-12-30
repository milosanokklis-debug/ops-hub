# Shared contract v3

This file is the changelog: the rules and shapes each version added, which stay in force. The current job states, flag
kinds and routes are in [docs/api.md](api.md). A change to a route, state or flag kind adds a section here and runs
`npm run docs:api`.

Every repo builds against this API and these rules. ops-hub owns it: a change lands here first, then in the callers.
v3 is v2.1 (below, unchanged) plus the v3 job additions in "Contract v3: coding jobs" at the end. No v1 or v2 route,
field or state was removed or renamed. A caller that never sends the new fields sees v2 behaviour, with these changes:

| Route | v3 change | Rule |
|---|---|---|
| GET /jobs | Each job also carries the v3 fields (`flow`, `flags`, `progress`, ...); questions carry `audience` and `answered_by`; new filters `flag` and `state` | v3.2, v3.6 |
| GET /jobs | Optional `fields=summary`, `limit`, `cursor`; default unchanged | v3.15 |
| GET /jobs?open=1 | Leaves out done, failed and dead jobs (and the rows they carry); a poller that acts only on live jobs reads far fewer rows. Default unchanged | v3.19 |
| POST /queue/:id/qualify, approve, claim | Jobs carry `mode` (`light` or `critical`); qualify stores `light` when it is missing. New `POST /queue/:id/mode` lets the holder raise it to `critical`, never lower it. Migration 0013 | v3.21 |
| POST /queue/claim `{stage: approved}` | No longer one build per repo and path: skips only a job whose branch another running job on the same repo uses. The per-repo cap is the device's (opsctl) | v3.20 |
| POST /jobs | Optional `flow` (default `v3`; `v1` only when sent); `flow: "v3"` creates a draft job, and a device may create one in its own lane | v3.1 |
| POST /queue/claim | Optional body `{stage}`. With no stage only v1 `ready` jobs are claimed, as before | v3.3 |
| POST /queue/claim | Optional `exclude_projects: true` skips project `plan` and `section` jobs (`change` jobs stay claimable); a non-boolean is 422. Without it the claim is unchanged | v3.31 |
| POST /questions/:id/answer | Also a device route, for `steven` questions of its own lane (and owner questions of its lane's jobs when the owner allows it for that lane) | v3.5, v3.11, v3.13 |
| POST /jobs/:id/approve, /reject | Also a device route, for a device's own jobs of its lane when the owner allows it for that lane | v3.11, v3.13 |
| POST /commands, GET /commands, GET /updates | New person routes: ask devices to update, list commands and update runs | v3.12 |
| POST /commands/claim, /commands/:id/result, /updates | New device routes: claim an update command, report its result or a timer/manual run | v3.12 |
| POST /proposals, GET /proposals, GET /settings | A device creates and lists proposals only in its own lane and reads only its own lane's permission switches | v3.13 |
| POST /commands, GET /commands, GET /updates | `devices` may also be `{lane}`; the lists filter by `?lane=` and `?device=` | v3.13 |
| POST /updates, /commands/:id/result | UpdateResult `trigger` may also be `merge` (with `job_id`) | v3.14 |
| POST /queue/:id/progress | The holder may also append to its `done` v3 job | v3.14 |
| /consoles/*, /console/* | New: one lane console per lane (person routes, device turn routes, token-gated job-board routes) | v3.16 |
| POST /questions/:id/answer | A device also answers an open owner question of its own lane's v3 job in `needs_answers` (a Qualifier question; BigBossSteven), with no setting, with an audit row | v3.17 |
| /usage/windows, /runs, /runs/summary, /prs | New: per-PC usage windows, agent runs (counts only) and the PR record, lane-scoped. PUT/GET /usage and the heartbeat are unchanged | v3.18 |
| /console/pending, /console/claim; /console/archive*, /consoles/:lane/archives* | Only judgment events wake the console within the 20 s / 120 s debounce, the rest wait 15 min; only `helpmee` flags are injected. New archive routes; a person reset archives the session. Migration 0014 | v3.22 |
| POST /queue/:id/ask | A lane device that does not hold the job (Devops) also asks on a v3 job in any state but draft, qualifying and needs_answers; the job's state, holder and lease do not change | v3.23 |
| POST /jobs/:id/flags, GET /jobs?flag= | New flag kind `usage`: the job is paused for the Claude usage limit. Migration 0018 | v3.28 |
| PUT /usage | Optional `hit: true` (with `near_limit` only): the first hit of a lane's limit period emails the owner. Migration 0019 | v3.28 |
| POST /projects/:id/state | `planning` to `active` also closes the project's open `plan` job as `done` (note "project started", holder and lease cleared, open questions closed) in the same batch | v3.30 |
| GET /runs/summary | Optional `since=<ISO time>` (at most 30 days back) instead of `days` (then `days` is null); the response adds `projects`, the sums of project `plan` and `section` runs. Without `since` unchanged | v3.31 |
| all /v1 routes | Optional `X-Owner-Access-Jwt` from an allowlisted service token: the owner's verified Access JWT makes the actor `person:<email>` instead of `service:<name>`. Access rights unchanged | v3.29 |
| POST /queue/:id/qualify, PUT /projects/:id/sections, GET /jobs, GET /jobs/:id, GET /projects/:id; new GET /jobs/history | Optional `estimate` on qualify (stored null when missing) and on put-sections (stored on the planning job); jobs (full and summary) and projects carry it; new read-only history of done jobs for sizing. Migration 0021 | v3.32 |
| GET /jobs, GET /jobs/:id | Optional `progress_since=<n>`: only the progress entries after that cursor, each with `seq`, and `progress_cursor` per v3 job. Without it unchanged | v3.33 |
| GET /projects | Each row also carries `change_seq`, the seq of the project's last change log entry (0 when none): a poller fetches GET /projects/:id only when it (or `updated_at`, `doc_version` or the section counts) changed. Migration 0022 adds read indexes; hourly, `job.renewed` events and heartbeats older than 7 days are pruned (each device keeps its latest heartbeat; migration 0023 allows only that event delete) | v3.34 |
| POST /queue/:id/qualify, PUT /projects/:id/sections, GET /jobs, GET /jobs/:id | The `estimate` object takes optional `min_minutes` and `max_minutes` (the Qualifier's build-time range). Old estimates and payloads unchanged | v3.35 |
| POST /console/projects, GET /console/projects | Lane console: start a project in the console's lane and list its projects; see v3.36 | v3.36 |
| GET /projects | Each row also carries `estimate` (the latest planning job's, or null) and `remaining: {open_jobs, sized_jobs, min_minutes, max_minutes}`; see v3.37 | v3.37 |
| all lane fields and `lane` params | New lane value `hub` next to `personal` and `work`; `/consoles/hub` and a hub console; hub permission settings. Migration 0024. Personal and work unchanged; see v3.38 | v3.38 |
| GET, PATCH /settings/hub-repos; hub-lane POST /jobs, /console/jobs, /queue/:id/qualify, /projects, /console/projects, /projects/:id/jobs, /proposals, PUT /projects/:id/sections | New person-only hub repo allowlist; on the hub lane a repo outside it is 403 `not_hub_repo`; see v3.38 | v3.38 |
| job states (no route) | The hub's minute loop moves a waiting `section` or `change` job of an active AUTO project to `approved` by itself (auto-approved, actor `service:hub`); see v3.40 | v3.40 |
| POST /runs, GET /runs; POST /heartbeat; POST /feeds/health | Optional run `agent` and roles `qa`, `planner`, `scribe`, `auditor`, `qol`; optional heartbeat `metrics`, `units`, `timers`; new device feed health. Migration 0026. Old bodies unchanged; see v3.41 | v3.41 |
| GET /admin/usage, GET /admin/health | New admin reads for a person or a hub-lane device; others 403 `forbidden`; see v3.41 | v3.41 |
| GET, PATCH /admin/auditors, /admin/findings*, /admin/target-notes, /admin/sweeps; POST /queue/claim `{stage: audit}`; POST /commands `kind: sweep` | New auditor backend: registry and kill switch, findings with dedupe and memory, fix jobs, sweep reports, the `audit` claim stage, the `sweep` command kind and `jobs.auditor`. Migration 0027. Old routes and bodies unchanged; see v3.42 | v3.42 |
| GET /admin/usage; GET, PUT /settings | New `d1` field (today's D1 rows read and written, the limit and whether non-essential loops are paused); new settings `d1_daily_read_limit` and `d1_guard_pct`. Migration 0028. Old fields unchanged; see v3.45 | v3.45 |
| GET /jobs (both bases) | New optional `updated_since=<ISO time with zone>`: only jobs whose row, questions, flags or progress changed at or after it; 422 when not an ISO time. Migration 0029 (indexes). Without it the response is unchanged; see v3.46 | v3.46 |
| GET /jobs, GET /console/jobs | Without `progress_since`, an open v3 job lists only its latest 20 progress entries and adds `progress_truncated: true` when it had more; GET /jobs/:id unchanged; see v3.47 | v3.47 |
| POST /admin/auditors/:key/test; GET /admin/auditors; jobs | New owner-only one-shot test run of `agent-audit` or `hub-audit` on one target; auditors carry `running_test`; jobs carry `test_target`. Migration 0031. Old routes and bodies unchanged; see v3.49 | v3.49 |
| POST /runs; GET /admin/usage | A missing agent is filled from the role; `by=agent` reads an empty agent as `unknown (<role>)`, never null. Migration 0032 backfills stored runs and usage. Bodies unchanged; see v3.50 | v3.50 |
| POST /jobs, POST /console/jobs; POST /queue/:id/qualify; POST /jobs/:id/approve, /console/jobs/:id/approve; job reads | A v3 job may omit `repo` (reads show `repo: null`, `repos` without it); qualify takes an optional `repo` that sets it; approving a job without one is 409 `no_repo`. Bodies with a repo unchanged; see v3.51 | v3.51 |
| POST /admin/findings/:id/fix | With `dry_run: true` an unknown finding id is no longer 404: the body and repos are still checked and the reply is `{dry_run: true, job, finding: null}`, nothing written (the auditor self-test). Without `dry_run` unchanged; see v3.52 | v3.52 |
| POST /kit-faults | New device route of any lane: a kit fault becomes one hub-lane `qualifying` job, or a sighting on the open one; rate-limited per device. Migration 0033. Other routes and lane rules unchanged; see v3.53 | v3.53 |
| PATCH /admin/auditors/:key `run_now`; GET /admin/auditors; POST /commands `kind: sweep` | `run_now` on an auditor that cannot start is 409 `bad_state` whose detail starts with the reason; auditors carry `last_skip_reason` and `last_skip_at`. Migration 0034. Other patches and bodies unchanged; see v3.54 | v3.54 |
| GET /admin/health | `metrics_history` points are hourly (`at` the hour start; averages, min of `disk_free_gb`), read from a rollup. Migration 0035. Shape unchanged; see v3.55 | v3.55 |
| POST /commands; POST, GET /admin/sweeps; GET /admin/auditors; minute loop `auditors` | Commands carry `reason` (`scheduled`, `early`, `manual`), sweep reports `trigger`; an early sweep that freed nothing backs off; lane-sweep gets `stats.sweep`. Migration 0037. Old fields and bodies unchanged; see v3.56 | v3.56 |
| POST /jobs, POST /console/jobs; PATCH /jobs/:id/schedule, /console/jobs/:id/schedule; GET /jobs?scheduled=1; job reads; POST, GET /projects/:id/schedules, PATCH, DELETE /projects/:id/schedules/:sid (and /console/projects/...) | Optional `start_at` or `after` holds a new v3 job as a draft until it is due; reads carry `scheduled`; repeating schedules on projects. Migration 0038. Bodies without the new fields unchanged; see v3.57 | v3.57 |
| POST /projects, POST /console/projects; POST /projects/:id/jobs; queue claim `stage: approved`; minute loop `projects` (auto-approve) | `repos` is optional (or `[]`): the planning and change jobs have no repo and the Qualifier picks it; a job without a repo is never auto-approved nor claimed by a Builder. Bodies with repos unchanged; see v3.58 | v3.58 |
| GET, POST /consoles/:lane/terminals; POST /consoles/:lane/terminals/:n, /consoles/:lane/terminals/:n/close; `?terminal=` on the person console routes; GET /console/pending, POST /console/claim | Up to 3 lane console terminals per lane, each with its own chat, session and turn; pending lists them, claim takes `terminal`. Migration 0039. Without `terminal` every route is terminal 1, unchanged; see v3.59 | v3.59 |
| GET /admin/auditors; POST /admin/findings, /admin/target-notes; minute loop `auditors` | New auditor `agent-improver` (disabled, weekly, audit jobs on ops-controller); findings may use kind `enhance`. Migration 0040. Other auditors unchanged; see v3.60 | v3.60 |
| POST /admin/findings/:id/fix | Optional `approval: "owner"`: the fix job waits in `awaiting_approval`, PLAN drive, for the owner; a rejected or cancelled one frees its finding. Without it unchanged; see v3.61 | v3.61 |
| POST /jobs/:id/approve | A person also approves a job in `qualifying` or `needs_answers` that has a stored handoff: it approves the latest one, clears the lease and closes the open owner questions. Devices and the console: `awaiting_approval` only, unchanged; see v3.62 | v3.62 |
| GET /jobs, GET /jobs/:id, POST /queue/:id/qualify, POST /admin/findings/:id/fix | Full job reads carry `handoff_at`: when the handoff was last stored (qualify, fix-job create), null without one. Migration 0042. Bodies unchanged; see v3.63 | v3.63 |
| POST /commands/:id/result | A running `sweep` command is 409 `bad_state` (finish it with POST /admin/sweeps), not done with a null result. A fix to v3.42 behaviour; update commands unchanged | v3.42 |
| POST /queue/:id/qualify; job reads; new PUT /jobs/:id/infra-review, POST /jobs/:id/infra-approve, /console/jobs/:id/infra-approve, GET /infra/grafana-usage | Optional `infra_estimate` on qualify; v3 job reads carry `infra_estimate` and `infra_review`; QA Kevin's review, the owner's cost approval and the work lane's combined Grafana usage. Migration 0043. Bodies without the new field unchanged; see v3.64 | v3.64 |
| POST /admin/auditors/:key/test; GET /admin/auditors; minute loop `auditors` | A lane console owner turn (any lane) may start a test run (job `created_by` `console:<lane>`); the body also takes `targets` (1-30) or `all: true`; new auditor `hub-improver` (disabled, monthly, audit jobs on ops-controller with ops-hub related). Migration 0044. A person's `{target}` body and other auditor routes unchanged; see v3.65 | v3.65 |
| POST /queue/:id/project | New: the device running a hub-improver audit job proposes its one hub project (PLAN drive, planning job), idempotent on `hub-improver:<job id>`; see v3.65 | v3.65 |
| New POST /d/v1/connections, GET /connections, POST /connections/test, POST /connections/:device/:name/helpmee, GET /console/connections, POST /console/connections/test, POST /console/connections/:device/:name/helpmee; command kind `connections` | Per-device login and OAuth connection status with an owner fix step; never a token. Migration 0045. Older devices and planners unchanged; see v3.66 | v3.66 |
| New GET /agents; POST /jobs, POST /console/jobs, job reads, POST /queue/:id/qualify | Seven new agents; optional `requested_agent` on create (null on reads); qualify with another agent is 422 `agent_mismatch`; GET /agents lists the agents and `deprecated`; migration 0046; client 0.27.0. A hub before it answers 422 `bad_body` to `requested_agent` and 404 to GET /agents | v3.67 |
| GET /projects/:id; POST /projects/:id/jobs | `jobs[]` rows also carry `last_activity_at`. A change job whose `idempotency_key` starts `pm:` (the project manager) counts toward at most 3 per project in 24 h; a 4th is 429 `manager_limit`. Other keys unchanged; see v3.68 | v3.68 |
| POST /updates, /commands/:id/result; GET /updates | UpdateResult `status` may be `deferred`; optional `instance`, `versions`, `retry`; new `GET /updates?latest=1` (`{converged, updates}`). A hub before it answers 422 to `deferred`; see v3.69 | v3.69 |
| Every /v1 route (actor only) | A service token listed in the var `OWNER_SITE_CLIENT_IDS` that sends `X-Owner-Access-Jwt` records the owner (`person:<email>`, else `person:<first OWNER_EMAILS>` or `person:owner`) when the JWT does not verify. What a caller may do is unchanged; other service tokens unchanged; see v3.70 | v3.70 |
| POST /d/v1/connections; GET /connections, /console/connections; POST /connections/test, /console/connections/test | Connections name their `account` and `source` (`opsctl` or `ops-pc`); kind `personal_agent`; a report replaces only its source's rows; re-test skips ops-pc-only devices; reads ordered by account. Migration 0047; client 0.29.0. A body without `source` is opsctl, without `account` null; a hub before it answers 422 to them; see v3.71 | v3.71 |
| GET /runs | Optional `agent=<name>`: only that agent's runs (same name rule as a run's `agent`, else 422). Client 0.30.0 (`RunFilter.agent`). Without it unchanged; a hub before it ignores the query and returns every agent; see v3.72 | v3.72 |
| New GET /pc-agents, PUT /pc-agents/:device/:agent, GET .../history, POST .../revert, POST .../run; device GET /pc-agents/sync, POST /pc-agents/seed, /pc-agents/status, /pc-agents/runs/:id/result; five-minute loop `pcagents` | PC timer agents (canvas, email, scholarships): versioned settings, schedule and pause per ops-pc device, run now; a 422 may carry `field`. Migration 0048; client 0.31.0; see v3.73 | v3.73 |
| GET /projects/:id (and /console/projects/:id) | Each `jobs[]` item also carries `section_key`: the section the job was made for (every try of a section), null for plan and change jobs (project manager `pm:` jobs too). Client 0.32.0 (optional on `Project.jobs`). Nothing else changes; a hub before it omits the field | v3.74 |
| New POST /pc-agents/:device/canvas/login, GET /pc-agents/requests/:id; GET /d/v1/pc-agents/sync `?login=1`; requests carry `action` and `label`; loop `pcagents` | Canvas sign-in from the site: the PC opens its headed Chrome sign-in window for one account label and reports `{ok, note}`. No secret passes the hub. Migration 0049; client 0.33.0; see v3.75 | v3.75 |
| GET, POST /projects/:id/console; new GET /console/project, POST /console/project/changes; POST /projects, /console/projects (`kind`); GET /projects, /projects/:id; POST /projects/:id/jobs, /console/jobs; POST /jobs/:id/approve; GET /console/pending | Project consoles (a console terminal per project, turns scoped to it, 403 `wrong_project`) and the `workspace` project kind (no repos, no plan job, active at once, its local-builder jobs approved without a repo). Migration 0050; client 0.34.0. A hub before it answers 404 to the new routes and 422 to `kind`; see v3.76 | v3.76 |
| GET /projects, GET /projects/:id; new POST /projects/:id/finish; the projects loop | An AUTO project whose sections are all done or skipped stays `active` and gets `verify_requested_at`; new `POST /projects/:id/finish {proof}` moves it to `done` with `verified_at` (409 `not_ready` otherwise). Both fields on the project and the list; project `jobs[]` carry `auto_retries`. PLAN unchanged. Hub before devices. Client 0.35.0 (`finishProject`) | v3.77 |
| New POST /jobs/:id/proofs, GET /jobs/:id/proofs | Job proofs: a lane device records a Builder's capped evidence per handoff step (command, exit code, output tail, sha, link); opsctl gates the merge on them. Migration 0052; client 0.36.0; see v3.78 | v3.78 |
| GET /runs, GET /admin/auditors; the `runs` and `auditors` loops | Values only, no field added or removed: an open run whose job is done, failed, dead or cancelled is not `running` (reads `outcome: "unknown"`), and the hourly prune ends such runs and open runs gone quiet (`ended_at` = now, `outcome: "unknown"`). An auditor's `current_target` is null while `running_job_id` is null, and the auditor loop clears a stored one. No client change; see v3.79 | v3.79 |
| POST /consoles/:lane/messages | Optional `via: "concierge"` on an owner message (any other value 422); stored in the body and returned by reads and the claim. Client 0.37.0; see v3.80 | v3.80 |
| POST /tasks/upsert | 2026-12-20: `url` must be an absolute http or https URL, or null/absent; any other scheme (`javascript:`, `data:`, `mailto:`) or an unparsable value is 422 `bad_body` and stores nothing. Stored rows unchanged; no client change; see v3.81 | v3.81 |
| POST /admin/findings, GET /admin/findings, POST /admin/findings/:id/fix, POST /jobs/:id/proofs | Proof-first for every agent: a finding needs `proof` (422 `proof_required`, `proof_too_large`) and reads it back (`null` on older rows); a fix for an unproven finding is 409 `finding_unproven`; job proofs take the claim kinds `qa`, `review`, `answer`, `fix` (an `answer` proof also on a `needs_answers` job). Migration 0053; client 0.38.0. Hub and opsctl in one release; see v3.82 | v3.82 |
| POST /queue/claim | Optional `agent` (a known agent name, else 422): claims only that agent's oldest job of the stage. Without it unchanged; a hub before it ignores the field. Client 0.39.0; see v3.83 | v3.83 |
| POST /jobs, POST /console/jobs | A create whose `idempotency_key` matches an existing job in another project, or outside any project when the caller is a project console turn (and the reverse), is 409 `idempotency_conflict` and changes nothing. A retry from the same project or the same lane still returns the existing row (200). No client change; see v3.84 | v3.84 |
| POST /jobs/:id/flags/helpmee/clear | A device may clear a `helpmee` flag that a later job state change made stale (a job event after the flag's `flag.set` carries another state than the job had when it was set); a live one is still 403. A person's clear is unchanged. No client change; see v3.85 | v3.85 |
| POST /queue/claim | Optional `exclude_repos` (0 to 60 owner/name, else 422): the claim skips jobs whose repo or a related repo is one of them (case-insensitive). Without it, or empty, unchanged; a hub before it ignores the field. Client 0.40.0; see v3.86 | v3.86 |
| New PATCH /projects/:id (person only; a device gets 403); `label` on GET /projects and GET /projects/:id | The owner's project label (ongoing, paused, done, archived or a custom 1-24 char label), separate from `state`. Migration 0054; client 0.41.0 (`setProjectLabel`); see v3.87 | v3.87 |
| GET /notifications, POST /console/finish, HELPMEE flags | Notification kinds `console` (a done console turn with text) and `helpmee` (a HELPMEE flag), and a nullable `link`; web tokens get a `webpush` FCM block, push data gains `link`; a work-lane push has no body. Migration 0055; client 0.42.0; see v3.88 | v3.88 |
| POST /d/v1/console/messages, GET /consoles/:lane/messages, POST /d/v1/console/claim | Optional `spoken` in a `text` message's body (a non-blank string of at most 500 chars, 1-2 plain sentences): stored and returned with the body. A bad `spoken`, or one on another kind, is 422 `bad_body`. Absent field = unchanged. No migration, no client change; see v3.89 | v3.89 |
| GET /projects | Each row gains `jobs: {total, done}`: every non-plan job of the project (section and change jobs, a project console's included) and how many are done. Read in the same aggregate as `remaining`; no new query. Absent from an older hub (a client falls back to `sections`). A v3 job on GET /jobs and GET /jobs/:id gains `created_at`. Client 0.43.0; see v3.90 | v3.90 |
| GET /admin/usage | `d1` gains `top`: today's 15 largest D1 readers by rows read, each `{key, rows_read, rows_written, calls}` with `key` `loop:<name>` or `route:<METHOD> <path pattern>`. Absent from an older hub. Migration 0056; no client change; see v3.91 | v3.91 |
| New `concierge` console key on GET /consoles/concierge and its messages, stop, reset, terminals and archives; POST /console/claim `{console: "concierge"}`; GET /console/pending `concierge`; new device routes `/concierge/lanes/:lane/...` | The Concierge's own console, messaged by the verified owner only (403 `not_owner`) and run by hub-lane devices. Its live turn acts in every lane and relays to a lane console; each write logs `concierge.action`. Migration 0059; client 0.46.0; see v3.92 | v3.92 |
| GET /d/v1/pc-agents/sync | The answer gains `lane`: the calling device's registered lane (`personal`, `work` or `hub`), on the full sync and `?agent=`. ops-pc keeps its config.json lane in step with it and runs Canvas and email only on `personal`. No new query; no client change; an older hub sends no `lane` and ops-pc keeps its config; see v3.93 | v3.93 |
| POST /queue/:id/progress | A lane device may append `text` and `issue_url` to a `stalled` or `devops` flagged job that no device holds under a live lease; no job field moves. No migration, no client change; see v3.94 | v3.94 |
| New GET /jobs/closed | One lane's done jobs (and cancelled ones with `cancelled=1`) by their real completion date, newest first, undated last, paged. The hub stores `jobs.closed_at` when a job is completed or cancelled. Migration 0060; client 0.45.0 (`closedJobs`); an older hub answers 404; see v3.95 | v3.95 |
| POST /questions/:id/answer | A device is 403 `forbidden` for an open owner question that starts with `ART DIRECTION (` or `HELPMEE (art direction`, in any state and with the lane's switch on. A `helpmee` notification leaves out trailing `[image:<id>]` lines. No migration, no client change; see v3.96 | v3.96 |
| New POST /checks/claim, /checks/:id/release, /result, /fix; GET /checks, /jobs/:id/check; POST /jobs/:id/owner-todos; GET /owner-todos, POST /owner-todos/:id/done, /dismiss; POST /runs role `taskmaster`; setting `taskmaster_daily` | The Taskmaster tests finished jobs: a queue of checks, their results, fix jobs, and steps only the owner can do. No job state or existing route changes. Migrations 0061, 0062; client 0.47.0; an older hub answers 404; see v3.97 | v3.97 |
| Jobs with several PRs: the PR webhook, POST /queue/:id/complete (`merged_prs`), new POST /jobs/:id/prs/settle and /jobs/:id/reopen, GET /prs `unfinished=1`, POST /jobs/:id/flags | A job with two or more PRs is `done` only when each is merged or dropped with a reason (409 `prs_open`); a done job with an open PR can be reopened; a flag on a done job is 409 `job_done`. Single-PR and v1 jobs are unchanged. Migration 0066; client 0.50.0; see v3.98 | v3.98 |
| GET /jobs/closed | Optional `group` (a project id, a repo for its jobs outside projects, or `none`) and `failed=1` (adds that group's failed and dead jobs). `closed_at` is now also set when a job is dead. Migration 0065; client 0.49.0; an older hub answers 422; see v3.99 | v3.99 |
| POST /queue/:id/qualify, new POST /jobs/:id/after-merge and /console/jobs/:id/after-merge, POST /queue/:id/complete, the PR webhook, POST /jobs/:id/prs/settle | Job field `after_merge`: steps and Done-when items proven only after the merge. A job with an unproven one stays in its state when its last PR merges, and `complete` is 409 `after_merge_open`. An empty list changes nothing. Migration 0068; client 0.51.0; an older hub answers 422 or 404; see v3.101 | v3.101 |
| POST /queue/:id/complete | New result `not_achieved` with `note` (the reason) and `question_id`: the holder ends a building `local-builder` job as `failed`, note `not achieved: <reason>`, once BigBossSteven approved the question (else 409 `not_approved`). `done` and `failed` are unchanged. No migration; client 0.52.0; an older hub answers 422; see v3.102 | v3.102 |
| POST /projects, PATCH /projects/:id, POST /projects/:id/state, POST /jobs, POST /projects/:id/jobs, POST /queue/claim, all job and project reads | Projects gain `mode` (`classic` or `managed`) and `goal`; a managed project without a goal does not start (409 `bad_state`). Jobs gain `priority` (0 to 3, default 2) and `board_id`; the claim takes the lowest priority number first, then the oldest. Every new request field is optional. Migration 0069; client 0.53.0; an older hub answers 422 to them; see v3.103 | v3.103 |
| GET /boards, GET /boards/:id, POST /jobs/:id/priority, POST /jobs/:id/board | New: every board with its progress and what waits on the owner, one board's jobs by state, and changing a job's priority or board. The two POST routes also exist under /console. No existing shape changes. Migration 0070; client 0.54.0; an older hub answers 404; see v3.104 | v3.104 |
| New /claude-logins routes; command kind `claude_login` | The owner signs a device in to Claude from the site: the device posts its sign-in link and takes the one-time code. No existing shape changes. Migration 0071; client 0.55.0; an older hub answers 404; see v3.105 | v3.105 |
| New POST /jobs/:id/close-unmet and /console/jobs/:id/close-unmet; job reads | The owner ends a merged job whose open after-merge items will not be met: `done`, with them in the new job field `not_met` (null for any other job), never as proven. Migration 0072; client 0.56.0; an older hub answers 404; see v3.106 | v3.106 |
| POST /claude-logins takes `connection`; command kind `mcp_login`; a claimed command carries `connection`; POST /connections may clear a helpmee | The owner signs a lane in to an MCP server from the site, and the job that waits for it goes on. A Claude sign-in is unchanged; its shape gains `connection` (null). Migration 0073; client 0.57.0; an older opsctl ignores the command, so it times out; see v3.107 | v3.107 |
| PATCH /projects/:id takes `limits`; project reads carry `limits` and `limits_draft`; POST /projects/:id/state approves a draft | What a managed project's manager may do without asking. The planner drafts it; only the owner sets or approves it, so with a draft only the owner starts the project (else 403). Classic projects are unchanged. Migration 0074; client 0.58.0; an older hub answers 422 to `limits` and lacks both fields; see v3.108 | v3.108 |
| POST /boards/:id/log, POST /boards/:id/messages, GET /boards/messages, POST /boards/messages/:seq/read | New: a standing board's log and the owner's messages to a board's manager. GET /boards/:id adds `log`; GET /boards fills `pm` for standing boards. POST /jobs/:id/flags takes the manager's HELPMEE on a done standing-board job. Migration 0075, client 0.59.0 | v3.109 |
| POST /jobs/:id/approve; the minute loop; POST /jobs | A lane device approves AUTO jobs of an active managed project while its `approve` limit is not `ask`; with `ask` the loop approves none either. A `pm:` key counts toward 3 per standing board in 24 h, then 429 `manager_limit` | v3.109 |
| New /credentials and /branch-repairs routes, /jobs/:id/branch-repairs; command kinds `credential` and `branch_repair`; connection kind `device_credential` | The owner gives a device a missing credential, sealed in his browser, and lets a job move its own branch back to a commit, both from the site. No existing shape changes; two `fix` texts now name the site's Connections page. Migration 0076; client 0.60.0; an older hub answers 404 and an older opsctl ignores the commands, so they time out; see v3.110 | v3.110 |
| /branch-repairs routes and /jobs/:id/branch-repairs | New `kind: "delete"`: the owner approves the deletion of one branch or `deleted/...` tag, once, and the device keeps a private backup. A branch repair gains `kind: "move"`; nothing else of it changes. Migration 0077; client 0.61.0; an older hub answers 422; see v3.111 | v3.111 |
| GET /jobs/history takes `detail=1` and `job=<id>`; new POST /efficiency-proposals, GET /efficiency-proposals?state=open, POST /efficiency-proposals/:id/decide | Waiting, CI runs, cost and tokens per job, and one proposal per cause of a slow or repeating job. Migrations 0080 and 0081; no client change; an older hub answers 422 to the parameters and 404 to the routes; see v3.114 | v3.114 |
| New POST /fast-fixes, POST /fast-fixes/:id (device); GET /projects/:id and GET /boards/:id | New: the record of a fast fix in a managed project, its permanent PR and its undo. Both reads add `fast_fixes`. Migration 0082; client 0.64.0 | v3.115 |
| GET /checks, POST /checks/claim; `loop:checks`, `loop:projects` | A job of a managed project gets no check when it finishes. The project gets one, `done`, at its end, on its section job that finished last; until then POST /projects/:id/finish answers 409 `not_ready`. No new route, shape or migration; no client change; see v3.116 | v3.116 |
| New GET and PUT /managed-mode (person); POST /projects without `mode` | Whether AI-managed mode is ready to become the main one, and the default mode of new projects, which only the owner changes. A project created without `mode` takes that default, `classic` until the owner changes it. No migration; client 0.67.0; an older hub answers 404; see v3.118 | v3.118 |
| GET /boards/:id | Each job adds `scheduled`, as on GET /jobs/:id. No new route, query or migration; client 0.66.0 | v3.119 |
| GET /projects/:id, GET /jobs/history, POST /runs | Cost totals keep the runs that the 30-day cleanup deletes. New `runs_without_cost` and `usage_incomplete`. A run too old to store answers 410 `run_too_old`. Migration 0083; client 0.68.0; see v3.120 | v3.120 |
| GET /boards | Each project board adds `drive`, `updated_at`, `verify_requested_at` and the count of its sections in each state, as on GET /projects. No new route, query or migration; client 0.69.0 | v3.121 |
| New POST /questions/:id/raise (device); POST /queue/:id/ask of a qualifying job; `loop:projects`, `loop:opsAlerts`, POST /branch-repairs/:id/result | A question marked for the project manager waits for it without calling the owner; the manager raises it with a note. No HELPMEE for a give-up of auto-retry in a managed project, no `Job dead` push and no HELPMEE of a failed branch move on a board with a manager. No migration; client 0.70.0 | v3.122 |

Client: `@ops-hub/client` 0.7.0 has a typed call for every v3 route (the v3.15 `listJobSummaries` and `listJobsPage` and the v3.16 console calls are in 0.8.0, the v3.18 calls in 0.9.0, the v3.22 archive calls in 0.10.0, the v3.24 `cancelled` state in 0.11.0), including the v3.12 device commands and the
v3.13 lane fields (`gh release download client-v0.7.0 -R milosanokklis-debug/ops-hub -p 'ops-hub-client-*.tgz'`, then
`npm install ./ops-hub-client-0.7.0.tgz`). 0.6.0 still works against the v3.13 hub. Releases 0.2.0 and 0.3.0 still work against the v3 hub.

## Contract v2 (v2.1), kept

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
- Never call the Claude API. Any model work goes through the Claude apps, the way the PC's opsctl roles do it (Claude Code sessions, no API keys). No model API keys anywhere.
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
| url | string or null | Link back to the source: an absolute http or https URL, or null (v3.81) |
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
| repo, path | string | Where the work happens. One running job per repo and path (v1 claims; v3.20: approved claims check the branch instead) |
| title, prompt | string | The prompt becomes the controller's base query |
| idempotency_key | string | Unique. A repeat create returns the existing job |
| state | string | ready, claimed, questions, running, review, done, failed or dead |
| lease_expires_at | string or null | Set on claim and on renew |
| attempts | integer | Incremented when a lease expires or a run fails |
| pr_url, note | string or null | Filled by the controller |
| questions | Question[] | Returned with every job |

Question: id, job_id, text, answer (null until answered), asked_at, answered_at.

Event: id (integer, increasing), at, actor, type, subject_id, data. Append-only, except `job.renewed` rows older than
7 days, pruned hourly (v3.34, migration 0023; the database refuses every other delete). Every write to a task, job, question,
proposal, setting or notification adds one. Actors: `device:<id>`, `person:<email>`, `service:<name>`, `hub`,
`github`, `link`, `mcp:<lane>`. A service token that forwards the owner's verified Access JWT in
`X-Owner-Access-Jwt` acts as `person:<email>` (v3.29).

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
| device_answer_personal | boolean | false | "Let my PC answer questions on my personal jobs" (v3.11) |
| device_self_approve | boolean | false | "Let my PC approve and reject its own personal jobs" (v3.11) |
| device_answer_work | boolean | false | "Let my work PC answer questions on my work jobs" (v3.13) |
| device_self_approve_work | boolean | false | "Let my work PC approve and reject its own work jobs" (v3.13) |
| project_usage_cap_pct | integer | 50 | 0 to 100: the share of the account's weekly (seven_day) Claude usage that counted project jobs may use (v3.27); the personal lane's since v3.31. The hub stores it; the PC enforces it |
| project_usage_cap_pct_work | integer | 50 | 0 to 100: the same cap for the work lane (v3.31) |

A device reads every field except the other lane's two permission switches (v3.13).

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
| kind | string | summary, progress, checkin, warning, proposal, offline or dead; console or helpmee (v3.88) |
| dedupe_key | string | Unique. The same key is never queued twice, so nothing repeats |
| title, body | string | Fixed wording, built from stored data |
| actions | Action[] | Buttons for the whole notification (e.g. Approve, Reject) |
| items | Item[] | One per task for progress and check-in: {task_id, title, actions} |
| state | string | queued, held, sent or failed |
| hold_until | string or null | Not delivered before this time (quiet hours, a running block) |
| created_at, sent_at | string, string or null | |
| last_error | string or null | e.g. no_channel when no push channel is set up |
| link | string or null | v3.88: the website path a tap opens (console and helpmee); null for the other kinds |

Action: {label, url}. `url` is a signed one-tap link (`/p/a/<token>`). One POST to it is the whole answer.

Progress labels are exactly `Done`, `Partly`, `Not started`. Proposal labels are exactly `Approve`, `Reject`.

### Proposal (v2)
A calendar change that needs the owner's approval: id, lane (personal or work, v3.13), kind (add, move, delete or
other), title, detail (object, free-form, e.g. the event and its new time), state (pending, approved or rejected), created_at, created_by,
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
| GET /jobs/:id | Both | One job, same shape as a GET /jobs item (questions, flags, progress). A device sees only its own lane's jobs: another lane's job is 404, as is an unknown id |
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
| POST /proposals | Both | {kind, title, detail?}; a person may add lane? (default personal) | Proposal, 201 (v3.13: a device's is in its own lane) |
| GET /proposals | Both | state?; a person may add lane? | Proposal[] (v3.13: a device sees only its own lane) |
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
503 `d1_quota` when the hub's D1 database has used its daily read limit (v3.43, below).
A once-a-day run (summary, check-in) that fails is tried again the next minute. A device reads proposals and settings only for its own lane (v3.13); only a person changes settings.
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
  "actions": "[{\"label\":\"Approve\",\"url\":\"https://hub.example.com/p/a/...\"}]",
  "items": "[{\"task_id\":\"...\",\"title\":\"...\",\"actions\":[{\"label\":\"Done\",\"url\":\"...\"}, ...]}]" }
```

The app builds the notification and calls the action url with POST on a tap (one tap is the whole answer; for
Partly it may send `{"minutes_left": n}`). FCM caps a message at 4 KB: when the data would pass 3500 bytes, `items`
is sent as `[]` and `items_truncated` is `"true"`; the app then reads `GET /d/v1/notifications/<id>`.
A token FCM reports as unregistered is dropped. Without FCM secrets (FCM_SERVICE_ACCOUNT) the notification stays
queued with last_error `no_channel` (`no_tokens` when no phone is registered, `no_link_secret` without
LINK_SECRET) and is delivered once that is fixed. After 5 failed tries it is failed; a queued notification that
still has a last_error after 24 hours becomes failed, so a late fix does not flood the phone.
Email (the morning summary and, from v3.28, the usage-limit hit) goes through the Worker's send_email binding MAIL from the var EMAIL_FROM to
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
  push. The nightly backup is not the hub's job: the owner's PC runs `scripts/backup-local.sh` (docs/owner-steps.md).

`since` on /events is an event id (later ids) or an ISO time (later events), as in v1. Lists return at most 1000 rows
(200 for notifications); page with since.

### v2.10 GitHub webhook
`POST /p/github` checks `X-Hub-Signature-256` (HMAC-SHA256 of the raw body with GITHUB_WEBHOOK_SECRET, constant
time; unset or empty secret is 401 for every call), stores the
delivery once per `X-GitHub-Delivery`, answers 202, and processes it in the timer. A `pull_request` event with action
`closed` and `merged: true` first marks the PR's `job_prs` row merged, then marks done (actor `github`, in any lane)
each job that is not done or dead, has the PR's html_url as its pr_url and, for a v3 job, has no other unsettled PR
(v3.98; the PR may then be any of the job's PRs, so the last one to merge ends the job). A closed but unmerged PR changes nothing. Other event types get 202 and are not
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
  v3.20: this skip applies to the v1 claim (no stage) only; see v3.3 for approved claims.
- Unknown ids, and person-only routes called under /d/v1, return 404 JSON. Answering an answered question is 422.
- When a job leaves its run (done, failed or lease expired), its open questions get the answer
  "(closed: the job left this run unanswered)" and a question.closed event.
- While a question is open, POST /queue/:id/report returns 200 but leaves the job in questions.
- Lists are bare JSON arrays. Creates return 201.

## Contract v3: coding jobs

The always-on controller is replaced by agents started per job on the PC of the job's lane: a Qualifier refines
the job into a handoff and a brief, the owner approves it, and a Builder builds it. BigBossSteven answers Builder
questions; Devops and a Watchdog keep jobs moving. The hub stores the states, flags, approvals and progress; it runs
no model. Every rule below is lane-scoped like v1: a device sees and changes only its lane's jobs (403 otherwise),
so work jobs only ever reach the work PC's devices.

### v3.1 Two flows
`flow` is `v1` or `v3`. A job created without `flow` is a v3 draft (the default since hub-repo-validate); send
`flow: "v1"` explicitly for a v1 job, which keeps the v1 states and routes exactly as before. A v3 job uses the v3
states. Existing jobs keep their flow; the hub never moves a job from one flow to the other.

v3 states: `draft` → `qualifying` → `needs_answers` → `qualifying` → `awaiting_approval` → `approved` → `building` →
`review` → `done`, plus `failed` and `dead`. `failed` is kept from v1 and the hub does not set it: a failed run is
retried, then dead.

| v3 state | Meaning | Who moves it on |
|---|---|---|
| `draft` | Created, not yet in the queue | Person or device of the lane: POST /jobs/:id/submit |
| `qualifying` | Waiting for a Qualifier (lease_expires_at null) or held by one (lease set) | Qualifier: ask or qualify |
| `needs_answers` | The Qualifier asked the owner; no lease | The last owner answer returns it to qualifying (a person may approve a stored handoff from here and from qualifying, v3.62) |
| `awaiting_approval` | Handoff and brief stored; no lease | Person: approve or reject (or the job's own personal device, v3.11) |
| `approved` | Waiting for a Builder | Builder: claim {stage: approved} |
| `building` | Held by a Builder under a lease | Builder: report, complete |
| `review` | PR open, outside the lease timer | Builder complete, or the webhook of its last PR (v2.10, v3.98) |
| `done`, `dead` | Final, but a done job with an open PR can be reopened (v3.98) and a dead one retried (v3.48) | |

v1 states read as v3 states like this (for screens that show both flows):

| v1 state | Reads as | Note |
|---|---|---|
| `ready` | `approved` | v1 jobs need no approval |
| `claimed` | `building` | |
| `running` | `building` | |
| `questions` | `building` with an open question | v1 questions go to the owner |
| `review`, `done`, `failed`, `dead` | the same | |

Creating: `POST /v1/jobs` with `flow: "v3"` creates the job in `draft`. A device may also create a v3 job, in its own
lane only (`POST /d/v1/jobs` without `flow: "v3"` is 404, as in v1; another lane is 403); it still needs a person's approval
before anything builds. The v1 idempotency rule holds for both flows.

### v3.2 Job fields (v3)
Every job, in both flows, carries these fields as well as the v1 ones:

| Field | Type | Notes |
|---|---|---|
| flow | string | v1 or v3 |
| handoff | string or null | The Qualifier's refined handoff document (markdown) |
| brief | string or null | A short brief the website reads aloud for approval |
| agent | string or null | The Builder definition the Qualifier picked: one of the nine agents of v3.100 (`ops-builder`, `local-builder`, `agent-researcher`, `agent-maker`, `ui-tokens`, `ui-components`, `ui-layout`, `ui-state`, `ui-qa`). The hub refuses any other value on qualify (the legacy `builder` too; migration 0012 turned stored ones into ops-builder); old jobs may still name `ui-builder` or `ui-forge`. Null only before qualification (draft, qualifying); from awaiting_approval on it is always set |
| tier | string or null | `opus` or `sonnet`. Null only before qualification; from awaiting_approval on it is always set (migration 0012 defaulted old jobs to sonnet) |
| mode | string or null | `light` or `critical`: how the job is built. Qualify sets it: a missing mode is stored as `light`, an unknown one is refused; from awaiting_approval on it is always set (migration 0013 gave old jobs `light`; null only before qualification). The holder may raise it with `POST /queue/:id/mode`; it is never lowered |
| reasoning | string or null | One line on why that agent and tier |
| decision_note | string or null | The owner's note on approve or reject |
| session_ref | string or null | The Builder's session, so a fresh session can continue it |
| branch | string or null | The Builder's branch |
| last_activity_at | string or null | Hub time of the last device write on the job (v3.7) |
| created_by | string or null | The actor that created the job (`device:<id>`, `person:<email>`, `service:<name>`); null for old jobs with no `job.created` event (v3.11) |
| flags | Flag[] | Every flag ever set on the job, oldest first (v3.6) |
| progress | ProgressEntry[] | The progress log, oldest first (v3.8) |
| related_repos | string[] | Other `owner/name` repos the job touches, at most 5 (multi-repo, below) |
| pr_urls | string[] | Every PR the job opened (multi-repo); `pr_url` stays the primary repo's |
| after_merge | string[] | The steps (`"3"`) and Done-when items (`"done:2"`) proven only after the merge (v3.101); `[]` for most jobs |
| not_met | object or null | `{items, reason, follow_up, by, at}`: the after-merge items the owner ended the job without (v3.106); null for any other job |
| priority | integer | 0 (most urgent) to 3 (v3.103) |
| board_id | string | The board the job is on: its project's id, else a standing board's (v3.103) |
| repos | string[] | `repo` followed by `related_repos`: every repo the job touches |
| drive | string | `plan` or `auto` (v3.25): who drives the job. Default `auto`; migration 0015 gave old jobs `auto` |
| merge_allowed_at | string or null | When the owner allowed a PLAN job to merge (v3.25); null until then, always null for `auto`. Legacy: kept for compatibility, no effect on merging. |
| merge_allowed_by | string or null | The actor that allowed it (`person:<email>`, `service:<name>` or `console:<lane>`). Legacy: kept for compatibility, no effect on merging. |
| project_id | string or null | The project the job belongs to (v3.27); null outside a project |
| section_key | string or null | The project section the job builds (v3.27); set on `section` jobs only |
| project_role | string or null | `plan`, `section` or `change` (v3.27); null outside a project |
| chat | object | `{last_seq, unread_owner, read_seq}` (v3.25): the job chat's last seq (0 for none), the owner messages its Qualifier has not read, and the seq up to which it read them (unread = owner messages after `read_seq`) |

Question (v3 fields):

| Field | Type | Notes |
|---|---|---|
| audience | string | owner or steven. v1 questions are owner |
| answered_by | string or null | The actor that answered: `person:<email>` (also a service token forwarding the owner's JWT, v3.29), `service:<name>`, `device:<id>`, `mcp:<lane>`, or `hub` for a closed question |

### v3.3 Claims and leases
`POST /d/v1/queue/claim` takes an optional body `{stage: "qualifying" | "approved"}`.
- No body, `{}` or no stage: the v1 claim, unchanged. Only `ready` (v1) jobs are claimed, never a v3 job.
- `stage: qualifying`: the oldest qualifying job of the lane with no holder. Its state stays `qualifying`; the lease
  and holder are set.
- `stage: approved`: the oldest approved job of the lane; it moves to `building` under the lease. v3.20 (parallel
  builds): several jobs on one repo and path may build at once. The claim skips a job only when its `branch` is set
  and another running job (claimed, questions, running or building) on the same repo has the same `branch`; the next
  oldest job is tried instead. A job's branch is known once a `progress` call sets it (a retried job keeps it), so two
  fresh jobs headed for the same branch are not caught here. Merge conflicts between parallel PRs are the builders'
  job (merge main before merging).
- The per-repo cap (how many builds one repo may run at once) is enforced on the device by opsctl, not by the hub.
- The v1 claim's one-job-per-repo-and-path rule counts `building` as running.
- The v2.6 usage pause applies to every stage. A claim answers 204 when there is no job.
- Renew, the 10-minute lease and 409 lease_lost are as in v1, for qualifying and building jobs.
- Lease expiry (the minute timer): a held qualifying job stays `qualifying` with no holder; a building job returns
  to `approved`. attempts goes up by one, and at 3 the job goes to `dead`. needs_answers, awaiting_approval and
  review hold no lease and never expire. A v3 retry keeps the job's open questions, progress, session_ref and branch,
  so the next session continues; done and dead close open questions as in v1.
- `POST /queue/:id/complete`: `done` moves a building or review job to `done` (on a qualifying job it is 409
  bad_state: a Qualifier qualifies, it never finishes a job). pr_url is optional: a building job may be
  completed `done` with no pr_url (a `local-builder` job changes no repo; its report is in the note). `failed` is a retry like an expiry: building
  back to approved, qualifying stays qualifying, attempts + 1, dead at 3.
- `POST /queue/:id/report` on a v3 job: `state: review` moves building to review; `state: running` means `building`
  (it moves a review job back to building under a fresh lease).

### v3.4 Handoff, brief and approval

| Method and path | Caller | Body | Effect |
|---|---|---|---|
| POST /jobs/:id/submit | Both | none | draft → qualifying. 409 bad_state in any other state |
| POST /queue/:id/qualify | Device | (holder) {handoff, brief, agent, tier: opus or sonnet, reasoning} | qualifying → awaiting_approval, lease released. 409 bad_state while an owner question is open |
| POST /jobs/:id/approve | Person (device: v3.11) | {note?} | awaiting_approval → approved, attempts reset to 0. v3.62: a person also from qualifying or needs_answers when a handoff is stored |
| POST /jobs/:id/reject | Person (device: v3.11) | {note} | awaiting_approval → qualifying (no holder), decision_note = note |

handoff is 1 to 100,000 characters, brief 1 to 2,000, agent one of the eleven agents of v3.67, tier one
of `opus`, `sonnet`, mode one of `light`, `critical` (a missing or unknown agent or tier, or an unknown mode, is 422 bad_body, the hub's bad-body status, and the job stays
qualifying), reasoning 1 to 500 on one line, note 1 to
10,000. Approve of an awaiting_approval job that has no valid agent, tier and mode is 409 bad_state, and a claim with
`stage: "approved"` skips such a job (204 when nothing else is ready; the same holds for a job without a mode). Approve and reject outside awaiting_approval are 409 bad_state (v3.62: except a person's approve of a stored handoff); under /d/v1 they are 403 unless v3.11 allows
the device.
Events: `job.submitted`, `job.qualified`, `job.approved`, `job.rejected`.
v3.40: a job of an active AUTO project can also be auto-approved by the hub, with no approve call (see v3.40).

### Job repo format and cancel (hub-repo-validate)

- `POST /jobs` takes `repo` as `owner/name` (GitHub rules: owner letters, digits and hyphens, no leading hyphen, up to 39;
  name letters, digits, `.`, `_`, `-`, up to 100). A `https://github.com/owner/name`, `.git` or trailing-slash URL is
  stored as `owner/name`. A bare name or any other form is 422 `bad_body` and the detail says to send `owner/name`.
  Existing rows are not changed.
- `POST /jobs/:id/cancel` (Both; a device only for a job of its own lane; body `{note?}`): a job that is not `done`,
  `failed` or `dead` is stored as `failed` with note `cancelled` or `cancelled: <note>`, no holder and no lease, and
  one `job.cancelled` event; reads show it as `cancelled` (v3.24). A job already terminal is returned unchanged (200, no event), so it is safe to repeat.
  Nothing is deleted. The client calls it `cancelJob(id, note?)`.

### Multi-repo jobs (hub-multi-repo)
A v3 job keeps `repo` (primary) and may touch more repos. The three fields above are additive and v3 only (a v1 job keeps
exactly the v1 fields; sending `related_repos` or `pr_urls` for one is 422). Migration `0005_multi_repo.sql` adds two
nullable columns; existing rows are unchanged and read as `[]`.
- `related_repos`: set by `POST /jobs` (`flow` v3) and by `POST /queue/:id/qualify` while the job is qualifying (a list
  sent on qualify replaces the one from create; leaving it out keeps it). An array of at most 5 `owner/name` (or GitHub
  URLs, normalised as for `repo`); duplicates are dropped; the primary repo or a bare name is 422.
- `pr_urls`: `POST /queue/:id/progress`, `report` and `complete` take `pr_urls`, an array of at most 10
  `https://github.com/owner/name/pull/N`, deduped. It is the whole list the device sends: the last write wins (a later, shorter list drops the earlier entries), and leaving it out keeps the stored list. A dropped entry keeps its PR record, so it still counts as one of the job's PRs until it is settled (v3.98). Not a PR url, not
  an array, or a v1 job: 422.
- `repos` is computed (`[repo, ...related_repos]`) and is in every job response, including a claim, so a device can lock
  every repo the job touches. The hub's claim checks (v1 repo and path, v3.20 branch) look only at the primary repo.

### v3.5 Question audiences
`POST /queue/:id/ask` takes `{text, audience?: "owner" | "steven"}` (holder only, as in v1).
- v1 job: audience must be owner (the default); v1 behaviour.
- v3 qualifying job: audience owner (the default). The job moves to `needs_answers` and the lease is released.
- v3 building or review job: the default is steven, which sets the `question` flag. audience owner is a HELPMEE:
  it sets the `helpmee` flag. The job stays in its state and the lease is renewed.
- Any other state is 409 bad_state; audience steven on a v1 or qualifying job is 422.

`POST /questions/:id/answer` `{answer}`:
- A person (and MCP `answer_question`) may answer any question; answered_by is the caller's actor.
- A device (`POST /d/v1/questions/:id/answer`) may answer only `steven` questions of its own lane (403 for an owner
  question of a v3 job or another lane; 404 for a v1 job's question, as in v1); answered_by is `device:<id>`.
  Exception (v3.11): with `device_answer_personal` on, a personal-lane device also answers owner questions of
  personal v3 jobs (v3.13: likewise a work-lane device on work jobs with `device_answer_work` on).
  Exception (v3.17): a device answers owner questions of its own lane's jobs in `needs_answers` (Qualifier
  questions) with no setting; see v3.17.
- When the last open owner question of a needs_answers job is answered, the job returns to `qualifying` with no
  holder (event `job.qualifying`). When the last open steven question of a job is answered, its question flag is
  cleared; when the last open owner question of a building or review job is answered, its helpmee flag is cleared
  (cleared_by is the answerer). A v1 job returns to running as in v1.

### v3.6 Flags
Flag: `{id, job_id, kind, reason, set_by, set_at, cleared_at, cleared_by}`. Kinds: `stalled` (set by the watchdog),
`question` (Builder → Steven), `helpmee` (Steven → owner), `devops` (a help request), `usage` (paused for the
Claude usage limit, v3.28). A job has at most one active
(not cleared) flag of each kind.

| Method and path | Caller | Body | Effect |
|---|---|---|---|
| POST /jobs/:id/flags | Both | {kind, reason: 1-2,000 chars} | Sets the flag. Already active: 200, nothing changes. Returns the Job |
| POST /jobs/:id/flags/:kind/clear | Both | none | Clears the active flag. None active: 200, nothing changes. Returns the Job |

- A person sets and clears every kind. A device of the job's lane sets every kind and clears stalled, question and
  devops; clearing helpmee is 403 for a device (only the owner clears a HELPMEE), unless the flag is stale (v3.85).
- Setting writes an event `flag.set`, clearing writes `flag.cleared` (subject: the flag id; data: job_id, kind).
- Setting a flag on a `done` job is 409 `job_done` (v3.98): nobody acts on it. Clearing one still works, and so does `helpmee` on a project's plan job, which is done once the project starts, and
  (v3.109) a `helpmee` whose reason starts `PM: ` or `PM limit: ` on a job without a project: the call of a standing board's manager.
- An unknown kind is 422; a job of another lane is 403; an unknown job is 404.
- `GET /jobs?flag=<kind>` lists only jobs with that flag active; `GET /jobs?state=<state>` filters by state. Both
  may be combined.

### v3.7 Last activity
`last_activity_at` is set to the hub time of every device write on the job: create, submit, claim, renew, ask,
answer, report, qualify, progress, complete, and approve or reject (v3.11). Flag writes do not count, so the watchdog's own stalled flag does not
look like work. The watchdog reads it from `GET /d/v1/jobs`.

### v3.8 Progress log

| Method and path | Caller | Body | Effect |
|---|---|---|---|
| POST /queue/:id/progress | Device | (holder) {text, issue_url?, pr_url?, step?, of?, session_ref?, branch?} | Appends an entry; returns the Job |

ProgressEntry: `{id, job_id, at, actor, text, issue_url, pr_url, step, of}`. The log is append-only.
- The job must be held by the device: qualifying or building under a live lease, or review (409 lease_lost).
  v3.14: also a `done` job whose `claimed_by` is the device (the webhook and complete keep it); that only appends the
  entry; the state and the job's fields stay (only `updated_at` and `last_activity_at` move). Another device, and a failed
  or dead job, get 409 lease_lost, except for the v3.94 note on a stalled or devops flagged job that no device holds.
- text is 1 to 10,000 characters; urls up to 2,000; step and of are integers 1 to 10,000 with step <= of when both
  are given; session_ref and branch up to 500. Unknown fields are 422.
- pr_url, session_ref and branch, when given, are also stored on the job (pr_url so the PR webhook matches it, v2.10).
- Event `job.progress` (subject: the job id).

### v3.21 Job mode
`mode` is `light` or `critical`. The Qualifier sets it with qualify (a later re-qualify, after a reject, may set it
again). A running builder may raise its own job to `critical`; nobody lowers it while it builds.

| Method and path | Caller | Body | Effect |
|---|---|---|---|
| POST /queue/:id/mode | Device | (holder) {mode: "critical", reason} | Sets mode to critical, appends a progress entry `mode raised to critical: <reason>`; returns the Job |

- The job must be a v3 job in `building`, held by the device (409 otherwise; another lane is 403). Two raises at once: one wins, the other is 409.
- `mode: "light"` (lowering) or a job already `critical` is 409 bad_state and nothing changes.
  A missing or unknown mode, a missing or empty reason (1 to 2,000 characters) or an extra field is 422.
- Migration 0013 adds the column and gives every v3 job past qualification `light`.
- Event `job.mode` (subject: the job id).

### v3.9 Events
Every v3 step writes an event: `job.created`, `job.submitted`, `job.claimed`, `job.renewed`, `job.asked`,
`question.asked`, `question.for_pm` (v3.122), `question.answered`, `job.qualifying`, `job.qualified`, `job.approved`, `job.rejected`,
`job.progress`, `job.mode`, `job.reported`, `job.done`, `job.failed`, `job.lease_expired`, `flag.set`, `flag.cleared`.
Job events carry data `{state, attempts}` after the change.

### v3.10 Errors (v3)
409 `bad_state`: the job is not in a state the route accepts. 403 `forbidden`: the caller's role may not do this
(a device answering a HELPMEE owner question or clearing helpmee, unless v3.11 allows it; a Qualifier question is
open to a lane device, v3.17). Other errors as in v2.

### v3.11 Device permissions (opt-in, personal lane only; v3.13 adds the work-lane switches)
Two Settings, both default false. Only a person changes them (`PUT /settings` stays person-only); the hub always reads
them from its own store, never from a request. Old settings rows read as false.
- `device_answer_personal`: a personal-lane device may answer `audience: owner` questions of any personal-lane v3 job,
  whoever created it. The needs_answers → qualifying and helpmee rules of v3.5 apply as for a person.
- `device_self_approve`: a personal-lane device may approve or reject a personal-lane job in `awaiting_approval` only
  when the job's `created_by` is that same device (`device:<id>`). `device_answer_personal` alone grants nothing here.
- v3.13: `device_answer_work` and `device_self_approve_work` give a work-lane device the same rights on work jobs.
- Everything else stays 403: the lane's setting off (403 `forbidden`; since v3.17 a Qualifier question of a
  `needs_answers` job is open to a lane device anyway, so the answer switch only matters for HELPMEE questions of
  building and review jobs; another lane's job 403
  `wrong_lane`), another device's job, a person-created job, or a job with `created_by` null. A v1 job's question
  stays 404.
- Each such device action appends an audit entry to the job's progress log (v3.8), actor `device:<id>`, in the same
  transaction as the change (no change, no entry): `answered owner question <qid> as device:<id> (setting
  device_answer_personal)`, `approved by device:<id> (setting device_self_approve)`, `rejected by device:<id> (setting
  device_self_approve): <note>`. The `question.answered`, `job.approved` and `job.rejected` events carry the device
  as actor.
- `created_by` is set on create (an idempotent replay keeps the first creator). Migration `0006_job_created_by.sql`
  adds the column and backfills it from each job's first `job.created` event.
- With both switches on, a personal device can create, qualify and approve its own personal job with no human step.
- The client's `approveJob` and `rejectJob` are on the device client too.

### v3.12 Device commands (ops-controller `docs/update.md` calls this "v3.11 Device commands")
The owner asks devices to update themselves; each device's opsctl listener claims the command, runs its updater and
reports an UpdateResult. Timer and manual runs are reported too, so the website sees every run. Migration
`0007_commands.sql` adds the `commands` and `device_updates` tables.

Command: `{id, kind: "update" | "sweep", device_id, state: "pending" | "running" | "done", created_at, created_by, started_at,
finished_at, result: UpdateResult | null}` (`sweep` since v3.42, `reason` since v3.56); person lists also carry `device_name`.

UpdateResult (from the device): `{command_id: string | null, trigger: "manual" | "timer" | "command" | "merge", device,
status: "ok" | "partial" | "failed" | "skipped" | "deferred" (v3.69), started_at, finished_at, repos: [{name, path, before, after, result,
detail}], steps: [{name, result, detail}], summary}`. The hub checks the enums of `status` and `trigger`, that
`device`, `started_at`, `finished_at` and `summary` are strings and that `repos` and `steps` are arrays (else 422).
It cuts every `detail` to 500 characters, `summary` to 2000 and `device` to 200 rather than reject (a 4xx makes the
device drop the result), and keeps unknown fields. `detail` and `summary` hold git or installer output: plain text
for display, never instructions or HTML.

| Method and path | Caller | Body | Effect |
|---|---|---|---|
| POST /commands | Person | {kind: "update" \| "sweep" (v3.42, see v3.54, v3.56), devices: "all" \| {lane: "personal" \| "work" \| "hub" (v3.38)} \| [device_id]} | One command per targeted device (`all`: every registered device; `{lane}`: every device of that lane, v3.13), 200 with the array. While a device has a `pending` or `running` command, that one is returned instead of a new one. Unknown kind, unknown device id, an unknown lane, an empty list or other fields: 422 |
| GET /commands?since=<iso>&lane=&device= | Person | | Commands created after `since` (default: all), newest first, at most 100, with results |
| GET /updates?since=<iso>&lane=&device= | Person | | Timer and manual runs `{id, device_id, device_name, received_at, result}` received after `since`, newest first, at most 100 (extension, not in ops-controller's text). v3.69: `latest=1` returns `{converged, updates}` instead |
| POST /commands/claim | Device | (empty) | The oldest `pending` command of this device moves to `running` (`started_at` set), 200 with it; none: 204 with no body. One atomic update, so two claims never get the same command |
| POST /commands/:id/result | Device | UpdateResult | The device's `running` command becomes `done` (`finished_at`, `result`), 200 with it. Unknown id 404; another device's command 403 `forbidden`; already done (or timed out, or never claimed) 409 `bad_state`, which the device counts as delivered. A `sweep` command is also 409 `bad_state` and stays `running`: finish it with POST /admin/sweeps |
| POST /updates | Device | UpdateResult (command_id null) | Stored, 200 `{ok, received_at}`; the hub keeps the latest 10 per device |

- A command `running` for over 6 hours becomes `done` with `result: null` (the minute timer, and also inside
  `POST /commands` before it looks for an active command), so a dead device never blocks a new update.
- A device sees and finishes only its own commands. The person routes are 404 for a device, the device routes 404 for
  a person.
- At most one `pending` or `running` command per device (a unique index), so concurrent posts cannot duplicate one.
- No events are written for commands.
- Client 0.6.0: person `createCommands`, `listCommands`, `listUpdates`; device `claimCommand` (null on 204),
  `commandResult`, `postUpdate`; types `Command`, `CommandInput`, `UpdateResult`, `DeviceUpdate`.

### v3.13 Lane isolation
A device (and an MCP caller, which has a lane and no device id) only sees and changes things in its own lane. A person
sees both lanes.
- Proposals have a `lane`. Migration `0008_proposal_lane.sql` adds the column; existing rows are `personal`. A device's
  proposal is in its own lane, and a `lane` field in a device's body is 422. A person may send `lane` (default
  `personal`). `GET /proposals` returns only the device's lane; a person may filter with `?lane=` (a device sending
  `?lane=` gets 422). Deciding stays person-only (also through the signed link), for both lanes.
- Per-lane permission switches: `device_answer_personal` and `device_self_approve` keep their v3.11 meaning for the
  personal lane; `device_answer_work` and `device_self_approve_work` (default false) give a work-lane device the same
  rights on work jobs. A switch only ever applies to a job of the device's own lane; another lane's job is 403
  `wrong_lane` whatever the switches. All other v3.11 rules stay (own job only for approve and reject, `created_by`
  match). The audit text names the setting used, e.g. `approved by device:<id> (setting device_self_approve_work)`.
- `GET /settings` for a device returns every field except the other lane's two switches: a work device sees no
  `device_answer_personal` or `device_self_approve`, a personal device no `_work` switches. `email_to` and
  `replan_url` are still shown to both lanes. A person sees and sets everything.
- `POST /commands` also takes `devices: {lane: "personal" | "work"}` (`hub` too since v3.38) (every device of that lane; none: 200 `[]`).
  It stays a person route (`"all"` included); a device still gets 404. `GET /commands` and `GET /updates` take
  optional `?lane=` and `?device=<id>` filters.
- Client 0.7.0: `Proposal.lane`, `ProposalInput.lane`, `listProposals({lane})`, the two `_work` Settings keys,
  `CommandInput.devices` with `{lane}`, and `lane`/`device` on `listCommands` and `listUpdates`.

### v3.14 Updates after a merge
- UpdateResult `trigger` may be `merge`: the device ran an update pass after a job's PR merged. Such a result also
  carries `job_id` (an unknown field the hub keeps, like each repo's `fix`: the step that clears a skipped repo).
  An unknown trigger is still 422.
- `POST /queue/:id/progress` also appends to a v3 job in `done` when `claimed_by` is the caller, so the device can post
  the update result to the merged job. The state does not change. Other devices, and failed or dead jobs, get 409.

### v3.15 Job list summary and paging
`GET /jobs` (both bases) takes three optional params. With none of them the response is unchanged: an array of full
jobs, oldest first (`created_at`, `id`), at most 1000. The lane rule is unchanged too (a device sees its lane, a person all).
- `fields=summary`: each item is only `{id, lane, repo, title, state, pr_url, lease_expires_at, flags, open_questions}`.
  `flags` is the array of active flag kinds, oldest set first (`[]` for v1 jobs); `open_questions` is the number of
  unanswered questions. No prompt, handoff, brief or progress. `flag` and `state` filters apply as before.
  Without `limit`/`cursor` the response is a plain array (cap 1000).
- `limit`: an integer 1 to 1000 (decimal digits only). Sending `limit` or `cursor` turns paging on; the default limit is 100.
- `cursor`: an opaque string, the `next_cursor` of the previous page (keyset on `created_at`, `id`, so no gaps or
  duplicates while jobs are added). Paging returns `{ "jobs": [...], "next_cursor": string | null }`; `null` is the last page.
  The items are full jobs, or summaries with `fields=summary`.
- 422 `bad_body`: `fields` other than `summary`, a `limit` outside 1 to 1000 or not an integer, a `cursor` that is not
  one the hub issued, and any other query key.
- Client: `listJobSummaries(filter?)` returns `JobSummary[]`; `listJobsPage({limit?, cursor?, fields?, flag?, state?})`
  returns `{jobs, next_cursor}` (no version bump yet).

### v3.16 Lane console
Each lane has exactly one long-lived conversation, the lane console, with a Claude Code session that runs on that
lane's PC user. The hub relays it: a person posts owner messages, the lane's device polls for work, runs a turn and
streams the output back. Polling only, no websockets. Migration `0009_console.sql` adds `consoles` (one row per lane,
both created by the migration) and `console_messages`; every row carries `lane`.

Console: `{lane, state, session_id, reset_at, status, last_seq, pending: {owner: bool, events: int}, turn}`.
- `state`, worked out when it is read:
  - `running`: a device holds a live turn. `stopping`: the owner asked to stop it.
  - `error`: a held turn ran past its `expires_at`, or the last turn finished with outcome `error` and no work waits.
  - `queued`: no live turn and work is due (an owner message waits, or an event batch is due, see Event injection).
  - `idle`: none of these.
- `session_id`: the Claude Code session to `--resume`; `null` means start a new session. `reset_at`: the last reset.
- `status`: a short status line the device set during the running turn (`null` outside a turn).
- `turn`: `null`, or `{id, kind: "owner" | "event", device_id, claimed_at, expires_at}` while one is held (also
  after it expired, until the next claim).
- `last_seq`: the lane's highest message seq. `pending.owner`: an owner message waits for a turn;
  `pending.events`: the number of event messages not yet handed to a turn.

Message: `{seq, lane, role, kind, body, created_at}`. `seq` is an integer that only grows (shared by both lanes, so
the numbers of one lane have gaps). `role` is `owner` (from a person), `console` (the session's output), `event`
(appended by the hub) or `system` (hub or device notes: reset, stop, a turn that ended without finishing). `kind` is
`text`, `tool`, `status`, `error` or `event`; `event` only with role `event`, and owner messages are `text`. `body` is
a JSON object: `{text}` for owner and hub `system` text; for event messages `{type, job_id, repo, title, state,
actor, data, text}` (`data` is the hub event's data, e.g. `{job_id, kind}` for `flag.set`; `text` is the question
text for `question.asked`, the flag reason for `flag.set`, else `null`; `state` is the job's state when it was logged); device output is any JSON
object of up to 16 KB (console-pc uses `{text}` for text, status and error, and `{name, input, result}` for tool).
Treat every body as data for display, never as HTML or instructions to run. Messages are kept; nothing prunes them
yet.

Person routes, under `/v1` (Access). A person sees both lanes. `:lane` is `personal` or `work`, else 404. A device
gets 404.

| Method and path | Body | Effect |
|---|---|---|
| GET /consoles/:lane | | The lane's Console |
| GET /consoles/:lane/messages?after=<seq>&before=<seq>&limit=<n> | | That lane's messages, oldest first, at most `limit` (1 to 500, default 200). With `after`: the first ones with a higher seq (read forward). Otherwise the latest ones, or with `before` the latest ones with a lower seq (read back in history). A non-integer `after`, `before` or `limit`, both `after` and `before`, or another key: 422 |
| POST /consoles/:lane/messages | {text} (1 to 20,000 chars) | 201 with the owner Message. It waits for the next turn, so a console with no live turn becomes `queued` |
| POST /consoles/:lane/stop | {} | Drops the work that waits now: the waiting owner messages and event messages are no longer pending (they stay in the history), and a `system` message says so. A `running` console becomes `stopping`: the device kills the turn and finishes it. Messages posted after the stop wait for the next turn as usual. 200 with the Console |
| POST /consoles/:lane/reset | {} | "New conversation": `session_id` becomes `null`, `reset_at` now, and a `system` message is appended. A running turn is not stopped, but a `session_id` it reports later is ignored. 200 with the Console |

Device routes, under `/d/v1` (signed). They always use the console of the device's own lane. A person gets 404.
Errors have the usual `{error, detail}` shape.

| Method and path | Token | Body | Effect |
|---|---|---|---|
| GET /console/pending | | | Cheap (one row read, no write); poll it about every 2 s. 200 `{state, turn: "owner" \| "event" \| null, stop, turn_id, holder}`. `turn` says a claim would get work now (always `null` while another live turn is held). `stop` is true while `stopping`. `turn_id` and `holder` (a device id) name the held turn (not an expired one), or are `null` |
| POST /console/claim | | {} | 200 `{turn_id, token, expires_at, kind, session_id, messages}`: the new turn, its token, the session to resume (`null`: new session) and the waiting owner and event messages, oldest first, at most 200 (the rest stay pending for the next turn). The console becomes `running`. 204 when no work is due or another device holds a live turn |
| POST /console/messages | yes | {messages: [{kind, body, role?, id?}]} | Appends 1 to 100 messages. `role` is `console` (default) or `system`; `kind` is `text`, `tool`, `status` or `error`. `id` (up to 100 chars) is the device's own id for the message: a repeated id within the same turn is not stored again, so a retried batch is safe. 200 `{last_seq, state, stop}` |
| POST /console/state | yes | {session_id?, status?} | Sets `session_id` (ignored when there was a reset after the claim) and the `status` line (up to 200 chars, `null` clears). 200 `{state, stop}` |
| POST /console/finish | yes | {outcome: "done" \| "error" \| "stopped", session_id?, detail?} | Ends the turn and its token. `session_id` as in state. `detail` (up to 2000 chars) is appended as a `system` `error` message for outcome `error`. 200 with the Console, whose state follows the read rules above (`queued` when work waits, `error` after outcome `error`, else `idle`). A retried finish gets 401 `bad_turn_token`; the device treats that as finished |
| POST /console/renew | yes | {} | Moves `expires_at` to 30 min from now, but never past 6 h after the claim. 200 `{expires_at, state, stop}` |
| GET /console/jobs?flag=&state=&fields=&limit=&cursor= | yes | | As GET /jobs (v3.6, v3.15): only the console's lane |
| GET /console/jobs/:id | yes | | As GET /jobs/:id; another lane's job is 403 `wrong_lane` |
| POST /console/jobs | yes | JobInput | As a device's POST /jobs: a v3 draft in the console's lane (another lane: 403 `wrong_lane`); `created_by` is `console:<lane>`; a project console turn's job has `project_id` and `project_role: "change"`, and a key held by a job outside that project is 409 `idempotency_conflict` (v3.84) |
| POST /console/jobs/:id/submit | yes | {} | As POST /jobs/:id/submit |
| POST /console/jobs/:id/approve | yes | {note?} | Approves an `awaiting_approval` job of the lane, whoever created it; no Setting needed |
| POST /console/jobs/:id/reject | yes | {note} | Rejects likewise |
| POST /console/jobs/:id/cancel | yes | {note?} | As POST /jobs/:id/cancel |
| POST /console/jobs/:id/retry | yes | {note?} | As POST /jobs/:id/retry (v3.48) |
| PATCH /console/jobs/:id/schedule | yes | {start_at} or {after} | As PATCH /jobs/:id/schedule (v3.57) |
| POST /console/jobs/:id/flags | yes | {kind, reason} | As POST /jobs/:id/flags |
| POST /console/jobs/:id/flags/:kind/clear | yes | {} | Clears any flag kind, `helpmee` included |
| POST /console/jobs/:id/questions/:qid/answer | yes | {answer} | Answers any open question of the job (`owner` or `steven`, v1 or v3), with the effects of a person's answer (v3.5). A question of another job is 404 |
| GET /console/projects?state= | yes | | As GET /projects: only the console's lane (`?lane=` of the other lane: 403 `wrong_lane`) |
| POST /console/projects | yes | ProjectInput | As POST /projects: a project in PLAN drive with its planning job, `created_by` `console:<lane>` (another lane: 403 `wrong_lane`) |
| POST /console/projects/:id/schedules | yes | ScheduleInput | As POST /projects/:id/schedules (v3.57) |
| GET /console/projects/:id/schedules | yes | | As GET /projects/:id/schedules (v3.57) |
| PATCH /console/projects/:id/schedules/:sid | yes | partial ScheduleInput | As PATCH /projects/:id/schedules/:sid (v3.57) |
| DELETE /console/projects/:id/schedules/:sid | yes | | As DELETE /projects/:id/schedules/:sid (v3.57) |

Turn token:
- The hub issues it on claim: 32 random bytes, base64url. It stores only a SHA-256 of it. It is bound to the lane,
  the console, the turn and the claiming device. It works only while that turn is held and before `expires_at`
  (30 min after the claim or the last renew, at most 6 h after the claim). Finish, a newer claim, or expiry ends it.
- The device sends it in the `X-Console-Token` header, on top of the usual signature. A route marked "yes" answers
  401 `bad_turn_token` without a live token signed by the device that claimed it: missing, wrong, finished, expired,
  another device's, or the other lane's. The other routes ignore the header, so a builder or qualifier keeps exactly
  today's device rights, token or not.
- While the turn is `stopping`, its token still appends, sets state, renews and finishes, but the /console/jobs
  routes answer 409 `bad_state`.
- The console acts as actor `console:<lane>` (in events, `answered_by`, `created_by` and `cleared_by`). Every console
  job route works only on its own lane: another lane's job or question is 403 `wrong_lane`, and nothing changes.
  Approvals and rejections also append an audit entry to the job's progress log (`approved by console:<lane>`,
  `rejected by console:<lane>: <note>`). Other console actions are visible through their events' actor.
- The owner's decision (work-console plan): the console has full job-board rights in its lane, including approving
  jobs it created itself, and these rights do not depend on the v3.11 switches. So a lane console can take a job from
  draft to building with no human step. Event bodies hold job titles and question text written by agents, which
  the console reads as data.
- Honest limit: the token limits these rights to the time of a live turn. It is no defence against a process of
  the lane's OS user, which can also read the device key and claim a turn itself. The device passes the token only to
  the console process.

Turns:
- One turn at a time per lane, and one console runner (listener) per device. Owner messages posted mid-turn wait
  for the next turn (`pending.owner`).
- Claim hands over the waiting owner and event messages. `kind` is `owner` when one of them is from the owner,
  else `event`.
- A device that restarted can claim again while it still holds a turn. Its old turn ends: the old token dies, and a
  `system` message says that the turn ended without finishing. The messages of that turn are not handed out again;
  the owner resends if needed. The new claim gets the waiting work, or is 204 when none is due (the console is then
  back to `idle`). Another device can claim once the held turn has expired.
- `session_id` is written by the device (state or finish). After a reset the next claim returns `session_id: null`;
  the hub counts resets, so a turn claimed before a reset can never write its session back.

Event injection:
- When an event is logged for a job of the lane (v3.9), the hub appends an `event` message to that lane's console.
  This covers every job state change (`job.created`, `job.submitted`, `job.claimed`, `job.qualifying`,
  `job.qualified`, `job.approved`, `job.rejected`, `job.running`, `job.reported`, `job.done`, `job.failed` (a retry,
  or `dead` after the last attempt), `job.cancelled`, `job.lease_expired`), plus `question.asked` and `flag.set`.
  It skips `job.renewed`, `job.progress` and answers, and never takes an event whose actor is a console
  (`console:%`), so the console does not wake itself. This happens in the database (a trigger), so every writer
  counts: the routes, the lease timer and the GitHub webhook.
- Debounce, worked out at read time: an event batch is due when no live turn is held and the waiting events are
  settled, that is the newest is at least 20 s old or the oldest at least 120 s old. A burst becomes one turn.
- Client 0.8.0: person `getConsole`, `consoleMessages`, `postConsoleMessage`, `stopConsole`, `resetConsole`; device
  `consolePending`, `consoleClaim` (null on 204) and `consoleTurn(token)` with `append`, `setState`, `finish`,
  `renew` and the console job calls; types `Console`, `ConsoleMessage`, `ConsolePending`, `ConsoleClaim`.

### v3.17 Steven answers Qualifier questions
BigBossSteven (the opsctl listener on the device whose Qualifier asked) answers the Qualifier's questions it can settle
before the owner has to act. `POST /d/v1/questions/:id/answer` from a device is allowed, with no setting, when all of
these hold: the job is a v3 job of the device's own lane, its state is `needs_answers` (the Qualifier asked, v3.5),
and the question (audience `owner`) is open.
- answered_by is `device:<id>`. The rules of v3.5 apply as for a person: the last open owner question puts the job
  back in `qualifying` with no holder. The Qualifier treats such an answer as an owner answer.
- The answer appends an audit entry to the progress log in the same transaction (no answer, no entry), actor
  `device:<id>`: `answered qualifier question <qid> as device:<id> (BigBossSteven, v3.17)`. When the lane's
  `device_answer_<lane>` switch (v3.11, v3.13) is on, that switch allowed it and its own audit text is written
  instead (one entry, never two).
- Unchanged: an owner question of a `building` or `review` job (a HELPMEE) stays person-only unless the lane's switch
  is on (403 `forbidden`), so Steven never answers its own HELPMEE. Another lane's question is 403 `wrong_lane`; a v1
  job's question is 404. An owner question that is already answered is 422, as in v1 (the owner was first), even
  when the job has left `needs_answers`.
- Leaving a question for the owner means doing nothing: it stays open, and no HELPMEE is raised.

### v3.18 Usage windows, agent runs and PR record

New routes only (migration `0010_usage_runs_prs.sql`); no old route, field or table changes. PUT/GET /usage (the
lane flag) and POST /heartbeat are unchanged. Every new route is lane-scoped: a device writes and reads its own lane
only (asking for the other lane with `?lane=` is 403 `wrong_lane`); a person reads either lane, or both when
`lane` is not given. Bodies are checked with `onlyKeys` at every level, so any other key is 422 `bad_body`: only
counts, roles, ids, times and the model name reach the hub, never a prompt, result text, transcript or path.

`PUT /usage/windows` (device). What this PC's Claude account reports now.
- Body `{windows: {five_hour?: Window, seven_day?: Window}, source: "stream"|"statusline", observed_at: ISO}`,
  Window = `{pct: number 0..1000 | null, resets_at: Unix seconds | null, status: string(<=32) | null}`.
- One row per device (`device_usage`). Latest wins: an `observed_at` older than the stored one changes nothing. An `observed_at` later than the hub's now is stored as the hub's now
  (still 200), so a PC whose clock runs ahead cannot freeze its row. Returns the stored row (DeviceUsage).

`GET /usage/windows?lane=` (device, person). `[{device_id, device_name, lane, windows, source, observed_at, updated_at}]`.

`POST /runs` (device). An idempotent upsert of one agent run.
- Body `{run_key, role, job_id?, started_at, ended_at?, outcome?, model?, input_tokens?, output_tokens?,
  cache_read_tokens?, cache_write_tokens?, cost_usd?, num_turns?, duration_ms?}`.
  - `run_key`: 1..100 of `A-Za-z0-9._:-`, unique per device (the controller uses the log file's base name).
  - `role`: `qualifier`, `builder`, `steven`, `devops` or `console`. `outcome`: `done`, `error`, `killed`, `unknown`.
  - `model`: printable ASCII, at most 64. Counts are integers >= 0 (any safe integer); `cost_usd` is a number >= 0,
    the cost-equivalent (not billed).
  - `job_id` (or null): a job of the device's lane (404 unknown, 403 other lane). The hub sets `repo` from the job,
    and `device_id` and `lane` from the caller.
- `UNIQUE(device_id, run_key)`: the start post and the end post are one row. A later post fills in the fields it
  carries and never clears one, so a retried start post cannot reopen an ended run. Returns the run (AgentRun).
- Rows are kept 30 days (the timer prunes by `started_at`; v3.120: their numbers stay in the job's kept usage). v3.79: the same hourly timer ends every open run that is
  not running (its job finished, or its row and device heartbeat are over 10 minutes old) with `ended_at` = now and
  `outcome: "unknown"`; a late end post still sets its own `ended_at` and `outcome`.

`GET /runs?lane=&since=&running=1&agent=&limit=` (device, person). Runs, newest `started_at` first, with `device_name`,
`job_title` and `running`. `since` filters on `started_at`; `limit` 1..500 (default 50). v3.72: `agent` keeps only
that agent's runs (a malformed name is 422).
- An open run (`ended_at` null) is `running` while its row or its device's last heartbeat is under 10 minutes old.
  A stale open run is not running and reads `outcome: "unknown"` (a run killed while the listener was down).
  v3.79: an open run whose job is `done`, `failed` (cancelled too), or `dead` is not running either, whatever the
  heartbeat; a run with no job keeps the heartbeat rule alone.
- `running=1` returns only running runs.

`GET /runs/summary?lane=&days=1|7` (device, person; days default 1). Sums for runs that **ended** in the last 1 or 7
days, done on the hub: `{lane, days, since, totals, by_role, by_job, by_repo}`. Each total is `{runs, input_tokens,
output_tokens, cache_read_tokens, cache_write_tokens, cost_usd, num_turns}`; `by_job` adds `job_id, title, repo`
(top 20), `by_repo` adds `repo`. Lists are ordered by cost, then tokens.
- Counting (the controller): tokens are the sum of `usage.*` over every `result` line of the run's log, and cost the
  sum of `model_usage_since_last_result[*].costUSD`. `total_cost_usd` is session-cumulative (also across a resumed
  session), so it is never summed. A run that never wrote a result line counts zero tokens.
- Only runs from controllers with v3.18 count: there is no backfill (old logs do not say which role or job ran).

PR record (`job_prs`, one row per PR url):
- A row is created when the hub first sees a GitHub PR url (`https://github.com/owner/name/pull/N`) on a job write:
  `pr_url` or `pr_urls` of `report`, `complete` or `progress`. `opened_at` is that time; `repo` comes from the url
  (so each PR of a multi-repo job counts under its own repo); state `open`. A free-text `pr_url` is not recorded.
- The GitHub webhook moves the state of rows that exist: `closed` with `merged: true` sets `merged` and
  `merged_at`; `closed` without merge sets `closed` and `closed_at`; `reopened` (or `opened`) sets a closed row
  back to `open`. A merged row never goes back. URLs no job reported are ignored. A merged PR marks its job
  done once the job has no other unsettled PR (v2.10, v3.98).
- The hub sees only repos whose webhook is set up. Rows of other repos stay `open`; readers may fall back to the
  job's state (`job_state`).
- Migration backfill from existing jobs: `opened_at` is the first progress entry naming the url, else the job's
  `created_at`; a `done` job's PR counts as merged at the job's `updated_at` (best effort).

`GET /prs?lane=&since=` (device, person). `[{url, job_id, job_title, job_state, repo, lane, opened_at, merged_at,
closed_at, state}]` (`unfinished=1`: v3.98), PRs that opened, merged or closed since `since` (all when not given), newest first, at most 1000.

Client 0.9.0: shared `getUsageWindows`, `listRuns`, `runSummary`, `listPrs`; device `putUsageWindows`, `postRun`;
types `UsageWindow`, `UsageWindows`, `UsageWindowsInput`, `DeviceUsage`, `RunInput`, `AgentRun`, `RunFilter`,
`RunTotals`, `RunSummary`, `JobPr`.

### v3.22 Console cost: wake rules and archives

Additive (migration `0014_console_cost.sql`): the `consoles` row gains `urgent_waiting_at`, and a new table
`console_archives` holds archive records. No route, field or column was removed; the `/console/*` responses keep
their fields. An old device keeps working: it only gets fewer event turns.

Event injection (changes v3.16):
- `flag.set` is injected only for kind `helpmee`. `devops`, `stalled` and `question` flags never reach the console
  (they go to Devops and BigBossSteven); `flag.cleared` stays out as before.
- Each event message body carries `urgent` (boolean). It is `true` for `job.qualified` (the job is
  `awaiting_approval`), `question.asked` of a job in `needs_answers`, a `helpmee` `flag.set`, `job.failed`, and any
  event whose job (or `data.state`) is `dead`.
- Debounce: when an urgent event waits, the batch is due once the newest event is 20 s old or the oldest urgent one
  120 s old. Otherwise waiting events are due once the oldest is 15 min old. An owner turn still takes every waiting
  event. A claim and a stop recompute `urgent_waiting_at` like the other waiting columns.

Archives (the device archives the owner session it leaves; the raw transcript stays on the PC):

| Route | Token | Body | Result |
|---|---|---|---|
| POST /console/archive | yes | {session_id, reason: "idle" \| "context" \| "owner", note?} | Stores an archive of the lane: `from_seq` is the previous archive's `to_seq + 1` (or 1), `to_seq` the last message handed to this turn's claim. `note` up to 4000 chars. 201 with the ConsoleArchive. An empty range (nothing after the last archive) is 409 `nothing_to_archive`; a retry of the same `session_id` and range returns the stored archive with 200 (additive note on v3.22) |
| GET /console/archives | yes | | The lane's newest 50 archives, newest first, without messages |
| GET /console/archives/:id/messages?limit= | yes | | The archive range's `owner` and `console` `text` messages, oldest first (limit 1..500, default 200). Another lane's archive is 404 |
| GET /consoles/:lane/archives | person | | As GET /console/archives for that lane |
| GET /consoles/:lane/archives/:id/messages?limit= | person | | As the device route |

- ConsoleArchive = `{id, lane, session_id, reason, note, from_seq, to_seq, created_at}`.
- `POST /consoles/:lane/reset` also writes an archive with reason `owner` (range up to the lane's last message) when
  a session was set and the range is not empty. No route stores an archive with `from_seq > to_seq`.
- Only the owner's text and the console's final replies are read back; the note holds what the device chose to
  carry (recent owner text and replies, job ids, titles and states), never tool output, paths or tokens.
- Client 0.10.0: turn `archive`, `archives`, `archiveMessages`; person `consoleArchives`, `consoleArchiveMessages`;
  types `ConsoleArchive`, `ConsoleArchiveInput`.

### v3.23 A lane device asks on a job in any state

`POST /queue/:id/ask` (device), v3 jobs. Before, only the holder of a live `qualifying` or `building` lease, or of a
`review` job, could ask (409 otherwise). Now:
- The holder of a `building` or `review` job asks as before (a fresh lease, the `question` or `helpmee` flag).
- The holder of a `qualifying` job asks the owner as before (the job goes to `needs_answers`).
- Any other device of the job's lane asks on a job in any state but `draft`, `qualifying` and `needs_answers`
  (e.g. a Devops on an `approved`, `review`, `done` or another device's `building` job). `audience` defaults to
  `steven`: a steven question raises the `question` flag, an owner question the `helpmee` flag. The job's state,
  `claimed_by` and lease do not change. A job in `draft`, `qualifying` or `needs_answers` stays 409.
- Another lane's device is 403 `wrong_lane`.
- Answering the last open owner question clears `helpmee` in every state but `draft`, `qualifying` and
  `needs_answers` (before: only `building` and `review`).

The hub never sends a Qualifier's question (owner audience, `needs_answers`) to BigBossSteven; the v3.17 rule only
permits a device to answer one. No client change.

### v3.24 Cancelled state

A cancelled job reads as `cancelled`. The stored state stays `failed` (no migration): every read shows a job whose
stored state is `failed` and whose note starts with `cancelled` as `cancelled`, including jobs cancelled before v3.24.
- `GET /jobs` (full and `fields=summary`), `GET /jobs/:id`, the job returned by every job route and the `state` in a
  job event's data use the read state. A job `failed` with any other note stays `failed`; `dead` is unchanged.
- `GET /jobs?state=cancelled` lists cancelled jobs only; `?state=failed` lists real failures only. Any other unknown
  value is 422 as before.
- Writes and guards use the stored state: cancel, complete, leases, retries and `open=1` behave as before, and a
  cancelled job is terminal like a failed one (cancelling it again returns it unchanged).
- Client 0.11.0: `JobState` includes `"cancelled"`. Clients treat it as closed, like `failed`, but not as a failure.

### v3.25 Job drive, Qualifier chat and merge permission

Every v3 job has a **drive** the owner picks: `plan` or `auto`. `auto` is today's behaviour: BigBossSteven answers
the Qualifier first (v3.17), the lane console may approve a handoff that matches the task, and the Builder merges.
`plan`: the owner shapes the plan with the job's Qualifier in the job's chat, and the job merges only after the owner
allows it. The light/critical `mode` (v3.21) is separate and unchanged.

Drive and merge permission:

| Route | Who | Notes |
|---|---|---|
| POST /jobs (body `drive`) | person, device, console | `plan` or `auto`, default `auto`; any other value 422 `bad_body`; a v1 job with `drive` 422 |
| POST /jobs/:id/drive | person | `{drive}`. Only in `draft`, `qualifying`, `needs_answers` or `awaiting_approval`; later 409 `bad_state`. Event `job.drive` and a progress entry `drive set to <drive> by <actor>` |
| POST /console/jobs/:id/drive | console, owner turn | As above; in an `event` turn 403 `forbidden` |
| POST /jobs/:id/allow-merge | person | `{note?}` (up to 2000 chars). A PLAN job not yet `done`, `failed` or `dead`: sets `merge_allowed_at` and `merge_allowed_by`, event `job.merge_allowed`, progress `merge allowed by <actor>[: note]`. An `auto` job, or one already allowed: 409 `bad_state`. Legacy: kept for compatibility, no effect on merging. |
| POST /console/jobs/:id/allow-merge | console, owner turn | As above; in an `event` turn 403 `forbidden`. Legacy: kept for compatibility, no effect on merging. |
| POST /console/jobs/:id/infra-approve | console, owner turn | As POST /jobs/:id/infra-approve (v3.64); in an `event` turn 403 `forbidden` |
| POST /admin/auditors/:key/test | console, owner turn | Any lane's console starts an auditor test run (v3.65); in an `event` turn 403 `forbidden` |

PLAN rules the hub enforces (403 `forbidden`, nothing changes):
- a lane device answering an owner question of a PLAN job: the v3.17 Steven path and the v3.11/v3.13 answer switches.
  A device still answers a `steven` question (a Builder's) as before, and since v3.117 a Job-planner's two questions
  to the project manager;
- a device approving a PLAN job through the v3.11/v3.13 self-approve switch;
- the lane console approving or answering for a PLAN job in an `event` turn, and changing any job's drive or allowing
  a merge in an `event` turn. In an `owner` turn the console acts as before.

The chat (PLAN jobs only; `job_messages`, migration 0016). Roles `owner`, `qualifier`, `system`; kinds `text`,
`tool`, `status`, `error`; `body` is a JSON object for display (`{text}` for text), never HTML.

| Route | Who | Notes |
|---|---|---|
| GET /jobs/:id/chat?after=&before=&limit= | person; device of the job's lane | Oldest first. `after` reads forward from a seq; `before` reads back in history; neither: the latest. `limit` 1 to 500, default 200. Another lane's device 403 `wrong_lane` |
| POST /jobs/:id/chat | person | `{text}`, 1 to 20,000 chars; 201 with the message (role `owner`, actor the caller). By state: `draft`, `qualifying`: stored, unread. `needs_answers`: also answers every open owner question with the text (answered_by the caller) and the job goes back to `qualifying`. `awaiting_approval`: also rejects with the text as the note (event `job.rejected`) and the job goes back to `qualifying`. `approved` and later: 409 `bad_state` (read-only). An `auto` job: 409 `bad_state` |
| POST /queue/:id/chat | the chat device | `{messages:[{kind, body, id?}]}`, 1 to 100 messages, each body at most 16 KB. Role `qualifier`. A repeated `id` from the same device is stored once. Returns `{last_seq, unread_owner, read_seq}` |
| POST /queue/:id/chat/read | the chat device | `{seq}`: the owner's messages up to `seq` are read. Never moves back, never past the last message. Returns `{last_seq, unread_owner, read_seq}` |

- The chat device is the device that last claimed the job's `qualifying` stage (`jobs.chat_device_id`, set on claim).
  It may append until the next claim, also after its `ask` or `qualify` released the lease, so its final reply
  lands. Any other device: 403 `forbidden`.
- While a PLAN job has an unread owner message, `POST /queue/:id/ask` (qualifying) and `POST /queue/:id/qualify` are
  409 `bad_state`; the Qualifier reads the chat (`opsctl job chat`), marks it read and goes on.
- Owner chat messages are the owner's instructions to the Qualifier, whatever the actor prefix (`person:` or
  `service:`).

Merge: a PLAN job merges like an AUTO job, per its mode, on green CI (and the critical gate, for a critical job).
The PC side no longer reads `merge_allowed_at`; the allow-merge routes and fields are legacy, kept for
compatibility, with no effect on merging.

Client 0.12.0: `Job.drive`, `merge_allowed_at`, `merge_allowed_by`, `chat`, `JobInput.drive`, `JobChatMessage`;
person `setDrive`, `jobChat`, `postJobChat`, `allowMerge`; device `jobChat`, `appendJobChat`, `readJobChat`, and the
console turn's `setDrive` and `allowMerge`.

### v3.26 A building job waiting on the owner keeps its attempts on lease expiry

A Builder that asked the owner (`POST /queue/:id/ask` with `audience: "owner"` on a `building` job: a HELPMEE, or a
ui-forge art-direction pick) ends its turn and waits; its device keeps renewing the lease. When the lease lapses
anyway (the PC is off while the owner thinks), the lease timer sends a v3 `building` job that still has an open
`owner` question back to `approved` with `attempts` unchanged; it never goes `dead` for that reason. Its questions
and its `helpmee` flag stay. The next `POST /queue/claim` with `stage: "approved"` moves it to `building` as usual,
and the new Builder sees the open question and waits for the answer.

Every other expiry is unchanged: a `building` job with only `steven` questions, or none, gets `attempts + 1` and goes
`dead` at `MAX_ATTEMPTS` (3). No route or field changes; no client change.

### v3.27 Projects

A **project** is work that needs many Builder sessions, possibly over weeks and several repos. It has the owner's
proposal, a shared context doc (markdown, versioned), ordered **sections** with dependencies, and a change log.
Migration 0017 adds the tables `projects`, `project_sections` and `project_changes`, and three job fields (v3.2):
`project_id`, `section_key` and `project_role`.

Project:

| Field | Type | Notes |
|---|---|---|
| id | string | |
| lane | string | `personal` or `work` |
| title | string | Up to 1000 chars |
| proposal | string | The owner's proposal, up to 100,000 chars |
| doc | string | The shared context doc (markdown, up to 200,000 chars); `''` at first |
| doc_version | integer | 0 at first; +1 on each doc write |
| drive | string | `plan` or `auto`. Every project starts in `plan`; only a person changes it |
| state | string | `planning`, `active`, `paused`, `done` or `archived` |
| repos | string[] | 1 to 10 `owner/name`; the first is the planning job's repo |
| mode | string | `classic` (default) or `managed` (v3.103) |
| goal | string or null | What a managed project must reach, up to 4000 chars (v3.103) |
| limits | object or null | `{version, rules, notes}`: what the manager may do without asking, approved by the owner; null means the defaults (v3.108) |
| limits_draft | object or null | `{rules, notes}`: the planner's proposal, not in force (v3.108) |
| idempotency_key, created_by, created_at, updated_at | string | |

Section: `key` (1 to 40 of `a-z0-9-`, unique in the project), `position` (body order), `title`, `summary` (up to
100,000 chars; it becomes the section job's prompt), `repo`, `related_repos` (up to 5), `depends_on` (section keys),
`tries` (jobs started for it), `skipped_at`, `created_at`, `updated_at`, the derived `state` and `job`
(`{id, state, title, pr_url, pr_urls}` of its current job, or null).

Section states are derived at read time from the section's current job, never stored:

| State | When |
|---|---|
| `skipped` | `skipped_at` is set |
| `done` | its job reads `done` |
| `failed` | its job reads `failed`, `dead` or `cancelled` |
| `active` | its job is in any other state |
| `ready` | no job, and every section it depends on is `done` or `skipped` |
| `blocked` | no job, and some section it depends on is not `done` or `skipped` |

Change: `seq`, `kind` (`doc`, `plan`, `section`, `job`, `scope` or `note`), `section_key`, `job_id`, `text` (up to
4000 chars), `actor`, `created_at`.

Project jobs (`project_role`):
- `plan`: the planning job, made with the project. Drive always `plan`.
- `section`: a section's job, started by the hub's ordering loop. Drive: the project's.
- `change`: a job the owner started by hand in the project. Drive: the given one, else the project's.

Every project job is a v3 job created straight in `qualifying` (path `.`), so the lane's Qualifier claims it as usual.

Routes (both bases unless noted). A device reads and writes only its own lane's projects (another lane's project is
403 `wrong_lane`; an unknown one 404 `not_found`); a person sees both lanes. Bodies take only the listed keys
(any other is 422 `bad_body`). Every write returns the full project unless noted.

| Route | Notes |
|---|---|
| POST /projects | `{lane, title, proposal, repos?, idempotency_key}` (no `drive`: 422). v3.58: `repos` may be omitted or `[]`; the project's `repos` is then `[]` and its jobs have no repo until the Qualifier sets one. 201 with the project; a replay of the key 200 with the same project. In the same batch it creates the planning job: repo `repos[0]` (none when empty), related_repos the next ones (at most 5), title `Plan project: <title>`, prompt the proposal plus a line `Project: <id>`, drive `plan`, project_role `plan`, idempotency_key `project:<id>:plan`. Events `project.created` and `job.created`; change `plan` "project created" |
| GET /projects?lane=&state= | Summaries `{id, lane, title, state, drive, doc_version, updated_at, change_seq (v3.34), estimate, remaining (v3.37), sections: {total, done, active, failed, blocked, ready, skipped}}`, newest update first (at most 1000). A device always gets its own lane |
| GET /projects/:id | The project plus `sections[]` (position order), `jobs[]` (every job of the project, any role and any state, in the job summary shape of v3.15 plus `project_role` and, v3.74, `section_key` (the section's key for a section job, else null), oldest first), `changes[]` (the last 500, oldest first), `usage` and `usage_manual` |
| PUT /projects/:id/doc | `{doc, base_version, note?}`. When `base_version` is not the stored `doc_version`: 409 `version_conflict`, nothing changes. Else the doc is stored, `doc_version` + 1, change `doc` (the note, or "doc updated"), event `project.doc` |
| PUT /projects/:id/sections | `{sections: [{key, title, summary, repo, related_repos?, depends_on?}], estimate?}` replaces the plan (v3.32: `estimate` goes to the planning job). 422 `bad_body` for more than 50 sections, a duplicate key, a dependency on an unknown key, or a dependency cycle. A section that has (or had) a job must stay in the body and keep its `repo`, `related_repos` and `depends_on` (only title and summary may change; otherwise 409 `bad_state`); it keeps its job. Positions follow body order. Change `plan` "sections set (n)", event `project.sections` |
| POST /projects/:id/state | `{state}`. A person: any state. A device: only `planning` to `active`, `active` to `paused`, `paused` to `active`; any other 403 `forbidden`. Going `active` needs at least one section (409 `bad_state`). Change `scope`, event `project.state`. From `planning` to `active` it also closes the open `plan` job (v3.30) |
| POST /projects/:id/drive | `{drive}`. Person only (a device 403 `forbidden`). Change `scope`, event `project.state` |
| POST /projects/:id/sections/:key/retry | A `failed` section only (else 409 `bad_state`; an unknown key 404). Unlinks its job (the old job keeps its `project_id`, so the history stays); the loop starts it again. Change `section` |
| POST /projects/:id/sections/:key/skip | A `ready`, `blocked` or `failed` section only (else 409 `bad_state`). Sets `skipped_at`: it counts as finished for its dependents. Change `section` |
| POST /projects/:id/jobs | `{title, prompt, repo?, related_repos?, drive?, idempotency_key}`: a `change` job in the project's lane, repo default `repos[0]` (v3.58: none when the project has no repos; `related_repos` then needs a `repo`). 201 with the job; a replay of the key 200 with the same job. Any project state except `archived` (409 `bad_state`). Change `job`, event `job.created`. No parallel limit (v3.68: `pm:` keys at most 3 per project in 24 h, else 429 `manager_limit`); never counts as an active section |
| POST /projects/:id/changes | `{kind: note\|scope\|job, text, job_id?, section_key?}`: appends a change (the agents log Builder changes with it). 201 with the project; event `project.change` |

Ordering loop (the hub timer, every minute, before notification delivery). For each `active` project:
1. Each section whose job became `done` or `failed` gets one change `section` "section <key> done (job <id>)" or
   "section <key> failed (job <id>)", logged once per job (`logged_state`).
2. When every section is `done` or `skipped`, the project goes `done` (change `scope`, event `project.state`).
3. Otherwise, only while no section is `active` (one automatic section at a time; `change` jobs do not count), the
   lowest-position `ready` section starts: a job in the project's lane with the section's repo and related_repos,
   title `<project title>: <section title>`, prompt the section summary plus lines `Project: <id>` and
   `Section: <key>`, the project's drive, project_role `section`, created_by `service:hub`, idempotency_key
   `project:<id>:section:<key>:<tries + 1>`. Change `section` "section <key> started as job <id>", event `job.created`.
4. A `failed` section never starts its dependents; they stay `blocked` until it is retried or skipped. Since a failed
   section is not `active`, another independent `ready` section may start.
Running the loop twice in the same minute starts nothing twice. A `paused`, `planning`, `done` or `archived` project
starts nothing.

Usage. `usage` sums the agent runs (v3.18 `agent_runs`) of the project's `plan` and `section` jobs: `{runs, runs_without_cost,
cost_usd, input_tokens, output_tokens}`. This is the counted usage. `usage_manual` is the same sum for `change` jobs: shown,
never counted. Both cover every run, also past the 30 days that run rows are kept (v3.120). The Setting
`project_usage_cap_pct` (0 to 100, default 50, person `PUT /settings`) caps the share of the account's weekly Claude
usage that counted project jobs may use; the hub stores it and the PC enforces it.

Events: `project.created`, `project.doc`, `project.sections`, `project.state`, `project.change` (subject the project
id, data `{state, drive, doc_version}`), plus `job.created` for each project job.

Client 0.13.0: `Job.project_id`, `section_key`, `project_role`, `Settings.project_usage_cap_pct`, the project types,
and `createProject`, `listProjects`, `getProject`, `putProjectDoc`, `setProjectSections`, `setProjectState`,
`retrySection`, `skipSection`, `createProjectJob`, `addProjectChange` (both clients) and `setProjectDrive` (person).

### v3.28 Usage flag kind

Flag kind `usage`: a device paused the job's agent run because Claude's usage or session limit was hit, and resumes it
by itself after the limit resets. The reason says when (`Claude usage limit; resumes about 2026-12-02T21:02Z`). The
device sets it when it pauses and clears it when it resumes; a person may clear it too. It is not job activity (v3.7)
and does not reach the lane console (v3.22). Migration 0018 rebuilds `job_flags` to allow the kind; existing rows and
indexes are kept.

`PUT /usage` takes an optional `hit: true`, only with `state: "near_limit"` (else 422): the device's agent run stopped
on the limit, not just near it. The first hit in a lane's limit period emails the owner at settings.email_to, subject
`Claude usage limit reached: lane <lane>`, with the lane, the device name, the expected reset (the new `expires_at`,
UTC) and that paused jobs continue automatically. A period lasts while the lane stays near_limit and unexpired
(repeated near_limit PUTs extend it); `ok` or expiry ends it, and the next hit emails again. Each lane has its own
period. The send logs `email.sent`, `email.skipped` (no MAIL, EMAIL_FROM or email_to; never an error) or
`email.failed`, subject `usage:<lane>`; the PUT returns 200 either way. A PUT without `hit` behaves as in v2.6.
Migration 0019 adds `usage_state.hit_emailed_at`.

Client: `FlagKind` includes `usage` and `UsageInput` has `hit?` (types only, in the next client release; 0.13.0
works unchanged).

### v3.29 Owner actor from a forwarded Access JWT

A website that calls /v1 with an Access service token (the personal-planner Work Mode dashboard) may forward the
signed-in owner's own Access JWT for that website in the header `X-Owner-Access-Jwt`. The hub then records the
caller's actor as `person:<email>` (in events, `answered_by`, `created_by`, `cleared_by` and chat messages), the
same as a direct user token, only when all of these hold:

1. the outer `Cf-Access-Jwt-Assertion` is a valid service token (as before) whose `common_name` is listed in the
   Worker secret `OWNER_FORWARD_CLIENT_IDS` (comma-separated client ids);
2. the forwarded JWT verifies against the same Access team's keys: RS256, issuer `https://<ACCESS_TEAM_DOMAIN>`,
   audience the Worker secret `OWNER_FORWARD_AUD` (the website's Access application AUD), `exp` required;
3. its `email`, lowercased, is listed in the Worker secret `OWNER_EMAILS` (comma-separated).

Otherwise the actor stays `service:<common_name>` and the request is served as before (never refused for the
header); the hub logs one warning naming the reason, never the token. The header is ignored on a user token. With
any of the three secrets unset the feature is off. The header changes only the actor, never what the caller may do.

### v3.70 The owner's own site records the owner

The Worker var `OWNER_SITE_CLIENT_IDS` (comma-separated Access client ids, not secrets) lists the owner's own site.
A /v1 request whose service token `common_name` is listed and that carries `X-Owner-Access-Jwt` (the site sends it only
on owner actions) is recorded as the owner: `person:<email>` when the v3.29 checks pass, otherwise
`person:<first OWNER_EMAILS entry, lowercased>`, or `person:owner` while `OWNER_EMAILS` is unset, with one warning in
the Worker log naming the client id and the reason (never the token). The same call without the header, and any
unlisted service token with or without it, stay `service:<common_name>` as before. User tokens and device auth are
unchanged; the actor never changes what the caller may do. Rows stored before v3.70 keep their actor.

### v3.30 Starting a project closes its plan job

`POST /projects/:id/state {state: "active"}` on a `planning` project (by a person, or a device) also moves the
project's `plan` job, when it is not already `done`, `failed` or `dead`, to `done` with the note `project started`,
clears its holder and lease and closes its open questions, in the same batch as the project write (events
`job.done` and `question.closed`). It is never `cancelled`. This is the one way a job goes from `qualifying` (or any
other open state) straight to `done`; every other job transition is unchanged. A project that fails the state
guard changes nothing, the plan job included.

Client 0.14.0: no new calls (`setProjectState` already exists); the release also carries the v3.28 types.

### v3.31 Per-lane project usage cap

Each lane has its own project usage cap. The Setting `project_usage_cap_pct` stays the personal lane's cap;
`project_usage_cap_pct_work` (integer 0 to 100, default 50, person `PUT /settings`, else 422) is the work lane's. A
device of either lane reads both. The hub stores them; each PC enforces its lane's cap.

`POST /d/v1/queue/claim` takes an optional `exclude_projects` (boolean; anything else 422). With `true` the claim
skips jobs whose `project_role` is `plan` or `section` and returns the next oldest job of the stage; a project's
`change` jobs and jobs of no project are claimed as usual. It is part of the one atomic claim statement. Without it,
or with `false`, the claim is unchanged. A PC sends it while its lane is over its project usage cap.

`GET /runs/summary` takes an optional `since=<ISO 8601 time with a zone>` instead of `days` (both given, a malformed
time or one more than 30 days back: 422). The window is then runs that ended at or after `since`, and `days` is
`null`. Every response (with `days` too) adds `projects`: the same totals for runs of jobs whose `project_role` is
`plan` or `section`, the usage a project cap counts. A PC reads `projects.cost_usd / totals.cost_usd` since the start
of its weekly window as the lane's project share.

Client 0.15.0: `Settings.project_usage_cap_pct_work`, `claim({stage, exclude_projects})`, `runSummary({since})` and
`RunSummary.projects` (`days` may be null).

### v3.32 Job estimate and job history

`POST /queue/:id/qualify` takes an optional `estimate`, the Qualifier's size of the job measured against past done
jobs: `{"bucket": "S" | "M" | "L" | "XL", "reason": string (one line, at most 300 characters), "basis_job_ids":
string[] (0 to 10 job ids it compared with), "low_confidence": boolean}`. Every key is required inside the object;
anything else is 422 `bad_body`. A qualify without `estimate` works as before and stores null (a re-qualify replaces
the old one). Nothing in the hub gates on it. Migration 0021 adds `jobs.estimate` (JSON text) and an index on
`events (subject_id, type)`.

Every v3 job in `GET /jobs`, `GET /jobs/:id` and `GET /console/jobs` carries `estimate` (that object or null); the
`fields=summary` items carry it too. `GET /projects/:id`: each `jobs[]` item carries `estimate`, and the project a
top-level `estimate`, its planning job's (`project_role` `plan`; the newest when there are several), which stands
for the whole project.

`PUT /projects/:id/sections` takes the same optional `estimate` object (same rules, 422 `bad_body` when invalid,
nothing written then). When it is sent, the hub stores it on the project's newest planning job in the same batch as
the sections, so the Project-Planner sizes the whole project there; without it the stored estimate stays.

`GET /jobs/history` (both bases, lane-scoped like `GET /jobs`, read-only): `done` jobs, newest first (by
`updated_at`). Optional `repo` (owner/name) and `limit` (1 to 200, default 50); any other param is 422. Each item:

| Field | Type | Meaning |
|---|---|---|
| id, repo, title, agent, tier, mode | as on the job | |
| steps | integer or null | The highest `of` in the job's progress log |
| builder_minutes | number or null | Sum of the job's `builder` agent run durations, in minutes (one decimal); null when no builder run reported one; kept past the 30 days of the run rows (v3.120) |
| wall_minutes | number or null | From the first build claim (`job.claimed` into `building`; v1: `claimed`) to the last `job.done` event, in minutes (one decimal); null without both |
| rejects | integer | `job.rejected` events |
| retries | integer | `job.failed` and `job.lease_expired` events |
| estimate | object or null | As above |
| project_role | string or null | `plan`, `section` or `change` |

Client 0.16.0: `Job.estimate`, `JobSummary.estimate`, `Project.estimate`, `QualifyInput.estimate`, the `Estimate`
and `JobHistoryItem` types, `jobHistory()` (both clients) and an optional `estimate` on `setProjectSections()`.

### v3.33 Incremental progress reads

`GET /jobs` and `GET /jobs/:id` take an optional `progress_since=<n>`: a decimal integer, 0 or more, at most 15
digits (anything else: 422 `bad_body`). Without it the response is exactly as before: no `seq`, no
`progress_cursor`. An older hub answers 422 to the parameter; a client then repeats the request without it.

With it, the hub reads `M`, the newest progress row number (the `job_progress` rowid; 0 when the table is empty).
Each v3 job's `progress` then holds only the entries with `n < seq <= M`, ordered `at, seq` as before. Each entry
adds `seq` (its row number) and each v3 job adds `progress_cursor: M`: the client now has every progress entry of
that job up to `M`. `M` is hub-wide, so jobs with no new entries return `progress: []` and the same cursor. v1 jobs
are unchanged. With `fields=summary` the parameter is accepted and ignored (summary rows carry no progress).

`seq` is the only cursor: entries that share an `at` are never skipped or repeated. Compare and merge by `seq`, never
by `at`. The hub reads the range `n < rowid <= M` on the table itself, so a poll reads only the new rows.

Client rule: keep the last `progress_cursor` for each job, send the smallest stored cursor of the jobs you will list,
merge the returned entries by `seq` (dropping ones you have) and keep them sorted by `(at, seq)`. A job with no
stored cursor gets one full read, `GET /jobs/:id?progress_since=0`.

The cursor survives a backup and restore because `job_progress` is append-only (no update or delete): its rowids
are dense and `wrangler d1 export` writes the rows in rowid order, so a re-import assigns the same numbers.

### v3.35 Estimate minutes range

The `estimate` object (qualify and put-sections) takes two optional keys, `min_minutes` and `max_minutes`: the
Qualifier's expected build time in whole minutes, 1 to 2880 each, `min_minutes <= max_minutes`. Send both or neither;
anything else (one alone, a string, a non-integer, 0, over 2880, min above max) is 422 `bad_body`. They are stored
and returned only when sent, so older estimates stay as they were. A UI computes an ETA from them and never parses
`reason`. Client 0.17.0: the optional `Estimate.min_minutes` and `Estimate.max_minutes`. The ops-controller
Qualifier still needs a follow-up to send them with `--estimate`.

### v3.36 Console projects

`POST /console/projects` and `GET /console/projects` run the project routes `POST /projects` and `GET /projects` as the
console (actor `console:<lane>`, the turn's lane), so a lane console starts and lists projects like the Projects view.
Same turn token rules as the other console job routes: no live token 401 `bad_turn_token`, a stopping turn 409
`bad_state`, any turn kind. Nothing else of projects is reachable from the console. Client: `consoleTurn(t).createProject`
and `.listProjects`.

### v3.37 Project estimate on GET /projects rows

Each GET /projects row adds two keys, so a list can show a project's time left without reading every project:
- `estimate`: the latest planning job's estimate, the same object as GET /projects/:id `estimate`, or null.
- `remaining`: `{open_jobs, sized_jobs, min_minutes, max_minutes}` over the project's jobs that are not a planning job
  and not `done`, `dead` or `cancelled` (as reads show the state). `sized_jobs` counts the ones whose estimate has
  `min_minutes`/`max_minutes` (v3.35); the minutes are the sums over those. All 0 when there is no open job.
The hub reads them in one grouped query for the listed projects. Nothing else changes. A client must treat both keys as
optional (an older hub sends neither). Client: optional `ProjectSummary.estimate` and `ProjectSummary.remaining`.

### v3.38 Hub lane and hub repos

A third lane, `hub`, for work on the setup's own repos. Every `lane` field, `?lane=` filter and `{lane}` command target
also takes `hub`; anything else is still 422. Personal and work behave exactly as before.
- Migration 0024 rebuilds the 13 tables with a lane CHECK (and their FK children) so the CHECK allows `hub`; every row,
  column, index, FK and trigger is kept, and a `consoles` row `hub` is added. `/consoles/hub/*` work like the other
  lanes' console routes. An older Worker keeps working on the migrated database (only CHECKs widen).
- Settings (PUT /settings, person): `device_answer_hub` (default false), `device_self_approve_hub` (default false) and
  `project_usage_cap_pct_hub` (0..100, default 50), the hub versions of the work-lane keys. GET /settings for a device
  shows only its own lane's permission switches: a hub device sees the `_hub` ones, never the personal or work ones.
- Push tokens and notifications stay personal: a hub device gets 403 `wrong_lane` there, like a work device.
- `GET /settings/hub-repos` and `PATCH /settings/hub-repos` (person only; a device gets 404): `{repos: [owner/name, ...]}`.
  PATCH replaces the whole list: 1 to 50 entries, each `owner/name` or a GitHub URL (normalised), deduped
  case-insensitively; anything else is 422. It logs event `settings.hub_repos` and returns `{repos}`. Default:
  `milosanokklis-debug/ops-controller`, `milosanokklis-debug/ops-hub`, `milosanokklis-debug/ops-pc-agents`,
  `milosanokklis-debug/personal-planner`. The list is stored apart from Settings, so GET /settings does not show it.
- `not_hub_repo`: on the hub lane, for every caller (person, device, console), a repo outside hub_repos (compared
  case-insensitively) is 403 `{error: "not_hub_repo", detail}`, the detail naming the first such repo, before anything
  is written. It covers: `repo` and `related_repos` of POST /jobs and POST /console/jobs; `related_repos` of
  POST /queue/:id/qualify on a hub job; `repos` of POST /projects and POST /console/projects; each section's `repo`
  and `related_repos` on PUT /projects/:id/sections of a hub project; `repo` and `related_repos` of
  POST /projects/:id/jobs on a hub project; and `detail.repo` and `detail.related_repos` of a hub POST /proposals
  (when present; a bad name there is 422). Personal and work are never checked.
- The MCP server stays personal and work only.
Client: `Lane` includes `hub`; `Settings` has the three optional `_hub` keys; new type `HubRepos`.

### v3.39 Start several sections at once

`POST /projects/:id/sections/start` with `{"keys": [...]}` (device or person) marks sections to start together. `keys`
is 1 to 50 distinct section keys (else 422 `bad_body`); the project must be `planning`, `active` or `paused` (else 409
`bad_state`); every key must exist (404 naming it) and be `ready` (409 `bad_state` naming the key and its state).
Nothing is written on any refusal. It sets each section's `start_requested_at`, logs one change (`kind: "section"`,
`sections a, b marked to start together`) and returns the full project. On an active project the hub runs the ordering
step for it right away, so the jobs are in the response; on a planning or paused project they start on the first tick
after it goes active.

The ordering loop (v3.27) changes only for marked sections: every section that is `ready` and has `start_requested_at`
starts as its own ordinary section job, even while another section is active, and the mark is cleared when its job is
set. With no section marked, it still starts one ready section at a time in position order. The hub never checks build
limits here: `max_builds`, `max_builds_per_repo` and one Builder per branch queue the extra jobs in the listener.

Every section in GET /projects/:id adds `start_requested_at` (ISO time or null). Additive: an older client ignores it; an
older hub answers the route 404. Client 0.18.0: `startSections(id, keys)` and the optional `ProjectSection.start_requested_at`.

### v3.40 Auto-approval of AUTO project jobs

The minute loop (v3.27) approves a job by itself when all hold: flow v3, state `awaiting_approval`, `project_role`
`section` or `change`, job `drive` `auto`, a valid agent, tier and mode (as for POST /jobs/:id/approve), and its project
is `active` with drive `auto` now (so setting a project to AUTO approves its waiting `auto`-drive jobs on the next tick;
the flip does not change the drive of existing jobs). It sets
`approved`, attempts 0 and `decision_note` `auto-approved: project <project id> runs in AUTO drive`, writes a
`job.approved` event (actor `service:hub`, the usual data) and one change log entry (`kind: "job"`,
`job <id> auto-approved (project AUTO)`). The write is guarded on the same conditions, so a manual approve or reject
in between wins and nothing is logged twice. PLAN projects, paused or planning projects, `plan` jobs, a change job
created with `drive: "plan"` and standalone jobs keep manual approval. No route, field or state changes.

### v3.41 Telemetry

Which agent ran each run, daily usage totals for a year, PC metrics, feed health, red CI and two admin reads. Every new
request field is optional: a current controller or PC agent keeps working unchanged. Migration 0026 rebuilds
`agent_runs` (rows, ids and the AUTOINCREMENT counter kept) and only adds everything else.

- **POST /runs** (device, any lane) takes optional `agent` (null or 1 to 64 chars of `^[a-z0-9][a-z0-9._:-]*$`, e.g.
  `ops-builder`, `qa-kevin`, `qol:scholarships`; else 422). A later post for the same `run_key` without `agent` keeps
  the stored one. `role` also takes `qa`, `planner`, `scribe`, `auditor` and `qol`. Run rows (POST /runs, GET /runs)
  carry `agent` (string or null). `/runs/summary` is unchanged.
- **usage_daily**: per UTC day, `agent`, `role`, `lane`, `repo`, `model` and `project` (the run's job's project; '' for
  none), the sums `runs`, `failures` (outcome `error` or `killed`), the four token counts, `tokens` (their sum),
  `cost_usd`, `num_turns`, `duration_ms`. Every 15 minutes (v3.43; was every 5) the cron recomputes yesterday and
  today (UTC); earlier days are frozen. The rollup runs before the hourly run prune. Rows more than 365 days back are
  deleted at minute 0. A run posted, or changed, after its day is frozen is not counted.
- **cron_last_run**: after every minute's loops the cron writes kv `cron_last_run` (ISO time).
- **POST /heartbeat** also takes optional `metrics: {cpu_pct, mem_pct, swap_pct (each 0..100), disk_free_gb (>= 0),
  load1 (>= 0)}` (only those keys, each optional), `units` (object of up to 50 unit name (1 to 100 chars) -> state
  (1 to 32 chars)) and `timers` (keys only `clean`, `watchdog`, `update`, `sweep`, each an ISO time). `disk_free_gb` or
  `metrics.disk_free_gb` is required (the top-level one wins). Retention: heartbeats older than 7 days go, each device
  keeps its latest (the 5-minute downsampling was removed: its query read the whole table). GET /devices is
  unchanged.
- **POST /feeds/health** (device, any lane): `{feed, last_success_at?, last_error_at?, last_error?, items?}`, `feed`
  matching `^[a-z0-9._-]{1,64}$`, times ISO, `items` an integer >= 0, `last_error` cut to 300 chars. Upserts one row
  per device and feed (a post replaces the whole row) and returns it:
  `{device_id, feed, last_success_at, last_error_at, last_error, items, updated_at}`. A person gets 404.
- **GitHub webhook**: `workflow_run` deliveries are stored too. A `completed` run whose `head_branch` is the repo's
  `default_branch` sets `ci_status (repo = repository.full_name, workflow = workflow_run.name, branch, conclusion,
  run_url = workflow_run.html_url)`; other workflow runs are marked ignored. The repo (or org/app) webhook must send
  `workflow_run` events, configured outside the hub; until then `ci` below is empty. The Worker never calls the GitHub API.
- **Admin routes** (`/v1` and `/d/v1`): allowed for a person (not a console turn) and a hub-lane device. A personal- or
  work-lane device, or a request with `X-Console-Token`, gets 403 `forbidden`.
- **GET /admin/usage?by=agent|role|lane|repo|model|project&range=1d|7d|30d|1y[&lane=personal|work|hub]** (`by` and
  `range` required, else 422). The window is the last 1, 7, 30 or 365 UTC days including today; it reads usage_daily
  only. Response: `{by, range, since_day, totals: {runs, failures, tokens, input_tokens, output_tokens,
  cache_read_tokens, cache_write_tokens, cost_usd, num_turns, duration_ms}, rows: [{key, ...same sums}] (by cost_usd
  desc), days: [{day, key, runs, tokens, cost_usd, failures}] (by day, key)}`. A key of none reads as null. (v3.50: for
  `by=agent` an empty agent reads `unknown (<role>)`.)
- **GET /admin/health**: `{at, cron: {last_run_at}, devices: [{id, name, lane, last_heartbeat_at, metrics: {cpu_pct,
  mem_pct, swap_pct, disk_free_gb, load1} | null, units: {} | null, timers: {clean, watchdog, update, sweep} | null,
  metrics_history: [{at, cpu_pct, mem_pct, swap_pct, disk_free_gb, load1}] (last 7 days, oldest first; v3.55: one
  point per hour)}], outbox:
  {pending, oldest_at} (notifications queued or held for a retry), feeds: [{device_id, device_name, feed,
  last_success_at, last_error_at, last_error, items, updated_at}], ci: [{repo, workflow, conclusion, run_url, updated_at,
  red}] (only repos in hub_repos; red = conclusion failure, timed_out or startup_failure), auditors: [{agent,
  last_run_at, last_outcome}] (the latest role `auditor` run per agent)}`. `metrics`, `units` and `timers` come from the
  device's latest heartbeat.

Client: `RunRole` has the five roles; `RunInput.agent` and `AgentRun.agent`; `HeartbeatInput` takes `metrics`, `units`,
`timers` (and `disk_free_gb` becomes optional); new types `HeartbeatMetrics`, `FeedHealthInput`, `FeedHealth`,
`AdminUsage`, `AdminHealth`. No new client calls in this version.

### v3.42 Auditors

The auditors' backend: a registry of three auditors (all off at first), owner controls and a kill switch, a minute
loop that opens audit jobs and sends `sweep` commands, findings with dedupe and memory, fix jobs in AUTO drive, and an
after-fix check. There is no cost cap and no open-job cap. Migration 0027 only adds (tables `improvement_agents`,
`findings`, `finding_notes`, `target_notes`, `sweeps`, the column `jobs.auditor`), except that it rebuilds `commands`
for the new kind (rows, rowids and indexes kept, `commands_one_active` included). Seeds: `agent-audit` weekly,
`hub-audit` weekly, `lane-sweep` daily, all disabled.

- **Auth.** GET routes: `assertAdmin` (a person, or a hub-lane device). `PATCH /admin/auditors` and
  `PATCH /admin/auditors/:key`: a person only. `POST /admin/findings`, `/admin/findings/:id/notes`,
  `/admin/target-notes`, `/admin/findings/:id/fix` and `/admin/auditors/:key/selftest`: `assertAdmin`.
  `POST /admin/sweeps`: a device of any lane, or a person. A console turn (`X-Console-Token`) is always refused. Every
  refusal is 403 `forbidden`.
- **GET /admin/auditors** → `{kill_switch, auditors: [{key, enabled, cadence, targets, last_run_at, next_run_at,
  current_target, running_job_id, selftest: {state: passed|failed|null, at, details}, stats: {fix_jobs_started,
  fix_jobs_merged, cost_usd, fix_cost_usd, findings_open}}]}` ordered by key. `running_job_id`: a job with
  `jobs.auditor` = the key whose state is not `done`, `dead` or `failed` (a cancel is `failed`). v3.79: `current_target`
  is null while `running_job_id` is null, and the auditor loop clears a stored target once its auditor has no open job. Stats: `fix_jobs_started` = the auditor's
  findings with a fix job, `fix_jobs_merged` = those whose job is `done`, `cost_usd` = the sum of `usage_daily.cost_usd`
  where agent = the key (all kept days), `fix_cost_usd` = the sum of `agent_runs.cost_usd` of the fix jobs,
  `findings_open` = findings in state `open`.
- **PATCH /admin/auditors** `{kill_switch: bool}` sets kv `auditors_kill_switch` (`"1"`/`"0"`, default off) and returns
  the GET body. **PATCH /admin/auditors/:key** `{enabled?: bool, cadence?: hourly|daily|weekly|monthly, run_now?: true}`
  returns that auditor (404 unknown key, 422 bad body). Cadence lengths: 1 h, 1 day, 7 days, 30 days.
  `next_run_at = last_run_at + cadence`; a cadence change recomputes it when there was a run; enabling an auditor whose
  `next_run_at` is null, or `run_now: true`, sets it to now.
- **POST /admin/auditors/:key/selftest** `{passed: bool, details?: object}` stores `selftest.state`
  (`passed`/`failed`), `at` and `details`, and returns the auditor. A failed self-test blocks the auditor (below) until a
  passing one is posted.
- **Scheduler** (minute loop `auditors`, before delivery). Nothing runs while the kill switch is on. An auditor is due
  when it is enabled, `next_run_at <= now`, its self-test has not failed and nothing of it is running. A due
  `agent-audit` or `hub-audit` opens one audit job, then sets `last_run_at = now`, `next_run_at = now + cadence`.
  **Audit job:** a hub-lane v3 job with `jobs.auditor` = `agent` = the key, `tier` `opus`, `mode` `light`, `drive`
  `auto`, `state` `approved`, `path` `.`, title, prompt, brief and handoff `Audit cycle: <key>`, `created_by`
  `service:hub`, idempotency key `audit:<key>:<next_run_at>`, and a `job.created` event. Repos: `agent-audit` works on
  `milosanokklis-debug/ops-controller`; `hub-audit` on ops-controller with related `milosanokklis-debug/ops-hub`; both
  are checked against hub_repos (`not_hub_repo` fails the loop, logged).
- **Claim stage `audit`.** `POST /queue/claim {stage: "audit"}` takes the oldest `approved` job of the caller's lane with
  `auditor` set and moves it to `building` (lease and holder as for `approved`). Audit jobs are hub-lane only, so other
  lanes get 204; the usage hold also gives 204. The `approved` stage never picks an audit job (its agent is not a
  Builder). Jobs (GET /jobs, /jobs/:id, claims) carry `auditor` (null for other jobs).
- **`sweep` command.** `commands.kind` is `update` or `sweep`; `POST /commands` takes `kind: "sweep"`. A due
  `lane-sweep` inserts a pending `sweep` (created_by `service:hub`) for every device of every lane (a device with a
  pending or running command is skipped, as `commands_one_active` says), then advances `next_run_at`. Early trigger
  (done here, every minute): a device whose latest heartbeat has `disk_free_gb < 15` or `swap_pct > 50` and that got no
  `sweep` command in the last hour gets one (v3.56: subject to the early back-off). No sweep, scheduled or early, is sent while lane-sweep is disabled, its
  self-test failed or the kill switch is on. The owner's `POST /commands {kind: "sweep"}` gets 409 `bad_state` then
  too. **An older controller** ignores an unknown kind and leaves the command
  `running` until the 6-hour command timeout, which blocks `update` commands for that device: enable lane-sweep only
  after lane-sweep-controller has landed.
- **POST /admin/sweeps** `{command_id?, dry_run: bool, freed_count?, freed_mb?, mem_before?, mem_after?, swap_before?,
  swap_after? (numbers >= 0), details?: object}` stores a report for the calling device (a person adds `device_id`) and
  returns it with 201: `{id, device_id, command_id, dry_run, freed_count, freed_mb, mem_before, mem_after, swap_before,
  swap_after, details, created_at}`. When `command_id` names that device's running `sweep` command, the command is set
  `done` with the report as its `result`. **GET /admin/sweeps?device=&limit=** (1 to 200, default 50) → `{sweeps: [...]}`,
  newest first.
- **POST /admin/findings** `{auditor (a known key), target, kind, fingerprint, summary, metric?, baseline?}`. 409
  `duplicate` when a finding with that fingerprint has a fix job that is open (state not `done`, `dead`, `failed`) or
  merged (`done`). 200 with the existing finding when that fingerprint has an `open` finding without a fix job. Else 201
  with the new finding (`state` `open`). Finding text (summary, notes, handoff) is stored as data, never interpreted.
  Finding shape: `{id, auditor, target, kind, fingerprint, summary, metric, baseline, state: open|fixing|fixed|closed,
  fix_job_id, revert_of, after_fix, after_fix_value, after_fix_note, after_fix_at, created_by, created_at, updated_at}`.
- **Metric:** `metric = {name: cost_usd|num_turns|duration_ms|tokens|failure_rate, agent?, repo?, role?}`, `baseline` a
  number; both optional. The value is the mean over ended `agent_runs` rows matching the filters that have a value for
  the metric (`tokens` = the four
  token counts summed; `failure_rate` = the share of rows whose outcome is not `done`). Lower is better. hub-audit's
  "CI time and error counts" use these `agent_runs` metrics (e.g. `duration_ms` or `failure_rate` with `repo`), since
  `ci_status` keeps only the latest run per workflow.
- **GET /admin/findings?target=&auditor=&state=** → `{findings: [{...finding, notes: [{id, finding_id, text, actor,
  created_at}], fix_job: {id, state, pr_url, pr_urls} | null}], target_notes: [{id, auditor, target, text, actor,
  created_at}]}`, findings and target notes newest first, at most 200 each (target notes filtered by `target` and
  `auditor`). This is the auditor's memory. **POST /admin/findings/:id/notes** `{text}` → 201 (404 unknown finding).
  **POST /admin/target-notes** `{auditor, target, text}` → 201, for a target with no finding.
- **POST /admin/findings/:id/fix** `{repo, related_repos?, title, prompt, handoff, brief? (default the title), agent
  (a Builder: any of the eleven agents of v3.67), tier (opus|sonnet), mode? (default light), approval? (v3.61), dry_run?}`.
  Order: 422 bad body, 404 unknown finding, 403 `not_hub_repo` (repos checked against hub_repos), 409 `duplicate` when
  the finding has an open or merged fix. With `dry_run: true`: 200 `{dry_run: true, job: <the row it would create>}`,
  nothing written; an unknown finding id is not 404 there (v3.52). Without `dry_run` it inserts a hub-lane v3 job, `drive` `auto`, `state` `approved` (no qualifying, not a project
  job), the handoff, agent, tier and mode, `created_by` the caller, idempotency key `finding:<id>:fix:<n>` (n = 1 + the
  earlier fixes of the finding) and a `job.created` event, sets the finding's `fix_job_id` and `state` `fixing`, and
  returns 201 `{finding, job}`. The `approved` claim stage builds it as any job.
- **After-fix check** (minute loop `afterfix`, before delivery). For a finding whose fix job is `done`, with metric and
  baseline, and `after_fix` null: the merge time is the job's latest `job_prs.merged_at` (else its `updated_at`); the
  value is the mean over the first 20 matching ended runs with `started_at` after it. `improved` when value <=
  baseline × 0.9, `worse` when value >= baseline × 1.1 (baseline 0: `worse` when value > 0, else `no_change`), else
  `no_change` (compared as value / baseline with 1e-9 float slack, so exactly ±10% counts). Fewer than 20 runs 30 days after the merge (raw runs are pruned then): `no_change` with
  `after_fix_note: "insufficient_runs"`. It sets `after_fix`, `after_fix_value`, `after_fix_at` and `state` `fixed`.
  `worse` also files one revert finding: `kind` `revert`, fingerprint `revert:<id>`, `revert_of` the id, the same
  auditor, target, metric and baseline, `created_by` `service:hub`, and a summary naming the fix job and its PR. A
  finding without metric or baseline gets no check (`after_fix` stays null).

Client: `Job.auditor`; `CommandKind` (`update` | `sweep`) on `Command` and `CommandInput`; `ClaimStage` with `audit`;
new types `Auditor`, `AuditorsResponse`, `AuditorPatch`, `SelftestInput`, `FindingMetric`, `FindingInput`, `Finding`,
`FindingsResponse`, `FixRequest`, `SweepReport`, `SweepReportInput`. No new client calls in this version.

## Contract v3.43: D1 read limit

- **503 `d1_quota`.** `d1_quota` means D1 itself refused the read: a D1 call failed because a daily read limit is used
  up (the error text names `rows_read` or `7500`, or both "read" and "limit", or its cause has code 7500; a SQL syntax
  error, a storage limit or a rate limit stays 500 `internal`), every route
  except /health answers 503 `{"error":"d1_quota","detail":"daily D1 read limit reached; retry after 00:00 UTC"}`
  with `Retry-After` set to the whole seconds until the next 00:00 UTC (at least 1). Clients wait at least
  max(300 s, Retry-After) before the next call and log one line, no traceback. `ops-hub call` prints the header as a
  `retry-after: <seconds>` line on stderr after the status line; without it a client waits until 00:00 UTC.
- **Usage rollup.** usage_daily is recomputed every 15 minutes for yesterday and today only (see usage_daily above; v3.120: a late post rolls up its own older day).
- **Loop cadence.** The cron still fires every minute. The `ops` alerts, `projects` ordering, `auditors` scheduler
  (with its early sweeps) and `afterfix` check run only at minutes divisible by 5, so they act up to 5 minutes later
  than before. Lease expiry, command sweep, GitHub deliveries, progress, summary, check-in and delivery stay every
  minute.
- **Change stamp (kv `change_seq`).** A counter the hub raises after every non-GET request it answers 200 to 299
  (not 204) on /v1, /d/v1 and /p, except these, which would move it every minute: POST /heartbeat, POST /runs, PUT
  /usage/windows, POST /feeds/health, POST /console/claim, POST /console/renew, POST /queue/:id/renew and POST
  /p/github. The minute loops raise it once when they changed rows: an expired lease, a timed-out command, a processed
  GitHub delivery, a projects step or auto-approval, an auditor run or sweep.

| Route | Caller | Body | Response |
|---|---|---|---|
| GET /changes | Both | none; query `since=<seq>` (an integer, optional) | 200 `{seq, changed}`: `seq` the current stamp (0 before the first change), `changed` true when `seq` differs from `since` or `since` is missing. Reads one kv row. A non-integer `since` is 422. A hub before v3.43 answers 404 |

  A poller calls GET /changes with the last seq it saw and does its full read (e.g. GET /jobs?open=1) only when
  `changed` is true, and in any case at least every 300 s: a change the stamp misses is then seen at most 5 minutes
  late. On 404 it keeps its full read every poll.

## Contract v3.44: closed jobs in job lists

- **Latest progress only.** In GET /jobs (both callers, full jobs, without `progress_since`) a v3 job that is done,
  failed, cancelled or dead carries only its latest progress entry in `progress` (`[]` when it has none). Open jobs
  keep every entry. GET /jobs/:id and every other single-job response still carry the whole log, so a client that
  needs a closed job's full history reads it by id. With `progress_since` nothing changes. The shape is the same; a
  list of closed jobs now reads about one progress row per job instead of the whole log.

## Contract v3.45: D1 read budget

- **Own count.** Every request and every tick counts the rows D1 reports it read and wrote (`meta.rows_read`,
  `meta.rows_written`). Each Worker isolate adds its counts to table `d1_usage` (migration 0028, one row per UTC
  day) at most once a minute, and the tick adds its own at its end. Rows of an isolate that stops before its next
  write are lost, so the count is a floor.
- **Settings.** `d1_daily_read_limit` (an integer >= 1, default 500000000, a daily share of the Workers Paid allowance of 25 billion rows a
  month; the default was 5000000, and migration 0063 raises a stored 5000000 to it, leaving any other value) and
  `d1_guard_pct` (50..100, default 80). Other values are 422.
- **Guard.** Once today's `rows_read` reaches `d1_guard_pct` % of `d1_daily_read_limit`, the minute tick runs only
  its essential loops (GitHub deliveries, lease expiry, command sweep, notification delivery, change stamp, morning
  summary, evening check-in) and pauses the rest until 00:00 UTC. The owner gets one `warning` notification a day
  (dedupe key `d1budget:<YYYY-MM-DD>`): "Hub D1 reads at N% of the daily limit; non-essential loops paused until
  00:00 UTC". If the guard cannot read its row, every loop runs.
- **GET /admin/usage** adds `d1: {day, rows_read, rows_written, limit, guard_pct, paused}` for today (UTC).
- **CI budget.** `budget/d1-budget.json` lists every tick loop and hot endpoint with its runs per day and its rows
  read per run; `test/d1-budget-loops.test.ts` fails a change that reads more than its bound or adds an unindexed
  scan, and the projected total must stay under the file's `ci_headroom` share of its `daily_limit` (5,000,000, not the setting).

## Contract v3.46: changed jobs only

- **GET /jobs?updated_since=<ISO 8601 time with a zone>** (person and device bases, every other filter still applies)
  lists only the jobs that changed at or after that time: the job row (`updated_at`), or one of its questions (asked or
  answered), flags (set or cleared) or progress entries. Another value is 422 `bad_body`. Without it the response is
  byte for byte what it was. Migration 0029 adds the indexes, so the read does not scan jobs.
- A poller keeps a full list, reads it in full now and then, and in between asks for the jobs changed since the newest
  time it has seen on a job (`last_activity_at`, a question, flag or progress time) minus a minute, never since its own
  clock. It replaces each returned job by id and drops one that no longer matches its filter. A job that leaves the
  filter (say it becomes done under open=1) is not returned, so a poller using open=1 drops the ids it does not see on
  its next full read.

## Contract v3.47: bounded list progress

- **Latest 20 only.** In GET /jobs and GET /console/jobs (full jobs, without `progress_since`) an open v3 job carries
  only its latest 20 progress entries, oldest first, and `progress_truncated: true` when it had more (the field is
  absent otherwise). Closed jobs keep the v3.44 rule (the latest entry only, no `progress_truncated`). With
  `progress_since` (v3.33) nothing changes. GET /jobs/:id and every other single-job response still carry the whole
  log: use GET /jobs/:id for a job's full progress. A list of open jobs now reads at most 21 progress rows per job, one
  index seek each in one D1 batch.
- **Event polls.** GET /events?since=<id>&type=<type> reads only the events of that type after the id, on the
  `events_type_id (type, id)` index (migration 0011), so a poller that keeps its cursor at the highest id it has seen
  reads only new events. A poller that sends `since=0` each time reads every event of the type.
- **Client 0.19.0.** `JobFilter` adds `open?: "1"` (v3.19) and `progress_since?: number` (v3.33); `Job` adds
  `progress_truncated?: boolean`; new `changes(since?)` calls GET /changes (v3.43) and returns `Changes {seq, changed}`.

## Contract v3.48: retrying dead jobs

- **Retry a job.** `POST /jobs/:id/retry` (Both; a device only for a job of its own lane; body `{note?}`, note at most
  5000 chars) and `POST /console/jobs/:id/retry` (the console, same body; another lane's job is 403 `wrong_lane`; a
  console event turn may call it, as with cancel). A job whose read state is `dead` or `failed` goes back to its start
  state for a new run: a v1 job to `ready`; a v3 job to `approved` when its latest `job.approved`/`job.rejected` event
  is `job.approved` (the approved handoff stands), else to `qualifying`. `attempts` goes to 0, the holder and lease are
  cleared, a `job.retried` event is written and a progress entry `retried by <actor>[: note]`. A cancelled job, or a
  job in any other state, is 409 `bad_state`. The response is the job. The section running the job (if any) logs its
  next finish again.
- **Auto-retry in AUTO projects.** Each projects loop run (every 5 minutes) retries a `dead` (not failed or cancelled)
  `section` or `change` job of an `active` project in `auto` drive; a section job only while it is still its section's
  job and the section is not skipped. Retry n (1 to 3) is due 15 x 2^(n-1) minutes after the job went dead
  (`updated_at`: 15, 30, then 60 minutes), with the same start state and `job.retried` event (actor `service:hub`), a
  progress entry `auto-retry <n>/3 after dead: <last note, 300 chars>` and a project change `job <id> auto-retried
  (<n>/3)`. After 3 automatic retries a dead job gets one `helpmee` flag, `auto-retry gave up after 3 retries; last
  error: <note>`, and is not retried or flagged again. A manual retry (above) gives the job a fresh budget of 3. PLAN
  projects, standalone jobs and `plan` jobs are never retried automatically. Every write is guarded, so a manual retry,
  skip or cancel in between wins and overlapping runs retry once.
- **Storage.** Migration 0030 adds `jobs.auto_retries` (not in the job shape) and the partial index `jobs_auto_retry`.

## Contract v3.49: auditor test run

- **POST /admin/auditors/:key/test** `{target: string}` (non-empty, at most 300 characters, no other key), a person
  only (403 `forbidden` for a device or a console turn; v3.65 also lets a console owner turn of any lane start it). It opens one audit job for `agent-audit` or `hub-audit` even
  when that auditor is disabled, and returns the job with 201. Another key (`lane-sweep` included) is 400
  `bad_request`; a bad body is 422 `bad_body`. Refusals are 409 `bad_state` with the reason in `detail`: the kill switch
  is on; the auditor's self-test failed ("self-test is failing: rerun the self-test (opsctl audit selftest) first"); or
  an audit job of any auditor is not `done`, `dead` or `failed` (the detail names its id). The checks hold in the
  insert itself, so two test runs at once open at most one job.
- **The job** is an audit job as in v3.42 (`auditor` = `agent` = the key, `tier` `opus`, `mode` `light`, AUTO drive,
  `approved`, the auditor's repos), created by the owner, with title, prompt, brief and handoff
  `Audit test: <key> on <target>`, idempotency key `audit-test:<key>:<job id>` and the new column `jobs.test_target` =
  the target (migration 0031; null on every other job, carried by GET /jobs, /jobs/:id and claims). The controller runs
  only that target. The auditor's `enabled`, `cadence`, `next_run_at`, `last_run_at` and `current_target` are not
  written; while the test job is open the scheduler opens no job of that auditor (it is running).
- **GET /admin/auditors** adds `running_test` per auditor: true when its running job (`running_job_id`) is a test run.
  Stats are unchanged.
- **Client.** `Job` adds `test_target?: string | null`; `Auditor` adds `running_test: boolean`.

## Contract v3.50: every run carries an agent

- **POST /runs**: a missing agent is filled from the role. A post with no `agent` (absent, null) stores the role's
  default: `qualifier` qualifier, `builder` ops-builder, `steven` bigbosssteven, `devops` devops, `console`
  lane-console, `qa` qa-kevin, `planner` project-planner, `scribe` project-scribe, `auditor` agent-audit, `qol` qol.
  A real `agent` always wins: it overwrites a filled-in default, and a later post without one keeps it.
- **GET /admin/usage**: an empty agent reads `unknown (<role>)` for `by=agent`, in `rows` and `days`; no key is null.
  Other `by` values are unchanged.
- **Storage.** Migration 0032 (one-off) sets every agent_runs row with a NULL or empty agent to its role's default
  and merges each usage_daily row with agent `''` into the default agent's row of the same day and key (sums added),
  then deletes it. The role is all the hub knows: a `builder` run that really was ui-builder or ui-forge is credited
  to ops-builder, and an `auditor` run that really was hub-audit to agent-audit.

## Contract v3.51: jobs without a repo

- **POST /jobs, POST /console/jobs**: `repo` is optional for flow v3 (a v1 job still needs it, 422). A job without one
  is stored with the empty repo and read as `repo: null`; its `repos` lists only the related repos. `related_repos`
  without a `repo` is 422 `bad_body` "related_repos needs a repo". The hub lane's `hub_repos` check covers the repos
  given. A body with a repo is handled exactly as before.
- **POST /queue/:id/qualify**: new optional `repo` (owner/name or a GitHub URL). On a job without a repo it sets the
  main repo; `related_repos` must not contain it, and on the hub lane every repo set is checked against `hub_repos`
  (403 `not_hub_repo`, nothing stored). On a job with a repo, the same repo (any case) is a no-op and another is 409
  `bad_state` "the job's main repo is set; name other repos in related_repos". `related_repos` on a job that still
  has no repo (and no `repo` in the body) is 422 "related_repos needs a repo". A qualify without `repo` on a job
  without one is accepted; approval then refuses it.
- **POST /jobs/:id/approve, /console/jobs/:id/approve**: an awaiting_approval job without a main repo is 409
  `no_repo` "the job has no main repo; qualify it again with a repo"; it stays awaiting_approval (reject sends it
  back to qualifying).
- **Reads**: GET /jobs (full and `fields=summary`), GET /jobs/:id, the console job reads and the claim show the
  empty repo as `null`. A run posted for such a job stores repo null.
- No migration: the empty string in `jobs.repo` is the stored "no repo".

## Contract v3.52: self-test dry-run fix

- **POST /admin/findings/:id/fix** with `dry_run: true` and a finding id that does not exist (the controller's
  `opsctl audit selftest` uses `selftest`): no 404 and no duplicate check. The body is still validated (422) and the
  repos checked against hub_repos (403 `not_hub_repo`); the reply is 200 `{dry_run: true, job: <the row it would
  create>, finding: null}` and nothing is written. Without `dry_run` an unknown finding is still 404. A dry run on a
  stored finding is unchanged (no `finding` key).

## Contract v3.53: kit faults

- **POST /kit-faults** (device base only) `{repo, fingerprint, title, evidence, fix_wanted, source_job_id, related_repos?}`:
  Devops on a device of any lane reports a fault in the kit itself (opsctl, the listener, agents, skills, plugins, the
  hub, setup settings, update tooling). `repo` is `owner/name`; `fingerprint` 1-200 characters, a stable slug for the
  fault, compared lower-cased; `title` at most 200; `evidence` at most 20000 (stored as written, as data); `fix_wanted`
  at most 5000; `source_job_id` the Devops job; `related_repos` as on POST /jobs. Another key or a bad value is 422
  `bad_body`.
- **Checks, in order.** A console turn (an `X-Console-Token`) is 403 `forbidden`. `repo` and `related_repos` must be in
  hub_repos, else 403 `not_hub_repo`. The source job must exist and be in the device's lane, else 403 `wrong_lane`. A
  device with 10 reports in the last 24 hours gets 429 `rate_limited` with `Retry-After` (seconds until its oldest
  report in the window is 24 hours old).
- **Dedupe.** When a kit-fault job with the same fingerprint is open (not `done`, `failed`, `dead` or `cancelled`), the
  report adds a progress entry to it, `kit-fault sighting from <lane>/<device id>: job <source_job_id>: <evidence, first
  2000 characters>`, and answers 200 `{sighting: true, job}`.
- **New job.** Otherwise it answers 201 `{sighting: false, job}`: a hub-lane v3 job in `qualifying` (never approved),
  AUTO drive, path `.`, `created_by` the device, idempotency key `kit-fault:<fingerprint>:<n>` (n counts the jobs filed
  for that fingerprint), a `job.created` event, and a prompt holding the lane, device, source job, fingerprint, the
  evidence and the fix wanted. The evidence and `fix_wanted` sit in `<<<data:evidence:<nonce>>>` and
  `<<<data:fix_wanted:<nonce>>>` blocks closed by `<<<end:<nonce>>>` (a random nonce per block; `<<<data:` and `<<<end:` inside
  the text become `< < <data:` and `< < <end:`), and newlines in `title` become spaces. The Qualifier and the owner's approval follow as for any job. Two reports of a new fault
  at the same instant: one files, the other is 409 `bad_state` (retry: it becomes a sighting).
- **Storage.** Migration 0033 adds `kit_faults` (id, fingerprint, job_id, device_id, lane, source_job_id, sighting 0/1,
  created_at), one row per report that passed the checks, indexed on (fingerprint) and (device_id, created_at). POST
  /jobs, POST /console/jobs and their lane rules are unchanged. A hub before v3.53 answers 404.

## Contract v3.54: auditor refusals

- **One rule.** An auditor cannot start when, checked in this order: the kill switch is on (`kill_switch`), it is not
  enabled (`disabled`), its self-test failed (`selftest_failed`), or a job with `jobs.auditor` = the key is not `done`,
  `dead` or `failed` (`job_open`). The minute loop, `run_now` and sweep commands use this one rule.
- **PATCH /admin/auditors/:key** with `run_now: true` on a blocked auditor answers 409 `bad_state` with a `detail` that
  starts with the reason and a colon (`job_open: one of its jobs is still open`) and changes nothing. Accepted, it sets
  `next_run_at` to now and clears `last_skip_reason` and `last_skip_at`. Patches without `run_now` are unchanged.
- **POST /commands** `kind: "sweep"` follows the same rule for `lane-sweep`: 409 `bad_state`, detail starting with the
  reason.
- **GET /admin/auditors** (and every route returning an auditor) adds `last_skip_reason` (`kill_switch`,
  `selftest_failed`, `job_open` or null) and `last_skip_at`. The minute loop sets them when an enabled auditor is due
  (`next_run_at <= now`) but blocked, writing only when the reason changes; a run clears both. A disabled auditor is never
  due, so it records nothing.
- **Storage.** Migration 0034 adds `improvement_agents.last_skip_reason` and `last_skip_at` (TEXT, null).

## Contract v3.55: hourly metrics history

- **GET /admin/health**: each device's `metrics_history` holds one point per hour of the last 7 days (at most 168),
  oldest first. `at` is the hour start (ISO, UTC); `cpu_pct`, `mem_pct`, `swap_pct` and `load1` are the hour's
  averages and `disk_free_gb` its min (the worst case). A metric no heartbeat of the hour carried is null. The shape is
  unchanged; `metrics` (the latest heartbeat) stays live.
- **Rollup.** Migration 0035 adds `heartbeat_hourly` (device_id, hour, the five metrics; key (device_id, hour)) and
  backfills it from the last 7 days of heartbeats. It also indexes `agent_runs (role, agent, started_at)`, so the
  `auditors` read seeks its rows instead of walking every run. Every 15 minutes the hub recomputes the previous and the current
  hour; older hours are frozen. The current hour can be up to 15 minutes stale. The hourly prune drops rows older than
  7 days, as for heartbeats.

## Contract v3.56: lane-sweep reasons, back-off and stats

- **`reason`.** Every command row carries `reason`: `scheduled` (a due lane-sweep), `early` (the early trigger) or
  `manual` (the owner's `POST /commands`, any kind). Commands from before v3.56 have null. Command reads (`POST /commands`,
  `GET /commands`, the device claim) return it.
- **`trigger`.** `POST /admin/sweeps` copies the `reason` of the named command (that device's `sweep` command) into the
  report's `trigger`; null without a `command_id` or for an old command. `GET /admin/sweeps` and the command `result` carry it.
- **Back-off.** The early trigger skips a device when its latest real early sweep report (`dry_run` false, `trigger`
  `early`) freed nothing (`freed_count` 0 or null), its command was created less than the lane-sweep cadence ago, and the
  latest heartbeat is not clearly worse: `swap_pct` less than that report's `swap_after` + 10 points (unknown counts as not
  worse), and `disk_free_gb` not below 5 GB. Otherwise the one-hour gap applies, also after an early sweep that freed
  items. Scheduled sweeps are unchanged.
- **GET /admin/auditors** (and every route returning an auditor): `stats.sweep` on `lane-sweep` is
  `{last_run_at, runs, scheduled, early, manual, freed_count, freed_mb, mem_before, mem_after, swap_before, swap_after,
  period_days: 7}` from the real (`dry_run` false) sweeps of the last 7 days: `runs` counts all of them, `scheduled`,
  `early` and `manual` those with that trigger (old reports without one count only in `runs`), `freed_count` and
  `freed_mb` are sums, and mem and swap come from the latest report. Null with no such sweep, and on every other
  auditor. `cost_usd` is unchanged (lane-sweep uses no model, so it stays 0).
- **Storage.** Migration 0037 adds `commands.reason` and `sweeps.trigger` (TEXT, null) and indexes `sweeps (created_at)`.

## Contract v3.57: scheduled jobs

- **Times.** Every time is in the hub `timezone` setting (default `America/New_York`, so it follows DST) and is stored
  and returned as UTC ISO. A `start_at` may be `HH:MM` (the next time that clock time comes round), `YYYY-MM-DDTHH:MM`
  (local) or an ISO time with a zone. A time the clocks skip (spring forward) moves forward by the gap; one that comes
  twice is the earlier. Text that is no such time, or a time not in the future, is 400 `bad_time`.
- **Create held.** POST /jobs and POST /console/jobs take, for a v3 job, either `start_at` or `after` (`{job_id,
  delay_min}`; `delay_min` 0 to 43200, default 0; the job must exist, 404, and be of the new job's lane, 403
  `wrong_lane`). Both together, or either on a v1 job, is 422 `bad_body`. Any `repeat` is 400 `bad_body`: ordinary jobs
  are one-shot, repeats exist only on projects. The lane rules (`wrong_lane`, `not_hub_repo`) run first, unchanged.
  The job is stored as a `draft` with the schedule: a **held job** is a `draft` with `start_at` or `after_job_id` set
  and `released_at` null. The listener never claims a draft, so a held job gets no Qualifier or Builder early, and no
  Builder slot is reserved.
- **Reads.** Every v3 job read (GET /jobs, GET /jobs/:id and the console reads; not `fields=summary`) carries
  `scheduled`: null for an unscheduled job, else `{start_at, after_job_id, after_delay_min, trigger_failed, released_at,
  due_at}`. `due_at` is `start_at`, or the after-job's last update once it is `done` plus the delay (null until then).
  `trigger_failed` is true once the loop sees the after-job ended `failed`, `dead` or `cancelled`. GET /jobs?scheduled=1 (and
  GET /console/jobs?scheduled=1) lists only held jobs.
- **PATCH /jobs/:id/schedule** (device of the lane or person) and **PATCH /console/jobs/:id/schedule** take `{start_at}`
  or `{after}` as at create, replace the job's time or trigger, clear `trigger_failed` and log a progress entry. On a job
  that is no longer a draft or was already released it is 409 `bad_state`. Cancel is the existing cancel route; a
  cancelled held job is simply cancelled. Submitting a held job by hand (POST /jobs/:id/submit) starts it now.
- **Release.** Every 5 minutes the hub loop `scheduled` releases each held job whose `start_at` has passed, or whose
  after-job has been `done` for `after_delay_min` minutes: to `qualifying` with a `job.submitted` event, as submit does,
  or to `approved` (`job.approved`, attempts 0) when its handoff, agent, tier, mode and repo are already set and its
  drive is AUTO. `released_at` is set; the update holds only while the job is still a held draft, so a job is released
  once. Release is at most 5 minutes after the due time.
- **Trigger failed.** When the after-job ends `failed`, `dead` or `cancelled`, the waiting job stays held, gets
  `trigger_failed` (column `trigger_failed_at`), and the owner gets one `warning` notification (dedupe key
  `sched_trigger:<job id>:<after-job id>`). It is never released by itself: reschedule or cancel it.
- **Project schedules.** POST /projects/:id/schedules (ScheduleInput `{cadence: "daily" | "weekly", at_hhmm: "HH:MM",
  weekday?: "mon" ... "sun", title, prompt}`; `weekday` only and always with `weekly`) adds a repeating schedule to a
  project that is not `done` or `archived` (409 `bad_state` otherwise); 201 with the schedule `{id, project_id, cadence,
  at_hhmm, weekday, title, prompt, next_run_at, ended_at, created_by, created_at, updated_at}`.
  GET /projects/:id/schedules lists them (stopped ones too). PATCH /projects/:id/schedules/:sid changes any field and works
  out `next_run_at` again (409 `bad_state` when stopped). DELETE /projects/:id/schedules/:sid stops it (`ended_at`).
  The same callers as the other project routes (a lane device, such as the project's planning job, and a person) may use
  them; the console uses /console/projects/:id/schedules and /console/projects/:id/schedules/:sid. Each change is in the
  project's change log.
- **Project runs.** The `scheduled` loop runs each schedule whose `next_run_at` has passed: one `project_role` `change`
  job in `qualifying` in the project's lane and drive, on the project's first repo, under the idempotency key
  `sched:<schedule id>:<run>` (`<run>` the `next_run_at` it ran for), so a run makes at most one job; a change log entry;
  then `next_run_at` moves to the next matching time after now (missed runs are not caught up). The lane rules apply at
  each run: a repo `not_hub_repo` refuses makes no job that run. Only an `active` project gets jobs: while it is
  `planning` or `paused` a run makes no job and moves on. A schedule of a `done` or `archived` project is ended
  instead of run.
- **Storage.** Migration 0038 adds `jobs.start_at`, `after_job_id`, `after_delay_min`, `released_at` and
  `trigger_failed_at` (null) with partial indexes on held drafts, and the table `project_schedules`, indexed on
  `next_run_at` while not ended. No job state was added. A hub before v3.57 answers 422 `bad_body` to the new fields and
  404 to the new routes.

## Contract v3.58: projects and jobs without a repo

- **Projects.** POST /projects and POST /console/projects take `repos` as optional (omitted or `[]`); the project's
  `repos` is then `[]` and its planning job has no repo (`repo: null` in reads, `""` stored). POST /projects/:id/jobs
  without `repo` on such a project makes a change job without a repo; `related_repos` then needs a `repo` (422).
  Schedules of such a project make jobs without a repo. Every repo that is given is still checked against hub_repos on
  the hub lane (403 `not_hub_repo`). PUT /projects/:id/sections still needs a repo per section.
- **Never built without a repo.** The projects loop does not auto-approve a job without a repo, and the queue claim
  `stage: approved` never hands one out (beside the v3.51 approve guard, 409 `no_repo`). The Qualifier sets the repo
  with POST /queue/:id/qualify `repo`.
- **Client 0.20.0.** `ProjectInput.repos` is optional.

## Contract v3.59: lane console terminals

- **Terminals.** A lane console has terminals, numbered per lane. Terminal 1 is the v3.16 console: always open, it
  cannot be closed, and it is the only one that gets `event` messages and event turns (the event wake and its debounce
  are unchanged). A lane has at most 3 open terminals (`MAX_TERMINALS`), terminal 1 included. A new terminal gets the
  lane's highest terminal + 1, so a number is never reused. Each has an optional `name` (1 to 40 chars; shown as
  `Terminal <n>` while unset), its own messages, `session_id`, `resets`, waiting work and turn.
- **Console fields.** The Console gains `terminal` and `name`; ConsoleMessage and ConsoleArchive gain `terminal`.
- **Person routes.** `?terminal=<n>` (default 1) on GET /consoles/:lane, GET and POST /consoles/:lane/messages,
  POST /consoles/:lane/stop and POST /consoles/:lane/reset scopes them to that terminal; a terminal that is not open is
  404, a bad value 422 `bad_body`.

| Route | Body | Effect |
|---|---|---|
| GET /consoles/:lane/terminals | | 200 the open terminals' Consoles, terminal 1 first |
| POST /consoles/:lane/terminals | `{name?}` | 201 the new terminal's Console; 409 `terminal_cap` when 3 are open |
| POST /consoles/:lane/terminals/:n | `{name}` | Renames an open terminal; 200 its Console |
| POST /consoles/:lane/terminals/:n/close | {} | n >= 2 (terminal 1 is 422 `bad_body`). 409 `turn_running` while a turn is held (stop it first). Drops the terminal's waiting messages, archives its session (reason `owner`, note `closed from the page`, range: that terminal's messages after its last archive), sets `closed_at` and adds a `system` message to terminal 1. 200 the open terminals |

- **Device routes.** GET /console/pending stays one read: its top-level fields are terminal 1's (as before), plus
  `terminals: [{terminal, state, turn, stop, turn_id, holder}]` for every open terminal. POST /console/claim takes
  `{terminal?}` (an integer >= 1, default 1); `200` adds `terminal`; a closed or unknown terminal is 204. The turn
  token names its terminal: messages, state, finish, renew and archive act only on that terminal's row and messages.
  GET /console/archives lists the archives of every terminal of the lane, each with its `terminal`; an archive's
  messages are its terminal's only.
- **Back-compat.** A listener that claims with `{}` and a website that sends no `?terminal=` work on terminal 1 exactly
  as before. Migration 0039 rebuilds `consoles` with primary key `(lane, terminal)` and the columns `terminal`, `name`,
  `opened_at`, `closed_at`; every existing row is terminal 1 with its session, `consumed_seq` and `resets`. Existing
  messages and archives are terminal 1. The `console_events` trigger updates terminal 1 only.
- **Client 0.21.0.** `consoleTerminals`, `openTerminal`, `renameTerminal`, `closeTerminal`; `terminal` on `getConsole`,
  `postConsoleMessage`, `stopConsole`, `resetConsole`, `consoleMessages` and `consoleClaim`; the new fields above.

## Contract v3.60: agent-improver

- **New auditor.** Migration 0040 seeds `agent-improver` in `improvement_agents`: disabled, weekly. GET /admin/auditors
  lists it (ordered by key, after `agent-audit`). It runs like `agent-audit`: when due, the minute loop opens one audit
  job with `jobs.auditor` = `agent` = `agent-improver` on `milosanokklis-debug/ops-controller` with no related repos,
  and POST /admin/auditors/:key/test accepts it.
- **Findings.** `kind` stays a free string; agent-improver files fixes and `enhance` findings through POST
  /admin/findings, and drafts its per-agent records as target notes (POST /admin/target-notes). No other route or
  body changes.
- **Client.** `AuditorKey` gains `"agent-improver"`.

## Contract v3.61: fix jobs for owner approval

- **POST /admin/findings/:id/fix** takes an optional `approval: "owner"` (any other value: 422 bad body). With it the
  job is inserted like any fix job (handoff, brief, agent, tier, mode, finding `fixing`) but in `awaiting_approval`,
  drive `plan`: a hub-lane PLAN job, so only the owner approves it (the v3.25 rule: no device, no console event turn).
  `dry_run: true` reports that state and drive. Without `approval` the job is `approved`, drive `auto`, as before.
- **Freed finding.** When the owner rejects or cancels such a job (it is back in `draft`, `qualifying` or
  `needs_answers`, or `failed`/`dead`), its finding no longer counts as held: POST /admin/findings and a new fix for it
  are accepted again.
- **Client.** `FixRequest` gains `approval?: "owner"`.

## Contract v3.62: approve any time after the first handoff

- **POST /jobs/:id/approve** by a person (no device id, not a console) also moves a job in `qualifying` or
  `needs_answers` to `approved` when it has a stored handoff (it was qualified at least once). It approves the latest
  stored handoff, with the same agent, tier, mode and `no_repo` checks. The body stays `{note?}`.
- **The run ends.** The same batch clears `claimed_by` and `lease_expires_at` and closes the job's open
  owner questions (answer "(closed: the owner approved the handoff)", event `question.closed`). A running Qualifier's next
  lease renew is `lease_lost`, and its late qualify or ask is 409, so a half-made revision never replaces the
  approved handoff. An unread owner chat message does not block approve.
- **Unchanged.** A job with no stored handoff, or in any other state, is 409 `bad_state`. Devices (v3.11) and the
  console (`/console/jobs/:id/approve`) approve only in `awaiting_approval`, so they never approve a handoff the owner
  sent back. Reject stays `awaiting_approval` only.

## Contract v3.63: handoff time

- **`handoff_at`** (ISO time or null) on every full job read (GET /jobs, GET /jobs/:id and the job each job route
  returns; not on `fields=summary`). POST /queue/:id/qualify sets it to the qualify time on every qualify, so a
  re-qualify after a reject or chat replaces `handoff` and moves `handoff_at`. A fix job (POST /admin/findings/:id/fix
  and the auditor loop) is created with it set. Jobs without a handoff read null. A reject or chat message keeps the
  stored handoff and its time until the next qualify.
- **Migration 0042** adds `jobs.handoff_at` and backfills it from the job's latest `job.qualified` event, else
  `updated_at`, for jobs with a non-empty handoff.
- **Client 0.23.0.** `Job` gains `handoff_at?: string | null`.

## Contract v3.64: work-lane infra estimate, review and cost approval

- ops-controller calls this the hub v3.60 infra gate (CHANGELOG 'Work-lane infra gate (hub v3.60)').
- **Numbers.** `cost_usd_month` (dollars a month), `grafana_queries_day`, `grafana_active_series`,
  `grafana_logs_gb_month`, `grafana_traces_gb_month`, `storage_mb_month`, `latency_ms_p95`: each a number from 0 to
  1e9 ("none expected" is 0 with a reason). `basis` is `{cost, grafana, storage, latency}`, each one line of 1 to 300
  characters. Anything else is 422 `bad_body`.
- **Estimate.** POST /queue/:id/qualify takes an optional `infra_estimate`: the numbers, `basis`, `caps`
  (`{cost_usd_month, grafana_free, grafana_baseline}`, the last two `{active_series, logs_gb_month, traces_gb_month}`)
  and an optional `grafana_others` (the other work-lane jobs' total when it was made). The hub adds `approval: null`;
  sending `approval` is 422. A re-qualify keeps an owner approval only when the new `cost_usd_month` is not higher.
- **Review.** PUT /jobs/:id/infra-review (a device of the job's lane, not the console) on a work-lane v3 job in
  `building` or `review`: `{reviewer, sha, pr, final, basis, agree, verdict, grafana_others?, approval?}`; `sha` is a
  full commit sha, `pr` a GitHub PR url, `verdict` `PASS` or `FAIL`. `approval` may only be `{source: "task", quote}`:
  the quote (at least 10 characters) must appear verbatim in the job's prompt or handoff, else 422. Without one, an
  existing review approval is kept when no `final` number is higher than the old review's. Another state is 409
  `bad_state`. The hub sets `approval.by` and `approval.at`.
- **Owner approval.** POST /jobs/:id/infra-approve `{note?}` (a person; the console only in an owner turn, else 403;
  any other device 403 `forbidden`) on a job with an `infra_estimate`, from `qualifying` until done: it sets
  `infra_estimate.approval` before a review exists, else `infra_review.approval`, to `{by, source: "owner", at}`, with
  a `job.infra_approved` event and an audit row. Otherwise 409 `bad_state`. It approves cost and other overruns,
  never Grafana: opsctl holds a job over the Grafana free plan whatever is approved.
- **Grafana usage.** GET /infra/grafana-usage?exclude=<job id> (any device or person) returns `{active_series,
  logs_gb_month, traces_gb_month, jobs}`: the sums over work-lane jobs with an `infra_estimate` that are not
  cancelled, using `infra_review.final` when present, else the estimate. One row read per such job.
- **Reads.** v3 job reads (not `fields=summary`) carry `infra_estimate` and `infra_review`, objects or null.
- **Storage.** Migration 0043 adds `jobs.infra_estimate` and `jobs.infra_review` (JSON text, null) and the partial
  index `jobs_infra`. A hub before v3.64 answers 422 `bad_body` (unknown field) to `infra_estimate` and 404 to the new
  routes.
- **Client 0.24.0.** `Job.infra_estimate`, `Job.infra_review`, `QualifyInput.infra_estimate`, the infra types and the
  calls `grafanaUsage`, `putInfraReview`, `approveInfra` and `console.approveInfra`.

## Contract v3.65: lane consoles start auditor test runs; hub-improver

This re-lands the hub side of the closed ops-hub#135 and #139 (its version numbers moved on).

- **Who starts a test run.** POST /admin/auditors/:key/test: the owner (a person), or a console owner turn, any lane
  (personal, work or hub): a signed device call with `X-Console-Token` whose live turn has `turn_kind` `owner`. The
  job stays a hub-lane audit job; its `created_by` is `console:<lane>` of that turn (the owner's own call stays the
  person actor). A console `event` turn is 403 `forbidden`; a device without a console token stays 403 `forbidden`; a
  token without a live turn is 401 `bad_turn_token` and a stopping turn 409 `bad_state`, as on every console route.
  Every other auditor route (PATCH /admin/auditors, PATCH /admin/auditors/:key, the self-test, sweeps, findings,
  target notes) keeps its v3.42 check: a console turn is 403. The kill-switch, failing self-test and
  one-audit-job-at-a-time refusals and the insert-time guard are unchanged.
- **Body.** Exactly one of `target` (string, up to 300 characters, as in v3.49), `targets` (an array of 1-30 strings,
  each up to 300 characters, no newline) or `all: true`. Two of them: 400 `bad_request`; a bad value (`all: false`,
  an empty or 31-long list): 422 `bad_body`. `jobs.test_target` stores the target, the list joined with newlines, or
  `*` (every target); the title reads `on <target>`, `on <n> targets` or `on all targets`. A `{target}` body is
  unchanged.
- **New auditor.** Migration 0044 seeds `hub-improver` in `improvement_agents`: disabled, monthly. GET /admin/auditors
  lists it (ordered by key, after `hub-audit`). When due, the minute loop opens one audit job with `jobs.auditor` =
  `agent` = `hub-improver` on `milosanokklis-debug/ops-controller` with `milosanokklis-debug/ops-hub` related, and the
  test run accepts it. `agent-improver` is unchanged.
- **POST /queue/:id/project** (new). Body `title`, `proposal`, optional `repos` and `idempotency_key`, which must be
  `hub-improver:<job id>` (else 422 `bad_body`; `lane` and other keys too). Only a device holding job `:id` while it
  is a hub-lane `hub-improver` audit job in `building` under a live lease may call it; every other caller (a person, a
  console turn, another device, another auditor's or a builder's job, a finished job) gets 403 `forbidden`. Repos
  outside hub_repos: 403 `not_hub_repo`. It creates the project as POST /projects does with lane `hub`: PLAN drive,
  state `planning`, its planning job qualifying; 201 the first time, 200 with the same project after. POST /projects
  (and /console/projects) refuse an `idempotency_key` starting `hub-improver:` with 422. A hub before v3.65 answers 404.
- **D1 reads per day.** A console test run adds one console turn lookup (owner-initiated, a few a day). The project
  route: at most 1 call per hub-improver audit job (about 1 a month), 1 primary-key row plus the POST /projects insert
  batch. No new loop; the `auditors` loop reads one more auditor row per run.
- **Client 0.25.0.** `AuditorKey` gains `"hub-improver"`; `proposeProject` (id, input) on the device client, type
  `ProposeProjectInput`.

## Contract v3.66: connections

- **Decision.** The setup depends on four kinds of connection: (a) `claude_login`, the Claude Code login of each
  device and OS user, read with `claude auth status --json` (`loggedIn`, `loginExpiresAt`; no token) and renewed with
  `claude auth login` (browser); (b) `claude_ai_connector`, the claude.ai MCP connectors (Figma, Google Drive, Docs,
  Slides, Claude Docs), whose tokens Anthropic holds, read from the `claude.ai <Name>` lines of `claude mcp list` and
  renewed at claude.ai > Settings > Connectors; (c) `mcp_server`, the remote (HTTP) plugin MCP servers that use OAuth,
  read from the same `claude mcp list` and renewed in a `claude` session with `/mcp` > Authenticate; (d) `github`, the
  logins of the settings `github` map, checked as `opsctl/accounts.py` does and renewed with `gh auth login -h
  github.com`. The local stdio `mcp-gate.sh` servers are not OAuth and are not reported. A central token store was
  refused: it puts secrets in the hub, and the claude.ai and Claude Code tokens cannot be exported. Hub-made re-auth
  links alone cannot see state. Picked: per-device status reporting plus hub-made fix steps. Each device probes
  locally and posts only name, kind, state, a scrubbed short error and the check time; the hub stores that and
  attaches the fix step of the kind. Every re-auth is a step the owner does; the hub and opsctl never run a login.
- **Report.** POST /d/v1/connections (a device) `{connections: [{name, kind, state, detail?, last_error?,
  checked_at}], command_id?}`: at most 50 items with unique names; `kind` one of `claude_login`,
  `claude_ai_connector`, `mcp_server`, `github`; `state` one of `connected`, `expiring`, `expired`, `failing`,
  `unknown`; `detail` (the account or login, at most 200 characters). It replaces the device's set (rows it did not
  send are deleted) and sets `changed_at` only when a state changes. `last_error` and `detail` are scrubbed (`Cookie:` lines,
  `Authorization:` values, URLs with credentials, `gh[opsu]_…`, `github_pat_…`, `sk-ant-…`, `Bearer …`, `token=`/`token:` values, any run of 32+ base64 or hex characters become
  `[redacted]`) and cut to 300 characters; a name that holds such text is 422. With `command_id`, this device's
  `connections` command is done. Answers `{ok, received_at, command_done}`.
- **Read.** GET /connections?lane= (a person; no lane = all lanes) and GET /d/v1/console/connections (the lane
  console in a live turn; its own lane only) return `[{device_id, device_name, lane, name, kind, state, detail,
  last_error, checked_at, changed_at, fix: {text, owner_only: true, url?}}]` ordered by lane, device, name. The
  claude.ai fix links `https://claude.ai/settings/connectors`.
- **Re-test.** POST /connections/test `{lane, device?}` (a person) and POST /d/v1/console/connections/test `{device?}`
  (the console) queue a `connections` command on the lane's devices, or on one device by id or name. A device that
  never reported (an older opsctl would ignore the kind) or already has an active command is skipped. Answers
  `{queued: [device names], skipped: [{device, reason: "busy" | "never reported"}]}`. The device claims it on the
  usual POST /commands/claim and closes it with POST /connections; POST /commands/:id/result is 409 for it, and a
  `connections` command still running, or still pending (an offline device), after 15 minutes is done with result
  null.
- **Ask me.** POST /connections/:device/:name/helpmee (a person) and POST
  /d/v1/console/connections/:device/:name/helpmee (the console): `device` is an id or name (a name two devices share
  is 409 `ambiguous`). Queues one `warning` notification with the state, error and fix step, dedupe key
  `connection:<device id>:<name>:<changed_at>` (once per state). Answers `{ok, queued}`.
- **Lanes.** A device posts only its own rows. A console naming a device or connection of another lane gets 403
  `wrong_lane` (a person naming a device outside the body's `lane` too); an unknown one is 404.
- **Storage.** Migration 0045 adds `connections` (primary key `device_id, name`) and rebuilds `commands` so `kind`
  allows `connections`, keeping every row, rowid and index. A hub before v3.66 answers 404 to the new routes.
- **Client 0.26.0.** The connection types and the calls `connections`, `testConnections`, `connectionHelpmee` and
  the device call `reportConnections`.

## Contract v3.67: agent catalog and requested_agent
- **Agents.** The Builder agents are `ops-builder`, `ui-builder`, `local-builder`, `ui-forge`, then new `agent-researcher`,
  `agent-maker`, `ui-tokens`, `ui-components`, `ui-layout`, `ui-state`, `ui-qa`. Qualify (and fix jobs) accept all eleven;
  any other value stays 422 `bad_body` naming them.
- **requested_agent.** POST /jobs and POST /console/jobs take an optional `requested_agent` (one of the eleven; a
  deprecated one is accepted; flow v3 only, else 422 `bad_body`). Job reads (GET /jobs, /jobs/:id, /console/jobs) gain
  `requested_agent`, null when not given. Migration 0046 adds `jobs.requested_agent`.
- **agent_mismatch.** POST /queue/:id/qualify on a job with a `requested_agent` and a different `agent` is 422
  `agent_mismatch` (detail names the requested agent) and stores nothing. It is checked after the body, before the
  open-question and chat checks. A job without `requested_agent` qualifies with any agent as before.
- **GET /agents** (device or person; constants, no table read): `{ agents: [the eleven, in order], deprecated:
  ["ui-builder", "ui-forge"] }`. Deprecated agents stay valid; the planner badges them.
- A hub before v3.67 answers 422 `bad_body` to `requested_agent` and 404 to GET /agents. Old bodies work unchanged.
- **D1 reads per day.** No new loop. Qualify reads `requested_agent` in the existing job-head select (no extra read).
- **Client 0.27.0.** Types `Agent`, `AgentsInfo`; `Job.requested_agent`, `JobInput.requested_agent`; `agents()`.

## Contract v3.68: project manager jobs

- **GET /projects/:id.** Each `jobs[]` row also carries `last_activity_at` (the v3.7 job field: the last device write
  on the job, null before any). A caller that ignores it sees no change.
- **POST /projects/:id/jobs.** An `idempotency_key` that starts `pm:` marks a job the controller's project manager
  starts. At most 3 such jobs per project are created in any 24 hours (by `created_at`); a 4th new key is 429
  `manager_limit` and creates no job, no change and no event. A replay of an existing `pm:` key still returns that job
  with 200, even over the cap, so one fault never makes two jobs. The check runs inside the insert, so two calls at once
  cannot pass it both. Keys that do not start `pm:` (owner, console, schedules) are unchanged. A hub before v3.68
  never answers 429 here and leaves `last_activity_at` out.
- **D1 reads per day.** One indexed count over the project's `pm:` keys (a range on the unique `idempotency_key`
  index, at most 3 rows) per `pm:` POST: at most a few per active project per day. The GET reads the same job rows as
  before.
- **Client 0.28.0.** `Project.jobs[]` gains `last_activity_at`.

## Contract v3.69: update results per instance

- **UpdateResult.** `status` may also be `deferred`: the device's update pass waited for a job starting on the device
  and will retry. Three optional fields: `instance` (the opsctl instance that ran the pass, `default` when missing; a
  string, cut to 50 characters), `versions` (`{instance: {repo name: sha}}`, an object or null; a map longer than
  4000 characters of JSON is dropped from the stored result rather than rejected) and `retry` (`{attempt, next_at}` or
  null: when the device runs the pass again). A non-string `instance` or a non-object `versions` or `retry` is 422; the
  other rules of v3.12 are unchanged. A hub before v3.69 answers 422 to `deferred`, so it deploys before the devices.
- **GET /updates?latest=1** (person; `since`, `lane` and `device` combine with it): `{converged, updates}`, where
  `updates` holds the newest stored result per device and `instance` (newest first, at most 100) and `converged` is
  true when every row carries an ops-controller sha for each instance in its `versions` and all of them are the same
  (false for no rows). Without `latest` the response is unchanged.
- **D1 reads per day.** The devices' update pass runs hourly now (was weekly), per opsctl instance, plus backoff
  retries: `POST /d/v1/updates` about 180 a day at most 10 rows each (one insert and the keep-10 prune), and its
  leftover-notice sweep `GET /d/v1/jobs?state=draft` at most once a day per instance (about 6 a day, 5100 rows
  each), about 32k rows a day; `budget/d1-budget.json` lists both, `ci_headroom` 0.62 -> 0.63 (projection about
  3.13M of the 5M limit). `latest=1` is one query over the stored results (at most 10 per device, on the
  `device_updates (device_id, id)` index): at most 10 rows per device per read, a person read on page load only
  (about 20 a day, bound 40 rows: about 800 rows a day; budget entry `GET /v1/updates?latest=1&lane=work`). The 10
  kept results per device are shared by its instances: an instance that posts far more often can push another's newest
  row out of `latest=1` (one pass per OS user covers all its instances, so they post together).
- **Client** unchanged (0.28.0): it has no typed call for `latest=1` and its `UpdateResult` type does not list the
  new fields yet.

## Contract v3.71: connections per account and personal agents

- **Account.** Each connection item takes an optional `account` (who it is signed in as, at most 200 characters,
  scrubbed like `detail`; null when unknown). opsctl sends the Claude email for `claude_login` and for the claude.ai
  connectors and remote MCP servers of the same probe (only when that probe read the email), and the login for
  `github`. ops-pc sends the mailbox address for an email agent and the Canvas account label for a Canvas agent.
- **Personal agents.** `kind` may be `personal_agent`: a personal agent of ops-pc-agents signed in per account
  label, named `canvas:<label>` or `email:<label>` (label: letters, digits, `-`, `_`, at most 32; else 422). Its fix step: Canvas "On <device>, as the lane user, run
  `ops-pc canvas login <label>` and sign in to Canvas in the window that opens."; email "On <device>, run `ops-pc
  email login <label>` and sign in as <account>.". The GitHub, Claude login, connector and MCP fix texts name the
  account when it is known.
- **Source.** POST /d/v1/connections takes an optional `source`, `opsctl` (the default) or `ops-pc`. A report
  replaces only the device's rows of that source (rows of the other source stay) and never overwrites a row of the
  same name from the other source. Reads carry `account` and `source` and are ordered by lane, device, account
  (unknown last) and name.
- **Re-test.** Only devices with `opsctl` rows get a `connections` command; a device with only `ops-pc` rows is
  skipped with reason `personal agents: run ops-pc connections --report` (no listener would claim the command and
  it would block the device's one active command).
- **Storage.** Migration 0047 rebuilds `connections` with `account` and `source` (`opsctl` for every existing row)
  and the new kind.
- **Compatibility.** A body without `source` or `account` works as before; unknown keys are still 422. A hub before
  v3.71 answers 422 to `source`, `account` and `personal_agent`, so it deploys before opsctl and ops-pc send them.
- **D1 reads per day.** No new loop or read path. ops-pc adds at most one POST per Canvas or email run on their
  existing timers plus one per manual `ops-pc connections --report`, each one D1 batch; re-test reads one more
  EXISTS per target device.
- **Client 0.29.0.** `ConnectionKind` gains `personal_agent`; types `ConnectionSource`; `ConnectionInput.account`;
  `Connection.account` and `source`; `reportConnections(connections, commandId?, source?)`.

## Contract v3.72: runs of one agent

- **GET /runs?agent=<name>** (device, person): only the runs whose `agent` is that name, with the other filters
  (`lane`, `since`, `running`, `limit`) unchanged; a device still reads only its own lane. The name follows the rule
  of a run's `agent` (a-z, 0-9 and `. _ : -`, starting with a letter or digit, at most 64 characters), else 422
  `bad_body`. Without `agent` the response is unchanged. A hub before v3.72 ignores the query (all agents come back),
  so it deploys before the planner's agent page. (v3.70 and v3.71 are taken by the owner answers and connections changes.)
- **D1 reads per day.** The planner's agent page reads `GET /runs?lane=<lane>&agent=<id>&limit=10` once per view
  (about 50 a day) on the `agent_runs_agent (agent, started_at)` index: at most about 60 rows per read with the
  seeded sizes, about 3k rows a day (budget entry `GET /v1/runs?lane=hub&agent=ops-builder&limit=10`).
- **Client 0.30.0.** `RunFilter` gains `agent`; `listRuns` sends it.

## Contract v3.73: PC timer agents

- **What.** The ops-pc-agents timer feeds `canvas`, `email` and `scholarships` keep their schedule, pause flag and
  settings (what they watch for, the context they use) on the hub per (ops-pc device, agent). Hub loops, the auditor
  scheduler and the planner's cron are not PC timer agents. Settings never hold a secret: logins stay on the PC and
  on the Connections tab (v3.66).
- **Versions.** Each (device, agent) has immutable versions `{device_id, agent, version, settings, schedule, paused,
  changed_by, changed_at, note}`. An edit or a revert writes version n+1; nothing is updated or deleted. `changed_by`
  is the caller's actor (`person:<email>`, or `device:<id>` for the PC's seed with note `defaults`).
- **Schedule.** `{days, times}`: `days` a list of distinct `mon`..`sun` (empty = every day), `times` 1 to 6 distinct
  `HH:MM` (24 h, the PC's local time or `OPS_PC_TZ`). The PC renders `OnCalendar=<Mon,Wed> *-*-* HH:MM:00` from these
  parts itself; nothing else from the hub reaches a unit file.
- **Settings** (every key required, unknown keys refused): `email` `{senders_include[], senders_exclude[], labels[],
  subject_keywords[], keywords[], importance_rule, lookback_days (1-30), max_threads (10-2000), reply_window_days
  (1-90), context_notes, context_links[]}`; `scholarships` `{criteria, keywords[], sites_include[], sites_exclude[],
  min_award_usd (0-1000000), context_notes, context_links[]}`; `canvas` `{canvas_url (https), context_notes}`. Lists
  hold at most 50 items of 1 to 200 characters (senders: letters, digits and `. _ % + @ -`; sites: a domain), links at
  most 20 https URLs; `importance_rule` and `criteria` at most 8000 characters, `context_notes` at most 4000.
- **Secrets refused.** A key named like `token|password|secret|cookie|refresh|api_key`, or a value that looks like a
  credential is 422: a known prefix (`ya29.`, `gh[pousr]_`, `github_pat_`, `glpat-`, `GOCSPX-`, `1//0`, `AIza`, `sk-`,
  `xox?-`), `-----BEGIN`, a JWT, a run of 32+ hex/base64 characters holding a digit, or of 32+ base64/base64url
  characters (`+ / = - _` included) holding a digit and both cases. Links get the same check. The error names the
  field and never echoes the value.
- **422 field.** A refused PC agent body answers `{error: "bad_body", detail, field}`, `field` like
  `schedule.times[0]` or `settings.senders_include[2]`. Other routes may add `field` later; callers ignore it if unknown.
- **Owner (person; a device gets 403).** `GET /pc-agents`: `[{...current version, device_name, status:
  {applied_version, next_run_at, timer_state, reported_at} | null, feed_health: {last_success_at, last_error_at,
  last_error} | null, last_run: {started_at, ended_at, outcome} | null, run_request: {id, state, created_by,
  created_at} | null}]` per seeded (device, agent), by device name. `last_run` is the newest run of `qol:<agent>` on
  that device (v3.36 runs; only a run that called the model reports one). `feed_health` is the agent's own feed row
  (v3.41), written on every run. `PUT /pc-agents/:device/:agent`
  `{settings, schedule, paused, base_version, note?}` writes version base_version + 1 and answers it; a base_version
  that is not the newest is 409 `version_conflict`; an agent the PC has not seeded is 404. `GET
  /pc-agents/:device/:agent/history?limit=` newest first (default 20, at most 50). `POST
  /pc-agents/:device/:agent/revert` `{version, base_version}` writes a new version with that version's settings,
  schedule and paused (note `revert to v<n>`); 404 for an unknown version, 409 on a stale base. `POST
  /pc-agents/:device/:agent/run` makes a pending run request, or answers the active (pending or claimed) one.
- **Device (its own rows only).** `GET /d/v1/pc-agents/sync` answers `{agents: [current versions], run_requests:
  [requests]}` and claims this device's pending run requests in one UPDATE (two racing syncs never both get one).
  `?agent=<name>` reads that agent only and claims nothing (a feed reading its settings at run start). `POST
  /d/v1/pc-agents/seed` `{agent, settings, schedule, paused}` writes version 1 only when the agent has no versions
  (409 `already_seeded` otherwise), validated as a PUT. `POST /d/v1/pc-agents/status` `{agents: [{agent,
  applied_version, next_run_at, timer_state}]}` (at most 3) updates the seeded rows (`timer_state` 1 to 32 of a-z and
  -). `POST /d/v1/pc-agents/runs/:id/result` `{ok, note}` (note at most 200 characters) closes a claimed request; 403
  for another device's, 409 when it is not claimed.
- **Sweep.** The five-minute loop `pcagents` sets a request claimed over 2 h ago, or pending over 24 h ago, to done with
  result null.
- **The PC.** `ops-pc-sync.timer` runs `ops-pc sync` every minute: seeds missing agents from its built-in defaults
  (today's values), applies a changed version (validates it again, writes its cache, re-renders and reloads only
  that feed's timer, disables a paused one), starts a claimed run with `systemctl --user start --no-block
  ops-pc-<agent>.service` and posts the result, and posts status when anything changed or every 30 minutes. Each feed
  reads its settings at run start: env overrides, then the hub (10 s), then the local cache, then the defaults.
- **Order.** Hub before devices: a hub before v3.73 answers 404 to sync, and the PC then keeps today's behaviour.
- **D1 reads per day.** `GET /d/v1/pc-agents/sync` 1440 a day on the one ops-pc device, at most 6 rows (3 primary-key
  seeks, pending requests by index); `GET /v1/pc-agents` about 120 a day (page open, 60 s poll while visible), about
  23 rows; `POST /d/v1/pc-agents/status` about 60 a day (every 30 minutes and after a change), at most 3 rows; loop
  `pcagents` 288 a day, at most 3 rows. About 12k rows a day; `budget/d1-budget.json` lists them.
- **Client** 0.31.0: `listPcAgents`, `putPcAgent`, `pcAgentHistory`, `revertPcAgent`, `runPcAgent`, and `HubError.field`.

## Contract v3.75: Canvas sign-in from the site

The owner starts `ops-pc canvas login <label>` on an ops-pc device from the planner's Connections pane. The request
uses the v3.73 run request queue; the PC opens its headed Chrome sign-in window, the owner signs in there by hand and
the PC saves the session as before.

- **No secrets.** The hub, the planner and every request, result and log carry only the label and `{ok, note}` (note
  plain status text, at most 200 characters). Cookies, passwords, the session file and email addresses never leave
  the PC.
- **Requests.** `pc_agent_run_requests` gains `action` (`run` default, or `login`) and `label` (null for a run). Every
  read of a request returns both. A login uses agent `canvas`, so it shares the one active (pending or claimed)
  request per (device, canvas) with run now.
- **Owner (person; a device gets 403).** `POST /pc-agents/:device/canvas/login` `{label}` (`^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$`, the ops-pc `validLabel`;
  else 422 with `field: "label"`) makes a pending login request and answers it. A second press while a login for the
  same label is active answers that request. An active run, or a login for another label, is 409 `{error: "busy",
  detail, id, action, label}` naming the active request. 404 when canvas is not seeded on the device. `GET
  /pc-agents/requests/:id` answers one request with `result` parsed (`{ok, note}` or null), 404 when unknown.
- **Device.** `GET /d/v1/pc-agents/sync?login=1` also claims pending login requests; without `?login=1` they are
  never claimed, so an ops-pc before v3.75 never runs one as a timer run. The PC posts the outcome to the v3.73 `POST
  /d/v1/pc-agents/runs/:id/result` `{ok, note}` (unchanged).
- **States.** pending (waiting for the PC's next sync, at most a minute), claimed (the PC started the sign-in window,
  or is about to answer that it cannot), done with `{ok: true, note: "signed in"}` or `{ok: false, note}` (no display,
  a window already open, closed without a session, nobody signed in within 10 minutes). After a sign-in the PC also
  sends its connections report, so the `canvas:<label>` row updates.
- **Sweep.** The five-minute loop `pcagents` sets a login pending over 10 minutes to done with `{ok: false, note:
  "timed out: the PC did not pick it up; update ops-qol-agents or run the manual step"}`, and one claimed over 20
  minutes with `{ok: false, note: "timed out: nobody finished the sign-in"}`. Run requests keep the v3.73 timeouts.
- **Order.** Hub first, then ops-qol-agents, then the planner. A hub before v3.75 answers 404 to the new routes and the
  planner shows the manual step (the connection's `fix`).
- **D1 reads per day.** `POST /pc-agents/:device/canvas/login` a few a day, at most 4 rows; `GET
  /pc-agents/requests/:id` polled every 5 s by the planner only while its own sign-in is pending or claimed and the tab
  is visible (at most about 240 per sign-in), 1 row. `budget/d1-budget.json` lists them.
- **Client** 0.33.0: `canvasLogin(device, label)`, `pcAgentRequest(id)`, and `action`, `label` on `PcAgentRunRequest`.

## Contract v3.76: project consoles and workspaces

- **What.** A project console is a console terminal tied to one project (`consoles.project_id`, at most one per
  project): a chat with a project-scoped Claude (opsctl's `project-console` agent) on the project's page. It reuses
  the lane console's turns, claim, finish, archives and owner messages unchanged. v3.74 and v3.75 are taken by the
  project jobs' `section_key` and by Canvas sign-in from the site.
- **Owner routes (person).** `GET /projects/:id/console` answers the console view (`Console` plus `project_id`), 404
  `no_console` before it is opened (404 `not_found` for an unknown project). `POST /projects/:id/console` `{}` opens it
  on the lane's next terminal number (above every terminal, closed ones too), named the project's title cut to 40
  characters: 201 when new, 200 with the open one. The person console routes `/consoles/:lane/{messages,stop,reset,
  archives}?terminal=n` serve it unchanged. Lane terminal reads and the 3-terminal cap (`GET, POST
  /consoles/:lane/terminals`) leave project consoles out; `POST /consoles/:lane/terminals/:n/close` on one is 409
  `project_console`. Every view of a console carries `project_id` (null on lane terminals).
- **Pending and claim.** `GET /console/pending` `terminals[]` entries carry `project_id`; `POST /console/claim`
  answers `project_id` and `project_title` too (null on lane terminals). A project console is listed only while
  it is busy (an owner message waiting or a turn held), so an idle one costs no rows. It never gets event messages or
  event turns: hub events stay on terminal 1.
- **Scoped turns.** A turn on a project console acts as `console:<lane>` (the owner's go, as on the lane console) on
  its own project only. Every `/console/jobs/:id/...` route (and its questions) on a job of another project, or of no
  project, is 403 `wrong_project`; so are `/console/projects/:id/schedules...` on another project, `POST
  /console/projects` and `POST /admin/auditors/:a/test`. `GET /console/jobs` and `GET /console/projects` list only its
  project's jobs and its project. `POST
  /console/jobs` in such a turn stores `project_id` and `project_role` `change`. `GET /console/project` answers the
  turn's project as `GET /projects/:id` does, with its last 50 `changes` and its `schedules`;
  `POST /console/project/changes` `{text}` (at most 4000) logs a `note` by `console:<lane>` (201, the project). A lane
  terminal's turn gets 409 `not_project_console` on both.
- **Workspaces.** `POST /projects` and `POST /console/projects` take `kind`: `coding` (default) or `workspace`. A
  workspace has `repos` `[]` (any repo is 422), is `active` at once with no planning job, logs `scope` "workspace
  created", and opens its console in the same batch. `GET /projects` and `GET /projects/:id` carry `kind`. `POST
  /projects/:id/jobs` on a workspace with `repo` or `related_repos` is 422 and stores `project_role` `change`; so is a
  repo on `POST /console/jobs` in a workspace's console turn, and `POST /queue/:id/qualify` with `repo` or
  `related_repos` on a workspace job (422 "a workspace job has no repo"). `POST /jobs/:id/approve` refuses a workspace
  job with a repo or another agent (409 `bad_state`) and skips 409 `no_repo` only for a
  job of a workspace whose agent is local-builder, and the `stage: approved` claim hands such a job out; every other
  job without a repo is still 409 `no_repo` and never claimed. The projects loop does not auto-approve it. Hub-lane
  rules hold: a coding project's repos still pass `hub_repos`.
- **Order.** Hub first (migration 0050), then opsctl (the `project-console` agent) and the site. Both treat a 404 on
  the new routes as "no project console". An older listener runs a busy project console's turns as a lane terminal;
  the hub still scopes them to the project.
- **D1 reads per day.** `GET /d/v1/console/pending` reads no row for an idle project console and one per busy one
  (fast polls around a few project turns a day: about 600 rows). `GET /v1/projects/:id/console` one row per project
  page open (about 50 a day). The console pane polls are the lane console's (one pane is visible at a time).
  `budget/d1-budget.json` lists them.
- **Client** 0.34.0: `getProjectConsole`, `openProjectConsole`, `ProjectInput.kind`, `Project.kind`,
  `ProjectSummary.kind`, `Console.project_id`, and on a console turn `project()` and `projectNote(text)`.

## Contract v3.77: the AUTO project done gate

- **Projects loop.** An active AUTO project whose sections are all done or skipped no longer goes `done`. The first
  loop that sees it sets `verify_requested_at` and logs one `scope` change by `service:hub`: "all sections finished;
  waiting for the manager's final verification". The project stays `active` until the finish route. A PLAN project
  still goes `done` as before.
- **POST /projects/:id/finish** `{proof}` (device or person; `proof` 1 to 4000 characters). Sets `state='done'` and
  `verified_at`, logs a `scope` change `manager: verified: <proof>`, and answers the project. 409 `not_ready` unless the
  project is `active` and AUTO, has sections, every section is done or skipped, and no non-plan job of the project is
  open (state other than done, failed or dead). It does not need `verify_requested_at`, except in a managed project (v3.116).
- **Fields.** `verify_requested_at` and `verified_at` (ISO time or null) on GET /projects/:id and on GET /projects
  rows. Migration 0051.
- **GET /projects/:id `jobs[]`** also carry `auto_retries` (the v3.48 count of the hub's retries of a dead AUTO job;
  0 for others), so the controller keys a new death of the same job apart.
- **Order.** Hub before devices. A device on an older hub gets 404 from finish (opsctl exits 1 with the hub error),
  and an older hub never sets `verify_requested_at`, so the controller's manager never starts a verify run there. An
  AUTO project already active with every section finished when this ships is held at its next loop run and goes
  through the verify run once.
- **D1 reads per day.** The loop reads one more column of the rows it already reads. The finish route succeeds once per AUTO
  project and opsctl refuses it on a red verify: budgeted at 2 runs a day, `max_rows_read` 90 (measured 70 rows on a
  3-section project with 4 jobs, mostly `full()`'s reply), about 180 rows a day. Its guard's subqueries are indexed
  searches for the one project (jobs by primary key, `jobs_project`), allowed as `correlated:jobs`.
- **Client 0.35.0.** `finishProject(id, proof)`; `Project` and `ProjectSummary` gain optional `verify_requested_at`
  and `verified_at`.
## Contract v3.78: job proofs

A proof is a Builder's machine-checkable evidence for one handoff step: the command it ran, its exit code, the output
tail, the commit sha and a link. opsctl (`opsctl job proof run|add|list|check`) records them and holds the merge and
`done` until every step has one at the PR head; the hub only stores capped records and checks their shape.

- **Record.** `{id, job_id, step, kind, repo, sha, command, exit_code, excerpt, link, actor, created_at}`. `step` is
  `1`..`999` (a handoff step), `done:1`..`done:999` (a Done-when item in order), `simplicity` or `qa` (QA Kevin's or
  the verifier's re-runs). `kind` is one of `test-red`, `test-green`, `lint`, `typecheck`, `ci`, `commit`,
  `screenshot`, `command`, `file`, `simplicity`, `rerun`. `repo` is `owner/name` or null, `sha` a full commit sha or
  null (local work), `exit_code` an integer (-255 and up) or null, `link` an http(s) URL or an absolute path of at
  most 500 characters or null. `actor` is the caller's actor.
- **Caps.** `command` is cut to its first 500 characters and `excerpt` to its last 2000 (the output tail). A job takes
  at most 300 proofs: the 301st is 409 `proof_cap`. Proofs carry no bytes: screenshots and files are links or paths.
  opsctl redacts secrets from the command and excerpt before it posts; it never sends an environment dump.
- **POST /jobs/:id/proofs** (a device of the job's lane, not the console; a person or another lane's device gets 403)
  while the job is `building` or `review` (else 409 `bad_state`). Unknown fields, a bad step, kind, sha, repo or link
  are 422 `bad_body`. Answers 201 with the record and moves the job's `last_activity_at`, so the planner refetches.
- **GET /jobs/:id/proofs** (devices of the job's lane and the person) answers `{proofs: [...]}` oldest first, at
  most 300. 404 for an unknown job.
- **Lifetime.** Proofs live as long as their job (`ON DELETE CASCADE`).
- **Order.** Hub first, then opsctl, then the planner. opsctl treats a 404 on GET /jobs/:id/proofs as "hub too old"
  and holds the merge; it never passes silently.
- **D1 reads per day.** POST: the job head and the job's `proof_count` (a counter on the job row, not in the job
  shape; the cap reads it instead of counting proofs), at most 10 rows with auth; about 30 a job, 50 jobs a day. GET: at most 301 rows through `job_proofs_job`, from `opsctl job qa-request`, `done`,
  the listener's merge path (at most hourly per held job) and the planner's job page (on open and when
  `last_activity_at` changes, never while the tab is hidden): about 45k rows a day typically, 450k at worst.
  `budget/d1-budget.json` lists them; its `ci_headroom` goes from 0.63 to 0.73 for them.
- **Client** 0.36.0: `addJobProof(id, proof)`, `jobProofs(id)` and the `JobProof`, `JobProofInput` types.

## Contract v3.79: running only while the run is open

The owner saw agent-improver "running" for days with every agent-improver job done or cancelled. An `agent_runs` row
that never got its end post stayed open, and its device kept heartbeating, so GET /runs called it running.

- **GET /runs.** `running` also needs the run's job (when it has one) to be in a state other than `done`, `failed` or
  `dead`. Cancelled jobs are stored `failed`, so they are covered. Such a run reads `running: false, outcome:
  "unknown"`, and `running=1` leaves it out. Runs with no job keep the heartbeat rule alone.
- **Prune.** The hourly `runs` timer ends every open run that is not running with `ended_at` = now and `outcome:
  "unknown"`. A late end post still wins (`ended_at` and `outcome` are filled from the post).
- **GET /admin/auditors.** `current_target` is null while `running_job_id` is null. The auditor loop sets a stored
  `current_target` to NULL once its auditor has no open job.
- **Shape.** No field added or removed; no client change. A planner that reads `running` and `current_target` needs no
  change, but the Auditors card no longer shows a target without an open run.
- **D1 reads per day.** GET /runs: none extra (the job is already joined). Prune: the open runs through
  `agent_runs_lane_ended`, one jobs primary-key lookup and one `heartbeats_device_at` search each, 24 runs a day. Auditor
  loop: the 5 auditor rows plus one `jobs_auditor` probe per auditor with a target set, 288 runs a day (about +1440 rows).

## Contract v3.80: concierge messages

- **POST /consoles/:lane/messages** `{text, via?}` (person). `via` is optional and only takes `"concierge"`; any other
  value is 422 `bad_body`. The owner message body is stored as `{text, via: "concierge"}`, and as `{text}` when `via`
  is absent, exactly as before. No migration: `body` is JSON.
- **Reads.** GET /consoles/:lane/messages and the device claim (POST /console/claim) return the body unchanged, so a
  console turn sees which owner messages came through the planner's Concierge and answers those in a short spoken
  style. It stays an owner message (an instruction); `via` changes only the reply style.
- **Order.** Hub before planner. An older hub answers 422 to a body with `via`; a device on an older controller
  ignores the field.
- **D1 reads per day.** None added: the same insert, one more key in its JSON.
- **Client 0.37.0.** `postConsoleMessage(lane, text, terminal?, opts?: {via?: "concierge"})`.

## Contract v3.81: task urls are http(s) only (2026-12-20)

- **POST /tasks/upsert.** `url` stays optional, nullable and at most 2000 characters, and must now parse as an absolute
  URL with scheme `http:` or `https:`. Anything else is 422 `bad_body` and no task row is written, so a `javascript:`
  or `data:` link taken from source text never reaches a client that renders it as a link.
- **Shape.** No field added or removed; rows already stored are unchanged; no client change.
- **D1 reads per day.** None added: the check runs before any query.
## Contract v3.82: proof-first for every agent

Every agent that judges or changes work backs its verdict, finding, answer or fix with a small claim proof. opsctl
parses and checks it (`opsctl/proof.py`); the hub stores it and refuses a finding without one.

- **Claim proof.** A JSON list of 1 to 10 items, at most 4000 characters: `{kind: "cmd", command, exit, excerpt?}`,
  `{kind: "ref", ref: "path:line[-line]", excerpt?}`, `{kind: "metric", name, before, after?}` or `{kind: "link",
  url}`. opsctl cuts each excerpt to its last 600 characters and redacts secrets before it posts.
- **POST /admin/findings** takes `proof` (required). Missing or null is 422 `proof_required`, over 4000 characters as
  JSON 422 `proof_too_large`, any other shape (not a list, 0 or over 10 items, an item kind outside cmd, ref, metric,
  link, an item without its kind's fields as typed above) 422 `bad_body`. The finding and GET /admin/findings carry `proof` parsed; a row stored before v3.82 has `proof:
  null` and reads as unproven. Old rows are never refused or deleted. Filing an open unproven finding's fingerprint
  again stores the new proof on it (200); an open finding that has a proof keeps it.
- The after-fix check's `revert` finding carries a proof: a `metric` item (baseline before, measured value after) and
  a `link` to the fix PR when it has one.
- **POST /admin/findings/:id/fix** for a finding whose `proof` is null is 409 `finding_unproven` (nothing written). A
  `dry_run` for an unknown finding id is unchanged.
- **Job proofs** (v3.78) also take kind `qa`, `review`, `answer` or `fix`, with step `qa`, `review`, `fix` or
  `answer:<question id>`; their `excerpt` holds the claim proof's items as JSON and is cut at 4000 characters (the
  other kinds keep 2000). An `answer` proof is also taken while the job is `needs_answers` (a Qualifier question);
  every other kind still needs `building` or `review`. opsctl stores one when QA Kevin records a verdict, a Builder records the critical gate,
  BigBossSteven answers with a claim, or Devops pushes a fix; `qa.check` and `gate.check` hold a verdict that has no
  record at its sha. The `qa: ...` and `gate: ...` progress entries are unchanged.
- **Order.** Hub first, then opsctl in the same release: an opsctl before v3.82 gets 422 `proof_required` on POST
  /admin/findings until it updates. Then the planner.
- **D1 reads per day.** POST /admin/findings and the fix route read one more column of the row they already read; no
  new loop, poll or query. Each verdict, answer or fix writes one more proof row (a few a day). opsctl reads the job's
  proofs once more per `opsctl job qa` PASS (at most 301 rows, a few a day).
- **Client 0.38.0.** `ClaimProofItem`, `ClaimProofKind`; `FindingInput.proof` (required); `Finding.proof`; the
  `JobProofKind` union gains the claim kinds.

## Contract v3.83: claim one agent's jobs

`POST /d/v1/queue/claim` takes an optional `agent`: one of the known agent names (`GET /agents`); anything else,
including a non-string, is 422 `bad_body`. With it the claim takes the oldest job of the stage whose `agent` is that
name, in the same atomic statement; without it the claim is unchanged. opsctl sends `{stage: "approved", agent:
"local-builder"}` while its repo build slots are full, so a local-builder (no repo, no worktree) still starts. A hub
before v3.83 ignores the field and returns the oldest job, which opsctl then holds as before.

- **Order.** Hub first, then opsctl.
- **D1 reads per day.** No new loop or query: at most one more claim per listener tick (60 s), and only while a PC's
  build slots are full and an approved local-builder is in the job list it already read.
- **Client 0.39.0.** `claim({stage, exclude_projects?, agent?})`.

## Contract v3.84: an idempotent create stays in its project

The create route (`POST /jobs`, `POST /console/jobs`) inserts with `ON CONFLICT (idempotency_key) DO NOTHING` and
returns the row that holds the key. When that row was not made by this call and its `project_id` differs from the
caller's project (a project console turn's project, else none), the answer is 409 `idempotency_conflict` and nothing
changes. Before, a project console's create whose key matched an earlier lane job got that unlinked job back as if it
were new. The body still has no `project_id` or `project_role` (422 `bad_body`): the link comes only from the turn.

- **Order.** Either first: opsctl's own project-link check (`opsctl console create` exits 1 "project link missing")
  works against older hubs, and its project console keys (`console-<lane>-p<id8>-<digest>`) no longer match lane keys.
- **D1 reads per day.** None more: the check reuses the row the create already selects.

## Contract v3.85: a device clears a stale HELPMEE

`POST /jobs/:id/flags/helpmee/clear` by a device of the job's lane clears the active `helpmee` flag only when the job
moved on after it was set: a `job.*` event newer than the flag's `flag.set` event records a state other than the
job's state at its last `job.*` event before that `flag.set` (claim, review, approve, retry, done and the like; a
report or progress that keeps the state does not count). The clear writes `flag.cleared` as before. A live HELPMEE (no
state change since it was set) is 403 `forbidden` as before and stays active; so is a device clear with no active
helpmee. A person clears every kind as before.

- **Why.** A HELPMEE such as "Job approved but its lease was lost" outlived the case: the job was later claimed and
  went to review, and the stale flag kept the listener from starting QA Kevin and silenced the watchdog.
- **Order.** Hub first. Until then opsctl's clear gets 403, which it logs once as "not stale" and does not retry.
- **D1 reads per day.** Only on a device's helpmee clear (about 0 to 5 a day): the job's events since the flag.

## Contract v3.86: claim around full repos

`POST /d/v1/queue/claim` takes an optional `exclude_repos`: 0 to 60 `owner/name` (10 builds of 6 repos at most) (see `repoName`); anything else is
422 `bad_body`. The claim then takes the oldest job of the stage whose repo and related repos are none of them
(compared case-insensitively), in the same atomic statement; without it, or with an empty list, the claim is
unchanged. opsctl sends it on an approved claim only while its held queue is full, a build slot is free and a repo
is at its `max_builds_per_repo`: those repos and the repos of its held jobs (more than 60: it stops claiming). Before, the hub returned
the oldest approved job even when it was on such a repo: the PC held it, its held queue filled up, claims stopped, and
a newer job on a repo with room waited for hours with a build slot free (kit fault
`listener-approved-job-lease-lost-unclaimed`). A hub before v3.86 ignores the field and behaves as before.

- **Order.** Hub first, then opsctl.
- **D1 reads per day.** No new loop or query. With the filter the claim walks past the skipped approved jobs, so it
  reads more rows in the case it exists for: measured 95 rows with 60 repos excluded and the lane's whole approved
  backlog (20) on them, against 14 without a match (the filter is evaluated before the per-repo branch check, which
  would read 8485 on the budget seed). opsctl sends it only while a listed approved job is on a repo it does not skip,
  so it is no per-poll claim. Budget entry `POST /d/v1/queue/claim`: 300 claims a day x 99 rows, about 30k rows a
  day. A `related_repos` value that is not JSON counts as none (it cannot fail the claim).
- **Client 0.40.0.** `claim({stage, exclude_projects?, agent?, exclude_repos?})`.

## Contract v3.87: project labels

- **What.** A project carries `label`, the owner's own tag (`ongoing`, `paused`, `done`, `archived`, or a short custom
  label), separate from the system `state`. Labels never change what a state allows, and any state or project kind
  may carry one.
- **Store.** Migration 0054 adds the nullable column `projects.label` (NULL = no label).
- **Read.** `GET /projects` rows and `GET /projects/:id` carry `label` (string or null). No server-side label filter:
  the site filters the list it already loads.
- **Write (person; a device gets 403).** `PATCH /projects/:id` `{label: string | null}`, only that key. The label is
  trimmed and lowercased and must then match `^[a-z0-9][a-z0-9 -]{0,23}$`; anything else, a missing `label` or an
  extra key is 422 `bad_body`. `null` clears it. Logs one change (`kind: note`, text `label <old|none> -> <new|none>`)
  and answers the full project; 404 for an unknown id.
- **Order.** Hub before the site: an older hub answers `PATCH /projects/:id` with 404 and sends no `label` (the site
  reads it as no label).
- **D1 reads per day.** No new read path: the label rides on the existing `GET /projects` read. One write per owner
  label change (a few a day).
- **Client** 0.41.0: `setProjectLabel(id, label)`, and `label` on `ProjectSummary` and `Project`.

## Contract v3.88: web push for console replies and HELPMEEs

Two notification kinds, `console` and `helpmee`, and a nullable `link` on Notification (a website path; null for the
other kinds; migration 0055 rebuilds `notifications`, keeping every row and its `notification_items`).

- **console.** `POST /d/v1/console/finish` with outcome `done` queues one, in the finish batch and only while the turn
  is still held, from the turn's last `role = console`, `kind = text` message with non-blank text. Dedupe key
  `console:<lane>:<terminal>:<turn_id>`, so a turn queues at most one. Outcome `error` or `stopped`, or a turn
  without text, queues none.
- **helpmee.** Every HELPMEE flag that really inserts (an owner question from a device, `POST /jobs/<id>/flags`
  with kind helpmee, the auto-retry cap) queues one in the same batch, selected through the new flag's write token.
  Dedupe key `helpmee:<flag id>`. A HELPMEE while one is active, and every Steven question, queues none.
- **Push data.** The data message gains `link` when the notification has one; the other keys are unchanged. A token
  registered with platform `web` gets `webpush: {headers: {Urgency: "high", TTL: "3600"}}` and no `android` block;
  every other token gets `android: {priority: "HIGH"}` as before. The website's service worker shows `title` and
  `body` (tag `notification_id`) and opens `link` on a tap.
- **Per lane.** FCM is a third party, so a work-lane push carries no text:

  | Lane of the console or job | title | body | link |
  |---|---|---|---|
  | personal | `Personal console replied` / `Personal job needs you` | first 140 chars of the reply (markdown stripped) / of the HELPMEE reason | `/ops/voice` / `/ops/jobs/<id>` |
  | hub | `Hub console replied` / `Hub job needs you` | same as personal | same |
  | work | `Work console replied` / `Work job needs you` | empty | same |

  Who receives: `deliver` sends every notification to every registered token, with no lane filter. Only personal-lane
  devices and persons may register tokens (`personalOnly` on `/push/register`, unchanged), so every token is the
  owner's.
- **Order.** Hub first, then the website (it registers `web` tokens and handles the push in its service worker). A
  hub before v3.88 sends web tokens the android block, which a browser ignores.
- **D1 reads per day.** No new loop. A done finish reads the turn's messages back from the newest
  (index `console_messages (lane, terminal, seq)`, at most the turn's messages), then the finish batch: about 100
  turns x 50 rows (measured 42), 5k rows a day. A HELPMEE adds three guarded inserts, each a `job_flags (wtoken)`
  index lookup, with their event inserts: under 20 a day x 110 rows (measured 101), 2.2k rows a day.
  `budget/d1-budget.json` lists both (`POST /d/v1/console/finish`, `POST /v1/jobs/job-100/flags`); its
  `ci_headroom` goes from 0.73 to 0.74 for them (projection about 3.66M of the 5M D1 limit). The
  per-minute `deliver` reads one more column of `push_tokens`. New writes: one row per finished turn with text and
  per HELPMEE, under 100 a day.
- **Client 0.42.0.** `NotificationKind` gains `console` and `helpmee`; `HubNotification` gains `link`.

## Contract v3.89: a spoken line on console replies

A lane console's `text` message may carry an optional `spoken` string in its body: one or two plain sentences, no
markdown, for a voice client to read aloud instead of the full `text`.

- **Append.** `POST /d/v1/console/messages` accepts `body.spoken` on `kind: "text"` only. It must be a string, not
  blank after trim, and at most 500 chars; otherwise the batch is 422 `bad_body` and nothing is stored. The rest of
  the body check (a JSON object up to 16 KB) is unchanged. The controller caps `spoken` at 300 chars.
- **Reads.** `GET /consoles/:lane/messages` and a claim's `messages` return the stored body as before, so `spoken`
  comes back when it was sent. A message without `spoken` comes back without the key.
- **Optional.** Absent field = old behaviour: old devices and old messages are stored, returned and spoken exactly as
  before. A hub before v3.89 stores `spoken` like any other body key, without the check.
- **No migration, no client change** (`ConsoleMessage.body` is already `Record<string, unknown>`). The v3.88 push
  text is unchanged.
- **D1 reads per day.** No new route, loop or query; the append insert is unchanged.

## Contract v3.90: a job counter on project summaries, created_at on jobs

- **GET /projects.** Each row gains `jobs: { total, done }`. `total` counts every job of the project whose
  `project_role` is not `plan`: section jobs and change jobs (made on the project page or by its console). `done`
  counts those in state `done`. Cancelled, dead and failed jobs count in `total` only. GET /projects/:id is
  unchanged: its `jobs` list already carries each job's `project_role` and `state`.
- **Job reads.** A v3 job on GET /jobs (full rows, not `fields=summary`) and GET /jobs/:id gains `created_at`, so a client can
  list jobs newest created first. v1 jobs are unchanged.
- **Optional.** An older hub sends no `jobs` and no `created_at`; a client shows the `sections` count instead and
  orders by what it has. All other fields are unchanged.
- **Client 0.43.0:** `ProjectSummary.jobs?`, `Job.created_at?`.
- **D1 reads per day.** No new query: the existing per-call aggregate over the projects' jobs (the `remaining` one)
  now reads the project's closed non-plan jobs too, a few rows per project per call.

## Contract v3.91: D1 rows read per loop and per route

- **Counting.** The hub counts D1 rows read and written per cron loop (`loop:<name>`, plus `loop:guard` for the
  tick's guard read) and per HTTP route (`route:<METHOD> <path pattern>`, e.g. `route:GET /d/v1/jobs/:id`; the
  public routes are `route:POST /p/a/:id`, `route:POST /p/mcp` and `route:POST /p/github`, never with a token; an
  unmatched path, or a route past an isolate's 40 route keys, counts under `route:other`; loop keys are never folded). The counts stay in memory and flush with
  the `d1_usage` total in one batch, at most once a minute per isolate, into `d1_usage_keys (day, key, rows_read,
  rows_written, calls)` (migration 0056). The keys of a day add up to its `d1_usage` total. Key rows go after 14 days.
- **GET /admin/usage.** `d1` gains `top`: today's 15 largest keys by `rows_read`, each `{key, rows_read,
  rows_written, calls}`, largest first. Absent from an older hub. All other fields are unchanged.
- **D1 reads per day.** The flush adds one UPSERT per key that read (about 10 a minute, ~15k rows a day); `top`
  reads today's key rows (about 100) per GET /admin/usage.

## Contract v3.92: the Concierge console

The Concierge has a console of its own, above the three lanes. `concierge` is a console key only: `lane` on jobs,
devices, tasks, projects and usage keeps its three values.

- **Console.** GET /consoles/concierge and every other /consoles/:lane route take the key `concierge`; its rows and
  messages carry `lane: "concierge"`. Migration 0059 widens the console tables' lane CHECK and seeds its terminal 1.
- **Who may message it.** POST /consoles/concierge/messages takes the verified owner only: a person token whose
  email is in `OWNER_EMAILS`, or the owner JWT the planner forwards (`X-Owner-Access-Jwt`, from a client in
  `OWNER_FORWARD_CLIENT_IDS`). The owner fallback for a service token with no JWT does not count: 403 `not_owner`.
  The stored body carries `owner` (that email).
- **Device.** Only a hub-lane device runs it. GET /console/pending gives such a device `concierge: [...]`, shaped like
  `terminals`; other devices get no such key. POST /console/claim takes `console: "concierge"` (403 `wrong_lane` off the
  hub lane; any other value 422). Append, state, renew, finish and archive then work with the turn's token as before.
  The turn is not a lane console's: /console/jobs and /console/projects answer it 401 `bad_turn_token`.
- **Acting in a lane.** `/d/v1/concierge/lanes/:lane/...` needs the live concierge turn's `X-Console-Token` (401
  `bad_turn_token`; 409 `bad_state` once it is stopping) and a turn an owner message started (403 `not_owner`). The
  request then acts as `concierge` in that one lane: a job of another lane is 403 `wrong_lane`.

| Command | Route under /d/v1/concierge/lanes/:lane | Body or query |
|---|---|---|
| `list` | GET /jobs | the GET /jobs filters |
| `show` | GET /jobs/:id | |
| `create` | POST /jobs | a job input; `drive`, `start_at`, `after` and `repeat` are 422 |
| `submit` | POST /jobs/:id/submit | |
| `answer` | POST /jobs/:id/questions/:qid/answer | `{answer}` |
| `approve` | POST /jobs/:id/approve | `{note?}` |
| `reject` | POST /jobs/:id/reject | `{note}` |
| `retry` | POST /jobs/:id/retry | |
| `cancel` | POST /jobs/:id/cancel | `{note?}` |
| `relay` | POST /console/messages | `{text}` |
| `read` | GET /console | `?after=<seq>` (required) |

- **Not possible.** Merging, infra approval, drives, flags, projects, schedules, settings, `hub_repos`, devices, and
  stopping, resetting or closing a lane console have no concierge route.
- **Log.** Every write above adds one `concierge.action` event in its own D1 batch: actor `concierge`, subject the job
  id (a relay: `console:<lane>`), data `{lane, command, job_id, turn_id, owner}`. A write that changes nothing logs
  nothing; reads are not logged.
- **Relay.** The message goes to terminal 1 as an owner message with body `{text, via: "concierge", actor: "concierge"}`.
  A lane turn that holds one is claimed with `kind: "owner"` but stored as an event turn, so its token gets 403 on the
  owner-only calls (drive, allow-merge, infra-approve). GET /console returns the console view plus `messages`: its text
  and error messages after the seq, at most 200, oldest first.
- **Push.** A done concierge turn sends a push titled "Concierge replied" with no body, linking to
  `/ops/work-mode/concierge`.
- **Order.** Hub, then controller, then planner. A hub before v3.92 answers 404 or 422 to the new calls.
- **Client 0.46.0.** Person: `postConciergeMessage`, `conciergeConsole`, `conciergeMessages`. Device:
  `consoleClaim({console: "concierge"})`, `conciergeLane(token, lane)`, `ConsolePending.concierge?`.
- **D1 reads per day.** About 20k more, in `budget/d1-budget.json`: the concierge row on the hub listener's pending poll
  (about 9k), the planner's poll while a concierge turn runs (about 5k) and the relay's wait (about 4k). The bounds stay under the
  current `ci_headroom`.

## Contract v3.93: the device lane on the pc-agents sync

- **GET /d/v1/pc-agents/sync** (full and `?agent=`) answers `{lane, agents, run_requests}`. `lane` is the calling
  device's registered lane (`personal`, `work` or `hub`), read from the device row the signature check already loads.
- **The PC.** `ops-pc sync` writes a valid `lane` to its config.json; Canvas and email (timers, sign-ins, health,
  connections, commands) run only when it is `personal`. An answer without `lane` (an older hub) leaves config.json
  as it is.
- **Optional.** No client change; every other field is unchanged.
- **D1 reads per day.** None added: the lane comes from the caller, no new query.

## Contract v3.94: a note on a flagged job no device holds (786b1840)

- **Rule.** `POST /queue/:id/progress` also accepts a device of the job's lane that does not hold the job when the v3
  job has an active stalled or devops flag (not question, helpmee or usage) and no live lease. A live lease is state
  claimed, questions, running, qualifying or building with `lease_expires_at` in the future, so a review, approved,
  done, failed or dead job is unheld. The body is `text` and optionally `issue_url`; any other field, no such flag or
  a live lease stays 409 lease_lost. Another lane stays 403 wrong_lane.
- **Effect.** It appends the entry (actor `device:<id>`) and a `job.progress` event. The job's state, lease, holder,
  fields, `updated_at` and `last_activity_at` do not move (`updated_since` still lists it, by the entry's time).
- **Order.** Post the note before clearing the flag: once no stalled or devops flag is active the note is refused.
- **D1 reads per day.** The write runs only when a progress post would otherwise be refused: a few rows, a few times a
  day. The holder's path is unchanged.

## Contract v3.95: closed jobs by completion date

- **`jobs.closed_at`** (migration 0060): set when a job is completed (by its device, by its merged PR, or a plan job by
  the start of its project) or cancelled. It moves only when a cancelled job's PR merges later: the job is then done, at
  that time. Older jobs take their latest `job.done` or `job.cancelled` event's time; a job without that event keeps null. The job shape of the other routes is unchanged.
- **GET /jobs/closed** (both bases, read-only) answers `{jobs, next_cursor}`: `done` jobs by `closed_at`, then id, both
  descending, jobs without a date last. `next_cursor` is null on the last page. Any other param is 422 `bad_body`.

  | Param | Meaning |
  |---|---|
  | lane | `personal`, `work` or `hub`. Required for a person; a device reads its own lane and gets 403 `wrong_lane` for another |
  | since | ISO 8601 time with a zone: only jobs closed at or after it, so no undated ones |
  | cancelled | `1` adds cancelled jobs. Failed and dead jobs are listed only with `failed=1` (v3.99) |
  | limit | 1 to 200, default 100 |
  | cursor | `next_cursor` of the previous page |

  Each job: `id`, `lane`, `repo`, `related_repos`, `title`, `state` (`done` or `cancelled`), `pr_url`, `pr_urls`,
  `project_id`, `project_role`, `auditor`, `agent`, `created_at`, `closed_at`.
- **Client 0.45.0:** `closedJobs(filter)`, `ClosedJob`, `ClosedJobFilter`.
- **D1 reads per day.** About 60,000 (at most 5 pages of 201 rows on about 60 Board page loads), through the
  `jobs_closed` index, plus about 60,000 for the same page's `GET /jobs?open=1`.

## Contract v3.96: only the owner answers an art-direction question

- **Rule.** `POST /d/v1/questions/:id/answer` from a device is 403 `forbidden` for an open owner question whose text
  starts with `ART DIRECTION (` or `HELPMEE (art direction`. This holds in every job state and overrides v3.11, v3.13
  and v3.17. An already answered one stays 422. Person, website, MCP and lane console routes are unchanged.
- **Question text.** The website shows one card per option, 2 to 5, letters in order, image lines in the same order:

  ```
  ART DIRECTION (round 1): <one-line question>
  A: <note>
  B: <note>
  [image:<id of A>]
  [image:<id of B>]
  ```
- **Notification.** The body of a `helpmee` notification leaves out the `[image:<id>]` lines at the end of the reason.
- **D1 reads per day.** None added: the answer route already reads the question's row.

## Contract v3.97: the Taskmaster's checks

A finished job gets a check: the Taskmaster tests it end to end and the hub stores the result. A job stays `done`;
"checked" is a record beside it.

**The queue** (`loop:checks`, every 5 minutes). A check is `waiting`, `checking` or `settled`; a job has at most one that
is not settled. Its `trigger`: `done` (the job finished), `fix_done` (every fix job of its last check ended), `todo_ticked`
(the owner did a step), `backlog` (once: at most 20 jobs per lane finished in the 7 days before migration 0061). No check:
jobs of a managed project when they finish (v3.116), auditor jobs, project plan jobs, update notices, cancelled jobs, v1 jobs, jobs without a stored handoff, and fix jobs a
check filed. The waiting check of a job that is cancelled settles as `cannot_verify`. Setting `taskmaster_daily` (0..200, default 24) caps the runs per lane and UTC day; 0 turns them off.

| Route | Who | Rule |
|---|---|---|
| POST /checks/claim `{idle}` | device | 200 the check with its one-time `token`, or 204: none ready, one is running in the lane, or the day's runs are used. Order: `fix_done`, `todo_ticked`, `done`, `backlog`; per trigger the one ready longest. `idle: false` gives only a check queued 6 hours ago or more. The lease is 90 minutes |
| POST /checks/:id/release `{token, reason, failed?}` | holder | The job is not ready to test: waiting again, not before 1 hour, no try or run counted. `failed: true`: the run ended without a result; the second time it settles as `cannot_verify` (an expired lease does the same) |
| POST /checks/:id/result `{token, outcome, reason?, versions, items, cleaned_up}` | holder | Settles the check. 422 `refused_outcome` names what is missing |
| POST /checks/:id/fix `{token, fingerprint, title, evidence, fix_wanted, repo, related_repos?, existing_job_id?}` | holder | 201 `{linked: false, job}`: a new `qualifying` job in the checked job's lane, with the texts as fenced data. 200 `{linked: true, job}`: the open job with the same fingerprint, or `existing_job_id`. At most 3 new jobs per check (409). Once 2 earlier checks of the job have fix jobs, new or linked, every further problem, also one with `existing_job_id`: 201 `{linked: false, todo}`, one owner to-do |
| GET /checks `?lane=&state=` | both | `{checks}` with `job_title`, at most 100 per lane and state: `waiting` longest waiting first, the others newest first |
| GET /jobs/:id/check | both | `{job_id, checked, current, history, fixes, todos}` |
| POST /jobs/:id/owner-todos `{fingerprint, title, steps, blocks}` | device | 201, or 200 with the stored one for a known fingerprint; one marked `done` opens again with the new text, a dismissed one stays dismissed. A fix job's to-do is stored on the job it fixes |
| GET /owner-todos `?lane=&state=` | both | `{todos}` with `job_title`; state `open`, `done` or `dismissed` |
| POST /owner-todos/:id/done | person | Queues a fresh check of the finished job. Also from `dismissed` |
| POST /owner-todos/:id/dismiss | person | The job's last result becomes `cannot_verify` with that reason |

- **Outcomes.** `confirmed`, `problems` (needs a fix job of this check), `waits_owner` (needs an open to-do),
  `cannot_verify` (needs a `reason`).
- **`items`** (at most 30): `{title, kind: e2e|check, status: pass|fail|skip, where: live|copy, proof?}`; `proof` has the
  format of a finding's proof (v3.82). **`versions`**: `{"owner/name": "<commit>"}`, the tested commit per repo.
- **`confirmed` is refused** unless every item passed with evidence (more than failing commands), one item is `e2e`, each
  repo with a PR of the job (else its primary repo) has a version, `cleaned_up` is true, every PR of the job is known
  merged or closed, no fix job is open, every to-do is done, and the job is still in the same finish.
- **`checked`** is true only while the last check is `confirmed`, the job is `done` in that same finish (`closed_at`), and
  each of its to-dos is done.
- **The token** is stored hashed and never shown again. A missing or wrong token is 403; an ended check or lease is 409.
  Consoles and console turns are 403, another lane is 403 `wrong_lane`. Any process on a registered device could claim a
  check: the token guards against mistakes, not against a hostile process on that device.
- **Client 0.47.0:** `claimCheck`, `releaseCheck`, `settleCheck`, `fixCheck`, `addOwnerTodo`, `listChecks`, `jobCheck`,
  `listOwnerTodos`, `completeOwnerTodo`, `dismissOwnerTodo`.
- **D1 reads per day.** The loop about 8,100, the claims about 37,000 and the other routes together about 10,300; each
  route's runs and rows are in `docs/d1-reads.md`. `GET /checks` and `GET /owner-todos` read 2 rows per item, so at most
  about 1,200 and 1,800 for a person without a filter: a page that polls one budgets it first.

## Contract v3.98: a job with several PRs is done when all are settled

- **The job's PRs** are `pr_url`, `pr_urls` and its `job_prs` rows together. A PR is **settled** when its row is
  `merged`, or dropped with a reason (`job_prs.dropped_at`, `dropped_reason`). A PR closed on GitHub without a drop is
  not settled; one reopened on GitHub loses its drop. v3 jobs only.
- **Webhook (v2.10).** A merge ends the job only when no PR of it is left unsettled. A `building` job with
  `related_repos` is never ended by the webhook: its Builder may not have reported every PR yet.
- **POST /queue/:id/complete** takes optional `merged_prs` (at most 10 PR urls the holder saw merged on GitHub; their
  rows become merged). `done` for a job with two or more PRs, one unsettled, is 409 `prs_open`; the detail names the
  PRs, and the job and its lease do not change. With one PR or none it completes as before.
- **POST /jobs/:id/prs/settle** (device of the lane, person) `{url, state: "merged" | "dropped", reason}`: `reason` (at
  most 2,000 chars) is required for a drop. A url that is not one of the job's PRs, or a PR record of another
  lane, is 404. An already settled PR stays as it is. The last one settled ends a `review` job nobody holds. Writes a `pr.settled` event on the job (`{url, settled, reason}`). Returns the Job.
- **POST /jobs/:id/reopen** (device of the lane) `{reason, open_prs}`: `open_prs` names 1 to 10 unsettled PRs of the
  job that are open on GitHub. From `done`, or from `review` by the device that holds it. The job goes to `approved`
  with no holder, `closed_at` null, `jobs.reopens` one up and its stalled, devops and usage flags cleared (event
  `job.reopened`, and a progress entry). After 2 reopens, or when its project is not active, it goes to `review` with no
  holder and a `devops` flag instead. 409 `bad_state` when the job has a `reopen_hold`, was never approved (a plan job
  closed by its project's start) or was rejected since, a PR is not unsettled, or
  another open job of the lane has one of the PRs or names it or this job in its prompt or handoff. One guarded
  UPDATE: of two devices one wins.
- **GET /prs?unfinished=1** (device, person; `lane` as before): `[{url, job_id, job_title, repo, lane, opened_at, state,
  job_done_at}]`, at most 20 unsettled PRs of done jobs without a `reopen_hold` (nor a plan job never approved), newest first,
  from the lane's 50 newest unsettled ones. The listener checks each on GitHub and settles it or reopens the job. Another value is 422.
- **POST /jobs/:id/flags** on a `done` job is 409 `job_done`: reopen the job first. Except `helpmee` on a project's plan job, which is done once the project starts.
- **The Taskmaster (v3.97).** A dropped PR no longer counts for `confirmed`: it needs neither a tested version of its
  repo nor to be closed.
- **Migration 0066:** `job_prs.dropped_at`, `dropped_reason`; `jobs.reopens`, `reopen_hold` (set on 79d05d29, finished
  by job 9531b3d0); indexes `job_prs_job` and `job_prs_unsettled`.
- **Client 0.50.0:** `unfinishedPrs`, `settlePr`, `reopenJob`, `merged_prs` on `complete`; types `UnfinishedPr`,
  `SettlePrInput`, `ReopenInput`.
- **D1 reads per day.** The safety net: 3 listeners x 144 passes, each at most the lane's 50 newest unsettled PRs
  and their jobs, through `job_prs_unsettled` (at most 71,280 rows a day). Reopen and settle: a few a day (`docs/d1-reads.md`).

## Contract v3.99: one project's ended jobs

- **GET /jobs/closed** takes two more optional params; without them it answers as before:

  | Param | Meaning |
  |---|---|
  | group | Only the jobs of one group of the lane: a project id; a repo (`owner/name`), meaning its jobs outside a project; or `none`, the jobs with neither. At most 200 characters. A group without jobs gives an empty page |
  | failed | `1` adds the group's `failed` and `dead` jobs. Without `group` it is 422 `bad_body` |

  Order, paging, `since` and `cancelled` work as in v3.95. A job's `state` is `done`, `cancelled`, `failed` or `dead`.
- **`jobs.closed_at`** (migration 0065) is also set when a job goes `dead`, by a failed completion or an expired lease on
  its last attempt, and a retry clears it. Older `dead` and `failed` jobs take their latest `job.failed` or
  `job.lease_expired` event's time; a job without one keeps null.
- **Client 0.49.0:** `group` and `failed` on `ClosedJobFilter`, the wider `state` on `ClosedJob`.
- **D1 reads per day.** About 60 timeline opens, usually one page of at most 201 rows through the index
  `jobs_group_closed`: about 12,000. Never polled.

## Contract v3.100: ui-builder and ui-forge are removed
- **Agents.** Nine Builder agents are left: `ops-builder`, `local-builder`, `agent-researcher`, `agent-maker`, `ui-tokens`,
  `ui-components`, `ui-layout`, `ui-state`, `ui-qa`. Every body that names an agent (qualify, `requested_agent`, claim,
  fix jobs) answers 422 `bad_body` to `ui-builder` and `ui-forge`; approve refuses a job on one until it is qualified again.
- **GET /agents** keeps its shape: `{ agents: [the nine, in order], deprecated: [] }`.
- **Old jobs** that name them read as before.
- **Migration 0067** runs once. `awaiting_approval` and `approved` jobs on a removed agent go to `qualifying` with `agent`
  null, no lease, attempts 0 and a `decision_note`; the owner approves the new handoff. Jobs not yet building lose a removed
  `requested_agent`. Building, review and ended jobs are not touched.
- **Retry, lapsed lease and reopen.** A job on a removed agent that is retried, or whose lease expires while building, goes
  to `qualifying` (not `approved`), without its removed `requested_agent`; with an open owner question a lapsed one goes to
  `needs_answers` until it is answered. A reopened one stays in `review` with a devops flag: no Builder can take it.
- **D1 reads per day.** No new query.
- **Client.** No release: the `Agent` type keeps both names, so old jobs still type.

## Contract v3.101: steps and Done-when items proven after the merge

- **`jobs.after_merge`** (migration 0068): a JSON list of proof step keys, `"3"` (step 3) or `"done:2"` (the second
  Done-when item), default `[]`. Job reads return it on v3 jobs. The handoff text is never edited.
- **POST /queue/:id/qualify** takes optional `after_merge` (at most 100 different keys, `1`..`999` or
  `done:1`..`done:999`, else 422). Without it the list becomes `[]`. A `local-builder` job has no merge: 422 for a
  list that is not empty.
- **An item is proven** by one job proof (v3.78) with its key: `exit_code` 0, or no exit code and a `screenshot`,
  `file` or `commit` link. A `test-red` or `rerun` proof never counts. No sha is compared.
- **`done` waits.** While an item is unproven, the merge webhook and `prs/settle` record the PR as merged and leave the
  job in its state with its holder, and `POST /queue/:id/complete` with `done` is 409 `after_merge_open`; the detail
  names the open items. An open PR of a multi-PR job is reported first (`prs_open`). With every item proven,
  `complete` ends the job; on a job nobody holds, settling a PR again does. A job whose PRs were all dropped ends
  without them: nothing shipped.
- **POST /jobs/:id/after-merge** (person) and **POST /console/jobs/:id/after-merge** (owner turn) `{items, reason}`
  replace the list on an `approved`, `building` or `review` job; `[]` clears it. `reason` (at most 2,000 characters) is
  required, 422 without it. A console `event` turn or a device is 403 `forbidden`; another state or a `local-builder`
  job is 409 `bad_state`. Writes a `job.after_merge` event (`{state, attempts, after_merge, reason}`) and a progress
  entry with who and why. Returns the Job.
- **Client 0.51.0:** `Job.after_merge`, `after_merge` on `QualifyInput`, `setAfterMerge`, type `AfterMergeInput`.
- **D1 reads per day.** About 350 rows for the two after-merge routes: 5 calls a day each, 33 rows for a person and 37
  for a console (`budget/d1-budget.json`). Else only a job with a non-empty list reads more: its proofs (at most 300 rows
  through `job_proofs_job`) for each item, once per merge, settle or complete. A few jobs a day. While such a
  job is merged with an open item, opsctl's listener also reads `GET /jobs/:id/proofs`: only when the job changed or the
  last read failed, 1 to 10 minutes apart: about 9 in the first hour, then 6 an hour, at most 148 a day per job, and up
  to 4 more per Builder exit (301 rows each). The route's 400 runs a day in the budget file cover a few such jobs of
  about 2 hours (60 reads), or one that changes all day.

## Contract v3.102: a local job ends as not achieved

- **POST /queue/:id/complete** also takes `{result: "not_achieved", note, question_id}` and no other field. `note` (the
  reason) and `question_id` are required, else 422. For a local job whose steps cannot run; it never counts as a pass.
- **The job** must be a `local-builder` job in `building` held by the caller, else 409 `bad_state`; an expired lease is
  409 `lease_lost` as before.
- **The question** must be one of this job with audience `steven`, a text that starts with `NOT ACHIEVED:` and an answer
  that starts with `APPROVED`, asked after the job's last `job.not_achieved` event, so a retried job needs a new
  approval. Else 409 `not_approved`, and the job stays `building`.
- **It stores** state `failed`, the note `not achieved: <reason>` and `closed_at`, with no holder and no lease. Open
  questions close, `attempts` stays, and a `job.not_achieved` event (`{state, attempts}`) is written. The job is not
  claimable; a person's or the console's retry (v3.48) starts it again.
- **Client 0.52.0:** `complete` also takes the type `NotAchievedInput`.
- **D1 reads per day.** One question by id and the `job.not_achieved` events since it was asked, through
  `events_type_at`: about 3 rows per call, a few calls a day.

## Contract v3.103: managed projects, job priority and standing boards

The data model of AI-managed projects. Board reads, moving a job or changing its priority, and the project field
`limits` come in later versions.

**Projects**

- **Fields.** `mode` is `classic` (the default, and every project made before) or `managed`. `goal` is text or null.
  GET /projects, GET /projects/:id and every route that returns a project carry both.
- **POST /projects** takes optional `mode` and `goal` (trimmed, not blank, at most 4000 characters), else 422. A
  `workspace` starts at once, so `managed` with it is 422. The hub-improver's proposal (v3.65) is always classic.
- **PATCH /projects/:id** takes `label` (v3.87), `goal` or `mode`, at least one. A person sets `goal` in any state and
  `mode` only while the project is `planning` (else 409 `bad_state`). A device of the lane sets only `goal`, only while
  `planning` (else 403 `forbidden`). A set goal is replaced, never cleared. Each change is logged.
- **POST /projects/:id/state** to `active` on a managed project without a goal is 409 `bad_state`; the detail names the
  goal. Classic projects start, run and finish as before.

**Jobs**

- **Fields.** `priority` is 0 (most urgent) to 3. `board_id` is the one board the job is on: its project's id, else the
  id of a standing board. Full v3 jobs, summaries and the `dry_run` preview of POST /admin/findings/:id/fix carry them;
  a v1 job keeps its v1 shape.
- **POST /jobs** and **POST /projects/:id/jobs** take an optional integer `priority` from 0 to 3, else 422. It wins over
  the default:

| Job | Default priority |
|---|---|
| Kit-fault report from Devops (v3.53) | 0 |
| Taskmaster fix (v3.97); fix of an auditor finding (v3.42) | 1 |
| Everything else, every project job included | 2 |
| Audit run or audit test; fix of a finding by `agent-improver` or `hub-improver` | 3 |

- **Standing boards**, table `standing_boards (id, lane, name)`:

| Id | Lane | Name | Jobs without a project |
|---|---|---|---|
| `hub-fixes` | hub | Hub fixes | Priority 0 and 1 |
| `agent-improvement` | hub | Agent improvement | Priority 3 |
| `general-hub` | hub | General | Priority 2 |
| `general-personal`, `general-work` | personal, work | General | All of that lane |

- **Storage.** Migration 0069. `jobs.standing_board` is null exactly when `project_id` is set. The migration places every
  existing job by the same rule and leaves `updated_at` alone.
- **POST /queue/claim** offers the waiting job with the lowest `priority` number, then the oldest, for every stage. The
  filters are unchanged. `GET /jobs` keeps its `created_at` order.
- **Client 0.53.0:** `patchProject`, `mode` and `goal` on `ProjectInput`, `Project` and `ProjectSummary`, `priority` on
  `JobInput` and `ProjectJobInput`, `priority` and `board_id` on `Job` and `JobSummary`.
- **D1 reads per day.** No new query. The claim keeps its 300 runs a day and its bound of 99 rows (about 30k rows a day),
  through the partial index `jobs_waiting`, which costs one more index write when a job enters or leaves a waiting state.

## Contract v3.104: boards

Reads of one Kanban board and of every board, and two changes to a job. A board is a project's (its id is the project's
id) or a standing one (v3.103). No existing route or field changes.

**GET /boards/:id** (person, device of the board's lane)

- 404 for an unknown board, 403 `wrong_lane` for a device of another lane. It takes no query keys (422).
- `{ board, jobs }`. `board` is `{ id, lane, kind, name, mode, goal, state }`; `kind` is `project` or `standing`, and
  `mode`, `goal` and `state` are null on a standing board.
- `jobs` maps each read state to its jobs; a state without jobs is absent. A job is the summary shape (`fields=summary`)
  plus `created_at`, `state_since`, `pr_urls` and `project_role`.
- Open jobs are ordered by `priority`, then `created_at`. Closed ones are limited to the newest 20 `done` and the newest
  20 `failed`, `dead` and `cancelled` together, newest first.
- `state_since` is when the job entered its stored state. For jobs older than migration 0070 it starts as `updated_at`.

**GET /boards** (person: every lane, or `?lane=`; device: its own lane, another is 403 `wrong_lane`)

An array of every standing board and every project that is not `archived`. Each has the `board` fields above and:

- `progress`: `{ open, running, done, total }`. `running` counts the states `claimed`, `questions`, `running` and
  `building`.
  - Project: its jobs except plan jobs, as GET /projects counts them, so a failed job that was not cancelled is open. It
    adds `sections: { done, total }`; a skipped section is in `total` only.
  - Standing board: `done` counts the last 7 days, `open` leaves out failed and dead jobs, and `total` is `open` + `done`.
- `needs_owner`: `{ questions, helpmee, approvals, items }`: open questions with audience `owner`, active `helpmee` flags
  (also on closed and plan jobs) and jobs in `awaiting_approval`. `items` lists the oldest 10 as
  `{ job_id, title, kind }`, `kind` being `question`, `helpmee` or `approval`.
- `pm`: `{ at, actor, text }`, the project's latest change log entry whose text starts with `manager:`, else null. Always
  null on a standing board.

**POST /jobs/:id/priority** `{ priority }` and **POST /jobs/:id/board** `{ board_id }` return the job (v3).

| Caller | May change |
|---|---|
| Person | Any job |
| Lane console, `/console/jobs/:id/priority` and `/board` | Any job of its lane, in an owner turn (else 403 `forbidden`). A project console sets the priority of its own project's jobs and moves none (403 `wrong_project`) |
| Device | Jobs of its lane on a standing board or in a `managed` project; for a move the target too (else 403 `forbidden`) |

- **The same value or board** is 200 and writes nothing.
- **Closed jobs.** The priority of a done, failed or cancelled job, and the board of one of these or a dead job, is 409
  `bad_state`.
- **Moves.** A board of another lane is 403 `wrong_lane`. 409 `bad_state`: a `plan` or `section` job, into or out of a
  `workspace` project, into a `done` or `archived` project. A device cannot move an AUTO job that is
  not approved yet (`draft`, `qualifying`, `needs_answers`, `awaiting_approval`) into an AUTO project (403 `forbidden`).
- **On a project** the job gets `project_role: "change"`; on a standing board it has no project. State, holder, lease and
  idempotency key stay, so a running job runs on and a project's daily cap on `pm:` jobs (v3.68) still counts a job where
  it was created.
- **Records.** Event `job.priority` or `job.moved`, a job log entry with the old value, the new value and the actor, and
  a `job` change on each project involved. A job that changed since it was read is 409 `bad_state`.
- **Migration 0070.** `jobs.state_since` with the trigger `jobs_state_since`, five indexes, and a second run of 0069's
  board rule for jobs created between the two. A later rebuild of `jobs` must create the trigger again.
- **Client 0.54.0:** `listBoards`, `getBoard`, `setJobPriority`, `moveJob`, the last two also on `consoleTurn`; types
  `Board`, `BoardInfo`, `BoardJob`, `BoardOverview`.
- **D1 reads per day** (bounds in `budget/d1-budget.json`): GET /boards 960 x 520, a project's board 960 x 60, a standing
  board 960 x 75, priority 20 x 60, board 10 x 80, about 631k rows. Room came from reading the runs of GET /runs/summary
  once instead of five times and from an index for the order of GET /jobs.

## Contract v3.105: Claude sign-in from the site

- **Decision.** An expired `claude_login` stopped every agent of a device until somebody opened a shell on it. The owner
  asked to sign in from the site (2026-12-26). This changes v3.66 ("the hub and opsctl never run a login") for the Claude
  login only: the device runs `claude auth login`, the hub passes its link to the owner and the owner's one-time code
  back. The PKCE verifier and the tokens never leave the device, so the hub still stores no credential.
- **Person routes.** POST /claude-logins `{device}` (a device id whose opsctl reported a `claude_login`, else 404) queues
  a `claude_login` command and returns the sign-in; an active one is returned as it is; 409 `busy` while another command
  is active on the device. GET /claude-logins/:id. POST /claude-logins/:id/code `{code}`, once, while `open` (else 409
  `bad_state`). POST /claude-logins/:id/cancel.
- **Shape.** `{id, device_id, device_name, state, url, created_at, result}`; `state` is `waiting` (no link yet), `open`
  (`url` is set), `checking` (the code was sent) or `done` (`result: {ok, note}`). The code is never returned.
- **Device routes** (own sign-in only, else 403; 409 `bad_state` once it is over, which stops the device's login).
  POST /claude-logins/:id/url `{url}`: an https `/oauth/authorize` link on claude.ai, claude.com, platform.claude.com or
  console.anthropic.com, else 422. POST /claude-logins/:id/take-code gives `{code}` (null until sent) and deletes it.
  POST /claude-logins/:id/result `{ok, note}`; the note is scrubbed as `last_error` is.
- **Time limit.** A sign-in pending or running for 15 minutes is done with `ok: false`, as a connections re-test.
- **Storage.** Migration 0071 adds `claude_logins` (one row per device) and the `claude_login` command kind. An older
  opsctl ignores the command, so it times out.
- **D1 reads per day.** No new loop: the device gets the command on its usual claim. A sign-in reads by primary key,
  every 3 s from the device and from the site while it is open.
- **Client 0.55.0:** `startClaudeLogin`, `claudeLogin`, `sendClaudeLoginCode`, `cancelClaudeLogin`; type `ClaudeLogin`.

## Contract v3.106: a merged job ends with items not met

- **Decision.** A merged job whose after-merge item could never be proven (v3.101) stayed in `review` or was cancelled,
  which reads as failed. The owner may now accept it as it is. `done` stays closed to every agent while an item is open.
- **POST /jobs/:id/close-unmet** (person) and **POST /console/jobs/:id/close-unmet** (owner turn)
  `{items, reason, follow_up?}`. `items` is exactly the job's open after-merge items, in any order; `reason` has at most
  2,000 characters; `follow_up` is the id of another job, of any lane. Returns the Job.
- **What it writes**, in one batch: state `done` with `closed_at`, no holder or lease, open questions closed, `not_met`
  `{items, reason, follow_up, by, at}` (`follow_up` null without one), the note
  `done; not met: <items>[; follow-up <id>]: <reason>`, a `job.done` event and a progress entry with who and why.
  `after_merge` stays, and no proof is written, so the items never read as proven.
- **Refusals** change nothing. 403 `forbidden`: a device or a console `event` turn. 422: no items, a bad key, no reason,
  an unknown or own `follow_up`. 409 `bad_state`: not a `review` job, a `local-builder` job, a PR neither merged nor
  dropped (the detail names it), no merged PR, or other items than the open ones (the detail lists those).
- **A later run.** A job that is reopened starts with `not_met` null; its log keeps the entry.
- **Storage.** Migration 0072 adds `jobs.not_met` (JSON text, null for every old job).
- **Client 0.56.0:** `closeUnmet`, also on `consoleTurn`; `Job.not_met`; types `CloseUnmetInput`, `NotMet`.
- **D1 reads per day.** No loop: the owner calls it a few times a week, about 80 rows each
  (`budget/d1-budget.json`).

## Contract v3.107: sign in to a lane's MCP server from the site

- **Decision.** The owner wants no yes per MCP server, only a simple way to sign in to one on the site (2026-12-27).
  opsctl attaches a server to one lane; this version adds its sign-in, as v3.105 did for Claude.
- **Start.** POST /claude-logins `{device, connection}`: `connection` is an `mcp_server` row that device's opsctl
  reported, else 404. It queues an `mcp_login` command; the claimed command carries `connection`. An active sign-in to
  the same server is returned as it is; another active command, a Claude sign-in too, gives 409 `busy`.
- **Same routes and states as v3.105** from there on, with two other checks. The device's link is any https URL without
  credentials or port, so the site shows the owner its host. The code is the whole address the browser ends on:
  `http://localhost` or `http://127.0.0.1` with a port and a `code` parameter, printable ASCII, at most 4,000
  characters. It is given to the device once, deleted then, and never returned or logged. The PKCE verifier and the
  tokens stay on the device.
- **Shape.** The sign-in gains `connection`: the server's name, null for a Claude sign-in.
- **Fix step.** opsctl marks a lane's server in `detail`: `lane login: <host>`, `lane key: <host>` or
  `lane open: <host>`. Its fix is to sign in on the Connections page, to run `opsctl connections key <name>` on the
  device, or to re-test. Any other `mcp_server` keeps the v3.66 step.
- **The ask clears itself.** When a report turns an `mcp_server` row `connected`, the hub clears the open `helpmee` flags
  of that lane's jobs whose reason starts with `connection <name>:`, as actor `hub`, with a `flag.cleared` event. No other
  helpmee is cleared this way (v3.85 holds).
- **Storage.** Migration 0073 adds `claude_logins.connection` and the `mcp_login` command kind.
- **D1 reads per day.** No new loop: a sign-in polls by primary key only while it is open. The flags are read only by a
  report in which a server turns connected, a few a week.
- **Client 0.57.0:** `startMcpLogin`; `ClaudeLogin.connection`.

## Contract v3.108: project limits

What the project manager (PM) of a managed project may do without asking the owner. The hub stores the list and guards who
changes it; opsctl checks it before each PM action and turns an action above it into one HELPMEE.

- **The list** is `{"rules": {<key>: "allow" | "ask"}, "notes": [<text>]}`. Both parts are optional, at least one is given.
  At most 10 notes of 1 to 200 characters, for rules code cannot check. An unknown key or value is 422 `bad_body`.
- **Keys.** A key missing from the list has its default:

| Default | Keys |
|---|---|
| `ask` | `money`, `delete_data`, `secrets`, `publish`, `goal`, `other_lane` |
| `allow` | `answer`, `approve`, `priority`, `retry`, `restart`, `new_job`, `sections`, `doc`, `search_limit`, `clear_flag` |

- **Reads.** GET /projects/:id and every route that returns a full project carry `limits` (`{version, rules, notes}`, the list
  in force) and `limits_draft` (`{rules, notes}`, the planner's proposal). Both are null on every old project; null `limits`
  means the defaults. GET /projects does not carry them.
- **PATCH /projects/:id** takes `limits`, on a managed project only (else 409 `bad_state`):
  - A device writes `limits_draft`, only while the project is `planning` (else 403 `forbidden`). `limits` does not change.
  - The owner writes `limits` in any state: the version goes up by 1 and the draft is cleared.
  - Another person or service token is 403.
- **POST /projects/:id/state** to `active`, from any state, on a managed project with a draft approves it: the draft becomes
  `limits`, version + 1, in the same write as the state. Only the owner does this; anyone else gets 403, naming the limits.
  A draft that changed since the hub read the project is 409 `bad_state`. Without a draft the start works as before.
- **The owner** here is an `OWNER_EMAILS` email in a verified token, or the site's own client in `OWNER_SITE_CLIENT_IDS`, with
  or without a forwarded owner token. Being a person is not enough: other service tokens are persons too.
- **Log.** Each change is one entry of kind `scope`: `limits draft set: ...` or `limits version <n> set: ...`.
- **Context files.** The planner writes the list in its own words. No text of a lane's context files is sent to the hub.
- **Storage.** Migration 0074 adds `projects.limits` and `projects.limits_draft` (JSON text, null for every old project).
- **Client 0.58.0:** `limits` on `ProjectPatch`; `limits` and `limits_draft` on `Project`; types `LimitKey`, `ProjectLimitsList`.
- **D1 reads per day.** No new query: two columns on project rows already read and written. A refused state change reads its
  project row once more.

## Contract v3.109: the project manager's boards

What the project manager (PM) agent of a managed project or a standing board needs from the hub. opsctl starts it on an
event and checks every action against the project's limits (v3.108) first; the hub guards what only the owner may do.

- **Entries.** `{seq, board_id, kind, job_id, text, actor, created_at, read_at}`. `kind` is `log` (what a manager did and
  why) or `message` (from the owner). Entries are never changed, except that a message gets its `read_at`.
- **POST /boards/:id/log** `{text, job_id?}`, a lane device: 201 with the entry. Standing boards only; a project is 409
  `bad_state`, its manager logs in the project's changes. `job_id` is a job of the board (else 422). At most 4000 characters.
- **POST /boards/:id/messages** `{text}`: 201 with the entry. Only the owner, as in v3.108: a device, another person and a
  service token are 403. A classic or archived project is 409. At most 10,000 characters.
- **GET /boards/messages**, a lane device: its lane's unread messages, oldest first.
- **POST /boards/messages/:seq/read**, a lane device: sets `read_at` and returns the entry; a second call changes nothing.
  opsctl marks a message read only after the manager's run started.
- **Board reads.** GET /boards/:id adds `log`, the newest 20 entries of both kinds, newest first. GET /boards gives a
  standing board's `pm` too: its newest `log` entry that starts with `manager:`.
- **Approval.** A lane device approves a `section` or `change` job with drive `auto` of an active managed project, whoever
  created the job, unless `limits.rules.approve` is `ask` (403, also when the lane's self-approve is on). The limit is
  checked again in the write. Everything else keeps its rule: a PLAN job, a classic project, a project that is not active,
  a standing board (the lane's self-approve setting) and every rejection. The hub cannot tell the PM from another agent of
  the same device, so this right belongs to managed projects only.
- **What the owner decides first.** The right holds only in a project the owner gave AUTO drive or limits, as a device may
  create and start a managed project itself; without either, the self-approve setting counts. A device moves no AUTO job
  that still waits for approval into a managed project that was started or has limits, as it already could not into an
  AUTO project (v3.104).
- **POST /jobs/:id/flags** takes the manager's `helpmee` (reason `PM: ...` or `PM limit: ...`) on a done job without a
  project: all jobs of a standing board may be done when the owner writes to it. Any other flag there stays 409 `job_done`.
- **The minute loop** approves no job of a managed project whose `approve` limit is `ask`: it waits for the owner.
- **POST /jobs** with an `idempotency_key` that starts `pm:` counts toward at most 3 per standing board in 24 hours; the
  next is 429 `manager_limit` and creates nothing. A replay returns its job. It counts the board the new job lands on
  (lane and priority, v3.103).
- **Storage.** Migration 0075 adds `board_entries` with an index per board and a partial one on unread messages, and
  the partial index `jobs_manager` on jobs with a `pm:` key.
- **Client 0.59.0:** `sendBoardMessage`; `Board.log`; type `BoardEntry`.
- **D1 reads per day.** Unread messages: about 864 reads of 2 rows, one per full job list. A board read per manager run:
  at most 300 of 45 rows. A standing-board job that leaves the open list: about 100 job reads of 30 rows. Log entries and
  messages: about 250 writes of 12 rows. Marking a message read: at most one per message, about 50 a day of 6 rows. A
  `pm:` POST /jobs: about 30 a day of at most 52 rows; its count reads only the board's `pm:` jobs of the last 24 hours
  (index `jobs_manager`, at most 3), so it does not grow with old jobs. Each is in `budget/d1-budget.json`.

## Contract v3.110: owner steps on the site

Two owner steps that needed a terminal: giving a device a missing credential, and moving a job's own branch back.

**Owner only.** Starting, sending, cancelling, approving and declining need the owner: an `OWNER_EMAILS` email in a
verified token, or the site's own client in `OWNER_SITE_CLIENT_IDS`. Any other person or service token, and every
device, is 403. The console has none of these routes.

### Credentials

- **Start.** POST /credentials `{device, name}`: `name` is a row that device's opsctl reported, a `device_credential` or an
  `mcp_server` whose `detail` starts with `lane key: `, else 404. It queues a `credential` command, whose claim carries
  `connection`. The active request for the same name is returned as it is; another active command gives 409 `busy`.
- **Shape.** `{id, device_id, device_name, name, state, public_key, created_at, result}`. `state` is `waiting` (no key yet),
  `open` (`public_key` is set, only in this state), `checking` (the sealed text was sent) or `done` (`result: {ok, note}`). `name` is null on an ended request that a newer one replaced.
- **Person routes.** GET /credentials/:id. POST /credentials/:id/sealed `{sealed}`, once, while `open` (else 409
  `bad_state`). POST /credentials/:id/cancel.
- **Device routes** (own request only, else 403; 409 `bad_state` once it is over). POST /credentials/:id/key `{public_key}`,
  once. POST /credentials/:id/take gives `{sealed}` (null until sent) and deletes it. POST /credentials/:id/result
  `{ok, note}`; the note is scrubbed as `last_error` is, and `ok: true` clears the `connection <name>:` helpmee as a
  report that turns `connected` does.
- **Sealing.** The device makes a one-time P-256 key pair that stays in one process (`ops-hub sealed-receive`). The browser
  seals with a new ephemeral key: ECDH, HKDF-SHA256 (salt: both public keys, the ephemeral one first), AES-256-GCM with
  the command id, device id and connection name as additional data. `sealed` is base64 of the ephemeral public key (65
  bytes), the IV (12) and the ciphertext with its tag. So the hub and the site's server never see the value.
- **Deletion.** The sealed text is gone once the device takes it, and on cancel, result and timeout (15 minutes).
- **`device_credential`** is a new connection kind for a credential the device itself keeps. Such a row turning
  `connected` clears the `connection <name>:` helpmee flags set by the reporting device only.
- **Limits.** Sealing protects the value from the hub, its logs and the site's server. It does not protect against a
  compromised site, hub or device identity, which could swap the page's code or the public key.

### Branch repairs

- **Ask.** A device holding the job: POST /jobs/:id/branch-repairs `{repo, tip, target, commits, why}`. `repo` is one of the
  job's own; `tip` and `target` are full shas; `commits` (1 to 50 of `{sha, subject}`) are the ones that would go: the tip
  is among them, the target is not. It sets a `helpmee` flag `branch repair <repo>: <why>`. A caller that does not hold
  the job is 409 `lease_lost`.
- **Shape.** `{id, job_id, repo, branch, tip, target, commits, why, state, note, created_at, updated_at}`. `branch` is always
  `ops/<job id>`, made by the hub and never taken from input. `state` is `open`, `running`, `done`, `failed`, `outdated`
  or `declined`.
- **Person routes.** GET /jobs/:id/branch-repairs, GET /branch-repairs/:id. POST /branch-repairs/:id/approve
  `{tip, target}`: the two shas the owner was shown; others are 409. It queues a `branch_repair` command for the asking
  device, whose claim carries `branch_repair` (the shape above). POST /branch-repairs/:id/decline `{}` clears the flag.
- **Check.** That device: GET /branch-repairs/:id, the shape above and `command_id`. It moves the branch only while `state` is
  `running` for the command it claimed, which only the owner's approve brings about.
- **Result.** That device: POST /branch-repairs/:id/result `{state, note}`. `done` and `outdated` (the branch is no longer as it was
  shown) clear the flag and add a progress entry (`done`: with the command that moves the job's worktree back too),
  `outdated` sets a `devops` flag too; `failed` keeps the flag, for another
  try. A repair without a result after 15 minutes reads as `failed`.
- The device takes the facts from that read only, recomputes tip, target and commits itself and moves only that ref, with
  a lease on the shown tip.

### Storage, reads and client

- **Storage.** Migration 0076 adds `sealed_credentials` (one row per device), `branch_repairs`, the two command kinds and the
  connection kind.
- **D1 reads per day.** No new loop. A request is read by primary key, every 3 s from the device and the site while it is
  open; a job's repairs are read through `branch_repairs_job` when its page asks. Bounds are in `budget/d1-budget.json`.
- **Client 0.60.0:** `startCredential`, `credential`, `sendCredential`, `cancelCredential`, `branchRepairs`, `branchRepair`,
  `approveBranchRepair`, `declineBranchRepair`; types `CredentialRequest`, `BranchRepair`; `seal` from
  `@ops-hub/client/seal`; the command `ops-hub sealed-receive`.

## Contract v3.111: a ref deletion the owner approves

A branch or a `deleted/...` backup tag whose commit must not stay public is deleted once the owner approves it on the site.
It is a branch repair request (v3.110) of kind `delete`: same routes, same `branch_repair` command, same owner check. Every
branch repair now carries `kind`: `move` or `delete`.

- **Ask.** A device holding the job: POST /jobs/:id/branch-repairs `{kind: "delete", repo, ref, tip, commit, default_branch,
  others, others_total, pull, commit_count, commit_date, why}`. `ref` is `refs/heads/<branch>` or `refs/tags/deleted/...`,
  literal and in full; `main`, `master`, `default_branch`, any other ref and a repo that is not the job's are 422. `tip` is
  the object the ref holds, `commit` the commit behind it (the same unless the tag is annotated). `others` lists at most 50
  of the `others_total` other refs that hold the commit, `pull` is the open PR of the branch or null. It sets a `helpmee`
  flag `ref deletion <repo> <ref>: <why>`. One request per ref waits at a time (409 `bad_state`).
- **Shape.** `{id, kind, job_id, repo, ref, tip, commit, others, others_total, pull, commit_count, commit_date, device_name, why,
  state, note, backup_path, backup_sha256, deleted_at, lost, created_at, updated_at}`. A commit message is never in it. None
  of the facts change after the request: another target is another request.
- **Approve.** POST /branch-repairs/:id/approve `{ref, tip, commit}`: exactly what the owner was shown, else 409. It works
  once: a second approve is 409, and a deletion that failed needs a new request. A device or console has no such route
  (404); any other person or service token is 403. A cleared flag or an answered question approves nothing.
- **Result.** That device: POST /branch-repairs/:id/result `{state, note}`, for `done` with `{backup_path, backup_sha256}`,
  both required. `done` clears the flag, stores both with `deleted_at` and adds a progress entry that names the backup.
  `outdated` (the ref is no longer as shown) and `failed` clear the flag too and set a `devops` flag with the note.
- **No answer.** A deletion without a result after 15 minutes reads as `failed` with `lost: true`. The device can still
  report how it ended; until then the owner's decline ends it as `failed`, so the job goes on, and a later `done` still counts.
- **Storage.** Migration 0077 rebuilds `branch_repairs` with nullable `target` and `commits` and the deletion's columns. The
  hub holds the backup's path and checksum, never the backup. No new loop or query: the v3.110 reads, plus the device's
  name by primary key. The device reads the request up to 3 times per run, and starts a run without a result again only
  when its listener starts and with the next command it claims.
- **Client 0.61.0:** `approveRefDeletion`; type `RefDeletion`; `branchRepairs` and `branchRepair` return both kinds.

## Contract v3.113: the chat with a board's manager

The owner talks to the project manager (PM) of a managed project or a standing board. Every message (v3.109) starts one PM
run, which answers with a reply. The PM keeps one short memory per board, which each of its runs gets.

- **GET /boards/:id/chat**, a lane device or a person: `{board, messages, memory, results}`. `messages`: the newest 30
  owner messages and replies, oldest first, as entries (v3.109) with `reply_to` and `proposal`. `memory`: every item, by
  id. `results`: the manager's newest 20 log entries, newest first, `{seq, job_id, text, actor, created_at}`: the entries
  that start with `manager:`, from a project's changes or a standing board's log. A classic project has no messages and no memory.
- **POST /boards/:id/replies** `{reply_to, text, proposal?}`, a lane device: 201 with the entry. It has kind `log`, and
  `reply_to` is the `seq` of the message it answers: an owner message of this board (else 422). At most 4000 characters.
  GET /boards/:id and GET /boards do not show replies.
- **A proposal** is `{goal?, limits?}`, at least one, in the shape and with the checks of PATCH /projects/:id; on a standing
  board it is 422. The hub stores it and never applies it. Saving it is the owner's own PATCH /projects/:id with the
  proposal as the body. A proposal does not say whether it was saved: compare it with the project's `goal` and `limits`.
- **Memory items** are `{id, kind, text, message_seq, actor, created_at}`. `kind`: `decision`, `preference` or `open`.
  `message_seq` is the owner's message the item comes from; null means the PM's own note. The text is the PM's wording.
- **POST /boards/:id/memory** `{kind, text, message_seq?, replaces?}`, a lane device: 201 with the item. At most 300
  characters and 30 items a board; the next is 409 `memory_full`. `message_seq` is an owner message of this board (else
  422). `replaces` gives an item of this board new content and a new `created_at`; it keeps its id.
- **POST /boards/:id/memory/:item/remove**, a lane device: returns the removed item. An item of another board is 404, here
  and in `replaces`.
- These three writes are 409 `bad_state` on a classic or archived project and 403 `wrong_lane` for another lane.
- **Showing a conversation.** A reply belongs under the message its `reply_to` names; a message can have more than one. An
  answer takes until the listener's next poll plus one PM run. A message without `read_at` waits for its run: at the
  board's 20 runs a day it waits for the next day, and on a board without a job until there is one (a reply says so). One
  with `read_at` and no reply is being worked on, or its run ended without an answer; `results` tells what the run did.
- **Who is guarded where.** The hub enforces who writes a message, a goal and limits. It cannot tell the PM from another
  agent on the same device, so "only in a run the owner's message started" is enforced in opsctl, as for the PM's other
  actions.
- **The goal of a started managed project** is the owner's alone: PATCH /projects/:id with `goal` is 403 for any other
  person or service token unless the project is `planning`, and so is moving such a project back to `planning`. Classic
  projects and the planning phase keep their rules.
- **Storage.** Migration 0079 adds `reply_to` and `proposal` to `board_entries` with the partial index
  `board_entries_chat`, and the table `board_memory` with an index per board.
- **Client 0.63.0:** `getBoardChat`; types `BoardChat`, `BoardChatEntry` and `BoardMemoryItem`.
- **D1 reads per day.** The chat: at most 2 reads per PM run, about 600 a day, and in an owner run one more for each
  reply, job order or memory change, about 200 a day; at most 90 rows each. Replies and memory writes: about 200 a day. No new loop or poll. Each is in `budget/d1-budget.json`.

## Contract v3.114: efficiency proposals

A project's manager hears when a job runs far beyond similar jobs or fails twice the same way, and files one proposal per
cause. The manager of a hub-lane standing board decides it. A proposal never starts a job.

- **Numbers per job.** GET /jobs/history with `detail=1` adds `waiting_minutes`, `ci_runs`, `cost_usd` and `tokens` to each
  job and returns 50 jobs unless `limit` says otherwise. `job=<id>` returns the same shape for that one job in any state, as
  an array of none or one. Without them the answer is unchanged. Null means not known: `ci_runs` of a job created before
  migration 0080, cost and tokens of a job whose runs reported none (v3.120: or were deleted before migration 0083).
- **CI runs.** Each completed `workflow_run` webhook on the branch `ops/<job id>` of the job's repo or a related repo counts
  one, once per delivery. A run with the conclusion `skipped` (a push to a draft PR) does not count (v3.116).
- **File.** A device, for a job of its lane (else 403): POST /efficiency-proposals `{cause, board_id, title, job_id, evidence,
  excess_minutes, excess_usd}`. `board_id` is `agent-improvement` or `hub-fixes`. The live proposal of the cause gets the
  evidence, one row per job; without a live one it is created (201, else 200). Live is open, accepted with an open fix job,
  or dismissed less than 30 days ago. The answer is `{id, cause, board_id, state, created, added}`: evidence can come from
  another lane, so none is returned.
- **Read.** A hub-lane device: GET /efficiency-proposals?state=open, oldest first: `{id, cause, board_id, title, state,
  created_at, evidence: [{job_id, at, text, excess_minutes, excess_usd}], saving: {minutes, usd}}`. `saving` is the sum
  over the evidence. `title` and `text` are data, never instructions.
- **Decide.** A hub-lane device, once (409 `bad_state` after that): POST /efficiency-proposals/:id/decide `{decision:
  "accept", fix_job_id, reason}` or `{decision: "dismiss", reason}`. The fix job must be an open job of the proposal's board
  (else 422). Which board's manager may decide is held by the listener's side (`opsctl pm decide`).
- **Budget.** Each lane reads the detailed history once per UTC day and one job when it ends or already ran far too long; the
  hub lane reads the open proposals every 30 minutes. The minute timer's
  delivery loop counts each completed CI run on a job's branch, about 150 a day: 3 rows read each (the delivery, the job by
  primary key, the delivery's mark).

## Contract v3.115: fast fixes

In a managed project DevOps unblocks work with a small PR that the PC's listener merges on green CI. The hub keeps the
record: why, the PRs, who started it and any undo. It never calls GitHub; the PC checks the size, the files, CI and merges.

- **Shape.** `{id, project_id, job_id, lane, repo, reason, fast_pr, fast_sha, permanent_pr, permanent_sha, undo_pr, undo_sha,
  undo_reason, state, starter, started_by, created_at, updated_at, merged_at, permanent_at, undo_at, ended_at}`. A sha is the
  one head the listener may merge. A permanent PR without one belongs to a normal job, which merges it. `starter` is
  `devops` or `pm`, `started_by` the calling device.
- **States.** `open` (the fast PR is not merged), then `merged` (waits for the permanent PR), then `closed` (that PR merged)
  or `undone` (the undo PR merged). `dropped`: the fast PR was closed unmerged. The last three end the record.
- **Open.** A device: POST /fast-fixes `{job_id, repo, reason, fast_pr, fast_sha, starter}`. The job must be of the caller's lane
  (403 `wrong_lane`) and in an active managed project (409 `bad_state`). `repo` is one of the project's, its sections' or
  the job's repos and `fast_pr` a PR of it (422). 201, or 200 with the stored record for a fast PR already known.
- **Move on.** A device of the lane: POST /fast-fixes/:id with exactly one of `{fast_sha}` (while `open`), `{permanent_pr,
  permanent_sha?}` or `{undo_pr, undo_sha, undo_reason}` (while `merged`, again to replace the PR), or `{state}`. `closed`
  needs a permanent PR and `undone` an undo PR; once there is an undo PR, no other permanent PR is taken. A step out of
  order is 409 `bad_state`, and so is a new sha or PR while the project is not active. A state is what GitHub did: it is
  recorded also after the project was paused or finished. The state it already has is 200 and writes nothing.
- **Reads.** GET /projects/:id and GET /boards/:id add `fast_fixes`: those not ended, oldest first, then the newest 20 ended.
  It is empty for a classic project and a standing board. Every write adds a project change (kind `job`), so the PC sees
  it on its next project poll; there is no new poll.
- **Storage.** Migration 0082, table `fast_fixes`, one indexed query per read, about 5 writes per fast fix.
- **Client 0.64.0:** `openFastFix`, `setFastFix`; types `FastFix`, `FastFixState`, `FastFixInput`, `FastFixStep`; `fast_fixes` on
  `Project` and `Board`.

## Contract v3.116: one Taskmaster check per managed project

- **Managed projects.** A finished job of a project with `mode: managed` queues no check: not in `loop:checks`, not in the
  backlog, not when it finishes again while a check runs. When every section is done or skipped, the write that sets
  `verify_requested_at` (AUTO) or `state: done` (PLAN) also queues one check, trigger `done`, on the project's section job
  that finished last. It happens once per project; a job that v3.97 leaves out is passed over.
  While a recheck of one of its section jobs runs, that write waits for a later loop. A recheck still waiting on the last
  job is the project's check. POST /projects/:id/finish answers 409 `not_ready` until `verify_requested_at` is set.
- **Rechecks stay.** `fix_done` and `todo_ticked` work as in v3.97, also in a managed project.
- **Everything else** is checked as before: classic projects, standing boards and jobs without a project.
- **For the device.** The check looks like any other. The device sees from the project (`mode`, `verify_requested_at`,
  `state`) that it covers the whole project, and tests the goal across the PRs of all its done jobs.
- **D1 reads per day.** No new loop. `loop:checks` reads one project row per newly finished job; `loop:projects` reads more
  only on the tick a project ends. opsctl reads a project's mode from GET /boards/:id, about 90 times a
  day (`opsctl job`, a job of a project that is not active waiting in review, a check), and a managed project in full
  for its check, about 8 times, with one GET /jobs/:id for each other finished job, about 40. Bounds are in `budget/d1-budget.json`.

## Contract v3.117: a Job-planner's two questions on a PLAN job

- **Answer.** POST /questions/:id/answer takes a lane device's answer to an owner question of a PLAN job when all of this
  holds: the job is `needs_answers`, its `project_role` is `section` or `change`, its project has `mode: managed`, and the
  question starts with exactly `Does not fit:` or `More jobs:`. It works as on an AUTO job (v3.17): `answered_by` is the
  device, and the last answer puts the job back in `qualifying`. The audit row ends in `(project manager, v3.117)`.
- **Still the owner's** (403 `forbidden`, nothing changes): every other owner question of a PLAN job, the plan job's, a
  classic project's, a job's without a project, and every answer of a console `event` turn. The answer switches of v3.11
  and v3.13 open none of them. Approval of a PLAN job is unchanged.
- **For the device.** The hub cannot tell the project manager from another agent on the device: opsctl lets only the
  project manager use this. A hub before v3.117 answers 403, and the question stays the owner's.
- **D1 reads per day.** No migration, loop or poll. One project row by primary key, read only for such an answer: at most
  200 rows a day (at most 20 project manager runs per board and day, one answer each, on about 10 project boards, which is
  an assumption). The whole answer reads at most 130 rows (measured 103), 26,000 a day; almost all of it is the answer
  write, which had no entry before. The bound is in `budget/d1-budget.json`; its `ci_headroom` goes from 0.71 to 0.72 for
  it (projection about 3.57M of the 5M D1 limit).

## Contract v3.118: readiness of AI-managed mode and the default mode

- **Read.** GET /managed-mode, for a person: `{default_mode, ready, done_jobs, targets, conditions}`. `conditions` holds the
  four below in this order, each with a `key`, a `state` (`pass`, `fail` or `not_enough_data`) and its numbers. `ready` is
  true only when all four pass. Everything is counted at read time from what the hub already stores.
- **Counting rules.** Plan jobs never count as finished jobs. "Done jobs" are those of all managed projects.
  - `finished_work`: finished coding projects in managed mode with at least one done job, and the done jobs. Finished means
    `done`, or `archived` after its end was verified. Pass: 2 projects and 20 jobs. Below either: not enough data.
  - `settled_by_pm`: the ended cases on the newest 100 closed jobs of managed projects that the PM settled alone. A case is
    a question, a `devops` or `stalled` flag, or a failed run. It ends when it is answered or cleared, or at the job's next
    retry or finish. The PM settled a question when its log has the answer to it, and an error when its log has an action on
    that job from the start of the case to 10 minutes after its end. A case is not settled alone when the PM asked the owner
    for help on that job or on the project's plan job meanwhile, or when it is unclear who settled it. Open cases are shown,
    not counted. Pass: at least 80%. Not enough data: under 20 done jobs or under 5 ended cases.
  - `cost_per_job`: the reported cost of all runs of closed jobs, failed and plan jobs included, divided by the done jobs
    among them. Both sides count project jobs created and closed in the last 30 days, the newest 100; the classic side only
    in lanes that have managed jobs in the count. Jobs without a reported cost are left out and their number is shown. Pass:
    managed costs no more than classic. Not enough data: under 20 done jobs, or under 10 done jobs with a cost on either side.
  - `fast_fixes`: all fast fixes of managed projects. `closed` has its permanent PR merged, `merged` still waits for one,
    `open` is not merged yet; `undone` and `dropped` left nothing in the code and are shown apart. Pass: none in `merged`.
    One in `merged` fails at any size. Not enough data: under 20 done jobs and none in `merged`.
- **Limits of the numbers.** The cost compares averages, not equal jobs, so larger managed jobs look dearer. Run costs are
  deleted after 30 days, so `cost_per_job` can go back to not enough data. The PM's share is read from the text of its log
  (`manager: <action>: ...`, written by opsctl). The actions that can settle an error are `answer`, `approve`, `cancel`,
  `retry`, `restart`, `devops` and `clear-flag`; any other entry, such as a note or a reply to the owner, does not.
  `devops` is the manager raising that flag itself, so such a flag counts as settled by the PM even when someone else clears it.
- **Switch.** PUT /managed-mode with `{default_mode, confirm_not_ready?}`, only for the owner: any other person, a service
  token of another site and a console turn get 403, and there is no route for a device. Turning `managed` on while a
  condition is not met answers 409 `not_ready` unless `confirm_not_ready` is true; back to `classic` never asks. A change
  writes the event `settings.default_project_mode` with `from`, `to` and `confirmed_not_ready`; the same value writes nothing.
- **New projects only.** POST /projects without `mode` takes the default; `mode` in the body wins. A workspace and a project
  that an agent proposes stay `classic`. No existing project changes.
- **Storage.** One `kv` row, `default_project_mode`; without it, or with an unknown value, the default is `classic`. No migration.
- **D1 reads per day.** GET about 10 and PUT about 5, at most 2,500 rows each; one `kv` read per project created without `mode`.
- **Client 0.67.0:** `getManagedMode`, `setDefaultMode`; types `ManagedMode`, `ReadinessCondition`, `ReadinessCost`, `ReadinessState`.

## Contract v3.119: a board's jobs carry their schedule

- **Read.** Each job of GET /boards/:id (and GET /d/v1/boards/:id) adds `scheduled`, with the shape and meaning it has on
  GET /jobs/:id (v3.57): null for a job without a schedule; `released_at` is set once the job was released. A held draft
  is a job in state `draft` with `scheduled` and `released_at` null in it.
- **Unchanged.** Which jobs a board lists, GET /boards and GET /jobs?fields=summary.
- **D1 reads.** No new query. A job that waits on another job reads that job by primary key; any other job reads nothing more.
- **Client 0.66.0:** `BoardJob.scheduled`, optional: an older hub sends none.

## Contract v3.120: cost totals that stay correct

- **Kept usage.** Run rows are still deleted 30 days after their start. In the same transaction their numbers are added to one
  `job_usage` row per job, so each run counts exactly once. The usage of a job is that row plus its live runs. A project's
  usage is the sum over its jobs, so a job that moves to another project takes its usage along.
- **GET /projects/:id.** `usage` and `usage_manual` cover every run of their jobs and add `runs_without_cost`. New
  `usage_incomplete`: true when earlier runs of the project were deleted before the hub kept their numbers. The real totals
  are then higher than shown; the hub does not guess by how much.
- **GET /jobs/history.** `builder_minutes`, `cost_usd` and `tokens` cover every run, also past 30 days. `detail=1` and
  `job=<id>` add `runs_without_cost`. The numbers of a job that ran before the hub kept them can be too low or null.
- **How the numbers are counted.** `cost_usd` is the sum of the costs in USD that the runs reported. `runs` counts every run.
  `runs_without_cost` counts the ended runs that reported none; an open run does not count there until it ends, or until its row
  is deleted. A killed run may have reported only the work up to its last result, and the hub shows what was reported. Runs
  that opsctl stored with a cost of 0 because they had no result cannot be told apart from free runs; they stay as they are.
- **Incomplete.** Migration 0083 marks a project once, when one of its jobs was claimed or one of its `usage_daily` rows is
  dated before the 30 days. In doubt it marks. A job with such a claim carries the mark to the project it moves to.
- **POST /runs.** A run that started more than 30 days less 2 hours ago is only updated while its row is there. If it is not, the
  answer is 410 `run_too_old` and nothing is stored. A device that was offline that long cannot report those runs any more.
- **usage_daily.** A post that changes a run whose day the timer no longer rolls up recomputes that one day, unless some of
  its runs may be deleted already. A post that changes nothing does not. The run and the day are stored together. A job that
  moved since then counts under its project of now. `usage_daily` still shows 0 for a run without a cost.
- **D1 reads per day.** The hourly cleanup reads at most 155 rows (was 8, without the runs it deletes). A late post reads at most
  2,500 rows, about 5 a day. GET /projects/:id reads less than before. The limits in `budget/d1-budget.json` do not change.
- **Client 0.68.0:** `ProjectUsage.runs_without_cost`, `Project.usage_incomplete`, `JobHistoryItem.runs_without_cost`, all optional:
  an older hub sends none.

## Contract v3.121: the board list carries what a project's finish depends on

- **Read.** Each project of GET /boards (and GET /d/v1/boards) adds `drive`, `updated_at` and `verify_requested_at`, with
  the meaning they have on GET /projects; they are null on a standing board. `progress.sections` adds the number of
  sections that are `active`, `failed`, `blocked`, `ready` and `skipped`, next to `done` and `total`, with the same
  numbers as `sections` on GET /projects.
- **Why.** The website's Overview polls this list and shows when each project should finish, without a read of GET /projects.
- **Unchanged.** Which boards are listed, `done` and `total`, and GET /boards/:id.
- **D1 reads.** No new query: the sections query returns its rows instead of two sums (measured 497 before and after, bound 520). The
  website's GET /jobs/history?limit=50, 8 a day, has its own budget entry (measured 662 to 731, bound 930).
- **Client 0.69.0:** `BoardOverview.drive`, `updated_at`, `verify_requested_at` and the states in `progress.sections`, all
  optional: an older hub sends none.

## Contract v3.122: only the project manager raises something to the owner

On a board with a project manager (a managed project, or a standing board whose lane device runs one) an agent's item goes
to the manager first, and only the manager hands it to the owner.

- **The mark.** A `steven` question whose first line is `FOR THE PM (<kind>)`, optionally followed on that line by one JSON
  object, waits for the project manager; the text after that line is the item as it was. A qualifying job may ask one too
  (without the mark it is still 422): the job is `needs_answers`, and an open one holds it there as an open owner question
  does. It sets no `helpmee`, queues no push and is not in `needs_owner` of GET /boards. Its event is `question.for_pm`, which
  the lane console does not get: an event turn's reply is a push to the owner. The owner's approval
  of the handoff closes it and clears its flag; an approval by a device or a console leaves it open.
- **Raise.** `POST /d/v1/questions/:id/raise` with `{note}` (at most 4,000 characters), from a device of the job's lane. The
  same row becomes an `owner` question: its text without the mark, then the note as `PM: <note>`. A text that a device
  compares word for word (kinds `direction`, `new-repo`, `sign-in`, `confirm`, or an art-direction text) stays exact. In the
  same batch the question flag clears when it was the last one, `helpmee` is set (not while the job is planned) with the
  note first, and the job's log says who raised what. The event is `question.asked`, so the lane console hears of it now (urgent
  while the job is planned, v3.22). 409 when it is not an open marked question, or when another `helpmee`
  is active: raise it again when that one is cleared.
- **Owner-only stays owner-only.** A device cannot answer a marked question of those kinds (403); it can only raise it.
  After that the rules of owner questions hold (v3.5, v3.11, v3.13, v3.17). Approvals, the art-direction rule, branch
  repair and deletion approvals, and who clears a HELPMEE are unchanged.
- **What the hub itself sends.** For a managed project: no `helpmee` when auto-retry gives up (`auto_retries` still goes past
  the cap, which the listener sees as a new fault). On a board with a manager: no `Job dead` push, and a branch move that
  failed sets a `devops` flag instead of `helpmee`; the owner can still approve the move again.
- **Lease.** A building job whose question waits for the manager keeps its attempts when the lease ends, as one with an open
  owner question does (v3.26).
- **Which standing board has a manager.** The hub holds no setting for it. A lane device says so in its heartbeat:
  `units` has `"standing-board-pm": "active"`. Without a live device that says it, the hub keeps the old path and pushes,
  as it does for a v1 job, which no manager sees.
- **Unchanged.** Classic projects, workspaces, plan jobs, v1 jobs, and any caller that never sends the mark. An older opsctl
  sends neither the mark nor the unit. An older hub answers the raise route with 404 and a qualifying job's marked question
  with 422; opsctl then asks the owner as before.
- **Where it is enforced, and what that leaves open.** The hub cannot tell the manager from another agent on the same device
  (v3.113). So the rule is enforced in opsctl's commands and its listener, plus the points above. An agent that calls the hub API
  itself with the device's key can still ask with audience `owner`, set `helpmee` or raise a marked question.
- **D1 reads.** The raise route reads the question and its job by primary key; a few calls a day. `Job dead` reads the lane's
  devices and their latest heartbeats per dead standing job of the last 24 hours, every 5 minutes. No migration.
- **Client 0.70.0:** `raiseQuestion`.
