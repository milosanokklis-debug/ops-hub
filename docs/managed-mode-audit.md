# Audit of the AI-managed project mode

What works, what is missing and what is broken in AI-managed projects, over the hub, the listener and the site.

| Repo | Commit |
|---|---|
| ops-hub | 80b7669 |
| ops-controller | 8969b93 |
| personal-planner | 9b7f172 |

How to read this file:

- All line numbers refer to these commits. A path without a repo name is in ops-hub; other paths start with the repo name.
- Every claim with a file and line was **read** there. A claim that was **run** says so and gives the command. "Not checked" says why.
- "Test" names the test that covers the row. "No test" means a search of that repo's test folder found none.
- The live hub was not read or changed for any number in this file.

## Test runs

All run on the owner's PC while it was busy with other work (load about 20 to 47 on 12 cores).

| Suite | Command | Exit code | Summary line |
|---|---|---|---|
| ops-hub, all checks | `bash scripts/verify.sh` | 0 | `Tests 1705 passed (1705)`, `Test Files 241 passed (241)` |
| personal-planner, all checks | `bash scripts/verify.sh` | 1 | `Tests 4 failed, 4716 passed (4720)`, `Test Files 2 failed, 460 passed (462)` |
| ops-controller, all checks | `bash scripts/verify.sh` | 0 | `Ran 4700 tests in 1643.830s`, `OK` |
| personal-planner, browser tests | `npm run e2e` | 0 | `213 passed (16.0m)`, `12 skipped` |

The failing tests, each run once more alone:

- personal-planner/tests/lab/builder.test.ts:92 (AC-7.5) is **flaky**. In the full run it stopped at the 5-second limit (`Test timed out in 5000ms`); alone it passed.
- personal-planner/tests/planner/agent-cli-isolation.test.ts:112 (AC-1.4, three times) **fails because of where it runs**, not because of the site. It fails again alone when the temp folder is below a home folder that has a `.claude` folder, as it is for hub jobs. With `TMPDIR=/tmp` the same file passes: `Tests 18 passed (18)`.

The 12 skipped browser tests, none of them a failure:

- 8 only take screenshots on request (personal-planner/tests/e2e/screenshots.spec.ts:13).
- 3 need the planner, which is off by default (personal-planner/tests/e2e/work-qa-flows.spec.ts:14 for two, personal-planner/tests/e2e/work-mode-projects.spec.ts:75 for the lane caps). So the default run does not cover those pages.
- 1 is for wide screens only (personal-planner/tests/e2e/fullscreen-console.spec.ts:31).

A browser run rewrites 46 tracked screenshots in personal-planner/docs/screenshots; they were restored after this one.

## Open jobs that change these rows

These are not on main, so the tables describe the code without them.

- Job 538b9154 (section `cost-totals`) will change table 4 and the cost remarks in table 3.
- Job 9dd4ea51 (section `kanban-redesign`) will change the Board, Kanban and Overview rows of table 3 and the site's cost rows of table 4.
- Job 7ad76d45 adds a job to a project from the Console: the Console cell of "Job in a project" in table 1.
- Job 291cdeff adds a Workflow page and its sidebar link: one more row in both parts of table 3.
- Job d557fd5b adds pause and resume: the pause rows of table 2.

## Table 1: ways to start work

"Console" is the lane console (`opsctl console`), which uses the hub's `/console` routes.

| Way | Site | Lane Console | API |
|---|---|---|---|
| Single job | Works. personal-planner/src/components/work-mode/new-job-form.tsx:63. Test: personal-planner/tests/work-mode/new-job-form.test.tsx:31 | Works. ops-controller/opsctl/console_cli.py:39. Test: ops-controller/tests/test_console_cli.py:116 | Works. src/routes/jobs/create.ts:12. Test: test/console-jobs.test.ts:49 |
| Job over related repos | Missing. The form has one repo field and sends one repo (personal-planner/src/components/work-mode/new-job-form.tsx:63). No test | Works, `--related` with `--repo`. ops-controller/opsctl/console_cli.py:173. Test: ops-controller/tests/test_console_cli.py:166 | Works, up to 5. src/routes/jobs/create.ts:30-33. Test: test/multi-repo-create.test.ts:19 |
| Managed project | Works, but the form has no goal field; the planner drafts it. personal-planner/src/components/work-mode/new-project-form.tsx:16-19. Test: personal-planner/tests/work-mode/new-project-form.test.tsx:84 | Missing as a choice. The command sends title, brief and repo only (ops-controller/opsctl/console_cli.py:62-66), so the project gets the hub's default mode. No test for a mode | Works. src/routes/projects.ts:132. Test: test/managed-projects.test.ts:23 |
| Classic project | Works. personal-planner/src/components/work-mode/new-project-form.tsx:17. Test: personal-planner/tests/work-mode/new-project-form.test.tsx:84 | Works only while the default mode is classic; same command and lines as above. Test: ops-controller/tests/test_console_cli.py:332 | Works. src/routes/projects.ts:132. Test: test/managed-projects.test.ts:146 |
| Workspace | Works. personal-planner/src/components/work-mode/new-workspace-form.tsx:31. Test: personal-planner/tests/work-mode/new-workspace-form.test.tsx:47 | Missing. The command has no kind (ops-controller/opsctl/console_cli.py:62-66). No test | Works, never managed. src/routes/projects.ts:126. Test: test/projects.test.ts:611 |
| Job in a project | Works, one repo, no related repos. personal-planner/src/components/work-mode/project-pane.tsx:363. Test: personal-planner/tests/work-mode/project-pane-ui.test.tsx:199 | Missing in the lane console: no such route in src/routes/console-jobs.ts:70-98 (job 7ad76d45, not on main). Works in a project's own console, src/routes/jobs/create.ts:49. Test: test/project-console.test.ts:66 | Works. src/routes/projects.ts:477. Test: test/projects.test.ts:165 |
| Repeating job | Works in a coding project, daily or weekly. personal-planner/src/components/work-mode/project-schedules.tsx:26. Test: personal-planner/tests/work-mode/project-schedules-ui.test.tsx:53. Missing for a workspace (personal-planner/src/components/work-mode/project-pane.tsx:190) and for a job outside a project | Works, `project schedule`. ops-controller/opsctl/console_cli.py:48-66. Test: ops-controller/tests/test_console_cli.py:375 | Works in a project, src/routes/projects.ts:578-630. Test: test/project-schedules.test.ts:25. A job outside a project can wait for a time or for another job, but a repeat is refused. Test: test/scheduled-jobs.test.ts:65 |

