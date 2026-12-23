import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  BASE_MAINNET_CAIP2,
  __setAtomicFileTestHooks,
  createRunBudget,
  getVapiPaths,
  readAgentProfile,
  type AgentProfile,
  type ChatResult,
  type SecretStore,
  type WalletRegistry,
  WalletStore,
  withFileLock,
  writeAgentProfile,
  writeSwarm,
} from "@vapi-network/core";
import {
  AGENT_LINK_REVOKED_MESSAGE,
  type DeviceLinkStart,
  type LinkResult,
  type forgetAgentLink,
  type pollDeviceLink,
  type startDeviceLink,
} from "@vapi-network/core/agent-link";
import {
  RouterClientError,
  type AgentRouterUsage,
  type RouterClientDeps,
} from "@vapi-network/core/router-client";
import * as taskOperations from "@vapi-network/core/tasks";
import {
  createAgentRunDeps,
  registeredAgentProfileSchema,
  type RunAgentDeps,
  type Runtime,
  type RuntimeStatus,
  type getWallet,
} from "@vapi-network/mcp";
import { afterEach, describe, expect, it, vi } from "vitest";

import { runCli, type CliDependencies, type CliIo } from "../../cli.js";
import { buildAgentRunDeps } from "./agent-run.js";

const { taskPolicyForWallet } = taskOperations;

const PASSPHRASE = "passphrase-that-must-stay-secret";
const RECOVERY_PHRASE =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const PRIVATE_KEY = `0x${"42".repeat(32)}`;
const API_KEY = "vapi_sk_1234567890abcdef";
const ACCESS_TOKEN = "token-that-must-stay-secret";
const ROUTER_KEY = "router-key-that-must-stay-secret";
const OWNER = "0x1111111111111111111111111111111111111111" as const;
const START: DeviceLinkStart = {
  clientId: "agent_researcher",
  deviceCode: "device-code-that-must-stay-secret",
  userCode: "BCDF-GHJK",
  verificationUri: "https://api.vapinetwork.ai/link",
  verificationUriComplete: "https://api.vapinetwork.ai/link?code=BCDF-GHJK",
  expiresIn: 600,
  interval: 5,
  autoApproved: false,
};
const LINK_RESULT: LinkResult = {
  tokens: {
    accessToken: ACCESS_TOKEN,
    refreshToken: "refresh-token-that-must-stay-secret",
    expiresAt: Date.now() + 60 * 60 * 1_000,
    scopes: ["mcp:call", "router.use"],
  },
  owner: OWNER,
  routerKey: ROUTER_KEY,
  routerBaseUrl: "https://router.vapinetwork.ai",
};

const originalHome = process.env.VAPI_HOME;
const originalPassword = process.env.VAPI_KEYSTORE_PASSWORD;
const homes: string[] = [];
let activeSecretStore: SecretStore | undefined;
let activeSecretEntries: Record<string, string> | undefined;

afterEach(async () => {
  __setAtomicFileTestHooks(undefined);
  vi.restoreAllMocks();
  restoreEnvironment("VAPI_HOME", originalHome);
  restoreEnvironment("VAPI_KEYSTORE_PASSWORD", originalPassword);
  activeSecretStore = undefined;
  activeSecretEntries = undefined;
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
});

