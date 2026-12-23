import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as core from "@vapi-network/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getAddress } from "viem";

import { runCli, type CliDependencies, type CliIo } from "../../cli.js";
import * as context from "../../cli-context.js";

const OWNER = getAddress("0xabcdef0123456789abcdef0123456789abcdef01");
const OTHER = "0xabcdef0123456789abcdef0123456789abcdef02";
const NETWORK = core.BASE_MAINNET_CAIP2;
const NOW = new Date("2026-09-29T12:00:00.000Z");
const OWNER_SWEEP =
  "Run vapi sweep without an address to return the balance to your owner's wallet from any session.";

const agent = {
  name: "agent with a terminal",
  env: { CLAUDECODE: "1" },
  stdinIsTTY: true,
  reason: "CLAUDECODE is set, so this is an agent session.",
};
const piped = {
  name: "non-terminal stdin",
  env: {},
  stdinIsTTY: false,
  reason: "Standard input is not a terminal.",
};
const homes: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
});

describe.each(["usdc", "eth"] as const)("vapi sweep %s", (asset) => {
  describe.each([agent, piped])("from $name", ({ env, stdinIsTTY, reason }) => {
    it.each([false, true])(
      "refuses a non-owner before config, lock or unlock (json=%s)",
      async (json) => {
        const { io, stdout, stderr, deps } = await fixture();
        const readConfig = vi.spyOn(context, "readConfig");
        const lock = vi.spyOn(core, "withAccountMovementLock");
        const unlock = vi.spyOn(core.WalletStore.prototype, "unlock");
        const args = sweepArgs(asset, OTHER);

        const exit = await runCli([...args, ...(json ? ["--json"] : [])], io, {
          ...deps,
          env,
          stdinIsTTY,
        });

        expect.soft(exit).toBe(2);
        expect.soft(readConfig).not.toHaveBeenCalled();
        expect.soft(lock).not.toHaveBeenCalled();
        expect.soft(unlock).not.toHaveBeenCalled();
        expect.soft(deps.sweepBack).not.toHaveBeenCalled();
        expect.soft(deps.sweepNativeEth).not.toHaveBeenCalled();
        expect(deps.fetchImpl).not.toHaveBeenCalled();
        const message = json ? JSON.parse(stdout[0] ?? "{}").error : stderr[0];
        expect(message).toEqual(
          expect.stringContaining("Sweeping to a destination other than the linked owner"),
        );
        expect(message).toContain("No money moved.");
        expect(message).toContain(reason);
        expect(message).toContain(`Run it yourself in a terminal: vapi ${args.join(" ")}`);
        expect(message).toContain(OWNER_SWEEP);
        expect(stdout).toEqual(json ? [JSON.stringify({ error: message, exitCode: 2 })] : []);
        expect(stderr).toEqual(json ? [] : [message]);
      },
    );

    it.each([
      ["implicit owner", undefined],
      ["checksummed owner", OWNER],
      ["lower-case owner", OWNER.toLowerCase()],
    ])("sweeps to the %s using the stored address and owner output", async (_label, address) => {
      const { io, stdout, stderr, deps } = await fixture();
      expect(await runCli(sweepArgs(asset, address), io, { ...deps, env, stdinIsTTY })).toBe(0);
      const [sweep, otherSweep] =
        asset === "eth"
          ? [deps.sweepNativeEth, deps.sweepBack]
          : [deps.sweepBack, deps.sweepNativeEth];
      expect(sweep).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ destination: OWNER, network: NETWORK }),
      );
      expect(otherSweep).not.toHaveBeenCalled();
      expect(stdout.join("\n")).toContain(
        asset === "eth" ? `ETH to ${OWNER}` : `to your owner wallet ${OWNER}`,
      );
      expect(stderr).toEqual([]);
    });
  });

  it("sweeps to a person's explicit non-owner without prompting", async () => {
    const { io, stdout, stderr, deps } = await fixture();
    expect(await runCli(sweepArgs(asset, OTHER), io, { ...deps, env: {}, stdinIsTTY: true })).toBe(
      0,
    );
    const sweep = asset === "eth" ? deps.sweepNativeEth : deps.sweepBack;
    expect(sweep).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ destination: OTHER }));
    expect(deps.prompts.secret).not.toHaveBeenCalled();
    expect(deps.prompts.line).not.toHaveBeenCalled();
    expect(stdout.join("\n")).not.toContain("owner wallet");
    expect(stderr).toEqual([]);
  });

  it("refuses an unlinked agent without suggesting an owner sweep or send", async () => {
    const { io, stdout, stderr, deps } = await fixture({ linked: false });
    expect(
      await runCli(sweepArgs(asset, OTHER), io, {
        ...deps,
        env: agent.env,
        stdinIsTTY: agent.stdinIsTTY,
      }),
    ).toBe(2);
    expect(deps.sweepBack).not.toHaveBeenCalled();
    expect(deps.sweepNativeEth).not.toHaveBeenCalled();
    expect(stdout).toEqual([]);
    const message = stderr.join("\n");
    expect(message).toContain(agent.reason);
    expect(message).toContain(
      `Run it yourself in a terminal: vapi ${sweepArgs(asset, OTHER).join(" ")}`,
    );
    expect(message).not.toMatch(/without an address|any session|vapi send/u);
  });

  it.each([undefined, OTHER] as const)(
    "refuses the former owner after the link changes to %s",
    async (owner) => {
      const { io, stderr, deps, store } = await fixture();
      const unlock = vi.spyOn(core.WalletStore.prototype, "unlock");
      changeWalletBeforeMovementLock(async () => {
        if (owner === undefined) {
          await store.clearLink("research");
        } else {
          await store.setLink("research", {
            ...store.resolve({ name: "research" }).entry.link!,
            owner,
          });
        }
      });

      const exit = await runCli(sweepArgs(asset, OWNER), io, {
        ...deps,
        env: agent.env,
        stdinIsTTY: true,
      });

      expect.soft(exit).toBe(2);
      expect.soft(unlock).not.toHaveBeenCalled();
      expect.soft(deps.sweepBack).not.toHaveBeenCalled();
      expect.soft(deps.sweepNativeEth).not.toHaveBeenCalled();
      expect(deps.fetchImpl).not.toHaveBeenCalled();
      expect(stderr[0]).toContain("No money moved.");
      expect(stderr[0]).toContain(agent.reason);
      if (owner === undefined) expect(stderr[0]).not.toContain(OWNER_SWEEP);
      else expect(stderr[0]).toContain(OWNER_SWEEP);
    },
  );

  it("sweeps to the current linked owner when no address is given", async () => {
    const { io, deps, store } = await fixture();
    changeWalletBeforeMovementLock(async () => {
      await store.setLink("research", {
        ...store.resolve({ name: "research" }).entry.link!,
        owner: OTHER,
      });
    });

    expect(await runCli(sweepArgs(asset), io, { ...deps, env: agent.env, stdinIsTTY: true })).toBe(
      0,
    );
    const sweep = asset === "eth" ? deps.sweepNativeEth : deps.sweepBack;
    expect(sweep).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ destination: OTHER }));
  });
});

