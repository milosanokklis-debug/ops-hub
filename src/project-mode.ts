/** v3.103: a managed project needs a goal before it starts; a classic one works as before. */
export const PROJECT_MODES = ["classic", "managed"] as const;
export type ProjectMode = (typeof PROJECT_MODES)[number];

/** v3.118: the mode of a new project whose creator names none (a kv key of its own, apart from Settings). */
export const DEFAULT_MODE_KEY = "default_project_mode";

export async function loadDefaultMode(db: D1Database): Promise<ProjectMode> {
  const value = await db.prepare("SELECT value FROM kv WHERE key = ?").bind(DEFAULT_MODE_KEY).first<string>("value");
  return value === "managed" ? "managed" : "classic";
}