Notes on table 1:

- A timed job outside a project (`start_at`, `after`) has no field on the site and no flag in the Console; the Console can send it with `--json` only (ops-controller/opsctl/console_cli.py:39-47).
- The lane console's own instructions name creating jobs and projects, but not schedules, workspaces or modes, and say a project always starts with the Project-Planner (ops-controller/agents/lane-console.md).
- A repeating job always runs on the project's main repo, never on related repos (src/loops/scheduled.ts:89-92).

## Table 2: project states and moves

### Project states

"Hub" is the minute loop. "Device" is any agent on the PC, so the planner and the PM. The hub cannot tell a planner from a Builder: the split between agents is made by `opsctl` on the PC, not by the hub.

| Move | Who may | Guard | Test | Gap |
|---|---|---|---|---|
| New to planning | Owner, other person, device, Console | A repo is optional; a goal is not needed. src/routes/projects.ts:137-151 | test/projects.test.ts:15 | None |
| New to active (workspace) | Same | A workspace skips planning. src/routes/projects.ts:137-151 | test/projects.test.ts:611 | None |
| Planning to active (start) | Owner; other person or device only without a limits draft | At least one section, and a goal when managed: src/routes/projects.ts:327. A limits draft: owner only, src/routes/projects.ts:323 | test/managed-projects.test.ts:43, test/project-limits.test.ts:154 | A start without a goal is refused. A managed project without a limits draft can be started by a device, so without the owner (test/project-limits.test.ts:192) |
| Active to paused | Any person, device | src/routes/projects.ts:32 | test/projects.test.ts:125 | Running jobs go on; only new sections stop (src/projects.ts:117-118). Test: test/projects-tick.test.ts:91 |
| Paused to active | Any person, device | Same guard as a start, src/routes/projects.ts:321-327 | test/project-limits.test.ts:192 | None |
| Started back to planning | Owner for managed; any person for classic; never a device | src/routes/projects.ts:319-320 | test/managed-projects.test.ts:101 | None |
| Active to done, PLAN drive | Hub | Every section done or skipped. src/projects.ts:237-245 | test/projects-tick.test.ts:351 | No proof against the goal before the state is done. Only a check is queued, after it |
| Active to done, AUTO drive | Hub asks, then the PM's `finish` | src/projects.ts:226-236 and src/routes/projects.ts:520-534, with a proof text | test/projects.test.ts:570, test/projects-tick.test.ts:351 | The hub checks that the proof is text, not what it says (src/routes/projects.ts:530) |
| Any state to done | Any person | None: src/routes/projects.ts:319 stops only devices | No test of its own; test/project-schedules.test.ts:66 uses it as setup | Done with open sections, open jobs and no proof is possible. The site does not offer it (personal-planner/src/lib/ops/projects.ts:18-19) |
| Any state to archived | Any person, never a device | src/routes/projects.ts:319 | test/projects.test.ts:136 | Open jobs of the project are not cancelled by this move (src/routes/projects.ts:314-341) |
| Done or archived to active | Any person | Same guard as a start | No test | A finished AUTO project keeps its old verify mark, so it may finish without a new request (src/projects.ts:227) |

### Section states

| Move | Who may | Guard | Test | Gap |
|---|---|---|---|---|
| Ready to active | Hub, one at a time, or all marked ones | Active project only. src/projects.ts:247-263 | test/projects-tick.test.ts:27, test/projects-tick.test.ts:121 | None |
| Mark to start | Owner, person, device | Planning, active or paused; ready sections only. src/routes/projects.ts:446-474 | test/projects.test.ts:357 | On a planning or paused project nothing starts until the project does; the site shows the same "Start" button (personal-planner/src/components/work-mode/project-pane.tsx:73, personal-planner/src/components/work-mode/project-pane.tsx:150) |
| Active to done or failed | Hub, from the job's state | src/projects.ts:212-222 | test/projects-tick.test.ts:27 | None |
| Failed, dead job, AUTO | Hub retries 3 times, then HELPMEE | src/projects.ts:163-200 | test/projects-tick.test.ts:264, test/projects-tick.test.ts:318 | None |
| Failed, other cases | Owner, PM or person: retry | Failed only. src/routes/projects.ts:417-427 | test/projects.test.ts:185 | The dependents stay blocked and the project stays active until somebody acts. In a managed project the PM gets the failure first (ops-controller/opsctl/listen/project_manager.py:107-109; test: ops-controller/tests/test_board_pm.py:846) |
| Ready, blocked or failed to skipped | Owner, person, device | src/routes/projects.ts:430-440 | test/projects.test.ts:185 | A device may skip a section, and a skipped one counts as finished. If all are skipped, the project is done without a check (src/loops/checks.ts:41-48) |

### Who else touches a project

