import { describe, expect, it } from "vitest";

import {
  aliasedOption,
  isHttpUrl,
  optionalBoundedInteger,
  optionalNonNegativeInteger,
  optionalPositiveInteger,
  optionalUsdAmount,
  parseArguments,
  parseInitNetworks,
  parseJson,
  parseStatsRange,
  removeJsonFlag,
  requiredPositional,
  requireNoArguments,
  UsageError,
} from "./args.js";

const spec = (overrides: Partial<Parameters<typeof parseArguments>[1]> = {}) => ({
  valueOptions: new Set(["--wallet", "--limit", "--tag"]),
  booleanOptions: new Set(["--yes"]),
  repeatableOptions: new Set(["--tag"]),
  maximumPositionals: 1,
  ...overrides,
});

describe("parseArguments", () => {
  it("separates positionals, value options, repeatable options and flags", () => {
    const parsed = parseArguments(
      ["query", "--limit", "5", "--tag", "a", "--yes", "--tag", "b"],
      spec(),
    );
    expect(parsed.positionals).toEqual(["query"]);
    expect(parsed.one("--limit")).toBe("5");
    expect(parsed.many("--tag")).toEqual(["a", "b"]);
    expect(parsed.has("--yes")).toBe(true);
    expect(parsed.one("--wallet")).toBeUndefined();
    expect(parsed.many("--wallet")).toEqual([]);
  });

  it("reads --account as --wallet where --wallet is accepted", () => {
    expect(parseArguments(["--account", "ops"], spec()).one("--wallet")).toBe("ops");
  });

  it("refuses --account where --wallet is not accepted", () => {
    expect(() =>
      parseArguments(["--account", "ops"], spec({ valueOptions: new Set(["--limit"]) })),
    ).toThrow(new UsageError("Unknown option --account."));
  });

  it("refuses --wallet and --account together, in either order", () => {
    const message = "--wallet and --account cannot be used together.";
    expect(() => parseArguments(["--wallet", "a", "--account", "b"], spec())).toThrow(message);
    expect(() => parseArguments(["--account", "b", "--wallet", "a"], spec())).toThrow(message);
  });

  it("refuses a repeated single-value option, also through the alias", () => {
    expect(() => parseArguments(["--limit", "1", "--limit", "2"], spec())).toThrow(
      "--limit may only be provided once.",
    );
    expect(() => parseArguments(["--account", "a", "--account", "b"], spec())).toThrow(
      "--account may only be provided once.",
    );
  });

  it("refuses a repeated flag", () => {
    expect(() => parseArguments(["--yes", "--yes"], spec())).toThrow(
      "--yes may only be provided once.",
    );
  });

  it("refuses an option without a value", () => {
    for (const argv of [["--limit"], ["--limit", "--yes"], ["--limit", ""]]) {
      expect(() => parseArguments(argv, spec())).toThrow("Expected --limit <value>.");
    }
  });

  it("takes a value that starts with a single dash", () => {
    expect(parseArguments(["--limit", "-1"], spec()).one("--limit")).toBe("-1");
  });

  it("refuses unknown options, the --name=value form and extra positionals", () => {
    expect(() => parseArguments(["--nope", "x"], spec())).toThrow("Unknown option --nope.");
    expect(() => parseArguments(["--limit=5"], spec())).toThrow("Unknown option --limit=5.");
    expect(() => parseArguments(["a", "b"], spec())).toThrow("Too many positional arguments.");
  });
});

describe("removeJsonFlag", () => {
  it("removes one --json and reports it", () => {
    expect(removeJsonFlag(["status", "--json"])).toEqual({ args: ["status"], json: true });
    expect(removeJsonFlag(["status"])).toEqual({ args: ["status"], json: false });
  });

  it("refuses --json twice", () => {
    expect(() => removeJsonFlag(["--json", "--json"])).toThrow("--json may only be provided once.");
  });

  it("keeps --json after -- when forwarded arguments are preserved", () => {
    expect(removeJsonFlag(["run", "--", "child", "--json"], true)).toEqual({
      args: ["run", "--", "child", "--json"],
      json: false,
    });
    expect(removeJsonFlag(["run", "--", "child", "--json"])).toEqual({
      args: ["run", "--", "child"],
      json: true,
    });
  });
});

describe("positionals", () => {
  it("requireNoArguments refuses any argument", () => {
    expect(() => requireNoArguments([], "vapi status")).not.toThrow();
    expect(() => requireNoArguments(["x"], "vapi status")).toThrow(
      "vapi status does not accept arguments.",
    );
  });

  it("requiredPositional names the missing argument and the usage", () => {
    expect(requiredPositional("a", "<name>", "Usage: x")).toBe("a");
    expect(() => requiredPositional(undefined, "<name>", "Usage: x")).toThrow(
      "Missing <name>.\nUsage: x",
    );
    expect(() => requiredPositional("", "<name>", "Usage: x")).toThrow("Missing <name>.");
  });
});

