import { EventEmitter } from "node:events";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { WalletStore, type SecretStore } from "@vapi-network/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { HELP_ALL, HELP_EXPERIMENTAL, runCli } from "./cli.js";
import type { CliDependencies, CliIo, CodeChild, CodeSpawn } from "./cli-context.js";
import { TASK_HELP } from "./commands/task/task.js";
import * as walletCommands from "./commands/wallet/index.js";

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "vapi-subcommand-help-"));
  vi.stubEnv("VAPI_HOME", home);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

function captureIo() {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const io: CliIo = {
    stdout: (line) => stdout.push(line),
    stderr: (line) => stderr.push(line),
  };
  return { io, stdout, stderr };
}

function fixture() {
  const forbidden = vi.fn((): never => {
    throw new Error("Unexpected command side effect");
  });
  const secretStore: SecretStore = {
    available: true,
    platform: "darwin",
    description: "Test secret store",
    get: forbidden,
    has: forbidden,
    set: forbidden,
    remove: forbidden,
  };
  const dependencies: CliDependencies = {
    env: { VAPI_HOME: home },
    interactive: true,
    stdinIsTTY: true,
    fetchImpl: forbidden,
    prompts: { secret: forbidden, line: forbidden },
    secretStore,
    secretBackendProbe: secretStore,
    code: { homedir: home, isExecutable: forbidden, spawn: forbidden },
    cloudBackup: { startRelay: forbidden, uploadBackup: forbidden },
  };
  return { ...captureIo(), dependencies, forbidden };
}

const usageLines = [
  ...`${HELP_ALL}\n${HELP_EXPERIMENTAL}`.matchAll(
    /^ {2}(vapi ([a-z][a-z-]*)(?: ([a-z][a-z-]*)(?= |$))?.*)$/gm,
  ),
].map(([, line, command, verb]) => ({
  line,
  path: verb === undefined ? [command!] : [command!, verb],
}));