| Role | What it may do | Where |
|---|---|---|
| Planner | Doc, sections, goal and limits draft, only while planning for the last two | ops-controller/opsctl/projectcli.py:42-60, src/routes/projects.ts:381 |
| PM | New job, retry, raise a limit, answer, clear a flag, verify, finish | ops-controller/opsctl/projectcli.py:65-99, ops-controller/opsctl/pmcli.py:54 |
| Builder | Change notes for its own job; `project show` and `project doc` are refused for a Builder on a section job (run, see "What was not checked") | ops-controller/opsctl/projectcli.py:20-36 |
| Owner only | Limits, the goal of a started managed project, a start with a limits draft | src/routes/projects.ts:323, src/routes/projects.ts:379, src/routes/projects.ts:383 |
| Any person | Mode (only while planning), drive, label | src/routes/projects.ts:348, src/routes/projects.ts:377-378, src/routes/projects.ts:398 |

New jobs are accepted in a done, planning or paused project; only an archived one refuses them (src/routes/projects.ts:477-514, test: test/projects.test.ts:165). A schedule is skipped while the project is paused (src/loops/scheduled.ts:78, test: test/project-schedules.test.ts:54).

## Table 3: sidebar items and pages

The verdicts follow decisions 4 and 5 of the project doc.

- Decision 4: the sidebar keeps Dashboard, Kanban, Projects, Console, New job, Checks (only while something waits), Settings and the lane switch. All else is behind Settings, and old addresses keep working.
- Decision 5: Kanban is the one board. The older Board views go when Kanban or Projects shows the same information.

"Move behind Settings" means that the link leaves the sidebar; the page stays. "Move first" means that something would be lost if it went today. Where the code speaks against a decision, the row says so and a finding (16, 17 or 18) explains it.

### Sidebar

All in personal-planner/src/components/work-mode/shell.tsx.

| Item | Line | Verdict | Reason | Where else its content lives | Test |
|---|---|---|---|---|---|
| Dashboard | 172 | Keep | Start page of a lane, with usage | "Needs you" is also on Overview | personal-planner/tests/work-mode/dashboard-ui.test.tsx:75 |
| Board | 173 | Remove, after a move | Third view of the same jobs | Jobs: Kanban. Move first: idea form, Projects timeline, Done view, and one view of all jobs of a lane | personal-planner/tests/work-mode/board-page.test.tsx:47 |
| Kanban | 174 | Keep | The one board with columns, priority and PM chat | Nowhere else | personal-planner/tests/e2e/work-mode-kanban.spec.ts:66 |
| Overview | 175 | Move behind Settings | Decision 4 | Nowhere else: the only view of all boards of all lanes with goal and PM (finding 16) | personal-planner/tests/work-mode/overview-pane.test.tsx:29 |
| Checks | 176 | Keep, only while something waits | Decision 4. Today it shows whenever the hub has checks at all (personal-planner/src/lib/ops/checks.ts:119-121) | A mark on Board and job page. The results need a link from Settings while nothing waits | personal-planner/tests/e2e/work-mode-checks.spec.ts:123 |
| Console | 177 | Keep | Full console; the Dashboard embeds a smaller one | Dashboard | personal-planner/tests/work-mode/console-ui.test.tsx:95 |
| New job | 178 | Keep | The way to start a single job | Nowhere else | personal-planner/tests/work-mode/sidebar-redesign-ui.test.tsx:27 |
| Agents | 179 | Move behind Settings | Reference and timer settings, not daily work | Nowhere else | personal-planner/tests/e2e/work-mode-agents.spec.ts:5 |
| Connections | 180 | Move behind Settings | Set up once, looked at when something expires | Nowhere else | personal-planner/tests/work-mode/connections-ui.test.tsx:40 |
| Tasks | 181 | Move behind Settings | Decision 4 | Planner page `/ops/tasks`, hidden while the planner is off. A daily list, so finding 17 | personal-planner/tests/e2e/work-mode-tasks.spec.ts:11 |
| Hub repos (hub lane) | 184 | Move behind Settings | A list that rarely changes | Nowhere else | personal-planner/tests/work-mode/hub-repos-ui.test.tsx:28 |
| Admin (hub lane) | 185 | Move behind Settings | Costs, devices, health, auditors | Nowhere else | personal-planner/tests/work-mode/hub-admin-ui.test.tsx:206 |
| Projects and Jobs buttons | 188-198 | Projects: keep. Jobs: move first | Decision 4 names Projects only | See "Live jobs list" | personal-planner/tests/work-mode/sidebar-projects-ui.test.tsx:37 |
| Collapse | 201-207 | Keep | A control of the sidebar, not a place to go | Nowhere else | personal-planner/tests/e2e/work-mode.spec.ts:184 |
| Motion switch | 208 | Move behind Settings | A setting | Nowhere else | personal-planner/tests/work-mode/motion-toggle-ui.test.tsx:27 |
| Concierge | 209 | Keep, as part of the lane switch | Decision 4 does not name it (finding 18) | Nowhere else; `/ops/chat` is another chat, see below | personal-planner/tests/work-mode/concierge-ui.test.tsx:100 |
| Lane links | 210-216 | Keep | Switch the lane | Nowhere else | personal-planner/tests/e2e/work-mode.spec.ts:12 |
| "All projects and new" | 248 | Keep | Only link to the projects page and the new project form | Nowhere else | personal-planner/tests/e2e/work-mode-projects.spec.ts:16 |
| Project list | 252-260 | Keep | Goes to each project | Projects page | personal-planner/tests/work-mode/sidebar-projects-ui.test.tsx:24 |
| Live jobs list | 235-245 | Move first | Decision 4 does not name it | Kanban shows one board at a time; this is the only list of all open jobs of a lane besides the Board (finding 18) | personal-planner/tests/work-mode/sidebar-jobs-ui.test.tsx:17 |

