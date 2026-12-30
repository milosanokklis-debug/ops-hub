# @ops-hub/client

Typed calls, request signing and a small CLI for the ops-hub Shared contract (v3 as of 0.4.0). No runtime dependencies;
Node 20+ (Web Crypto Ed25519). Not on the public npm registry: it ships as a tarball on a GitHub release of the
private repo milosanokklis-debug/ops-hub.

## Install

```bash
gh release download client-v0.7.0 -R milosanokklis-debug/ops-hub -p 'ops-hub-client-*.tgz' --clobber
npm install ./ops-hub-client-0.7.0.tgz
```

(`gh` must be signed in to an account that can read the repo. npm cannot install a subfolder of a git repo, hence
the tarball.) Check it: `npx ops-hub health --url https://hub.example.com`.

## Device setup

```bash
npx ops-hub keygen                 # prints the public key; stores the private key in the OS keychain or a 0600 file it names
# a person registers it: POST /v1/devices {"name": "...", "lane": "personal|work", "public_key": "<printed key>"}
npx ops-hub set-device <device-id> --url https://hub.example.com
npx ops-hub call GET /tasks        # signed request to /d/v1/tasks
npx ops-hub call --print POST /heartbeat '{"running_jobs":0,"disk_free_gb":50}'   # print only, sends nothing
```

Key store: macOS Keychain (`security`), Linux Secret Service (`secret-tool`), else
`~/.config/ops-hub/device-key` (mode 0600). Force one with `OPS_HUB_KEY_STORE=file|keychain`.
Settings: `--url` or `OPS_HUB_URL`, `OPS_HUB_DEVICE_ID`, else `~/.config/ops-hub/config.json`.
`call` on a `/v1/...` path sends `CF-Access-Client-Id` / `CF-Access-Client-Secret` from the environment.

## Library

```ts
import { deviceClient, personClient, health, HubError } from "@ops-hub/client";

const hub = deviceClient({ baseUrl: "https://hub.example.com", deviceId, privateKey /* base64 PKCS#8 or CryptoKey */ });
const job = await hub.claim();          // Job, or null on 204
if (job) await hub.renew(job.id);       // throws HubError { status: 409, error, detail } if the lease was lost

const me = personClient({ baseUrl: "https://hub.example.com", headers: { "CF-Access-Client-Id": id, "CF-Access-Client-Secret": secret } });
await me.createJob({ lane: "work", repo, path, title, prompt, idempotency_key });
```

Device client: upsertTask, listTasks, patchTask, listJobs, listJobSummaries, listJobsPage, getJob, claim, renew, ask, report, complete, heartbeat.
Person client: upsertTask, listTasks, patchTask, createJob, listJobs, listJobSummaries, listJobsPage, getJob, answerQuestion, registerDevice, listDevices,
listEvents. Every non-2xx reply throws `HubError` with the hub's `status`, `error` and `detail`.

## Contract v2 calls (0.2.0)

Both clients: `taskProgress`, `quickToday`, `quickNext`, `quickDue`, `intake`, `registerPush`, `unregisterPush`,
`getSettings`, `setUsage`, `getUsage`, `getSchedule`, `createProposal`, `listProposals`, `listNotifications`,
`getNotification`. Person client only: `putSettings`, `putSchedule`, `decideProposal`, and `listEvents({ type })`.
The rules behind them are in `docs/contract.md` (v2).

## Conversation calls (0.3.0, contract v2.1)

Both clients: `getConversation(id)` (messages oldest first, `[]` for an unknown id) and
`addMessage(id, { role: "user" | "assistant" | "tool", text, data? })`, which returns the stored message.
Personal lane only: a work-lane device gets 403.

## Contract v3 job calls (0.4.0)

