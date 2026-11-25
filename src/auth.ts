import type { JWTVerifyGetKey } from "jose";
import { HttpError } from "./http";
export type Lane = "personal" | "work";
export interface Caller { kind: "device" | "person"; actor: string; lane: Lane | null; deviceId?: string }
export function __setAccessKeyGetter(_g: JWTVerifyGetKey | null): void {}
export async function authenticate(_request: Request, _env: Env, _body: string, _now: number): Promise<Caller> {
  throw new HttpError(401, "bad_proof", "not implemented");
}
