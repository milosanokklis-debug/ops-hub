import { describe, expect, it } from "vitest";
import { nextDaily, parseLocal } from "../src/time";

const TZ = "America/New_York";
const at = (s: string) => Date.parse(s);
const isoOf = (ms: number) => new Date(ms).toISOString();

describe("parseLocal / nextDaily (Eastern)", () => {
  it("reads a bare clock time as the next time it comes round", () => {
    expect(isoOf(parseLocal("03:00", at("2026-12-07T20:00:00Z"), TZ))).toBe("2026-12-08T08:00:00.000Z");
    expect(isoOf(parseLocal("16:00", at("2026-12-07T20:00:00Z"), TZ))).toBe("2026-12-07T21:00:00.000Z");
  });

  it("reads a local date and time, and an ISO time with a zone as given", () => {
    expect(isoOf(parseLocal("2026-12-09T09:00", 0, TZ))).toBe("2026-12-09T14:00:00.000Z");
    expect(isoOf(parseLocal("2027-07-01T09:00", 0, TZ))).toBe("2027-07-01T13:00:00.000Z");
    expect(isoOf(parseLocal("2026-12-09T09:00:00Z", 0, TZ))).toBe("2026-12-09T09:00:00.000Z");
  });

  it("returns NaN for text that is not a time", () => {
    for (const s of ["", "25:00", "9", "tomorrow", "2026-13-01T09:00"]) expect(parseLocal(s, 0, TZ), s).toBeNaN();
  });

  it("follows the March DST change", () => {
    expect(isoOf(nextDaily("09:00", at("2027-03-13T15:00:00Z"), TZ))).toBe("2027-03-14T13:00:00.000Z");
    expect(isoOf(nextDaily("09:00", at("2027-03-12T15:00:00Z"), TZ))).toBe("2027-03-13T14:00:00.000Z");
  });

  it("moves a time in the spring-forward gap to the instant after it", () => {
    expect(isoOf(nextDaily("02:30", at("2027-03-14T05:00:00Z"), TZ))).toBe("2027-03-14T07:30:00.000Z");
  });

  it("finds the next matching weekday", () => {
    // 2026-12-07 is a Monday.
    expect(isoOf(nextDaily("09:00", at("2026-12-07T20:00:00Z"), TZ, "wed"))).toBe("2026-12-09T14:00:00.000Z");
    expect(isoOf(nextDaily("09:00", at("2026-12-07T13:00:00Z"), TZ, "mon"))).toBe("2026-12-07T14:00:00.000Z");
    expect(isoOf(nextDaily("09:00", at("2026-12-07T15:00:00Z"), TZ, "mon"))).toBe("2026-12-14T14:00:00.000Z");
  });
});
