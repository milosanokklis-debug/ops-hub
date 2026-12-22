/** Contract errors are JSON with `error` and `detail`. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly error: string,
    readonly detail: string,
    /** v3.73: the body field a 422 refuses (e.g. `schedule.times[0]`). */
    readonly field?: string,
  ) {
    super(`${status} ${error}: ${detail}`);
  }
}

export const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export const errorResponse = (e: HttpError): Response =>
  json(e.field === undefined ? { error: e.error, detail: e.detail } : { error: e.error, detail: e.detail, field: e.field }, e.status);

export const notFound = (detail = "no such route"): HttpError => new HttpError(404, "not_found", detail);

/** v3.43: D1 itself refusing a read at its daily limit (code 7500), told apart from ordinary SQL errors. */
export function isD1Quota(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  const cause = e.cause as { code?: unknown; message?: unknown } | undefined;
  if (cause?.code === 7500) return true;
  const text = `${e.message} ${typeof cause?.message === "string" ? cause.message : ""}`;
  return (/rows_read|7500/i.test(text) || (/\blimit\b/i.test(text) && /\breads?\b/i.test(text))) && !/syntax error/i.test(text);
}

/** v3.43: 503 d1_quota, Retry-After the whole seconds to the next 00:00 UTC (the D1 daily reset). */
export function d1QuotaResponse(nowMs: number): Response {
  const res = json({ error: "d1_quota", detail: "daily D1 read limit reached; retry after 00:00 UTC" }, 503);
  res.headers.set("retry-after", String(Math.max(1, Math.ceil((86_400_000 - (nowMs % 86_400_000)) / 1000))));
  return res;
}
