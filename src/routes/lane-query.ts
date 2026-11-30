import type { Lane } from "../auth";
import type { Ctx } from "../router";
import { LANES, oneOf } from "../validate";
import { wrongLane } from "./tasks";

/**
 * The lane a v3.18 read is for: `?lane=` for a person (null = both lanes), always the device's own lane for a
 * device (403 when it asks for the other one).
 */
export function readLane(c: Ctx): Lane | null {
  const q = c.url.searchParams.get("lane");
  const asked = q === null ? null : oneOf(q, "lane", LANES);
  if (c.caller.lane) {
    if (asked && asked !== c.caller.lane) throw wrongLane();
    return c.caller.lane;
  }
  return asked;
}
