import { describe, expect, it } from "vitest";
import { mapZCodeQuota } from "./zcode-usage";

describe("mapZCodeQuota", () => {
  it("maps the 5-hour and weekly credit windows", () => {
    const usage = mapZCodeQuota({
      code: 200,
      data: {
        limits: [
          {
            type: "CREDIT_LIMIT",
            unit: 3,
            number: 5,
            usage: 2_000,
            currentValue: 12,
            remaining: 1_987,
            percentage: 1,
            nextResetTime: 1_796_198_345_520,
          },
          {
            type: "CREDIT_LIMIT",
            unit: 6,
            number: 1,
            usage: 10_000,
            currentValue: 1_730,
            remaining: 8_269,
            percentage: 17,
            nextResetTime: 1_796_670_149_984,
          },
        ],
      },
    });

    expect(usage.limits).toEqual([
      {
        id: "zcode",
        primary: { usedPercent: 1, windowDurationMins: 300, resetsAt: 1_796_198_345 },
        secondary: { usedPercent: 17, windowDurationMins: 10_080, resetsAt: 1_796_670_149 },
      },
    ]);
  });

  it("keeps an empty plan empty", () => {
    expect(mapZCodeQuota({ code: 200, data: { limits: [] } }).limits).toEqual([
      { id: "zcode", primary: null, secondary: null },
    ]);
  });
});
