import { describe, expect, it } from "vitest";

import { hasErrorCode, isAlreadyExists, isMissingFile } from "./errno.js";

describe("error codes", () => {
  it("reads the code of a Node system error", () => {
    const missing = Object.assign(new Error("gone"), { code: "ENOENT" });
    expect(isMissingFile(missing)).toBe(true);
    expect(isAlreadyExists(missing)).toBe(false);
    expect(hasErrorCode(missing, "ENOENT")).toBe(true);
  });

  it("reads the code of a plain object, such as an error from another realm", () => {
    expect(isAlreadyExists({ code: "EEXIST" })).toBe(true);
    expect(hasErrorCode({ code: "max_price_exceeded" }, "max_price_exceeded")).toBe(true);
  });

  it("is false for values without a matching code", () => {
    for (const value of [undefined, null, "ENOENT", 2, {}, new Error("ENOENT"), { code: 2 }]) {
      expect(isMissingFile(value)).toBe(false);
    }
  });
});
