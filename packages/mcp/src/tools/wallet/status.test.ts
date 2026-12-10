import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  VAPI_CLIENT_VERSION,
  WalletStore,
  getDefaultConfig,
  type AgentRouterUsage,
  type SecretStore,
} from "@vapi-network/core";
import { agentSecretAccounts } from "@vapi-network/core/agent-link";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

import { createVapiServer, type VapiServerOptions } from "../../server.js";

const NOW = new Date("2026-09-28T12:00:00.000Z");
const OWNER = "0xf699000000000000000000000000000000000b09c" as const;
const PRIVATE_KEY = "0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef" as Hex;
const TOKEN = "access-token-that-must-stay-private";
const NO_STORE_MESSAGE =
  "No wallet store is available on this machine, so there is no status to read. Run vapi setup.";
const temporaryDirectories: string[] = [];
const secretStores = new Map<string, SecretStore>();

afterEach(async () => {
  const directories = temporaryDirectories.splice(0);
  for (const directory of directories) secretStores.delete(directory);
  await Promise.all(
    directories.map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

function memoryStore(): SecretStore {
  const entries = new Map<string, string>();
  return {
    available: true,
    platform: "darwin",
    description: "the macOS Keychain",
    async get(name) {
      return entries.get(name);
    },
    async has(name) {
      return entries.has(name);
    },
    async set(name, value) {
      entries.set(name, value);
    },
    async remove(name) {
      return entries.delete(name);
    },
  };
}

function secretsFor(home: string): SecretStore {
  const existing = secretStores.get(home);
  if (existing !== undefined) return existing;
  const created = memoryStore();
  secretStores.set(home, created);
  return created;
}

async function makeHome(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "vapi-mcp-status-"));
  temporaryDirectories.push(directory);
  return directory;
}

function usage(spentTodayUsd: number, allowanceUsd: number): AgentRouterUsage {
  return {
    compute: {
      allowanceUsd,
      spentTodayUsd,
      remainingTodayUsd: allowanceUsd - spentTodayUsd,
      resetsAt: "2026-09-29T00:00:00.000Z",
      ownerLimitUsd: allowanceUsd,
      ownerSpentUsd: spentTodayUsd,
    },
    balance: null,
  };
}

function linkedAccount() {
  return {
    owner: OWNER,
    apiBase: "https://api.vapinetwork.ai",
    clientId: "status-test",
    label: "Status test",
    scopes: ["router:use"],
    linkedAt: NOW.toISOString(),
  };
}

function nextLine(command: string, description: string): string {
  return `${command.padEnd(37)}  ${description}`;
}

async function statusFixture(overrides: VapiServerOptions["status"] = {}) {
  const home = await makeHome();
  const secrets = secretsFor(home);
  const store = await WalletStore.open(home, { secrets, now: () => NOW });
  await store.create("main", "");
  await store.setSpendCaps("main", { perCallAtomic: "50000", perDayAtomic: "1000000" });
  await store.setLink("main", linkedAccount());
  const address = (await store.list())[0]?.address;
  expect(address).toBeDefined();
  const server = createVapiServer({
    account: await store.unlock("main", ""),
    config: getDefaultConfig({}),
    store,
    wallet: "main",
    env: {},
    secretStore: secrets,
    fetchImpl: () => Promise.reject(new Error("The status test makes no network call.")),
    agentLink: { apiBase: "https://api.vapinetwork.ai" },
    status: {
      usdcBalance: async () => 980000n,
      routerUsage: async () => usage(0.01, 1),
      linkStatus: async () => "active",
      now: () => NOW,
      ...overrides,
    },
  });
  const account = {
    name: "main",
    default: true,
    address: address!,
    usdc: "0.98",
    routerTodayUsd: "0.01",
    routerAllowanceUsd: "1.00",
    caps: { perCallUsd: "0.05", perDayUsd: "1.00", ceilingUsd: "5" },
    link: "active",
  };
  const report = {
    version: VAPI_CLIENT_VERSION,
    home,
    registry: "https://api.vapinetwork.ai",
    owner: {
      address: OWNER,
      linked: true,
      console: "https://api.vapinetwork.ai/agents",
    },
    vault: {
      exists: true,
      unlocked: true,
      store: "macOS Keychain",
      protected: false,
    },
    accounts: [account],
    unfinishedMovements: [],
    next: [
      nextLine("vapi pay <ref> --max 0.02", "pay an API from main"),
      nextLine('vapi router chat --model <id> "hello"', "talk to a model on main's allowance"),
      nextLine("vapi accounts add <name>", "add an account"),
    ],
  };
  return { server, home, store, secrets, account, report };
}

describe("status tools", () => {
  it("keeps the shared wallet status reader on public, inward imports", async () => {
    const source = await readFile(new URL("./status.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(
      /["'](?:@vapi-network\/(?:cli(?:\/|["'])|core\/(?:api-key|secrets))|[^"']*\/(?:cli\/|core\/src\/))/u,
    );
  });

  it("vapi.status returns the status report", async () => {
    const { server, report } = await statusFixture();

    const result = await server.callTool({ name: "vapi.status" });

    expect(result.structuredContent).toEqual(report);
    expect(result.content).toEqual([
      { type: "text", text: JSON.stringify(result.structuredContent, null, 2) },
    ]);
    await server.close();
  });

  it("vapi.accounts returns only the accounts array", async () => {
    const { server, account } = await statusFixture();

    const result = await server.callTool({ name: "vapi.accounts" });

    expect(result.structuredContent).toEqual({ accounts: [account] });
    expect(result.content).toEqual([
      { type: "text", text: JSON.stringify(result.structuredContent, null, 2) },
    ]);
    await server.close();
  });

  it("reports the active wallet with the same Base balance as vapi.status", async () => {
    const balance = vi.fn(async () => 980000n);
    const routerUsage = vi.fn();
    const { server, account } = await statusFixture({ usdcBalance: balance, routerUsage });
    try {
      const result = await server.callTool({ name: "wallet.status" });
      expect(result.structuredContent).toEqual({
        name: "main",
        address: account.address,
        linked: true,
        owner: OWNER,
        balanceUsdc: account.usdc,
      });
      expect(balance).toHaveBeenCalledOnce();
      expect(routerUsage).not.toHaveBeenCalled();
      const status = await server.callTool({ name: "vapi.status" });
      expect(status.structuredContent).toMatchObject({ accounts: [{ usdc: account.usdc }] });
    } finally {
      await server.close();
    }
  });

  it("tracks wallet.use and never borrows the default wallet's owner", async () => {
    const linkStatus = vi.fn(async () => "active" as const);
    const { server, store } = await statusFixture({ linkStatus });
    try {
      const researcher = await store.create("researcher", "");
      await server.callTool({ name: "wallet.use", arguments: { name: "researcher" } });
      const result = await server.callTool({ name: "wallet.status" });
      expect(result.structuredContent).toEqual({
        name: "researcher",
        address: researcher.account.address,
        linked: false,
        owner: null,
        balanceUsdc: "0.98",
      });
      expect(store.defaultName).toBe("main");
      expect(linkStatus).not.toHaveBeenCalled();
    } finally {
      await server.close();
    }
  });

  it("reports a revoked link as unlinked and omits an unavailable balance", async () => {
    const { server, account } = await statusFixture({
      linkStatus: async () => "revoked",
      usdcBalance: async () => {
        throw new Error("RPC unavailable");
      },
    });
    try {
      const [wallet, status] = await Promise.all([
        server.callTool({ name: "wallet.status" }),
        server.callTool({ name: "vapi.status" }),
      ]);
      expect(status.structuredContent).toMatchObject({ accounts: [{ link: "revoked" }] });
      expect(wallet.structuredContent).toEqual({
        name: "main",
        address: account.address,
        linked: false,
        owner: null,
      });
    } finally {
      await server.close();
    }
  });

  it("omits the balance and aborts an unresponsive Base RPC at the status deadline", async () => {
    const usdcBalance = vi.fn(
      (_address: string, _signal?: AbortSignal) => new Promise<bigint>(() => {}),
    );
    const { server, account } = await statusFixture({ usdcBalance, timeoutMs: 20 });
    try {
      const result = await server.callTool({ name: "wallet.status" });
      expect(result.structuredContent).toEqual({
        name: "main",
        address: account.address,
        linked: true,
        owner: OWNER,
      });
      expect(usdcBalance.mock.calls[0]?.[1]?.aborted).toBe(true);
    } finally {
      await server.close();
    }
  });

  it("does not return the old owner if the wallet is unlinked during the read", async () => {
    const linkStatus = vi.fn(async () => "active" as const);
    const { server, account, store } = await statusFixture({ linkStatus });
    linkStatus.mockImplementation(async () => {
      await store.clearLink("main");
      return "active";
    });
    try {
      const result = await server.callTool({ name: "wallet.status" });
      expect(result.structuredContent).toEqual({
        name: "main",
        address: account.address,
        linked: false,
        owner: null,
        balanceUsdc: "0.98",
      });
    } finally {
      await server.close();
    }
  });

  it("directs a wallet-less session to setup without creating a vault", async () => {
    const home = await makeHome();
    const store = await WalletStore.open(home, { secrets: secretsFor(home) });
    const fetchImpl = vi.fn<typeof fetch>();
    const server = createVapiServer({ store, fetchImpl });
    try {
      expect(await server.callTool({ name: "wallet.status" })).toEqual({
        isError: true,
        content: [{ type: "text", text: NO_STORE_MESSAGE }],
      });
      expect(store.names()).toEqual([]);
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally {
      await server.close();
    }
  });

  it("reloads accounts added after the server starts", async () => {
    const { server, home, secrets } = await statusFixture();
    const writer = await WalletStore.open(home, { secrets, env: {}, now: () => NOW });
    await writer.create("researcher", "");

    const status = await server.callTool({ name: "vapi.status" });

    expect(status.structuredContent).toMatchObject({
      accounts: [{ name: "main" }, { name: "researcher" }],
    });

    await writer.create("analyst", "");

    const accounts = await server.callTool({ name: "vapi.accounts" });

    expect(accounts.structuredContent).toMatchObject({
      accounts: [{ name: "main" }, { name: "researcher" }, { name: "analyst" }],
    });
    await server.close();
  });

  it("keeps credentials out of every status response", async () => {
    const { server, secrets } = await statusFixture();
    await secrets.set(agentSecretAccounts("main").tokens, TOKEN);

    const results = await Promise.all([
      server.callTool({ name: "vapi.status" }),
      server.callTool({ name: "vapi.accounts" }),
      server.callTool({ name: "wallet.status" }),
    ]);

    for (const result of results) {
      const serialized = JSON.stringify(result);
      expect(serialized).not.toMatch(/0x[0-9a-fA-F]{64}/u);
      expect(serialized).not.toMatch(/\b(?:[a-z]+ ){11}[a-z]+\b/u);
      expect(serialized).not.toMatch(/bearer\s+\S+/iu);
      expect(serialized).not.toContain(TOKEN);
    }
    await server.close();
  });

  it("lets a rotating refresh finish after the wallet status deadline", async () => {
    const { server: fixtureServer, store, secrets } = await statusFixture();
    await fixtureServer.close();
    const tokens = agentSecretAccounts("main").tokens;
    await secrets.set(
      tokens,
      JSON.stringify({
        accessToken: "expired-access-token",
        refreshToken: "old-refresh-token",
        expiresAt: 1,
        scopes: [],
      }),
    );
    let releaseRefresh!: (response: Response) => void;
    const refreshResponse = new Promise<Response>((resolve) => {
      releaseRefresh = resolve;
    });
    let refreshSignal: AbortSignal | null | undefined;
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      if (new URL(String(input)).pathname !== "/oauth/token") throw new Error("Unexpected request");
      refreshSignal = init?.signal;
      return await refreshResponse;
    });
    const server = createVapiServer({
      account: await store.unlock("main", ""),
      store,
      secretStore: secrets,
      config: getDefaultConfig({}),
      status: { timeoutMs: 100, usdcBalance: async () => 0n },
      fetchImpl,
    });
    try {
      const result = await server.callTool({ name: "wallet.status" });
      expect(result.structuredContent).toMatchObject({ linked: true, owner: OWNER });
      expect(fetchImpl).toHaveBeenCalledOnce();
      expect(refreshSignal?.aborted).not.toBe(true);
    } finally {
      releaseRefresh(
        Response.json({
          access_token: "new-access-token",
          refresh_token: "rotated-refresh-token",
          expires_in: 600,
        }),
      );
      await vi.waitFor(async () => {
        expect(JSON.parse((await secrets.get(tokens))!)).toMatchObject({
          refreshToken: "rotated-refresh-token",
        });
      });
      await server.close();
    }
  });

  it("reports a supplied wallet without a wallet store", async () => {
    const account = privateKeyToAccount(PRIVATE_KEY);
    const server = createVapiServer({
      account,
      wallet: "external",
      status: { usdcBalance: async () => 250000n },
      config: getDefaultConfig({}),
      fetchImpl: () => Promise.reject(new Error("The status test makes no network call.")),
    });

    for (const name of ["vapi.status", "vapi.accounts"]) {
      await expect(server.callTool({ name })).resolves.toEqual({
        isError: true,
        content: [{ type: "text", text: NO_STORE_MESSAGE }],
      });
    }
    const result = await server.callTool({ name: "wallet.status" });
    expect(result.structuredContent).toEqual({
      name: "external",
      address: account.address,
      linked: false,
      owner: null,
      balanceUsdc: "0.25",
    });
    await server.close();
  });

  it("reports a missing vault as the setup line", async () => {
    const home = await makeHome();
    const secrets = secretsFor(home);
    const store = await WalletStore.open(home, { secrets, now: () => NOW });
    const server = createVapiServer({
      account: privateKeyToAccount(PRIVATE_KEY),
      config: getDefaultConfig({}),
      store,
      env: {},
      secretStore: secrets,
      fetchImpl: () => Promise.reject(new Error("The status test makes no network call.")),
      agentLink: { apiBase: "https://api.vapinetwork.ai" },
      status: { now: () => NOW },
    });

    const result = await server.callTool({ name: "vapi.status" });

    expect(result.structuredContent).toMatchObject({
      home,
      vault: { exists: false },
      accounts: [],
      next: [nextLine("vapi setup", "create your vault and link your first account")],
    });
    await server.close();
  });
});