describe("vapi agent create", () => {
  it.each([
    [
      ["agent", "create"],
      "Missing <name>.\nUsage: vapi agent create <name> --model <id> --instructions <file> [--call-budget <usd>] [--max-per-call <usd>] [--router-budget <usd>] [--approve-above <usd>] [--max-per-task <usd>] [--auto-release-below <usd>] [--include-unverified] [--max-steps <n>] [--yes]",
    ],
    [
      ["agent", "create", "researcher"],
      "Missing --model <id>.\nUsage: vapi agent create <name> --model <id> --instructions <file> [--call-budget <usd>] [--max-per-call <usd>] [--router-budget <usd>] [--approve-above <usd>] [--max-per-task <usd>] [--auto-release-below <usd>] [--include-unverified] [--max-steps <n>] [--yes]",
    ],
  ] as const)("names the missing argument and prints create usage", async (argv, expected) => {
    await temporaryHome();
    const captured = captureIo();

    expect(await runCli([...argv], captured.io, createDependencies())).toBe(2);
    expect(captured.stderr).toEqual([expected]);
  });

  it("creates wallets, applies default and requested caps, and suggests Router allowances", async () => {
    const home = await temporaryHome();
    const instructions = join(home, "instructions.md");
    await writeFile(instructions, "Research carefully.\n", "utf8");
    const start = vi.fn<typeof startDeviceLink>(async () => START);
    const poll = vi.fn<typeof pollDeviceLink>(async () => LINK_RESULT);
    const dependencies = createDependencies({
      interactive: true,
      agentLink: { startDeviceLink: start, pollDeviceLink: poll },
    });

    const defaults = captureIo();
    expect(
      await runCli(
        [
          "agent",
          "create",
          "researcher",
          "--model",
          "router/test",
          "--instructions",
          instructions,
          "--json",
        ],
        defaults.io,
        dependencies,
      ),
    ).toBe(0);
    const defaultResult = JSON.parse(onlyStdout(defaults)) as Record<string, unknown>;
    expect(defaultResult).toMatchObject({
      name: "researcher",
      wallet: "researcher",
      address: expect.stringMatching(/^0x[0-9a-fA-F]{40}$/u),
      model: "router/test",
      spendCaps: { perCallAtomic: "50000", perDayAtomic: "1000000" },
      routerAllowanceUsd: 1,
    });
    expect(defaultResult.fundingHint).toBe(
      `Fund it: send a few USDC on Base to ${String(defaultResult.address)} (vapi fund --account researcher)`,
    );
    expect(start.mock.calls[0]![0]).toMatchObject({
      label: "researcher",
      routerAllowanceUsd: 1,
    });

    const custom = captureIo();
    expect(
      await runCli(
        [
          "agent",
          "create",
          "analyst",
          "--model",
          "router/test",
          "--instructions",
          instructions,
          "--call-budget",
          "2.5/day",
          "--max-per-call",
          "0.125",
          "--router-budget",
          "3.25/day",
          "--approve-above",
          "0.75",
          "--include-unverified",
          "--max-steps",
          "20",
          "--json",
        ],
        custom.io,
        dependencies,
      ),
    ).toBe(0);
    expect(JSON.parse(onlyStdout(custom))).toMatchObject({
      name: "analyst",
      spendCaps: { perCallAtomic: "125000", perDayAtomic: "2500000" },
      routerAllowanceUsd: 3.25,
    });
    expect(start.mock.calls[1]![0]).toMatchObject({ label: "analyst", routerAllowanceUsd: 3.25 });
    const profile = await readAgentProfile(home, "analyst");
    expect(profile).toMatchObject({
      verifiedOnly: false,
      approveAboveUsd: 0.75,
      maxSteps: 20,
      instructions: "Research carefully.\n",
    });
    const store = await WalletStore.open(home);
    expect(store.entry("researcher")?.spendCaps).toEqual({
      perCallAtomic: "50000",
      perDayAtomic: "1000000",
    });
    expect(store.entry("analyst")?.spendCaps).toEqual({
      perCallAtomic: "125000",
      perDayAtomic: "2500000",
    });
    const audit = await readFile(join(home, "audit.log"), "utf8");
    expect(audit.match(/"event":"wallet\.caps"/gu)).toHaveLength(2);
    expect(noSecrets(allOutput(defaults))).toBe(true);
    expect(noSecrets(allOutput(custom))).toBe(true);
  });

  it.each([false, true])(
    "uses defaults without prompting under --json (interactive: %s)",
    async (interactive) => {
      const home = await temporaryHome();
      const instructions = join(home, "instructions.md");
      await writeFile(instructions, "Research carefully.");
      const line = vi.fn(async () => {
        throw new Error("Unexpected prompt");
      });
      const captured = captureIo();
      expect(
        await runCli(
          [
            "agent",
            "create",
            "researcher",
            "--model",
            "router/test",
            "--instructions",
            instructions,
            "--json",
          ],
          captured.io,
          createDependencies({
            interactive,
            now: () => new Date("2026-09-23T00:00:00.000Z"),
            prompts: { secret: async () => PASSPHRASE, line },
            agentLink: {
              startDeviceLink: async () => START,
              pollDeviceLink: async () => LINK_RESULT,
            },
          }),
        ),
      ).toBe(0);
      expect(line).not.toHaveBeenCalled();
      expect(JSON.parse(onlyStdout(captured))).toMatchObject({
        maxPerTaskUsd: 100,
        autoReleaseBelowUsd: 25,
      });
      expect(
        JSON.parse(await readFile(join(home, "agents", "researcher.json"), "utf8")),
      ).toMatchObject({ maxPerTaskUsd: 100, autoReleaseBelowUsd: 25 });
    },
  );

  it("uses defaults without prompting in noninteractive human mode", async () => {
    const home = await temporaryHome();
    const instructions = join(home, "instructions.md");
    await writeFile(instructions, "Research carefully.");
    const line = vi.fn(async () => {
      throw new Error("Unexpected prompt");
    });
    expect(
      await runCli(
        ["agent", "create", "researcher", "--model", "router/test", "--instructions", instructions],
        captureIo().io,
        createDependencies({
          now: () => new Date("2026-09-23T00:00:00.000Z"),
          prompts: { secret: async () => PASSPHRASE, line },
          agentLink: {
            startDeviceLink: async () => START,
            pollDeviceLink: async () => LINK_RESULT,
          },
        }),
      ),
    ).toBe(0);
    expect(line).not.toHaveBeenCalled();
    expect(
      JSON.parse(await readFile(join(home, "agents", "researcher.json"), "utf8")),
    ).toMatchObject({ maxPerTaskUsd: 100, autoReleaseBelowUsd: 25 });
  });

  it("uses task policy defaults without prompting under --yes in interactive human mode", async () => {
    const home = await temporaryHome();
    const instructions = join(home, "instructions.md");
    await writeFile(instructions, "Research carefully.");
    const line = vi.fn(async () => {
      throw new Error("Unexpected prompt");
    });
    expect(
      await runCli(
        [
          "agent",
          "create",
          "researcher",
          "--model",
          "router/test",
          "--instructions",
          instructions,
          "--yes",
        ],
        captureIo().io,
        createDependencies({
          interactive: true,
          now: () => new Date("2026-09-23T00:00:00.000Z"),
          prompts: { secret: async () => PASSPHRASE, line },
          agentLink: {
            startDeviceLink: async () => START,
            pollDeviceLink: async () => LINK_RESULT,
          },
        }),
      ),
    ).toBe(0);
    expect(line).not.toHaveBeenCalled();
    expect(
      JSON.parse(await readFile(join(home, "agents", "researcher.json"), "utf8")),
    ).toMatchObject({ maxPerTaskUsd: 100, autoReleaseBelowUsd: 25 });
  });

  it("honors explicit task policy flags with --yes", async () => {
    const home = await temporaryHome();
    const instructions = join(home, "instructions.md");
    await writeFile(instructions, "Research carefully.");
    const line = vi.fn(async () => {
      throw new Error("Unexpected prompt");
    });
    const captured = captureIo();
    expect(
      await runCli(
        [
          "agent",
          "create",
          "researcher",
          "--model",
          "router/test",
          "--instructions",
          instructions,
          "--yes",
          "--max-per-task",
          "42.5",
          "--auto-release-below",
          "7.25",
          "--json",
        ],
        captured.io,
        createDependencies({
          interactive: true,
          now: () => new Date("2026-09-23T00:00:00.000Z"),
          prompts: { secret: async () => PASSPHRASE, line },
          agentLink: {
            startDeviceLink: async () => START,
            pollDeviceLink: async () => LINK_RESULT,
          },
        }),
      ),
    ).toBe(0);
    expect(line).not.toHaveBeenCalled();
    expect(JSON.parse(onlyStdout(captured))).toMatchObject({
      maxPerTaskUsd: 42.5,
      autoReleaseBelowUsd: 7.25,
    });
  });

  it.each([
    { answers: ["", ""], expected: { maxPerTaskUsd: 100, autoReleaseBelowUsd: 25 } },
    {
      answers: ["12.345678", "2.5"],
      expected: { maxPerTaskUsd: 12.345678, autoReleaseBelowUsd: 2.5 },
    },
  ])(
    "prompts for task policy in interactive human mode: $answers",
    async ({ answers, expected }) => {
      const home = await temporaryHome();
      const instructions = join(home, "instructions.md");
      await writeFile(instructions, "Research carefully.");
      const line = vi.fn().mockResolvedValueOnce(answers[0]).mockResolvedValueOnce(answers[1]);
      expect(
        await runCli(
          [
            "agent",
            "create",
            "researcher",
            "--model",
            "router/test",
            "--instructions",
            instructions,
          ],
          captureIo().io,
          createDependencies({
            interactive: true,
            now: () => new Date("2026-09-23T00:00:00.000Z"),
            prompts: { secret: async () => PASSPHRASE, line },
            agentLink: {
              startDeviceLink: async () => START,
              pollDeviceLink: async () => LINK_RESULT,
            },
          }),
        ),
      ).toBe(0);
      expect(line.mock.calls).toEqual([
        ["Max per task in USD [100]: "],
        ["Auto-release below in USD [25]: "],
      ]);
      expect(
        JSON.parse(await readFile(join(home, "agents", "researcher.json"), "utf8")),
      ).toMatchObject(expected);
    },
  );

  it.each([false, true])(
    "writes explicit task policy without prompting (json: %s)",
    async (json) => {
      const home = await temporaryHome();
      const instructions = join(home, "instructions.md");
      await writeFile(instructions, "Research carefully.");
      const line = vi.fn(async () => {
        throw new Error("Unexpected prompt");
      });
      const captured = captureIo();
      expect(
        await runCli(
          [
            "agent",
            "create",
            "researcher",
            "--model",
            "router/test",
            "--instructions",
            instructions,
            "--max-per-task",
            "50.123456",
            "--auto-release-below",
            "0",
            ...(json ? ["--json"] : []),
          ],
          captured.io,
          createDependencies({
            interactive: true,
            now: () => new Date("2026-09-23T00:00:00.000Z"),
            prompts: { secret: async () => PASSPHRASE, line },
            agentLink: {
              startDeviceLink: async () => START,
              pollDeviceLink: async () => LINK_RESULT,
            },
          }),
        ),
      ).toBe(0);
      expect(line).not.toHaveBeenCalled();
      const expected = { maxPerTaskUsd: 50.123456, autoReleaseBelowUsd: 0 };
      expect(
        JSON.parse(await readFile(join(home, "agents", "researcher.json"), "utf8")),
      ).toMatchObject(expected);
      if (json) expect(JSON.parse(onlyStdout(captured))).toMatchObject(expected);
    },
  );

  it.each(["--max-per-task", "--auto-release-below"])(
    "rejects invalid %s before creating a wallet or profile",
    async (option) => {
      const home = await temporaryHome();
      const instructions = join(home, "instructions.md");
      await writeFile(instructions, "Research carefully.");
      const start = vi.fn<typeof startDeviceLink>(async () => START);
      const writeProfile = vi.fn<typeof writeAgentProfile>();
      const captured = captureIo();
      expect(
        await runCli(
          [
            "agent",
            "create",
            "researcher",
            "--model",
            "router/test",
            "--instructions",
            instructions,
            "--yes",
            option,
            "invalid",
            "--json",
          ],
          captured.io,
          createDependencies({
            agent: { writeAgentProfile: writeProfile },
            agentLink: { startDeviceLink: start, pollDeviceLink: async () => LINK_RESULT },
          }),
        ),
      ).toBe(2);
      expect(JSON.parse(onlyStdout(captured))).toEqual({
        error: `${option} must be a US dollar amount such as 0.25 or 10.`,
        exitCode: 2,
      });
      expect((await WalletStore.open(home)).has("researcher")).toBe(false);
      expect(await readdir(home)).not.toContain("agents");
      expect(start).not.toHaveBeenCalled();
      expect(writeProfile).not.toHaveBeenCalled();
    },
  );

  it.each(["--max-per-task", "--auto-release-below"])(
    "rejects invalid prompted %s without changing existing wallet caps",
    async (option) => {
      const home = await homeWithAgent();
      await rm(join(home, "agents", "researcher.json"));
      const instructions = join(home, "instructions.md");
      await writeFile(instructions, "Research carefully.");
      const line = vi
        .fn()
        .mockResolvedValueOnce(option === "--max-per-task" ? "invalid" : "")
        .mockResolvedValueOnce("invalid");
      const start = vi.fn<typeof startDeviceLink>(async () => START);
      const captured = captureIo();
      expect(
        await runCli(
          [
            "agent",
            "create",
            "researcher",
            "--model",
            "router/test",
            "--instructions",
            instructions,
          ],
          captured.io,
          createDependencies({
            interactive: true,
            prompts: { secret: async () => PASSPHRASE, line },
            agentLink: { startDeviceLink: start, pollDeviceLink: async () => LINK_RESULT },
          }),
        ),
      ).toBe(2);
      expect(captured.stdout).toEqual([]);
      expect(captured.stderr).toEqual([`${option} must be a US dollar amount such as 0.25 or 10.`]);
      expect((await WalletStore.open(home)).entry("researcher")?.spendCaps).toEqual({
        perCallAtomic: "1000000",
        perDayAtomic: "2000000",
      });
      await expect(stat(join(home, "agents", "researcher.json"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect(start).not.toHaveBeenCalled();
    },
  );

  it("refuses to replace an existing profile", async () => {
    const home = await temporaryHome();
    const instructions = join(home, "instructions.md");
    await writeFile(instructions, "Research carefully.\n", "utf8");
    await writeAgentProfile(home, profile());
    const start = vi.fn<typeof startDeviceLink>(async () => START);
    const captured = captureIo();

    expect(
      await runCli(
        [
          "agent",
          "create",
          "researcher",
          "--model",
          "router/test",
          "--instructions",
          instructions,
          "--json",
        ],
        captured.io,
        createDependencies({
          agentLink: { startDeviceLink: start, pollDeviceLink: async () => LINK_RESULT },
        }),
      ),
    ).toBe(1);
    expect(JSON.parse(onlyStdout(captured))).toEqual({
      error: "Agent researcher already exists.",
      exitCode: 1,
    });
    expect(start).not.toHaveBeenCalled();
    expect((await WalletStore.open(home)).has("researcher")).toBe(false);
  });
});

describe("vapi agent show", () => {
  it("prints policy and wallet caps in human output", async () => {
    await homeWithAgent();
    const captured = captureIo();
    expect(await runCli(["agent", "show", "researcher"], captured.io, createDependencies())).toBe(
      0,
    );
    const output = onlyStdout(captured);
    expect(output).toContain("Max per task: $100.00");
    expect(output).toContain("Auto-release below: $25.00");
    expect(output).toContain("Per call: $1.00");
    expect(output).toContain("Per day: $2.00");
    expect(captured.stderr).toEqual([]);
  });

  it("prints exactly the profile summary and spend caps as JSON", async () => {
    await homeWithAgent({ maxPerTaskUsd: 40, autoReleaseBelowUsd: 10 });
    const captured = captureIo();
    expect(
      await runCli(["agent", "show", "researcher", "--json"], captured.io, createDependencies()),
    ).toBe(0);
    expect(JSON.parse(onlyStdout(captured))).toEqual({
      name: "researcher",
      wallet: "researcher",
      model: "router/test",
      paused: false,
      verifiedOnly: true,
      approveAboveUsd: 0.5,
      maxPerTaskUsd: 40,
      autoReleaseBelowUsd: 10,
      maxSteps: 12,
      tools: ["call.search", "call.inspect", "call.pay"],
      grants: [],
      spendCaps: { perCallAtomic: "1000000", perDayAtomic: "2000000" },
    });
    expect(captured.stderr).toEqual([]);
  });

  it("reports null caps when the profile wallet is missing", async () => {
    const home = await temporaryHome();
    await writeAgentProfile(home, profile({ wallet: "absent" }));
    const captured = captureIo();
    expect(
      await runCli(["agent", "show", "researcher", "--json"], captured.io, createDependencies()),
    ).toBe(0);
    expect(JSON.parse(onlyStdout(captured))).toMatchObject({ wallet: "absent", spendCaps: null });
  });

  it("shows defaults for older on-disk profiles without task policy fields", async () => {
    const home = await homeWithAgent();
    const path = join(home, "agents", "researcher.json");
    const legacy = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
    delete legacy.maxPerTaskUsd;
    delete legacy.autoReleaseBelowUsd;
    await writeFile(path, JSON.stringify(legacy));
    const captured = captureIo();
    expect(
      await runCli(["agent", "show", "researcher", "--json"], captured.io, createDependencies()),
    ).toBe(0);
    expect(JSON.parse(onlyStdout(captured))).toMatchObject({
      maxPerTaskUsd: 100,
      autoReleaseBelowUsd: 25,
    });
    expect(JSON.parse(await readFile(path, "utf8"))).not.toHaveProperty("maxPerTaskUsd");
  });

  it.each([false, true])(
    "reports a missing agent through existing error handling (json: %s)",
    async (json) => {
      await temporaryHome();
      const captured = captureIo();
      expect(
        await runCli(
          ["agent", "show", "missing", ...(json ? ["--json"] : [])],
          captured.io,
          createDependencies(),
        ),
      ).toBe(1);
      const error = "No agent named missing. Create it with vapi agent create missing.";
      if (json) {
        expect(JSON.parse(onlyStdout(captured))).toEqual({ error, exitCode: 1 });
        expect(captured.stderr).toEqual([]);
      } else {
        expect(captured.stdout).toEqual([]);
        expect(captured.stderr).toEqual([error]);
      }
    },
  );
});

describe("vapi agent run", () => {
  it("builds reusable run dependencies with run metadata and forced-decline approvals", async () => {
    const home = await homeWithAgent();
    const line = vi.fn(async () => "yes");
    let refill: RouterClientDeps["refill"];
    const routerChat = vi.fn(async (deps: RouterClientDeps) => {
      refill = deps.refill;
      return textReply("Done.");
    });
    const createDeps = vi.fn<typeof createAgentRunDeps>((input) => createAgentRunDeps(input));
    const budget = createRunBudget({ id: "run_swarm_member", limitAtomic: 250_000n });
    const runMeta = {
      swarm: "team",
      member: "researcher",
      parentRunId: "run_swarm_parent",
    };
    const dependencies = createDependencies({
      interactive: true,
      prompts: { secret: async () => PASSPHRASE, line },
      router: { routerChat },
      agent: { createAgentRunDeps: createDeps },
    });

    const built = await buildAgentRunDeps({
      profile: profile(),
      runId: "run_swarm_member",
      budget,
      runMeta,
      approvals: "decline",
      json: false,
      io: captureIo().io,
      dependencies,
    });

    expect(createDeps).toHaveBeenCalledOnce();
    expect(createDeps.mock.calls[0]![0]).toMatchObject({
      runId: "run_swarm_member",
      budget,
      runMeta,
    });
    const currentSpendCaps = createDeps.mock.calls[0]![0].currentSpendCaps;
    expect(currentSpendCaps).toBeTypeOf("function");
    const writer = await WalletStore.open(home);
    await writer.setSpendCaps("researcher", {
      perCallAtomic: "10000",
      perDayAtomic: "10000",
    });
    await expect(currentSpendCaps!()).resolves.toEqual({
      perCallAtomic: "10000",
      perDayAtomic: "10000",
    });
    await built.chat({ model: "router/test", messages: [] });
    expect(refill?.run).toEqual({ id: "run_swarm_member", ...runMeta });
    await expect(
      built.approve({ ref: "report", priceUsd: 0.8, reason: "Above the threshold." }),
    ).resolves.toBe(false);
    expect(line).not.toHaveBeenCalled();
  });

  it("passes a hard run budget to Call and Router payments and returns it as JSON", async () => {
    await homeWithAgent();
    let refill: RouterClientDeps["refill"];
    const routerChat = vi.fn(async (deps: RouterClientDeps) => {
      refill = deps.refill;
      return textReply("Budgeted answer.");
    });
    const createDeps = vi.fn<typeof createAgentRunDeps>((input) => createAgentRunDeps(input));
    const captured = captureIo();

    expect(
      await runCli(
        ["agent", "run", "researcher", "Answer safely", "--budget", "0.25", "--json"],
        captured.io,
        {
          ...createDependencies(),
          router: { routerChat },
          agent: { createAgentRunDeps: createDeps },
        },
      ),
    ).toBe(0);

    const input = createDeps.mock.calls[0]![0];
    expect(input.budget?.limitAtomic).toBe(250_000n);
    expect(input.budget?.id).toBe(input.runId);
    expect(refill?.runBudget).toBe(input.budget);
    expect(refill?.run).toEqual({ id: input.runId });
    expect(JSON.parse(onlyStdout(captured))).toMatchObject({
      runId: input.runId,
      answer: "Budgeted answer.",
      stoppedBecause: { type: "stopped", reason: "finished" },
      budget: { limitUsd: 0.25, spentUsd: 0 },
    });
  });

  it.each(["0", "0.1234567", "not-money"])(
    "returns a usage error for invalid --budget %s",
    async (value) => {
      await temporaryHome();
      const captured = captureIo();

      expect(
        await runCli(
          ["agent", "run", "researcher", "Do work", "--budget", value],
          captured.io,
          createDependencies(),
        ),
      ).toBe(2);
      expect(captured.stderr).toEqual([
        "--budget must be a positive US dollar amount with at most 6 decimals, such as 0.25 or 10.",
      ]);
    },
  );

  it("resolves auto-refill caps again when the purchase is attempted", async () => {
    const home = await homeWithAgent();
    const store = await WalletStore.open(home);
    await store.setRouterRefill("researcher", { belowUsd: 0.5, tierUsd: 1 });
    const routerChat = vi.fn(async (deps: RouterClientDeps) => {
      const writer = await WalletStore.open(home);
      await writer.setSpendCaps("researcher", { perCallAtomic: "0", perDayAtomic: "0" });
      const caps =
        typeof deps.refill?.caps === "function" ? await deps.refill.caps() : deps.refill?.caps;
      expect(caps).toEqual({ perCallAtomic: "0", perDayAtomic: "0" });
      return textReply("Caps reloaded.");
    });
    const captured = captureIo();

    expect(
      await runCli(["agent", "run", "researcher", "Check caps"], captured.io, {
        ...createDependencies(),
        router: { routerChat },
      }),
    ).toBe(0);
    expect(captured.stdout.at(-1)).toBe("Caps reloaded.");
  });

  it("never asks on a non-TTY and declines a scripted above-threshold payment", async () => {
    const home = await homeWithAgent();
    const line = vi.fn(async () => "yes");
    const readStdin = vi.fn(async () => "yes");
    const pay = vi.fn<RunAgentDeps["pay"]>(async () => ({
      ok: true,
      status: 200,
      body: { report: true },
      amountUsd: 0.8,
      network: "eip155:8453",
    }));
    const scripted = scriptedChat();
    const routerChat = vi.fn(async (_deps: RouterClientDeps) => scripted.shift()!);
    const createDeps = vi.fn<typeof createAgentRunDeps>((input) => ({
      profile: input.profile,
      config: input.config,
      home: input.home,
      chat: input.chat,
      search: vi
        .fn()
        .mockResolvedValue([
          { ref: "report", name: "DEX report", priceUsd: 0.8, verification: "verified" },
        ]),
      inspect: vi.fn().mockResolvedValue(inspected("$0.80")),
      pay,
      caps: { perCallUsd: 1 },
      approve: input.approve,
      ...(input.onEvent === undefined ? {} : { onEvent: input.onEvent }),
      ...(input.tty === undefined ? {} : { tty: input.tty }),
    }));
    const captured = captureIo();

    expect(
      await runCli(["agent", "run", "researcher", "Find the DEX report"], captured.io, {
        ...createDependencies(),
        interactive: false,
        prompts: { secret: async () => PASSPHRASE, line },
        readStdin,
        router: { routerChat },
        agent: { createAgentRunDeps: createDeps },
      }),
    ).toBe(0);

    expect(line).not.toHaveBeenCalled();
    expect(readStdin).not.toHaveBeenCalled();
    expect(pay).not.toHaveBeenCalled();
    expect(captured.stdout).toContain('→ search "base dex volume"');
    expect(captured.stdout.join("\n")).toContain("✗ declined report: Payment was not approved:");
    expect(captured.stdout.at(-1)).toBe("Declined.");
    expect(await readAgentProfile(home, "researcher")).toMatchObject({ paused: false });
  });

  it("exits 1 with the exact paused message before unlocking", async () => {
    const home = await homeWithAgent({ paused: true });
    delete process.env.VAPI_KEYSTORE_PASSWORD;
    const secret = vi.fn(async () => PASSPHRASE);
    const captured = captureIo();

    expect(
      await runCli(["agent", "run", "researcher", "Do work"], captured.io, {
        ...createDependencies(),
        interactive: true,
        prompts: { secret },
      }),
    ).toBe(1);
    expect(captured.stdout).toEqual([]);
    expect(captured.stderr).toEqual([
      "Agent researcher is paused. Run vapi agent resume researcher.",
    ]);
    expect(secret).not.toHaveBeenCalled();
    expect(await readAgentProfile(home, "researcher")).toMatchObject({ paused: true });
  });

  it("exits 1 with the revoked-link sentence when Router access is rejected", async () => {
    await homeWithAgent();
    const routerChat = vi.fn(async () => {
      throw new RouterClientError("not_linked", AGENT_LINK_REVOKED_MESSAGE);
    });
    const captured = captureIo();

    expect(
      await runCli(["agent", "run", "researcher", "Do work"], captured.io, {
        ...createDependencies(),
        router: { routerChat },
      }),
    ).toBe(1);
    expect(captured.stdout).toEqual([]);
    expect(captured.stderr).toEqual([AGENT_LINK_REVOKED_MESSAGE]);
    expect(noSecrets(allOutput(captured))).toBe(true);
  });

  it("writes only the result JSON and never serializes credentials", async () => {
    await homeWithAgent();
    const scripted = [textReply("Safe answer.")];
    const routerChat = vi.fn(async () => scripted.shift()!);
    const createDeps = vi.fn<typeof createAgentRunDeps>((input) => ({
      profile: input.profile,
      config: input.config,
      home: input.home,
      chat: input.chat,
      search: vi.fn(),
      inspect: vi.fn(),
      pay: vi.fn(),
      caps: { perCallUsd: 1 },
      approve: input.approve,
      ...(input.onEvent === undefined ? {} : { onEvent: input.onEvent }),
      ...(input.tty === undefined ? {} : { tty: input.tty }),
    }));
    const captured = captureIo();

    expect(
      await runCli(["agent", "run", "researcher", "Answer safely", "--json"], captured.io, {
        ...createDependencies(),
        router: { routerChat },
        agent: { createAgentRunDeps: createDeps },
      }),
    ).toBe(0);
    expect(JSON.parse(onlyStdout(captured))).toMatchObject({
      answer: "Safe answer.",
      stoppedBecause: { type: "stopped", reason: "finished" },
      paidUsd: 0,
      steps: 1,
    });
    expect(noSecrets(allOutput(captured))).toBe(true);
  });

  it.each([false, true])(
    "shows public refill evidence in attached output (json: %s)",
    async (json) => {
      await homeWithAgent();
      const refill = refillPurchase();
      const captured = captureIo();
      expect(
        await runCli(
          ["agent", "run", "researcher", "Answer", ...(json ? ["--json"] : [])],
          captured.io,
          {
            ...createDependencies(),
            router: { routerChat: async () => ({ ...textReply("Done."), refill }) },
          },
        ),
      ).toBe(0);
      if (json) {
        expect(JSON.parse(onlyStdout(captured)).refills).toEqual([
          {
            receipt: {
              id: refill.receipt.id,
              amountUsd: 5,
              network: "eip155:8453",
              settlement: "succeeded",
              transaction: refill.receipt.settlement!.transaction,
            },
            balance: refill.balance,
            warnings: refill.warnings,
          },
        ]);
      } else {
        expect(onlyStdout(captured)).toBe("Done.");
        expect(captured.stderr).toEqual([
          `Receipt: ${refill.receipt.id}`,
          `Transaction: ${refill.receipt.settlement!.transaction}`,
          refill.warnings![0]!.message,
        ]);
      }
      expect(allOutput(captured)).not.toContain("private-receipt-sentinel");
    },
  );

  it("keeps only the public refill transaction through result-file redaction", async () => {
    const home = await homeWithAgent();
    const resultFile = join(home, "runs", "refill.result.json");
    const refill = refillPurchase();
    refill.warnings![0]!.message += ` ${API_KEY}`;
    const captured = captureIo();
    expect(
      await runCli(
        ["agent", "run", "researcher", "Answer", "--result-file", resultFile, "--json"],
        captured.io,
        {
          ...createDependencies({ env: { VAPI_API_KEY: API_KEY } }),
          router: {
            routerChat: async () => ({
              ...textReply(`Done. ${API_KEY} ${refill.receipt.settlement!.transaction}`),
              refill,
            }),
          },
        },
      ),
    ).toBe(0);
    const envelope = JSON.parse(await readFile(resultFile, "utf8"));
    expect(envelope.result.refills[0]).toMatchObject({
      receipt: { id: refill.receipt.id, transaction: refill.receipt.settlement!.transaction },
      warnings: [{ code: "receipt_unavailable", message: expect.stringContaining("[redacted]") }],
    });
    expect(envelope.result.answer).not.toContain(API_KEY);
    expect(envelope.result.answer).not.toContain(refill.receipt.settlement!.transaction);
    expect(envelope.result.answer).toContain("[redacted private key]");
    expect(JSON.stringify(envelope)).not.toContain("private-receipt-sentinel");
    expect(JSON.stringify(envelope)).not.toContain(API_KEY);
  });

  it.each([true, false])(
    "prints the already-redacted refill result once (json: %s)",
    async (json) => {
      const home = await homeWithAgent();
      const resultFile = join(home, "runs", "printed-refill.result.json");
      const refill = refillPurchase();
      const transaction = refill.receipt.settlement!.transaction!;
      expect(transaction === PRIVATE_KEY).toBe(false);
      const warning = refill.warnings![0]!.message;
      refill.warnings![0]!.message += ` ${API_KEY}`;
      const captured = captureIo();

      expect(
        await runCli(
          [
            "agent",
            "run",
            "researcher",
            "Answer",
            "--result-file",
            resultFile,
            ...(json ? ["--json"] : []),
          ],
          captured.io,
          {
            ...createDependencies({ env: { VAPI_API_KEY: API_KEY } }),
            router: {
              routerChat: async () => ({
                ...textReply(`Done. ${PRIVATE_KEY} ${API_KEY} ${transaction}`),
                refill,
              }),
            },
          },
        ),
      ).toBe(0);

      const file = await readFile(resultFile, "utf8");
      for (const text of [...captured.stdout, ...captured.stderr, file]) {
        expect(text.includes(PRIVATE_KEY)).toBe(false);
        expect(text.includes(API_KEY)).toBe(false);
      }
      const envelope = JSON.parse(file);
      const answer = "Done. [redacted private key] [redacted] [redacted private key]";
      expect(envelope.result.answer).toBe(answer);
      expect(envelope.result.refills[0].receipt.transaction).toBe(transaction);
      if (json) {
        const printed = onlyStdout(captured);
        expect(printed.split("\n")).toHaveLength(1);
        expect(JSON.parse(printed)).toEqual(envelope.result);
        expect(captured.stderr).toEqual([]);
      } else {
        expect(onlyStdout(captured)).toBe(answer);
        expect(captured.stderr).toEqual([
          `Receipt: ${refill.receipt.id}`,
          `Transaction: ${transaction}`,
          `${warning} [redacted]`,
        ]);
      }
    },
  );

  it.each([true, false])(
    "redacts progress before the result-file result (json: %s)",
    async (json) => {
      const home = await homeWithAgent();
      const resultFile = join(home, "runs", "progress.result.json");
      const captured = captureIo();

      expect(
        await runCli(
          [
            "agent",
            "run",
            "researcher",
            "Answer",
            "--result-file",
            resultFile,
            ...(json ? ["--json"] : []),
          ],
          captured.io,
          createDependencies({
            env: { VAPI_API_KEY: API_KEY },
            agent: {
              runAgent: async (_task, deps) => {
                deps.onEvent!({
                  type: "declined",
                  ref: "report",
                  reason: `Do not pay ${PRIVATE_KEY} ${API_KEY}`,
                });
                return {
                  runId: deps.runId!,
                  answer: "Done.",
                  paidUsd: 0,
                  steps: 1,
                  stoppedBecause: { type: "stopped", reason: "finished" },
                };
              },
            },
          }),
        ),
      ).toBe(0);

      expect(allOutput(captured).includes(PRIVATE_KEY)).toBe(false);
      expect(allOutput(captured).includes(API_KEY)).toBe(false);
      const progress = "✗ declined report: Do not pay [redacted private key] [redacted]";
      if (json) {
        expect(captured.stderr).toEqual([progress]);
        expect(JSON.parse(onlyStdout(captured)).answer).toBe("Done.");
      } else {
        expect(captured.stdout).toEqual([progress, "Done."]);
        expect(captured.stderr).toEqual([]);
      }
    },
  );

  it.each([true, false])(
    "redacts a rejected attached run in the result file and error output (json: %s)",
    async (json) => {
      const home = await homeWithAgent();
      const resultFile = join(home, "runs", "error.result.json");
      const captured = captureIo();

      expect(
        await runCli(
          [
            "agent",
            "run",
            "researcher",
            "Answer",
            "--result-file",
            resultFile,
            ...(json ? ["--json"] : []),
          ],
          captured.io,
          createDependencies({
            env: { VAPI_API_KEY: API_KEY },
            agent: {
              runAgent: async () => {
                throw new Error(`Run failed: ${PRIVATE_KEY} ${API_KEY}`);
              },
            },
          }),
        ),
      ).toBe(1);

      const file = await readFile(resultFile, "utf8");
      for (const text of [...captured.stdout, ...captured.stderr, file]) {
        expect(text.includes(PRIVATE_KEY)).toBe(false);
        expect(text.includes(API_KEY)).toBe(false);
      }
      const message = "Run failed: [redacted private key] [redacted]";
      expect(JSON.parse(file)).toEqual({ v: 1, exitCode: 1, error: { message } });
      if (json) {
        expect(JSON.parse(onlyStdout(captured))).toEqual({ error: message, exitCode: 1 });
        expect(captured.stderr).toEqual([]);
      } else {
        expect(captured.stdout).toEqual([]);
        expect(captured.stderr).toEqual([message]);
      }
    },
  );

  it.each(["finished", "stopped"] as const)(
    "redacts a key inside a JSON-shaped line of a %s result-file run",
    async (outcome) => {
      const home = await homeWithAgent();
      const resultFile = join(home, "runs", "json-shaped.result.json");
      // Valid JSON whose string value decodes to the key; as plain text it does not match.
      const line = JSON.stringify({ key: PRIVATE_KEY }).replace("0x", "0\\u0078");
      expect(line.includes(PRIVATE_KEY)).toBe(false);
      expect((JSON.parse(line) as { key: string }).key === PRIVATE_KEY).toBe(true);
      const refill = refillPurchase();
      const transaction = refill.receipt.settlement!.transaction!;
      refill.warnings![0]!.message = line;
      const captured = captureIo();

      expect(
        await runCli(
          ["agent", "run", "researcher", "Answer", "--result-file", resultFile],
          captured.io,
          createDependencies({
            agent: {
              runAgent: async (_task, deps) => ({
                runId: deps.runId!,
                answer: outcome === "finished" ? line : null,
                paidUsd: 0,
                steps: 1,
                stoppedBecause:
                  outcome === "finished"
                    ? { type: "stopped", reason: "finished" }
                    : { type: "stopped", reason: "error", detail: line },
                refills: [
                  {
                    receipt: {
                      id: refill.receipt.id,
                      amountUsd: 5,
                      network: "eip155:8453",
                      transaction,
                    },
                    balance: refill.balance,
                    warnings: refill.warnings!,
                  },
                ],
              }),
            },
          }),
        ),
      ).toBe(outcome === "finished" ? 0 : 1);

      const redacted = JSON.stringify({ key: "[redacted private key]" });
      for (const text of [...captured.stdout, ...captured.stderr]) {
        expect(text.includes(line)).toBe(false);
        expect(text.includes(PRIVATE_KEY)).toBe(false);
      }
      expect(captured.stdout).toEqual(outcome === "finished" ? [redacted] : []);
      expect(captured.stderr).toEqual([
        `Receipt: ${refill.receipt.id}`,
        `Transaction: ${transaction}`,
        redacted,
        ...(outcome === "finished" ? [] : [redacted]),
      ]);
    },
  );

  it("redacts the --json result of a result-file run a second time and keeps the refill hash", async () => {
    const home = await homeWithAgent();
    const resultFile = join(home, "runs", "second-pass.result.json");
    // An environment secret that the first pass's own marker contains.
    const marker = "private key";
    const refill = refillPurchase();
    const transaction = refill.receipt.settlement!.transaction!;
    const captured = captureIo();

    expect(
      await runCli(
        ["agent", "run", "researcher", "Answer", "--result-file", resultFile, "--json"],
        captured.io,
        {
          ...createDependencies({ env: { EXAMPLE_PASSPHRASE: marker } }),
          router: {
            routerChat: async () => ({ ...textReply(`Done. ${PRIVATE_KEY}`), refill }),
          },
        },
      ),
    ).toBe(0);

    const printed = onlyStdout(captured);
    expect(printed.includes(PRIVATE_KEY)).toBe(false);
    expect(printed.includes(marker)).toBe(false);
    const result = JSON.parse(printed) as {
      answer: string;
      refills: Array<{ receipt: { transaction: string } }>;
    };
    expect(result.answer).toBe("Done. [redacted [redacted]]");
    expect(result.refills[0]!.receipt.transaction).toBe(transaction);
    expect(captured.stderr).toEqual([]);
  });

  it("redacts a non-hash refill transaction identically in the result file and output", async () => {
    const home = await homeWithAgent();
    const resultFile = join(home, "runs", "non-hash.result.json");
    const purchase = refillPurchase();
    const refill = {
      ...purchase,
      receipt: {
        ...purchase.receipt,
        settlement: {
          ...purchase.receipt.settlement!,
          transaction: `pending ${PRIVATE_KEY} ${API_KEY}`,
        },
      },
    };
    const captured = captureIo();

    expect(
      await runCli(
        ["agent", "run", "researcher", "Answer", "--result-file", resultFile, "--json"],
        captured.io,
        {
          ...createDependencies({ env: { VAPI_API_KEY: API_KEY } }),
          router: { routerChat: async () => ({ ...textReply("Done."), refill }) },
        },
      ),
    ).toBe(0);

    const file = await readFile(resultFile, "utf8");
    for (const text of [...captured.stdout, ...captured.stderr, file]) {
      expect(text.includes(PRIVATE_KEY)).toBe(false);
      expect(text.includes(API_KEY)).toBe(false);
    }
    const envelope = JSON.parse(file);
    expect(envelope.result.refills[0].receipt.transaction).toBe(
      "pending [redacted private key] [redacted]",
    );
    expect(JSON.parse(onlyStdout(captured))).toEqual(envelope.result);
  });

  it("writes an atomic success envelope, honours env run ids, and keeps secrets out", async () => {
    const home = await homeWithAgent();
    const runId = "run_111111111111111111111111";
    const parentRunId = "run_222222222222222222222222";
    const resultFile = join(home, "runs", `${runId}.result.json`);
    const createDeps = vi.fn<typeof createAgentRunDeps>((input) => createAgentRunDeps(input));
    const captured = captureIo();

    expect(
      await runCli(
        ["agent", "run", "researcher", "Answer safely", "--result-file", resultFile, "--json"],
        captured.io,
        {
          ...createDependencies(),
          env: {
            VAPI_RUN_ID: runId,
            VAPI_PARENT_RUN_ID: parentRunId,
            VAPI_RECOVERY_PHRASE: RECOVERY_PHRASE,
            VAPI_PRIVATE_KEY: PRIVATE_KEY,
            VAPI_VAULT_PASSWORD: PASSPHRASE,
            VAPI_API_KEY: API_KEY,
            VAPI_ACCESS_TOKEN: ACCESS_TOKEN,
            VAPI_DEVICE_CODE: START.deviceCode,
            VAPI_ROUTER_KEY: ROUTER_KEY,
          },
          router: {
            routerChat: async () =>
              textReply(
                `Safe answer. ${RECOVERY_PHRASE} ${PRIVATE_KEY} ${PASSPHRASE} ${API_KEY} ${ACCESS_TOKEN} ${START.deviceCode} ${ROUTER_KEY}`,
              ),
          },
          agent: { createAgentRunDeps: createDeps },
        },
      ),
    ).toBe(0);

    const printed = JSON.parse(onlyStdout(captured)) as Record<string, unknown>;
    expect(printed).toMatchObject({ runId });
    expect(printed.answer).toContain("[redacted]");
    expect(createDeps.mock.calls[0]![0]).toMatchObject({
      runId,
      runMeta: { parentRunId },
    });
    const envelope = JSON.parse(await readFile(resultFile, "utf8")) as Record<string, unknown>;
    expect(envelope).toEqual({ v: 1, exitCode: 0, result: printed });
    expect((await stat(resultFile)).mode & 0o777).toBe(0o600);
    expect(noSecrets(`${allOutput(captured)}\n${JSON.stringify(envelope)}`)).toBe(true);
  });

  it.each(["VAPI_RUN_ID", "VAPI_PARENT_RUN_ID"] as const)(
    "writes a usage-error envelope for invalid %s",
    async (variable) => {
      const home = await temporaryHome();
      const resultFile = join(home, "runs", `${variable}.result.json`);
      const captured = captureIo();

      expect(
        await runCli(
          ["agent", "run", "researcher", "Do work", "--result-file", resultFile, "--json"],
          captured.io,
          createDependencies({ env: { [variable]: "not-a-run-id" } }),
        ),
      ).toBe(2);

      const printed = JSON.parse(onlyStdout(captured)) as { error: string; exitCode: number };
      expect(printed).toEqual({
        error: `${variable} must match run_<24 lowercase hexadecimal characters>.`,
        exitCode: 2,
      });
      expect(JSON.parse(await readFile(resultFile, "utf8"))).toEqual({
        v: 1,
        exitCode: 2,
        error: { message: printed.error },
      });
    },
  );

  it("starts a detached agent run without unlocking and reports its log", async () => {
    const home = await homeWithAgent();
    delete process.env.VAPI_KEYSTORE_PASSWORD;
    const fake = fakeRuntime();
    const secret = vi.fn(async () => PASSPHRASE);
    const runId = "run_aaaaaaaaaaaaaaaaaaaaaaaa";
    const captured = captureIo();

    expect(
      await runCli(
        [
          "agent",
          "run",
          "researcher",
          "Research",
          "--budget",
          "0.25",
          "--detach",
          "--runtime",
          "local",
          "--json",
        ],
        captured.io,
        createDependencies({
          env: { VAPI_RUN_ID: runId },
          prompts: { secret },
          runtime: () => fake.runtime,
        }),
      ),
    ).toBe(0);
    expect(JSON.parse(onlyStdout(captured))).toEqual({
      detached: true,
      runId,
      kind: "local",
      state: "running",
      log: join(home, "runs", `${runId}.log`),
    });
    expect(fake.start).toHaveBeenCalledWith(
      { account: "researcher", profile: "researcher" },
      { runId, task: "Research", mode: "agent", budgetUsd: "0.25" },
      expect.any(Function),
    );
    expect(secret).not.toHaveBeenCalled();

    fake.states.set(runId, { state: "finished", exitCode: 0 });
    const human = captureIo();
    expect(
      await runCli(
        ["agent", "run", "researcher", "Research again", "--detach"],
        human.io,
        createDependencies({ runtime: () => fake.runtime }),
      ),
    ).toBe(0);
    expect(human.stdout[0]).toMatch(/^run_[0-9a-f]{24} started \(local\)$/u);
    expect(human.stdout[1]).toMatch(/^Log: .*\/runs\/run_[0-9a-f]{24}\.log$/u);
  });

  it("detaches the exact typed task and keeps ordinary words in the registry", async () => {
    const home = await homeWithAgent();
    const fake = fakeRuntime();
    const runId = "run_bbbbbbbbbbbbbbbbbbbbbbbb";
    const task = "improve accessibility of the docs and summarize tokenomics: false";

    expect(
      await runCli(
        ["agent", "run", "researcher", task, "--detach", "--json"],
        captureIo().io,
        createDependencies({
          env: { VAPI_RUN_ID: runId, TOKENIZERS_PARALLELISM: "false" },
          runtime: () => fake.runtime,
        }),
      ),
    ).toBe(0);

    expect(fake.start).toHaveBeenCalledWith(
      { account: "researcher", profile: "researcher" },
      { runId, task, mode: "agent" },
      expect.any(Function),
    );
    const record = JSON.parse(await readFile(join(home, "runs", `${runId}.json`), "utf8")) as {
      run: { task: string };
    };
    expect(record.run.task).toBe(task);
  });

  it("keeps result fields and ordinary words intact in a result file", async () => {
    const home = await homeWithAgent();
    const resultFile = join(home, "runs", "ordinary.result.json");
    const answer = "Improve accessibility, summarize tokenomics, keep router_budget: false.";
    const captured = captureIo();

    expect(
      await runCli(
        ["agent", "run", "researcher", "Answer", "--result-file", resultFile, "--json"],
        captured.io,
        {
          ...createDependencies({ env: { TOKENIZERS_PARALLELISM: "false" } }),
          router: { routerChat: async () => textReply(answer) },
        },
      ),
    ).toBe(0);

    const printed = JSON.parse(onlyStdout(captured)) as { answer: string };
    expect(printed.answer).toBe(answer);
    expect(JSON.parse(await readFile(resultFile, "utf8"))).toEqual({
      v: 1,
      exitCode: 0,
      result: printed,
    });
  });

  it("attributes a detached each-mode member run to its swarm without treasury grants", async () => {
    const home = await homeWithAgent({ grants: ["read", "delegate", "allocate"] });
    const store = await WalletStore.open(home, { secrets: currentSecretStore() });
    const treasury = await store.create("team-treasury");
    await writeRuntimeSwarm(home, store, treasury.account.address);
    const parentRunId = "run_cccccccccccccccccccccccc";
    const createDeps = vi.fn<typeof createAgentRunDeps>((input) => createAgentRunDeps(input));

    expect(
      await runCli(["agent", "run", "researcher", "Answer", "--json"], captureIo().io, {
        ...createDependencies({
          env: {
            VAPI_SWARM: "team",
            VAPI_PARENT_RUN_ID: parentRunId,
            VAPI_RUN_ID: "run_dddddddddddddddddddddddd",
          },
        }),
        router: { routerChat: async () => textReply("Done.") },
        agent: { createAgentRunDeps: createDeps },
      }),
    ).toBe(0);

    expect(createDeps.mock.calls[0]![0]).toMatchObject({
      runMeta: { swarm: "team", member: "researcher", parentRunId },
      profile: { grants: ["read"] },
    });

    const invalid = captureIo();
    expect(
      await runCli(
        ["agent", "run", "researcher", "Answer", "--json"],
        invalid.io,
        createDependencies({
          env: { VAPI_SWARM: "../team", VAPI_RUN_ID: "run_dddddddddddddddddddddddd" },
        }),
      ),
    ).toBe(2);
    expect(JSON.parse(onlyStdout(invalid))).toEqual({
      error: "VAPI_SWARM must be a valid swarm name.",
      exitCode: 2,
    });
  });

  it("refuses a detached swarm profile whose wallet was changed to the treasury", async () => {
    const home = await homeWithAgent({ wallet: "team-treasury" });
    const store = await WalletStore.open(home, { secrets: currentSecretStore() });
    const treasury = await store.create("team-treasury");
    await writeRuntimeSwarm(home, store, treasury.account.address);
    const captured = captureIo();

    expect(
      await runCli(["agent", "run", "researcher", "Answer", "--json"], captured.io, {
        ...createDependencies({
          env: {
            VAPI_SWARM: "team",
            VAPI_RUN_ID: "run_dddddddddddddddddddddddd",
          },
        }),
        router: { routerChat: async () => textReply("Done.") },
      }),
    ).toBe(2);
    expect(JSON.parse(onlyStdout(captured))).toEqual({
      error:
        "Agent researcher is member researcher of swarm team, but its profile selects team-treasury. Refusing to run.",
      exitCode: 2,
    });
  });

  it("ignores a VAPI_SWARM left in an ordinary shell for an attached run", async () => {
    await homeWithAgent({ grants: ["read", "delegate", "allocate"] });
    const createDeps = vi.fn<typeof createAgentRunDeps>((input) => createAgentRunDeps(input));

    expect(
      await runCli(["agent", "run", "researcher", "Answer", "--json"], captureIo().io, {
        ...createDependencies({ env: { VAPI_SWARM: "team" } }),
        router: { routerChat: async () => textReply("Done.") },
        agent: { createAgentRunDeps: createDeps },
      }),
    ).toBe(0);

    const input = createDeps.mock.calls[0]![0];
    expect(input.profile).toMatchObject({ grants: ["read", "delegate", "allocate"] });
    expect(input.runMeta?.swarm).toBeUndefined();
  });

  it("returns member_busy for a second detached agent run", async () => {
    await homeWithAgent();
    const fake = fakeRuntime();
    const deps = createDependencies({ runtime: () => fake.runtime });
    expect(
      await runCli(
        ["agent", "run", "researcher", "First", "--detach", "--json"],
        captureIo().io,
        deps,
      ),
    ).toBe(0);
    const captured = captureIo();

    expect(
      await runCli(
        ["agent", "run", "researcher", "Second", "--detach", "--json"],
        captured.io,
        deps,
      ),
    ).toBe(1);
    expect(JSON.parse(onlyStdout(captured))).toMatchObject({
      error: expect.stringContaining("already has running run"),
      exitCode: 1,
      code: "member_busy",
    });
    expect(fake.start).toHaveBeenCalledOnce();
  });

  it("checks a detached profile before resolving its runtime", async () => {
    await homeWithAgent({ paused: true });
    const runtime = vi.fn<NonNullable<CliDependencies["runtime"]>>();
    const captured = captureIo();

    expect(
      await runCli(
        ["agent", "run", "researcher", "Do work", "--detach", "--json"],
        captured.io,
        createDependencies({ runtime }),
      ),
    ).toBe(1);
    expect(JSON.parse(onlyStdout(captured))).toEqual({
      error: "Agent researcher is paused. Run vapi agent resume researcher.",
      exitCode: 1,
    });
    expect(runtime).not.toHaveBeenCalled();
  });

  it("rejects runtime without detach and detach with result-file", async () => {
    const home = await homeWithAgent();
    const runtimeOnly = captureIo();
    expect(
      await runCli(
        ["agent", "run", "researcher", "Do work", "--runtime", "local", "--json"],
        runtimeOnly.io,
        createDependencies(),
      ),
    ).toBe(2);
    expect(JSON.parse(onlyStdout(runtimeOnly))).toMatchObject({ exitCode: 2 });

    const conflict = captureIo();
    expect(
      await runCli(
        [
          "agent",
          "run",
          "researcher",
          "Do work",
          "--detach",
          "--result-file",
          join(home, "result.json"),
          "--json",
        ],
        conflict.io,
        createDependencies(),
      ),
    ).toBe(2);
    expect(JSON.parse(onlyStdout(conflict))).toMatchObject({ exitCode: 2 });
  });

  it.each([
    ["--bundle-env", "TEST_BUNDLE"],
    ["--task-base64url", "dGFzaw"],
  ])("rejects the removed %s option before reading a profile", async (option, value) => {
    const captured = captureIo();
    const profile = vi.fn();
    expect(
      await runCli(
        ["agent", "run", "researcher", "Do work", option, value, "--json"],
        captured.io,
        { env: {}, agent: { readAgentProfile: profile } },
      ),
    ).toBe(2);
    expect(JSON.parse(onlyStdout(captured))).toMatchObject({ error: `Unknown option ${option}.` });
    expect(profile).not.toHaveBeenCalled();
  });
});

describe("vapi agent lifecycle", () => {
  it("pauses and resumes a profile", async () => {
    const home = await homeWithAgent();

    expect(
      await runCli(["agent", "pause", "researcher"], captureIo().io, createDependencies()),
    ).toBe(0);
    expect(await readAgentProfile(home, "researcher")).toMatchObject({ paused: true });

    expect(
      await runCli(["agent", "resume", "researcher"], captureIo().io, createDependencies()),
    ).toBe(0);
    expect(await readAgentProfile(home, "researcher")).toMatchObject({ paused: false });
  });

  it.each(["pause", "resume"])(
    "%s preserves limits changed by a concurrent profile writer",
    async (action) => {
      const home = await homeWithAgent({ paused: action === "resume" });
      const lockPath = join(home, ".task-policy.lock");
      let markReady!: () => void;
      let releaseWriter!: () => void;
      const ready = new Promise<void>((resolve) => {
        markReady = resolve;
      });
      const proceed = new Promise<void>((resolve) => {
        releaseWriter = resolve;
      });
      const writer = withFileLock(lockPath, async () => {
        markReady();
        await proceed;
        const current = await readAgentProfile(home, "researcher");
        await writeAgentProfile(home, { ...current, maxPerTaskUsd: 5, approveAboveUsd: 0 });
      });
      await ready;
      __setAtomicFileTestHooks({
        beforeLockAttempt: (path) => {
          if (path === lockPath) releaseWriter();
        },
      });
      const readProfile = async (...args: Parameters<typeof readAgentProfile>) => {
        const current = await readAgentProfile(...args);
        releaseWriter();
        await writer;
        return current;
      };
      try {
        expect(
          await runCli(
            ["agent", action, "researcher", "--json"],
            captureIo().io,
            createDependencies({ agent: { readAgentProfile: readProfile } }),
          ),
        ).toBe(0);
        expect(await readAgentProfile(home, "researcher")).toMatchObject({
          paused: action === "pause",
          maxPerTaskUsd: 5,
          approveAboveUsd: 0,
        });
      } finally {
        releaseWriter();
        await writer;
      }
    },
  );

  it("reports missing confirmation, removes the profile, keeps the wallet, and prints the sweep hint", async () => {
    const home = await homeWithAgent();
    const store = await WalletStore.open(home);
    await store.setLink("researcher", linkedAgent());
    const balances = vi.fn<typeof getWallet>(async (account) => ({
      address: typeof account === "string" ? account : account.address,
      balances: [
        {
          network: "eip155:8453",
          name: "Base",
          usdcAtomic: "2500000",
          usdc: "2.5",
          gasSymbol: "ETH",
          gasAtomic: "0",
          gas: "0",
        },
      ],
    }));
    const captured = captureIo();

    expect(
      await runCli(["agent", "revoke", "researcher"], captured.io, {
        ...createDependencies(),
        agent: { getWallet: balances },
      }),
    ).toBe(0);
    await expect(readAgentProfile(home, "researcher")).rejects.toThrow("No agent named researcher");
    const retained = await WalletStore.open(home);
    expect(retained.has("researcher")).toBe(true);
    expect(retained.entry("researcher")?.link).toBeUndefined();
    expect(captured.stdout).toEqual([
      "The link may still show in your vAPI account; remove it there.",
      `The wallet researcher still holds $2.5. Send it back with vapi sweep ${OWNER} --account researcher.`,
    ]);
  });

  it("does not bring back account task limits when an agent profile is removed", async () => {
    // A plain account whose owner raised its task limits with `vapi accounts caps`.
    const home = await temporaryHome();
    process.env.VAPI_KEYSTORE_PASSWORD = PASSPHRASE;
    const store = await WalletStore.open(home, { secrets: currentSecretStore() });
    await store.create("researcher", {
      spendCaps: { perCallAtomic: "1000000", perDayAtomic: "2000000" },
    });
    await store.updateTaskPolicy("researcher", () => ({
      maxPerTaskUsd: 5000,
      approveAboveUsd: 5000,
    }));
    const policy = () =>
      taskPolicyForWallet({
        directory: home,
        wallet: "researcher",
        schema: registeredAgentProfileSchema,
      });
    expect(await policy()).toMatchObject({ maxPerTaskUsd: 5000, source: "account" });
    const instructions = join(home, "instructions.md");
    await writeFile(instructions, "Research carefully.");
    const dependencies = createDependencies({
      agentLink: {
        startDeviceLink: async () => START,
        pollDeviceLink: async () => LINK_RESULT,
        forgetAgentLink: vi.fn<typeof forgetAgentLink>(async () => undefined as never),
      },
    });

    // A profile takes over, and says that the account's own limits are gone.
    const created = captureIo();
    expect(
      await runCli(
        [
          "agent",
          "create",
          "researcher",
          "--model",
          "router/test",
          "--instructions",
          instructions,
          "--json",
        ],
        created.io,
        dependencies,
      ),
    ).toBe(0);
    expect(JSON.parse(onlyStdout(created))).toMatchObject({ clearedAccountTaskLimits: true });
    expect(created.stderr).toContain(
      "The task limits set for account researcher with vapi accounts caps were cleared. The agent profile holds them now: 100 USD per task, approval above 0.5 USD.",
    );
    expect(await policy()).toMatchObject({
      maxPerTaskUsd: 100,
      approveAboveUsd: 0.5,
      source: "agent-profile",
    });
    expect((await WalletStore.open(home)).entry("researcher")).not.toHaveProperty("taskPolicy");

    // With the profile removed the account is at the defaults, not back at 5,000 USD.
    expect(
      await runCli(["agent", "revoke", "researcher", "--json"], captureIo().io, dependencies),
    ).toBe(0);
    await expect(readAgentProfile(home, "researcher")).rejects.toThrow("No agent named researcher");
    expect(await policy()).toEqual({
      maxPerTaskUsd: 100,
      approveAboveUsd: 0.5,
      autoReleaseBelowUsd: 25,
      source: "defaults",
    });
  });

  describe("an account that already exists", () => {
    /** A plain account whose owner tightened it: 10 USD per task, approval for everything. */
    async function tightenedAccount(existing = true) {
      const home = await temporaryHome();
      process.env.VAPI_KEYSTORE_PASSWORD = PASSPHRASE;
      const store = await WalletStore.open(home, { secrets: currentSecretStore() });
      if (existing) {
        await store.create("researcher", {
          spendCaps: { perCallAtomic: "1000000", perDayAtomic: "2000000" },
        });
        await store.updateTaskPolicy("researcher", () => ({
          maxPerTaskUsd: 10,
          approveAboveUsd: 0,
        }));
      }
      const instructions = join(home, "instructions.md");
      await writeFile(instructions, "Research carefully.");
      const agentLink = {
        startDeviceLink: async () => START,
        pollDeviceLink: async () => LINK_RESULT,
        forgetAgentLink: vi.fn<typeof forgetAgentLink>(async () => undefined as never),
      };
      const create = async (options: string[], overrides: Partial<CliDependencies> = {}) => {
        const captured = captureIo();
        const code = await runCli(
          [
            "agent",
            "create",
            "researcher",
            "--model",
            "router/test",
            "--instructions",
            instructions,
            ...options,
            "--json",
          ],
          captured.io,
          createDependencies({ agentLink, ...overrides }),
        );
        return { code, captured };
      };
      const policy = () =>
        taskPolicyForWallet({
          directory: home,
          wallet: "researcher",
          schema: registeredAgentProfileSchema,
        });
      const revoke = async (overrides: Partial<CliDependencies> = {}, io = captureIo().io) =>
        runCli(
          ["agent", "revoke", "researcher", "--json"],
          io,
          createDependencies({
            agentLink,
            agent: { getWallet: async () => ({ address: OWNER, balances: [] }) },
            ...overrides,
          }),
        );
      return { home, create, policy, revoke, agentLink, store, instructions };
    }
    const TIGHTENED = { maxPerTaskUsd: 10, approveAboveUsd: 0, source: "account" };
    const agent = { env: { CLAUDECODE: "1" }, interactive: true, stdinIsTTY: true };

    it("refuses a per-call raise on an existing account before applying a lower daily cap", async () => {
      const { home, create, policy, store } = await tightenedAccount();
      const registry = join(home, "wallets.json");
      const before = await readFile(registry, "utf8");
      const { code, captured } = await create(
        ["--max-per-call", "1.25", "--call-budget", "1.5", "--yes"],
        agent,
      );
      expect(code).toBe(2);
      expect(JSON.parse(onlyStdout(captured))).toMatchObject({
        error: expect.stringContaining("--max-per-call 1.25 would raise what it has now"),
        exitCode: 2,
      });
      expect(captured.stdout[0]).toContain("CLAUDECODE is set, so this is an agent session.");
      expect(await readFile(registry, "utf8")).toBe(before);
      expect(await policy()).toMatchObject(TIGHTENED);
      await store.reload();
      expect(store.entry("researcher")?.link).toBeUndefined();
      await expect(readAgentProfile(home, "researcher")).rejects.toThrow("No agent named");
    });

    it("refuses agent create against a concurrently tightened account policy", async () => {
      const { home, create, store, policy } = await tightenedAccount();
      const readPolicy = taskPolicyForWallet;
      const check = vi
        .spyOn(taskOperations, "taskPolicyForWallet")
        .mockImplementationOnce(async (args) => {
          const before = await readPolicy(args);
          await store.updateTaskPolicy("researcher", (current) => ({
            ...current,
            maxPerTaskUsd: 5,
          }));
          return before;
        });
      const { code, captured } = await create(
        ["--max-per-task", "8", "--call-budget", "1.5", "--yes"],
        agent,
      );
      expect(code).toBe(2);
      expect(check).toHaveBeenCalled();
      expect(JSON.parse(onlyStdout(captured))).toMatchObject({
        error: expect.stringContaining("--max-per-task 8 would raise what it has now"),
      });
      await expect(readAgentProfile(home, "researcher")).rejects.toThrow("No agent named");
      await store.reload();
      expect(store.entry("researcher")?.spendCaps.perDayAtomic).toBe("2000000");
      expect(store.entry("researcher")?.link).toBeUndefined();
      expect(await policy()).toMatchObject({ maxPerTaskUsd: 5, source: "account" });
    });

    it("asks a person to retry when creation would undo a concurrent reduction", async () => {
      const { create, store, policy } = await tightenedAccount();
      vi.spyOn(taskOperations, "taskPolicyForWallet").mockImplementationOnce(async (args) => {
        const before = await taskPolicyForWallet(args);
        await store.updateTaskPolicy("researcher", (current) => ({ ...current, maxPerTaskUsd: 5 }));
        return before;
      });
      const { code } = await create(["--yes"], { env: {}, stdinIsTTY: true });
      expect(code).toBe(2);
      expect(await policy()).toMatchObject({ maxPerTaskUsd: 5, source: "account" });
    });

    it("reports the caps stored after a reduction during account creation", async () => {
      const { create, store, home } = await tightenedAccount(false);
      const original = WalletStore.prototype.create;
      const reduced = { perCallAtomic: "1", perDayAtomic: "2" };
      vi.spyOn(WalletStore.prototype, "create").mockImplementationOnce(async function (
        this: WalletStore,
        ...args
      ) {
        await expect(stat(join(home, ".task-policy.lock"))).rejects.toMatchObject({
          code: "ENOENT",
        });
        const result = await original.apply(this, args);
        await store.reload();
        await store.setSpendCaps("researcher", reduced);
        return result;
      });
      const { code, captured } = await create(["--yes"], agent);
      expect(code).toBe(0);
      expect(JSON.parse(onlyStdout(captured)).spendCaps).toEqual(reduced);
    });

    const initialOptions = [
      "--yes",
      "--max-per-task",
      "200",
      "--approve-above",
      "2",
      "--call-budget",
      "3",
    ];

    it.each(["busy", "invalid"])(
      "rejects %s policy settings before creating a key and allows a clean retry",
      async (reason) => {
        const { home, store, create } = await tightenedAccount(false);
        if (reason === "busy") {
          await withFileLock(join(home, ".task-policy.lock"), async () => {
            const { code } = await create(initialOptions, agent);
            expect(code).not.toBe(0);
          });
        } else {
          const dir = join(home, "agents");
          await mkdir(dir, { recursive: true });
          await writeFile(join(dir, "bad.json"), "{");
          expect((await create(initialOptions, agent)).code).not.toBe(0);
          await rm(join(dir, "bad.json"));
        }
        await store.reload();
        expect(store.has("researcher")).toBe(false);
        expect(await store.hasVaultAccount("researcher")).toBe(false);
        expect((await create(initialOptions, agent)).code).toBe(0);
        expect(await readAgentProfile(home, "researcher")).toMatchObject({
          maxPerTaskUsd: 200,
          approveAboveUsd: 2,
        });
      },
      15000,
    );

    async function interruptedCreation() {
      const fixture = await tightenedAccount(false);
      const { home, store, create } = fixture;
      const original = WalletStore.prototype.create;
      let release!: () => void;
      let holder: Promise<void> | undefined;
      const wait = new Promise<void>((resolve) => {
        release = resolve;
      });
      using spy = vi.spyOn(WalletStore.prototype, "create").mockImplementationOnce(async function (
        this: WalletStore,
        ...args
      ) {
        const result = await original.apply(this, args);
        let acquired!: () => void;
        const ready = new Promise<void>((resolve) => {
          acquired = resolve;
        });
        holder = withFileLock(join(home, ".task-policy.lock"), async () => {
          acquired();
          await wait;
        });
        await Promise.race([ready, holder]);
        return result;
      });
      try {
        const { code, captured } = await create(initialOptions, agent);
        expect(spy).toHaveBeenCalledOnce();
        expect(code).not.toBe(0);
        expect(onlyStdout(captured)).toContain("updating account limits");
      } finally {
        release();
        await holder;
      }
      await store.reload();
      expect(store.entry("researcher")?.spendCaps.perDayAtomic).toBe("3000000");
      expect(await fixture.policy()).toMatchObject({
        maxPerTaskUsd: 200,
        approveAboveUsd: 2,
        source: "account",
      });
      expect(
        JSON.parse(await readFile(join(home, "agents", ".researcher.creating"), "utf8")),
      ).toEqual({
        address: await store.readAddress("researcher"),
        createdAt: store.entry("researcher")?.createdAt,
      });
      await expect(readAgentProfile(home, "researcher")).rejects.toThrow("No agent named");
      return fixture;
    }

    it("resumes late policy contention on the original key without undoing a reduction", async () => {
      const { home, store, create } = await interruptedCreation();
      const before = await store.readAddress("researcher");
      const reduced = { perCallAtomic: "1", perDayAtomic: "2" };
      await store.setSpendCaps("researcher", reduced);
      const retry = await create(initialOptions, agent);
      expect(retry.code).toBe(0);
      await store.reload();
      expect(await store.readAddress("researcher")).toBe(before);
      expect(store.entry("researcher")?.spendCaps).toEqual(reduced);
      expect(await readAgentProfile(home, "researcher")).toMatchObject({
        maxPerTaskUsd: 200,
        approveAboveUsd: 2,
      });
      expect(await store.listTrash()).toHaveLength(0);
      expect(await readdir(join(home, "agents"))).not.toContain(".researcher.creating");
    }, 15000);

    it("keeps an owner reduction across late policy contention and a corrected retry", async () => {
      const { home, store, create } = await interruptedCreation();
      const tightened = { maxPerTaskUsd: 5, approveAboveUsd: 0 };
      await store.updateTaskPolicy("researcher", () => tightened);
      const before = await readFile(store.registryPath, "utf8");
      expect((await create(initialOptions, { env: {}, stdinIsTTY: true })).code).not.toBe(0);
      expect(await readFile(store.registryPath, "utf8")).toBe(before);
      expect(
        (await create(["--yes", "--max-per-task", "5", "--approve-above", "0"], agent)).code,
      ).toBe(0);
      expect(await readAgentProfile(home, "researcher")).toMatchObject(tightened);
      await store.reload();
      expect(store.entry("researcher")?.taskPolicy).toEqual(tightened);
      expect(store.entry("researcher")?.spendCaps.perDayAtomic).toBe("3000000");
    }, 15000);

    it("keeps a competing profile after late policy contention", async () => {
      const { home, store, create } = await interruptedCreation();
      const existing = profile({ maxPerTaskUsd: 3 });
      await writeAgentProfile(home, existing);
      const before = await readFile(store.registryPath, "utf8");
      expect((await create(initialOptions, agent)).code).not.toBe(0);
      expect(await readFile(store.registryPath, "utf8")).toBe(before);
      expect(await readAgentProfile(home, "researcher")).toEqual(existing);
    }, 15000);

    it("refuses to resume late policy contention on a replacement even for a person", async () => {
      const { home, store, create } = await interruptedCreation();
      await store.remove("researcher", { force: true, allowDefault: true });
      const replacement = await store.create("researcher");
      const before = await readFile(store.registryPath, "utf8");
      expect((await create(initialOptions, { env: {}, stdinIsTTY: true })).code).not.toBe(0);
      expect(await store.readAddress("researcher")).toBe(replacement.account.address);
      expect(await readFile(store.registryPath, "utf8")).toBe(before);
      await expect(readAgentProfile(home, "researcher")).rejects.toThrow("No agent named");
    }, 15000);

    it("refuses an initial task limit raise on a concurrent replacement account", async () => {
      const { home, create, store, policy } = await tightenedAccount(false);
      const updateAccountLimits = WalletStore.prototype.updateAccountLimits;
      const spendCaps = { perCallAtomic: "1000000", perDayAtomic: "2000000" };
      const update = vi.spyOn(WalletStore.prototype, "updateAccountLimits");
      update.mockImplementationOnce(async function (this: WalletStore, ...args) {
        const address = await store.readAddress("researcher");
        expect(address).toBeDefined();
        await store.reload();
        await store.remove("researcher", { allowDefault: true, force: true });
        const replacement = await store.create("researcher", { spendCaps });
        expect(replacement.account.address).not.toBe(address);
        return await updateAccountLimits.apply(this, args);
      });

      const { code, captured } = await create(["--max-per-task", "200", "--yes"], agent);
      expect(update).toHaveBeenCalledOnce();
      expect(code).toBe(2);
      expect(JSON.parse(onlyStdout(captured))).toMatchObject({
        error: expect.stringContaining("--max-per-task 200 would raise what it has now"),
      });
      await expect(readAgentProfile(home, "researcher")).rejects.toThrow("No agent named");
      await store.reload();
      expect(store.entry("researcher")?.spendCaps).toEqual(spendCaps);
      expect(store.entry("researcher")?.link).toBeUndefined();
      expect(await policy()).toMatchObject({ maxPerTaskUsd: 100, source: "defaults" });
    });

    it("blocks account replacement between the new-account check and profile publication", async () => {
      const { home, create, store } = await tightenedAccount(false);
      const replace = vi.fn(async () => {
        await store.reload();
        await store.remove("researcher", { allowDefault: true, force: true });
        return (await store.create("researcher")).account.address;
      });
      const writeProfile = vi.fn(async (...args: Parameters<typeof writeAgentProfile>) => {
        const createdAddress = await store.readAddress("researcher");
        const before = await readFile(store.registryPath, "utf8");
        const past = new Date(Date.now() - 31_000);
        await utimes(`${store.registryPath}.lock`, past, past);
        const [attempt] = await Promise.allSettled([replace()]);
        const after = await readFile(store.registryPath, "utf8");
        await writeAgentProfile(...args);
        return { attempt, before, after, createdAddress };
      });

      await create(["--max-per-task", "200", "--yes"], {
        ...agent,
        agent: {
          writeAgentProfile: async (...args) => {
            await writeProfile(...args);
          },
        },
      });
      expect(replace).toHaveBeenCalledOnce();
      expect(writeProfile).toHaveBeenCalledOnce();
      const { attempt, before, after, createdAddress } = await writeProfile.mock.results[0]!.value;
      expect(createdAddress).toBeDefined();
      expect(await readAgentProfile(home, "researcher")).toMatchObject({
        wallet: "researcher",
        maxPerTaskUsd: 200,
      });
      expect(await store.readAddress("researcher")).toBe(createdAddress);
      expect(after).toBe(before);
      expect(attempt).toMatchObject({
        status: "rejected",
        reason: {
          message: expect.stringMatching(/^Timed out waiting for the wallet registry lock\./u),
        },
      });
    });

    it("leaves no active profile after a registry write fails and lets creation retry", async () => {
      const { home, create, policy, store } = await tightenedAccount();
      const before = await readFile(store.registryPath, "utf8");
      const registryWriter = WalletStore.prototype as unknown as {
        writeRegistry(registry: WalletRegistry): Promise<void>;
      };
      const write = vi
        .spyOn(registryWriter, "writeRegistry")
        .mockRejectedValueOnce(new Error("Wallet registry write failed"));
      const options = ["--max-per-task", "5", "--call-budget", "1.5", "--yes"];

      const failure = await create(options, agent);
      expect(write).toHaveBeenCalledOnce();
      expect(failure.code).toBe(1);
      expect(JSON.parse(onlyStdout(failure.captured)).error).toBe("Wallet registry write failed");
      expect(await readFile(store.registryPath, "utf8")).toBe(before);
      await expect(readAgentProfile(home, "researcher")).rejects.toThrow("No agent named");
      expect(await policy()).toMatchObject(TIGHTENED);

      expect((await create(options, agent)).code).toBe(0);
      await store.reload();
      expect(store.entry("researcher")?.spendCaps.perDayAtomic).toBe("1500000");
      expect(await policy()).toMatchObject({ maxPerTaskUsd: 5, source: "agent-profile" });
    });

    it("restores the previous limits if profile publication fails after a cap raise", async () => {
      const { home, create, policy, store } = await tightenedAccount();
      const before = await readFile(store.registryPath, "utf8");
      const writeProfile: typeof writeAgentProfile = async () => {
        const registry = JSON.parse(await readFile(store.registryPath, "utf8")) as WalletRegistry;
        expect(registry.wallets.researcher?.spendCaps.perDayAtomic).toBe("3000000");
        throw new Error("Agent profile write failed");
      };
      const options = ["--call-budget", "3", "--yes"];
      const person = { env: {}, stdinIsTTY: true };

      const failure = await create(options, {
        ...person,
        agent: { writeAgentProfile: writeProfile },
      });
      expect(failure.code).toBe(1);
      expect(JSON.parse(onlyStdout(failure.captured)).error).toBe("Agent profile write failed");
      expect(await readFile(store.registryPath, "utf8")).toBe(before);
      await expect(readAgentProfile(home, "researcher")).rejects.toThrow("No agent named");
      expect(await policy()).toMatchObject(TIGHTENED);
      expect((await create(options, person)).code).toBe(0);
    });

    it("rechecks a profile tightened during revocation's balance lookup", async () => {
      const { home, create, revoke, agentLink, policy } = await tightenedAccount();
      expect((await create(["--yes"], agent)).code).toBe(0);
      const getWallet = vi.fn(async () => {
        expect(
          await runCli(
            ["accounts", "caps", "researcher", "--max-per-task", "5", "--json"],
            captureIo().io,
            createDependencies(agent),
          ),
        ).toBe(0);
        return { address: OWNER, balances: [] };
      });
      const captured = captureIo();
      expect(await revoke({ ...agent, agent: { getWallet } }, captured.io)).toBe(2);
      expect(getWallet).toHaveBeenCalledOnce();
      expect(JSON.parse(onlyStdout(captured)).error).toContain("Nothing was changed.");
      expect(agentLink.forgetAgentLink).not.toHaveBeenCalled();
      await expect(readAgentProfile(home, "researcher")).resolves.toMatchObject({
        maxPerTaskUsd: 5,
      });
      expect(await policy()).toMatchObject({ maxPerTaskUsd: 5, source: "agent-profile" });
    });

    it("refuses to resolve ambiguous profiles by activating a higher task cap", async () => {
      const { home, create, revoke, agentLink, policy } = await tightenedAccount();
      expect((await create(["--yes"], agent)).code).toBe(0);
      const profile = await readAgentProfile(home, "researcher");
      await writeAgentProfile(home, { ...profile, name: "alternate", maxPerTaskUsd: 100 });
      await expect(policy()).rejects.toThrow("task policy is ambiguous");
      const captured = captureIo();
      expect(await revoke(agent, captured.io)).toBe(2);
      expect(JSON.parse(onlyStdout(captured)).error).toContain("Raising a task limit");
      expect(agentLink.forgetAgentLink).not.toHaveBeenCalled();
      await expect(policy()).rejects.toThrow("task policy is ambiguous");
      expect(await revoke({ env: {}, stdinIsTTY: true })).toBe(0);
      expect(await policy()).toMatchObject({ maxPerTaskUsd: 100, source: "agent-profile" });
    });

    it("creates a new account with the requested caps from an agent session", async () => {
      const { home, create, store } = await tightenedAccount(false);
      expect(store.has("researcher")).toBe(false);
      const { code } = await create(
        [
          "--max-per-call",
          "1.25",
          "--call-budget",
          "3",
          "--max-per-task",
          "200",
          "--approve-above",
          "2",
          "--yes",
        ],
        agent,
      );
      expect(code).toBe(0);
      await store.reload();
      expect(store.entry("researcher")?.spendCaps).toEqual({
        perCallAtomic: "1250000",
        perDayAtomic: "3000000",
      });
      expect(await readAgentProfile(home, "researcher")).toMatchObject({
        maxPerTaskUsd: 200,
        approveAboveUsd: 2,
      });
    });

    it.each([
      ["the stored per-task cap", 10, 0, ["--max-per-task", "5"]],
      ["the stored approval threshold", 10, 0.4, ["--approve-above", "0.1"]],
      ["the default approval threshold", undefined, undefined, ["--approve-above", "0.1"]],
    ] as const)(
      "refuses revoke before forgetting the link when it would restore %s",
      async (_limit, maxPerTaskUsd, approveAboveUsd, options) => {
        const { home, create, policy, revoke, agentLink, store } = await tightenedAccount();
        await store.updateTaskPolicy("researcher", () => ({
          ...(maxPerTaskUsd === undefined ? {} : { maxPerTaskUsd }),
          ...(approveAboveUsd === undefined ? {} : { approveAboveUsd }),
        }));
        expect((await create([...options, "--yes"], agent)).code).toBe(0);
        await store.reload();
        const link = store.entry("researcher")?.link;
        expect(link).toBeDefined();
        const before = await policy();
        const captured = captureIo();
        expect(await revoke(agent, captured.io)).toBe(2);
        expect(JSON.parse(onlyStdout(captured))).toEqual({
          error:
            "Raising a task limit is a decision for a person. Nothing was changed. CLAUDECODE is set, so this is an agent session. Run it yourself in a terminal: vapi agent revoke researcher",
          exitCode: 2,
        });
        expect(agentLink.forgetAgentLink).not.toHaveBeenCalled();
        expect(await policy()).toEqual(before);
        await expect(readAgentProfile(home, "researcher")).resolves.toMatchObject({
          wallet: "researcher",
        });
        await store.reload();
        expect(store.entry("researcher")?.link).toEqual(link);
        expect(await revoke({ env: {}, interactive: true, stdinIsTTY: true })).toBe(0);
        expect(agentLink.forgetAgentLink).toHaveBeenCalledOnce();
      },
    );

    it.each([
      [
        ["--max-per-task", "999999", "--yes"],
        { env: { CLAUDECODE: "1" }, interactive: false },
        "--max-per-task 999999",
      ],
      [["--approve-above", "5", "--yes"], { env: {}, interactive: false }, "--approve-above 5"],
      [
        ["--call-budget", "5", "--yes"],
        { env: { CLAUDECODE: "1" }, interactive: false },
        "--call-budget 5",
      ],
      [
        ["--call-budget", "5", "--yes"],
        { env: { CLAUDECODE: "1" }, interactive: true, stdinIsTTY: true },
        "--call-budget 5",
      ],
    ] as const)(
      "refuses %j from an agent session or without a terminal, and changes nothing",
      async (options, overrides, named) => {
        const { home, create, policy, instructions } = await tightenedAccount();
        const { code, captured } = await create([...options], overrides);
        expect(code).toBe(2);
        // With --json the refusal is the one line on stdout.
        const refusal = JSON.parse(onlyStdout(captured)) as { error: string; exitCode: number };
        expect(refusal.exitCode).toBe(2);
        expect(refusal.error).toBe(
          `Account researcher already exists, and ${named} would raise what it has now: 10 USD per task, approval above 0 USD, 2 USD per day. Raising a limit is a decision for a person. Nothing was changed. ${
            "CLAUDECODE" in overrides.env
              ? "CLAUDECODE is set, so this is an agent session."
              : "Standard input is not a terminal."
          } Run it yourself in a terminal: vapi agent create researcher --model router/test --instructions ${instructions} ${options.join(" ")} --json`,
        );
        expect(await policy()).toMatchObject(TIGHTENED);
        await expect(readAgentProfile(home, "researcher")).rejects.toThrow("No agent named");
        expect((await WalletStore.open(home)).entry("researcher")?.spendCaps).toEqual({
          perCallAtomic: "1000000",
          perDayAtomic: "2000000",
        });
      },
    );

    it("carries the owner's stricter task limits into the profile and back out of it", async () => {
      const { create, policy, revoke } = await tightenedAccount();
      // No limit option, no terminal: the profile takes 10 and 0, not the defaults of 100 and 0.5.
      const { code, captured } = await create([]);
      expect(code).toBe(0);
      expect(JSON.parse(onlyStdout(captured))).toMatchObject({
        maxPerTaskUsd: 10,
        approveAboveUsd: 0,
      });
      expect(JSON.parse(onlyStdout(captured))).not.toHaveProperty("clearedAccountTaskLimits");
      expect(captured.stderr).toContain(
        "Account researcher keeps the task limits its owner set below the defaults. When the agent profile is removed it returns to 10 USD per task and approval above 0 USD. The agent profile holds the limits now: 10 USD per task, approval above 0 USD.",
      );
      expect(await policy()).toMatchObject({
        maxPerTaskUsd: 10,
        approveAboveUsd: 0,
        source: "agent-profile",
      });
      expect(await revoke()).toBe(0);
      expect(await policy()).toMatchObject(TIGHTENED);
    });

    it("lets a person at a terminal raise the profile, and returns to the owner's limits afterwards", async () => {
      const { create, policy, revoke } = await tightenedAccount();
      const { code } = await create(["--max-per-task", "500", "--approve-above", "0", "--yes"], {
        interactive: true,
        stdinIsTTY: true,
      });
      expect(code).toBe(0);
      expect(await policy()).toMatchObject({
        maxPerTaskUsd: 500,
        approveAboveUsd: 0,
        source: "agent-profile",
      });
      // Removing the profile does not leave the account at the laxer defaults.
      expect(await revoke()).toBe(0);
      expect(await policy()).toMatchObject(TIGHTENED);
    });
  });

  it("still revokes when the retained wallet balance cannot be read", async () => {
    const home = await homeWithAgent();
    const store = await WalletStore.open(home);
    await store.setLink("researcher", linkedAgent());
    const forget = vi.fn<typeof forgetAgentLink>(async () => true);
    const captured = captureIo();

    expect(
      await runCli(["agent", "revoke", "researcher"], captured.io, {
        ...createDependencies(),
        agentLink: { forgetAgentLink: forget },
        agent: {
          getWallet: vi.fn<typeof getWallet>(async () => {
            throw new Error("RPC unavailable");
          }),
        },
      }),
    ).toBe(0);
    expect(forget).toHaveBeenCalledOnce();
    await expect(readAgentProfile(home, "researcher")).rejects.toThrow("No agent named researcher");
    expect((await WalletStore.open(home)).has("researcher")).toBe(true);
    expect(captured.stdout).toEqual([
      `The wallet researcher still holds funds. Send it back with vapi sweep ${OWNER} --account researcher.`,
    ]);
  });

  it("removes the profile without claiming an unconfirmed revocation", async () => {
    const home = await homeWithAgent();
    const store = await WalletStore.open(home);
    await store.setLink("researcher", linkedAgent());
    const forget = vi.fn<typeof forgetAgentLink>(async () => false);
    const captured = captureIo();

    expect(
      await runCli(["agent", "revoke", "researcher", "--json"], captured.io, {
        ...createDependencies(),
        agentLink: { forgetAgentLink: forget },
      }),
    ).toBe(0);
    expect(JSON.parse(onlyStdout(captured))).toMatchObject({ revoked: false, walletKept: true });
    await expect(readAgentProfile(home, "researcher")).rejects.toThrow("No agent named researcher");
  });

  it("lists local and Router spend as JSON without exposing secrets", async () => {
    const home = await homeWithAgent();
    const paths = getVapiPaths(home);
    await writeFile(
      paths.ledger,
      `${JSON.stringify({
        version: 1,
        rows: [{ wallet: "researcher", date: "2026-09-23", spentAtomic: "250000" }],
      })}\n`,
      "utf8",
    );
    const usage = vi.fn(async (): Promise<AgentRouterUsage> => routerUsageResult());
    const captured = captureIo();

    expect(
      await runCli(["agent", "list", "--json"], captured.io, {
        ...createDependencies(),
        now: () => new Date("2026-09-23T12:00:00.000Z"),
        router: { routerUsage: usage },
      }),
    ).toBe(0);
    expect(JSON.parse(onlyStdout(captured))).toEqual([
      expect.objectContaining({
        name: "researcher",
        wallet: "researcher",
        address: expect.stringMatching(/^0x[0-9a-fA-F]{40}$/u),
        linkedOwner: "not linked",
        model: "router/test",
        paused: false,
        callSpentTodayUsd: 0.25,
        routerRemainingTodayUsd: 0.75,
      }),
    ]);
    expect(noSecrets(allOutput(captured))).toBe(true);
  });

  it("keeps listing profiles when Router usage cannot be read", async () => {
    await homeWithAgent();
    const captured = captureIo();

    expect(
      await runCli(["agent", "list", "--json"], captured.io, {
        ...createDependencies(),
        router: {
          routerUsage: vi.fn(async () => {
            throw new Error("Router unavailable");
          }),
        },
      }),
    ).toBe(0);
    expect(JSON.parse(onlyStdout(captured))).toEqual([
      expect.objectContaining({ name: "researcher", routerRemainingTodayUsd: "—" }),
    ]);
  });
});

function createDependencies(overrides: Partial<CliDependencies> = {}): CliDependencies {
  return {
    interactive: false,
    env: {},
    prompts: { secret: async () => PASSPHRASE },
    secretStore: currentSecretStore(),
    openUrl: () => false,
    ...overrides,
  };
}

function profile(overrides: Partial<AgentProfile> = {}): AgentProfile {
  return {
    version: 1,
    name: "researcher",
    wallet: "researcher",
    model: "router/test",
    instructions: "Research carefully.",
    verifiedOnly: true,
    approveAboveUsd: 0.5,
    maxPerTaskUsd: 100,
    autoReleaseBelowUsd: 25,
    maxSteps: 12,
    tools: ["call.search", "call.inspect", "call.pay"],
    grants: [],
    paused: false,
    createdAt: "2026-09-23T00:00:00.000Z",
    ...overrides,
  };
}

async function temporaryHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "vapi-agent-cli-"));
  homes.push(home);
  process.env.VAPI_HOME = home;
  delete process.env.VAPI_KEYSTORE_PASSWORD;
  secretStoreStub();
  return home;
}

