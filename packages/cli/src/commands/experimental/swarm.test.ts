import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import type { Hex } from "viem";

import {
  __setAtomicFileTestHooks,
  BASE_MAINNET_CAIP2,
  WalletStore,
  getVapiPaths,
  readSwarm,
  usdToAtomic,
  writeAgentProfile,
  writeSwarm,
  writeJsonAtomic,
  type ChatResult,
  type MovementTransfer,
  type SecretStore,
  type SweepAboveCeilingArgs,
  type TransferResult,
} from "@vapi-network/core";
import {
  type DeviceLinkStart,
  type LinkResult,
  type pollDeviceLink,
  type startDeviceLink,
} from "@vapi-network/core/agent-link";
import {
  createAgentRunDeps,
  LEGACY_RAILWAY_RUN_MESSAGE,
  runSwarm,
  SwarmRunError,
  writeRunRecord,
  type Runtime,
  type RuntimeStatus,
  type SwarmRunMemberResult,
  type SwarmRunResult,
  type runAgent,
} from "@vapi-network/mcp";
import { HELP_EXPERIMENTAL, runCli, type CliDependencies, type CliIo } from "../../cli.js";
const API_BASE = "https://api.vapinetwork.ai";
const OWNER = "0x1111111111111111111111111111111111111111" as const;
const RECOVERY_PHRASE =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const PRIVATE_KEY = `0x${"42".repeat(32)}`;
const API_KEY = "vapi_sk_1234567890abcdef";
const PASSPHRASE = "passphrase-that-must-stay-secret";
const START: DeviceLinkStart = {
  clientId: "agent_swarm",
  deviceCode: "device-code-that-must-stay-secret",
  userCode: "SWARM-CODE",
  verificationUri: `${API_BASE}/link`,
  verificationUriComplete: `${API_BASE}/link?code=SWARM-CODE`,
  expiresIn: 600,
  interval: 5,
  autoApproved: false,
};
const LINK_RESULT: LinkResult = {
  tokens: {
    accessToken: "access-token-that-must-stay-secret",
    refreshToken: "refresh-token-that-must-stay-secret",
    expiresAt: Number.MAX_SAFE_INTEGER,
    scopes: ["mcp:call", "router.use"],
  },
  owner: OWNER,
  routerKey: "router-key-that-must-stay-secret",
  routerBaseUrl: "https://router.vapinetwork.ai",
};

const originalHome = process.env.VAPI_HOME;
const homes: string[] = [];
const stores = new Map<string, SecretStore>();

afterEach(async () => {
  if (originalHome === undefined) delete process.env.VAPI_HOME;
  else process.env.VAPI_HOME = originalHome;
  __setAtomicFileTestHooks(undefined);
  stores.clear();
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
});

describe("vapi swarm help alignment", () => {
  it("documents every swarm subcommand dispatched by swarmCommand", async () => {
    const source = await readFile(new URL("./swarm.ts", import.meta.url), "utf8");
    const dispatched = new Set(
      [...source.matchAll(/^ {4}case "([a-z-]+)":$/gmu)].map((match) => match[1]!),
    );
    const documented = new Set(
      [...HELP_EXPERIMENTAL.matchAll(/^ {2}vapi swarm ([a-z-]+)/gmu)].map((match) => match[1]!),
    );

    expect([...documented].sort()).toEqual([...dispatched].sort());
  });
});

