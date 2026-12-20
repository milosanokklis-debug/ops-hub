/**
 * Contract v3.78: job proofs. A Builder records the evidence of each handoff step (a command, its exit code, the
 * output tail, the sha, a link); opsctl decides what blocks a merge. The hub stores capped records.
 */
import { iso } from "../../time";
import { HttpError, json } from "../../http";
import { jsonBody, type Ctx } from "../../router";
import { badBody, int, onlyKeys, oneOf, repoName, str } from "../../validate";
import { badState, forbidden, jobHead } from "./shared";

export const PROOF_KINDS = ["test-red", "test-green", "lint", "typecheck", "ci", "commit", "screenshot", "command", "file", "simplicity", "rerun", "qa", "review", "answer", "fix"] as const;
/** v3.81: a verdict's, answer's or fix's proof; its excerpt holds the claim proof's items (at most 4000 characters). */
const CLAIM_KINDS: readonly string[] = ["qa", "review", "answer", "fix"];
const CLAIM_EXCERPT_MAX = 4000;
export const MAX_PROOFS = 300;
const COMMAND_MAX = 500;
const EXCERPT_MAX = 2000;
const LINK_MAX = 500;
const STEP = /^([1-9]\d{0,2}|done:[1-9]\d{0,2}|simplicity|qa|review|fix|answer:[A-Za-z0-9-]{1,64})$/;
const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const COLS = "id, job_id, step, kind, repo, sha, command, exit_code, excerpt, link, actor, created_at";

const opt = (v: unknown, name: string) => str(v, name, { optional: true, nullable: true, max: 100_000 }) ?? null;

/** POST /jobs/:id/proofs: a device of the job's lane, while the job is building or review. */
export async function addProof(c: Ctx): Promise<Response> {
  if (c.caller.kind !== "device") throw forbidden("only a device of the job's lane records a proof");
  if (c.caller.console) throw forbidden("the console does not record a proof");
  const b = jsonBody(c);
  onlyKeys(b, ["step", "kind", "repo", "sha", "command", "exit_code", "excerpt", "link"]);
  const step = oneOfPattern(b.step, "step", STEP, "1..999, done:1..done:999, simplicity, qa, review, fix or answer:<question id>");
  const kind = oneOf(b.kind, "kind", PROOF_KINDS);
  const sha = b.sha == null ? null : oneOfPattern(b.sha, "sha", SHA, "a full commit sha");
  const repo = b.repo == null ? null : repoName(b.repo, "repo");
  const exit = b.exit_code == null ? null : int(b.exit_code, "exit_code", -255);
  const link = opt(b.link, "link");
  if (link !== null && (link.length > LINK_MAX || !/^(https?:\/\/|\/)/.test(link))) throw badBody(`link must be an http(s) URL or an absolute path of at most ${LINK_MAX} characters`);
  const command = opt(b.command, "command")?.slice(0, COMMAND_MAX) ?? null;
  const excerpt = opt(b.excerpt, "excerpt")?.slice(-(CLAIM_KINDS.includes(kind) ? CLAIM_EXCERPT_MAX : EXCERPT_MAX)) ?? null;

  const id = c.params[0];
  const head = await jobHead(c, id);
  // A Qualifier question is answered while the job is needs_answers: its answer proof is taken then too (v3.81).
  const states = kind === "answer" ? ["building", "review", "needs_answers"] : ["building", "review"];
  if (!states.includes(head.state)) throw badState("only a building or review job takes a proof (and a needs_answers job an answer proof)");
  const db = c.env.DB;
  const proof = { id: crypto.randomUUID(), job_id: id, step, kind, repo, sha, command, exit_code: exit, excerpt, link, actor: c.caller.actor, created_at: iso(c.now) };
  const [ins] = await db.batch([
    db.prepare(
      `INSERT INTO job_proofs (${COLS}) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12
       WHERE EXISTS (SELECT 1 FROM jobs WHERE id = ?2 AND state IN (${states.map((x) => `'${x}'`).join(", ")}) AND proof_count < ${MAX_PROOFS}) RETURNING id`,
    ).bind(...Object.values(proof)),
    db.prepare("UPDATE jobs SET proof_count = proof_count + 1, last_activity_at = ?1 WHERE id = ?2 AND EXISTS (SELECT 1 FROM job_proofs WHERE id = ?3)").bind(proof.created_at, id, proof.id),
  ]);
  if (ins.results.length === 0) throw new HttpError(409, "proof_cap", `the job has ${MAX_PROOFS} proofs (or left building and review meanwhile): no more are taken`);
  return json(proof, 201);
}

/** GET /jobs/:id/proofs: the job's proofs, oldest first (at most 300). */
export async function listProofs(c: Ctx): Promise<Response> {
  const id = c.params[0];
  await jobHead(c, id);
  const { results } = await c.env.DB.prepare(`SELECT ${COLS} FROM job_proofs WHERE job_id = ? ORDER BY created_at, rowid LIMIT ${MAX_PROOFS}`).bind(id).all();
  return json({ proofs: results });
}

function oneOfPattern(v: unknown, name: string, re: RegExp, what: string): string {
  if (typeof v !== "string" || !re.test(v)) throw badBody(`${name} must be ${what}`);
  return v;
}
