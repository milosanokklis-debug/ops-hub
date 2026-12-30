import { importPrivateKey, signRequest } from "./sign.js";
import type {
  Board, BoardChat, BoardEntry, BoardOverview, BoardPmLog, LanePmLog, PmLogCursor, Priority,
  Agent, AgentsInfo, ClaimStage,
  Estimate, GrafanaUsage, JobHistoryFilter, InfraReviewInput, JobProof, JobProofInput,
  JobHistoryItem,
  Console, ConsoleAppendResult, ConsoleClaim, ConsoleFinishInput, ConsoleMessage, ConsoleMessageInput, ConsoleMessagesQuery, ConsolePending, ConsoleStateInput,
  ConciergeConsole, ConciergeMessage, ConsoleArchive, ConsoleArchiveInput,
  Changes, Command, CommandInput, PcAgent, PcAgentName, PcAgentPut, PcAgentRunRequest, PcAgentVersion, ClaudeLogin, CredentialRequest, BranchRepair, RefDeletion, Connection, ConnectionInput, ConnectionSource, ConnectionTestResult, CompleteInput, ConversationMessage, DeviceUpdate, UpdateResult, Device, DeviceInput, FlagInput, FlagKind, HeartbeatInput, ClosedJob, ClosedJobFilter, JobFilter, JobPage, JobPageFilter, JobProgressInput, JobSummary, NotAchievedInput, QualifyInput, RaiseModeInput, HubEvent, HubNotification, IntakeSource, Job, JobInput, MessageInput, ProgressInput, Proposal,
  Lane, ProposalInput, ProposalState, PushRegisterInput, PushToken, Question, QuickAnswer, ReportInput, Schedule, ScheduleInput, ScheduleSynced,
  Settings, Task, TaskFilter, TaskInput, TaskPatch, UsageInput, UsageState,
  AgentRun, DeviceUsage, JobPr, ReopenInput, RunFilter, RunInput, RunSummary, AfterMergeInput, CloseUnmetInput, SettlePrInput, UnfinishedPr, UsageWindowsInput,
  Drive, JobChatInput, JobChatMessage, JobChatSummary,
  CheckFilter, CheckFixInput, CheckFixResult, CheckResultInput, ClaimedCheck, JobCheck, JobCheckStatus, OwnerTodo, OwnerTodoFilter, OwnerTodoInput,
  ConsoleProject, Project, ProjectChangeInput, ProjectDocInput, ProjectInput, ProjectJobInput, ProjectPatch, ProjectSectionInput, ProjectState, ProjectSummary, ProposeProjectInput,
  FastFix, FastFixInput, FastFixStep,
  ManagedMode, ProjectMode,
} from "./types.js";

/** A non-2xx reply. error/detail come from the hub's JSON error body. */
export class HubError extends Error {
  /** v3.73: `field` names the body field a 422 refused, when the hub says. */
  constructor(readonly status: number, readonly error: string, readonly detail: string, readonly field?: string) {
    super(`${status} ${error}: ${detail}`);
    this.name = "HubError";
  }
}

type Fetch = typeof fetch;
type Query = Record<string, string | number | boolean | undefined>;

function withQuery(path: string, q?: Query): string {
  if (!q) return path;
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) if (v !== undefined) p.set(k, String(v));
  const s = p.toString();
  return s ? `${path}?${s}` : path;
}

const seg = (id: string) => encodeURIComponent(id);

async function parse<T>(res: Response): Promise<T> {
  if (res.status === 204) return null as T;
  const text = await res.text();
  let body: unknown = null;
  let parsed = true;
  try { body = text ? JSON.parse(text) : null; } catch { parsed = false; }
  if (res.ok && !parsed) throw new HubError(res.status, "bad_response", `expected JSON, got: ${text.slice(0, 200)}`);
  if (!res.ok) {
    const b = (body ?? {}) as { error?: string; detail?: string; field?: string };
    throw new HubError(res.status, b.error ?? "http_error", b.detail ?? (text.slice(0, 200) || res.statusText), b.field);
  }
  return body as T;
}

type Send = <T>(method: string, path: string, body?: unknown) => Promise<T>;

