import { describe, expect, it } from "vitest";

import { parseTaskDuration, proposalDurationSeconds } from "./operation-support.js";

const NOW = new Date("2026-12-10T12:00:00.000Z");

describe("proposalDurationSeconds", () => {
  it("returns whole seconds from 10 minutes to 90 days", () => {
    expect(proposalDurationSeconds(parseTaskDuration("10m", NOW))).toBe(600);
    expect(proposalDurationSeconds(parseTaskDuration("48h", NOW))).toBe(172_800);
    expect(proposalDurationSeconds(parseTaskDuration("90d", NOW))).toBe(7_776_000);
  });

  it("refuses a duration outside the range", () => {
    expect(proposalDurationSeconds(parseTaskDuration("599s", NOW))).toBeUndefined();
    expect(proposalDurationSeconds(parseTaskDuration("91d", NOW))).toBeUndefined();
    expect(proposalDurationSeconds(0)).toBeUndefined();
    expect(proposalDurationSeconds(-600_000)).toBeUndefined();
  });

  it("refuses a duration that is not whole seconds", () => {
    expect(proposalDurationSeconds(600_500)).toBeUndefined();
    expect(proposalDurationSeconds(Number.NaN)).toBeUndefined();
    expect(proposalDurationSeconds(Number.POSITIVE_INFINITY)).toBeUndefined();
  });
});