describe("numbers", () => {
  it("optionalNonNegativeInteger accepts digits only, within the safe range", () => {
    expect(optionalNonNegativeInteger(undefined, "--n")).toBeUndefined();
    expect(optionalNonNegativeInteger("0", "--n")).toBe(0);
    expect(optionalNonNegativeInteger("42", "--n")).toBe(42);
    for (const value of ["-1", "1.5", "1e3", " 1", ""]) {
      expect(() => optionalNonNegativeInteger(value, "--n")).toThrow(
        "--n must be a non-negative integer.",
      );
    }
    expect(() => optionalNonNegativeInteger("9007199254740992", "--n")).toThrow(
      "--n is too large.",
    );
  });

  it("optionalPositiveInteger refuses zero", () => {
    expect(optionalPositiveInteger("1", "--n")).toBe(1);
    expect(() => optionalPositiveInteger("0", "--n")).toThrow("--n must be a positive integer.");
  });

  it("optionalBoundedInteger keeps both bounds", () => {
    expect(optionalBoundedInteger(undefined, "--n", 1, 10)).toBeUndefined();
    expect(optionalBoundedInteger("1", "--n", 1, 10)).toBe(1);
    expect(optionalBoundedInteger("10", "--n", 1, 10)).toBe(10);
    for (const value of ["0", "11", "-1", "2.0"]) {
      expect(() => optionalBoundedInteger(value, "--n", 1, 10)).toThrow(
        "--n must be an integer from 1 to 10.",
      );
    }
  });

  it("optionalUsdAmount takes up to two decimals, above zero, at most 100000", () => {
    expect(optionalUsdAmount(undefined, "--max")).toBeUndefined();
    expect(optionalUsdAmount("20", "--max")).toBe(20);
    expect(optionalUsdAmount("19.99", "--max")).toBe(19.99);
    expect(optionalUsdAmount("100000", "--max")).toBe(100_000);
    for (const value of ["1.999", "$5", "-1", ".5", "1e2"]) {
      expect(() => optionalUsdAmount(value, "--max")).toThrow(
        "--max must be a US dollar amount such as 20 or 19.99.",
      );
    }
    expect(() => optionalUsdAmount("0.00", "--max")).toThrow("--max must be greater than zero.");
    expect(() => optionalUsdAmount("100000.01", "--max")).toThrow("--max must be at most 100000.");
  });
});

describe("other values", () => {
  it("parseStatsRange accepts the core ranges only", () => {
    expect(parseStatsRange("7d")).toBe("7d");
    expect(() => parseStatsRange("1y")).toThrow(/^--range must be one of /);
  });

  it("parseJson names the option on invalid JSON", () => {
    expect(parseJson('{"a":1}', "--body")).toEqual({ a: 1 });
    expect(() => parseJson("{", "--body")).toThrow("--body must contain valid JSON.");
  });

  it("aliasedOption takes either name but refuses both", () => {
    const parsed = (values: Record<string, string>) => ({ one: (name: string) => values[name] });
    expect(aliasedOption(parsed({ "--new": "a" }), "--new", "--old")).toBe("a");
    expect(aliasedOption(parsed({ "--old": "b" }), "--new", "--old")).toBe("b");
    expect(aliasedOption(parsed({}), "--new", "--old")).toBeUndefined();
    expect(() => aliasedOption(parsed({ "--new": "a", "--old": "b" }), "--new", "--old")).toThrow(
      "--new and --old cannot be used together.",
    );
  });

  it("isHttpUrl accepts http and https only", () => {
    expect(isHttpUrl("https://example.com")).toBe(true);
    expect(isHttpUrl("http://localhost:3000/x")).toBe(true);
    expect(isHttpUrl("ftp://example.com")).toBe(false);
    expect(isHttpUrl("example.com")).toBe(false);
  });

  it("parseInitNetworks normalises the list and refuses duplicates and unknown networks", () => {
    expect(parseInitNetworks(" Base , arc ")).toEqual(["base", "arc"]);
    // Callers refuse solana with their own message.
    expect(parseInitNetworks("solana")).toEqual(["solana"]);
    for (const value of ["", " , ", "base,BASE"]) {
      expect(() => parseInitNetworks(value)).toThrow(
        "--networks must be a comma-separated list without duplicates.",
      );
    }
    expect(() => parseInitNetworks("base,polygon")).toThrow(
      "--networks supports base and arc; Solana vault setup is unavailable.",
    );
  });
});