async function homeWithAgent(overrides: Partial<AgentProfile> = {}): Promise<string> {
  const home = await temporaryHome();
  process.env.VAPI_KEYSTORE_PASSWORD = PASSPHRASE;
  const store = await WalletStore.open(home, { secrets: currentSecretStore() });
  await store.create("researcher", {
    spendCaps: { perCallAtomic: "1000000", perDayAtomic: "2000000" },
  });
  await writeAgentProfile(home, profile(overrides));
  return home;
}

async function writeRuntimeSwarm(
  home: string,
  store: WalletStore,
  treasuryAddress: `0x${string}`,
): Promise<void> {
  const memberAddress = await store.readAddress("researcher");
  if (memberAddress === undefined) throw new Error("Missing researcher address in test fixture.");
  await writeSwarm(home, {
    v: 1,
    name: "team",
    device: "test-device",
    network: BASE_MAINNET_CAIP2,
    createdAt: "2026-09-23T00:00:00.000Z",
    treasury: {
      account: "team-treasury",
      address: treasuryAddress,
      steps: { creating: true, created: true, capped: true, linked: true },
    },
    members: [
      {
        account: "researcher",
        address: memberAddress,
        role: "lead",
        weight: 1,
        targetAtomic: "1000000",
        ceilingAtomic: "2000000",
        steps: { creating: true, created: true, capped: true, linked: true, profiled: true },
      },
    ],
    policy: {
      strategy: "targets",
      treasuryCaps: { perCallAtomic: "5000000", perDayAtomic: "20000000" },
    },
  });
}

