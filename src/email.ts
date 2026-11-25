/** Outbound email through the Worker's send_email binding (Cloudflare Email Routing). No model, fixed text. */
import { EmailMessage } from "cloudflare:email";

const SAFE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

/** A plain-text RFC 5322 message. Addresses are checked for line breaks; the subject is fixed text. */
export function mime(from: string, to: string, subject: string, body: string, nowMs: number): string {
  if (!SAFE.test(from) || !SAFE.test(to) || /[\r\n]/.test(subject)) throw new Error("unsafe email header");
  const domain = from.split("@")[1];
  return [
    `From: ops-hub <${from}>`,
    `To: <${to}>`,
    `Subject: ${subject}`,
    `Date: ${new Date(nowMs).toUTCString()}`,
    `Message-ID: <${crypto.randomUUID()}@${domain}>`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: 8bit",
    "",
    body.replace(/\r?\n/g, "\r\n"),
    "",
  ].join("\r\n");
}

/** Sends, or returns why not: "sent", "skipped:<reason>" or "failed:<reason>". */
export async function sendEmail(env: Env, to: string | null, subject: string, body: string, nowMs: number): Promise<string> {
  if (!env.MAIL) return "skipped:no_binding";
  if (!env.EMAIL_FROM) return "skipped:no_from";
  if (!to) return "skipped:no_email_to";
  try {
    await env.MAIL.send(new EmailMessage(env.EMAIL_FROM, to, mime(env.EMAIL_FROM, to, subject, body, nowMs)));
    return "sent";
  } catch (e) {
    return `failed:${e instanceof Error ? e.message.slice(0, 200) : "send"}`;
  }
}