### Pages of Work Mode

All under personal-planner/src/app/(work-mode)/ops/. 22 page files.

| Page file | Verdict | Reason | Where its information and actions live instead | Test |
|---|---|---|---|---|
| voice/page.tsx | Keep | The installed app starts here (personal-planner/public/manifest.webmanifest:4), though no sidebar item links to it | Nowhere else | personal-planner/tests/work-mode/voice-page.test.tsx:8 |
| work-mode/page.tsx | Keep | Dashboard | Partly Overview | personal-planner/tests/work-mode/dashboard-ui.test.tsx:75 |
| work-mode/agents/page.tsx | Move behind Settings | Reference | Nowhere else | personal-planner/tests/work-mode/agents-pane-ui.test.tsx:10 |
| work-mode/agents/[id]/page.tsx | Move behind Settings | Goes with Agents; also starts an agent run | Nowhere else | personal-planner/tests/work-mode/agent-detail-ui.test.tsx:32 |
| work-mode/agents/timers/page.tsx | Move behind Settings | Times and limits of the timer agents | Nowhere else | personal-planner/tests/e2e/work-mode-timer-agents.spec.ts:9 |
| work-mode/board/page.tsx | Remove, after a move | Same jobs as Kanban | Jobs: kanban/[id]. Move first: idea form, Projects timeline, Done view, and one view of all jobs of a lane | personal-planner/tests/e2e/work-mode-board.spec.ts:15 |
| work-mode/checks/page.tsx | Keep | Only list of check results and owner steps; its link shows only while something waits (decision 4) | A mark on the job page | personal-planner/tests/work-mode/checks-pane.test.tsx:75 |
| work-mode/concierge/page.tsx | Keep | Chat over all lanes | Nowhere else | personal-planner/tests/work-mode/concierge-ui.test.tsx:100 |
| work-mode/connections/page.tsx | Move behind Settings | Set up once | Nowhere else | personal-planner/tests/work-mode/connections-ui.test.tsx:40 |
| work-mode/console/page.tsx | Keep | Full console | Dashboard has a smaller one | personal-planner/tests/e2e/work-mode.spec.ts:67 |
| work-mode/hub-admin/page.tsx | Move behind Settings | Costs, health, auditors | Nowhere else | personal-planner/tests/e2e/hub-admin.spec.ts:35 |
| work-mode/hub-repos/page.tsx | Move behind Settings | Rarely changes | Nowhere else | personal-planner/tests/work-mode/hub-repos-ui.test.tsx:28 |
| work-mode/job/[id]/page.tsx | Keep | Approve, answer, retry, handoff | Nowhere else | personal-planner/tests/e2e/work-mode.spec.ts:90 |
| work-mode/kanban/page.tsx | Keep | Sends you to the lane's general board | Nowhere else | personal-planner/tests/e2e/work-mode-kanban.spec.ts:66 |
| work-mode/kanban/[id]/page.tsx | Keep | One board with its PM chat | Nowhere else | personal-planner/tests/e2e/work-mode-kanban.spec.ts:29 |
| work-mode/new/page.tsx | Keep | New job form | Nowhere else | personal-planner/tests/work-mode/new-job-form.test.tsx:31 |
| work-mode/overview/page.tsx | Move behind Settings | Decision 4 | Nowhere else: all boards with goal, progress and PM (finding 16) | personal-planner/tests/work-mode/overview-pane.test.tsx:29 |
| work-mode/project/[id]/page.tsx | Keep | Doc, sections, retry, skip, schedules, usage | Nowhere else | personal-planner/tests/work-mode/project-pane-ui.test.tsx:129 |
| work-mode/projects/page.tsx | Keep | New project, new workspace, usage cap | Nowhere else | personal-planner/tests/e2e/work-mode-projects.spec.ts:13 |
| work-mode/readiness/page.tsx | Move behind Settings | The default mode is a setting; linked only from Overview (personal-planner/src/components/work-mode/overview-pane.tsx:34) | Nowhere else | personal-planner/tests/work-mode/readiness-pane.test.tsx:50 |
| work-mode/repo/[repo]/page.tsx | Keep | Jobs of one repo with filters; no sidebar item, linked from the Dashboard and job page | Nowhere else | personal-planner/tests/e2e/work-mode.spec.ts:256 |
| work-mode/tasks/page.tsx | Move behind Settings | Decision 4 | `/ops/tasks` with the planner on; otherwise nowhere else (finding 17) | personal-planner/tests/e2e/work-mode-tasks.spec.ts:11 |

### Pages of the planner

All under personal-planner/src/app/(app)/ops/. 9 page files. With the planner off, which is the default, all nine lead to Work Mode (personal-planner/src/proxy.ts:26-28, personal-planner/src/lib/planner-flag.ts:7-11), so what lives only there cannot be reached.