describe("vapi swarm JSON and exit codes", () => {
  it("creates a swarm, waits for every account link, and emits one JSON-safe result", async () => {
    await initializedHome("vapi-swarm-create-");
    const start = vi.fn<typeof startDeviceLink>(async () => START);
    const poll = vi.fn<typeof pollDeviceLink>(async () => LINK_RESULT);
    const captured = captureIo();

    expect(
      await run(
        [
          "swarm",
          "create",
          "team",
          "--roles",
          "lead,helper",
          "--caps",
          "0.10/1",
          "--treasury-caps",
          "5/20",
          "--network",
          "base",
          "--model",
          "router/test",
          "--json",
        ],
        captured.io,
        {
          ...dependencies(),
          agentLink: { startDeviceLink: start, pollDeviceLink: poll },
        },
      ),
    ).toBe(0);

    expect(captured.stderr).toEqual([]);
    expect(captured.stdout).toHaveLength(2);
    expect(JSON.parse(captured.stdout[0]!)).toMatchObject({
      status: "waiting_for_approval",
      next: [
        { account: "team-treasury", userCode: START.userCode },
        { account: "team-lead-1", userCode: START.userCode },
        { account: "team-helper-1", userCode: START.userCode },
      ],
    });
    const result = JSON.parse(captured.stdout[1]!) as Record<string, unknown>;
    expect(result).not.toHaveProperty("completions");
    expect(result).toMatchObject({
      swarm: {
        name: "team",
        network: BASE_MAINNET_CAIP2,
        policy: { strategy: "targets" },
      },
      members: [
        { account: "team-treasury", role: "treasury" },
        { account: "team-lead-1", role: "lead" },
        { account: "team-helper-1", role: "helper" },
      ],
      next: [
        { kind: "link", account: "team-treasury", userCode: START.userCode },
        { kind: "link", account: "team-lead-1", userCode: START.userCode },
        { kind: "link", account: "team-helper-1", userCode: START.userCode },
      ],
      links: [
        { account: "team-treasury", linked: true },
        { account: "team-lead-1", linked: true },
        { account: "team-helper-1", linked: true },
      ],
    });
    expect(captured.stdout.join("\n")).not.toContain(START.deviceCode);
    expect(captured.stdout.join("\n")).not.toContain(LINK_RESULT.tokens.accessToken);
    expect(start).toHaveBeenCalledTimes(3);
    expect(poll).toHaveBeenCalledTimes(3);
  });

  it("emits JSON approval codes before the default wait finishes", async () => {
    await initializedHome("vapi-swarm-json-approval-");
    const captured = captureIo();
    let approve!: (result: LinkResult) => void;
    const pending = new Promise<LinkResult>((resolve) => {
      approve = resolve;
    });

    const running = run(["swarm", "create", "team", "--agents", "1", "--json"], captured.io, {
      ...dependencies(),
      agentLink: {
        startDeviceLink: async () => START,
        pollDeviceLink: async () => await pending,
      },
    });
    await vi.waitFor(() => expect(captured.stdout).toHaveLength(1), { timeout: 10_000 });
    expect(JSON.parse(captured.stdout[0]!)).toMatchObject({
      status: "waiting_for_approval",
      next: [
        { account: "team-treasury", userCode: START.userCode },
        { account: "team-lead-1", userCode: START.userCode },
      ],
    });

    approve(LINK_RESULT);
    await expect(running).resolves.toBe(0);
    expect(captured.stdout).toHaveLength(2);
    expect(JSON.parse(captured.stdout[1]!)).toMatchObject({
      links: [
        { account: "team-treasury", linked: true },
        { account: "team-lead-1", linked: true },
      ],
    });
  });

  it("returns the core status shape as JSON and always exits zero on success", async () => {
    await linkedSwarm("vapi-swarm-status-");
    const captured = captureIo();

    expect(
      await run(["swarm", "status", "team", "--json"], captured.io, {
        ...dependencies(),
        swarm: { balanceReader: async () => 0n },
      }),
    ).toBe(0);

    expect(JSON.parse(captured.stdout[0]!)).toMatchObject({
      swarm: "team",
      network: BASE_MAINNET_CAIP2,
      strategy: "targets",
      treasury: { account: "team-treasury", linked: true, balanceAtomic: "0" },
      members: [
        { account: "team-lead-1", role: "lead", linked: true, profile: true },
        { account: "team-helper-1", role: "helper", linked: true, profile: true },
      ],
      openMovements: [],
    });
  });

  it("returns waiting_for_owner funding instructions as complete CLI work", async () => {
    await linkedSwarm("vapi-swarm-owner-fund-");
    const captured = captureIo();

    expect(await run(["swarm", "fund", "team", "2.50", "--json"], captured.io)).toBe(0);

    expect(JSON.parse(captured.stdout[0]!)).toMatchObject({
      status: "waiting_for_owner",
      treasury: {
        account: "team-treasury",
        address: expect.stringMatching(/^0x[0-9a-fA-F]{40}$/u),
      },
      network: BASE_MAINNET_CAIP2,
      amountUsd: "2.50",
      skipped: [],
    });
  });

  it("funds from a local account with one sent movement leg", async () => {
    await linkedSwarm("vapi-swarm-local-fund-");
    const transfer = vi.fn<MovementTransfer>(async (args) => transferResult(args, "sent"));
    const captured = captureIo();

    expect(
      await run(
        ["swarm", "fund", "team", "1.00", "--from", "main", "--json"],
        captured.io,
        movementDependencies(transfer, async () => 0n),
      ),
    ).toBe(0);

    expect(JSON.parse(captured.stdout[0]!)).toMatchObject({
      status: "sent",
      treasury: { account: "team-treasury" },
      network: BASE_MAINNET_CAIP2,
      amountUsd: "1.00",
      fund: {
        reason: "send",
        complete: true,
        legs: [
          {
            from: "main",
            to: "team-treasury",
            amountUsd: "1.00",
            purpose: "send",
            status: "sent",
          },
        ],
      },
    });
    expect(transfer).toHaveBeenCalledOnce();
  });

  it("runs create --fund twice but debits the funding account only once", async () => {
    await initializedHome("vapi-swarm-create-fund-once-");
    const balances = new Map<string, bigint>([
      ["main", 10_000_000n],
      ["team-treasury", 0n],
      ["team-lead-1", 0n],
    ]);
    const transfer = vi.fn<MovementTransfer>(async (args) => {
      const amount = usdToAtomic(args.amountUsd);
      balances.set(args.from, (balances.get(args.from) ?? 0n) - amount);
      balances.set(args.to, (balances.get(args.to) ?? 0n) + amount);
      return transferResult(args, "sent");
    });
    let movementId = 0;
    let nonce = 0;
    const deps = {
      ...dependencies(),
      agentLink: {
        startDeviceLink: async () => START,
        pollDeviceLink: async () => LINK_RESULT,
      },
      swarm: {
        transfer,
        balanceReader: async ({ account }) => balances.get(account) ?? 0n,
        randomId: () => `mv_cli_setup_${String(++movementId).padStart(8, "0")}`,
        randomNonce: () => `0x${(++nonce).toString(16).padStart(64, "0")}` as Hex,
      },
    } satisfies CliDependencies;
    const argv = [
      "swarm",
      "create",
      "team",
      "--agents",
      "1",
      "--strategy",
      "even",
      "--fund",
      "5",
      "--from",
      "main",
      "--json",
    ];

    const first = captureIo();
    const second = captureIo();
    expect(await run(argv, first.io, deps)).toBe(0);
    expect(await run(argv, second.io, deps)).toBe(0);

    expect(transfer.mock.calls.filter(([args]) => args.from === "main")).toHaveLength(1);
    expect(balances.get("main")).toBe(5_000_000n);
    expect(JSON.parse(second.stdout.at(-1)!)).toMatchObject({
      fund: { status: "sent", amountUsd: "5.00" },
    });
  });

  it("rebalances target deficits and returns the movement shape", async () => {
    await linkedSwarm("vapi-swarm-rebalance-");
    const transfer = vi.fn<MovementTransfer>(async (args) => transferResult(args, "sent"));
    const captured = captureIo();

    expect(
      await run(
        ["swarm", "rebalance", "team", "--targets", "lead=2,helper=1", "--json"],
        captured.io,
        movementDependencies(transfer, async ({ account }) =>
          account === "team-treasury" ? 3_000_000n : 0n,
        ),
      ),
    ).toBe(0);

    const result = JSON.parse(captured.stdout[0]!) as {
      status: string;
      movement: { reason: string; complete: boolean; legs: unknown[] };
      blocked: unknown[];
      skipped: unknown[];
    };
    expect(result).toMatchObject({
      status: "sent",
      movement: { reason: "rebalance", complete: true },
      blocked: [],
      skipped: [],
    });
    expect(result.movement.legs).toHaveLength(2);
    expect(transfer).toHaveBeenCalledTimes(2);
  });

  it("removes a zero-balance member and dissolves a zero-balance swarm as JSON", async () => {
    await linkedSwarm("vapi-swarm-remove-dissolve-");
    const deps = {
      ...dependencies(),
      swarm: { balanceReader: async () => 0n },
    } satisfies CliDependencies;
    const removed = captureIo();

    expect(
      await run(["swarm", "remove", "team", "team-helper-1", "--json"], removed.io, deps),
    ).toBe(0);
    expect(JSON.parse(removed.stdout[0]!)).toEqual({
      status: "left",
      member: "team-helper-1",
      message: "Removed team-helper-1 from swarm team; its balance was below one cent.",
    });

    const dissolved = captureIo();
    expect(await run(["swarm", "dissolve", "team", "--json"], dissolved.io, deps)).toBe(0);
    expect(JSON.parse(dissolved.stdout[0]!)).toEqual({
      status: "dissolved",
      movements: [],
      message:
        "Dissolved swarm team; its accounts and profiles remain on this device. A deposit arriving at the treasury after dissolve stays on the treasury account, which is kept on this device.",
    });
    await expect(readSwarm(process.env.VAPI_HOME!, "team")).rejects.toMatchObject({
      code: "swarm_not_found",
    });
  });

  it("exits one for a pending no-wait link and an unknown movement leg", async () => {
    await initializedHome("vapi-swarm-incomplete-");
    const pending = captureIo();
    const never = new Promise<LinkResult>(() => undefined);

    expect(
      await run(["swarm", "create", "team", "--no-wait", "--json"], pending.io, {
        ...dependencies(),
        agentLink: {
          startDeviceLink: async () => START,
          pollDeviceLink: async () => await never,
        },
      }),
    ).toBe(1);
    expect(JSON.parse(pending.stdout[0]!)).toMatchObject({
      links: [
        { account: "team-treasury", linked: false },
        { account: "team-lead-1", linked: false },
        { account: "team-helper-1", linked: false },
      ],
    });

    const transfer = vi.fn<MovementTransfer>(async (args) => transferResult(args, "unknown"));
    const incomplete = captureIo();
    expect(
      await run(
        ["swarm", "fund", "team", "1.00", "--from", "main", "--json"],
        incomplete.io,
        movementDependencies(transfer, async () => 0n),
      ),
    ).toBe(1);
    expect(JSON.parse(incomplete.stdout[0]!)).toMatchObject({
      status: "incomplete",
      fund: { complete: false, legs: [{ status: "unknown" }] },
    });
  });

  it("returns no-wait JSON link codes without starting polling or sleep", async () => {
    await initializedHome("vapi-swarm-no-wait-");
    const captured = captureIo();
    const sleep = vi.fn(async () => await new Promise<never>(() => undefined));
    const poll = vi.fn<typeof pollDeviceLink>(async () => {
      await sleep();
      return LINK_RESULT;
    });

    await expect(
      run(["swarm", "create", "team", "--agents", "1", "--no-wait", "--json"], captured.io, {
        ...dependencies(),
        agentLink: { startDeviceLink: async () => START, pollDeviceLink: poll },
      }),
    ).resolves.toBe(1);

    expect(poll).not.toHaveBeenCalled();
    expect(sleep).not.toHaveBeenCalled();
    expect(JSON.parse(captured.stdout[0]!)).toMatchObject({
      next: [
        {
          account: "team-treasury",
          userCode: START.userCode,
          verificationUri: START.verificationUri,
        },
        {
          account: "team-lead-1",
          userCode: START.userCode,
          verificationUri: START.verificationUri,
        },
      ],
    });
    expect(captured.stdout.join("\n")).not.toContain(START.deviceCode);
    expect(captured.stdout.join("\n")).not.toContain(LINK_RESULT.tokens.accessToken);
  });

  it("returns exit two for swarm usage errors", async () => {
    await initializedHome("vapi-swarm-usage-");
    for (const argv of [
      ["swarm", "create", "team", "--agents", "2", "--roles", "lead,helper"],
      ["swarm", "create", "team", "--fund", "1"],
      ["swarm", "create", "team", "--caps", "1/bad"],
      ["swarm", "unknown"],
    ]) {
      const captured = captureIo();
      expect(await run(argv, captured.io)).toBe(2);
      expect(captured.stdout).toEqual([]);
      expect(captured.stderr).toHaveLength(1);
    }
  });
});

