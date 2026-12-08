import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

import { runCli } from "./cli.js";
import { isMainModule } from "./main-module.js";

const dirs: string[] = [];

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "vapi-main-module-"));
  dirs.push(dir);
  const real = join(dir, "cli.js");
  writeFileSync(real, "");
  const link = join(dir, "vapi");
  symlinkSync(real, link);
  // Node reports the resolved path in import.meta.url (on macOS the temp dir
  // itself sits behind the /var -> /private/var symlink).
  return { real, link, url: pathToFileURL(realpathSync(real)).href };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("isMainModule", () => {
  it("runs when started through the npm bin symlink", () => {
    const { link, url } = fixture();
    expect(isMainModule(link, url)).toBe(true);
  });

  it("runs when started by its real path", () => {
    const { real, url } = fixture();
    expect(isMainModule(real, url)).toBe(true);
  });

  it("does not run when imported by another entry point", () => {
    const { url } = fixture();
    const other = fixture();
    expect(isMainModule(other.real, url)).toBe(false);
  });

  it("does not run without an entry or when the entry cannot be resolved", () => {
    const { url } = fixture();
    expect(isMainModule(undefined, url)).toBe(false);
    expect(isMainModule("/does/not/exist", url)).toBe(false);
  });
});

it("sets the executable exit status to the failing task command's return code", async () => {
  const args = ["task", "pool-claims", "--json"];
  const code = await runCli(args, { stdout: vi.fn(), stderr: vi.fn() });
  expect(code).toBe(1);
  const publishedEntry = readFileSync(
    new URL("../../vapi-network/src/cli.ts", import.meta.url),
    "utf8",
  );
  expect(publishedEntry).toMatch(/^process\.exitCode = await runCliWithUpdateCheck\(\);$/mu);

  const { argv, exitCode } = process;
  const stdout = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    process.argv = [process.execPath, fileURLToPath(new URL("./bin.ts", import.meta.url)), ...args];
    process.exitCode = 0;
    await import("./bin.js");
    expect(process.exitCode).toBe(code);
    expect(stdout).toHaveBeenCalledOnce();
  } finally {
    process.argv = argv;
    process.exitCode = exitCode;
    stdout.mockRestore();
  }
});