it("refuses to unlock a replacement account with the same name", async () => {
  const { io, stderr, deps, store } = await fixture();
  const unlock = vi.spyOn(core.WalletStore.prototype, "unlock");
  changeWalletBeforeMovementLock(async () => {
    await store.remove("research", { allowDefault: true, force: true });
    await store.create("research");
  });

  const exit = await runCli(sweepArgs("usdc", OTHER), io, { ...deps, env: {}, stdinIsTTY: true });

  expect.soft(exit).toBe(2);
  expect.soft(unlock).not.toHaveBeenCalled();
  expect.soft(deps.sweepBack).not.toHaveBeenCalled();
  expect(stderr[0]).toContain("Account research changed before the sweep. No money moved.");
});

it("pins the environment-selected account in the terminal retry", async () => {
  const { io, stderr, deps, store } = await fixture();
  await store.create("main");
  await store.setDefault("main");
  const args = sweepArgs("eth", OTHER);

  expect(
    await runCli(args.slice(0, -2), io, {
      ...deps,
      env: { ...agent.env, VAPI_WALLET: "research" },
      stdinIsTTY: true,
    }),
  ).toBe(2);
  expect(stderr[0]?.split("\n")[1]).toBe(`Run it yourself in a terminal: vapi ${args.join(" ")}`);
});