describe("subcommand help", () => {
  it.each([
    { argv: ["login", "--help"], line: "vapi login [--account <name>]" },
    { argv: ["report", "--help"], line: 'vapi report "<what happened>"' },
    { argv: ["accounts", "caps", "--help"], line: "vapi accounts caps <name>" },
    { argv: ["task", "post", "--help"], line: "vapi task post" },
    { argv: ["task", "post", "--fund", "--help"], line: "vapi task post" },
    { argv: ["docs", "-h"], line: 'vapi docs "<question>"' },
    { argv: ["init", "--help"], line: "vapi setup" },
    { argv: ["wallet", "create", "--help"], line: "vapi accounts add <name>" },
    { argv: ["unlock", "--help"], line: "vapi vault unlock" },
    { argv: ["lock", "--help"], line: "vapi vault lock" },
    { argv: ["backup", "--cloud", "--help"], line: "vapi backup" },
    { argv: ["router", "buy", "--auto", "off", "--help"], line: "vapi router buy --auto" },
  ])("prints help for $argv", async ({ argv, line }) => {
    const f = fixture();
    expect(await runCli(argv, f.io, f.dependencies)).toBe(0);
    expect(f.stdout.join("\n")).toContain(line);
    expect(f.stderr).toEqual([]);
    expect(f.forbidden).not.toHaveBeenCalled();
  });

  it.each(usageLines)("prints $line", async ({ line, path }) => {
    const f = fixture();
    expect(await runCli([...path, "--help"], f.io, f.dependencies)).toBe(0);
    expect(f.stdout.join("\n")).toContain(line);
    expect(f.stderr).toEqual([]);
    expect(f.forbidden).not.toHaveBeenCalled();
  });

  it("uses the detailed task usage and preserves the task help text and JSON command", async () => {
    const f = fixture();
    for (const flag of ["help", "--help", "-h"]) {
      expect(await runCli(["task", flag, "--json"], f.io, f.dependencies)).toBe(0);
      expect(JSON.parse(f.stdout.pop()!)).toEqual({
        command: "task help",
        commandPath: ["task"],
        help: TASK_HELP,
        lines: TASK_HELP.split("\n"),
      });
    }
    expect(await runCli(["task", "submit", "--help"], f.io, f.dependencies)).toBe(0);
    expect(f.stdout[0]).toContain("--action commit");
    expect(f.stderr).toEqual([]);
  });

  it.each(["--help", "-h"])("accepts a redundant %s flag after task help", async (flag) => {
    const f = fixture();
    const code = await runCli(["task", "help", flag, "--json"], f.io, f.dependencies);
    expect.soft(code).toBe(0);
    expect(JSON.parse(f.stdout[0]!)).toEqual({
      command: "task help",
      commandPath: ["task"],
      help: TASK_HELP,
      lines: TASK_HELP.split("\n"),
    });
  });

  it("keeps description lines and emits the same text in one JSON object", async () => {
    const f = fixture();
    expect(await runCli(["sweep", "--help"], f.io, f.dependencies)).toBe(0);
    const help = f.stdout.pop()!;
    expect(help).toMatch(/\n {4}--asset eth moves the wallet's ETH/u);
    expect(await runCli(["sweep", "--help", "--json"], f.io, f.dependencies)).toBe(0);
    expect(f.stdout).toHaveLength(1);
    expect(JSON.parse(f.stdout[0]!)).toEqual({
      command: "sweep",
      commandPath: ["sweep"],
      help,
      lines: help.split("\n"),
    });
    expect(f.stderr).toEqual([]);
  });

  it("reports the matched verb in JSON and falls back to command help for an unknown verb", async () => {
    const f = fixture();
    expect(await runCli(["--json", "accounts", "caps", "--help"], f.io, f.dependencies)).toBe(0);
    const result = JSON.parse(f.stdout.pop()!);
    expect(result).toMatchObject({ command: "accounts caps", commandPath: ["accounts", "caps"] });
    expect(result.lines).toHaveLength(1);
    expect(await runCli(["accounts", "unlisted-verb", "--help"], f.io, f.dependencies)).toBe(0);
    expect(f.stdout[0]).toContain("vapi accounts add");
    expect(f.stdout[0]).toContain("vapi accounts distribute");
    expect(f.stderr).toEqual([]);
  });

  it.each(["login", "setup", "restore", "import", "mcp", "claude", "codex"])(
    "keeps %s help clear of command, wallet and backup side effects",
    async (command) => {
      const f = fixture();
      const openWallet = vi.spyOn(WalletStore, "open");
      const upload = vi.spyOn(walletCommands, "autoUploadBackup");
      const before = await readdir(home);
      const code = await runCli([command, "--help"], f.io, f.dependencies);
      expect(f.forbidden).not.toHaveBeenCalled();
      expect(openWallet).not.toHaveBeenCalled();
      expect(upload).not.toHaveBeenCalled();
      expect(await readdir(home)).toEqual(before);
      expect(f.stderr).toEqual([]);
      expect(code).toBe(0);
    },
  );

  it.each([
    { argv: ["router", "chat", "--model", "m", "--system", "--help", "hi"], option: "--system" },
    { argv: ["pay", "--resume", "--help"], option: "--resume" },
  ])("leaves --help as the value of $option for the command parser", async ({ argv, option }) => {
    const f = fixture();
    expect(await runCli(argv, f.io, f.dependencies)).toBe(2);
    expect(f.stderr).toEqual([`Expected ${option} <value>.`]);
    expect(f.stdout).toEqual([]);
  });

  it("leaves -h as a login label", async () => {
    const f = fixture();
    const openWallet = vi.spyOn(WalletStore, "open");
    await runCli(["login", "--label", "-h"], f.io, f.dependencies);
    expect(openWallet).toHaveBeenCalled();
    expect(f.stdout.join("\n")).not.toContain("vapi login [--account");
  });

  it.each(["claude", "codex"])("forwards --help after -- to %s", async (tool) => {
    const f = fixture();
    class Child extends EventEmitter {
      kill() {
        return true;
      }
    }
    const spawn = vi.fn<CodeSpawn>(() => {
      const child = new Child() as Child & CodeChild;
      queueMicrotask(() => child.emit("exit", 0, null));
      return child;
    });
    const binary = join(home, tool);
    f.dependencies.env!.PATH = home;
    f.dependencies.code = {
      ...f.dependencies.code,
      selfPath: join(home, "vapi"),
      isExecutable: async (path) => path === binary,
      realpath: async (path) => path,
      spawn,
    };
    expect(await runCli([tool, "--own", "--", "--help"], f.io, f.dependencies)).toBe(0);
    expect(spawn).toHaveBeenCalledExactlyOnceWith(binary, ["--help"], expect.any(Object));
    expect(f.forbidden).not.toHaveBeenCalled();
  });

  it.each([
    { tool: "claude", args: ["--own", "mcp", "--help"], forwarded: ["mcp", "--help"] },
    { tool: "codex", args: ["--own", "exec", "-h"], forwarded: ["exec", "-h"] },
    { tool: "claude", args: ["--own", "-p", "--help"], forwarded: ["-p", "--help"] },
  ])("forwards a help flag after the tool's own arguments to $tool", async (c) => {
    const f = fixture();
    class Child extends EventEmitter {
      kill() {
        return true;
      }
    }
    const spawn = vi.fn<CodeSpawn>(() => {
      const child = new Child() as Child & CodeChild;
      queueMicrotask(() => child.emit("exit", 0, null));
      return child;
    });
    const binary = join(home, c.tool);
    f.dependencies.env!.PATH = home;
    f.dependencies.code = {
      ...f.dependencies.code,
      selfPath: join(home, "vapi"),
      isExecutable: async (path) => path === binary,
      realpath: async (path) => path,
      spawn,
    };
    expect(await runCli([c.tool, ...c.args], f.io, f.dependencies)).toBe(0);
    expect(spawn).toHaveBeenCalledExactlyOnceWith(binary, c.forwarded, expect.any(Object));
    expect(f.stdout.join("\n")).not.toContain(`vapi ${c.tool} [--vapi|--own]`);
  });

  it.each(["claude", "codex"])(
    "shows launcher usage for %s after its own options",
    async (tool) => {
      const f = fixture();
      expect(await runCli([tool, "--own", "--model", "m", "--help"], f.io, f.dependencies)).toBe(0);
      expect(f.stdout[0]).toContain(`vapi ${tool} [--vapi|--own]`);
      expect(f.forbidden).not.toHaveBeenCalled();
    },
  );

  it("leaves -- handling to other command parsers", async () => {
    const f = fixture();
    expect(await runCli(["report", "--", "--help"], f.io, f.dependencies)).toBe(2);
    expect(f.stderr).toEqual(["Unknown option --."]);
  });

  it("preserves the unknown command error", async () => {
    const f = fixture();
    expect(await runCli(["not-a-command", "--help"], f.io, f.dependencies)).toBe(2);
    expect(f.stderr).toEqual(['Unknown command "not-a-command". Run vapi help.']);
    expect(f.stdout).toEqual([]);
  });
});