| Page file | Verdict | Reason | Only page with this when the planner is on? | Test |
|---|---|---|---|---|
| activity/page.tsx | Move first | Event log with filters | Yes | personal-planner/tests/ops/activity.test.ts:54 (hub reads) |
| approvals/page.tsx | Remove, after a check | Proposals to approve | No: work-mode/tasks/page.tsx reads the same list (personal-planner/src/app/(work-mode)/ops/work-mode/tasks/page.tsx:14) | No test of the page |
| chat/page.tsx | Move first | The planner's own Concierge chat | Yes: work-mode/concierge is a console of the hub, not this chat | personal-planner/tests/e2e/planner-hidden.spec.ts:4 (only that it is hidden) |
| inbox/page.tsx | Move first | HELPMEE and notices | Yes, as one list; HELPMEE also shows on the Dashboard and Overview | personal-planner/tests/ops/inbox.test.ts:56 (hub reads) |
| jobs/page.tsx | Move first | Jobs of the personal and work lanes | Jobs: no, Kanban has them. The device list: Yes | personal-planner/tests/ops/jobs-page.test.tsx:45 |
| jobs/[id]/page.tsx | Remove | One job | No: work-mode/job/[id]/page.tsx shows it | personal-planner/tests/ops/job-detail.test.tsx:25 |
| schedule/page.tsx | Keep | Week plan, goals, estimates: a planner page, not a hub page | Yes | personal-planner/tests/ops/schedule.test.ts:27 (planning code) |
| settings/page.tsx | Move first | Quiet hours, thresholds, device rights, speech, push | Yes, apart from the usage caps, which the projects page also sets | personal-planner/tests/ops/settings-form.test.tsx:28 |
| tasks/page.tsx | Move first | Open tasks of all lanes | Yes for the work and hub lanes; work-mode/tasks shows the personal lane | personal-planner/tests/ops/tasks-page.test.tsx:24 |

Before `jobs/[id]` or `inbox` goes, these links to them must change: personal-planner/src/components/ops/coding-form.tsx:63, personal-planner/src/components/ops/jobs-panel.tsx:65, personal-planner/src/components/ops/helpmee-panel.tsx:19, personal-planner/src/lib/ops/agents.ts:125.

## Table 4: the path of a run's cost

| Step | Where | Query or rule | Left out or changed here | Test |
|---|---|---|---|---|
| 1. The PC reads the cost | ops-controller/opsctl/runs.py:63-93 | Sum of the costs in the run's log | A log without a result gives 0, not "unknown" | ops-controller/tests/test_runs.py:47, ops-controller/tests/test_runs.py:65 |
| 2. The role name | ops-controller/opsctl/runs.py:22-24 | `manager` and `pm` are sent as `scribe` | The PM's cost cannot be told from the Scribe's by role | No test of the cost effect |
| 3. A job's run is sent | ops-controller/opsctl/listen/stages.py:65-77 | Job id, role, cost | A failed send is logged, not repeated | ops-controller/tests/test_run_rows.py:40, ops-controller/tests/test_run_rows.py:120 |
| 4. A console run is sent | ops-controller/opsctl/console.py:252-281 | No job id, also for a project's own console | It is in no project's total | ops-controller/tests/test_run_rows.py:172 |
| 5. Stored in `agent_runs` | src/routes/runs.ts:38-83 | One row per PC and run | A cost may be empty | test/runs.test.ts:26 |
| 6. Deleted after 30 days | src/routes/runs.ts:173-183 | `started_at` older than 30 days | Everything that sums `agent_runs` shrinks | test/runs.test.ts:250 |
| 7. Summed per day in `usage_daily`, kept 365 days | src/usage.ts:13-39 | Per day, agent, role, lane, repo, model, project | An empty cost becomes 0 (src/usage.ts:25). Only yesterday and today are computed again (src/usage.ts:14), so a run that ends later than the day after its start keeps its numbers from before | test/usage-rollup.test.ts:23 |
| 8. Project total (API) | src/routes/projects.ts:59-62 | `TOTAL(cost_usd)` of `agent_runs` joined to the project's jobs, split in change jobs and the rest | Runs over 30 days old, runs without a job; an empty cost counts as 0 | test/projects.test.ts:233 |
| 9. Lane summary (API) | src/routes/runs.ts:147-170 | Runs that ended in 1 or 7 days, or since a time of at most 30 days ago | Running runs. An empty cost becomes 0. `projects` counts plan and section jobs, not change jobs (src/routes/runs.ts:165) | test/runs.test.ts:155, test/runs.test.ts:191 |
| 10. Admin usage (API) | src/routes/admin.ts:40-43 | `usage_daily` by one key | The newest runs, up to 15 minutes | test/admin-usage.test.ts:17 |
| 11. Cost per job, readiness (API) | src/readiness.ts:111-138 | All runs of closed jobs of a mode, divided by done jobs | Counts jobs without a cost and says how many (src/readiness.ts:33-40) | test/managed-mode-readiness.test.ts:198, test/managed-mode-readiness.test.ts:208 |
| 12. Auditors (API) | src/routes/auditors.ts:107-108 | Own cost from `usage_daily`, cost of fixes from `agent_runs` | The two sides cover different times: 365 and 30 days | test/auditors-api.test.ts:149 |

Where the owner sees a cost:

| Screen or command | Source step | Left out | Test |
|---|---|---|---|
| Project page, "Usage" (closed by default) | 8. personal-planner/src/lib/ops/projects-shape.ts:94-99 | As step 8. Change jobs stand apart as "Manual (your jobs, not counted)" although the PM and schedules also make them | personal-planner/tests/work-mode/projects.test.ts:27 |
| Project page, weekly share | 9. personal-planner/src/lib/ops/projects-shape.ts:110-120 | Change jobs | personal-planner/tests/work-mode/projects.test.ts:32 |
| Dashboard, token use by role | 9. personal-planner/src/lib/ops/work-mode-usage-stats.ts:98-109 | Rows for QA, planner, Scribe (with PM), auditor, Taskmaster and timer agents (personal-planner/src/lib/ops/work-mode-usage-stats.ts:65 and 101); the total above includes them | personal-planner/tests/work-mode/usage-stats.test.ts:49 |
| Dashboard, cost trend | Last 30 runs. personal-planner/src/lib/ops/work-mode-usage-stats.ts:245-265 | Every older run, so busy days are cut | personal-planner/tests/work-mode/usage-panels-ui.test.tsx:136 |
| Hub Admin, Cost | 10. personal-planner/src/components/work-mode/hub-admin-panels.tsx:126-168 | As step 10. The only screen with a project's cost over 30 days | personal-planner/tests/work-mode/hub-admin-ui.test.tsx:103 |
| Readiness, cost per job | 11. personal-planner/src/components/work-mode/readiness-pane.tsx:91-118 | As step 11 | personal-planner/tests/work-mode/readiness-pane.test.tsx:50 |
| Concierge, "cost today" per lane | 9. personal-planner/src/lib/ops/concierge-status.ts:46 | As step 9 | personal-planner/tests/work-mode/concierge-status.test.ts:55 |
| PC: weekly project cap | 9. ops-controller/opsctl/projectcap.py:8-18 | Change jobs, so they can go past the cap | ops-controller/tests/test_projectcap.py:21 |
| PC: efficiency check | ops-controller/opsctl/efficiency.py:60-66 | Unknown numbers | ops-controller/tests/test_efficiency.py:53 |
| Job page, Kanban, Overview, Board, projects list | None | No cost is shown at all | No test |

