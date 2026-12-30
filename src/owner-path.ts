/** Contract v3.122: on a board with a project manager only the manager raises something to the owner. */
import { loadSettings } from "./settings";
import { iso } from "./time";

/** The first line of a `steven` question that waits for the project manager: `FOR THE PM (<kind>)`, optionally one JSON object, then the text as it was. */
const MARK = /^FOR THE PM \(([a-z-]+)\)[^\n]*\n/;
/** SQL on `questions`: it waits for the project manager. */
export const FOR_PM = "(audience = 'steven' AND text GLOB 'FOR THE PM (*')";
/** Kinds whose text a gate of the device compares word for word, and that only the owner decides. */
const EXACT = ["direction", "new-repo", "sign-in", "confirm"];
export const OWNER_ONLY_PREFIXES = ["ART DIRECTION (", "HELPMEE (art direction"];

export function marked(text: string): { text: string; exact: boolean } | null {
  const m = MARK.exec(text);
  if (!m) return null;
  const rest = text.slice(m[0].length);
  return { text: rest, exact: EXACT.includes(m[1]) || OWNER_ONLY_PREFIXES.some((p) => rest.startsWith(p)) };
}

/** SQL on `jobs j`: a managed project's job, never its plan job. The listener sees each dead one as a fault. */
const MANAGED = "(j.project_role IS NOT 'plan' AND EXISTS (SELECT 1 FROM projects p WHERE p.id = j.project_id AND p.mode = 'managed'))";
export const MANAGED_JOB = `EXISTS (SELECT 1 FROM jobs j WHERE j.id = ? AND ${MANAGED})`;

/**
 * SQL on `jobs j` with one bind, the oldest heartbeat that counts as live: the job's board has a project manager,
 * who sees v3 jobs only. The hub holds no setting for standing boards, so there a live device of the lane has to say it
 * runs one (heartbeat `units`).
 */
export const HAS_PM = `(j.flow = 'v3' AND (${MANAGED} OR (j.project_id IS NULL AND EXISTS (
  SELECT 1 FROM devices d JOIN heartbeats h ON h.id = (SELECT id FROM heartbeats WHERE device_id = d.id ORDER BY at DESC, id DESC LIMIT 1)
  WHERE d.lane = j.lane AND h.at > ? AND json_extract(h.units, '$."standing-board-pm"') = 'active'))))`;

export async function hasPm(db: D1Database, jobId: string, nowMs: number): Promise<boolean> {
  const { heartbeat_stale_min } = await loadSettings(db);
  return !!(await db.prepare(`SELECT 1 FROM jobs j WHERE j.id = ? AND ${HAS_PM}`).bind(jobId, iso(nowMs - heartbeat_stale_min * 60_000)).first());
}
