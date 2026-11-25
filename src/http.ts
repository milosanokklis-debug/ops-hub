/** Contract errors are JSON with `error` and `detail`. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly error: string,
    readonly detail: string,
  ) {
    super(`${status} ${error}: ${detail}`);
  }
}

export const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export const errorResponse = (e: HttpError): Response => json({ error: e.error, detail: e.detail }, e.status);

export const notFound = (detail = "no such route"): HttpError => new HttpError(404, "not_found", detail);
