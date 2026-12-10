import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  WalletStore,
  getDefaultConfig,
  type AgentRouterUsage,
  type SecretStore,
} from "@vapi-network/core";
import { agentSecretAccounts } from "@vapi-network/core/agent-link";
import { type Hex } from "viem";

import { createVapiServer } from "../../server.js";

/**
 * Shared fixture for the `accounts.*` MCP tool tests: a fake link API that
 * answers device-grant, siblings and relay-transfer calls, and a served vault.
 */
export const API_BASE = "https://api.vapinetwork.ai";
export const OTHER_BASE = "https://other.example";
export const NOW = new Date("2026-09-29T12:00:00.000Z").getTime();
export const TEST_PHRASE = "test test test test test test test test test test test junk";
export const DEVICE_CODE = "device-code-that-must-stay-private";
export const ACCESS_TOKEN = "access-token-that-must-stay-private";
export const REFRESH_TOKEN = "refresh-token-that-must-stay-private";
export const TRUSTED_TOKEN = "trusted-account-access-token";
export const OWNER = "0x1111111111111111111111111111111111111111" as const;
export const FALLBACK_KEY =
  "0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef" as Hex;
export const TRANSFER_NONCE = `0x${"ab".repeat(32)}` as Hex;
export const TRANSFER_TX_HASH = `0x${"34".repeat(32)}` as Hex;
const temporaryDirectories: string[] = [];

type RecordedRequest = {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
};

type PollAnswer = "pending" | "success" | "access_denied" | "expired_token";

export class FakeLinkApi {
  readonly requests: RecordedRequest[] = [];
  readonly sleepers: Array<() => void> = [];
  readonly tokenSignals: AbortSignal[] = [];
  autoApproved = false;
  hangToken = false;
  pollAnswer: PollAnswer = "pending";
  expiresIn = 600;
  sleepCalls = 0;
  transferFrom: string | undefined;
  transferSibling: { name: string; address: string } | undefined;
  relayRequests = 0;
  onRequest: ((request: RecordedRequest) => Promise<void> | void) | undefined;

  readonly sleep = async (): Promise<void> => {
    this.sleepCalls += 1;
    await new Promise<void>((resolve) => this.sleepers.push(resolve));
  };

  release(answer: PollAnswer): void {
    this.pollAnswer = answer;
    for (const resolve of this.sleepers.splice(0)) resolve();
  }

  readonly fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input instanceof Request ? input.url : input);
    const headers = Object.fromEntries(
      new Headers(
        init?.headers ?? (input instanceof Request ? input.headers : undefined),
      ).entries(),
    );
    const body =
      init?.body === undefined
        ? input instanceof Request
          ? await input.clone().text()
          : ""
        : String(init.body);
    const request = {
      url,
      method: init?.method ?? (input instanceof Request ? input.method : "GET"),
      headers,
      body,
    };
    this.requests.push(request);
    await this.onRequest?.(request);

    const parsed = new URL(url);
    if (parsed.pathname === "/api/auth/siwe-nonce") {
      return Response.json({ nonce: "n".repeat(32) });
    }
    if (parsed.pathname === "/oauth/device_authorization") {
      return Response.json({
        client_id: "agent_research",
        device_code: DEVICE_CODE,
        user_code: "BCDF-GHJK",
        verification_uri: `${API_BASE}/link`,
        verification_uri_complete: `${API_BASE}/link?code=BCDF-GHJK`,
        expires_in: this.expiresIn,
        interval: 1,
        auto_approved: this.autoApproved,
      });
    }
    if (parsed.pathname === "/oauth/token") {
      if (this.hangToken) {
        const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
        if (signal === undefined) throw new Error("Expected the token request to be abortable.");
        this.tokenSignals.push(signal);
        return await new Promise<Response>((_resolve, reject) => {
          const abort = () => reject(signal.reason);
          if (signal.aborted) abort();
          else signal.addEventListener("abort", abort, { once: true });
        });
      }
      if (this.pollAnswer === "success") {
        return Response.json({
          access_token: ACCESS_TOKEN,
          refresh_token: REFRESH_TOKEN,
          expires_in: 3600,
          scope: "mcp:call router.use",
          owner_wallet: OWNER,
        });
      }
      return Response.json(
        { error: this.pollAnswer === "pending" ? "authorization_pending" : this.pollAnswer },
        { status: 400 },
      );
    }
    if (parsed.pathname === "/api/agents/self") return Response.json({ status: "active" });
    if (parsed.pathname === "/api/agents/self/siblings" && this.transferFrom !== undefined) {
      return Response.json({
        owner: OWNER,
        siblings: [
          transferSibling("main", this.transferFrom, true),
          ...(this.transferSibling === undefined
            ? []
            : [transferSibling(this.transferSibling.name, this.transferSibling.address)]),
        ],
      });
    }
    if (parsed.pathname === "/api/agents/relay-transfer") {
      this.relayRequests += 1;
      const transfer = JSON.parse(request.body) as {
        network: string;
        authorization: { from: string; to: string; value: string };
      };
      return Response.json({
        txHash: TRANSFER_TX_HASH,
        network: transfer.network,
        from: transfer.authorization.from,
        to: transfer.authorization.to,
        value: transfer.authorization.value,
        replayed: false,
      });
    }
    throw new Error(`Unexpected request ${request.method} ${url}`);
  };
}