function taskCalls(send: Send) {
  return {
    upsertTask: (t: TaskInput) => send<Task>("POST", "/tasks/upsert", t),
    listTasks: (f?: TaskFilter) => send<Task[]>("GET", withQuery("/tasks", f as Query)),
    patchTask: (id: string, p: TaskPatch) => send<Task>("PATCH", `/tasks/${seg(id)}`, p),
    /** v3.43: the hub's change stamp; changed is true when seq differs from since (or since is missing). 404 before v3.43. */
    changes: (since?: number) => send<Changes>("GET", withQuery("/changes", { since })),
    /** v3.6: optional filters flag (active flag kind) and state. */
    listJobs: (f?: JobFilter) => send<Job[]>("GET", withQuery("/jobs", f as Query)),
    /** v3.15: compact items (id, lane, repo, title, state, pr_url, lease_expires_at, flags, open_questions) in one array. */
    listJobSummaries: (f?: JobFilter) => send<JobSummary[]>("GET", withQuery("/jobs", { ...f, fields: "summary" } as Query)),
    /** v3.15: keyset paging, `{jobs, next_cursor}` (next_cursor null on the last page); `fields: "summary"` gives summaries. */
    listJobsPage: ((f?: JobPageFilter) => send<JobPage<Job | JobSummary>>("GET", withQuery("/jobs", { limit: 100, ...f } as Query))) as {
      (f: JobPageFilter & { fields: "summary" }): Promise<JobPage<JobSummary>>;
      (f?: JobPageFilter): Promise<JobPage<Job>>;
    },
    /** v3.32: the lane's done jobs, newest first, with steps, builder and wall minutes, rejects, retries and estimate. */
    jobHistory: (f?: JobHistoryFilter) => send<JobHistoryItem[]>("GET", withQuery("/jobs/history", f as Query)),
    /** v3.95: a lane's done (and cancelled) jobs by completion date, newest first, undated last. 404 before v3.95. */
    closedJobs: (f?: ClosedJobFilter) => send<JobPage<ClosedJob>>("GET", withQuery("/jobs/closed", f as Query)),
    /** v3.97: the Taskmaster's checks, at most 100 per lane and state: waiting ones longest waiting first, others newest first. 404 before v3.97. */
    listChecks: (f?: CheckFilter) => send<{ checks: (JobCheck & { job_title: string })[] }>("GET", withQuery("/checks", f as Query)),
    /** v3.97: whether the job is checked, its checks, fix jobs and owner to-dos. */
    jobCheck: (jobId: string) => send<JobCheckStatus>("GET", `/jobs/${seg(jobId)}/check`),
    /** v3.97: steps only the owner can do, newest first, at most 100 per lane and state. */
    listOwnerTodos: (f?: OwnerTodoFilter) => send<{ todos: (OwnerTodo & { job_title: string })[] }>("GET", withQuery("/owner-todos", f as Query)),
    /** v3.64: the work lane's combined Grafana free-plan numbers over live jobs with an infra estimate, without `exclude`. */
    grafanaUsage: (exclude?: string) => send<GrafanaUsage & { jobs: number }>("GET", withQuery("/infra/grafana-usage", exclude ? { exclude } : undefined)),
    /** One job by id, the same shape as a listJobs item (404 if unknown or in another lane). */
    getJob: (id: string) => send<Job>("GET", `/jobs/${seg(id)}`),
    // v3: jobs (both bases)
    /** flow v3 creates a draft; a device may create only v3 jobs in its own lane. */
    createJob: (j: JobInput) => send<Job>("POST", "/jobs", j),
    submitJob: (id: string) => send<Job>("POST", `/jobs/${seg(id)}/submit`),
    /** Retires a job that is not terminal (it reads as cancelled, note "cancelled: ..."); a terminal job is returned unchanged. */
    /** A person approves or rejects any job; a device only its own personal jobs with device_self_approve on (v3.11). */
    approveJob: (id: string, note?: string) => send<Job>("POST", `/jobs/${seg(id)}/approve`, note === undefined ? {} : { note }),
    rejectJob: (id: string, note: string) => send<Job>("POST", `/jobs/${seg(id)}/reject`, { note }),
    cancelJob: (id: string, note?: string) => send<Job>("POST", `/jobs/${seg(id)}/cancel`, { note }),
    setFlag: (id: string, f: FlagInput) => send<Job>("POST", `/jobs/${seg(id)}/flags`, f),
    clearFlag: (id: string, kind: FlagKind) => send<Job>("POST", `/jobs/${seg(id)}/flags/${seg(kind)}/clear`),
    /** A person answers any question; a device steven questions of its lane (v3.5), owner questions of its lane's jobs with the lane's device_answer switch on (v3.11, v3.13), and owner questions of its lane's needs_answers jobs (Qualifier questions, v3.17). */
    answerQuestion: (id: string, answer: string) => send<Job>("POST", `/questions/${seg(id)}/answer`, { answer }),
    /** v3.25: a PLAN job's chat; after: read forward from a seq, before: back in history; default the latest 200, oldest first. A device reads its own lane. */
    jobChat: (id: string, q?: ConsoleMessagesQuery) => send<JobChatMessage[]>("GET", withQuery(`/jobs/${seg(id)}/chat`, q as Query)),
    // v2
    taskProgress: (id: string, p: ProgressInput) => send<Task>("POST", `/tasks/${seg(id)}/progress`, p),
    quickToday: () => send<QuickAnswer>("GET", "/quick/today"),
    quickNext: () => send<QuickAnswer>("GET", "/quick/next"),
    quickDue: () => send<QuickAnswer>("GET", "/quick/due"),
    intake: () => send<IntakeSource[]>("GET", "/intake"),
    registerPush: (p: PushRegisterInput) => send<PushToken>("POST", "/push/register", p),
    unregisterPush: (token: string) => send<{ ok: true }>("POST", "/push/unregister", { token }),
    getSettings: () => send<Settings>("GET", "/settings"),
    /** A device sets its own lane; a person gives lane. */
    setUsage: (u: UsageInput) => send<UsageState>("PUT", "/usage", u),
    /** v3.67 */
    agents: () => send<AgentsInfo>("GET", "/agents"),
    getUsage: () => send<UsageState[]>("GET", "/usage"),
    getSchedule: (q: { from: string; to: string }) => send<Schedule>("GET", withQuery("/schedule", q)),
    createProposal: (p: ProposalInput) => send<Proposal>("POST", "/proposals", p),
    listProposals: (q?: { state?: ProposalState; /** person only */ lane?: Lane }) => send<Proposal[]>("GET", withQuery("/proposals", q)),
    listNotifications: (q?: { since?: string; state?: HubNotification["state"] }) => send<HubNotification[]>("GET", withQuery("/notifications", q)),
    getNotification: (id: string) => send<HubNotification>("GET", `/notifications/${seg(id)}`),
    // v2.1: conversation history (personal lane)
    /** The conversation's messages, oldest first; [] for an unknown id. */
    getConversation: (id: string) => send<ConversationMessage[]>("GET", `/conversations/${seg(id)}`),
    /** Appends a message (creating the conversation on first use) and returns it. */
    addMessage: (id: string, m: MessageInput) => send<ConversationMessage>("POST", `/conversations/${seg(id)}/messages`, m),
    // v3.18 (a device always reads its own lane; asking for the other lane is 403)
    /** Each PC's last 5-hour and 7-day usage windows. */
    getUsageWindows: (q?: { lane?: Lane }) => send<DeviceUsage[]>("GET", withQuery("/usage/windows", q)),
    /** Agent runs, newest first; running only with `running: true`; one agent's only with `agent` (v3.72). */
    listRuns: (q?: RunFilter) => send<AgentRun[]>("GET", withQuery("/runs", q && { ...q, running: q.running === undefined ? undefined : q.running ? 1 : 0 })),
    /** Token and cost totals by role, job and repo for runs that ended in the last 1 or 7 days. */
    runSummary: (q: { lane?: Lane; days: 1 | 7 } | { lane?: Lane; since: string }) => send<RunSummary>("GET", withQuery("/runs/summary", q)),
    /** The PR record: PRs that opened, merged or closed since `since` (all when not given). */
    listPrs: (q?: { lane?: Lane; since?: string }) => send<JobPr[]>("GET", withQuery("/prs", q)),
    /** v3.98: the newest 20 unsettled PRs of done jobs. */
    unfinishedPrs: (q?: { lane?: Lane }) => send<UnfinishedPr[]>("GET", withQuery("/prs", { ...q, unfinished: "1" })),
    /** v3.98: records that a PR of the job merged, or is dropped with a reason, so it no longer holds `done`. */
    settlePr: (id: string, p: SettlePrInput) => send<Job>("POST", `/jobs/${seg(id)}/prs/settle`, p),
    // v3.104 boards: a device reads only its own lane's
    /** Every standing board and every project that is not archived, with its progress and what waits on the owner. */
    listBoards: (q?: { lane?: Lane }) => send<BoardOverview[]>("GET", withQuery("/boards", q)),
    /** One board by project id or standing board id: its open jobs and its newest closed ones, by state. */
    getBoard: (id: string) => send<Board>("GET", `/boards/${seg(id)}`),
    /** v3.109: the owner's message to the manager of a managed project or a standing board (anyone else is 403). */
    sendBoardMessage: (id: string, text: string) => send<BoardEntry>("POST", `/boards/${seg(id)}/messages`, { text }),
    /** v3.113: the owner's conversation with the board's manager, the board's memory and what the manager did lately. */
    getBoardChat: (id: string) => send<BoardChat>("GET", `/boards/${seg(id)}/chat`),
    /** v3.122: what the board's manager was woken for, did and said, newest first, and its health. An older hub answers 404. */
    getBoardPmLog: (id: string, q?: PmLogCursor) => send<BoardPmLog>("GET", withQuery(`/boards/${seg(id)}/pm-log`, q)),
    /** v3.122: the logs of every board of one lane together. */
    getLanePmLog: (q: { lane: Lane } & PmLogCursor) => send<LanePmLog>("GET", withQuery("/pm-log", q)),
    /** A device only on a standing board or in a managed project (403 otherwise). */
    setJobPriority: (id: string, priority: Priority) => send<Job>("POST", `/jobs/${seg(id)}/priority`, { priority }),
    /** Moves an open job to another board of its lane; a plan or section job stays (409). A device as setJobPriority. */
    moveJob: (id: string, boardId: string) => send<Job>("POST", `/jobs/${seg(id)}/board`, { board_id: boardId }),
    // v3.27 projects (a device reads and writes only its own lane's)
    /** A project in PLAN drive with its planning job (qualifying, PLAN); a replay of the key returns the same project. */
    createProject: (p: ProjectInput) => send<Project>("POST", "/projects", p),
    /** Summaries with section counts by state, newest update first. */
    listProjects: (q?: { lane?: Lane; state?: ProjectState }) => send<ProjectSummary[]>("GET", withQuery("/projects", q)),
    getProject: (id: string) => send<Project>("GET", `/projects/${seg(id)}`),
    /** v3.103: sets the goal or the mode; v3.108: the limits. */
    patchProject: (id: string, p: ProjectPatch) => send<Project>("PATCH", `/projects/${seg(id)}`, p),
    putProjectDoc: (id: string, d: ProjectDocInput) => send<Project>("PUT", `/projects/${seg(id)}/doc`, d),
    /** Replaces the plan; a started section stays, with only its title and summary changeable. */
    setProjectSections: (id: string, sections: ProjectSectionInput[], estimate?: Estimate) => send<Project>("PUT", `/projects/${seg(id)}/sections`, estimate ? { sections, estimate } : { sections }),
    /** A device may only start (planning to active), pause and resume. */
    setProjectState: (id: string, state: ProjectState) => send<Project>("POST", `/projects/${seg(id)}/state`, { state }),
    /** A failed section drops its job; the hub starts it again. */
    retrySection: (id: string, key: string) => send<Project>("POST", `/projects/${seg(id)}/sections/${seg(key)}/retry`, {}),
    /** A ready, blocked or failed section counts as finished for its dependents. */
    skipSection: (id: string, key: string) => send<Project>("POST", `/projects/${seg(id)}/sections/${seg(key)}/skip`, {}),
    /** v3.39: marks ready sections to start together; on an active project they start at once (build limits queue them). */
    startSections: (id: string, keys: string[]) => send<Project>("POST", `/projects/${seg(id)}/sections/start`, { keys }),
    /** A job started by hand in the project (project_role change), not counted toward the usage cap. v3.68: `pm:` keys (the project manager) are capped at 3 per project in 24 h (429 `manager_limit`). */
    createProjectJob: (id: string, j: ProjectJobInput) => send<Job>("POST", `/projects/${seg(id)}/jobs`, j),
    addProjectChange: (id: string, ch: ProjectChangeInput) => send<Project>("POST", `/projects/${seg(id)}/changes`, ch),
    /** v3.77: the manager's final verification passed; an active AUTO project goes done with its proof (409 not_ready otherwise). */
    finishProject: (id: string, proof: string) => send<Project>("POST", `/projects/${seg(id)}/finish`, { proof }),
  };
}