## Table 5: classic mode

### Branches that name classic

Run in each repo: `grep -rnwi classic` over the source folders. These are all hits.

| Where | What it does | Used today by |
|---|---|---|
| src/project-mode.ts:1-11 | The two modes; classic is the default unless the owner set another | Every new project without a named mode |
| src/routes/projects.ts:104 | A hub-improver proposal is always classic | The monthly hub-improver job |
| src/routes/projects.ts:132 (with :107 and :126) | A workspace is always classic | Every workspace |
| src/routes/projects.ts:327 | Classic starts without a goal | Every classic start and workspace |
| src/routes/projects.ts:398 | Another person may set the goal of a started classic project | Classic projects |
| src/routes/boards.ts:41, src/routes/boards.ts:259 | Board type; no PM chat on a classic board | Classic boards and workspaces |
| src/readiness.ts:115, src/readiness.ts:119, src/readiness.ts:137-138 | Compares the cost of managed with classic | Readiness page |
| packages/client/src/types.ts:521, 522, 531, 546, 571, 586, 643 | Types and comments | Site |
| migrations/0069_managed_projects.sql:2 | Column default and allowed values | Every project row; applied files are not edited |
| ops-controller/opsctl/managed.py:8, 43, 48, 52 | "Adds nothing" for jobs outside managed projects | Every classic, workspace and loose job |
| ops-controller/opsctl/agents.py:319 | Comment: a classic session keeps its table entry | Resumed classic jobs |
| ops-controller/opsctl/listen/stages.py:552 | Picks the classic launch | Every classic and loose job |
| ops-controller/opsctl/listen/board_pm.py:14, 198 | Comments: no PM for classic; the classic manager stops when a project becomes managed | Classic projects |
| ops-controller/opsctl/limits.py:76-77 | No limits for classic | Classic projects |
| ops-controller/opsctl/prlimit.py:3 | Comment: classic jobs have no pull request limit | Classic and loose jobs |
| ops-controller/opsctl/roles.json:11 | `ops-builder` is open for classic | Every classic and loose build |
| ops-controller/opsctl/roles.py:3, 14 | The allowed mode names | Role table |
| ops-controller/opsctl/listener.py:244, ops-controller/opsctl/jobcli.py:1287 | A project whose mode cannot be read counts as classic | Any job while the hub read fails |
| personal-planner/src/lib/ops/projects.ts:44 | Accepts the two modes | New project form |
| personal-planner/src/components/work-mode/new-project-form.tsx:17, 24, 28, 29 | The choice and its default | New project form |
| personal-planner/src/lib/ops/managed-mode.ts:33, 38 | Classic when the default cannot be read | New project form |
| personal-planner/src/components/work-mode/readiness-pane.tsx:15, 69, 84, 116-119, 177, 178 | Texts and the switch back | Readiness page |
| personal-planner/src/app/api/ops/managed-mode/route.ts:22 | Accepts the two modes | Readiness page |
| personal-planner/src/lib/ops/pm-chat-shape.ts:16 | Comment: classic has no PM | Kanban page |

Not a branch: ops-controller/plugins/kit-design/skills/shadcn/design-system.md:64 names a look of a component library. ops-controller/README.md:11 and ops-controller/CLAUDE.md:29 are docs. packages/client/README.md documents the client package, and packages/client/test/managed-mode.test.ts and packages/client/test/managed-projects.test.ts are its tests; they change together with the types.

Branches that act on "managed" without the word classic, so a removal must visit them too: src/loops/checks.ts:22, src/routes/fast-fixes.ts:77, src/routes/projects.ts:320-324, ops-controller/opsctl/listen/project_manager.py:107-147, ops-controller/opsctl/listener.py:241-264, personal-planner/src/lib/ops/plan-approval.ts:8.

### Agent files

| Agent file | Used today by | Do managed projects still use it? | Do workspaces? | Verdict |
|---|---|---|---|---|
| ops-controller/agents/project-planner.md | Plan jobs of classic projects (ops-controller/opsctl/agents.py:40) | No: `managed-planner` from the role table (ops-controller/opsctl/agents.py:42; test: ops-controller/tests/test_managed_planners.py:65). The hub still shows the old name | No: a workspace has no plan job | Move first: only after no classic project is planning |
| ops-controller/agents/project-qualifier.md | Section and change jobs of classic projects | No: `job-planner` (ops-controller/opsctl/agents.py:42) | Yes: a workspace is classic and its jobs are change jobs | Keep |
| ops-controller/agents/project-manager.md | Faults of classic projects (ops-controller/opsctl/listen/project_manager.py:110-114) | No: the PM gets them (ops-controller/opsctl/listen/project_manager.py:107-109) | No: a fault needs the project's plan job (ops-controller/opsctl/listen/project_manager.py:103-104) and a workspace has none | Move first: only after no classic project is active |
| ops-controller/agents/project-scribe.md | The doc of every project (ops-controller/opsctl/listen/project_scribe.py:55-115) | Yes | Only when a workspace job merges a PR, which a job without a repo does not; the other triggers need sections (ops-controller/opsctl/listen/project_scribe.py:94-115) | Keep |
| ops-controller/agents/builder.md | Installed as `ops-builder` (ops-controller/opsctl/setup.py:339); builds that do not come from the table | No: `builder` from the role table | Workspace jobs run `local-builder` | Keep: every loose job builds with `ops-builder` |