describe("vapi swarm run", () => {
  it("passes defaults and requested flags to the runSwarm seam", async () => {
    await initializedHome("vapi-swarm-run-options-");
    const execute = vi.fn<typeof runSwarm>(async () => swarmRunResult());
    const defaults = captureIo();

    expect(
      await run(["swarm", "run", "team", "Research", "--json"], defaults.io, {
        ...dependencies(),
        swarm: { runSwarm: execute },
      }),
    ).toBe(0);
    expect(execute.mock.calls[0]![0]).toEqual({
      name: "team",
      task: "Research",
      mode: "lead",
    });
    expect(execute.mock.calls[0]![0]).not.toHaveProperty("drawUsd");
    expect(JSON.parse(onlyLine(defaults.stdout))).toEqual(swarmRunResult());

    const requested = captureIo();
    expect(
      await run(
        [
          "swarm",
          "run",
          "team",
          "Compare",
          "--mode",
          "each",
          "--lead",
          "team-lead-1",
          "--budget",
          "0.75",
          "--draw",
          "1.50",
          "--json",
        ],
        requested.io,
        { ...dependencies(), swarm: { runSwarm: execute } },
      ),
    ).toBe(0);
    expect(execute.mock.calls[1]![0]).toEqual({
      name: "team",
      task: "Compare",
      mode: "each",
      lead: "team-lead-1",
      budgetUsd: "0.75",
      drawUsd: "1.50",
    });
  });

  it("prompts for a lead treasury draw on a TTY and accepts yes", async () => {
    await linkedSwarm("vapi-swarm-run-lead-approval-");
    const line = vi.fn(async (_prompt: string) => "y");
    const transfer = vi.fn<MovementTransfer>(async (args) => transferResult(args, "sent"));
    const replies = [
      swarmToolReply("allocate", "swarm_allocate", {
        amount_usd: "0.75",
        reason: "Complete the task",
      }),
      swarmToolReply("finish", "finish", { answer: "Allocation approved." }),
    ];
    const routerChat = vi.fn(async (): Promise<ChatResult> => {
      const reply = replies.shift();
      if (reply === undefined) throw new Error("The CLI approval test has no reply left.");
      return reply;
    });
    const captured = captureIo();

    expect(
      await run(["swarm", "run", "team", "Allocate", "--draw", "0.75"], captured.io, {
        ...movementDependencies(transfer, async ({ account }) =>
          account === "team-treasury" ? 5_000_000n : 0n,
        ),
        interactive: true,
        prompts: { secret: async () => "", line },
        router: { routerChat },
      }),
    ).toBe(0);

    expect(line).toHaveBeenCalledOnce();
    expect(line.mock.calls[0]?.[0]).toContain("Pay $0.75 to swarm treasury → team-lead-1?");
    expect(transfer).toHaveBeenCalledOnce();
    expect(captured.stdout.join("\n")).toContain("Allocation approved.");
  });

  it("declines a lead treasury draw off-TTY without prompting", async () => {
    await linkedSwarm("vapi-swarm-run-lead-no-tty-");
    const line = vi.fn(async (_prompt: string) => "y");
    const transfer = vi.fn<MovementTransfer>(async (args) => transferResult(args, "sent"));
    const replies = [
      swarmToolReply("allocate", "swarm_allocate", {
        amount_usd: "0.75",
        reason: "Complete the task",
      }),
      swarmToolReply("finish", "finish", { answer: "Allocation declined." }),
    ];
    const routerChat = vi.fn(async (): Promise<ChatResult> => {
      const reply = replies.shift();
      if (reply === undefined) throw new Error("The CLI approval test has no reply left.");
      return reply;
    });
    const captured = captureIo();

    expect(
      await run(["swarm", "run", "team", "Allocate", "--draw", "0.75"], captured.io, {
        ...movementDependencies(transfer, async ({ account }) =>
          account === "team-treasury" ? 5_000_000n : 0n,
        ),
        interactive: false,
        prompts: { secret: async () => "", line },
        router: { routerChat },
      }),
    ).toBe(0);

    expect(line).not.toHaveBeenCalled();
    expect(transfer).not.toHaveBeenCalled();
    expect(captured.stdout.join("\n")).toContain("declined swarm.allocate");
  });

  it("declines each-mode owner approval on a TTY without prompting", async () => {
    const home = await linkedSwarm("vapi-swarm-run-each-approval-", ["lead"]);
    const store = await WalletStore.open(home, { secrets: stores.get(home)! });
    await store.setSpendCaps("team-lead-1", {
      perCallAtomic: "1000000",
      perDayAtomic: "2000000",
    });
    const line = vi.fn(async (_prompt: string) => "y");
    const replies = [
      swarmToolReply("search", "call_search", { query: "premium", network: null }),
      swarmToolReply("pay", "call_pay", { ref: "premium", body: null, max_usd: 0.75 }),
      swarmToolReply("finish", "finish", { answer: "Payment declined." }),
    ];
    const routerChat = vi.fn(async (): Promise<ChatResult> => {
      const reply = replies.shift();
      if (reply === undefined) throw new Error("The CLI approval test has no reply left.");
      return reply;
    });
    const fetchImpl = listingAndBalanceFetch();
    const captured = captureIo();

    expect(
      await run(
        ["swarm", "run", "team", "Check premium", "--mode", "each", "--budget", "1.00"],
        captured.io,
        {
          ...dependencies(fetchImpl),
          interactive: true,
          prompts: { secret: async () => "", line },
          router: { routerChat },
        },
      ),
    ).toBe(0);

    expect(line).not.toHaveBeenCalled();
    expect(captured.stdout.join("\n")).toContain("declined premium");
    expect(
      vi
        .mocked(fetchImpl)
        .mock.calls.some(([input]) =>
          String(input instanceof Request ? input.url : input).includes("premium.example"),
        ),
    ).toBe(false);
  });

  it.each([
    ["one member stopped", [runMember({ status: "stopped" })], 1],
    ["only skipped members", [runMember({ status: "skipped", runId: null })], 1],
    ["all members finished", [runMember(), runMember({ member: "team-helper-1" })], 0],
  ] as const)("returns the expected exit code when %s", async (_label, members, exitCode) => {
    await initializedHome(`vapi-swarm-run-exit-${exitCode}-`);
    const execute = vi.fn<typeof runSwarm>(async () => swarmRunResult({ members: [...members] }));

    expect(
      await run(["swarm", "run", "team", "Research", "--json"], captureIo().io, {
        ...dependencies(),
        swarm: { runSwarm: execute },
      }),
    ).toBe(exitCode);
  });

  it("returns one and a JSON error for a no-lead SwarmRunError", async () => {
    await initializedHome("vapi-swarm-run-no-lead-");
    const execute = vi.fn<typeof runSwarm>(async () => {
      throw new SwarmRunError("no_lead", "Swarm team has no lead member.");
    });
    const captured = captureIo();

    expect(
      await run(["swarm", "run", "team", "Research", "--json"], captured.io, {
        ...dependencies(),
        swarm: { runSwarm: execute },
      }),
    ).toBe(1);
    expect(JSON.parse(onlyLine(captured.stdout))).toEqual({
      error: "Swarm team has no lead member.",
      exitCode: 1,
    });
  });

  it("writes a success envelope, honours VAPI_RUN_ID, and keeps secrets out", async () => {
    const home = await initializedHome("vapi-swarm-run-result-");
    const runId = "run_333333333333333333333333";
    const resultFile = join(home, "runs", `${runId}.result.json`);
    const execute = vi.fn<typeof runSwarm>(async () =>
      swarmRunResult({
        runId,
        members: [
          runMember({
            answer: `Done. ${RECOVERY_PHRASE} ${PRIVATE_KEY} ${PASSPHRASE} ${API_KEY} ${LINK_RESULT.tokens.accessToken} ${START.deviceCode} ${LINK_RESULT.routerKey}`,
          }),
        ],
      }),
    );
    const captured = captureIo();

    expect(
      await run(
        ["swarm", "run", "team", "Research", "--result-file", resultFile, "--json"],
        captured.io,
        {
          ...dependencies(),
          env: {
            VAPI_RUN_ID: runId,
            VAPI_RECOVERY_PHRASE: RECOVERY_PHRASE,
            VAPI_PRIVATE_KEY: PRIVATE_KEY,
            VAPI_VAULT_PASSWORD: PASSPHRASE,
            VAPI_API_KEY: API_KEY,
            VAPI_ACCESS_TOKEN: LINK_RESULT.tokens.accessToken,
            VAPI_DEVICE_CODE: START.deviceCode,
            VAPI_ROUTER_KEY: LINK_RESULT.routerKey,
          },
          swarm: { runSwarm: execute },
        },
      ),
    ).toBe(0);

    expect(execute.mock.calls[0]![0]).toMatchObject({ runId });
    const printed = JSON.parse(onlyLine(captured.stdout)) as Record<string, unknown>;
    expect(printed).toMatchObject({ runId });
    const envelope = JSON.parse(await readFile(resultFile, "utf8")) as Record<string, unknown>;
    expect(envelope).toEqual({ v: 1, exitCode: 0, result: printed });
    expectNoRunSecrets(`${captured.stdout.join("\n")}\n${JSON.stringify(envelope)}`);
  });

  it("writes a thrown failure envelope with the returned exit code", async () => {
    const home = await initializedHome("vapi-swarm-run-failure-result-");
    const resultFile = join(home, "runs", "failure.result.json");
    const execute = vi.fn<typeof runSwarm>(async () => {
      throw new SwarmRunError(
        "no_lead",
        `Swarm team has no lead member. Internal credential: ${PRIVATE_KEY}`,
      );
    });
    const captured = captureIo();

    expect(
      await run(
        ["swarm", "run", "team", "Research", "--result-file", resultFile, "--json"],
        captured.io,
        { ...dependencies(), swarm: { runSwarm: execute } },
      ),
    ).toBe(1);

    expect(JSON.parse(onlyLine(captured.stdout))).toEqual({
      error: "Swarm team has no lead member. Internal credential: [redacted private key]",
      exitCode: 1,
    });
    expect(JSON.parse(await readFile(resultFile, "utf8"))).toEqual({
      v: 1,
      exitCode: 1,
      error: {
        message: "Swarm team has no lead member. Internal credential: [redacted private key]",
        code: "no_lead",
      },
    });
  });

  it("refuses an invalid VAPI_RUN_ID with exit two and a result envelope", async () => {
    const home = await initializedHome("vapi-swarm-run-invalid-id-");
    const resultFile = join(home, "runs", "invalid.result.json");
    const captured = captureIo();

    expect(
      await run(
        ["swarm", "run", "team", "Research", "--result-file", resultFile, "--json"],
        captured.io,
        { ...dependencies(), env: { VAPI_RUN_ID: "invalid" } },
      ),
    ).toBe(2);

    const printed = JSON.parse(onlyLine(captured.stdout)) as { error: string; exitCode: number };
    expect(printed).toEqual({
      error: "VAPI_RUN_ID must match run_<24 lowercase hexadecimal characters>.",
      exitCode: 2,
    });
    expect(JSON.parse(await readFile(resultFile, "utf8"))).toEqual({
      v: 1,
      exitCode: 2,
      error: { message: printed.error },
    });
  });

  it("prints member blocks, the net table, draw usage and a net note", async () => {
    await initializedHome("vapi-swarm-run-human-");
    const execute = vi.fn<typeof runSwarm>(async () =>
      swarmRunResult({ netError: "Balance unavailable." }),
    );
    const captured = captureIo();

    expect(
      await run(["swarm", "run", "team", "Research"], captured.io, {
        ...dependencies(),
        swarm: { runSwarm: execute },
      }),
    ).toBe(0);
    const output = captured.stdout.join("\n");
    expect(output).toContain("team-lead-1 (lead) — finished\nDone.\nspent $0 of $1");
    expect(output).toContain("MEMBER");
    expect(output).toContain("ALLOCATED IN");
    expect(output).toContain("team-lead-1");
    expect(output).toContain("Draw used $0 of $2");
    expect(output).toContain("Note: Balance unavailable.");
  });

  it("prints unknown spending when an interrupted delegation has no final record", async () => {
    await initializedHome("vapi-swarm-run-unknown-spend-");
    const execute = vi.fn<typeof runSwarm>(async () =>
      swarmRunResult({
        members: [
          runMember({
            status: "error",
            answer: null,
            spentUsd: null,
            budgetUsd: 0.25,
            stoppedBecause: {
              reason: "error",
              detail: "Spending and remaining budget are unknown.",
            },
          }),
        ],
      }),
    );
    const captured = captureIo();

    expect(
      await run(["swarm", "run", "team", "Research"], captured.io, {
        ...dependencies(),
        swarm: { runSwarm: execute },
      }),
    ).toBe(1);
    expect(captured.stdout.join("\n")).toContain(
      "Spending and remaining budget are unknown.\nspent unknown of $0.25",
    );
  });

  it.each([
    ["bad mode", ["swarm", "run", "team", "Research", "--mode", "all"]],
    ["bad draw", ["swarm", "run", "team", "Research", "--draw", "1.001"]],
    ["bad budget", ["swarm", "run", "team", "Research", "--budget", "0"]],
    ["missing task", ["swarm", "run", "team"]],
  ] as const)("returns usage for %s", async (_label, argv) => {
    await initializedHome("vapi-swarm-run-usage-");
    const captured = captureIo();

    expect(await run([...argv], captured.io)).toBe(2);
    expect(captured.stdout).toEqual([]);
    expect(captured.stderr).toHaveLength(1);
    expect(captured.stderr[0]).toContain(
      'Usage: vapi swarm run <name> "<task>" [--mode lead|each] [--lead <member>] [--budget <usd>] [--draw <usd>] [--detach] [--runtime local] [--result-file <path>] [--json]',
    );
  });
});