it("refuses before reading a device key or repairing a home with pending wallet migration", async () => {
  const { home, io, deps } = await fixture();
  const registryPath = join(home, "wallets.json");
  const registry = await readFile(registryPath, "utf8");
  const wallets = join(home, "wallets");
  await mkdir(wallets, { recursive: true });
  await writeFile(join(wallets, "legacy.json"), "{}");
  const readSecret = vi.spyOn(deps.secretStore, "get");

  const exit = await runCli(sweepArgs("usdc", OTHER), io, { ...deps, env: {}, stdinIsTTY: false });

  expect.soft(exit).toBe(2);
  expect(readSecret).not.toHaveBeenCalled();
  expect(await readFile(registryPath, "utf8")).toBe(registry);
});

it("uses the shared marker list and refuses a non-EVM address even when stdin is a terminal", async () => {
  const { io, stderr, deps } = await fixture();
  expect(
    await runCli(
      ["sweep", "11111111111111111111111111111111", "--network", NETWORK, "--account", "research"],
      io,
      {
        ...deps,
        env: { CI: "true" },
        stdinIsTTY: true,
      },
    ),
  ).toBe(2);
  expect(deps.sweepBack).not.toHaveBeenCalled();
  expect(stderr[0]).toContain("CI is set, so this is an agent session.");
});

function sweepArgs(asset: "usdc" | "eth", address?: string): string[] {
  return [
    "sweep",
    ...(address === undefined ? [] : [address]),
    "--asset",
    asset,
    "--network",
    NETWORK,
    "--account",
    "research",
  ];
}

function changeWalletBeforeMovementLock(change: () => Promise<void>): void {
  const lock = core.withAccountMovementLock;
  vi.spyOn(core, "withAccountMovementLock").mockImplementationOnce(async (...args) => {
    await change();
    return await lock(...args);
  });
}

async function fixture({ linked = true } = {}) {
  const home = await mkdtemp(join(tmpdir(), "vapi-cli-sweep-"));
  homes.push(home);
  vi.stubEnv("VAPI_HOME", home);
  await core.writeJsonAtomic(core.getVapiPaths(home).config, core.getDefaultConfig({}));
  const entries = new Map<string, string>();
  const secretStore: core.SecretStore = {
    available: true,
    platform: "darwin",
    description: "test secret store",
    get: async (name) => entries.get(name),
    has: async (name) => entries.has(name),
    set: async (name, value) => {
      entries.set(name, value);
    },
    remove: async (name) => entries.delete(name),
  };
  const store = await core.WalletStore.open(home, {
    secrets: secretStore,
    env: {},
    now: () => NOW,
  });
  await store.create("research", {
    phrase: "test test test test test test test test test test test junk",
  });
  if (linked) {
    await store.setLink("research", {
      apiBase: "https://api.vapinetwork.ai",
      clientId: "agent_research",
      owner: OWNER,
      label: "research",
      scopes: [],
      linkedAt: NOW.toISOString(),
    });
  }
  const stdout: string[] = [];
  const stderr: string[] = [];
  const io: CliIo = {
    stdout: (message) => stdout.push(message),
    stderr: (message) => stderr.push(message),
  };
  const unexpected = () => {
    throw new Error("Unexpected request or prompt");
  };
  const deps = {
    secretStore,
    fetchImpl: vi.fn<typeof fetch>(unexpected),
    prompts: { secret: vi.fn(unexpected), line: vi.fn(unexpected) },
    sweepBack: successfulSweep(),
    sweepNativeEth: successfulSweep(),
  } satisfies CliDependencies;
  return { home, io, stdout, stderr, deps, store };
}

function successfulSweep() {
  return vi.fn<NonNullable<CliDependencies["sweepBack"]>>(async ({ network }) => ({
    network,
    amountAtomic: "1000000",
    transaction: "0x1234",
  }));
}