export interface DeviceClientOptions {
  baseUrl: string;
  deviceId: string;
  /** A CryptoKey, or base64 PKCS#8 as stored by `ops-hub keygen`. */
  privateKey: CryptoKey | string;
  fetch?: Fetch;
}

/** Calls under /d/v1, each signed with the device key. */
export function deviceClient(o: DeviceClientOptions) {
  const base = o.baseUrl.replace(/\/+$/, "");
  const f = o.fetch ?? fetch;
  let key: Promise<CryptoKey> | undefined;
  const sender = (extra?: Record<string, string>): Send => async (method, path, body) => {
    key ??= typeof o.privateKey === "string" ? importPrivateKey(o.privateKey) : Promise.resolve(o.privateKey);
    const full = `/d/v1${path}`;
    const text = body === undefined ? "" : JSON.stringify(body);
    const headers: Record<string, string> = { ...(await signRequest({ deviceId: o.deviceId, privateKey: await key, method, path: full, body: text })), ...extra };
    if (body !== undefined) headers["content-type"] = "application/json";
    return parse(await f(base + full, { method, headers, body: body === undefined ? undefined : text }));
  };
  const send = sender();
  return {
    ...taskCalls(send),
    /** v3.115: records a fast fix; a replay of the same fast PR returns the stored one. */
    openFastFix: (f: FastFixInput) => send<FastFix>("POST", "/fast-fixes", f),
    /** v3.115: the next step of a fast fix; one out of order is 409. */
    setFastFix: (id: string, step: FastFixStep) => send<FastFix>("POST", `/fast-fixes/${seg(id)}`, step),
    /**
     * The oldest ready (v1) job in this device's lane under a 10-minute lease, or null when there is none.
     * v3.3: with a stage, the oldest qualifying job (state stays qualifying) or approved job (moves to building).
     */
    claim: (q?: { stage: ClaimStage; exclude_projects?: boolean; agent?: Agent; exclude_repos?: string[] }) => send<Job | null>("POST", "/queue/claim", q),
    /** v3.65: the hub-improver audit job this device runs proposes its one hub project (key `hub-improver:<job id>`). */
    proposeProject: (id: string, p: ProposeProjectInput) => send<Project>("POST", `/queue/${seg(id)}/project`, p),
    renew: (id: string) => send<Job>("POST", `/queue/${seg(id)}/renew`),
    /** v3.5: audience owner or steven (default: owner for v1 and qualifying jobs, steven while building). */
    ask: (id: string, text: string, audience?: "owner" | "steven") => send<Job>("POST", `/queue/${seg(id)}/ask`, audience ? { text, audience } : { text }),
    /** v3.4: the Qualifier's handoff and brief; the job moves to awaiting_approval. */
    qualify: (id: string, q: QualifyInput) => send<Job>("POST", `/queue/${seg(id)}/qualify`, q),
    /** v3.8: appends to the job's progress log. */
    progress: (id: string, p: JobProgressInput) => send<Job>("POST", `/queue/${seg(id)}/progress`, p),
    /** The holder raises its job's mode to critical (never lowers it); the reason goes in the progress log. */
    raiseMode: (id: string, p: RaiseModeInput) => send<Job>("POST", `/queue/${seg(id)}/mode`, p),
    report: (id: string, r: ReportInput) => send<Job>("POST", `/queue/${seg(id)}/report`, r),
    /** v3.64: QA Kevin's final infra numbers (or BigBossSteven's task approval) on a work-lane building or review job. */
    putInfraReview: (id: string, r: InfraReviewInput) => send<Job>("PUT", `/jobs/${seg(id)}/infra-review`, r),
    /** v3.78: records a proof on a building or review job of this device's lane; 409 `proof_cap` past 300. */
    addJobProof: (id: string, p: JobProofInput) => send<JobProof>("POST", `/jobs/${seg(id)}/proofs`, p),
    /** v3.78: the job's proofs, oldest first. */
    jobProofs: (id: string) => send<{ proofs: JobProof[] }>("GET", `/jobs/${seg(id)}/proofs`),
    /** v3.98: a done job (or this device's review job) with an open PR goes back to a Builder; 409 when it may not. */
    reopenJob: (id: string, r: ReopenInput) => send<Job>("POST", `/jobs/${seg(id)}/reopen`, r),
    /** v3.98: 409 `prs_open` for done while one of several PRs is neither merged nor dropped. */
    complete: (id: string, c: CompleteInput | NotAchievedInput) => send<Job>("POST", `/queue/${seg(id)}/complete`, c),
    /** v3.97: the lane's next check with its one-time token, or null. `idle` false: only one that has waited 6 hours. */
    claimCheck: (idle: boolean) => send<ClaimedCheck | null>("POST", "/checks/claim", { idle }),
    /** v3.97: back to waiting for an hour, uncounted; `failed`: the run ended without a result, which counts as a try. */
    releaseCheck: (id: string, r: { token: string; reason: string; failed?: boolean }) => send<JobCheck>("POST", `/checks/${seg(id)}/release`, r),
    /** v3.97: settles the check; 422 `refused_outcome` when the hub cannot accept the outcome. */
    settleCheck: (id: string, r: CheckResultInput) => send<JobCheck>("POST", `/checks/${seg(id)}/result`, r),
    /** v3.97: files a fix job for a problem, or links the open job that covers it. */
    fixCheck: (id: string, f: CheckFixInput) => send<CheckFixResult>("POST", `/checks/${seg(id)}/fix`, f),
    /** v3.97: records a step only the owner can do; the same fingerprint again returns the stored one. */
    addOwnerTodo: (jobId: string, t: OwnerTodoInput) => send<OwnerTodo>("POST", `/jobs/${seg(jobId)}/owner-todos`, t),
    /** v3.25: the device that last claimed the job's qualifying stage appends the Qualifier's output to the chat. */
    appendJobChat: (id: string, messages: JobChatInput[]) => send<JobChatSummary>("POST", `/queue/${seg(id)}/chat`, { messages }),
    /** v3.25: marks the owner's chat messages up to seq as read (never backwards). */
    readJobChat: (id: string, seq: number) => send<JobChatSummary>("POST", `/queue/${seg(id)}/chat/read`, { seq }),
    heartbeat: (h: HeartbeatInput) => send<{ ok: true }>("POST", "/heartbeat", h),
    /** v3.18: this PC's usage windows; an older observed_at than the stored one changes nothing. */
    putUsageWindows: (u: UsageWindowsInput) => send<DeviceUsage>("PUT", "/usage/windows", u),
    /** v3.18: upserts one agent run (one row per run_key); counts only. */
    postRun: (r: RunInput) => send<AgentRun>("POST", "/runs", r),
    /** v3.12: the oldest pending command of this device (now running), or null when there is none (204). */
    claimCommand: () => send<Command | null>("POST", "/commands/claim"),
    /** v3.12: the result of a claimed command; 409 when it is already done (count it delivered). */
    commandResult: (id: string, r: UpdateResult) => send<Command>("POST", `/commands/${seg(id)}/result`, r),
    /** v3.12: the result of a timer or manual run (command_id null). */
    postUpdate: (r: UpdateResult) => send<{ ok: true; received_at: string }>("POST", "/updates", r),
    /** v3.66: replaces this device's connection set (v3.71: only the rows of `source`, default opsctl); with commandId it also closes that connections command. */
    reportConnections: (connections: ConnectionInput[], commandId?: string, source?: ConnectionSource) =>
      send<{ ok: true; received_at: string; command_done: boolean }>("POST", "/connections", {
        connections, ...(commandId ? { command_id: commandId } : {}), ...(source ? { source } : {}),
      }),
    // v3.16 lane console (the device's own lane)
    /** Cheap poll (about every 2 s): whether a claim would get work now, and whether to stop the running turn. */
    consolePending: () => send<ConsolePending>("GET", "/console/pending"),
    /** Claims the next turn: its token, the session to resume and the waiting messages; null on 204. */
    consoleClaim: (c: { terminal?: number; console?: "concierge" } = {}) => send<ConsoleClaim | null>("POST", "/console/claim", c),
    /** Calls of one claimed turn; each sends the turn token in X-Console-Token on top of the signature. */
    consoleTurn: (token: string) => {
      const t = sender({ "X-Console-Token": token });
      const job = (id: string) => `/console/jobs/${seg(id)}`;
      return {
        append: (messages: ConsoleMessageInput[]) => t<ConsoleAppendResult>("POST", "/console/messages", { messages }),
        setState: (s: ConsoleStateInput) => t<{ state: Console["state"]; stop: boolean }>("POST", "/console/state", s),
        finish: (f: ConsoleFinishInput) => t<Console>("POST", "/console/finish", f),
        renew: () => t<{ expires_at: string; state: Console["state"]; stop: boolean }>("POST", "/console/renew", {}),
        listJobs: (q?: JobFilter & { fields?: "summary"; limit?: number; cursor?: string }) => t<Job[]>("GET", withQuery("/console/jobs", q as Query)),
        getJob: (id: string) => t<Job>("GET", job(id)),
        /** A v3 draft in the console's lane, created_by console:<lane>. */
        createJob: (j: JobInput) => t<Job>("POST", "/console/jobs", j),
        submitJob: (id: string) => t<Job>("POST", `${job(id)}/submit`, {}),
        /** Any awaiting_approval job of the lane; no Setting needed. */
        approveJob: (id: string, note?: string) => t<Job>("POST", `${job(id)}/approve`, note === undefined ? {} : { note }),
        rejectJob: (id: string, note: string) => t<Job>("POST", `${job(id)}/reject`, { note }),
        cancelJob: (id: string, note?: string) => t<Job>("POST", `${job(id)}/cancel`, note === undefined ? {} : { note }),
        setFlag: (id: string, fl: FlagInput) => t<Job>("POST", `${job(id)}/flags`, fl),
        clearFlag: (id: string, kind: FlagKind) => t<Job>("POST", `${job(id)}/flags/${seg(kind)}/clear`, {}),
        /** Any open question (owner or steven) of the job. */
        answerQuestion: (jobId: string, questionId: string, answer: string) => t<Job>("POST", `${job(jobId)}/questions/${seg(questionId)}/answer`, { answer }),
        /** v3.25, owner turns only (an event turn is 403): before approval. */
        setDrive: (id: string, drive: Drive) => t<Job>("POST", `${job(id)}/drive`, { drive }),
        /** v3.104, owner turns only */
        setJobPriority: (id: string, priority: Priority) => t<Job>("POST", `${job(id)}/priority`, { priority }),
        /** v3.104, owner turns only; a project console's turn is 403 wrong_project. */
        moveJob: (id: string, boardId: string) => t<Job>("POST", `${job(id)}/board`, { board_id: boardId }),
        /** v3.25, owner turns only: lets a PLAN job merge. */
        allowMerge: (id: string, note?: string) => t<Job>("POST", `${job(id)}/allow-merge`, note === undefined ? {} : { note }),
        /** v3.101, owner turns only */
        setAfterMerge: (id: string, p: AfterMergeInput) => t<Job>("POST", `${job(id)}/after-merge`, p),
        /** v3.106, owner turns only */
        closeUnmet: (id: string, p: CloseUnmetInput) => t<Job>("POST", `${job(id)}/close-unmet`, p),
        /** v3.64, owner turns only: approves the job's infra cost (never Grafana). */
        approveInfra: (id: string, note?: string) => t<Job>("POST", `${job(id)}/infra-approve`, note === undefined ? {} : { note }),
        /** v3.36: a project in PLAN drive in the console's lane, created_by console:<lane>. */
        createProject: (p: ProjectInput) => t<Project>("POST", "/console/projects", p),
        listProjects: (q?: { state?: ProjectState }) => t<ProjectSummary[]>("GET", withQuery("/console/projects", q)),
        /** v3.76, project console turns only (a lane terminal's turn is 409 not_project_console). */
        project: () => t<ConsoleProject>("GET", "/console/project"),
        /** v3.76: a note in the turn's project log, by console:<lane>. */
        projectNote: (text: string) => t<Project>("POST", "/console/project/changes", { text }),
        // v3.22 archives of the lane's console sessions
        archive: (a: ConsoleArchiveInput) => t<ConsoleArchive>("POST", "/console/archive", a),
        archives: () => t<ConsoleArchive[]>("GET", "/console/archives"),
        /** The archive's owner and console text messages, oldest first (limit default 200, max 500). */
        archiveMessages: (id: string, q?: { limit?: number }) => t<ConsoleMessage[]>("GET", withQuery(`/console/archives/${seg(id)}/messages`, q as Query)),
      };
    },
    /** v3.92: what a live concierge turn (its token) may do in one lane; the hub logs every write as concierge.action. */
    conciergeLane: (token: string, lane: Lane) => {
      const t = sender({ "X-Console-Token": token });
      const at = `/concierge/lanes/${lane}`;
      const job = (id: string) => `${at}/jobs/${seg(id)}`;
      return {
        listJobs: (q?: JobFilter & { fields?: "summary"; limit?: number; cursor?: string }) => t<Job[]>("GET", withQuery(`${at}/jobs`, q as Query)),
        getJob: (id: string) => t<Job>("GET", job(id)),
        /** A draft; a drive or schedule field is 422. */
        createJob: (j: JobInput) => t<Job>("POST", `${at}/jobs`, j),
        submitJob: (id: string) => t<Job>("POST", `${job(id)}/submit`, {}),
        answer: (jobId: string, questionId: string, answer: string) => t<Job>("POST", `${job(jobId)}/questions/${seg(questionId)}/answer`, { answer }),
        approveJob: (id: string, note?: string) => t<Job>("POST", `${job(id)}/approve`, note === undefined ? {} : { note }),
        rejectJob: (id: string, note: string) => t<Job>("POST", `${job(id)}/reject`, { note }),
        retryJob: (id: string) => t<Job>("POST", `${job(id)}/retry`, {}),
        cancelJob: (id: string, note?: string) => t<Job>("POST", `${job(id)}/cancel`, note === undefined ? {} : { note }),
        /** An owner message into terminal 1 of the lane's console. */
        relay: (text: string) => t<ConsoleMessage>("POST", `${at}/console/messages`, { text }),
        /** The lane console's state and its text and error messages after a seq. */
        console: (after: number) => t<Console & { messages: ConsoleMessage[] }>("GET", withQuery(`${at}/console`, { after })),
      };
    },
  };
}