## The project doc's bullets

Version 1 of the project doc lists these under "What reading the code showed". All were checked by reading the code.

| # | What the doc says | Result | Proof |
|---|---|---|---|
| 1 | The hub takes `mode`, `goal` and `kind` on `POST /console/projects`, but `opsctl console project create` offers only title, brief and repo. A Console project therefore takes the default mode, which is classic unless the owner switched it. | **Confirmed.** | The route uses the same function as the site (src/routes/console-jobs.ts:93, src/routes/projects.ts:120-127). The command has three options (ops-controller/opsctl/console_cli.py:63-66) and sends only those and the lane (ops-controller/opsctl/console_cli.py:214-216). Default: src/routes/projects.ts:132, src/project-mode.ts:8-11 |
| 2 | Run costs are deleted after 30 days, and a project's usage is summed from those rows at read time. A project older than 30 days shows too little. | **Confirmed, with an addition.** The cost is not lost: `usage_daily` keeps it per project for 365 days, but the project page does not read it. | src/routes/runs.ts:173-183, src/routes/projects.ts:59-62, src/usage.ts:13-39 |
| 3 | The Kanban board switcher lists the boards of every lane. | **Confirmed.** | personal-planner/src/components/work-mode/kanban-switcher.tsx:30, personal-planner/src/lib/ops/kanban-shape.ts:74-75; test: personal-planner/tests/work-mode/kanban.test.tsx:124 |
| 4 | The sidebar holds up to about 20 items and has no Settings entry. The Readiness page is linked only from Overview. | **Confirmed.** It is exactly 20 in the hub lane, without the list column: 10 links, 2 for the hub lane, 2 list buttons, Collapse, Motion, Concierge and 3 lanes. | personal-planner/src/components/work-mode/shell.tsx:172-216, personal-planner/src/components/work-mode/overview-pane.tsx:34 |
| 5 | Board, Kanban, Overview and Projects show overlapping lists. | **Confirmed, but the overlap is partial.** Board shows the jobs of a whole lane, Kanban those of one board with the newest 20 done and 20 other closed jobs, Overview one card per board with what waits for the owner, and Projects one row per project. | src/routes/boards.ts:21-24, personal-planner/src/components/work-mode/overview-pane.tsx:39-46, personal-planner/src/lib/ops/kanban-shape.ts:53-61 |
| 6 | Classic branches remain in all three repos. Workspaces and projects proposed by hub-improver are forced to classic. | **Confirmed.** | Table 5; src/routes/projects.ts:104, src/routes/projects.ts:126-132 |
| 7 | The readiness cost condition compares managed with classic jobs, so it has nothing to compare with once classic is gone. | **Corrected.** Workspaces are stored as classic, so their jobs stay on the classic side. Without classic coding projects the condition compares managed coding jobs with workspace jobs, or says "not enough data" while fewer than 10 are done. Then the page can never say "ready". | src/readiness.ts:112-119 has no filter on the kind; src/readiness.ts:137, src/readiness.ts:142 |
| 8 | These are findings from reading. Nothing was run. | **Still true for bullets 1 to 7:** they were checked by reading. The test suites were run, see "Test runs". | "Test runs" |

## Findings, worst first

"Owner" is the person who uses the hub.

