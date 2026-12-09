import { describe, expect, it } from "vitest";

import { AllocationError, formatUsdCents, parseUsdCents } from "./movement-amounts.js";

describe("USD cent amounts", () => {
  it.each([
    ["1", 100n],
    ["1.5", 150n],
    ["0.01", 1n],
    [12.34, 1234n],
  ])("parses %j as %s cents", (value, cents) => {
    expect(parseUsdCents(value)).toBe(cents);
  });

  it.each(["0", "0.00", "-1", "1.005", "1e2", ""])("refuses %j as invalid_amount", (value) => {
    let thrown: unknown;
    try {
      parseUsdCents(value);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(AllocationError);
    expect(thrown).toMatchObject({
      code: "invalid_amount",
      message: "Enter a positive USDC amount in whole cents.",
    });
  });

  it("formats cents with two decimals and refuses a negative amount", () => {
    expect(formatUsdCents(5n)).toBe("0.05");
    expect(formatUsdCents(123_456n)).toBe("1234.56");
    expect(() => formatUsdCents(-1n)).toThrow("USDC cents cannot be negative.");
  });
});