function scriptedChat(): ChatResult[] {
  return [
    toolReply("search", "call_search", { query: "base dex volume", network: null }),
    toolReply("pay", "call_pay", { ref: "report", body: null, max_usd: 1 }),
    toolReply("finish", "finish", { answer: "Declined." }),
  ];
}

function toolReply(id: string, name: string, args: Record<string, unknown>): ChatResult {
  return {
    content: null,
    toolCalls: [{ id, name, arguments: JSON.stringify(args) }],
    model: "router/test",
    keyUsed: "stake",
  };
}

function textReply(content: string): ChatResult {
  return { content, toolCalls: [], model: "router/test", keyUsed: "stake" };
}

function inspected(price: string): Awaited<ReturnType<RunAgentDeps["inspect"]>> {
  return {
    name: "DEX report",
    method: "POST",
    url: "https://data.example/report",
    price,
    description: "Base DEX volume.",
    verification: "verified",
    network: "eip155:8453",
    payment: {
      scheme: "exact",
      network: "eip155:8453",
      asset: "0x2222222222222222222222222222222222222222",
      payTo: "0x3333333333333333333333333333333333333333",
      checkedAt: "2026-09-23T00:00:00.000Z",
    },
  };
}

function routerUsageResult(): AgentRouterUsage {
  return {
    compute: {
      allowanceUsd: 1,
      spentTodayUsd: 0.25,
      remainingTodayUsd: 0.75,
      resetsAt: "2026-09-24T00:00:00.000Z",
      ownerLimitUsd: 5,
      ownerSpentUsd: 1,
    },
    balance: null,
  };
}

