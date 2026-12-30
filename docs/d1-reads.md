# D1 rows read per loop and route (hub job a669afb0)

The hub's default `d1_daily_read_limit` is 500,000,000 rows read a day (a daily share of the Workers Paid allowance, 25
billion a month). The CI budget (`budget/d1-budget.json`) stays at 5,000,000 rows on purpose, so that a change which
reads much more still fails CI. This file ranks what reads them, before and after the
job's fixes. Numbers are rows read per call on the CI seed (`test/d1-budget-loops.test.ts`, `budget/d1-budget.json`
seed: 20k heartbeats, 5k jobs, 20k agent runs, ...) times the modeled calls per day. The hub's production
`d1_usage_keys` (migration 0056) has no rows yet: it fills once this change is deployed, and `GET /admin/usage`
`d1.top` (the planner's hub admin "D1 reads" panel) then shows the real per-loop and per-route split.

How the "before" column was taken: `npx vitest run test/d1-budget-loops.test.ts --reporter=verbose --silent=false`
prints `d1-budget <key>: <rows> rows read` per entry; rows/day = rows x `runs_per_day`.

## Before: seeded model, ranked

Total: **1,790,594 rows/day** measured on the seed (the bounds in `budget/d1-budget.json` allow up to 3.66M).

| Key | Runs/day | Rows/run (seed) | Rows/day |
|---|---:|---:|---:|
| `GET /v1/jobs` | 16 | 22982 | 367,712 |
| `GET /d/v1/jobs?open=1` | 864 | 308 | 266,112 |
| `GET /v1/runs/summary?lane=work&days=7` | 16 | 15031 | 240,496 |
| `GET /d/v1/admin/health` | 480 | 475 | 228,000 |
| `loop:usage` | 96 | 2008 | 192,768 |
| `loop:lease` | 1440 | 56 | 80,640 |
| `GET /v1/runs?lane=work&limit=30` | 480 | 120 | 57,600 |
| `GET /v1/jobs/job-100` | 3840 | 15 | 57,600 |
| `GET /v1/runs/summary?lane=work&days=1` | 96 | 357 | 34,272 |
| `GET /d/v1/jobs?state=draft` | 6 | 5003 | 30,018 |
| `POST /d/v1/queue/claim` | 300 | 95 | 28,500 |
| `GET /d/v1/console/pending` | 13000 | 2 | 26,000 |
| `loop:heartbeats` | 96 | 247 | 23,712 |
| `POST /d/v1/heartbeat` | 4320 | 4 | 17,280 |
| `loop:prune` | 24 | 657 | 15,768 |
| `POST /d/v1/jobs/job-100/proofs` | 1500 | 9 | 13,500 |
| `GET /d/v1/admin/usage?by=agent&range=30d` | 10 | 1247 | 12,470 |
| `loop:deliver` | 1440 | 6 | 8,640 |
| `GET /d/v1/changes?since=1` | 8640 | 1 | 8,640 |
| `GET /v1/jobs?updated_since={recent}` | 200 | 33 | 6,600 |
| `GET /v1/consoles/work/messages?after=0` | 3300 | 2 | 6,600 |
| `GET /v1/consoles/work` | 3300 | 2 | 6,600 |
| `GET /v1/jobs/job-100/chat?after=0` | 2880 | 2 | 5,760 |
| `GET /v1/projects?lane=work` | 960 | 5 | 4,800 |
| `GET /d/v1/pc-agents/sync` | 1440 | 3 | 4,320 |
| `POST /d/v1/console/finish` | 100 | 42 | 4,200 |
| `loop:auditors` | 288 | 13 | 3,744 |
| `loop:ops` | 288 | 12 | 3,456 |
| `GET /v1/admin/auditors` | 100 | 33 | 3,300 |
| `GET /v1/connections` | 60 | 52 | 3,120 |
| `GET /v1/runs?lane=hub&agent=ops-builder&limit=10` | 50 | 59 | 2,950 |
| `loop:progress` | 1440 | 2 | 2,880 |
| `loop:github` | 1440 | 2 | 2,880 |
| `GET /v1/jobs/job-100/proofs` | 1100 | 2 | 2,200 |
| `POST /v1/jobs/job-100/flags` | 20 | 101 | 2,020 |
| `GET /v1/changes?since=1` | 1920 | 1 | 1,920 |
| `loop:warn` | 288 | 5 | 1,440 |
| `loop:commands` | 1440 | 1 | 1,440 |
| `GET /v1/events?since=1&type=replan.requested` | 1440 | 1 | 1,440 |
| `POST /d/v1/updates` | 180 | 8 | 1,440 |
| `GET /d/v1/jobs/job-100/proofs` | 400 | 3 | 1,200 |
| `GET /v1/pc-agents/requests/seed-login` | 1000 | 1 | 1,000 |
| `GET /v1/usage/windows?lane=work` | 480 | 2 | 960 |
| `GET /v1/prs?lane=work&since={since}` | 480 | 2 | 960 |
| `loop:pcagents` | 288 | 3 | 864 |
| `GET /d/v1/console/pending (busy project consoles)` | 300 | 2 | 600 |
| `GET /v1/runs?lane=work&running=1&limit=50` | 480 | 1 | 480 |
| `loop:scheduled` | 288 | 1 | 288 |
| `loop:afterfix` | 288 | 1 | 288 |
| `GET /v1/pc-agents` | 120 | 2 | 240 |
| `GET /d/v1/console/connections` | 10 | 22 | 220 |
| `GET /v1/updates?latest=1&lane=work` | 20 | 8 | 160 |
| `POST /d/v1/projects/seed-auto/finish` | 2 | 73 | 146 |
| `loop:runs` | 24 | 5 | 120 |
| `GET /v1/projects/{id}/console` | 50 | 2 | 100 |
| `POST /d/v1/pc-agents/status` | 60 | 1 | 60 |
| `GET /d/v1/infra/grafana-usage` | 50 | 1 | 50 |
| `POST /v1/pc-agents/seed-personal/canvas/login` | 5 | 4 | 20 |
| `loop:summary` | 1440 | 0 | 0 |
| `loop:checkin` | 1440 | 0 | 0 |
| `loop:projects` | 288 | 0 | 0 |
| `loop:changes` | 1440 | 0 | 0 |
| `loop:cron` | 1440 | 0 | 0 |
| `GET /v1/jobs?fields=summary` | 0 | 10000 | 0 |
| `GET /v1/jobs?open=1` | 0 | 1001 | 0 |
| `GET /v1/jobs?fields=summary&limit=200` | 0 | 10000 | 0 |

Entries with 0 runs/day are kept in the budget so a new poller shows up; they cost nothing today.

## Top 10 before

1. `GET /v1/jobs` (planner full list, 16 a day): 367,712. Allowed `scan:jobs`: the contract returns every job.
2. `GET /d/v1/jobs?open=1` (3 listeners): 266,112. Uses the `jobs_open` partial index; no scan.
3. `GET /v1/runs/summary?lane=work&days=7`: 240,496. Index range on `agent_runs_lane_ended`; no scan.
4. `GET /d/v1/admin/health`: 228,000. heartbeat_hourly per device (v3.55); no scan.
5. `loop:usage` (rollup every 15 min): 192,768. Two days of agent_runs; no scan.
6. `loop:lease` (every minute): 80,640. The skip check `SELECT 1 FROM jobs WHERE <leased state> AND
   lease_expires_at <= ? LIMIT 1` walks every job in a leased state (`jobs_state_updated (state=?)`), 56 rows a
   minute on the seed, even when no lease expired.
7. `GET /v1/runs?lane=work&limit=30`: 57,600. Correlated `max(h.at)` over heartbeats per listed run (runs.ts:99).
8. `GET /v1/jobs/job-100`: 57,600.
9. `GET /v1/runs/summary?lane=work&days=1`: 34,272.
10. `GET /d/v1/jobs?state=draft`: 30,018. Allowed `scan:jobs` (daily draft sweep).

## EXPLAIN QUERY PLAN of the suspects

Run with `npx wrangler d1 execute ops-hub --local --command "EXPLAIN QUERY PLAN ..."` on a local D1 with every
migration applied.

| Query | Plan | Finding |
|---|---|---|
| runs.ts:99 listRuns, `(SELECT max(h.at) FROM heartbeats h WHERE h.device_id = r.device_id)` | SEARCH r USING INDEX agent_runs_lane_started; CORRELATED SCALAR SUBQUERY: SEARCH h USING COVERING INDEX heartbeats_device_at (device_id=?) | one index seek per listed run (twice: select and filter); cheap per row but runs per row |
| runs.ts:157 pruneRuns | SEARCH agent_runs USING INDEX agent_runs_lane_ended; CORRELATED SCALAR SUBQUERY: SEARCH h USING COVERING INDEX heartbeats_device_at | one heartbeat seek per open run, hourly |
| prune.ts heartbeat delete (per device, per round) | SEARCH heartbeats USING COVERING INDEX heartbeats_device_at (device_id=? AND at<?); SCALAR SUBQUERY latest per device | 1 + N devices statements x up to 10 rounds, hourly |
| github.ts prune of processed deliveries | SEARCH webhook_deliveries USING INDEX webhook_deliveries_open (processed_at>? AND processed_at<?) | reads only the rows it deletes; 30-day retention keeps large payload rows |
| github.ts select of unprocessed deliveries | SEARCH webhook_deliveries USING INDEX webhook_deliveries_open (processed_at=?) | cheap |
| github.ts `DELETE FROM link_uses WHERE at < ?` (every minute) | **SCAN link_uses** | full scan every minute; not in the seed, so the budget test never saw it |
| notify.ts:116 fail stale | SEARCH notifications USING INDEX notifications_state (state=? AND created_at<?) | cheap |
| notify.ts:118 deliver select | MULTI-INDEX OR on notifications_state (state=?) x2; TEMP B-TREE FOR ORDER BY | reads only queued and held rows |
| devices.ts:91 GET /devices | SCAN d USING INDEX (devices, a handful); latest heartbeat per device by index | cheap (devices table is tiny) |
| changes.ts change stamp | SEARCH kv USING INDEX sqlite_autoindex_kv_1 (key=?) | 1 row |
| lease.ts skip check | SEARCH jobs USING INDEX jobs_state_updated (state=?) | reads every job in a leased state, every minute |
| list.ts `GET /jobs?open=1` | SEARCH jobs USING INDEX jobs_open (lane=?); per-row subqueries SEARCH job_flags, job_messages and jobs by index | reads only open jobs; no scan |
| `/lane-query` | no SQL: `src/routes/lane-query.ts` only parses the `lane` query parameter | none |


## After: seeded model

Measured the same way at the end of the job. Total: **1,674,276 rows/day** on the seed (was 1,790,594), under the
2M target; the bounds in `budget/d1-budget.json` now allow 3.51M (`ci_headroom` 0.74 -> 0.71).

| Key | Runs/day before -> after | Rows/run before -> after | Rows/day before -> after | Change |
|---|---:|---:|---:|---|
| `loop:lease` | 1440 | 56 -> 1 | 80,640 -> 1,440 | skip check seeks the partial index `jobs_lease` (migration 0058, `INDEXED BY`) |
| `GET /d/v1/jobs?state=draft` | 6 | 5,003 -> 2 | 30,018 -> 12 | the state filter spells out the stored state and the lane, so it seeks `jobs_lane_state_created` |
| `loop:progress` | 1440 -> 288 | 2 | 2,880 -> 576 | every 5 minutes; looks back 24 hours, so no block is skipped |
| `GET /v1/runs/summary?lane=work&days=1` | 96 | 357 -> 291 | 34,272 -> 27,936 | seed noise (window edge), no code change |
| `POST /d/v1/heartbeat` | 4320 | 4 -> 5 | 17,280 -> 21,600 | also stamps `devices.last_seen_at` (one primary-key update) |
| `loop:prune` | 24 | 657 -> 652 | 15,768 -> 15,648 | one set-based heartbeat DELETE a round, at most 3 rounds |
| `loop:github` | 1440 | 2 -> 2 | 2,880 -> 2,880 | the `link_uses` prune moved to minute 0 (hourly) and seeks `link_uses_at` (migration 0058) instead of a SCAN; the delivery prune is hourly too; the seed has no `link_uses` rows, so the saving does not show here |
| `GET /v1/runs*`, `loop:runs` | same | same | same | `devices.last_seen_at` (migration 0057) replaces the per-run heartbeat subquery; on the seed each was one cheap index seek, so the count barely moves, but no runs query reads heartbeats any more |

Processed webhook deliveries are kept 2 days instead of 30, so `webhook_deliveries` stays small.

Kept as they are (cheap per row, or the contract needs them):
- `GET /v1/jobs` (367,712): the contract returns every job; the planner reads it every 30 minutes.
- `GET /d/v1/jobs?open=1` (266,112): already on the `jobs_open` partial index; it reads only open jobs.
- `GET /v1/runs/summary?lane=work&days=7` (239,264) and `loop:usage` (192,768): range sums over `agent_runs_lane_ended`.
- `GET /d/v1/admin/health` (226,560): heartbeat_hourly per device, no scan.

The hub's production total (about 5M a day before this job) is far above this model, so the real top consumers are
not in the seed; `GET /admin/usage` `d1.top` names them a day after deploy. The per-minute `link_uses` scan (now an
hourly index range) is one such cost the seed never had.

## EXPLAIN QUERY PLAN after

| Query | Plan after |
|---|---|
| listRuns, pruneRuns | `d.last_seen_at` from the joined devices row (listRuns) or a devices primary-key lookup (pruneRuns); no heartbeats access |
| prune.ts heartbeat delete | SCAN d (devices, a handful); SEARCH h USING COVERING INDEX heartbeats_device_at (device_id=? AND at<?) |
| lease.ts skip check | SEARCH jobs USING INDEX jobs_lease (lease_expires_at>? AND lease_expires_at<?) |
| GET /jobs?state=draft | SEARCH jobs USING INDEX jobs_lane_state_created (lane=? AND state=?) |
| github.ts `DELETE FROM link_uses` | SEARCH link_uses USING COVERING INDEX link_uses_at (at<?), once an hour instead of a SCAN every minute |

## The planner's Board page (hub job c460cc0d)

Two reads per page load, about 60 loads a day, never polled. Seed numbers, measured as above.

| Key | Runs/day | Rows/run | Rows/day | Plan |
|---|---:|---:|---:|---|
| `GET /v1/jobs?open=1` | 60 | 1,001 | 60,060 | unchanged query |
| `GET /v1/jobs/closed?lane=work&limit=200` | 300 (at most 5 pages a load) | 201 | 60,300 | SEARCH jobs USING INDEX jobs_closed (lane=? AND <expr>>? AND <expr><?), no sort |

To fit both under the unchanged `ci_headroom`, the bound of `GET /d/v1/jobs?open=1` (measured 308) went from 668 to
462, the usual 1.5 times its measured rows.

## The Taskmaster's queue (hub job cf35d363)

| Key | Runs/day | Rows/run | Plan |
|---|---:|---:|---|
| `loop:checks` | 288 | 28 (bound 37) | SEARCH jobs USING INDEX jobs_closed per lane, for the finished and for the cancelled jobs; the due fixes and ticked to-dos on their partial indexes |
| `POST /d/v1/checks/claim` | 600 (3 listeners, every 10 minutes, again after a job that is not ready) | 61 (bound 92) | SEARCH job_checks USING INDEX job_checks_ready per trigger, job_checks_lane_claimed for today's runs; jobs by primary key |
| `POST /d/v1/checks/{id}/release` | 168 (a job that is not ready) | 11 (bound 17) | the check and its job by primary key |
| `POST /d/v1/checks/{id}/result` | 72 (24 runs in each of 3 lanes) | 14 (bound 21) | the check, its job, PRs, fix jobs and to-dos by key |
| `POST /d/v1/checks/{id}/fix` | 40 | 44 (bound 66) | SEARCH check_fixes USING INDEX check_fixes_job and check_fixes_fingerprint; the job insert |
| `GET /d/v1/checks` | 5 (`opsctl taskmaster list`, by hand) | 406 (bound 410) | SEARCH job_checks USING INDEX job_checks_lane_state per state; jobs by primary key; lists full |
| `GET /v1/checks` | 1 (no page yet) | 1205 (bound 1210) | the same for 3 lanes |
| `GET /v1/owner-todos` | 1 (no page yet) | 1800 (bound 1810) | SEARCH owner_todos USING INDEX owner_todos_lane_state per lane and state; lists full |
| `GET /d/v1/jobs/check-0/check` | 10 (`opsctl taskmaster dry-run`, by hand) | 28 (bound 42) | checks, fixes and to-dos by job id |
| `POST /d/v1/jobs/check-1/owner-todos` | 20 | 6 (bound 9) | by key |
| `POST /v1/owner-todos/{id}/done` | 10 | 18 (bound 27) | by key, with the check it queues |
| `POST /v1/owner-todos/{id}/dismiss` | 10 | 10 (bound 15) | by key |

The three lists are capped at 100 per lane and state, so their bound is the most they can read. Part 2's website page
must raise the runs of the lists it loads and make room for them.

The one-time backlog run reads about 440 rows on the seed.

To fit it under the unchanged `ci_headroom`, the bound of `loop:usage` (measured 2008) went from 3765 to 3012, the usual
1.5 times its measured rows.

## Jobs with several PRs (hub job d781c49c, v3.98)

Seed numbers, measured as above (the seed adds 200 unsettled PRs of cancelled jobs).

| Key | Runs/day | Bound | Rows/day | Plan |
|---|---:|---:|---:|---|
| `GET /d/v1/prs?unfinished=1` | 432 (3 listeners every 10 minutes) | 165 | 71,280 | SEARCH job_prs USING INDEX job_prs_unsettled (lane=?), the newest 50; SEARCH jobs by primary key; for a plan job, events_subject_type |
| `POST /d/v1/jobs/:id/reopen` | 36 | 350 | 12,600 | SEARCH jobs USING INDEX jobs_open for another job with the PR |
| `POST /d/v1/jobs/:id/prs/settle` | 40 | 100 | 4,000 | primary keys and job_prs_job |

To fit them under the unchanged `ci_headroom`, `GET /v1/runs/summary?lane=work&days=7` (measured 15,603) went from 23,405
to 19,800, 1.27 times its measured rows. With the project timeline and the history and run posts below, the projection is
3,548,594 of 3,550,000.

## The Board's project timeline (hub job f7e841a7)

One read per opened project, about 60 a day, never polled. Seed numbers, measured as above.

| Key | Runs/day | Rows/run | Rows/day | Plan |
|---|---:|---:|---:|---|
| `GET /v1/jobs/closed?lane=work&group=o/repo1&failed=1&limit=200` | 60 (usually 1 page an open, at most 5) | 201 (bound 262) | 12,060 | SEARCH jobs USING INDEX jobs_group_closed (lane=? AND <expr>=? AND <expr>>? AND <expr><?), no sort |

To fit it under the unchanged `ci_headroom`, the bound of `GET /v1/runs/summary?lane=work&days=7` (measured 15493) went
from 25649 to 23405, about 1.5 times its measured rows.

## History and run posts (hub job d0227580)

Production before (GET /admin/usage `d1.top`, 2026-12-22, the two together 5.95M of 10.44M rows):

| Route | Calls | Rows/call |
|---|---:|---:|
| `GET /jobs/history` | 74 | about 45,000 |
| `POST /d/v1/runs` | 728 | about 3,560 |

Test D1 (`test/d1-reads-history-runs.test.ts`), rows read per call before and after unrelated rows are added:

| Route | Added | Old code | New code |
|---|---|---:|---:|
| `GET /jobs/history` | 1,000 events and 500 builder runs of other jobs | 84 -> 4,086 | 59 -> 61 |
| `POST /d/v1/runs` | 2,000 other runs | 525 -> 2,525 | 20 -> 20 |

Budget seed (`budget/d1-budget.json`): `GET /d/v1/jobs/history` measured 671 to 715 rows, `POST /d/v1/runs` 17. To fit both
under the unchanged `ci_headroom`, these bounds were tightened: `GET /d/v1/jobs?open=1` (measured 308) 462 -> 400,
`loop:usage` (measured 2,008) 3,012 -> 2,700 and `GET /v1/runs/summary?lane=work&days=1` (measured 2,447 with a full 24
hours of seeded runs) 3,654 -> 3,300.

| Query | Plan before | Plan after |
|---|---|---|
| history `MAX(done)`, `MIN(claimed)` | SEARCH e USING INDEX events_type_at (type=?): every event of the type, per job | SEARCH e USING INDEX events_subject_type (subject_id=? AND type=?) |
| history `builder_minutes` | MATERIALIZE of every builder run through agent_runs_role_agent (role=?) | SEARCH r USING INDEX agent_runs_job (job_id=?), per job |
| runs read-back | SCAN r USING INDEX agent_runs_started | SEARCH r USING INDEX sqlite_autoindex_agent_runs_1 (device_id=? AND run_key=?) |

Production after is not measured here; `d1.top` shows it after the deploy.

## A Job-planner's question on a PLAN job (hub job 6f312a72, v3.117)

Only when the project's manager answers, never polled. Seed numbers, measured as above.

| Key | Runs/day | Rows/run | Rows/day |
|---|---:|---:|---:|
| `POST /d/v1/questions/{id}/answer` | 200 (at most) | 103 (bound 130) | 20,600 (bound 26,000) |

Runs: at most 20 manager runs per board and day, one answer each, on about 10 project boards (an assumption). The new check
is one project row by primary key, at most 200 rows a day. The rest is the write that every answer does; it had no entry
before.

`ci_headroom` goes from 0.71 to 0.72 for it (cap 3.55M -> 3.60M, projection about 3.57M), approved by BigBossSteven
(question 170b0624). `daily_limit` stays at 5,000,000 and no other bound changed.

## The PM log (hub job acf4b434, v3.122)

Seed numbers, measured as above, with 30 ended runs on the page and 21 managed projects in the lane.

| Key | Runs/day | Rows/run | Rows/day |
|---|---:|---:|---:|
| `POST /d/v1/boards/{id}/pm-log` | 800 | 5 (bound 6) | 4,000 (bound 4,800) |
| `GET /v1/boards/{id}/pm-log` | 60 | 67 (bound 84) | 4,020 (bound 5,040) |
| `GET /v1/boards/{id}/pm-log?after=` | 400 | 12 (bound 15) | 4,800 (bound 6,000) |
| `GET /v1/pm-log?lane=` | 20 | 188 (bound 235) | 3,760 (bound 4,700) |
| `GET /v1/pm-log?lane=&after=` | 60 | 104 (bound 130) | 6,240 (bound 7,800) |

Runs are assumptions: about 200 manager runs a day with four changes each; a log is open and visible for a few hours a day.
The website polls the log and no longer the chat, so `GET /v1/boards/{id}/chat` goes from 300 to 60 a day: 21,600 rows of
bound less. An owner message and a manager's log entry read 4 rows more for their row in the log (bounds 15 -> 20, 1,250
rows). The two reads of `GET /v1/jobs/closed` go from 262 to 240 (7,920 rows of bound less): a page never reads more than
limit + 1 jobs, 201. The rest comes from the free part of the budget. The five bounds are 1.2 to 1.26 times the measured
reads, so that the log fits beside the cost totals of v3.120 and the project fields of v3.121. `ci_headroom` and
`daily_limit` did not change.