Both clients: `createJob({ ..., flow: "v3" })` (a draft; a device may create only v3 jobs, in its own lane),
`submitJob(id)`, `cancelJob(id, note?)`, `setFlag(id, { kind, reason })`, `clearFlag(id, kind)`, `answerQuestion(id, answer)` (a device
answers only `steven` questions of its lane) and `listJobs({ flag, state })`.
Device client only: `claim({ stage: "qualifying" | "approved" })` (`claim()` with no stage is the v1 claim),
`ask(id, text, audience?)`, `qualify(id, { handoff, brief, agent, tier, reasoning })` and
`progress(id, { text, issue_url?, pr_url?, step?, of?, session_ref?, branch? })`.
Person client only: `approveJob(id, note?)` and `rejectJob(id, note)`.
A v3 job may touch several repos: `createJob({ ..., related_repos })` and `qualify(id, { ..., related_repos })` set `related_repos`; `progress`, `report` and `complete` take `pr_urls`; jobs carry `related_repos`, `pr_urls` and `repos`.
v3 jobs carry `flow`, the v3 fields, `flags` and `progress`; v1 jobs keep the v1 fields only. Rules: `docs/contract.md` v3.

## Lane console calls (0.8.0, contract v3.16)

Person client: `getConsole(lane)`, `consoleMessages(lane, { after?, before?, limit? })`, `postConsoleMessage(lane, text)`,
`stopConsole(lane)` and `resetConsole(lane)`.
Device client (its own lane): `consolePending()` (poll about every 2 s), `consoleClaim()` (null on 204) and
`consoleTurn(token)`, whose calls send the turn token in `X-Console-Token`: `append(messages)`, `setState({ session_id?, status? })`,
`renew()`, `finish({ outcome, session_id?, detail? })`, and the job board of the lane: `listJobs`, `getJob`, `createJob`,
`submitJob`, `approveJob`, `rejectJob`, `cancelJob`, `setFlag`, `clearFlag`, `answerQuestion(jobId, questionId, answer)`.
Give the token only to the console process. Rules: `docs/contract.md` v3.16.

## Usage windows, runs and PRs (0.9.0, contract v3.18)

Both clients: `getUsageWindows({ lane? })`, `listRuns({ lane?, since?, running?, limit? })`,
`runSummary({ lane?, days: 1 | 7 })` and `listPrs({ lane?, since? })`. A device always gets its own lane.
Device client: `putUsageWindows({ windows, source, observed_at })` and `postRun(run)` (counts only; one row per
`run_key`). Rules: `docs/contract.md` v3.18.

## Console archives (0.10.0, contract v3.22)

Device turn (`consoleTurn(token)`): `archive({ session_id, reason: "idle" | "context", note? })`, `archives()` and
`archiveMessages(id, { limit? })`. Person client: `consoleArchives(lane)` and `consoleArchiveMessages(lane, id, { limit? })`.
Rules: `docs/contract.md` v3.22.

## Cancelled state (0.11.0, contract v3.24)

`JobState` includes `"cancelled"`: a cancelled job reads as `cancelled`, and `listJobs({ state: "cancelled" })` lists
them. Treat it as closed, like `failed`, but not as a failure. Rules: `docs/contract.md` v3.24.

## Drive, Qualifier chat and merge permission (0.12.0, contract v3.25)

`Job.drive` is `plan` or `auto` (absent from an older hub: treat it as `auto`); `createJob` takes `drive`. A person:
`setDrive(id, drive)`, `jobChat(id, { after?, before?, limit? })`, `postJobChat(id, text)`, `allowMerge(id, note?)`.
A device: `jobChat(id, { after })`, `appendJobChat(id, messages)` and `readJobChat(id, seq)` (the chat device only);
in a console turn, `setDrive` and `allowMerge` (owner turns only). Rules: `docs/contract.md` v3.25.
`allowMerge` and `Job.merge_allowed_at`/`merge_allowed_by` are legacy: kept for compatibility, no effect on merging
(a PLAN job merges like an AUTO job, per its mode, on green CI).

## After-merge items (0.51.0, contract v3.101)