| # | What goes wrong for the owner | Proof | Section |
|---|---|---|---|
| 1 | A managed project in PLAN drive becomes "done" as soon as its sections are, without anyone proving that its goal is met. Only AUTO waits for the PM's proof. | src/projects.ts:237-245 against src/projects.ts:226-236; test/projects-tick.test.ts:351 | improvement idea |
| 2 | A project's cost falls again after 30 days, because its total is summed from runs that are deleted then. A long project looks cheaper than it was. The hub keeps the same cost per project for 365 days, but the project page does not read it. | src/routes/projects.ts:59-62, src/routes/runs.ts:175, src/usage.ts:22 | `cost-totals` |
| 3 | A project's cost is too low from the start: runs of its own console carry no job, so no project total has them. | ops-controller/opsctl/console.py:252-281, src/routes/projects.ts:61 | `cost-totals` |
| 4 | A run whose cost is unknown shows as $0, not as unknown. Only the readiness page says how many jobs lack a cost. | src/routes/projects.ts:60, src/usage.ts:25, ops-controller/opsctl/runs.py:63-93 | `cost-totals` |
| 5 | What the PM costs cannot be seen. The PC files it under the Scribe, and the Dashboard's list by role leaves the Scribe out, so the rows do not add up to the total. | ops-controller/opsctl/runs.py:24, personal-planner/src/lib/ops/work-mode-usage-stats.ts:65, personal-planner/src/lib/ops/work-mode-usage-stats.ts:101 | `cost-totals` |
| 6 | Jobs the PM or a schedule adds to a project are change jobs. The weekly project cap does not count them, and the page calls them "your jobs". | src/routes/runs.ts:165, ops-controller/opsctl/projectcap.py:15, personal-planner/src/lib/ops/projects-shape.ts:94-99 | `cost-totals` |
| 7 | "Start" on a section of a planning project, managed too, starts nothing: it marks the section until the project starts. The owner may think that work began. | personal-planner/src/components/work-mode/project-pane.tsx:73, personal-planner/src/components/work-mode/project-pane.tsx:150, src/routes/projects.ts:453, src/routes/projects.ts:469 | improvement idea |
| 8 | With the planner off, which is the default, these cannot be reached: the event log, the inbox, the device list, quiet hours, thresholds, device rights and push. They must move before their pages go. | personal-planner/src/proxy.ts:26-28, personal-planner/src/lib/planner-flag.ts:2-11 | `sidebar-settings` |
| 9 | From the Console the owner cannot choose a managed project, a goal or a workspace, and cannot add a job to a project. The default mode decides without saying so. | ops-controller/opsctl/console_cli.py:62-66, src/routes/console-jobs.ts:70-98, src/project-mode.ts:8-11 | `console-forms` |
| 10 | On the site a job over several repos, a job at a later time and a job after another job cannot be made, although the API can. | personal-planner/src/components/work-mode/new-job-form.tsx:63, src/routes/jobs/create.ts:14 | `console-forms` |
| 11 | The project page shows neither goal nor mode, and once the project started it has no link to its Kanban board, where the PM chat is. | personal-planner/src/components/work-mode/project-pane.tsx:84-111 | improvement idea |
| 12 | Any signed-in person can set a project to done through the API with open sections, open jobs and no proof. The site does not offer it. | src/routes/projects.ts:319, src/routes/projects.ts:326-327 | improvement idea |
| 13 | A managed project whose planner drafted no limits can be started by the PC's device key, so without the owner's approval. No `opsctl` command that does this was found, so the gap is in the hub's guard only. | src/routes/projects.ts:322-323, test/project-limits.test.ts:192 | improvement idea |
| 14 | A repeating job of a paused project is skipped, not caught up, and always runs on the main repo only. | src/loops/scheduled.ts:78, src/loops/scheduled.ts:89-92 | improvement idea |
| 15 | Classic cannot simply be removed: workspaces are classic, loose jobs use the classic Builder and `project-qualifier` still serves workspaces. | src/routes/projects.ts:132, ops-controller/opsctl/agents.py:40 | `remove-classic` |
| 16 | Against decision 4: with Overview behind Settings and a Kanban switcher for one lane only, no daily page lists what waits on the boards of all lanes. The Dashboard shows one lane, and the Concierge tells it only when asked. | personal-planner/src/components/work-mode/overview-pane.tsx:20-46, personal-planner/src/components/work-mode/kanban-switcher.tsx:30, personal-planner/src/components/work-mode/concierge-pane.tsx:196-205 | `sidebar-settings` |
| 17 | Against decision 4: Tasks is a daily list of the personal lane. Behind Settings it takes more steps, and with the planner off there is no other page for it. | personal-planner/src/components/work-mode/shell.tsx:181, personal-planner/src/proxy.ts:26-28 | `sidebar-settings` |
| 18 | Decision 4 names neither the Concierge nor the list of live jobs. The Concierge is the only chat over all lanes, and the live jobs list is, besides the Board, the only list of a lane's open jobs. If both go, a loose job is found only by opening the right board. | personal-planner/src/components/work-mode/shell.tsx:209, personal-planner/src/components/work-mode/shell.tsx:235-245, src/boards.ts:22-26 | `sidebar-settings` |
| 19 | Decision 5 cannot be done yet: the Board's idea form, timeline, Done view and its view of a whole lane have no other home. | personal-planner/src/components/work-mode/shell.tsx:173, src/routes/boards.ts:24 | `remove-old-views` |
| 20 | The readiness page compares the cost of managed jobs with that of workspace jobs too. Without classic coding projects it compares only those, or never gets to "ready". | src/readiness.ts:112-119, src/readiness.ts:137 | `remove-classic` |
| 21 | The Agents page lists the classic project agents but not the PM, the managed planner, the job-planner or the managed Builder. | personal-planner/src/lib/ops/agents.ts:25-125, ops-controller/opsctl/agents.py:42 | `managed-only` |
| 22 | The Console's instructions leave out schedules, workspaces and modes, so it may say that it cannot do what it can. | ops-controller/agents/lane-console.md, ops-controller/opsctl/console_cli.py:48-66 | `console-forms` |
| 23 | A done project still takes new jobs, and its state stays "done" while they run. | src/routes/projects.ts:477-514 | improvement idea |
| 24 | The cost trend on the Dashboard uses only the last 30 runs, so a busy lane may see only its last days. The chart does say "last 30 runs". | personal-planner/src/lib/ops/work-mode-usage-stats.ts:245-265 | `cost-totals` |
| 25 | The site's full checks fail on a hub job's PC although the site is fine: three tests depend on where the temp folder is, and one stops at 5 seconds when the PC is busy. A Builder may lose time on it or overlook a real failure. | personal-planner/tests/planner/agent-cli-isolation.test.ts:112, personal-planner/tests/lab/builder.test.ts:92 | improvement idea |
| 26 | The default browser tests skip the lane caps, because their test needs the planner, which is off by default. | personal-planner/tests/e2e/work-mode-projects.spec.ts:75 | `site-e2e` |

## What was not checked

- The live hub: no numbers of real projects or costs were read, as the task asks.
- `opsctl project show` and `opsctl project doc` are refused for a Builder on a section job (run: "builder on a section job may not run"). The bullets, decisions 4 and 5 and the section keys came from BigBossSteven instead (doc version 1); the rest of the doc was not seen.
- Not read in detail: the job page's pane, the Connections, Hub repos and Admin panes, the Concierge pane and the Board's timeline. Their rows in table 3 rest on the page files, the sidebar and the tests named there.
