import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { WalletStore, getDefaultConfig, type SecretStore } from "@vapi-network/core";
import { agentSecretAccounts } from "@vapi-network/core/agent-link";
import {
  STAKE_AGENT_LINK_REQUIRED_MESSAGE,
  STAKE_URL,
  type ownerStake,
} from "@vapi-network/core/router-client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createVapiServer } from "../../server.js";
import { stakeStatusTool } from "./stake.js";

const API_BASE = "https://console.example.test";
const OWNER = "0x2222222222222222222222222222222222222222";
const ACCESS_TOKEN = "test-access-token";
const STAKE_RESPONSE = {
  owner: OWNER,
  epoch: 42,
  stake: "1500000000000000000",
  computeTodayUsd: 2.5,
  stakeUrl: "https://untrusted.example/stake",
};
const STATUS = {
  owner: OWNER,
  stake: "1500000000000000000",
  stakeFormatted: "1.5",
  computeTodayUsd: 2.5,
  stakeUrl: STAKE_URL,
};
const homes: string[] = [];

afterEach(async () => {
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
});

describe("stake.status", () => {
  it.each([false, true])(
    "uses one authenticated GET for stake status with forbidden=%s",
    async (forbidden) => {
      const { store, secretStore, ...options } = await serverOptions();
      const scopes = ["mcp:call", "router.use"];
      await store.setLink("main", {
        apiBase: API_BASE,
        clientId: "agent_main",
        owner: OWNER,
        label: "main",
        scopes,
        linkedAt: "2026-11-06T00:00:00.000Z",
        routerBaseUrl: "https://router.example",
      });
      await secretStore.set(
        agentSecretAccounts("main").tokens,
        JSON.stringify({
          accessToken: ACCESS_TOKEN,
          refreshToken: "test-refresh-token",
          expiresAt: Number.MAX_SAFE_INTEGER,
          scopes,
        }),
      );
      const fetchImpl = vi.fn<typeof fetch>(async (input) => {
        if (String(input) !== `${API_BASE}/api/agents/self/stake`) {
          throw new Error(`Unexpected test URL ${String(input)}`);
        }
        return forbidden
          ? Response.json({ error: "forbidden" }, { status: 403 })
          : Response.json(STAKE_RESPONSE);
      });
      const server = createVapiServer({ ...options, store, secretStore, fetchImpl });
      try {
        const result = await server.callTool({ name: "stake.status", arguments: {} });
        if (forbidden) {
          expect(result).toEqual({
            isError: true,
            content: [{ type: "text", text: STAKE_AGENT_LINK_REQUIRED_MESSAGE }],
          });
        } else {
          expect(result.isError, JSON.stringify(result)).not.toBe(true);
          expect(result.structuredContent).toEqual(STATUS);
          expect(stakeStatusTool.outputSchema.parse(result.structuredContent)).toEqual(
            result.structuredContent,
          );
          expect(result.content).toEqual([{ type: "text", text: JSON.stringify(STATUS, null, 2) }]);
        }
        expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(
          `${API_BASE}/api/agents/self/stake`,
          expect.objectContaining({ method: "GET" }),
        );
        expect(new Headers(fetchImpl.mock.calls[0]?.[1]?.headers).get("authorization")).toBe(
          `Bearer ${ACCESS_TOKEN}`,
        );
      } finally {
        await server.close();
      }
    },
  );

  it("returns the Router sign-in hint for an unlinked wallet without fetching", async () => {
    const options = await serverOptions();
    const server = createVapiServer(options);
    try {
      const stake = await server.callTool({ name: "stake.status", arguments: {} });
      const usage = await server.callTool({ name: "router.usage", arguments: {} });
      expect(stake.isError).toBe(true);
      expect(usage.isError).toBe(true);
      expect(stake.content[0]?.text).toContain("Run vapi login");
      expect(stake.content).toEqual(usage.content);
      expect(options.fetchImpl).not.toHaveBeenCalled();
    } finally {
      await server.close();
    }
  });

  it("resolves a named wallet created after startup and drops extra override fields", async () => {
    const options = await serverOptions();
    const read = vi.fn<typeof ownerStake>(async () => ({
      ...STAKE_RESPONSE,
      hidden: "private override data",
    }));
    const server = createVapiServer({ ...options, router: { ownerStake: read } });
    try {
      const terminal = await WalletStore.open(options.store.home, { secrets: options.secretStore });
      await terminal.create("work");

      const result = await server.callTool({
        name: "stake.status",
        arguments: { wallet: "work" },
      });
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      expect(result.structuredContent).toEqual(STATUS);
      expect(read).toHaveBeenCalledExactlyOnceWith({
        secrets: options.secretStore,
        wallets: options.store,
        wallet: "work",
        fetchImpl: options.fetchImpl,
      });
    } finally {
      await server.close();
    }
  });

  it("returns the Router wallet-store error when the store is empty", async () => {
    const options = await serverOptions();
    const store = await WalletStore.open(join(options.store.home, "empty"), {
      secrets: options.secretStore,
    });
    const server = createVapiServer({ ...options, store });
    try {
      const stake = await server.callTool({ name: "stake.status", arguments: {} });
      const usage = await server.callTool({ name: "router.usage", arguments: {} });
      expect(stake).toEqual(usage);
      expect(stake).toEqual({
        isError: true,
        content: [
          {
            type: "text",
            text: "No wallet store is available, so no linked wallet can be selected.",
          },
        ],
      });
      expect(options.fetchImpl).not.toHaveBeenCalled();
    } finally {
      await server.close();
    }
  });

  it("lists Stake as a read-only tool with the website URL", async () => {
    const server = createVapiServer(await serverOptions());
    try {
      const { tools } = await server.listTools();
      expect(tools.find(({ name }) => name === "stake.status")).toMatchObject({
        annotations: { readOnlyHint: true },
        description: expect.stringContaining(STAKE_URL),
      });
    } finally {
      await server.close();
    }
  });
});

async function serverOptions() {
  const home = await mkdtemp(join(tmpdir(), "vapi-mcp-stake-"));
  homes.push(home);
  const secretStore = memoryStore();
  const store = await WalletStore.open(home, { secrets: secretStore });
  const { account } = await store.create("main", {
    phrase: "test test test test test test test test test test test junk",
  });
  const config = getDefaultConfig({});
  config.allowPrivateNetwork = true;
  const fetchImpl = vi.fn<typeof fetch>(async () => {
    throw new Error("Unexpected stake test request");
  });
  return { account, config, store, secretStore, env: {}, fetchImpl };
}

function memoryStore(): SecretStore {
  const entries = new Map<string, string>();
  return {
    available: true,
    platform: "darwin",
    description: "the macOS Keychain",
    get: async (name) => entries.get(name),
    has: async (name) => entries.has(name),
    set: async (name, value) => {
      entries.set(name, value);
    },
    remove: async (name) => entries.delete(name),
  };
}