`Job.after_merge` lists the steps (`"3"`) and Done-when items (`"done:2"`) proven only after the merge. A person, or a
console turn of the owner, replaces it with `setAfterMerge(id, { items, reason })`. Rules: `docs/contract.md` v3.101.

## Not achieved (0.52.0, contract v3.102)

`complete(id, { result: "not_achieved", note, question_id })` ends a held `local-builder` job whose steps could not run,
once BigBossSteven approved its `NOT ACHIEVED:` question. Rules: `docs/contract.md` v3.102.

## Managed projects and priorities (0.53.0, contract v3.103)

`createProject` takes `mode` (`classic` or `managed`) and `goal`; `patchProject(id, { goal?, mode? })` changes them. A
managed project starts only with a goal. `createJob` and `createProjectJob` take `priority` (0 to 3, default 2). Jobs
carry `priority` and `board_id`, projects `mode` and `goal`, all absent from an older hub. Rules: `docs/contract.md`
v3.103.

## Project limits (0.58.0, contract v3.108)

`patchProject(id, { limits: { rules, notes } })` sets what a managed project's manager may do without asking. For the owner
it becomes `Project.limits` with the next version; for a device it is `Project.limits_draft`, only while planning, and the
owner's `setProjectState(id, "active")` approves it. An older hub answers 422 and lacks both fields. Rules:
`docs/contract.md` v3.108.

## Owner steps on the site (0.60.0, contract v3.110)

`startCredential(device, name)` asks a device for a one-time key; poll `credential(id)` until it is `open`, then
`sendCredential(id, await seal(public_key, value, { command: id, device: device_id, name }))`. `seal` is in
`@ops-hub/client/seal`, which imports nothing from Node. On the device `ops-hub sealed-receive` prints the public key,
reads `{sealed, command, device, name}` as JSON on stdin and prints the value as a JSON string.
`branchRepairs(jobId)`, `approveBranchRepair(id, { tip, target })` and `declineBranchRepair(id)` are the owner's side of a
branch repair. An older hub answers 404. Rules: `docs/contract.md` v3.110.

## What a project's finish depends on, on its board (0.69.0, contract v3.121)

Each project of `listBoards()` carries `drive`, `updated_at`, `verify_requested_at` and, in `progress.sections`, how many
sections are in each state, as on `ProjectSummary`. An older hub sends none. Rules: `docs/contract.md` v3.121.

## Cost totals (0.68.0, contract v3.120)

`usage` and `usage_manual` of `getProject(id)` cover every run, also past the 30 days that run rows are kept, and carry
`runs_without_cost`: the ended runs that reported no cost. `usage_incomplete` is true when earlier runs were deleted before the
hub kept their numbers, so the real totals are higher. An older hub sends neither. Rules: `docs/contract.md` v3.120.

## Schedules on a board (0.66.0, contract v3.119)

Each job of `getBoard(id)` carries `scheduled`, as on `Job`: a held draft has it with `released_at` null, a job without a
schedule has null. An older hub sends no `scheduled`. Rules: `docs/contract.md` v3.119.

## The PM log (0.70.0, contract v3.122)

`getBoardPmLog(id, { before | after }?)` returns what a board's manager was woken for, did and said, newest first, with the
facts of its health (`health.state` null: not recorded yet). `getLanePmLog({ lane, before | after })` returns the logs of all
boards of a lane together. `before` is the last answer's `older`, `after` its `newest`. An older hub answers 404 to both.
Rules: `docs/contract.md` v3.122.

## Fast fixes (0.64.0, contract v3.115)

`getProject(id)` and `getBoard(id)` carry `fast_fixes`: the fast fixes of a managed project that have not ended, then the
newest 20 that have. A device writes them with `openFastFix` and `setFastFix`. An older hub sends no `fast_fixes` and
answers 404 to both calls. Rules: `docs/contract.md` v3.115.

## Managed mode (0.67.0, contract v3.118)