export interface PersonClientOptions {
  baseUrl: string;
  /** Extra headers, e.g. CF-Access-Client-Id / CF-Access-Client-Secret for a service token. */
  headers?: Record<string, string>;
  fetch?: Fetch;
}

/** Calls under /v1 (behind Cloudflare Access). */
export function personClient(o: PersonClientOptions) {
  const base = o.baseUrl.replace(/\/+$/, "");
  const f = o.fetch ?? fetch;
  const send: Send = async (method, path, body) => {
    const headers: Record<string, string> = { ...o.headers };
    if (body !== undefined) headers["content-type"] = "application/json";
    return parse(await f(`${base}/v1${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }));
  };
  return {
    ...taskCalls(send),
    registerDevice: (d: DeviceInput) => send<Device>("POST", "/devices", d),
    listDevices: () => send<Device[]>("GET", "/devices"),
    /** since: an event id (later ids) or an ISO time (later events); type: one event type (v2). */
    listEvents: (q?: { since?: string; type?: string }) => send<HubEvent[]>("GET", withQuery("/events", q)),
    putSettings: (s: Partial<Settings>) => send<Settings>("PUT", "/settings", s),
    /** v3.118: whether AI-managed mode is ready to become the main one, and the default mode of new projects. */
    getManagedMode: () => send<ManagedMode>("GET", "/managed-mode"),
    /** v3.118: owner only. 409 not_ready when a condition of managed mode is not met and confirm_not_ready is not true. */
    setDefaultMode: (default_mode: ProjectMode, o?: { confirm_not_ready?: boolean }) => send<ManagedMode>("PUT", "/managed-mode", { default_mode, ...o }),
    putSchedule: (s: ScheduleInput) => send<ScheduleSynced>("PUT", "/schedule", s),
    /** v3.12: one command per targeted device; a device's pending or running command is returned instead of a new one. */
    createCommands: (c: CommandInput) => send<Command[]>("POST", "/commands", c),
    /** v3.12: commands with results, newest first (at most 100). */
    listCommands: (q?: { since?: string; lane?: Lane; device?: string }) => send<Command[]>("GET", withQuery("/commands", q)),
    /** v3.12: timer and manual update runs, newest first (at most 100). */
    listUpdates: (q?: { since?: string; lane?: Lane; device?: string }) => send<DeviceUpdate[]>("GET", withQuery("/updates", q)),
    /** v3.66: every device's connections (or one lane's), each with its owner fix step. */
    connections: (q?: { lane?: Lane }) => send<Connection[]>("GET", withQuery("/connections", q)),
    /** v3.66: queues a re-test on the lane's devices (or one device, by id or name). */
    testConnections: (t: { lane: Lane; device?: string }) => send<ConnectionTestResult>("POST", "/connections/test", t),
    /** v3.66: one "Ask me" warning notification with the fix step, once per connection state. */
    connectionHelpmee: (device: string, name: string) => send<{ ok: true; queued: boolean }>("POST", `/connections/${seg(device)}/${seg(name)}/helpmee`, {}),
    /** v3.73: every PC timer agent (current version, status, feed health, active run request) per device. */
    listPcAgents: () => send<PcAgent[]>("GET", "/pc-agents"),
    /** v3.73: writes version base_version + 1; 409 version_conflict when base_version is not the newest. */
    putPcAgent: (device: string, agent: PcAgentName, b: PcAgentPut) => send<PcAgentVersion>("PUT", `/pc-agents/${seg(device)}/${seg(agent)}`, b),
    /** v3.73: newest first, at most 50. */
    pcAgentHistory: (device: string, agent: PcAgentName, q?: { limit?: number }) =>
      send<PcAgentVersion[]>("GET", withQuery(`/pc-agents/${seg(device)}/${seg(agent)}/history`, q)),
    /** v3.73: a new version copied from `version`. */
    revertPcAgent: (device: string, agent: PcAgentName, b: { version: number; base_version: number }) =>
      send<PcAgentVersion>("POST", `/pc-agents/${seg(device)}/${seg(agent)}/revert`, b),
    /** v3.73: one pending run request per device and agent; a second call returns the active one. */
    runPcAgent: (device: string, agent: PcAgentName) => send<PcAgentRunRequest>("POST", `/pc-agents/${seg(device)}/${seg(agent)}/run`, {}),
    /** v3.75: asks the PC to open the Canvas sign-in window for `label`; 409 `busy` while another Canvas request is active. */
    canvasLogin: (device: string, label: string) => send<PcAgentRunRequest>("POST", `/pc-agents/${seg(device)}/canvas/login`, { label }),
    pcAgentRequest: (id: string) => send<PcAgentRunRequest>("GET", `/pc-agents/requests/${seg(id)}`),
    /** v3.105: asks a device (by id) to start a Claude sign-in; returns its active one if there is one. 409 `busy` while another command runs. */
    startClaudeLogin: (device: string) => send<ClaudeLogin>("POST", "/claude-logins", { device }),
    /** v3.107: the same for an MCP server the device reported (404 otherwise); send the whole localhost address the browser ends on as the code. */
    startMcpLogin: (device: string, connection: string) => send<ClaudeLogin>("POST", "/claude-logins", { device, connection }),
    claudeLogin: (id: string) => send<ClaudeLogin>("GET", `/claude-logins/${seg(id)}`),
    /** v3.105: the one-time code the Claude page shows. */
    sendClaudeLoginCode: (id: string, code: string) => send<ClaudeLogin>("POST", `/claude-logins/${seg(id)}/code`, { code }),
    cancelClaudeLogin: (id: string) => send<ClaudeLogin>("POST", `/claude-logins/${seg(id)}/cancel`, {}),
    /** v3.110: asks a device to receive a credential for a connection it reported (404 otherwise). 409 `busy` while another command runs. */
    startCredential: (device: string, name: string) => send<CredentialRequest>("POST", "/credentials", { device, name }),
    credential: (id: string) => send<CredentialRequest>("GET", `/credentials/${seg(id)}`),
    /** v3.110: the text `seal()` made in the browser, never the value. */
    sendCredential: (id: string, sealed: string) => send<CredentialRequest>("POST", `/credentials/${seg(id)}/sealed`, { sealed }),
    cancelCredential: (id: string) => send<CredentialRequest>("POST", `/credentials/${seg(id)}/cancel`, {}),
    /** v3.110: the job's branch repairs, newest first; v3.111: its ref deletions too. */
    branchRepairs: (jobId: string) => send<(BranchRepair | RefDeletion)[]>("GET", `/jobs/${seg(jobId)}/branch-repairs`),
    branchRepair: (id: string) => send<BranchRepair | RefDeletion>("GET", `/branch-repairs/${seg(id)}`),
    /** v3.110: the tip and target the owner was shown; 409 when they are not the request's, or `busy`. */
    approveBranchRepair: (id: string, shown: { tip: string; target: string }) => send<BranchRepair>("POST", `/branch-repairs/${seg(id)}/approve`, shown),
    /** v3.111: exactly the ref, object and commit the owner was shown. Works once. */
    approveRefDeletion: (id: string, shown: { ref: string; tip: string; commit: string }) => send<RefDeletion>("POST", `/branch-repairs/${seg(id)}/approve`, shown),
    declineBranchRepair: (id: string) => send<BranchRepair | RefDeletion>("POST", `/branch-repairs/${seg(id)}/decline`, {}),
    decideProposal: (id: string, decision: "approve" | "reject") => send<Proposal>("POST", `/proposals/${seg(id)}/decide`, { decision }),
    /** v3.27: only a person changes a project's drive. */
    setProjectDrive: (id: string, drive: Drive) => send<Project>("POST", `/projects/${seg(id)}/drive`, { drive }),
    /** v3.76: the project's console (404 no_console before it is opened). */
    getProjectConsole: (id: string) => send<Console>("GET", `/projects/${seg(id)}/console`),
    /** v3.76: opens the project's console once; then returns the open one. */
    openProjectConsole: (id: string) => send<Console>("POST", `/projects/${seg(id)}/console`, {}),
    /** v3.87: the owner's label (a preset or a short custom one), or null to clear it. */
    setProjectLabel: (id: string, label: string | null) => send<Project>("PATCH", `/projects/${seg(id)}`, { label }),
    // v3.25 drive, chat and merge permission
    /** Draft to awaiting_approval only (409 later). */
    setDrive: (id: string, drive: Drive) => send<Job>("POST", `/jobs/${seg(id)}/drive`, { drive }),
    /** The owner's chat message to a PLAN job's Qualifier; in needs_answers it answers, in awaiting_approval it rejects. */
    postJobChat: (id: string, text: string) => send<JobChatMessage>("POST", `/jobs/${seg(id)}/chat`, { text }),
    /** Lets a PLAN job merge; the listener merges it once CI is green. */
    allowMerge: (id: string, note?: string) => send<Job>("POST", `/jobs/${seg(id)}/allow-merge`, note === undefined ? {} : { note }),
    /** v3.101 */
    setAfterMerge: (id: string, p: AfterMergeInput) => send<Job>("POST", `/jobs/${seg(id)}/after-merge`, p),
    /** v3.106 */
    closeUnmet: (id: string, p: CloseUnmetInput) => send<Job>("POST", `/jobs/${seg(id)}/close-unmet`, p),
    /** v3.64: approves the job's infra cost from qualifying on: on the estimate, or on Kevin's review once it exists. */
    approveInfra: (id: string, note?: string) => send<Job>("POST", `/jobs/${seg(id)}/infra-approve`, note === undefined ? {} : { note }),
    /** v3.78: the job's proofs, oldest first. */
    jobProofs: (id: string) => send<{ proofs: JobProof[] }>("GET", `/jobs/${seg(id)}/proofs`),
    /** v3.97: ticks an owner to-do; the job is then tested again. */
    completeOwnerTodo: (id: string) => send<OwnerTodo>("POST", `/owner-todos/${seg(id)}/done`, {}),
    /** v3.97: drops an owner to-do; the job stays `cannot_verify`. */
    dismissOwnerTodo: (id: string) => send<OwnerTodo>("POST", `/owner-todos/${seg(id)}/dismiss`, {}),
    // v3.16 lane console (a person drives both lanes)
    // v3.59: `terminal` picks a lane console terminal; left out, it is terminal 1.
    getConsole: (lane: Lane, terminal?: number) => send<Console>("GET", withQuery(`/consoles/${lane}`, { terminal })),
    /** after: read forward from a seq; before: read back in history; default the latest 200, oldest first. */
    consoleMessages: (lane: Lane, q?: ConsoleMessagesQuery) => send<ConsoleMessage[]>("GET", withQuery(`/consoles/${lane}/messages`, q as Query)),
    /** v3.80: `via: "concierge"` marks a message sent through the concierge (short spoken replies). */
    postConsoleMessage: (lane: Lane, text: string, terminal?: number, opts: { via?: "concierge" } = {}) =>
      send<ConsoleMessage>("POST", withQuery(`/consoles/${lane}/messages`, { terminal }), { text, ...opts }),
    /** v3.92: the Concierge's own console; only the verified owner posts (403 not_owner). */
    postConciergeMessage: (text: string) => send<ConciergeMessage>("POST", "/consoles/concierge/messages", { text }),
    conciergeConsole: () => send<ConciergeConsole>("GET", "/consoles/concierge"),
    conciergeMessages: (q?: ConsoleMessagesQuery) => send<ConciergeMessage[]>("GET", withQuery("/consoles/concierge/messages", q as Query)),
    stopConsole: (lane: Lane, terminal?: number) => send<Console>("POST", withQuery(`/consoles/${lane}/stop`, { terminal }), {}),
    resetConsole: (lane: Lane, terminal?: number) => send<Console>("POST", withQuery(`/consoles/${lane}/reset`, { terminal }), {}),
    /** v3.59: the lane's open terminals, terminal 1 first. */
    consoleTerminals: (lane: Lane) => send<Console[]>("GET", `/consoles/${lane}/terminals`),
    /** Opens the next terminal; 409 terminal_cap when 3 are open. */
    openTerminal: (lane: Lane, t: { name?: string } = {}) => send<Console>("POST", `/consoles/${lane}/terminals`, t),
    renameTerminal: (lane: Lane, terminal: number, name: string) => send<Console>("POST", `/consoles/${lane}/terminals/${terminal}`, { name }),
    /** Archives the terminal's session and closes it; 409 turn_running while a turn is held; terminal 1 is 422. Returns the open terminals. */
    closeTerminal: (lane: Lane, terminal: number) => send<Console[]>("POST", `/consoles/${lane}/terminals/${terminal}/close`, {}),
    consoleArchives: (lane: Lane) => send<ConsoleArchive[]>("GET", `/consoles/${lane}/archives`),
    consoleArchiveMessages: (lane: Lane, id: string, q?: { limit?: number }) =>
      send<ConsoleMessage[]>("GET", withQuery(`/consoles/${lane}/archives/${seg(id)}/messages`, q as Query)),
  };
}

/** GET /health: true on 200, false otherwise (including network errors). */
export async function health(baseUrl: string, f: Fetch = fetch): Promise<boolean> {
  try {
    return (await f(`${baseUrl.replace(/\/+$/, "")}/health`)).status === 200;
  } catch {
    return false;
  }
}

export type { Question };