describe("vapi swarm detached runs", () => {
  it("starts the requested lead and returns the detached JSON shape without registry secrets", async () => {
    const home = await homeWithRuntimeSwarm("vapi-swarm-detached-lead-");
    const fake = fakeRuntime();
    const captured = captureIo();
    const task = `Research ${RECOVERY_PHRASE} ${PRIVATE_KEY} ${PASSPHRASE} ${API_KEY} ${LINK_RESULT.tokens.accessToken} ${START.deviceCode} ${LINK_RESULT.routerKey}`;

    expect(
      await run(
        [
          "swarm",
          "run",
          "team",
          task,
          "--mode",
          "lead",
          "--lead",
          "team-lead-1",
          "--budget",
          "0.75",
          "--draw",
          "1.50",
          "--detach",
          "--runtime",
          "local",
          "--json",
        ],
        captured.io,
        runtimeDependencies(fake.runtime),
      ),
    ).toBe(0);

    const result = JSON.parse(onlyLine(captured.stdout)) as {
      detached: boolean;
      runId: string;
      mode: string;
      kind: string;
      runs: Array<{ member: string; runId: string; mode: string; state: string }>;
      skipped: Array<{ member: string; reason: string }>;
    };
    expect(result).toMatchObject({
      detached: true,
      mode: "lead",
      kind: "local",
      runs: [{ member: "team-lead-1", mode: "lead", state: "running" }],
      skipped: [{ member: "team-observer-1", reason: "not_linked" }],
    });
    expect(fake.start).toHaveBeenCalledOnce();
    expect(fake.start.mock.calls[0]![0]).toEqual({
      swarm: "team",
      account: "team-lead-1",
      profile: "team-lead-1",
      role: "lead",
    });
    expect(fake.start.mock.calls[0]![1]).toMatchObject({
      runId: result.runId,
      mode: "lead",
      budgetUsd: "0.75",
      drawUsd: "1.50",
    });
    // The child runs the task exactly as typed; only the stored registry copy is scrubbed.
    expect(fake.start.mock.calls[0]![1].task).toBe(task);
    const registry = (
      await Promise.all(
        (await readdir(join(home, "runs")))
          .filter((file) => file.endsWith(".json"))
          .map(async (file) => await readFile(join(home, "runs", file), "utf8")),
      )
    ).join("\n");
    expectNoRunSecrets(registry);
  });

  it("starts each eligible member with a parent run id and skips an unlinked member", async () => {
    await homeWithRuntimeSwarm("vapi-swarm-detached-each-");
    const fake = fakeRuntime();
    const captured = captureIo();

    expect(
      await run(
        [
          "swarm",
          "run",
          "team",
          "Compare",
          "--mode",
          "each",
          "--budget",
          "0.40",
          "--detach",
          "--json",
        ],
        captured.io,
        runtimeDependencies(fake.runtime),
      ),
    ).toBe(0);

    const result = JSON.parse(onlyLine(captured.stdout)) as {
      runId: string;
      runs: Array<{ member: string; runId: string; parentRunId: string }>;
      skipped: Array<{ member: string; reason: string }>;
    };
    expect(result.runs.map(({ member }) => member)).toEqual(["team-lead-1", "team-helper-1"]);
    expect(result.runs.every(({ parentRunId }) => parentRunId === result.runId)).toBe(true);
    expect(result.skipped).toContainEqual({
      member: "team-observer-1",
      role: "observer",
      reason: "not_linked",
    });
    expect(fake.start).toHaveBeenCalledTimes(2);
    for (const [, memberRun] of fake.start.mock.calls) {
      expect(memberRun).toMatchObject({
        task: "Compare",
        mode: "agent",
        budgetUsd: "0.40",
        parentRunId: result.runId,
      });
    }
  });

  it("prints started, skipped, follow, and stop lines for a detached swarm", async () => {
    await homeWithRuntimeSwarm("vapi-swarm-detached-human-");
    const fake = fakeRuntime();
    const captured = captureIo();

    expect(
      await run(
        ["swarm", "run", "team", "Research", "--lead", "team-lead-1", "--detach"],
        captured.io,
        runtimeDependencies(fake.runtime),
      ),
    ).toBe(0);
    expect(captured.stdout[0]).toMatch(/^team-lead-1: run_[0-9a-f]{24} started \(local\)$/u);
    expect(captured.stdout).toContain("team-observer-1: skipped (not_linked)");
    expect(captured.stdout.at(-2)).toBe("Follow with: vapi swarm runs team");
    expect(captured.stdout.at(-1)).toBe("Stop with: vapi swarm stop team --all");
  });

  it("refuses a busy lead, then permits it after the runtime reports finished", async () => {
    await homeWithRuntimeSwarm("vapi-swarm-detached-busy-lead-");
    const fake = fakeRuntime();
    const deps = runtimeDependencies(fake.runtime);
    const first = captureIo();
    expect(
      await run(
        ["swarm", "run", "team", "First", "--lead", "team-lead-1", "--detach", "--json"],
        first.io,
        deps,
      ),
    ).toBe(0);
    const runId = (JSON.parse(onlyLine(first.stdout)) as { runId: string }).runId;

    const busy = captureIo();
    expect(
      await run(
        ["swarm", "run", "team", "Second", "--lead", "team-lead-1", "--detach", "--json"],
        busy.io,
        deps,
      ),
    ).toBe(1);
    expect(JSON.parse(onlyLine(busy.stdout))).toMatchObject({
      code: "member_busy",
      exitCode: 1,
    });

    fake.states.set(runId, { state: "finished", exitCode: 0 });
    expect(
      await run(
        ["swarm", "run", "team", "Third", "--lead", "team-lead-1", "--detach", "--json"],
        captureIo().io,
        deps,
      ),
    ).toBe(0);
    expect(fake.start).toHaveBeenCalledTimes(2);
  });

  it("reports busy members as skipped in each mode and retries them after completion", async () => {
    await homeWithRuntimeSwarm("vapi-swarm-detached-busy-each-");
    const fake = fakeRuntime();
    const deps = runtimeDependencies(fake.runtime);
    const first = captureIo();
    expect(
      await run(
        [
          "swarm",
          "run",
          "team",
          "First",
          "--mode",
          "each",
          "--budget",
          "0.40",
          "--detach",
          "--json",
        ],
        first.io,
        deps,
      ),
    ).toBe(0);
    const firstResult = JSON.parse(onlyLine(first.stdout)) as { runs: Array<{ runId: string }> };

    const busy = captureIo();
    expect(
      await run(
        [
          "swarm",
          "run",
          "team",
          "Second",
          "--mode",
          "each",
          "--budget",
          "0.40",
          "--detach",
          "--json",
        ],
        busy.io,
        deps,
      ),
    ).toBe(1);
    const busyResult = JSON.parse(onlyLine(busy.stdout)) as {
      runs: unknown[];
      skipped: Array<{ member: string; reason: string }>;
    };
    expect(busyResult.runs).toEqual([]);
    expect(busyResult.skipped).toEqual(
      expect.arrayContaining([
        { member: "team-lead-1", role: "lead", reason: "member_busy" },
        { member: "team-helper-1", role: "helper", reason: "member_busy" },
      ]),
    );

    for (const { runId } of firstResult.runs) fake.states.set(runId, { state: "finished" });
    expect(
      await run(
        [
          "swarm",
          "run",
          "team",
          "Third",
          "--mode",
          "each",
          "--budget",
          "0.40",
          "--detach",
          "--json",
        ],
        captureIo().io,
        deps,
      ),
    ).toBe(0);
    expect(fake.start).toHaveBeenCalledTimes(4);
  });

  it("rejects a removed runtime and requires detach for explicit local runs", async () => {
    const home = await homeWithRuntimeSwarm("vapi-swarm-detached-runtime-");
    const railway = captureIo();
    expect(
      await run(
        ["swarm", "run", "team", "Research", "--detach", "--runtime", "railway", "--json"],
        railway.io,
      ),
    ).toBe(2);
    expect(JSON.parse(onlyLine(railway.stdout))).toMatchObject({
      exitCode: 2,
      error: "--runtime must be local.",
    });
    await expect(readdir(join(home, "runs"))).rejects.toMatchObject({ code: "ENOENT" });

    const attached = captureIo();
    expect(
      await run(["swarm", "run", "team", "Research", "--runtime", "local", "--json"], attached.io),
    ).toBe(2);
    expect(JSON.parse(onlyLine(attached.stdout))).toMatchObject({ exitCode: 2 });
  });

  it("lists records with refreshed status in JSON and in a human table", async () => {
    await homeWithRuntimeSwarm("vapi-swarm-detached-list-");
    const fake = fakeRuntime();
    const deps = runtimeDependencies(fake.runtime);
    const started = captureIo();
    expect(
      await run(
        ["swarm", "run", "team", "Research", "--lead", "team-lead-1", "--detach", "--json"],
        started.io,
        deps,
      ),
    ).toBe(0);
    const runId = (JSON.parse(onlyLine(started.stdout)) as { runId: string }).runId;
    fake.states.set(runId, { state: "finished", exitCode: 0 });

    const json = captureIo();
    expect(await run(["swarm", "runs", "team", "--json"], json.io, deps)).toBe(0);
    expect(JSON.parse(onlyLine(json.stdout))).toMatchObject({
      swarm: "team",
      runs: [{ member: "team-lead-1", runId, state: "finished", exitCode: 0 }],
    });

    const human = captureIo();
    expect(await run(["swarm", "runs", "team"], human.io, deps)).toBe(0);
    expect(human.stdout[0]).toContain("MEMBER");
    expect(human.stdout.join("\n")).toContain(runId);
    expect(human.stdout.join("\n")).toContain("finished");
  });

  it("lists and stops a single legacy sidecar as unchanged without resolving a runtime", async () => {
    const home = await homeWithRuntimeSwarm("vapi-swarm-legacy-");
    const runId = `run_${"a".repeat(24)}`;
    const dir = join(home, "runs");
    const path = join(dir, `${runId}.railway.json`);
    const sidecar = { v: 1, swarm: "team", account: "team-lead-1", runId };
    await mkdir(dir, { recursive: true });
    await writeJsonAtomic(path, sidecar);
    const runtime = vi.fn(() => fakeRuntime().runtime);
    const deps = { ...dependencies(), runtime };

    const listed = captureIo();
    expect(await run(["swarm", "runs", "team", "--json"], listed.io, deps)).toBe(0);
    expect(JSON.parse(onlyLine(listed.stdout))).toMatchObject({
      runs: [{ runId, state: "ended", detail: LEGACY_RAILWAY_RUN_MESSAGE }],
    });
    const human = captureIo();
    expect(await run(["swarm", "runs", "team"], human.io, deps)).toBe(0);
    expect(human.stdout).toContain(`${runId}: ${LEGACY_RAILWAY_RUN_MESSAGE}`);
    const stopped = captureIo();
    expect(await run(["swarm", "stop", "team", runId, "--json"], stopped.io, deps)).toBe(0);
    expect(JSON.parse(onlyLine(stopped.stdout))).toMatchObject({
      stopped: [],
      unchanged: [{ runId, state: "ended", detail: LEGACY_RAILWAY_RUN_MESSAGE }],
      failed: [],
    });
    const stoppedHuman = captureIo();
    expect(await run(["swarm", "stop", "team", runId], stoppedHuman.io, deps)).toBe(0);
    expect(stoppedHuman.stdout.join("\n")).toContain(LEGACY_RAILWAY_RUN_MESSAGE);
    expect(runtime).not.toHaveBeenCalled();
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual(sidecar);
  });

  it("shows an actionable fix when a starting reservation cannot be reconciled", async () => {
    const home = await homeWithRuntimeSwarm("vapi-swarm-detached-stale-starting-");
    const fake = fakeRuntime();
    const deps = runtimeDependencies(fake.runtime);
    const runId = "run_999999999999999999999998";
    await writeRunRecord(home, {
      v: 1,
      runId,
      kind: "local",
      member: {
        swarm: "team",
        account: "team-lead-1",
        profile: "team-lead-1",
        role: "lead",
      },
      run: { runId, task: "Research", mode: "lead" },
      handle: {
        runId,
        kind: "local",
        member: {
          swarm: "team",
          account: "team-lead-1",
          profile: "team-lead-1",
          role: "lead",
        },
        startedAt: "2026-09-30T08:00:00.000Z",
        ref: "",
      },
      startedAt: "2026-09-30T08:00:00.000Z",
      state: "starting",
    });

    const json = captureIo();
    expect(await run(["swarm", "runs", "team", "--json"], json.io, deps)).toBe(1);
    expect(JSON.parse(onlyLine(json.stdout))).toMatchObject({
      runs: [
        {
          runId,
          state: "starting",
          detail: `Launch reference is still unavailable. Confirm the worker is stopped, then run vapi swarm stop team ${runId} --confirm-worker-stopped.`,
        },
      ],
    });

    const human = captureIo();
    expect(await run(["swarm", "runs", "team"], human.io, deps)).toBe(1);
    expect(human.stderr).toEqual([
      `WARNING: ${runId} could not finish starting: Launch reference is still unavailable. Confirm the worker is stopped, then run vapi swarm stop team ${runId} --confirm-worker-stopped.`,
    ]);

    const refused = captureIo();
    expect(await run(["swarm", "stop", "team", runId, "--json"], refused.io, deps)).toBe(1);
    expect(JSON.parse(onlyLine(refused.stdout))).toMatchObject({
      failed: [
        {
          runId,
          error: expect.stringContaining(`--confirm-worker-stopped`),
        },
      ],
    });

    const cleared = captureIo();
    expect(
      await run(
        ["swarm", "stop", "team", runId, "--confirm-worker-stopped", "--json"],
        cleared.io,
        deps,
      ),
    ).toBe(0);
    expect(JSON.parse(onlyLine(cleared.stdout))).toMatchObject({
      stopped: [{ runId, state: "stopped" }],
    });
  });

  it("stops only running records with their registry handles", async () => {
    await homeWithRuntimeSwarm("vapi-swarm-detached-stop-");
    const fake = fakeRuntime();
    const deps = runtimeDependencies(fake.runtime);
    const started = captureIo();
    expect(
      await run(
        [
          "swarm",
          "run",
          "team",
          "Compare",
          "--mode",
          "each",
          "--budget",
          "0.40",
          "--detach",
          "--json",
        ],
        started.io,
        deps,
      ),
    ).toBe(0);
    const runs = (JSON.parse(onlyLine(started.stdout)) as { runs: Array<{ runId: string }> }).runs;
    fake.states.set(runs[1]!.runId, { state: "finished", exitCode: 0 });

    const stopped = captureIo();
    expect(await run(["swarm", "stop", "team", "--all", "--json"], stopped.io, deps)).toBe(0);
    const result = JSON.parse(onlyLine(stopped.stdout)) as {
      stopped: Array<{ runId: string; state: string }>;
      unchanged: Array<{ runId: string; state: string }>;
    };
    expect(result.stopped).toEqual([
      expect.objectContaining({ runId: runs[0]!.runId, state: "stopped" }),
    ]);
    expect(result.unchanged).toEqual([
      expect.objectContaining({ runId: runs[1]!.runId, state: "finished" }),
    ]);
    expect(fake.stop).toHaveBeenCalledOnce();
    expect(fake.stop.mock.calls[0]![0].ref).toBe(`handle:${runs[0]!.runId}`);
  });

  it("stops a local worker and reports a legacy worker as unchanged with --all", async () => {
    const home = await homeWithRuntimeSwarm("vapi-swarm-detached-mixed-stop-");
    const fake = fakeRuntime();
    const deps = runtimeDependencies(fake.runtime);
    const started = captureIo();
    expect(
      await run(
        ["swarm", "run", "team", "Research", "--lead", "team-lead-1", "--detach", "--json"],
        started.io,
        deps,
      ),
    ).toBe(0);
    const localId = (JSON.parse(onlyLine(started.stdout)) as { runId: string }).runId;
    const legacyId = `run_${"a".repeat(24)}`;
    await writeJsonAtomic(join(home, "runs", `${legacyId}.json`), {
      v: 1,
      runId: legacyId,
      kind: "railway",
      member: { swarm: "team", account: "team-helper-1" },
      run: { mode: "agent" },
      state: "running",
    });

    const captured = captureIo();
    const exitCode = await run(["swarm", "stop", "team", "--all", "--json"], captured.io, deps);

    expect(fake.stop).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ runId: localId }));
    expect(exitCode).toBe(0);
    expect(JSON.parse(onlyLine(captured.stdout))).toMatchObject({
      stopped: [{ runId: localId, state: "stopped" }],
      unchanged: [{ runId: legacyId, state: "ended", detail: LEGACY_RAILWAY_RUN_MESSAGE }],
      failed: [],
    });
  });

  it("returns run_not_found for a registry record owned by another swarm", async () => {
    const home = await homeWithRuntimeSwarm("vapi-swarm-detached-other-");
    const fake = fakeRuntime();
    const runId = "run_999999999999999999999999";
    await writeRunRecord(home, {
      v: 1,
      runId,
      kind: "local",
      member: { swarm: "other", account: "other-lead-1", profile: "other-lead-1" },
      run: { runId, task: "Other task", mode: "lead" },
      handle: {
        runId,
        kind: "local",
        member: { swarm: "other", account: "other-lead-1", profile: "other-lead-1" },
        startedAt: "2026-09-30T08:00:00.000Z",
        ref: "handle:other",
      },
      startedAt: "2026-09-30T08:00:00.000Z",
      state: "running",
    });
    const captured = captureIo();

    expect(
      await run(
        ["swarm", "stop", "team", runId, "--json"],
        captured.io,
        runtimeDependencies(fake.runtime),
      ),
    ).toBe(1);
    expect(JSON.parse(onlyLine(captured.stdout))).toEqual({
      error: `Run ${runId} was not found for swarm team.`,
      exitCode: 1,
      code: "run_not_found",
    });
    expect(fake.stop).not.toHaveBeenCalled();
  });

  it("returns run_not_found for an invalid run id", async () => {
    await homeWithRuntimeSwarm("vapi-swarm-detached-invalid-run-");
    const fake = fakeRuntime();
    const captured = captureIo();

    expect(
      await run(
        ["swarm", "stop", "team", "not-a-run-id", "--json"],
        captured.io,
        runtimeDependencies(fake.runtime),
      ),
    ).toBe(1);
    expect(JSON.parse(onlyLine(captured.stdout))).toEqual({
      error: "Run not-a-run-id was not found for swarm team.",
      exitCode: 1,
      code: "run_not_found",
    });
    expect(fake.stop).not.toHaveBeenCalled();
  });

  it("requires exactly one run id or --all when stopping", async () => {
    await homeWithRuntimeSwarm("vapi-swarm-detached-stop-usage-");
    for (const argv of [
      ["swarm", "stop", "team", "--json"],
      ["swarm", "stop", "team", "run_999999999999999999999999", "--all", "--json"],
    ]) {
      const captured = captureIo();
      expect(await run(argv, captured.io)).toBe(2);
      expect(JSON.parse(onlyLine(captured.stdout))).toMatchObject({ exitCode: 2 });
    }
  });

  it("shows a running detached run in swarm status JSON and human output", async () => {
    await homeWithRuntimeSwarm("vapi-swarm-detached-status-");
    const fake = fakeRuntime();
    const deps = runtimeDependencies(fake.runtime);
    const started = captureIo();
    expect(
      await run(
        ["swarm", "run", "team", "Research", "--lead", "team-lead-1", "--detach", "--json"],
        started.io,
        deps,
      ),
    ).toBe(0);
    const runId = (JSON.parse(onlyLine(started.stdout)) as { runId: string }).runId;

    const json = captureIo();
    expect(await run(["swarm", "status", "team", "--json"], json.io, deps)).toBe(0);
    expect(JSON.parse(onlyLine(json.stdout))).toMatchObject({
      runs: [{ member: "team-lead-1", runId, state: "running" }],
    });

    const human = captureIo();
    expect(await run(["swarm", "status", "team"], human.io, deps)).toBe(0);
    expect(human.stdout.join("\n")).toContain(`  running: ${runId} (lead, since `);
  });
});