`getManagedMode()` tells a person whether AI-managed mode is ready to become the main one (four conditions with their
numbers) and the default mode of new projects. `setDefaultMode(mode, { confirm_not_ready? })` changes that default; only the
owner may, and turning `managed` on early without the flag answers 409 `not_ready`. An older hub answers 404 to both. Rules:
`docs/contract.md` v3.118.

## Ref deletions (0.61.0, contract v3.111)

`branchRepairs(jobId)` and `branchRepair(id)` also return a `RefDeletion` (`kind: "delete"`): one branch or `deleted/...` tag a
job asks the owner to delete. `approveRefDeletion(id, { ref, tip, commit })` approves it once, `declineBranchRepair(id)`
ends it. An older hub never returns one. Rules: `docs/contract.md` v3.111.

## The chat with a board's manager (0.63.0, contract v3.113)

`getBoardChat(id)` returns `messages` (the owner's, and the manager's replies with `reply_to` and maybe a `proposal`),
`memory` and `results`. `patchProject(id, proposal)` by the owner saves a proposal. An older hub answers 404. Rules, also
for a message that waits for its answer: `docs/contract.md` v3.113.

## Messages to a board's manager (0.59.0, contract v3.109)

`sendBoardMessage(id, text)` is the owner's message to the project manager of a managed project or a standing board;
anyone else gets 403 and a classic project 409. `getBoard(id)` returns `log`: the board's newest 20 entries, which are
its manager's log (standing boards) and the owner's messages. An older hub answers 404 and lacks `log`. Rules:
`docs/contract.md` v3.109.

## Boards (0.54.0, contract v3.104)

`listBoards({ lane? })` gives every board with its progress, what waits on the owner and the project manager's last
change. `getBoard(id)` gives one board's jobs by state, with `state_since`. `setJobPriority(id, priority)` and
`moveJob(id, boardId)` change a job; `consoleTurn(token)` has both for owner turns. An older hub answers 404. Rules:
`docs/contract.md` v3.104.

## Claude sign-in (0.55.0, contract v3.105)

`startClaudeLogin(deviceId)` asks a device to start `claude auth login`. Poll `claudeLogin(id)`: in state `open` its `url`
is the sign-in page; send the code that page shows with `sendClaudeLoginCode(id, code)`, then poll until `done`.
`cancelClaudeLogin(id)` ends it. No token passes the hub. Rules: `docs/contract.md` v3.105.

## MCP server sign-in (0.57.0, contract v3.107)

`startMcpLogin(deviceId, name)` does the same for an MCP server the device reported. Its page ends on an
`http://localhost:<port>/...` address that does not load: send that whole address with `sendClaudeLoginCode`.

## Items not met (0.56.0, contract v3.106)

`closeUnmet(id, { items, reason, follow_up? })` ends a merged job as `done` although its open after-merge items will not be
met; `Job.not_met` keeps them. For a person, or a console turn of the owner. An older hub answers 404. Rules:
`docs/contract.md` v3.106.

## Queue notes

- Every queue call (claim, renew, ask, report, complete, answerQuestion) returns the Job with its questions; claim
  returns null when nothing is ready. `report` needs a `note`.
- A job keeps state `questions` while any question is open; `report` cannot move it on until they are answered.
- When a job leaves its run (complete, or its lease expires), its open questions are closed: `answer` becomes
  `(closed: the job left this run unanswered)` and an event `question.closed` is written. Answering one gives 422.
- Lease expiry writes `job.lease_expired` with actor `hub`.

## Signature

Each device request carries `X-Device-Id`, `X-Timestamp` (Unix seconds) and `X-Signature`: base64 of the Ed25519
signature over

```
METHOD \n PATH \n TIMESTAMP \n lowercase-hex-sha256(body)
```

PATH is the full path as sent, **including the `/d/v1` base and the query string**, e.g.
`/d/v1/tasks?status=open`. An empty body hashes the empty string. `signRequest` and `canonicalString` do this;
the hub uses the same `canonicalString`. The public key sent to `POST /v1/devices` is base64 of the raw 32 bytes.