function linkedAgent() {
  return {
    apiBase: "https://api.vapinetwork.ai",
    clientId: "agent_researcher",
    owner: OWNER,
    label: "researcher",
    scopes: ["mcp:call", "router.use"],
    linkedAt: "2026-09-23T10:00:00.000Z",
  };
}

function secretStoreStub(entries?: Record<string, string>): SecretStore {
  if (activeSecretStore !== undefined && activeSecretEntries !== undefined) {
    if (entries !== undefined) {
      Object.assign(entries, activeSecretEntries);
      activeSecretEntries = entries;
    }
    return activeSecretStore;
  }
  activeSecretEntries = entries ?? {};
  activeSecretStore = {
    available: true,
    platform: "darwin",
    description: "the macOS Keychain",
    get: async (name) => activeSecretEntries![name],
    has: async (name) => activeSecretEntries![name] !== undefined,
    set: async (name, value) => {
      activeSecretEntries![name] = value;
    },
    remove: async (name) => {
      if (activeSecretEntries![name] === undefined) return false;
      delete activeSecretEntries![name];
      return true;
    },
  };
  return activeSecretStore;
}

function currentSecretStore(): SecretStore {
  if (activeSecretStore === undefined) throw new Error("Test home has no secret store.");
  return activeSecretStore;
}