export async function temporaryHome(prefix = "vapi-mcp-accounts-"): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), prefix));
  temporaryDirectories.push(home);
  return home;
}

type MemorySecretStore = SecretStore & { entries: Map<string, string> };

export function memorySecretStore(): MemorySecretStore {
  const entries = new Map<string, string>();
  return {
    available: true,
    platform: "darwin",
    description: "the test keychain",
    entries,
    get: async (name) => entries.get(name),
    has: async (name) => entries.has(name),
    set: async (name, value) => {
      entries.set(name, value);
    },
    remove: async (name) => entries.delete(name),
  };
}

function routerUsage(): AgentRouterUsage {
  return {
    compute: {
      allowanceUsd: 1,
      spentTodayUsd: 0,
      remainingTodayUsd: 1,
      resetsAt: "2026-09-30T00:00:00.000Z",
      ownerLimitUsd: 1,
      ownerSpentUsd: 0,
    },
    balance: null,
  };
}

export async function servedVault(
  fake: FakeLinkApi,
  overrides: {
    env?: NodeJS.ProcessEnv;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
    scopes?: string[];
    nonce?: Hex;
  } = {},
) {
  const home = await temporaryHome();
  const secrets = memorySecretStore();
  const store = await WalletStore.open(home, { secrets, env: overrides.env ?? {} });
  await store.create("main", "", { phrase: TEST_PHRASE });
  const account = await store.unlock("main", "");
  const server = createServer({
    home,
    store,
    secrets,
    fake,
    account,
    env: overrides.env,
    now: overrides.now,
    sleep: overrides.sleep,
    scopes: overrides.scopes,
    nonce: overrides.nonce,
  });
  return { home, secrets, store, account, server };
}

export function createServer(args: {
  home: string;
  store: WalletStore;
  secrets: SecretStore;
  fake: FakeLinkApi;
  account: Awaited<ReturnType<WalletStore["unlock"]>>;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  scopes?: string[];
  nonce?: Hex;
}) {
  return createVapiServer({
    experimental: true,
    account: args.account,
    config: getDefaultConfig({}),
    store: args.store,
    wallet: "main",
    env: args.env ?? {},
    secretStore: args.secrets,
    fetchImpl: args.fake.fetch as typeof fetch,
    agentLink: { apiBase: API_BASE },
    accounts: {
      hostname: "Test Host",
      configPath: join(args.home, "config.json"),
      now: args.now ?? (() => NOW),
      sleep: args.sleep ?? args.fake.sleep,
      ...(args.scopes === undefined ? {} : { scopes: args.scopes }),
      ...(args.nonce === undefined ? {} : { nonce: args.nonce }),
    },
    status: {
      usdcBalance: async () => 0n,
      routerUsage: async () => routerUsage(),
      linkStatus: async () => "active",
      now: () => new Date(args.now?.() ?? NOW),
    },
  });
}

function transferSibling(name: string, address: string, self = false) {
  return {
    name,
    address,
    device: "test-device",
    status: "active",
    allowance: { routerPerDayUsd: null, perCallUsd: null, perDayUsd: null },
    self,
  };
}

export async function trustMain(
  store: WalletStore,
  secrets: SecretStore,
  apiBase: string,
): Promise<void> {
  await store.setLink("main", {
    apiBase,
    clientId: "agent_main",
    owner: OWNER,
    label: "main",
    scopes: ["mcp:call", "router.use"],
    linkedAt: new Date(NOW).toISOString(),
  });
  await secrets.set(
    agentSecretAccounts("main").tokens,
    JSON.stringify({
      accessToken: TRUSTED_TOKEN,
      refreshToken: "trusted-refresh-token",
      expiresAt: NOW + 3_600_000,
      scopes: ["mcp:call", "router.use"],
    }),
  );
}

/** Removes every home `temporaryHome` created; call it from `afterEach`. */
export async function removeTemporaryHomes(): Promise<void> {
  await Promise.all(
    temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
}
