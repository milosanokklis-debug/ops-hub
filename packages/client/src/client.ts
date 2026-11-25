import { importPrivateKey, signRequest } from "./sign.js";
import type {
  CompleteInput, ConversationMessage, Device, DeviceInput, HeartbeatInput, HubEvent, HubNotification, IntakeSource, Job, JobInput, MessageInput, ProgressInput, Proposal,
  ProposalInput, ProposalState, PushRegisterInput, PushToken, Question, QuickAnswer, ReportInput, Schedule, ScheduleInput, ScheduleSynced,
  Settings, Task, TaskFilter, TaskInput, TaskPatch, UsageInput, UsageState,
} from "./types.js";

/** A non-2xx reply. error/detail come from the hub's JSON error body. */
export class HubError extends Error {
  constructor(readonly status: number, readonly error: string, readonly detail: string) {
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
    const b = (body ?? {}) as { error?: string; detail?: string };
    throw new HubError(res.status, b.error ?? "http_error", b.detail ?? (text.slice(0, 200) || res.statusText));
  }
  return body as T;
}

type Send = <T>(method: string, path: string, body?: unknown) => Promise<T>;

function taskCalls(send: Send) {
  return {
    upsertTask: (t: TaskInput) => send<Task>("POST", "/tasks/upsert", t),
    listTasks: (f?: TaskFilter) => send<Task[]>("GET", withQuery("/tasks", f as Query)),
    patchTask: (id: string, p: TaskPatch) => send<Task>("PATCH", `/tasks/${seg(id)}`, p),
    listJobs: () => send<Job[]>("GET", "/jobs"),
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
    getUsage: () => send<UsageState[]>("GET", "/usage"),
    getSchedule: (q: { from: string; to: string }) => send<Schedule>("GET", withQuery("/schedule", q)),
    createProposal: (p: ProposalInput) => send<Proposal>("POST", "/proposals", p),
    listProposals: (q?: { state?: ProposalState }) => send<Proposal[]>("GET", withQuery("/proposals", q)),
    listNotifications: (q?: { since?: string; state?: HubNotification["state"] }) => send<HubNotification[]>("GET", withQuery("/notifications", q)),
    getNotification: (id: string) => send<HubNotification>("GET", `/notifications/${seg(id)}`),
    // v2.1: conversation history (personal lane)
    /** The conversation's messages, oldest first; [] for an unknown id. */
    getConversation: (id: string) => send<ConversationMessage[]>("GET", `/conversations/${seg(id)}`),
    /** Appends a message (creating the conversation on first use) and returns it. */
    addMessage: (id: string, m: MessageInput) => send<ConversationMessage>("POST", `/conversations/${seg(id)}/messages`, m),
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
  const send: Send = async (method, path, body) => {
    key ??= typeof o.privateKey === "string" ? importPrivateKey(o.privateKey) : Promise.resolve(o.privateKey);
    const full = `/d/v1${path}`;
    const text = body === undefined ? "" : JSON.stringify(body);
    const headers = await signRequest({ deviceId: o.deviceId, privateKey: await key, method, path: full, body: text });
    if (body !== undefined) headers["content-type"] = "application/json";
    return parse(await f(base + full, { method, headers, body: body === undefined ? undefined : text }));
  };
  return {
    ...taskCalls(send),
    /** The oldest ready job in this device's lane under a 10-minute lease, or null when there is none. */
    claim: () => send<Job | null>("POST", "/queue/claim"),
    renew: (id: string) => send<Job>("POST", `/queue/${seg(id)}/renew`),
    ask: (id: string, text: string) => send<Job>("POST", `/queue/${seg(id)}/ask`, { text }),
    report: (id: string, r: ReportInput) => send<Job>("POST", `/queue/${seg(id)}/report`, r),
    complete: (id: string, c: CompleteInput) => send<Job>("POST", `/queue/${seg(id)}/complete`, c),
    heartbeat: (h: HeartbeatInput) => send<{ ok: true }>("POST", "/heartbeat", h),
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
    createJob: (j: JobInput) => send<Job>("POST", "/jobs", j),
    answerQuestion: (id: string, answer: string) => send<Job>("POST", `/questions/${seg(id)}/answer`, { answer }),
    registerDevice: (d: DeviceInput) => send<Device>("POST", "/devices", d),
    listDevices: () => send<Device[]>("GET", "/devices"),
    /** since: an event id (later ids) or an ISO time (later events); type: one event type (v2). */
    listEvents: (q?: { since?: string; type?: string }) => send<HubEvent[]>("GET", withQuery("/events", q)),
    putSettings: (s: Partial<Settings>) => send<Settings>("PUT", "/settings", s),
    putSchedule: (s: ScheduleInput) => send<ScheduleSynced>("PUT", "/schedule", s),
    decideProposal: (id: string, decision: "approve" | "reject") => send<Proposal>("POST", `/proposals/${seg(id)}/decide`, { decision }),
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