describe("swarm ceiling parents", () => {
  it("passes a working swarm parent resolver to CLI pay and agent-run ceiling sweeps", async () => {
    const home = await homeWithStoredSwarm("vapi-swarm-ceiling-");
    const configPath = getVapiPaths(home).config;
    const config = JSON.parse(await readFile(configPath, "utf8")) as Record<string, unknown>;
    config.allowPrivateNetwork = true;
    await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
    const resolved: unknown[] = [];
    const sweep = vi.fn(async (args: SweepAboveCeilingArgs) => {
      resolved.push(await args.resolveParent?.(args.account));
      return { account: args.account, status: "skipped" as const, reason: "below_ceiling" };
    });
    const pay = captureIo();

    expect(
      await run(["pay", "https://127.0.0.1/paid", "--account", "team-lead-1", "--json"], pay.io, {
        ...dependencies(paidFetch()),
        ceiling: { sweepAboveCeiling: sweep },
      }),
    ).toBe(0);
    expect(resolved).toEqual([
      {
        account: "team-treasury",
        address: await walletAddress(home, "team-treasury"),
      },
    ]);

    let ceilingSweep: Parameters<typeof createAgentRunDeps>[0]["ceilingSweep"];
    const createDeps = vi.fn<typeof createAgentRunDeps>((input) => {
      ceilingSweep = input.ceilingSweep;
      return createAgentRunDeps(input);
    });
    const execute = vi.fn<typeof runAgent>(async () => ({
      runId: "run_111111111111111111111111",
      answer: "done",
      stoppedBecause: { type: "stopped", reason: "finished" },
      paidUsd: 0,
      steps: 1,
    }));
    const agent = captureIo();
    sweep.mockClear();
    resolved.length = 0;

    expect(
      await run(["agent", "run", "team-lead-1", "Check the swarm"], agent.io, {
        ...dependencies(),
        ceiling: { sweepAboveCeiling: sweep },
        agent: { createAgentRunDeps: createDeps, runAgent: execute },
      }),
    ).toBe(0);
    if (!ceilingSweep) throw new Error("Missing agent ceiling sweep.");
    await ceilingSweep.run(new AbortController().signal);
    expect(resolved).toEqual([
      {
        account: "team-treasury",
        address: await walletAddress(home, "team-treasury"),
      },
    ]);
    expect(sweep).toHaveBeenCalledOnce();
  });
});