function fakeRuntime() {
  const states = new Map<string, RuntimeStatus>();
  const start = vi.fn<Runtime["start"]>(async (member, run) => {
    states.set(run.runId, { state: "running" });
    return {
      runId: run.runId,
      kind: "local",
      member,
      startedAt: "2026-09-30T08:00:00.000Z",
      ref: `handle:${run.runId}`,
    };
  });
  const stop = vi.fn<Runtime["stop"]>(async (handle) => {
    states.set(handle.runId, { state: "stopped" });
  });
  const status = vi.fn<Runtime["status"]>(async (handle) =>
    Promise.resolve(states.get(handle.runId) ?? { state: "unknown" }),
  );
  return { runtime: { kind: "local" as const, start, stop, status }, start, stop, status, states };
}

function captureIo(): { io: CliIo; stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    stdout,
    stderr,
    io: {
      stdout: (message) => stdout.push(message),
      stderr: (message) => stderr.push(message),
    },
  };
}

function onlyStdout(captured: { stdout: string[] }): string {
  expect(captured.stdout).toHaveLength(1);
  return captured.stdout[0]!;
}

function allOutput(captured: { stdout: string[]; stderr: string[] }): string {
  return [...captured.stdout, ...captured.stderr].join("\n");
}

function noSecrets(text: string): boolean {
  return ![
    PASSPHRASE,
    RECOVERY_PHRASE,
    PRIVATE_KEY,
    API_KEY,
    ACCESS_TOKEN,
    ROUTER_KEY,
    START.deviceCode,
  ].some((secret) => text.includes(secret));
}

function restoreEnvironment(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function refillPurchase(): NonNullable<ChatResult["refill"]> {
  return {
    receipt: {
      id: "refill-receipt",
      timestamp: "2026-09-23T12:00:00.000Z",
      resourceUrl: "https://example.com/private-receipt-sentinel",
      quote: { network: "eip155:8453", amountAtomic: "5000000" },
      settlement: { outcome: "succeeded", transaction: `0x${"ab".repeat(32)}` },
    },
    balance: { purchasedUsd: 5, spentUsd: 0, remainingUsd: 5 },
    warnings: [
      { code: "receipt_unavailable", message: "Keep this receipt; do not repeat the purchase." },
    ],
  };
}