async function initializedHome(prefix: string): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), prefix));
  homes.push(home);
  process.env.VAPI_HOME = home;
  stores.set(home, secretStore());
  expect(await run(["init", "--json"], captureIo().io)).toBe(0);
  return home;
}

function swarmRunResult(overrides: Partial<SwarmRunResult> = {}): SwarmRunResult {
  return {
    runId: "run_swarm_cli_123456789012",
    mode: "lead",
    members: [runMember()],
    drawUsedUsd: 0,
    drawLimitUsd: 2,
    net: [
      {
        member: "team-lead-1",
        balanceUsd: "1.00",
        allocatedInUsd: "0.00",
        sweptOutUsd: "0.00",
        netUsd: "0.00",
      },
    ],
    ...overrides,
  };
}

function runMember(overrides: Partial<SwarmRunMemberResult> = {}): SwarmRunMemberResult {
  return {
    member: "team-lead-1",
    role: "lead",
    runId: "run_swarm_cli_123456789012",
    answer: "Done.",
    stoppedBecause: { reason: "finished" },
    spentUsd: 0,
    budgetUsd: 1,
    status: "finished",
    ...overrides,
  };
}

function onlyLine(lines: string[]): string {
  expect(lines).toHaveLength(1);
  return lines[0]!;
}

function expectNoRunSecrets(text: string): void {
  for (const secret of [
    RECOVERY_PHRASE,
    PRIVATE_KEY,
    PASSPHRASE,
    API_KEY,
    LINK_RESULT.tokens.accessToken,
    START.deviceCode,
    LINK_RESULT.routerKey,
  ]) {
    expect(text).not.toContain(secret);
  }
}

async function linkedSwarm(prefix: string, roles?: string[]): Promise<string> {
  const home = await initializedHome(prefix);
  const captured = captureIo();
  const code = await run(
    [
      "swarm",
      "create",
      "team",
      ...(roles === undefined ? [] : ["--roles", roles.join(",")]),
      "--json",
    ],
    captured.io,
    {
      ...dependencies(),
      agentLink: {
        startDeviceLink: async () => START,
        pollDeviceLink: async () => LINK_RESULT,
      },
    },
  );
  expect(code, [...captured.stdout, ...captured.stderr].join("\n")).toBe(0);
  return home;
}

async function homeWithStoredSwarm(prefix: string): Promise<string> {
  const home = await initializedHome(prefix);
  const store = await WalletStore.open(home, { secrets: stores.get(home)! });
  const treasury = await store.create("team-treasury");
  const member = await store.create("team-lead-1");
  await writeSwarm(home, {
    v: 1,
    name: "team",
    device: "test-device",
    network: BASE_MAINNET_CAIP2,
    createdAt: "2026-09-29T12:00:00.000Z",
    treasury: {
      account: "team-treasury",
      address: treasury.account.address,
      steps: { creating: true, created: true, capped: true, linked: false },
    },
    members: [
      {
        account: "team-lead-1",
        address: member.account.address,
        role: "lead",
        weight: 2,
        targetAtomic: "2000000",
        ceilingAtomic: "10000000",
        steps: {
          creating: true,
          created: true,
          capped: true,
          profiled: true,
          linked: false,
        },
      },
    ],
    policy: {
      strategy: "targets",
      treasuryCaps: { perCallAtomic: "5000000", perDayAtomic: "20000000" },
    },
  });
  await writeAgentProfile(home, {
    version: 1,
    name: "team-lead-1",
    wallet: "team-lead-1",
    model: "router/test",
    instructions: "Lead the team.",
    tools: [],
    verifiedOnly: true,
    approveAboveUsd: 0.5,
    maxSteps: 2,
    paused: false,
    createdAt: "2026-09-29T12:00:00.000Z",
  });
  return home;
}

async function homeWithRuntimeSwarm(prefix: string): Promise<string> {
  const home = await initializedHome(prefix);
  const store = await WalletStore.open(home, { secrets: stores.get(home)! });
  const treasury = await store.create("team-treasury");
  const lead = await store.create("team-lead-1");
  const helper = await store.create("team-helper-1");
  const observer = await store.create("team-observer-1");
  await store.setLink("team-lead-1", runtimeLink("team-lead-1"));
  await store.setLink("team-helper-1", runtimeLink("team-helper-1"));
  await writeSwarm(home, {
    v: 1,
    name: "team",
    device: "test-device",
    network: BASE_MAINNET_CAIP2,
    createdAt: "2026-09-29T12:00:00.000Z",
    treasury: {
      account: "team-treasury",
      address: treasury.account.address,
      steps: { creating: true, created: true, capped: true, linked: false },
    },
    members: [
      runtimeMember("team-lead-1", lead.account.address, "lead", true),
      runtimeMember("team-helper-1", helper.account.address, "helper", true),
      runtimeMember("team-observer-1", observer.account.address, "observer", false),
    ],
    policy: {
      strategy: "targets",
      treasuryCaps: { perCallAtomic: "5000000", perDayAtomic: "20000000" },
    },
  });
  await writeAgentProfile(home, runtimeProfile("team-lead-1", "Lead the team."));
  await writeAgentProfile(home, runtimeProfile("team-helper-1", "Help the team."));
  return home;
}

function runtimeMember(account: string, address: `0x${string}`, role: string, linked: boolean) {
  return {
    account,
    address,
    role,
    weight: 1,
    targetAtomic: "1000000",
    ceilingAtomic: "10000000",
    steps: {
      creating: true,
      created: true,
      capped: true,
      profiled: true,
      linked,
    },
  };
}

function runtimeProfile(name: string, instructions: string) {
  return {
    version: 1 as const,
    name,
    wallet: name,
    model: "router/test",
    instructions,
    tools: [],
    grants: [],
    verifiedOnly: true,
    approveAboveUsd: 0.5,
    maxSteps: 2,
    paused: false,
    createdAt: "2026-09-29T12:00:00.000Z",
  };
}

function runtimeLink(label: string) {
  return {
    apiBase: API_BASE,
    clientId: `agent_${label}`,
    owner: OWNER,
    label,
    scopes: ["mcp:call", "router.use"],
    linkedAt: "2026-09-29T12:00:00.000Z",
  };
}

function fakeRuntime(): {
  runtime: Runtime;
  start: ReturnType<typeof vi.fn<Runtime["start"]>>;
  stop: ReturnType<typeof vi.fn<Runtime["stop"]>>;
  status: ReturnType<typeof vi.fn<Runtime["status"]>>;
  states: Map<string, RuntimeStatus>;
} {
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
  return { runtime: { kind: "local", start, stop, status }, start, stop, status, states };
}

function runtimeDependencies(runtime: Runtime): CliDependencies {
  return {
    ...dependencies(),
    env: {
      VAPI_RECOVERY_PHRASE: RECOVERY_PHRASE,
      VAPI_PRIVATE_KEY: PRIVATE_KEY,
      VAPI_VAULT_PASSWORD: PASSPHRASE,
      VAPI_API_KEY: API_KEY,
      VAPI_ACCESS_TOKEN: LINK_RESULT.tokens.accessToken,
      VAPI_DEVICE_CODE: START.deviceCode,
      VAPI_ROUTER_KEY: LINK_RESULT.routerKey,
    },
    now: () => new Date("2026-09-30T09:00:00.000Z"),
    runtime: (kind) => {
      if (kind !== "local") throw new Error(`Unexpected runtime ${kind}.`);
      return runtime;
    },
  };
}

function movementDependencies(
  transfer: MovementTransfer,
  balanceReader: NonNullable<NonNullable<CliDependencies["swarm"]>["balanceReader"]>,
): CliDependencies {
  let nonceIndex = 0;
  return {
    ...dependencies(),
    swarm: {
      transfer,
      balanceReader,
      randomId: () => "mv_swarm_cli_test_1234",
      randomNonce: () => `0x${(++nonceIndex).toString(16).padStart(64, "0")}` as Hex,
    },
  };
}

function transferResult(
  args: Parameters<MovementTransfer>[0],
  status: "sent" | "unknown",
): TransferResult {
  return {
    status,
    from: args.from,
    to: "0x2222222222222222222222222222222222222222",
    toName: args.to,
    toKind: args.to === "owner" ? "owner" : "account",
    amountUsd: String(args.amountUsd),
    amountAtomic: usdToAtomic(args.amountUsd).toString(),
    network: BASE_MAINNET_CAIP2,
    txHash: status === "sent" ? (`0x${"34".repeat(32)}` as Hex) : null,
    nonce: (args.nonce ?? args.resume)!,
    replayed: false,
  };
}

function dependencies(fetchImpl: typeof fetch = zeroBalanceRpc()): CliDependencies {
  return {
    interactive: false,
    env: {},
    fetchImpl,
    hostname: () => "swarm-test-device",
    status: { timeoutMs: 1_000 },
  };
}

async function run(
  argv: string[],
  io: CliIo,
  deps: CliDependencies = dependencies(),
): Promise<number> {
  const home = process.env.VAPI_HOME;
  if (home === undefined) throw new Error("A swarm test must set VAPI_HOME first.");
  const secrets = deps.secretStore ?? stores.get(home) ?? secretStore();
  stores.set(home, secrets);
  return await runCli(argv, io, { ...deps, secretStore: secrets });
}

function secretStore(): SecretStore {
  const values: Record<string, string> = {};
  return {
    available: true,
    platform: "darwin",
    description: "the test secret store",
    get: async (name) => values[name],
    has: async (name) => values[name] !== undefined,
    set: async (name, value) => {
      values[name] = value;
    },
    remove: async (name) => {
      if (values[name] === undefined) return false;
      delete values[name];
      return true;
    },
  };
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

function swarmToolReply(id: string, name: string, args: Record<string, unknown>): ChatResult {
  return {
    content: null,
    toolCalls: [{ id, name, arguments: JSON.stringify(args) }],
    model: "router/test",
    keyUsed: "stake",
  };
}

function zeroBalanceRpc(): typeof fetch {
  return vi.fn<typeof fetch>(async (_input, init) => {
    const request = JSON.parse(String(init?.body)) as { id: number; method: string };
    return Response.json({
      jsonrpc: "2.0",
      id: request.id,
      result: request.method === "eth_call" ? `0x${"0".repeat(64)}` : "0x0",
    });
  });
}

function paidFetch(): typeof fetch {
  let calls = 0;
  return vi.fn<typeof fetch>(async () => {
    calls += 1;
    if (calls === 1) {
      return Response.json(
        {
          x402Version: 2,
          resource: {
            url: "https://127.0.0.1/paid",
            description: "Fixture endpoint",
            mimeType: "application/json",
          },
          accepts: [
            {
              scheme: "exact",
              network: BASE_MAINNET_CAIP2,
              amount: "2500",
              asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
              payTo: OWNER,
              maxTimeoutSeconds: 60,
              extra: { name: "USD Coin", version: "2" },
            },
          ],
        },
        { status: 402 },
      );
    }
    const settlement = {
      success: true,
      transaction: `0x${"44".repeat(32)}`,
    };
    return Response.json(
      { paid: true },
      {
        headers: {
          "payment-response": Buffer.from(JSON.stringify(settlement), "utf8").toString("base64"),
        },
      },
    );
  });
}

function listingAndBalanceFetch(): typeof fetch {
  return vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname === "/api/call/discovery") {
      return Response.json({
        protocol: "vapi.marketplace.discovery/1",
        items: [
          {
            ref: "premium",
            kind: "api",
            provenance: "self_listed",
            verification: "verified",
            execution: { mode: "direct" },
            card: {
              title: "Premium listing",
              summary: "An expensive test listing.",
              badges: [],
              facts: [{ label: "Price", value: "$0.75" }],
            },
            action: { type: "invoke_api", href: "/call/premium" },
          },
        ],
        nextCursor: null,
        unavailableKinds: [],
        rankingVersion: "marketplace-ranking-v1",
      });
    }
    if (url.pathname === "/api/call/services") {
      return Response.json({
        services: [
          {
            id: "premium",
            name: "Premium listing",
            description: "An expensive test listing.",
            category: "data",
            tier: "verified",
            verification: "verified",
            verified: true,
            wrapped: false,
            price: "$0.75",
            networks: [BASE_MAINNET_CAIP2],
            endpoints: [
              {
                name: "call",
                method: "POST",
                url: "https://premium.example/call",
                price: "$0.75",
                description: "Run the premium listing.",
              },
            ],
          },
        ],
      });
    }
    const body = init?.body ?? (input instanceof Request ? await input.clone().text() : "");
    const request = JSON.parse(String(body)) as { id: number; method: string };
    return Response.json({
      jsonrpc: "2.0",
      id: request.id,
      result: request.method === "eth_call" ? `0x${"0".repeat(64)}` : "0x0",
    });
  });
}

async function walletAddress(home: string, name: string): Promise<string> {
  const address = await (
    await WalletStore.open(home, { secrets: stores.get(home)! })
  ).readAddress(name);
  if (address === undefined) throw new Error(`Missing address for ${name}.`);
  return address;
}
