import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import { getAddress, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

import { fundedRpc } from "../../test/fixtures/funded-rpc.js";
import {
  AGENT_LINK_REVOKED_MESSAGE,
  agentSecretAccounts,
  forgetAgentLink,
  saveAgentLink,
  withCredentialPublishLock,
  type AgentTokens,
} from "../account/agent-link.js";
import { readAuditLog } from "../audit.js";
import { drainCeilingSweeps } from "../pay/ceiling.js";
import { DEFAULT_SPEND_CAPS, getDefaultConfig } from "../config.js";
import { createPublicFetch, type LookupFn } from "../pay/net-guard.js";
import { NETWORKS } from "../pay/networks.js";
import {
  __setReceiptTestHooks,
  appendReceipt,
  readReceipts,
  type Receipt,
} from "../pay/receipts.js";
import { createRunBudget, type RunBudget } from "../pay/run-budget.js";
import {
  DEFAULT_ROUTER_BASE_URL,
  ROUTER_BALANCE_TRIED_PREFIX,
  ROUTER_KEY_REVOKED_MESSAGE,
  ROUTER_NO_COMPUTE_MESSAGE,
  STAKE_URL,
  RouterClientError,
  buyRouterBalance,
  ensureRouterPurchaseReceipt,
  listRouterModels,
  ownerStake,
  rotateRouterKey,
  routerChat,
  routerCredentials,
  routerUsage,
  routerPurchaseView,
  stakeStatus,
  type RouterClientDeps,
} from "./router-client.js";
import type { SecretStore } from "../wallet/secret-store.js";
import { SpendCapExceededError } from "../pay/spend-cap-exceeded.js";
import { readSpendLedger } from "../pay/spend-policy.js";
import { BASE_MAINNET_CAIP2 } from "../pay/x402-networks.js";
import { WalletStore, type AgentLink } from "../wallet/wallet-store.js";
import { purchaseTransport } from "./router-purchase.fixture.js";

const API_BASE = "https://console.example";
const ROUTER_BASE = "https://router.example/gateway/";
const ACCESS_TOKEN = "test-agent-access-token";
const ROUTER_KEY = "sk-test-router-key";
const BALANCE_KEY = "sk-test-router-balance-key";
const OWNER = "0x1111111111111111111111111111111111111111" as const;
const RESET_AT = "2026-09-24T00:00:00.000Z";
const NOW = new Date("2026-09-23T10:00:00.000Z");
const PRIVATE_KEY = "0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef" as Hex;
const PAY_TO = getAddress("0x2222222222222222222222222222222222222222");

const directories: string[] = [];

afterEach(async () => {
  __setReceiptTestHooks(undefined);
  vi.useRealTimers();
  await drainCeilingSweeps();
  vi.restoreAllMocks();
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

type MemorySecretStore = SecretStore & {
  entries: Record<string, string>;
  setCalls: Array<[string, string]>;
};

function memorySecretStore(
  initial: Record<string, string> = {},
  available = true,
): MemorySecretStore {
  const entries = { ...initial };
  const setCalls: Array<[string, string]> = [];
  return {
    available,
    platform: available ? "darwin" : "win32",
    description: available ? "the test keychain" : "no OS secret store",
    entries,
    setCalls,
    get: async (name) => entries[name],
    has: async (name) => entries[name] !== undefined,
    set: async (name, value) => {
      setCalls.push([name, value]);
      entries[name] = value;
    },
    remove: async (name) => {
      if (entries[name] === undefined) return false;
      delete entries[name];
      return true;
    },
  };
}

function agentLink(overrides: Partial<AgentLink> = {}): AgentLink {
  return {
    apiBase: API_BASE,
    clientId: `agent_${OWNER.toLowerCase()}`,
    owner: OWNER,
    label: "researcher",
    scopes: ["mcp:call", "router.use"],
    linkedAt: "2026-09-23T10:00:00.000Z",
    routerBaseUrl: ROUTER_BASE,
    ...overrides,
  };
}

function tokens(): AgentTokens {
  return {
    accessToken: ACCESS_TOKEN,
    refreshToken: "test-agent-refresh-token",
    expiresAt: Number.MAX_SAFE_INTEGER,
    scopes: ["mcp:call", "router.use"],
  };
}

async function walletStore(
  link: AgentLink | undefined,
  routerRefill?: { belowUsd: number; tierUsd: 1 | 5 | 20 | 50 },
): Promise<WalletStore> {
  const home = await mkdtemp(join(tmpdir(), "vapi-router-client-"));
  directories.push(home);
  await writeFile(
    join(home, "wallets.json"),
    `${JSON.stringify(
      {
        version: 1,
        default: "main",
        wallets: {
          main: {
            createdAt: "2026-09-23T09:00:00.000Z",
            spendCaps: DEFAULT_SPEND_CAPS,
            ...(link === undefined ? {} : { link }),
            ...(routerRefill === undefined ? {} : { routerRefill }),
          },
        },
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );
  return await WalletStore.open(home);
}

async function linkedDeps(
  fetchImpl: typeof fetch,
  options: {
    link?: AgentLink;
    key?: string;
    balanceKey?: string;
    available?: boolean;
    routerRefill?: { belowUsd: number; tierUsd: 1 | 5 | 20 | 50 };
  } = {},
): Promise<RouterClientDeps & { secrets: MemorySecretStore }> {
  const wallets = await walletStore(options.link ?? agentLink(), options.routerRefill);
  const accounts = agentSecretAccounts("main");
  const secrets = memorySecretStore(
    {
      [accounts.tokens]: JSON.stringify(tokens()),
      ...(options.key === undefined && !Object.hasOwn(options, "key")
        ? { [accounts.routerStake]: ROUTER_KEY }
        : options.key === undefined
          ? {}
          : { [accounts.routerStake]: options.key }),
      ...(options.balanceKey === undefined ? {} : { [accounts.routerBalance]: options.balanceKey }),
    },
    options.available,
  );
  return { secrets, wallets, wallet: "main", fetchImpl };
}

const baseRpcOrigin = new URL(getDefaultConfig({}).networks[BASE_MAINNET_CAIP2]!.rpcUrl).origin;
const payerRpc = fundedRpc(async () => {
  throw new Error("Unexpected RPC request");
});

function topupRequired(tierUsd: 1 | 5 | 20 | 50 = 5): Response {
  return new Response(
    JSON.stringify({
      x402Version: 2,
      resource: {
        url: `${API_BASE}/api/router/top-up/${tierUsd}`,
        description: `Prepaid vAPI Router balance, $${tierUsd}.`,
        mimeType: "application/json",
      },
      accepts: [
        {
          scheme: "exact",
          network: BASE_MAINNET_CAIP2,
          amount: String(tierUsd * 1_000_000),
          asset: NETWORKS[BASE_MAINNET_CAIP2].usdc,
          payTo: PAY_TO,
          maxTimeoutSeconds: 60,
          extra: { name: "USD Coin", version: "2" },
        },
      ],
    }),
    { status: 402, headers: { "content-type": "application/json" } },
  );
}

function topupAccepted(tierUsd: 1 | 5 | 20 | 50 = 5): Response {
  return Response.json(
    { status: "accepted", usd: tierUsd, owner: OWNER },
    {
      headers: {
        "payment-response": Buffer.from(
          JSON.stringify({ success: true, transaction: `0x${"33".repeat(32)}` }),
          "utf8",
        ).toString("base64"),
      },
    },
  );
}

function refillOptions(
  wallets: WalletStore,
  caps = { perCallAtomic: "20000000", perDayAtomic: "20000000" },
) {
  const config = getDefaultConfig();
  config.allowPrivateNetwork = true;
  return {
    account: privateKeyToAccount(PRIVATE_KEY),
    config,
    caps,
    paths: {
      ledgerPath: join(wallets.home, "spend-ledger.json"),
      receiptsPath: join(wallets.home, "receipts.jsonl"),
    },
    now: NOW,
  };
}

function usageResponse() {
  return {
    compute: {
      allowanceUsd: 2,
      spentTodayUsd: 0.75,
      remainingTodayUsd: 1.25,
      resetsAt: RESET_AT,
      ownerLimitUsd: 5,
      ownerSpentUsd: 1.5,
    },
    balance: { purchasedUsd: 10, spentUsd: 4, remainingUsd: 6 },
  };
}

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function observeCredentialLockWait() {
  const waiting = gate();
  const schedule = setTimeout;
  const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation((callback, delay, ...args) => {
    if (delay === 20) waiting.release();
    return schedule(callback, delay, ...args);
  });
  return { waiting: waiting.promise, spy };
}

function pausedKeyResponse(routerKey: string) {
  const arrived = gate();
  const parse = gate();
  const response = Response.json({ router_key: routerKey, router_base_url: ROUTER_BASE });
  const json = response.json.bind(response);
  vi.spyOn(response, "json").mockImplementation(async () => {
    arrived.release();
    await parse.promise;
    return await json();
  });
  return { response, arrived: arrived.promise, release: parse.release };
}

function pauseSecretRemoval(secrets: SecretStore, account: string) {
  const entered = gate();
  const finish = gate();
  const remove = secrets.remove.bind(secrets);
  vi.spyOn(secrets, "remove").mockImplementation(async (name) => {
    if (name === account) {
      entered.release();
      await finish.promise;
    }
    return await remove(name);
  });
  return { entered: entered.promise, release: finish.release };
}

async function expectPublishLockWait(waiting: Promise<void>, operation: Promise<unknown>) {
  await expect(
    Promise.race([
      waiting.then(() => "lock-wait"),
      operation.then(
        () => "settled",
        () => "settled",
      ),
    ]),
  ).resolves.toBe("lock-wait");
}

async function expectNoPublishLock(wallets: WalletStore) {
  expect(
    (await readdir(wallets.home)).filter((name) => name.endsWith(".agent-publish.lock")),
  ).toEqual([]);
}

describe("Router credential publish exclusion", () => {
  it("waits for logout before publishing a rotated stake key", async () => {
    const response = pausedKeyResponse("sk-test-stale-rotation-key");
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/agents/self/router-key") return response.response;
      if (url.pathname === "/api/agents/self" && init?.method === "DELETE")
        return new Response(null, { status: 204 });
      throw new Error("Unexpected credential exclusion request.");
    });
    const deps = await linkedDeps(fetchImpl, { balanceKey: BALANCE_KEY });
    const competing = await WalletStore.open(deps.wallets.home);
    const accounts = agentSecretAccounts("main");
    const removal = pauseSecretRemoval(deps.secrets, accounts.tokens);
    const setLink = vi.spyOn(deps.wallets, "setLink");
    const waiter = observeCredentialLockWait();
    const rotation = rotateRouterKey(deps);
    const outcome = rotation.then(
      () => undefined,
      (error: unknown) => error,
    );
    let logout: ReturnType<typeof forgetAgentLink> | undefined;
    try {
      await response.arrived;
      logout = forgetAgentLink({ ...deps, wallets: competing });
      await removal.entered;
      response.release();
      await expectPublishLockWait(waiter.waiting, outcome);
      expect(deps.secrets.setCalls.length).toBe(0);
      expect(setLink).not.toHaveBeenCalled();
      removal.release();
      await logout;
      expect(await outcome).toMatchObject({
        name: "RouterClientError",
        code: "not_linked",
        message: "Not linked. Run vapi login.",
      });
      await deps.wallets.reload();
      expect(deps.wallets.entry("main")?.link).toBeUndefined();
      expect(
        Object.values(accounts).every((name) => deps.secrets.entries[name] === undefined),
      ).toBe(true);
      expect(setLink).not.toHaveBeenCalled();
      await expectNoPublishLock(deps.wallets);
    } finally {
      response.release();
      removal.release();
      await Promise.allSettled([rotation, outcome, logout]);
      waiter.spy.mockRestore();
      vi.restoreAllMocks();
    }
  });

  it("waits for login before rechecking a rotated stake key's link", async () => {
    const response = pausedKeyResponse("sk-test-stale-rotation-key");
    const deps = await linkedDeps(vi.fn<typeof fetch>(async () => response.response));
    const competing = await WalletStore.open(deps.wallets.home);
    const entered = gate();
    const finishLogin = gate();
    const setLink = competing.setLink.bind(competing);
    vi.spyOn(competing, "setLink").mockImplementation(async (...args) => {
      entered.release();
      await finishLogin.promise;
      return await setLink(...args);
    });
    const rotationSetLink = vi.spyOn(deps.wallets, "setLink");
    const waiter = observeCredentialLockWait();
    const rotation = rotateRouterKey(deps);
    const outcome = rotation.then(
      () => undefined,
      (error: unknown) => error,
    );
    let login: Promise<AgentLink> | undefined;
    try {
      await response.arrived;
      login = saveAgentLink({
        ...deps,
        wallets: competing,
        start: {
          clientId: "test-new-login-client",
          deviceCode: "test-device-code",
          userCode: "TEST-CODE",
          verificationUri: `${API_BASE}/link`,
          verificationUriComplete: `${API_BASE}/link?code=TEST-CODE`,
          expiresIn: 600,
          interval: 5,
          autoApproved: false,
        },
        result: {
          owner: OWNER,
          tokens: { ...tokens(), accessToken: "test-new-login-access-token" },
          routerKey: "sk-test-new-login-key",
          routerBaseUrl: "https://new-login-router.example",
        },
        apiBase: API_BASE,
        label: "new login",
      });
      await entered.promise;
      const writesBeforeRotation = deps.secrets.setCalls.length;
      response.release();
      await expectPublishLockWait(waiter.waiting, outcome);
      expect(deps.secrets.setCalls.length).toBe(writesBeforeRotation);
      expect(rotationSetLink).not.toHaveBeenCalled();
      finishLogin.release();
      const publishedLink = await login;
      expect(await outcome).toMatchObject({
        name: "RouterClientError",
        code: "http",
        message: "The agent link changed during Router key rotation.",
      });
      await deps.wallets.reload();
      expect(deps.wallets.entry("main")?.link).toEqual(publishedLink);
      const accounts = agentSecretAccounts("main");
      expect(deps.secrets.entries[accounts.routerStake] === "sk-test-new-login-key").toBe(true);
      expect(
        deps.secrets.entries[accounts.tokens] ===
          JSON.stringify({
            ...tokens(),
            accessToken: "test-new-login-access-token",
            clientId: publishedLink.clientId,
          }),
      ).toBe(true);
      expect(deps.secrets.entries[accounts.routerBalance] === undefined).toBe(true);
      expect(rotationSetLink).not.toHaveBeenCalled();
      await expectNoPublishLock(deps.wallets);
    } finally {
      response.release();
      finishLogin.release();
      await Promise.allSettled([rotation, outcome, login]);
      waiter.spy.mockRestore();
      vi.restoreAllMocks();
    }
  });

  it("waits for logout before storing a recovered balance key outside the purchase lock", async () => {
    const response = pausedKeyResponse(BALANCE_KEY);
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input));
      if (url.host === "router.example")
        return new Response("Budget has been exceeded", { status: 429 });
      if (url.pathname === "/api/agents/self/router") return Response.json(usageResponse());
      if (url.pathname === "/api/agents/self/router-balance-key") return response.response;
      if (url.pathname === "/api/agents/self" && init?.method === "DELETE")
        return new Response(null, { status: 204 });
      throw new Error("Unexpected balance recovery request.");
    });
    const deps = await linkedDeps(fetchImpl);
    const competing = await WalletStore.open(deps.wallets.home);
    const accounts = agentSecretAccounts("main");
    const removal = pauseSecretRemoval(deps.secrets, accounts.tokens);
    const waiter = observeCredentialLockWait();
    // No pending purchase or automatic refill: routerChat's legacy recovery holds no purchase lock.
    const chat = routerChat(deps, { model: "model", messages: [] });
    const outcome = chat.then(
      () => undefined,
      (error: unknown) => error,
    );
    let logout: ReturnType<typeof forgetAgentLink> | undefined;
    try {
      await response.arrived;
      logout = forgetAgentLink({ ...deps, wallets: competing });
      await removal.entered;
      response.release();
      await expectPublishLockWait(waiter.waiting, outcome);
      expect(deps.secrets.setCalls.length).toBe(0);
      removal.release();
      await logout;
      expect(await outcome).toMatchObject({ name: "RouterClientError", code: "budget_exhausted" });
      await deps.wallets.reload();
      expect(deps.wallets.entry("main")?.link).toBeUndefined();
      expect(
        Object.values(accounts).every((name) => deps.secrets.entries[name] === undefined),
      ).toBe(true);
      expect(deps.secrets.setCalls.length).toBe(0);
      await expectNoPublishLock(deps.wallets);
    } finally {
      response.release();
      removal.release();
      await Promise.allSettled([chat, outcome, logout]);
      waiter.spy.mockRestore();
      vi.restoreAllMocks();
    }
  });

  it("waits for publication before removing a rejected balance key and preserves a new link's key", async () => {
    const rejected = new Response("test-rejected-balance-key", { status: 401 });
    const arrived = gate();
    const finishResponse = gate();
    const text = rejected.text.bind(rejected);
    vi.spyOn(rejected, "text").mockImplementation(async () => {
      arrived.release();
      await finishResponse.promise;
      return await text();
    });
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input));
      if (url.host === "router.example") {
        if (new Headers(init?.headers).get("authorization") === `Bearer ${ROUTER_KEY}`)
          return new Response("Budget has been exceeded", { status: 429 });
        return rejected;
      }
      if (url.pathname === "/api/agents/self/router") return Response.json(usageResponse());
      throw new Error("Unexpected rejected balance request.");
    });
    const deps = await linkedDeps(fetchImpl, { balanceKey: BALANCE_KEY });
    const accounts = agentSecretAccounts("main");
    const remove = vi.spyOn(deps.secrets, "remove");
    const locked = gate();
    const unlock = gate();
    const waiter = observeCredentialLockWait();
    const chat = routerChat(deps, { model: "model", messages: [] });
    const outcome = chat.then(
      () => undefined,
      (error: unknown) => error,
    );
    let publication: Promise<void> | undefined;
    try {
      await arrived.promise;
      publication = withCredentialPublishLock(deps.wallets, deps.wallet, async () => {
        locked.release();
        await unlock.promise;
      });
      await locked.promise;
      finishResponse.release();
      await expectPublishLockWait(waiter.waiting, outcome);
      expect(remove).not.toHaveBeenCalled();
      const newLink = agentLink({ clientId: "test-new-login-client" });
      await deps.wallets.setLink("main", newLink);
      // Reusing the fake value also pins the link re-check, rather than only key comparison.
      await deps.secrets.set(accounts.routerBalance, BALANCE_KEY);
      unlock.release();
      await publication;
      expect(await outcome).toMatchObject({
        name: "RouterClientError",
        code: "no_router_key",
        status: 401,
        message: "The Router balance key was rejected. Buy Router balance again to refresh it.",
      });
      expect(deps.secrets.entries[accounts.routerBalance] === BALANCE_KEY).toBe(true);
      expect(remove).not.toHaveBeenCalled();
      await deps.wallets.reload();
      expect(deps.wallets.entry("main")?.link).toEqual(newLink);
      await expectNoPublishLock(deps.wallets);
    } finally {
      finishResponse.release();
      unlock.release();
      await Promise.allSettled([chat, outcome, publication]);
      waiter.spy.mockRestore();
      vi.restoreAllMocks();
    }
  });
});

describe("routerChat", () => {
  it("keeps an interrupted purchase blocking even when an older balance key exists", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const deps = await linkedDeps(fetchImpl, {
      balanceKey: BALANCE_KEY,
      routerRefill: { belowUsd: 1, tierUsd: 5 },
    });
    await deps.wallets.setRouterPendingPurchase("main", {
      receiptId: "interrupted-purchase",
      status: "unknown",
      createdAt: NOW.toISOString(),
      tierUsd: 5,
      link: deps.wallets.entry("main")!.link!,
    });
    const wallets = await WalletStore.open(deps.wallets.home);
    const account = vi.fn(async () => privateKeyToAccount(PRIVATE_KEY));
    await expect(
      routerChat(
        { ...deps, wallets, refill: { ...refillOptions(wallets), account } },
        {
          model: "model",
          messages: [],
        },
      ),
    ).rejects.toMatchObject({
      code: "refill_pending",
      refill: { receipt: { id: "interrupted-purchase", outcome: "settlement_unknown" } },
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(account).not.toHaveBeenCalled();
    expect(
      (await WalletStore.open(wallets.home)).entry("main")?.routerPendingPurchase?.receiptId,
    ).toBe("interrupted-purchase");
  });

  it("recovers a settled purchase after relinking to the same owner", async () => {
    const deps = await linkedDeps(vi.fn());
    const transport = purchaseTransport(deps.wallets.home, "key", ROUTER_BASE);
    const purchase = await buyRouterBalance(
      { ...deps, ...refillOptions(deps.wallets), fetchImpl: transport.fetchImpl },
      5,
    );
    await deps.wallets.setLink(
      "main",
      agentLink({ clientId: "new-client", linkedAt: "2026-09-24T00:00:00.000Z" }),
    );
    const recoveredTransport = purchaseTransport(deps.wallets.home, "key-store", ROUTER_BASE);
    const fetchImpl: typeof fetch = async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      if (new URL(request.url).host === "router.example") {
        expect(request.headers.get("authorization")).toBe("Bearer test-balance-key");
        return Response.json({ choices: [{ message: { content: "relinked" } }] });
      }
      return recoveredTransport.fetchImpl(input, init);
    };
    const wallets = await WalletStore.open(deps.wallets.home);
    await expect(
      routerChat({ ...deps, wallets, fetchImpl }, { model: "model", messages: [] }),
    ).resolves.toMatchObject({
      content: "relinked",
      keyUsed: "balance",
      refill: { receipt: { id: purchase.receipt.id } },
    });
    expect(recoveredTransport.calls.key).toBe(1);
    expect(recoveredTransport.calls.paid).toBe(0);
    expect(
      (await WalletStore.open(wallets.home)).entry("main")?.routerPendingPurchase,
    ).toBeUndefined();
  });

  it("recovers a missing balance key without an automatic-refill setting", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = new URL(request.url);
      if (url.host === "router.example") {
        if (request.headers.get("authorization") === `Bearer ${ROUTER_KEY}`)
          return new Response("Budget has been exceeded", { status: 429 });
        expect(request.headers.get("authorization")).toBe(`Bearer ${BALANCE_KEY}`);
        return Response.json({ choices: [{ message: { content: "manual purchase recovered" } }] });
      }
      if (url.pathname === "/api/agents/self/router") return Response.json(usageResponse());
      if (url.pathname === "/api/agents/self/router-balance-key")
        return Response.json({ router_key: BALANCE_KEY, router_base_url: ROUTER_BASE });
      throw new Error("A recovery request must not purchase.");
    });
    const deps = await linkedDeps(fetchImpl);
    await expect(routerChat(deps, { model: "model", messages: [] })).resolves.toMatchObject({
      content: "manual purchase recovered",
      keyUsed: "balance",
    });
    expect(deps.secrets.entries[agentSecretAccounts("main").routerBalance]).toBe(BALANCE_KEY);
  });

  it.each([
    { auto: true, recordWriteFails: false },
    { auto: false, recordWriteFails: false },
    { auto: true, recordWriteFails: true },
  ])(
    "recovers a durable settled purchase after restart before any refill (auto=$auto, record write fails=$recordWriteFails)",
    async ({ auto, recordWriteFails }) => {
      let paid = 0;
      const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
        const request = input instanceof Request ? input : new Request(input, init);
        const url = new URL(request.url);
        if (url.origin === baseRpcOrigin) return payerRpc(input, init);
        if (url.pathname === "/api/router/top-up/5") {
          if (!request.headers.has("payment-signature")) return topupRequired(5);
          paid++;
          return topupAccepted(5);
        }
        if (url.pathname === "/api/agents/self/router-balance-key")
          return Response.json({ router_key: BALANCE_KEY, router_base_url: ROUTER_BASE });
        if (url.pathname === "/api/agents/self/router")
          return Response.json({
            ...usageResponse(),
            balance: { purchasedUsd: 0, spentUsd: 0, remainingUsd: 0 },
          });
        if (url.host === "router.example") {
          if (request.headers.get("authorization") === `Bearer ${ROUTER_KEY}`)
            return new Response("Budget has been exceeded", { status: 429 });
          expect(request.headers.get("authorization")).toBe(`Bearer ${BALANCE_KEY}`);
          return Response.json({ choices: [{ message: { content: "recovered without paying" } }] });
        }
        throw new Error(`Unexpected URL ${url}`);
      });
      const deps = await linkedDeps(
        fetchImpl,
        auto ? { routerRefill: { belowUsd: 1, tierUsd: 5 } } : {},
      );
      if (recordWriteFails) {
        const original = deps.wallets.setRouterPendingPurchase.bind(deps.wallets);
        vi.spyOn(deps.wallets, "setRouterPendingPurchase").mockImplementation(
          async (name, pending, expected) => {
            if (pending?.status === "settled") throw new Error("private-pending-write-error");
            return await original(name, pending, expected);
          },
        );
      }
      const balanceAccount = agentSecretAccounts("main").routerBalance;
      const set = deps.secrets.set.bind(deps.secrets);
      const failure = vi.spyOn(deps.secrets, "set").mockImplementation(async (name, value) => {
        if (name === balanceAccount) throw new Error("private-keystore-write-failure");
        await set(name, value);
      });
      const purchase = await buyRouterBalance({ ...deps, ...refillOptions(deps.wallets) }, 5);
      expect(paid).toBe(1);
      expect(deps.secrets.entries[balanceAccount]).toBeUndefined();
      const onDisk = JSON.parse(
        await readFile(join(deps.wallets.home, "router-pending", "main.json"), "utf8"),
      );
      failure.mockRestore();
      const wallets = await WalletStore.open(deps.wallets.home);
      const account = vi.fn(async () => privateKeyToAccount(PRIVATE_KEY));
      const result = await routerChat(
        { ...deps, wallets, refill: { ...refillOptions(wallets), account } },
        { model: "model", messages: [] },
      );
      expect(paid).toBe(1);
      expect(account).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        content: "recovered without paying",
        keyUsed: "balance",
        refill: {
          receipt: {
            id: purchase.receipt.id,
            settlement: {
              outcome: "succeeded",
              transaction: purchase.receipt.settlement!.transaction,
            },
          },
        },
      });
      expect(deps.secrets.entries[balanceAccount]).toBe(BALANCE_KEY);
      expect(onDisk.pending).toMatchObject(
        recordWriteFails
          ? { receiptId: purchase.receipt.id, status: "signed" }
          : {
              receiptId: purchase.receipt.id,
              status: "settled",
              network: BASE_MAINNET_CAIP2,
              amountAtomic: "5000000",
              transaction: purchase.receipt.settlement!.transaction,
            },
      );
      expect((await WalletStore.open(wallets.home)).entry("main")).not.toHaveProperty(
        "routerPendingPurchase",
      );
      for (const secret of [ACCESS_TOKEN, BALANCE_KEY, PRIVATE_KEY])
        expect(JSON.stringify(onDisk)).not.toContain(secret);
    },
  );

  it.each(["key", "console", "chat"] as const)(
    "retains the previous paid receipt through restart recovery failure (%s)",
    async (failure) => {
      let paid = 0;
      let restarting = false;
      const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
        const request = input instanceof Request ? input : new Request(input, init);
        const url = new URL(request.url);
        if (url.origin === baseRpcOrigin) return payerRpc(input, init);
        if (url.pathname === "/api/router/top-up/5") {
          if (!request.headers.has("payment-signature")) return topupRequired(5);
          paid++;
          return topupAccepted(5);
        }
        if (url.pathname === "/api/agents/self/router-balance-key") {
          if (restarting && failure === "console")
            return new Response("private-console-error", { status: 503 });
          return Response.json({ router_key: BALANCE_KEY, router_base_url: ROUTER_BASE });
        }
        if (url.pathname === "/api/agents/self/router")
          return Response.json({
            ...usageResponse(),
            balance: { purchasedUsd: 0, spentUsd: 0, remainingUsd: 0 },
          });
        if (url.host === "router.example")
          return new Response(
            request.headers.get("authorization") === `Bearer ${ROUTER_KEY}`
              ? "Budget has been exceeded"
              : "private-chat-error",
            { status: request.headers.get("authorization") === `Bearer ${ROUTER_KEY}` ? 429 : 503 },
          );
        throw new Error(`Unexpected URL ${url}`);
      });
      const deps = await linkedDeps(fetchImpl, { routerRefill: { belowUsd: 1, tierUsd: 5 } });
      const set = deps.secrets.set.bind(deps.secrets);
      vi.spyOn(deps.secrets, "set").mockImplementation(async (name, value) => {
        if (
          name === agentSecretAccounts("main").routerBalance &&
          (!restarting || failure === "key")
        )
          throw new Error("private-key-error");
        await set(name, value);
      });
      const purchase = await buyRouterBalance({ ...deps, ...refillOptions(deps.wallets) }, 5);
      restarting = true;
      const wallets = await WalletStore.open(deps.wallets.home);
      const account = vi.fn(async () => privateKeyToAccount(PRIVATE_KEY));
      const error = await routerChat(
        { ...deps, wallets, refill: { ...refillOptions(wallets), account } },
        { model: "model", messages: [] },
      ).catch((error: unknown) => error);
      expect(error).toMatchObject({
        code: "refill_pending",
        refill: { receipt: { id: purchase.receipt.id, settlement: { outcome: "succeeded" } } },
      });
      expect((error as Error).message).toContain("Payment settled");
      expect((error as Error).message).not.toMatch(/buy|pay again/i);
      expect(JSON.stringify(error)).not.toContain("private-");
      expect(paid).toBe(1);
      expect(account).not.toHaveBeenCalled();
    },
  );

  it.each(["console", "credentials", "chat-http", "chat-budget", "chat-key"] as const)(
    "retains the FIRST settled refill across later %s failure and recovers without paying again",
    async (failure) => {
      let paid = 0;
      let failLater = true;
      const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.origin === baseRpcOrigin) return payerRpc(input, init);
        const headers = input instanceof Request ? input.headers : new Headers(init?.headers);
        if (url.host === "router.example") {
          if (headers.get("authorization") === `Bearer ${ROUTER_KEY}`)
            return new Response("Budget has been exceeded", { status: 429 });
          expect(headers.get("authorization")).toBe(`Bearer ${BALANCE_KEY}`);
          if (failLater && failure.startsWith("chat-"))
            return new Response(
              failure === "chat-budget" ? "Budget has been exceeded" : "unavailable",
              {
                status: failure === "chat-budget" ? 429 : failure === "chat-key" ? 401 : 503,
              },
            );
          return Response.json({ choices: [{ message: { content: "chat recovered" } }] });
        }
        if (url.pathname === "/api/router/top-up/1") {
          if (!headers.has("payment-signature")) return topupRequired(1);
          paid++;
          return topupAccepted(1);
        }
        if (paid > 0 && failLater && failure === "console")
          throw new Error("private-console-error-must-not-leak");
        if (url.pathname === "/api/agents/self/router-balance-key")
          return Response.json({ router_key: BALANCE_KEY, router_base_url: ROUTER_BASE });
        if (url.pathname === "/api/agents/self/router")
          return Response.json({
            ...usageResponse(),
            balance: { purchasedUsd: paid, spentUsd: 0, remainingUsd: paid },
          });
        throw new Error(`Unexpected test URL ${url}`);
      });
      const deps = await linkedDeps(fetchImpl, { routerRefill: { belowUsd: 1, tierUsd: 1 } });
      const balanceAccount = agentSecretAccounts("main").routerBalance;
      expect(deps.secrets.entries[balanceAccount]).toBeUndefined();
      const originalGet = deps.secrets.get;
      deps.secrets.get = async (name) => {
        if (
          failure === "credentials" &&
          failLater &&
          name === balanceAccount &&
          deps.secrets.entries[name]
        )
          throw new Error("private-keystore-error-must-not-leak");
        return await originalGet(name);
      };
      const options = { ...deps, refill: refillOptions(deps.wallets) };
      const error = await routerChat(options, { model: "model", messages: [] }).catch(
        (error: unknown) => error,
      );
      expect(error).toBeInstanceOf(RouterClientError);
      expect(error).toMatchObject({
        code: "refill_pending",
        refill: { receipt: { outcome: "paid", settlement: { outcome: "succeeded" } } },
      });
      expect((error as Error).message).toContain("Payment settled");
      expect((error as Error).message).not.toMatch(/buy|top-up/i);
      expect(JSON.stringify(error)).not.toContain("private-");
      if (failure === "chat-http") {
        expect((error as Error).message).toBe(
          'Payment settled, but chat on the Router balance failed. The vAPI Router could not get an answer for model "model" (HTTP 503). Its provider may be unavailable. Try again later, or pick another model from `vapi router models`. Do not repeat the purchase.',
        );
      }
      if (failure === "console") {
        expect((error as Error).message).toContain("key is not yet available");
        expect((error as Error).message).toContain("next request");
        expect(error).toMatchObject({
          refill: {
            balance: null,
            warnings: [
              { code: "router_key_unavailable" },
              { code: "balance_unavailable" },
              { code: "credit_pending" },
            ],
          },
        });
      }
      expect(paid).toBe(1);
      failLater = false;
      await expect(
        routerChat(
          { ...deps, refill: refillOptions(deps.wallets) },
          { model: "model", messages: [] },
        ),
      ).resolves.toMatchObject({
        content: "chat recovered",
        keyUsed: "balance",
      });
      expect(deps.secrets.entries[balanceAccount]).toBe(BALANCE_KEY);
      expect(paid).toBe(1);
    },
  );

  it("continues chat and returns the paid refill warning when post-payment usage is unavailable", async () => {
    let chats = 0;
    let usageCalls = 0;
    let paid = 0;
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.origin === baseRpcOrigin) return payerRpc(input, init);
      const headers = input instanceof Request ? input.headers : new Headers(init?.headers);
      if (url.host === "router.example") {
        if (++chats === 1) return new Response("Budget has been exceeded", { status: 429 });
        expect(headers.get("authorization")).toBe(`Bearer ${BALANCE_KEY}`);
        return Response.json({ choices: [{ message: { content: "paid chat continues" } }] });
      }
      if (url.pathname === "/api/agents/self/router") {
        if (++usageCalls > 2) return new Response("unavailable", { status: 503 });
        return Response.json({
          ...usageResponse(),
          balance: { purchasedUsd: 0, spentUsd: 0, remainingUsd: 0 },
        });
      }
      if (url.pathname === "/api/router/top-up/1") {
        if (!headers.has("payment-signature")) return topupRequired(1);
        paid++;
        return topupAccepted(1);
      }
      throw new Error(`Unexpected test URL ${url}`);
    });
    const deps = await linkedDeps(fetchImpl, {
      balanceKey: BALANCE_KEY,
      routerRefill: { belowUsd: 1, tierUsd: 1 },
    });
    const result = await routerChat(
      { ...deps, refill: refillOptions(deps.wallets) },
      { model: "model", messages: [] },
    );
    expect(result).toMatchObject({
      content: "paid chat continues",
      keyUsed: "balance",
      refill: {
        receipt: { outcome: "paid" },
        balance: null,
        warnings: [{ code: "balance_unavailable" }],
      },
    });
    expect(paid).toBe(1);
  });

  it("sends the stake key only to the Router and passes tool fields through", async () => {
    const calls: Array<{ url: URL; init?: RequestInit }> = [];
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input));
      calls.push({ url, init });
      return Response.json({
        model: "provider/model-version",
        choices: [
          {
            message: {
              content: null,
              tool_calls: [
                {
                  id: "call_1",
                  type: "function",
                  function: { name: "get_weather", arguments: '{"city":"Utrecht"}' },
                },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 },
      });
    });
    const deps = await linkedDeps(fetchImpl);
    const tool = { type: "function", function: { name: "get_weather" } };
    const toolChoice = { type: "function", function: { name: "get_weather" } };
    const messages = [
      { role: "user" as const, content: "Weather?" },
      {
        role: "assistant" as const,
        content: "",
        tool_calls: [
          {
            id: "call_1",
            type: "function" as const,
            function: { name: "get_weather", arguments: '{"city":"Utrecht"}' },
          },
        ],
      },
      { role: "tool" as const, content: "Sunny", tool_call_id: "call_1" },
    ];

    const result = await routerChat(deps, {
      model: "provider/model",
      messages,
      max_tokens: 200,
      temperature: 0.2,
      tools: [tool],
      tool_choice: toolChoice,
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url.host).toBe("router.example");
    expect(calls[0]!.url.pathname).toBe("/gateway/v1/chat/completions");
    expect(calls[0]!.init?.method).toBe("POST");
    expect(calls[0]!.init?.redirect).toBe("error");
    expect(new Headers(calls[0]!.init?.headers).get("authorization")).toBe(`Bearer ${ROUTER_KEY}`);
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({
      model: "provider/model",
      messages,
      max_tokens: 200,
      temperature: 0.2,
      tools: [tool],
      tool_choice: toolChoice,
    });
    expect(result).toEqual({
      content: null,
      toolCalls: [{ id: "call_1", name: "get_weather", arguments: '{"city":"Utrecht"}' }],
      usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 },
      model: "provider/model-version",
      keyUsed: "stake",
    });
    expect(
      calls
        .filter(({ url }) => url.host === "console.example")
        .some(
          ({ init }) => new Headers(init?.headers).get("authorization") === `Bearer ${ROUTER_KEY}`,
        ),
    ).toBe(false);
  });

  it("reports the finish reason so a token-limit cutoff is distinguishable", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({
        model: "provider/reasoning-model",
        choices: [
          {
            message: { role: "assistant", content: "", reasoning_content: "Thinking..." },
            finish_reason: "length",
          },
        ],
        usage: { prompt_tokens: 7, completion_tokens: 50, total_tokens: 57 },
      }),
    );

    await expect(
      routerChat(await linkedDeps(fetchImpl), {
        model: "provider/reasoning-model",
        messages: [{ role: "user", content: "Say hello." }],
        max_tokens: 50,
      }),
    ).resolves.toEqual({
      content: "",
      toolCalls: [],
      usage: { prompt_tokens: 7, completion_tokens: 50, total_tokens: 57 },
      finishReason: "length",
      model: "provider/reasoning-model",
      keyUsed: "stake",
    });
  });

  it("omits the finish reason when the Router sends none or null", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({ choices: [{ message: { content: "ok" }, finish_reason: null }] }),
    );

    const result = await routerChat(await linkedDeps(fetchImpl), {
      model: "provider/model",
      messages: [],
    });

    expect(result).not.toHaveProperty("finishReason");
  });

  it("refuses redirects so the authorization header cannot cross hosts", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (_input, init) => {
      expect(init?.redirect).toBe("error");
      return Response.json({ choices: [{ message: { content: "ok" } }] });
    });

    await expect(
      routerChat(await linkedDeps(fetchImpl), { model: "provider/model", messages: [] }),
    ).resolves.toMatchObject({ content: "ok", keyUsed: "stake" });
  });

  it("reads the Router base URL and key from one link generation", async () => {
    const calls: Array<{ url: URL; authorization: string | null }> = [];
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      calls.push({
        url: new URL(String(input)),
        authorization: new Headers(init?.headers).get("authorization"),
      });
      return Response.json({ choices: [{ message: { content: "ok" } }] });
    });
    const deps = await linkedDeps(fetchImpl);
    const oldEntry = deps.wallets.entry("main")!;
    const newKey = "sk-test-new-owner-key";
    const newLink = agentLink({
      owner: "0x2222222222222222222222222222222222222222",
      linkedAt: "2026-09-23T11:00:00.000Z",
      routerBaseUrl: "https://new-owner-router.example",
    });
    let activeLink = oldEntry.link!;
    let linkReads = 0;
    vi.spyOn(deps.wallets, "entry").mockImplementation((name) => {
      if (name !== "main") return undefined;
      const entry = { ...oldEntry, link: activeLink };
      if (linkReads++ === 0) {
        activeLink = newLink;
        deps.secrets.entries[agentSecretAccounts("main").routerStake] = newKey;
      }
      return entry;
    });

    await expect(
      routerChat(deps, { model: "provider/model", messages: [] }),
    ).resolves.toMatchObject({ content: "ok" });

    expect(calls).toEqual([
      {
        url: new URL("https://new-owner-router.example/v1/chat/completions"),
        authorization: `Bearer ${newKey}`,
      },
    ]);
  });

  it.each([false, true])(
    "returns rate_limited without fallback or refill (refill %s)",
    async (refill) => {
      const calls: Array<{ url: URL; authorization: string | null }> = [];
      const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
        const url = new URL(String(input));
        calls.push({ url, authorization: new Headers(init?.headers).get("authorization") });
        if (url.host === "router.example")
          return new Response("rate limited", { status: 429, headers: { "retry-after": "30" } });
        if (url.pathname === "/api/agents/self/router") return Response.json(usageResponse());
        throw new Error(`Unexpected test URL ${url.origin}${url.pathname}`);
      });

      const deps = await linkedDeps(fetchImpl, {
        balanceKey: BALANCE_KEY,
        ...(refill ? { routerRefill: { belowUsd: 10, tierUsd: 1 } } : {}),
      });
      await expect(
        routerChat(
          { ...deps, ...(refill ? { refill: refillOptions(deps.wallets) } : {}) },
          { model: "provider/model", messages: [] },
        ),
      ).rejects.toMatchObject({
        name: "RouterClientError",
        code: "rate_limited",
        status: 429,
        message: "The vAPI Router is rate limited. Retry after 30 seconds.",
      });
      expect(calls).toHaveLength(1);
      expect(calls[0]!.authorization).toBe(`Bearer ${ROUTER_KEY}`);
      expect(
        calls.some(
          ({ url, authorization }) =>
            url.host === "console.example" && authorization === `Bearer ${ROUTER_KEY}`,
        ),
      ).toBe(false);
    },
  );

  it("falls back to the stored balance key after the stake allowance is exhausted", async () => {
    const routerAuthorizations: string[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const headers = input instanceof Request ? input.headers : new Headers(init?.headers);
      if (url.host === "router.example") {
        routerAuthorizations.push(headers.get("authorization") ?? "");
        if (routerAuthorizations.length === 1)
          return new Response("Budget has been exceeded", { status: 429 });
        return Response.json({ choices: [{ message: { content: "balance answer" } }] });
      }
      if (url.pathname === "/api/agents/self/router") {
        expect(headers.get("authorization")).toBe(`Bearer ${ACCESS_TOKEN}`);
        expect(headers.get("authorization")).not.toContain(BALANCE_KEY);
        return Response.json(usageResponse());
      }
      throw new Error(`Unexpected test URL ${url.origin}${url.pathname}`);
    });

    await expect(
      routerChat(await linkedDeps(fetchImpl, { balanceKey: BALANCE_KEY }), {
        model: "provider/model",
        messages: [],
      }),
    ).resolves.toMatchObject({ content: "balance answer", keyUsed: "balance" });
    expect(routerAuthorizations).toEqual([`Bearer ${ROUTER_KEY}`, `Bearer ${BALANCE_KEY}`]);
  });

  // LiteLLM tags every budget rejection with error type budget_exceeded; the
  // message wording differs per budget kind and the status per version.
  it.each([
    {
      name: "a per-model budget",
      status: 429,
      body: {
        error: {
          message: "LiteLLM User: 0x1111, exceeded budget for model=provider/model",
          type: "budget_exceeded",
          param: null,
          code: "429",
        },
      },
    },
    {
      name: "a reworded budget answer on HTTP 400",
      status: 400,
      body: {
        error: {
          message: "Spend limit reached.",
          type: "budget_exceeded",
          param: null,
          code: "400",
        },
      },
    },
    { name: "a bare budget_exceeded error", status: 429, body: { error: "budget_exceeded" } },
  ])("falls back to the balance key on $name", async ({ status, body }) => {
    const routerAuthorizations: string[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const headers = input instanceof Request ? input.headers : new Headers(init?.headers);
      if (url.host === "router.example") {
        routerAuthorizations.push(headers.get("authorization") ?? "");
        if (routerAuthorizations.length === 1) return Response.json(body, { status });
        return Response.json({ choices: [{ message: { content: "balance answer" } }] });
      }
      if (url.pathname === "/api/agents/self/router") return Response.json(usageResponse());
      throw new Error(`Unexpected test URL ${url.origin}${url.pathname}`);
    });

    await expect(
      routerChat(await linkedDeps(fetchImpl, { balanceKey: BALANCE_KEY }), {
        model: "provider/model",
        messages: [],
      }),
    ).resolves.toMatchObject({ content: "balance answer", keyUsed: "balance" });
    expect(routerAuthorizations).toEqual([`Bearer ${ROUTER_KEY}`, `Bearer ${BALANCE_KEY}`]);
  });

  it.each([
    {
      name: "a rate limit error",
      body: { error: { message: "Rate limit exceeded.", type: "rate_limit_error", code: "429" } },
    },
    {
      name: "a typed rate limit that mentions a budget",
      body: {
        error: {
          message: "Token budget exceeded for this minute.",
          type: "rate_limit_error",
          code: "429",
        },
      },
    },
    {
      name: "a deployment cooldown",
      body: {
        error: {
          message: "No deployments available for selected model, Try again in 60 seconds.",
          type: "None",
          code: "429",
        },
      },
    },
  ])("does not try the balance key on $name", async ({ body }) => {
    const routerAuthorizations: string[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const headers = input instanceof Request ? input.headers : new Headers(init?.headers);
      if (url.host === "router.example") {
        routerAuthorizations.push(headers.get("authorization") ?? "");
        return Response.json(body, { status: 429 });
      }
      throw new Error(`Unexpected test URL ${url.origin}${url.pathname}`);
    });

    await expect(
      routerChat(await linkedDeps(fetchImpl, { balanceKey: BALANCE_KEY }), {
        model: "provider/model",
        messages: [],
      }),
    ).rejects.toMatchObject({ code: "rate_limited", status: 429 });
    expect(routerAuthorizations).toEqual([`Bearer ${ROUTER_KEY}`]);
  });

  it.each([
    {
      name: "a provider failure",
      response: () =>
        Response.json({ error: { message: "Insufficient balance", code: "402" } }, { status: 402 }),
      expected: {
        code: "http",
        status: 402,
        message: `${ROUTER_BALANCE_TRIED_PREFIX} The vAPI Router could not get an answer for model "provider/model" (HTTP 402). Its provider may be unavailable. Try again later, or pick another model from \`vapi router models\`.`,
      },
    },
    {
      name: "a rate limit",
      response: () => new Response("rate limited", { status: 429 }),
      expected: {
        code: "rate_limited",
        status: 429,
        message: `${ROUTER_BALANCE_TRIED_PREFIX} The vAPI Router is rate limited. Wait and retry shortly.`,
      },
    },
  ])("says the balance key was tried when it fails with $name", async ({ response, expected }) => {
    let routerCalls = 0;
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.host === "router.example") {
        routerCalls += 1;
        return routerCalls === 1
          ? new Response("Budget has been exceeded", { status: 429 })
          : response();
      }
      if (url.pathname === "/api/agents/self/router") return Response.json(usageResponse());
      throw new Error(`Unexpected test URL ${url.origin}${url.pathname}`);
    });

    const error = await routerChat(await linkedDeps(fetchImpl, { balanceKey: BALANCE_KEY }), {
      model: "provider/model",
      messages: [],
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RouterClientError);
    expect(error).toMatchObject(expected);
    expect(routerCalls).toBe(2);
  });

  it.each([
    { remainingUsd: 1, expectedTopups: 2 },
    { remainingUsd: 6, expectedTopups: 0 },
  ])(
    "auto-refills only below the configured floor (remaining $remainingUsd)",
    async ({ remainingUsd, expectedTopups }) => {
      let routerCalls = 0;
      let usageCalls = 0;
      const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.origin === baseRpcOrigin) return payerRpc(input, init);
        const headers = input instanceof Request ? input.headers : new Headers(init?.headers);
        if (url.host === "router.example") {
          routerCalls += 1;
          if (routerCalls === 1) return new Response("Budget has been exceeded", { status: 429 });
          expect(headers.get("authorization")).toBe(`Bearer ${BALANCE_KEY}`);
          return Response.json({ choices: [{ message: { content: "from balance" } }] });
        }
        if (url.pathname === "/api/agents/self/router") {
          usageCalls += 1;
          return Response.json({
            ...usageResponse(),
            balance: {
              purchasedUsd: 10 + (usageCalls > 1 ? 1 : 0),
              spentUsd: 10 - remainingUsd,
              remainingUsd: remainingUsd + (usageCalls > 1 ? 1 : 0),
            },
          });
        }
        if (url.pathname === "/api/router/top-up/1") {
          return headers.has("payment-signature") ? topupAccepted(1) : topupRequired(1);
        }
        throw new Error(`Unexpected test URL ${url.origin}${url.pathname}`);
      });
      const deps = await linkedDeps(fetchImpl, {
        balanceKey: BALANCE_KEY,
        routerRefill: { belowUsd: 5, tierUsd: 1 },
      });

      await expect(
        routerChat(
          { ...deps, refill: refillOptions(deps.wallets) },
          { model: "provider/model", messages: [] },
        ),
      ).resolves.toMatchObject({ content: "from balance", keyUsed: "balance" });

      const topupCalls = fetchImpl.mock.calls.filter(([input]) =>
        String(input instanceof Request ? input.url : input).includes("/api/router/top-up/1"),
      );
      expect(topupCalls).toHaveLength(expectedTopups);
    },
  );

  it("audits a spend-cap-declined refill and still uses the remaining balance", async () => {
    let routerCalls = 0;
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.origin === baseRpcOrigin) return payerRpc(input, init);
      const headers = input instanceof Request ? input.headers : new Headers(init?.headers);
      if (url.host === "router.example") {
        routerCalls += 1;
        if (routerCalls === 1) return new Response("Budget has been exceeded", { status: 429 });
        expect(headers.get("authorization")).toBe(`Bearer ${BALANCE_KEY}`);
        return Response.json({ choices: [{ message: { content: "still available" } }] });
      }
      if (url.pathname === "/api/agents/self/router") {
        return Response.json({
          ...usageResponse(),
          balance: { purchasedUsd: 10, spentUsd: 9, remainingUsd: 1 },
        });
      }
      if (url.pathname === "/api/router/top-up/1") return topupRequired(1);
      throw new Error(`Unexpected test URL ${url.origin}${url.pathname}`);
    });
    const deps = await linkedDeps(fetchImpl, {
      balanceKey: BALANCE_KEY,
      routerRefill: { belowUsd: 5, tierUsd: 1 },
    });

    await expect(
      routerChat(
        {
          ...deps,
          refill: refillOptions(deps.wallets, {
            perCallAtomic: "500000",
            perDayAtomic: "500000",
          }),
        },
        { model: "provider/model", messages: [] },
      ),
    ).resolves.toMatchObject({ content: "still available", keyUsed: "balance" });

    await expect(readAuditLog(deps.wallets.home)).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          event: "router.refill.declined",
          wallet: "main",
          detail: "SpendCapExceededError: per_call",
        }),
      ]),
    );
    expect(
      fetchImpl.mock.calls.filter(([input]) =>
        String(input instanceof Request ? input.url : input).includes("/api/router/top-up/1"),
      ),
    ).toHaveLength(1);
  });

  it("audits and rethrows a run-budget-declined refill across bundle boundaries", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.origin === baseRpcOrigin) return payerRpc(input, init);
      if (url.host === "router.example")
        return new Response("Budget has been exceeded", { status: 429 });
      if (url.pathname === "/api/agents/self/router") {
        return Response.json({
          ...usageResponse(),
          balance: { purchasedUsd: 10, spentUsd: 9, remainingUsd: 1 },
        });
      }
      if (url.pathname === "/api/router/top-up/1") return topupRequired(1);
      throw new Error(`Unexpected test URL ${url.origin}${url.pathname}`);
    });
    const deps = await linkedDeps(fetchImpl, {
      balanceKey: BALANCE_KEY,
      routerRefill: { belowUsd: 5, tierUsd: 1 },
    });
    const foreignBudgetError = Object.assign(new Error("Run budget exceeded."), {
      name: "RunBudgetError",
      code: "run_budget_exceeded",
    });
    const runBudget: RunBudget = {
      id: "run_test",
      limitAtomic: 999_999n,
      spentAtomic: () => 0n,
      reservedAtomic: () => 0n,
      reserve() {
        throw foreignBudgetError;
      },
      release() {},
    };

    await expect(
      routerChat(
        {
          ...deps,
          refill: { ...refillOptions(deps.wallets), runBudget },
        },
        { model: "provider/model", messages: [] },
      ),
    ).rejects.toMatchObject({
      name: "SpendCapExceededError",
      code: "spend_cap_exceeded",
      cap: "run_budget",
      cause: foreignBudgetError,
    });

    expect(runBudget.spentAtomic()).toBe(0n);
    expect((await WalletStore.open(deps.wallets.home)).entry("main")).not.toHaveProperty(
      "routerPendingPurchase",
    );
    await expect(readAuditLog(deps.wallets.home)).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          event: "router.refill.declined",
          wallet: "main",
          detail: "SpendCapExceededError: run_budget",
        }),
      ]),
    );
  });

  it("stops a refill at the run budget without retrying or keeping a wallet reservation", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.origin === baseRpcOrigin) return payerRpc(input, init);
      if (url.host === "router.example")
        return new Response("Budget has been exceeded", { status: 429 });
      if (url.pathname === "/api/agents/self/router") {
        return Response.json({
          ...usageResponse(),
          balance: { purchasedUsd: 10, spentUsd: 9, remainingUsd: 1 },
        });
      }
      if (url.pathname === "/api/router/top-up/1") return topupRequired(1);
      throw new Error(`Unexpected test URL ${url.origin}${url.pathname}`);
    });
    const deps = await linkedDeps(fetchImpl, {
      balanceKey: BALANCE_KEY,
      routerRefill: { belowUsd: 5, tierUsd: 1 },
    });
    const runBudget = createRunBudget({ id: "run_refill", limitAtomic: 999_999n });
    const refill = { ...refillOptions(deps.wallets), runBudget };

    const error = await routerChat(
      { ...deps, refill },
      { model: "provider/model", messages: [] },
    ).catch((error: unknown) => error);

    expect(error).toBeInstanceOf(SpendCapExceededError);
    expect(error).toMatchObject({
      cap: "run_budget",
      amountUsd: "1",
      limitUsd: "0.999999",
      spentUsd: "0",
      command: "--budget 1",
      retryable: false,
    });
    expect(runBudget.spentAtomic()).toBe(0n);
    await expect(readSpendLedger(refill.paths.ledgerPath, NOW, "main")).resolves.toMatchObject({
      spentAtomic: "0",
    });
    expect(
      fetchImpl.mock.calls.filter(([input]) =>
        String(input instanceof Request ? input.url : input).includes("/api/router/top-up/1"),
      ),
    ).toHaveLength(1);
    expect(
      fetchImpl.mock.calls.filter(([input]) =>
        String(input instanceof Request ? input.url : input).includes("router.example"),
      ),
    ).toHaveLength(1);
  });

  it("writes the run descriptor on an automatic refill receipt", async () => {
    let routerCalls = 0;
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = new URL(request.url);
      if (url.origin === baseRpcOrigin) return payerRpc(input, init);
      if (url.host === "router.example") {
        routerCalls += 1;
        if (routerCalls === 1) return new Response("Budget has been exceeded", { status: 429 });
        return Response.json({ choices: [{ message: { content: "from balance" } }] });
      }
      if (url.pathname === "/api/agents/self/router") {
        return Response.json({
          ...usageResponse(),
          balance: { purchasedUsd: 10, spentUsd: 9, remainingUsd: 1 },
        });
      }
      if (url.pathname === "/api/router/top-up/1") {
        return request.headers.has("payment-signature") ? topupAccepted(1) : topupRequired(1);
      }
      throw new Error(`Unexpected test URL ${url.origin}${url.pathname}`);
    });
    const deps = await linkedDeps(fetchImpl, {
      balanceKey: BALANCE_KEY,
      routerRefill: { belowUsd: 5, tierUsd: 1 },
    });
    const run = {
      id: "run_000102030405060708090a0b",
      swarm: "research",
      member: "research-lead-1",
    };

    await expect(
      routerChat(
        { ...deps, refill: { ...refillOptions(deps.wallets), run } },
        { model: "provider/model", messages: [] },
      ),
    ).resolves.toMatchObject({ content: "from balance", keyUsed: "balance" });

    await expect(readReceipts(join(deps.wallets.home, "receipts.jsonl"))).resolves.toMatchObject([
      { source: "router.topup", run },
    ]);
  });

  it("keeps stake, balance, and access credentials out of errors, audits, and receipts", async () => {
    let routerCalls = 0;
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.host === "router.example") {
        routerCalls += 1;
        return new Response(routerCalls === 1 ? `ExceededBudget ${ROUTER_KEY}` : BALANCE_KEY, {
          status: routerCalls === 1 ? 429 : 401,
        });
      }
      if (url.pathname === "/api/agents/self/router") {
        return Response.json({
          ...usageResponse(),
          balance: { purchasedUsd: 10, spentUsd: 9, remainingUsd: 1 },
        });
      }
      if (url.pathname === "/api/router/top-up/1") {
        return new Response(JSON.stringify({ x402Version: ACCESS_TOKEN }), {
          status: 402,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`Unexpected test URL ${url.origin}${url.pathname}`);
    });
    const deps = await linkedDeps(fetchImpl, {
      balanceKey: BALANCE_KEY,
      routerRefill: { belowUsd: 5, tierUsd: 1 },
    });

    const thrown = await routerChat(
      { ...deps, refill: refillOptions(deps.wallets) },
      { model: "provider/model", messages: [] },
    ).then(
      () => new Error("Expected the rejected balance key to fail."),
      (error: unknown) => error as Error,
    );
    const audit = await readFile(join(deps.wallets.home, "audit.log"), "utf8");
    const receipts = await readFile(join(deps.wallets.home, "receipts.jsonl"), "utf8");
    const exposed = `${thrown.message}\n${audit}\n${receipts}`;
    expect(exposed).not.toContain(ROUTER_KEY);
    expect(exposed).not.toContain(BALANCE_KEY);
    expect(exposed).not.toContain(ACCESS_TOKEN);
  });

  it("says the owner has no Compute instead of calling an unused allowance used up", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.host === "router.example") {
        return new Response("Budget has been exceeded", { status: 429 });
      }
      return Response.json({
        compute: {
          allowanceUsd: 1,
          spentTodayUsd: 0,
          remainingTodayUsd: 0,
          resetsAt: RESET_AT,
          ownerLimitUsd: 0,
          ownerSpentUsd: 0,
        },
        balance: null,
      });
    });

    await expect(
      routerChat(await linkedDeps(fetchImpl), { model: "provider/model", messages: [] }),
    ).rejects.toMatchObject({
      code: "budget_exhausted",
      status: 429,
      message: ROUTER_NO_COMPUTE_MESSAGE,
    });
  });

  it("keeps the used-up message when the owner's Compute was spent", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.host === "router.example") {
        return new Response("Budget has been exceeded", { status: 429 });
      }
      return Response.json({ ...usageResponse(), balance: null });
    });

    await expect(
      routerChat(await linkedDeps(fetchImpl), { model: "provider/model", messages: [] }),
    ).rejects.toMatchObject({
      code: "budget_exhausted",
      message: `Today's Router allowance is used up. It resets at ${RESET_AT}. Buy Router balance with vapi router buy 5.`,
    });
  });

  it("maps an ExceededBudget response with another status to budget_exhausted", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.host === "router.example") {
        return new Response('{"error":"ExceededBudget"}', { status: 400 });
      }
      return Response.json(usageResponse());
    });

    await expect(
      routerChat(await linkedDeps(fetchImpl), { model: "provider/model", messages: [] }),
    ).rejects.toMatchObject({ code: "budget_exhausted", status: 400 });
  });

  it("maps a revoked key response to no_router_key", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/agents/self/router") return Response.json(usageResponse());
      return new Response("revoked", { status: 401 });
    });

    await expect(
      routerChat(await linkedDeps(fetchImpl), { model: "provider/model", messages: [] }),
    ).rejects.toMatchObject({
      code: "no_router_key",
      status: 401,
      message: ROUTER_KEY_REVOKED_MESSAGE,
    });
  });

  it("maps a revoked agent link before reporting the Router key as rejected", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.host === "router.example") return new Response("revoked", { status: 401 });
      if (url.pathname === "/api/agents/self/router") return new Response(null, { status: 401 });
      if (url.pathname === "/oauth/token") {
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      throw new Error(`Unexpected test URL ${url.origin}${url.pathname}`);
    });

    await expect(
      routerChat(await linkedDeps(fetchImpl), { model: "provider/model", messages: [] }),
    ).rejects.toMatchObject({
      code: "not_linked",
      message: AGENT_LINK_REVOKED_MESSAGE,
    });
  });

  it("rejects an unlinked wallet", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const wallets = await walletStore(undefined);
    const secrets = memorySecretStore();

    await expect(
      routerChat(
        { secrets, wallets, wallet: "main", fetchImpl },
        { model: "provider/model", messages: [] },
      ),
    ).rejects.toMatchObject({
      code: "not_linked",
      message: "Not linked. Run vapi login.",
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects a missing Router key", async () => {
    const fetchImpl = vi.fn<typeof fetch>();

    await expect(
      routerChat(await linkedDeps(fetchImpl, { key: undefined }), {
        model: "provider/model",
        messages: [],
      }),
    ).rejects.toMatchObject({
      code: "no_router_key",
      message: "No Router key is stored for this wallet. Run vapi router key --rotate.",
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects a non-https Router base before sending a request", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const deps = await linkedDeps(fetchImpl, {
      link: agentLink({ routerBaseUrl: "http://router.example" }),
    });

    await expect(routerChat(deps, { model: "provider/model", messages: [] })).rejects.toMatchObject(
      { code: "http" },
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("does not include the Router key or response body in an error", async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      async () => new Response(`upstream failure ${ROUTER_KEY}`, { status: 503 }),
    );

    let thrown: unknown;
    try {
      await routerChat(await linkedDeps(fetchImpl), {
        model: "provider/model",
        messages: [],
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(RouterClientError);
    expect(thrown).toMatchObject({ code: "http", status: 503 });
    expect((thrown as Error).message).toBe(
      'The vAPI Router could not get an answer for model "provider/model" (HTTP 503). Its provider may be unavailable. Try again later, or pick another model from `vapi router models`.',
    );
    expect((thrown as Error).message).not.toContain(ROUTER_KEY);
  });
});

describe("buyRouterBalance", () => {
  it.each([
    {
      label: "per-call",
      caps: { perCallAtomic: "4999999", perDayAtomic: "50000000" },
      cap: "per_call",
      command: "vapi accounts caps main --per-call 5",
    },
    {
      label: "per-day",
      caps: { perCallAtomic: "5000000", perDayAtomic: "4999999" },
      cap: "per_day",
      command: "vapi accounts caps main --per-day 5",
    },
    {
      label: "per-day (below a larger per-call)",
      caps: { perCallAtomic: "50000000", perDayAtomic: "4999999" },
      cap: "per_day",
      command: "vapi accounts caps main --per-day 50",
    },
  ])(
    "refuses a tier above the $label cap before any request or reservation",
    async ({ caps, cap, command }) => {
      const fetchImpl = vi.fn<typeof fetch>();
      const deps = await linkedDeps(fetchImpl);

      const failure = await buyRouterBalance({ ...deps, ...refillOptions(deps.wallets, caps) }, 5)
        .then(() => undefined)
        .catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(SpendCapExceededError);
      expect(failure).toMatchObject({ cap, amountUsd: "5", wallet: "main", command });
      expect((failure as Error).message).toContain(command);
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(deps.wallets.entry("main")?.routerPendingPurchase).toBeUndefined();
    },
  );

  it("refuses a Router top-up after the allowance expires", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const deps = await linkedDeps(fetchImpl);
    const allowanceExpiresAt = new Date("2026-09-24T00:00:00.000Z");

    await expect(
      buyRouterBalance(
        {
          ...deps,
          ...refillOptions(deps.wallets),
          now: new Date("2026-09-24T00:00:01.000Z"),
          allowanceExpiresAt,
        },
        1,
      ),
    ).rejects.toThrow(`Allowance expired at ${allowanceExpiresAt.toISOString()}`);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("maps a revoked agent link when the console rejects a balance purchase", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === "/api/router/top-up/1") {
        return new Response("revoked", { status: 401 });
      }
      if (url.pathname === "/api/agents/self/router") {
        return new Response(null, { status: 401 });
      }
      if (url.pathname === "/oauth/token") {
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      throw new Error(`Unexpected test URL ${url.origin}${url.pathname}`);
    });
    const deps = await linkedDeps(fetchImpl);

    await expect(
      buyRouterBalance({ ...deps, ...refillOptions(deps.wallets) }, 1),
    ).rejects.toMatchObject({
      code: "not_linked",
      message: AGENT_LINK_REVOKED_MESSAGE,
    });
  });

  it("never combines an access token with a different link generation's API base", async () => {
    const mixedRequests: Array<{ url: string; authorization: string | null }> = [];
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      mixedRequests.push({
        url: request.url,
        authorization: request.headers.get("authorization"),
      });
      throw new Error("A mixed-generation request must not be sent.");
    });
    const deps = await linkedDeps(fetchImpl);
    const oldEntry = deps.wallets.entry("main")!;
    const newAccessToken = "test-new-owner-access-token";
    const newLink = agentLink({
      apiBase: "https://new-console.example",
      owner: "0x2222222222222222222222222222222222222222",
      linkedAt: "2026-09-23T11:00:00.000Z",
    });
    let activeLink = oldEntry.link!;
    let linkReads = 0;
    vi.spyOn(deps.wallets, "entry").mockImplementation((name) => {
      if (name !== "main") return undefined;
      const entry = { ...oldEntry, link: activeLink };
      if (linkReads++ === 0) {
        activeLink = newLink;
        deps.secrets.entries[agentSecretAccounts("main").tokens] = JSON.stringify({
          ...tokens(),
          accessToken: newAccessToken,
        });
      }
      return entry;
    });

    await expect(
      buyRouterBalance({ ...deps, ...refillOptions(deps.wallets) }, 1),
    ).rejects.toMatchObject({
      code: "http",
      message: expect.stringMatching(/link changed/iu),
    });
    expect(mixedRequests).toEqual([]);
  });

  it("pays with the agent bearer, mints one balance key, stores it, and returns usage", async () => {
    const calls: Array<{ url: URL; authorization: string | null; hasPayment: boolean }> = [];
    let mintCalls = 0;
    let paid = 0;
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.origin === baseRpcOrigin) return payerRpc(input, init);
      const headers = input instanceof Request ? input.headers : new Headers(init?.headers);
      calls.push({
        url,
        authorization: headers.get("authorization"),
        hasPayment: headers.has("payment-signature"),
      });
      if (url.pathname === "/api/router/top-up/5") {
        if (!headers.has("payment-signature")) return topupRequired();
        paid++;
        return topupAccepted();
      }
      if (url.pathname === "/api/agents/self/router-balance-key") {
        mintCalls += 1;
        return Response.json({ router_key: BALANCE_KEY, router_base_url: ROUTER_BASE });
      }
      if (url.pathname === "/api/agents/self/router")
        return Response.json({
          ...usageResponse(),
          balance: { purchasedUsd: paid * 5, spentUsd: 0, remainingUsd: paid * 5 },
        });
      throw new Error(`Unexpected test URL ${url.origin}${url.pathname}`);
    });
    const deps = await linkedDeps(fetchImpl);
    const buyDeps = { ...deps, ...refillOptions(deps.wallets) };

    const first = await buyRouterBalance(buyDeps, 5);
    const second = await buyRouterBalance(buyDeps, 5);

    expect(first.receipt).toMatchObject({
      outcome: "paid",
      source: "router.topup",
      quote: { network: BASE_MAINNET_CAIP2, amountAtomic: "5000000" },
    });
    expect(first.balance).toEqual({ purchasedUsd: 5, spentUsd: 0, remainingUsd: 5 });
    expect(second.balance).toEqual({ purchasedUsd: 10, spentUsd: 0, remainingUsd: 10 });
    expect(mintCalls).toBe(1);
    expect(deps.secrets.entries[agentSecretAccounts("main").routerBalance]).toBe(BALANCE_KEY);
    await expectNoPublishLock(deps.wallets);
    expect(calls.filter(({ url }) => url.pathname === "/api/router/top-up/5")).toHaveLength(4);
    expect(
      calls
        .filter(({ url }) => url.host === "console.example")
        .every(({ authorization }) => authorization === `Bearer ${ACCESS_TOKEN}`),
    ).toBe(true);
    expect(
      calls.some(
        ({ url, authorization }) =>
          url.host === "console.example" && authorization === `Bearer ${BALANCE_KEY}`,
      ),
    ).toBe(false);
    expect(calls.filter(({ hasPayment }) => hasPayment)).toHaveLength(2);
  });

  it("keeps a mismatched Router base key out of the secret store after payment", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const request = input instanceof Request ? input : new Request(input);
      const url = new URL(request.url);
      if (url.origin === baseRpcOrigin) return payerRpc(input, init);
      if (url.pathname === "/api/router/top-up/1") {
        return request.headers.has("payment-signature") ? topupAccepted(1) : topupRequired(1);
      }
      if (url.pathname === "/api/agents/self/router-balance-key") {
        return Response.json({
          router_key: BALANCE_KEY,
          router_base_url: "https://other-router.example",
        });
      }
      if (url.pathname === "/api/agents/self/router") return Response.json(usageResponse());
      throw new Error(`Unexpected test URL ${url.origin}${url.pathname}`);
    });
    const deps = await linkedDeps(fetchImpl);

    await expect(
      buyRouterBalance({ ...deps, ...refillOptions(deps.wallets) }, 1),
    ).resolves.toMatchObject({
      receipt: { outcome: "paid" },
      warnings: [{ code: "router_key_unavailable" }, { code: "credit_pending" }],
    });
    expect(deps.secrets.entries[agentSecretAccounts("main").routerBalance]).toBeUndefined();
    expect(await readFile(join(deps.wallets.home, "receipts.jsonl"), "utf8")).toContain(
      '"outcome":"paid"',
    );
  });

  it("refreshes a rejected token while fetching the balance key after payment", async () => {
    let balanceKeyCalls = 0;
    const refreshedAccessToken = "test-refreshed-access-token";
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = new URL(request.url);
      if (url.origin === baseRpcOrigin) return payerRpc(input, init);
      if (url.pathname === "/api/router/top-up/1") {
        return request.headers.has("payment-signature") ? topupAccepted(1) : topupRequired(1);
      }
      if (url.pathname === "/api/agents/self/router-balance-key") {
        balanceKeyCalls += 1;
        if (balanceKeyCalls === 1) return new Response("expired", { status: 401 });
        expect(request.headers.get("authorization")).toBe(`Bearer ${refreshedAccessToken}`);
        return Response.json({ router_key: BALANCE_KEY, router_base_url: ROUTER_BASE });
      }
      if (url.pathname === "/oauth/token") {
        return Response.json({
          access_token: refreshedAccessToken,
          refresh_token: "test-refreshed-refresh-token",
          expires_in: 3600,
          scope: "mcp:call router.use",
        });
      }
      if (url.pathname === "/api/agents/self/router") return Response.json(usageResponse());
      throw new Error(`Unexpected test URL ${url.origin}${url.pathname}`);
    });
    const deps = await linkedDeps(fetchImpl);

    await expect(
      buyRouterBalance({ ...deps, ...refillOptions(deps.wallets) }, 1),
    ).resolves.toMatchObject({ balance: usageResponse().balance });
    expect(balanceKeyCalls).toBe(2);
    expect(deps.secrets.entries[agentSecretAccounts("main").routerBalance]).toBe(BALANCE_KEY);
  });
});

describe("Router purchase state resolution", () => {
  function pending(status: "prepared" | "signed" = "signed") {
    return {
      receiptId: "crashed-purchase",
      status,
      createdAt: NOW.toISOString(),
      tierUsd: 5 as const,
      link: agentLink(),
      network: BASE_MAINNET_CAIP2,
      amountAtomic: "5000000",
      ...(status === "prepared"
        ? {}
        : {
            authorization: {
              token: NETWORKS[BASE_MAINNET_CAIP2].usdc,
              from: privateKeyToAccount(PRIVATE_KEY).address,
              nonce: `0x${"ab".repeat(32)}` as Hex,
              validBefore: String(Math.floor(NOW.getTime() / 1000) - 120),
            },
          }),
    };
  }

  it("clears a purchase refused for insufficient USDC so it can be retried after funding", async () => {
    const deps = await linkedDeps(vi.fn());
    const options = { ...deps, ...refillOptions(deps.wallets) };
    const transport = purchaseTransport(deps.wallets.home, "key-store", ROUTER_BASE);

    await expect(
      buyRouterBalance({ ...options, fetchImpl: fundedRpc(transport.fetchImpl, 4_749_999n) }, 5),
    ).rejects.toMatchObject({ code: "insufficient_usdc" });
    expect(transport.calls.paid).toBe(0);
    const wallets = await WalletStore.open(deps.wallets.home);
    expect(wallets.entry("main")?.routerPendingPurchase).toBeUndefined();

    await expect(
      buyRouterBalance({ ...options, wallets, fetchImpl: transport.fetchImpl }, 5),
    ).resolves.toMatchObject({ receipt: { settlement: { outcome: "succeeded" } } });
    expect(transport.calls.paid).toBe(1);
  });

  it("clears a crash after prepared with no receipt on the next run", async () => {
    const deps = await linkedDeps(vi.fn());
    await deps.wallets.setRouterPendingPurchase("main", pending("prepared"));
    const transport = purchaseTransport(deps.wallets.home, "key-store", ROUTER_BASE);
    const wallets = await WalletStore.open(deps.wallets.home);
    await expect(
      buyRouterBalance(
        { ...deps, wallets, ...refillOptions(wallets), fetchImpl: transport.fetchImpl },
        5,
      ),
    ).resolves.toMatchObject({ receipt: { settlement: { outcome: "succeeded" } } });
    expect(transport.calls.paid).toBe(1);
  });

  it.each([false, true, "rpc-error", "unexpired", "margin"] as const)(
    "resolves signed authorization state %s without guessing from age",
    async (state) => {
      const deps = await linkedDeps(vi.fn());
      const record = pending();
      if (state === "unexpired" || state === "margin")
        record.authorization!.validBefore = String(
          Math.floor(NOW.getTime() / 1000) + (state === "margin" ? -5 : 120),
        );
      await deps.wallets.setRouterPendingPurchase("main", record);
      const transport = purchaseTransport(deps.wallets.home, "key-store", ROUTER_BASE);
      let rpcCalls = 0;
      const fetchImpl: typeof fetch = async (input, init) => {
        const request = input instanceof Request ? input : new Request(input, init);
        if (
          new URL(request.url).origin ===
          new URL(getDefaultConfig().networks[BASE_MAINNET_CAIP2]!.rpcUrl).origin
        ) {
          const body = (await request.clone().json()) as {
            id: number;
            method: string;
            params: [{ to: string; data: string }];
          };
          if (body.params[0].data.startsWith("0x70a08231")) {
            return transport.fetchImpl(input, init);
          }
          rpcCalls++;
          expect(body.method).toBe("eth_call");
          expect(body.params[0].to.toLowerCase()).toBe(record.authorization!.token.toLowerCase());
          expect(body.params[0].data).toContain(record.authorization!.nonce.slice(2));
          if (state === "rpc-error") throw new Error("RPC offline");
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: `0x${(state === true ? "1" : "0").padStart(64, "0")}`,
          });
        }
        return transport.fetchImpl(input, init);
      };
      const operation = buyRouterBalance({ ...deps, ...refillOptions(deps.wallets), fetchImpl }, 5);
      if (state === "rpc-error" || state === "unexpired" || state === "margin") {
        await expect(operation).rejects.toMatchObject({
          code: "refill_pending",
          message: expect.stringContaining(
            state === "rpc-error" ? "vapi router clear-pending --confirm-unpaid" : "2026-09-23T10:",
          ),
        });
        expect(transport.calls.paid).toBe(0);
      } else {
        const result = await operation;
        expect(result.receipt.settlement?.outcome).toBe("succeeded");
        expect(transport.calls.paid).toBe(state === true ? 0 : 1);
        if (state === true) expect(result.receipt.id).toBe(record.receiptId);
      }
      expect(rpcCalls).toBeGreaterThan(0);
    },
  );

  it("keeps the guard after an old-schema registry rewrite", async () => {
    const deps = await linkedDeps(vi.fn());
    const record = pending("prepared");
    await deps.wallets.setRouterPendingPurchase("main", record);
    const registry = JSON.parse(await readFile(join(deps.wallets.home, "wallets.json"), "utf8"));
    delete registry.wallets.main.routerPendingPurchase;
    await writeFile(join(deps.wallets.home, "wallets.json"), JSON.stringify(registry));
    const wallets = await WalletStore.open(deps.wallets.home);
    expect(wallets.entry("main")?.routerPendingPurchase).toEqual(record);
    expect(await readFile(join(wallets.home, "router-pending", "main.json"), "utf8")).toContain(
      record.receiptId,
    );
  });

  it.each(["prepared", "settled"] as const)(
    "migrates legacy registry %s evidence without resurrecting it after clear",
    async (status) => {
      const deps = await linkedDeps(vi.fn());
      const registryPath = join(deps.wallets.home, "wallets.json");
      const registry = JSON.parse(await readFile(registryPath, "utf8"));
      const record = { ...pending("prepared"), status };
      registry.wallets.main.routerPendingPurchase = record;
      await writeFile(registryPath, JSON.stringify(registry));
      const migrated = await WalletStore.open(deps.wallets.home);
      expect(migrated.entry("main")?.routerPendingPurchase).toMatchObject({
        receiptId: record.receiptId,
        status: status === "prepared" ? "unknown" : "settled",
      });
      expect(await readFile(join(migrated.home, "router-pending", "main.json"), "utf8")).toContain(
        record.receiptId,
      );
      await migrated.setRouterPendingPurchase("main", null, record.receiptId);
      // Simulate an older process rewriting its stale registry snapshot.
      await writeFile(registryPath, JSON.stringify(registry));
      expect(
        (await WalletStore.open(deps.wallets.home)).entry("main")?.routerPendingPurchase,
      ).toBeUndefined();
    },
  );

  it("keeps unsupported authorization recovery blocked with human guidance", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const deps = await linkedDeps(fetchImpl);
    await deps.wallets.setRouterPendingPurchase("main", { ...pending(), network: "eip155:999999" });
    await expect(
      buyRouterBalance({ ...deps, ...refillOptions(deps.wallets) }, 5),
    ).rejects.toMatchObject({
      code: "refill_pending",
      message: expect.stringContaining("vapi router clear-pending --confirm-unpaid"),
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("releases a reservation when the allowance already expired before payment", async () => {
    const deps = await linkedDeps(vi.fn());
    const transport = purchaseTransport(deps.wallets.home, "key-store", ROUTER_BASE);
    await expect(
      buyRouterBalance(
        {
          ...deps,
          ...refillOptions(deps.wallets),
          fetchImpl: transport.fetchImpl,
          allowanceExpiresAt: new Date(NOW.getTime() - 1),
        },
        5,
      ),
    ).rejects.toThrow(/allowance expired/iu);
    expect(
      (await WalletStore.open(deps.wallets.home)).entry("main")?.routerPendingPurchase,
    ).toBeUndefined();
    expect(transport.calls.paid).toBe(0);
  });

  it("does not sign if journaling the signed transition fails", async () => {
    const deps = await linkedDeps(vi.fn());
    const account = privateKeyToAccount(PRIVATE_KEY);
    const sign = vi.spyOn(account, "signTypedData");
    const original = deps.wallets.setRouterPendingPurchase.bind(deps.wallets);
    vi.spyOn(deps.wallets, "setRouterPendingPurchase").mockImplementation(
      async (name, record, expected) => {
        if (record?.status === "signed") throw new Error("signing journal unavailable");
        return original(name, record, expected);
      },
    );
    const transport = purchaseTransport(deps.wallets.home, "key-store", ROUTER_BASE);
    await expect(
      buyRouterBalance(
        { ...deps, ...refillOptions(deps.wallets), account, fetchImpl: transport.fetchImpl },
        5,
      ),
    ).rejects.toThrow("signing journal unavailable");
    expect(sign).not.toHaveBeenCalled();
    expect(transport.calls.paid).toBe(0);
  });

  it("rechecks the balance under reservation before auto-refilling", async () => {
    let usageCalls = 0;
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = new URL(request.url);
      if (url.pathname.endsWith("/v1/chat/completions"))
        return request.headers.get("authorization") === `Bearer ${ROUTER_KEY}`
          ? new Response("budget exceeded", { status: 402 })
          : Response.json({ choices: [{ message: { content: "existing balance" } }] });
      if (url.pathname === "/api/agents/self/router")
        return Response.json({
          ...usageResponse(),
          balance: ++usageCalls === 1 ? null : usageResponse().balance,
        });
      throw new Error(`Unexpected URL ${url}`);
    });
    const deps = await linkedDeps(fetchImpl, {
      routerRefill: { belowUsd: 1, tierUsd: 5 },
      balanceKey: BALANCE_KEY,
    });
    await expect(
      routerChat(
        { ...deps, refill: refillOptions(deps.wallets) },
        { model: "model", messages: [] },
      ),
    ).resolves.toMatchObject({ content: "existing balance" });
    expect(
      fetchImpl.mock.calls.some(([input]) =>
        String(input instanceof Request ? input.url : input).includes("top-up"),
      ),
    ).toBe(false);
    expect(
      (await WalletStore.open(deps.wallets.home)).entry("main")?.routerPendingPurchase,
    ).toBeUndefined();
  });

  it("journals public authorization evidence before the signer runs", async () => {
    const deps = await linkedDeps(vi.fn());
    const account = privateKeyToAccount(PRIVATE_KEY);
    const sign = vi.spyOn(account, "signTypedData").mockImplementation(async () => {
      const wallets = await WalletStore.open(deps.wallets.home);
      expect(wallets.entry("main")?.routerPendingPurchase).toMatchObject({
        status: "signed",
        network: BASE_MAINNET_CAIP2,
        authorization: {
          from: account.address,
          token: NETWORKS[BASE_MAINNET_CAIP2].usdc,
          nonce: expect.any(String),
          validBefore: expect.any(String),
        },
      });
      throw new Error("crash at signing");
    });
    const transport = purchaseTransport(deps.wallets.home, "key-store", ROUTER_BASE);
    await expect(
      buyRouterBalance(
        { ...deps, ...refillOptions(deps.wallets), account, fetchImpl: transport.fetchImpl },
        5,
      ),
    ).rejects.toThrow("crash at signing");
    expect(sign).toHaveBeenCalledOnce();
    expect(transport.calls.paid).toBe(0);
    const record = await readFile(join(deps.wallets.home, "router-pending", "main.json"), "utf8");
    expect(record).not.toContain("signature");
    expect(record).not.toContain(PRIVATE_KEY);
  });

  it.each([1, 10])(
    "two clients with stale low balance and a successful first purchase buy once (threshold %s)",
    async (belowUsd) => {
      let paid = 0;
      let decisions = 0;
      let bothDecided!: () => void;
      const barrier = new Promise<void>((resolve) => {
        bothDecided = resolve;
      });
      const zeroBalanceRpc: typeof fetch = async (input, init) => {
        const { id } = (await new Request(input, init).json()) as { id: number };
        return Response.json({ jsonrpc: "2.0", id, result: `0x${"0".repeat(64)}` });
      };
      const fetchImpl: typeof fetch = async (input, init) => {
        const request = input instanceof Request ? input : new Request(input, init);
        const url = new URL(request.url);
        if (
          url.pathname === "/gateway//v1/chat/completions" ||
          url.pathname.endsWith("/v1/chat/completions")
        ) {
          return request.headers.get("authorization") === `Bearer ${ROUTER_KEY}`
            ? new Response("budget exceeded", { status: 402 })
            : Response.json({ choices: [{ message: { content: "ok" } }] });
        }
        if (url.pathname === "/api/agents/self/router") {
          if (decisions++ < 2) {
            if (decisions === 2) bothDecided();
            await barrier;
            return Response.json({ ...usageResponse(), balance: null });
          }
          return Response.json({
            ...usageResponse(),
            balance: paid === 0 ? null : { purchasedUsd: 5, spentUsd: 0, remainingUsd: 5 },
          });
        }
        if (url.pathname === "/api/router/top-up/5") {
          if (!request.headers.has("payment-signature")) return topupRequired();
          paid++;
          return topupAccepted();
        }
        if (url.pathname === "/api/agents/self/router-balance-key")
          return Response.json({ router_key: BALANCE_KEY, router_base_url: ROUTER_BASE });
        return (paid === 0 ? payerRpc : zeroBalanceRpc)(input, init);
      };
      const deps = await linkedDeps(fetchImpl, { routerRefill: { belowUsd, tierUsd: 5 } });
      const other = await WalletStore.open(deps.wallets.home);
      const results = await Promise.all([
        routerChat(
          { ...deps, refill: refillOptions(deps.wallets) },
          { model: "model", messages: [] },
        ),
        routerChat(
          { ...deps, wallets: other, refill: refillOptions(other) },
          { model: "model", messages: [] },
        ),
      ]);
      expect(results.map((result) => result.content)).toEqual(["ok", "ok"]);
      expect(paid).toBe(1);
    },
  );
});

describe("confirmed Router purchases", () => {
  it("keeps settled evidence if completion is interrupted before clearing and the ledger is unavailable", async () => {
    const deps = await linkedDeps(vi.fn());
    const transport = purchaseTransport(deps.wallets.home, "receipt", ROUTER_BASE);
    const original = deps.wallets.setRouterPendingPurchase.bind(deps.wallets);
    vi.spyOn(deps.wallets, "setRouterPendingPurchase").mockImplementation(
      async (name, pending, expected) => {
        if (pending === null) throw new Error("crash before clearing");
        return original(name, pending, expected);
      },
    );
    const result = await buyRouterBalance(
      { ...deps, ...refillOptions(deps.wallets), fetchImpl: transport.fetchImpl },
      5,
    );
    const restarted = await WalletStore.open(deps.wallets.home);
    expect(restarted.entry("main")?.routerPendingPurchase).toMatchObject({
      status: "settled",
      receiptId: result.receipt.id,
      network: BASE_MAINNET_CAIP2,
      amountAtomic: "4750000",
      transaction: result.receipt.settlement!.transaction,
    });
  });

  it("recovers the original paid evidence after restart when the receipt ledger was unwritable", async () => {
    const deps = await linkedDeps(vi.fn(), { routerRefill: { belowUsd: 10, tierUsd: 5 } });
    const transport = purchaseTransport(deps.wallets.home, "receipt", ROUTER_BASE);
    const set = deps.secrets.set.bind(deps.secrets);
    const keyFailure = vi.spyOn(deps.secrets, "set").mockImplementation(async (name, value) => {
      if (name === agentSecretAccounts("main").routerBalance) throw new Error("private-key-error");
      await set(name, value);
    });
    const purchase = await buyRouterBalance(
      { ...deps, ...refillOptions(deps.wallets), fetchImpl: transport.fetchImpl },
      5,
    );
    expect(purchase.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "receipt_unavailable" }),
        expect.objectContaining({ code: "router_key_unavailable" }),
      ]),
    );
    keyFailure.mockRestore();
    const wallets = await WalletStore.open(deps.wallets.home);
    const account = vi.fn(async () => privateKeyToAccount(PRIVATE_KEY));
    const fetchImpl: typeof fetch = async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      if (new URL(request.url).host === "router.example") {
        expect(request.headers.get("authorization")).toBe("Bearer test-balance-key");
        return Response.json({ choices: [{ message: { content: "recovered" } }] });
      }
      return await transport.fetchImpl(input, init);
    };
    await expect(
      routerChat(
        { ...deps, wallets, fetchImpl, refill: { ...refillOptions(wallets), account } },
        { model: "model", messages: [] },
      ),
    ).resolves.toMatchObject({
      content: "recovered",
      refill: {
        receipt: {
          id: purchase.receipt.id,
          timestamp: purchase.receipt.timestamp,
          quote: { network: BASE_MAINNET_CAIP2, amountAtomic: "4750000" },
          settlement: {
            outcome: "succeeded",
            transaction: purchase.receipt.settlement!.transaction,
          },
        },
      },
    });
    expect(transport.calls.paid).toBe(1);
    expect(account).not.toHaveBeenCalled();
    expect(
      (await WalletStore.open(wallets.home)).entry("main")?.routerPendingPurchase,
    ).toMatchObject({
      status: "settled",
      receiptId: purchase.receipt.id,
      transaction: purchase.receipt.settlement!.transaction,
      authorization: { from: purchase.receipt.payer, nonce: purchase.receipt.authorization!.nonce },
    });
    await rm(join(wallets.home, "receipts.jsonl"), { recursive: true });
    await routerChat({ ...deps, wallets, fetchImpl }, { model: "model", messages: [] });
    const rows = await readReceipts(join(wallets.home, "receipts.jsonl"));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: purchase.receipt.id,
      payer: purchase.receipt.payer,
      authorization: purchase.receipt.authorization,
    });
    expect(
      (await WalletStore.open(wallets.home)).entry("main")?.routerPendingPurchase,
    ).toBeUndefined();
  });

  it("does not pay when the durable reservation cannot be written", async () => {
    const deps = await linkedDeps(vi.fn());
    const transport = purchaseTransport(deps.wallets.home, "key", ROUTER_BASE);
    Object.assign(deps.wallets, {
      setRouterPendingPurchase: async () => {
        throw new Error("pending storage unavailable");
      },
    });
    await expect(
      buyRouterBalance(
        { ...deps, ...refillOptions(deps.wallets), fetchImpl: transport.fetchImpl },
        5,
      ),
    ).rejects.toBeDefined();
    expect(transport.calls.paid).toBe(0);
  });

  it("serializes unresolved purchase ownership across independent wallet clients", async () => {
    const deps = await linkedDeps(vi.fn());
    const transport = purchaseTransport(deps.wallets.home, "key", ROUTER_BASE);
    const other = await WalletStore.open(deps.wallets.home);
    const results = await Promise.allSettled([
      buyRouterBalance(
        { ...deps, ...refillOptions(deps.wallets), fetchImpl: transport.fetchImpl },
        5,
      ),
      buyRouterBalance(
        { ...deps, wallets: other, ...refillOptions(other), fetchImpl: transport.fetchImpl },
        5,
      ),
    ]);
    expect(transport.calls.paid).toBe(1);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.find((result) => result.status === "rejected")).toMatchObject({
      reason: { code: "refill_pending" },
    });
  });

  it.each(["receipt", "key-store"] as const)(
    "returns the confirmed receipt when %s persistence fails",
    async (failure) => {
      const deps = await linkedDeps(vi.fn());
      const transport = purchaseTransport(deps.wallets.home, failure, ROUTER_BASE);
      if (failure === "key-store") {
        const set = deps.secrets.set.bind(deps.secrets);
        vi.spyOn(deps.secrets, "set").mockImplementation(async (account, value) => {
          if (account === agentSecretAccounts("main").routerBalance)
            throw new Error("private-store-error-must-not-leak");
          await set(account, value);
        });
      }
      const result = await buyRouterBalance(
        { ...deps, ...refillOptions(deps.wallets), fetchImpl: transport.fetchImpl },
        5,
      );
      expect(transport.calls.paid).toBe(1);
      expect(result.receipt).toMatchObject({
        outcome: "paid",
        settlement: { outcome: "succeeded" },
      });
      expect(result.warnings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: failure === "receipt" ? "receipt_unavailable" : "router_key_unavailable",
          }),
        ]),
      );
      if (failure === "receipt") {
        expect(
          (await WalletStore.open(deps.wallets.home)).entry("main")?.routerPendingPurchase,
        ).toMatchObject({
          status: "settled",
          receiptId: result.receipt.id,
          transaction: result.receipt.settlement!.transaction,
          authorization: { from: result.receipt.payer, nonce: result.receipt.authorization!.nonce },
        });
      }
      expect(JSON.stringify(result)).not.toContain("private-store-error-must-not-leak");
    },
  );

  it.each(["audit", "key", "balance", "all", "response"] as const)(
    "returns the paid receipt when %s follow-up fails",
    async (failure) => {
      const deps = await linkedDeps(vi.fn());
      const { fetchImpl, calls } = purchaseTransport(deps.wallets.home, failure, ROUTER_BASE);
      const result = await buyRouterBalance(
        { ...deps, ...refillOptions(deps.wallets), fetchImpl },
        5,
      );
      expect(calls.paid).toBe(1);
      expect(result.receipt).toMatchObject({
        outcome: "paid",
        settlement: { outcome: "succeeded" },
        quote: { amountAtomic: "4750000" },
      });
      expect(result).toMatchObject({
        warnings:
          failure === "all"
            ? [
                { code: "audit_unavailable" },
                { code: "router_key_unavailable" },
                { code: "balance_unavailable" },
                { code: "credit_pending" },
              ]
            : [
                {
                  code:
                    failure === "response"
                      ? "purchase_response_unavailable"
                      : failure === "audit"
                        ? "audit_unavailable"
                        : failure === "key"
                          ? "router_key_unavailable"
                          : "balance_unavailable",
                },
                ...(failure === "key" || failure === "balance" ? [{ code: "credit_pending" }] : []),
              ],
      });
      expect(calls.key).toBe(1);
      expect(calls.balance).toBe(2);
      expect(result.balance).toEqual(
        failure === "balance" || failure === "all"
          ? null
          : { purchasedUsd: 5, spentUsd: 0, remainingUsd: 5 },
      );
      expect((await readReceipts(join(deps.wallets.home, "receipts.jsonl")))[0]?.id).toBe(
        result.receipt.id,
      );
      expect(JSON.stringify(result)).not.toContain("private-follow-up-error-must-not-leak");
    },
  );
});

describe("console Router endpoints", () => {
  it("parses Router usage and owner stake contracts", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/agents/self/router") return Response.json(usageResponse());
      if (url.pathname === "/api/agents/self/stake") {
        return Response.json({
          owner: OWNER,
          epoch: 42,
          stake: "1000000000000000000",
          computeTodayUsd: 5,
          stakeUrl: "https://console.example/stake",
        });
      }
      throw new Error(`Unexpected test URL ${url.origin}${url.pathname}`);
    });
    const deps = await linkedDeps(fetchImpl);

    await expect(routerUsage(deps)).resolves.toEqual(usageResponse());
    await expect(ownerStake(deps)).resolves.toEqual({
      owner: OWNER,
      stake: "1000000000000000000",
      computeTodayUsd: 5,
      stakeUrl: "https://console.example/stake",
    });
  });

  it("explains when stake status requires an agent link", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      expect(String(input)).toBe(`${API_BASE}/api/agents/self/stake`);
      expect(init?.method).toBe("GET");
      expect(new Headers(init?.headers).get("authorization")).toMatch(/^Bearer /u);
      return Response.json({ error: "forbidden" }, { status: 403 });
    });

    await expect(stakeStatus(await linkedDeps(fetchImpl))).rejects.toMatchObject({
      code: "http",
      status: 403,
      message:
        "Stake status is read through an agent link. Link this wallet with vapi login (MCP: auth.link).",
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it.each([
    ["a proxy page", "<html>Forbidden</html>"],
    ["another error code", JSON.stringify({ error: "other" })],
    ["an oversized response", JSON.stringify({ error: "forbidden", padding: "x".repeat(5000) })],
  ])("keeps the HTTP message for a stake 403 with %s", async (_case, body) => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(body, { status: 403 }));

    await expect(stakeStatus(await linkedDeps(fetchImpl))).rejects.toMatchObject({
      code: "http",
      status: 403,
      message: "The vAPI stake request returned HTTP 403.",
    });
  });

  it("keeps the existing sign-in message on a stake 401", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (input) =>
      String(input).endsWith("/oauth/token")
        ? Response.json({ error: "invalid_grant" }, { status: 400 })
        : Response.json({ error: "unauthorized" }, { status: 401 }),
    );
    await expect(stakeStatus(await linkedDeps(fetchImpl))).rejects.toMatchObject({
      code: "not_linked",
      message: AGENT_LINK_REVOKED_MESSAGE,
    });
    expect(fetchImpl.mock.calls.map(([input]) => new URL(String(input)).pathname)).toEqual([
      "/api/agents/self/stake",
      "/oauth/token",
    ]);
  });

  it("projects owner stake into the public status in CLI JSON field order", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      expect(String(input)).toBe(`${API_BASE}/api/agents/self/stake`);
      return Response.json({
        owner: OWNER,
        epoch: 42,
        stake: "1500000000000000000",
        computeTodayUsd: 2.5,
        stakeUrl: "https://untrusted.example/stake",
        extra: "hidden",
      });
    });

    const result = await stakeStatus(await linkedDeps(fetchImpl));
    expect(result).toEqual({
      owner: OWNER,
      stake: "1500000000000000000",
      stakeFormatted: "1.5",
      computeTodayUsd: 2.5,
      stakeUrl: STAKE_URL,
    });
    expect(Object.keys(result)).toEqual([
      "owner",
      "stake",
      "stakeFormatted",
      "computeTodayUsd",
      "stakeUrl",
    ]);
    expect(result).not.toHaveProperty("extra");
  });

  it("maps an agentFetch not_linked error to RouterClientError", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const deps = await linkedDeps(fetchImpl);
    await deps.secrets.remove(agentSecretAccounts("main").tokens);

    await expect(routerUsage(deps)).rejects.toMatchObject({
      name: "RouterClientError",
      code: "not_linked",
      message: "Not linked. Run vapi login.",
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("stores a rotated key, updates the Router base, and returns undefined", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input));
      expect(url.pathname).toBe("/api/agents/self/router-key");
      expect(init?.method).toBe("POST");
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${ACCESS_TOKEN}`);
      expect(new Headers(init?.headers).get("authorization")).not.toBe(`Bearer ${ROUTER_KEY}`);
      return Response.json({
        router_key: "sk-test-rotated-key",
        router_base_url: "https://new-router.example/base/",
      });
    });
    const deps = await linkedDeps(fetchImpl);

    await expect(rotateRouterKey(deps)).resolves.toBeUndefined();

    const accounts = agentSecretAccounts("main");
    expect(deps.secrets.entries[accounts.routerStake]).toBe("sk-test-rotated-key");
    await deps.wallets.reload();
    expect(deps.wallets.entry("main")?.link?.routerBaseUrl).toBe(
      "https://new-router.example/base/",
    );
    await expectNoPublishLock(deps.wallets);
  });

  it("refuses an invalid rotated Router base without storing the returned key", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({
        router_key: "sk-test-rotated-key",
        router_base_url: "https://user:password@router.example",
      }),
    );
    const deps = await linkedDeps(fetchImpl);

    await expect(rotateRouterKey(deps)).rejects.toMatchObject({ code: "http" });
    expect(deps.secrets.setCalls).toEqual([]);
    expect(deps.secrets.entries[agentSecretAccounts("main").routerStake]).toBe(ROUTER_KEY);
  });

  it("does not apply an old rotation response after the wallet is relinked", async () => {
    let rotationRequested!: () => void;
    const requestStarted = new Promise<void>((resolve) => {
      rotationRequested = resolve;
    });
    let releaseRotation!: () => void;
    const rotationGate = new Promise<void>((resolve) => {
      releaseRotation = resolve;
    });
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname !== "/api/agents/self/router-key") {
        throw new Error(`Unexpected test URL ${url.origin}${url.pathname}`);
      }
      rotationRequested();
      await rotationGate;
      return Response.json({
        router_key: "sk-test-stale-rotation-key",
        router_base_url: "https://stale-router.example",
      });
    });
    const deps = await linkedDeps(fetchImpl);
    const rotation = rotateRouterKey(deps);
    await requestStarted;

    const newOwner = "0x2222222222222222222222222222222222222222" as const;
    const newRouterKey = "sk-test-new-owner-key";
    const newRouterBaseUrl = "https://new-owner-router.example";
    await saveAgentLink({
      secrets: deps.secrets,
      wallets: deps.wallets,
      wallet: "main",
      start: {
        clientId: agentLink().clientId,
        deviceCode: "new-device-code",
        userCode: "NEW-CODE",
        verificationUri: `${API_BASE}/link`,
        verificationUriComplete: `${API_BASE}/link?code=NEW-CODE`,
        expiresIn: 600,
        interval: 5,
        autoApproved: false,
      },
      result: {
        tokens: {
          accessToken: "new-owner-access-token",
          refreshToken: "new-owner-refresh-token",
          expiresAt: Number.MAX_SAFE_INTEGER,
          scopes: ["mcp:call", "router.use"],
        },
        owner: newOwner,
        routerKey: newRouterKey,
        routerBaseUrl: newRouterBaseUrl,
      },
      apiBase: API_BASE,
      label: "new owner",
    });
    releaseRotation();

    await expect(rotation).rejects.toMatchObject({
      code: "http",
      message: "The agent link changed during Router key rotation.",
    });
    await deps.wallets.reload();
    expect(deps.wallets.entry("main")?.link).toMatchObject({
      owner: newOwner,
      routerBaseUrl: newRouterBaseUrl,
    });
    expect(deps.secrets.entries[agentSecretAccounts("main").routerStake]).toBe(newRouterKey);
  });
});

describe("listRouterModels", () => {
  it("lists models without an Authorization header", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      expect(String(input)).toBe(`${API_BASE}/api/router/models`);
      expect(new Headers(init?.headers).has("authorization")).toBe(false);
      return Response.json({ models: [{ id: "provider/model", context_window: 128_000 }] });
    });

    await expect(listRouterModels({ apiBase: `${API_BASE}/`, fetchImpl })).resolves.toEqual([
      { id: "provider/model", context_window: 128_000 },
    ]);
  });
});

describe("Router transport failures", () => {
  // A guarded transport whose DNS answers with a proxy fake-IP, as on a machine
  // behind a local proxy or container egress gateway.
  const fakeIpFetch = () =>
    createPublicFetch({
      allowPrivateNetwork: false,
      lookup: vi.fn<LookupFn>().mockResolvedValue(["198.18.0.1"]),
    });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  function withoutProxy(): void {
    for (const name of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"]) {
      vi.stubEnv(name, "");
    }
  }

  it("says why the model request never reached vAPI", async () => {
    withoutProxy();
    await expect(
      listRouterModels({ apiBase: `${API_BASE}/`, fetchImpl: fakeIpFetch() }),
    ).rejects.toMatchObject({
      name: "RouterClientError",
      code: "http",
      message: "The vAPI Router model request failed: console.example is not a public address.",
    });
  });

  it("says why the usage request never reached vAPI", async () => {
    withoutProxy();
    const deps = await linkedDeps(fakeIpFetch());

    await expect(routerUsage(deps)).rejects.toMatchObject({
      name: "RouterClientError",
      code: "http",
      message: "The vAPI Router usage request failed: console.example is not a public address.",
    });
  });

  it("says why the chat request never reached the Router", async () => {
    withoutProxy();
    const deps = await linkedDeps(fakeIpFetch());

    await expect(routerChat(deps, { model: "model", messages: [] })).rejects.toMatchObject({
      name: "RouterClientError",
      code: "http",
      message: "The vAPI Router request failed: router.example is not a public address.",
    });
  });

  it("names the host only, never the path or query", async () => {
    withoutProxy();
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    });

    const error = await listRouterModels({
      apiBase: "https://console.example/base?token=secret",
      fetchImpl,
    }).catch((caught: unknown) => caught);

    expect(error).toMatchObject({
      message:
        "The vAPI Router model request failed: could not connect to console.example (ECONNREFUSED).",
    });
    expect(String((error as Error).message)).not.toContain("secret");
  });
});

describe("routerCredentials", () => {
  it("returns the selected account's balance key and Router URL without a request or purchase", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const deps = await linkedDeps(fetchImpl, { balanceKey: BALANCE_KEY });
    deps.secrets.entries[agentSecretAccounts("other").routerBalance] = "other-account-key";
    await expect(routerCredentials(deps, { funding: "balance" })).resolves.toEqual({
      baseURL: "https://router.example/gateway/v1",
      apiKey: BALANCE_KEY,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(deps.secrets.setCalls).toEqual([]);
    await expect(routerCredentials(deps)).resolves.toMatchObject({ apiKey: ROUTER_KEY });
  });

  it("does not substitute another account's key or the Compute key when a balance key is absent", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const deps = await linkedDeps(fetchImpl);
    deps.secrets.entries[agentSecretAccounts("other").routerBalance] = BALANCE_KEY;
    await expect(routerCredentials(deps, { funding: "balance" })).rejects.toMatchObject({
      code: "no_router_key",
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(deps.secrets.setCalls).toEqual([]);
  });

  it("rejects balance credentials without an available secret store", async () => {
    const deps = await linkedDeps(vi.fn(), { balanceKey: BALANCE_KEY, available: false });
    await expect(routerCredentials(deps, { funding: "balance" })).rejects.toMatchObject({
      code: "no_router_key",
    });
  });

  it("returns the OpenAI-compatible base URL and stored stake key", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const deps = await linkedDeps(fetchImpl, {
      link: agentLink({ routerBaseUrl: undefined }),
    });

    await expect(routerCredentials(deps)).resolves.toEqual({
      baseURL: `${DEFAULT_ROUTER_BASE_URL}/v1`,
      apiKey: ROUTER_KEY,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("Router purchase credit and receipt guards", () => {
  it.each([
    { baseline: 0.1, purchased: 5.099999, retired: false },
    { baseline: 0.1, purchased: 5.1 - 1e-14, retired: true },
    { baseline: 0.1, purchased: 5.1, retired: true },
    { baseline: Number.MAX_VALUE, purchased: Number.MAX_VALUE, retired: false },
  ])(
    "requires actual purchased credit beyond baseline $baseline (usage $purchased)",
    async ({ baseline, purchased, retired }) => {
      const deps = await linkedDeps(vi.fn());
      await deps.wallets.setRouterPendingPurchase("main", {
        receiptId: "float-credit",
        status: "settled",
        createdAt: NOW.toISOString(),
        tierUsd: 5,
        link: agentLink(),
        baselinePurchasedUsd: baseline,
        amountAtomic: "5000000",
        network: BASE_MAINNET_CAIP2,
      });
      const transport = purchaseTransport(deps.wallets.home, "key-store", ROUTER_BASE);
      const fetchImpl: typeof fetch = async (input, init) => {
        const req = input instanceof Request ? input : new Request(input, init);
        if (new URL(req.url).pathname === "/api/agents/self/router")
          return Response.json({
            ...usageResponse(),
            balance: { purchasedUsd: purchased, spentUsd: purchased, remainingUsd: 0 },
          });
        return transport.fetchImpl(input, init);
      };
      const result = await buyRouterBalance(
        { ...deps, ...refillOptions(deps.wallets), fetchImpl },
        5,
      );
      expect(result.receipt.id).toBe("float-credit");
      expect(transport.calls.paid).toBe(0);
      expect(
        (await WalletStore.open(deps.wallets.home)).entry("main")?.routerPendingPurchase ===
          undefined,
      ).toBe(retired);
    },
  );

  it("keeps a signed journal when the settled transition cannot be written", async () => {
    const deps = await linkedDeps(vi.fn());
    const transport = purchaseTransport(deps.wallets.home, "key-store", ROUTER_BASE);
    const save = deps.wallets.setRouterPendingPurchase.bind(deps.wallets);
    const failure = vi
      .spyOn(deps.wallets, "setRouterPendingPurchase")
      .mockImplementation(async (name, pending, expected) => {
        if (pending?.status === "settled") throw new Error("disk unavailable");
        return save(name, pending, expected);
      });
    const options = { ...deps, ...refillOptions(deps.wallets), fetchImpl: transport.fetchImpl };
    const purchase = await buyRouterBalance(options, 5);
    expect(purchase.warnings).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "payment_followup_unavailable" })]),
    );
    expect(
      (await WalletStore.open(deps.wallets.home)).entry("main")?.routerPendingPurchase?.status,
    ).toBe("signed");
    expect(await deps.wallets.routerCompletedPurchase("main")).toBeUndefined();
    failure.mockRestore();
    // Recovery runs before the tier check, so lowered caps cannot strand the signed purchase.
    const lowered = { ...options, caps: { perCallAtomic: "1000000", perDayAtomic: "1000000" } };
    await expect(buyRouterBalance(lowered, 5)).resolves.toMatchObject({
      receipt: { id: purchase.receipt.id },
    });
    expect(transport.calls.paid).toBe(1);
    expect(
      (await WalletStore.open(deps.wallets.home)).entry("main")?.routerPendingPurchase,
    ).toBeUndefined();
  });

  it("ensures one durable settled receipt for explicit human retirement", async () => {
    const deps = await linkedDeps(vi.fn());
    const record = {
      receiptId: "human-retirement",
      status: "settled" as const,
      createdAt: NOW.toISOString(),
      tierUsd: 5 as const,
      link: agentLink(),
      network: BASE_MAINNET_CAIP2,
      amountAtomic: "4750000",
      transaction: `0x${"cd".repeat(32)}`,
      authorization: {
        token: NETWORKS[BASE_MAINNET_CAIP2].usdc,
        from: privateKeyToAccount(PRIVATE_KEY).address,
        nonce: `0x${"ab".repeat(32)}`,
        validBefore: "1",
      },
    };
    await deps.wallets.setRouterPendingPurchase("main", record);
    await deps.wallets.withRouterPurchaseLock("main", async () => {
      const first = await ensureRouterPurchaseReceipt(deps, record);
      expect(first).toMatchObject({
        appended: true,
        receipt: {
          id: record.receiptId,
          payer: record.authorization.from,
          authorization: { nonce: record.authorization.nonce },
          quote: {
            amountAtomic: "4750000",
            asset: record.authorization.token,
            network: BASE_MAINNET_CAIP2,
          },
          settlement: { outcome: "succeeded", transaction: record.transaction },
        },
      });
      expect(await ensureRouterPurchaseReceipt(deps, record)).toEqual({
        receipt: first.receipt,
        appended: false,
      });
    });
    expect(await readReceipts(join(deps.wallets.home, "receipts.jsonl"))).toHaveLength(1);
    expect(deps.wallets.entry("main")?.routerPendingPurchase).toEqual(record);
  });

  it("preserves earlier receipt metadata and payment evidence when appending a settlement revision", async () => {
    const deps = await linkedDeps(vi.fn());
    const record = {
      receiptId: "preserved-revision",
      status: "settled" as const,
      createdAt: NOW.toISOString(),
      tierUsd: 5 as const,
      link: agentLink(),
      network: BASE_MAINNET_CAIP2,
      amountAtomic: "5000000",
      transaction: `0x${"cd".repeat(32)}`,
      authorization: {
        token: NETWORKS[BASE_MAINNET_CAIP2].usdc,
        from: privateKeyToAccount(PRIVATE_KEY).address,
        nonce: `0x${"ab".repeat(32)}`,
        validBefore: "1",
      },
    };
    const earlier: Receipt = {
      id: record.receiptId,
      timestamp: "2026-09-23T09:00:00.000Z",
      wallet: "main",
      resourceUrl: `${API_BASE}/api/router/top-up/5`,
      source: "router.topup",
      method: "POST",
      status: 200,
      payer: PAY_TO,
      quote: { network: BASE_MAINNET_CAIP2, amountAtomic: "4750000", payTo: PAY_TO },
      authorization: { from: PAY_TO, nonce: `0x${"ef".repeat(32)}`, validBefore: "2" },
      outcome: "settlement_unknown",
      settlement: { outcome: "unknown" },
      provenance: [{ source: "router.topup" }],
      retry: 1,
    };
    const path = join(deps.wallets.home, "receipts.jsonl");
    await appendReceipt(earlier, path);
    const { receipt, appended } = await ensureRouterPurchaseReceipt(deps, record);
    expect(appended).toBe(true);
    expect(receipt).toEqual({
      ...earlier,
      outcome: "paid",
      settlement: {
        outcome: "succeeded",
        transaction: record.transaction,
        explorerUrl: `https://basescan.org/tx/${record.transaction}`,
        evidence: { network: BASE_MAINNET_CAIP2 },
      },
    });
    expect(await ensureRouterPurchaseReceipt(deps, record)).toEqual({ receipt, appended: false });
    expect(await readReceipts(path)).toEqual([receipt]);
    expect((await readFile(path, "utf8")).trim().split("\n")).toHaveLength(2);
  });

  const request = { model: "model", messages: [] };

  it("does not pay again across repeated failed chats until credit is established", async () => {
    const deps = await linkedDeps(vi.fn(), { routerRefill: { belowUsd: 1, tierUsd: 5 } });
    const transport = purchaseTransport(deps.wallets.home, "key-store", ROUTER_BASE, {
      creditNeverAppears: true,
    });
    let purchasedUsd = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const url = new URL(req.url);
      if (url.host === "router.example")
        return new Response("Budget has been exceeded", { status: 429 });
      if (url.pathname === "/api/agents/self/router")
        return Response.json({
          ...usageResponse(),
          balance: { purchasedUsd, spentUsd: purchasedUsd, remainingUsd: 0 },
        });
      return transport.fetchImpl(input, init);
    };
    const options = { ...deps, fetchImpl, refill: refillOptions(deps.wallets) };
    for (let attempt = 0; attempt < 3; attempt++) {
      await expect(routerChat(options, request)).rejects.toMatchObject({
        code: "refill_pending",
        refill: {
          warnings: expect.arrayContaining([
            { code: "credit_pending", message: expect.stringContaining("no new payment was made") },
          ]),
        },
      });
    }
    expect(transport.calls.paid).toBe(1);
    let pending = (await WalletStore.open(deps.wallets.home)).entry("main")?.routerPendingPurchase;
    expect(pending).toMatchObject({ status: "settled", baselinePurchasedUsd: 0 });
    const manual = await buyRouterBalance({ ...options, ...refillOptions(deps.wallets) }, 5);
    expect(manual.receipt.id).toBe(pending!.receiptId);
    expect(transport.calls.paid).toBe(1);
    purchasedUsd = 5;
    await expect(routerChat(options, request)).rejects.toMatchObject({ code: "refill_pending" });
    expect(
      (await WalletStore.open(deps.wallets.home)).entry("main")?.routerPendingPurchase,
    ).toBeUndefined();
    await expect(routerChat(options, request)).rejects.toMatchObject({ code: "refill_pending" });
    expect(transport.calls.paid).toBe(2);
    pending = (await WalletStore.open(deps.wallets.home)).entry("main")?.routerPendingPurchase;
    expect(pending).toMatchObject({ status: "settled", baselinePurchasedUsd: 5 });
  });

  it("requires a successful balance chat for legacy credit without a baseline", async () => {
    const deps = await linkedDeps(vi.fn());
    const record = {
      receiptId: "credit-proof",
      status: "settled" as const,
      createdAt: NOW.toISOString(),
      tierUsd: 5 as const,
      link: agentLink(),
      network: BASE_MAINNET_CAIP2,
      amountAtomic: "5000000",
    };
    await deps.wallets.setRouterPendingPurchase("main", record);
    const transport = purchaseTransport(deps.wallets.home, "key-store", ROUTER_BASE);
    let succeeds = false;
    const fetchImpl: typeof fetch = async (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const url = new URL(req.url);
      if (url.host === "router.example") {
        expect(req.headers.get("authorization")).toBe("Bearer test-balance-key");
        return succeeds
          ? Response.json({ choices: [{ message: { content: "ok" } }] })
          : new Response("Budget has been exceeded", { status: 429 });
      }
      if (url.pathname === "/api/agents/self/router") return Response.json(usageResponse());
      return transport.fetchImpl(input, init);
    };
    await expect(routerChat({ ...deps, fetchImpl }, request)).rejects.toMatchObject({
      code: "refill_pending",
    });
    expect(
      (await WalletStore.open(deps.wallets.home)).entry("main")?.routerPendingPurchase?.receiptId,
    ).toBe(record.receiptId);
    succeeds = true;
    const result = await routerChat({ ...deps, fetchImpl }, request);
    expect(result.keyUsed).toBe("balance");
    expect(result.refill?.warnings?.some(({ code }) => code === "credit_pending")).not.toBe(true);
    expect(
      (await WalletStore.open(deps.wallets.home)).entry("main")?.routerPendingPurchase,
    ).toBeUndefined();
  });

  it("retires from same-owner usage after relinking and permits another low-balance purchase", async () => {
    const deps = await linkedDeps(vi.fn());
    const record = {
      receiptId: "relinked-credit",
      status: "settled" as const,
      createdAt: NOW.toISOString(),
      tierUsd: 5 as const,
      link: agentLink({ owner: "0xabcdefabcdefabcdefabcdefabcdefabcdefabcd" }),
      network: BASE_MAINNET_CAIP2,
      amountAtomic: "5000000",
      baselinePurchasedUsd: 0,
    };
    await deps.wallets.setRouterPendingPurchase("main", record);
    await deps.wallets.setLink(
      "main",
      agentLink({
        clientId: "new-client",
        linkedAt: "2026-09-23T11:00:00.000Z",
        label: "new label",
        scopes: ["router.use"],
        owner: "0xABCDEFABCDEFABCDEFABCDEFABCDEFABCDEFABCD",
      }),
    );
    const transport = purchaseTransport(deps.wallets.home, "key-store", ROUTER_BASE);
    const fetchImpl: typeof fetch = async (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const url = new URL(req.url);
      if (url.host === "router.example")
        return new Response("Budget has been exceeded", { status: 429 });
      if (url.pathname === "/api/agents/self/router")
        return Response.json({
          ...usageResponse(),
          balance: { purchasedUsd: 5, spentUsd: 5, remainingUsd: 0 },
        });
      return transport.fetchImpl(input, init);
    };
    const options = { ...deps, fetchImpl, ...refillOptions(deps.wallets) };
    await expect(routerChat(options, request)).rejects.toMatchObject({ code: "refill_pending" });
    expect(
      (await WalletStore.open(deps.wallets.home)).entry("main")?.routerPendingPurchase,
    ).toBeUndefined();
    expect(transport.calls.paid).toBe(0);
    await buyRouterBalance(options, 5);
    expect(transport.calls.paid).toBe(1);
  });

  it("syncs an existing succeeded receipt before clearing the journal from usage", async () => {
    const deps = await linkedDeps(vi.fn());
    const record = {
      receiptId: "existing-durable",
      status: "settled" as const,
      createdAt: NOW.toISOString(),
      tierUsd: 5 as const,
      link: agentLink(),
      network: BASE_MAINNET_CAIP2,
      amountAtomic: "5000000",
      baselinePurchasedUsd: 0,
    };
    await deps.wallets.setRouterPendingPurchase("main", record);
    await ensureRouterPurchaseReceipt(deps, record);
    const events: string[] = [];
    __setReceiptTestHooks({
      afterSync: (path) => {
        events.push(path.endsWith("receipts.jsonl") ? "file-sync" : "directory-sync");
      },
    });
    const original = deps.wallets.setRouterPendingPurchase.bind(deps.wallets);
    vi.spyOn(deps.wallets, "setRouterPendingPurchase").mockImplementation(
      async (wallet, pending, expected) => {
        if (pending === null) {
          expect(events).toEqual(["file-sync", "directory-sync"]);
          events.push("clear");
        }
        return await original(wallet, pending, expected);
      },
    );
    const transport = purchaseTransport(deps.wallets.home, "key-store", ROUTER_BASE);
    const fetchImpl: typeof fetch = async (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      if (new URL(req.url).pathname === "/api/agents/self/router")
        return Response.json(usageResponse());
      return transport.fetchImpl(input, init);
    };
    const result = await buyRouterBalance(
      { ...deps, fetchImpl, ...refillOptions(deps.wallets) },
      5,
    );
    expect(result.warnings?.some(({ code }) => code === "credit_pending")).not.toBe(true);
    expect(events).toEqual(["file-sync", "directory-sync", "clear"]);
    expect(transport.calls.paid).toBe(0);
    expect(
      (await WalletStore.open(deps.wallets.home)).entry("main")?.routerPendingPurchase,
    ).toBeUndefined();
  });

  it("retries a failed receipt creation directory sync before retiring a settled purchase", async () => {
    const deps = await linkedDeps(vi.fn());
    const record = {
      receiptId: "creation-directory-failure",
      status: "settled" as const,
      createdAt: NOW.toISOString(),
      tierUsd: 5 as const,
      link: agentLink(),
      network: BASE_MAINNET_CAIP2,
      amountAtomic: "5000000",
      baselinePurchasedUsd: 0,
    };
    await deps.wallets.setRouterPendingPurchase("main", record);
    const path = join(deps.wallets.home, "receipts.jsonl");
    let fail = true;
    let directorySyncs = 0;
    __setReceiptTestHooks({
      beforeSync: (target) => {
        if (target === deps.wallets.home) {
          directorySyncs += 1;
          if (fail) throw new Error("receipt directory sync failed");
        }
      },
    });
    await expect(ensureRouterPurchaseReceipt(deps, record)).resolves.toMatchObject({
      receipt: { id: record.receiptId },
      appended: true,
    });
    expect(directorySyncs).toBe(1);
    expect(await readReceipts(path)).toMatchObject([
      { id: record.receiptId, settlement: { outcome: "succeeded" } },
    ]);
    const transport = purchaseTransport(deps.wallets.home, "key-store", ROUTER_BASE);
    const fetchImpl: typeof fetch = async (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      if (new URL(req.url).pathname === "/api/agents/self/router")
        return Response.json(usageResponse());
      return transport.fetchImpl(input, init);
    };
    const options = { ...deps, fetchImpl, ...refillOptions(deps.wallets) };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const before = directorySyncs;
      const result = await buyRouterBalance(options, 5);
      expect(directorySyncs).toBeGreaterThan(before);
      expect(result.warnings).toEqual(
        expect.arrayContaining([expect.objectContaining({ code: "credit_pending" })]),
      );
      expect(
        (await WalletStore.open(deps.wallets.home)).entry("main")?.routerPendingPurchase,
      ).toMatchObject({ receiptId: record.receiptId, status: "settled" });
    }
    fail = false;
    const before = directorySyncs;
    const result = await buyRouterBalance(options, 5);
    expect(directorySyncs).toBeGreaterThan(before);
    expect(result.warnings?.some(({ code }) => code === "credit_pending")).not.toBe(true);
    expect(
      (await WalletStore.open(deps.wallets.home)).entry("main")?.routerPendingPurchase,
    ).toBeUndefined();
    expect(await readReceipts(path)).toHaveLength(1);
    expect((await readFile(path, "utf8")).trim().split("\n")).toHaveLength(1);
    expect(transport.calls.paid).toBe(0);
  });

  it.each(["usage-sync", "chat-sync", "chat-journal"] as const)(
    "keeps settled evidence and credit_pending when retirement fails at %s",
    async (failure) => {
      const deps = await linkedDeps(vi.fn());
      const record = {
        receiptId: "failed-retirement",
        status: "settled" as const,
        createdAt: NOW.toISOString(),
        tierUsd: 5 as const,
        link: agentLink(),
        network: BASE_MAINNET_CAIP2,
        amountAtomic: "5000000",
        ...(failure === "usage-sync" ? { baselinePurchasedUsd: 0 } : {}),
      };
      await deps.wallets.setRouterPendingPurchase("main", record);
      await ensureRouterPurchaseReceipt(deps, record);
      if (failure.endsWith("sync"))
        __setReceiptTestHooks({
          beforeSync: () => {
            throw new Error("ledger sync failed");
          },
        });
      else {
        const original = deps.wallets.setRouterPendingPurchase.bind(deps.wallets);
        vi.spyOn(deps.wallets, "setRouterPendingPurchase").mockImplementation(
          async (wallet, pending, expected) => {
            if (pending === null) throw new Error("journal write failed");
            return await original(wallet, pending, expected);
          },
        );
      }
      const transport = purchaseTransport(deps.wallets.home, "key-store", ROUTER_BASE);
      const fetchImpl: typeof fetch = async (input, init) => {
        const req = input instanceof Request ? input : new Request(input, init);
        const url = new URL(req.url);
        if (url.host === "router.example")
          return Response.json({ choices: [{ message: { content: "ok" } }] });
        if (url.pathname === "/api/agents/self/router") return Response.json(usageResponse());
        return transport.fetchImpl(input, init);
      };
      const options = { ...deps, fetchImpl, ...refillOptions(deps.wallets) };
      const result =
        failure === "usage-sync"
          ? await buyRouterBalance(options, 5)
          : (await routerChat(options, request)).refill;
      expect(result?.warnings).toEqual(
        expect.arrayContaining([expect.objectContaining({ code: "credit_pending" })]),
      );
      expect(
        (await WalletStore.open(deps.wallets.home)).entry("main")?.routerPendingPurchase,
      ).toMatchObject({ receiptId: record.receiptId, status: "settled" });
      expect(transport.calls.paid).toBe(0);
    },
  );

  it.each(["missing", "owner", "api"] as const)(
    "preserves settled evidence with a %s link and never refills",
    async (mode) => {
      const deps = await linkedDeps(vi.fn(), { routerRefill: { belowUsd: 1, tierUsd: 5 } });
      await deps.wallets.setRouterPendingPurchase("main", {
        receiptId: "unlinked-purchase",
        status: "settled",
        createdAt: NOW.toISOString(),
        tierUsd: 5,
        link: agentLink(),
        network: BASE_MAINNET_CAIP2,
        amountAtomic: "5000000",
      });
      if (mode === "missing") await deps.wallets.clearLink("main");
      else
        await deps.wallets.setLink(
          "main",
          agentLink(mode === "owner" ? { owner: PAY_TO } : { apiBase: "https://other.example" }),
        );
      const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
        const req = input instanceof Request ? input : new Request(input, init);
        expect(new URL(req.url).host).toBe("router.example");
        expect(req.headers.get("authorization")).toBe(`Bearer ${ROUTER_KEY}`);
        return Response.json({ choices: [{ message: { content: "stake" } }] });
      });
      const options = { ...deps, fetchImpl, refill: refillOptions(deps.wallets) };
      const warning = {
        code: "pending_purchase_unlinked",
        message: expect.stringContaining("unlinked-purchase"),
      };
      if (mode === "missing")
        await expect(routerChat(options, request)).rejects.toMatchObject({
          code: "not_linked",
          refill: { warnings: expect.arrayContaining([warning]) },
        });
      else {
        await expect(routerChat(options, request)).resolves.toMatchObject({
          keyUsed: "stake",
          refill: { warnings: expect.arrayContaining([warning]) },
        });
        fetchImpl.mockImplementationOnce(
          async () => new Response("Budget has been exceeded", { status: 429 }),
        );
        await expect(routerChat(options, request)).rejects.toMatchObject({
          code: "budget_exhausted",
          refill: { warnings: expect.arrayContaining([warning]) },
        });
      }
      await expect(
        buyRouterBalance({ ...options, ...refillOptions(deps.wallets) }, 5),
      ).rejects.toMatchObject({
        code: "refill_pending",
        refill: {
          warnings: expect.arrayContaining([
            {
              code: "pending_purchase_unlinked",
              message: expect.stringContaining(
                "vapi router clear-pending --confirm-settled --account main",
              ),
            },
          ]),
        },
      });
      expect(
        (await WalletStore.open(deps.wallets.home)).entry("main")?.routerPendingPurchase?.status,
      ).toBe("settled");
    },
  );

  it.each(["audit", "key", "balance"] as const)(
    "does not claim settlement when unconfirmed %s follow-up fails",
    async (failure) => {
      const deps = await linkedDeps(vi.fn());
      const transport = purchaseTransport(deps.wallets.home, failure, ROUTER_BASE, {
        noSettlementHeader: true,
      });
      const purchase = await buyRouterBalance(
        { ...deps, ...refillOptions(deps.wallets), fetchImpl: transport.fetchImpl },
        5,
      );
      expect(purchase.warnings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ code: "settlement_unconfirmed" }),
          expect.objectContaining({
            code:
              failure === "audit"
                ? "audit_unavailable"
                : failure === "key"
                  ? "router_key_unavailable"
                  : "balance_unavailable",
          }),
        ]),
      );
      expect(JSON.stringify(purchase.warnings)).not.toMatch(/Payment succeeded|Payment settled/);
      expect(
        (await WalletStore.open(deps.wallets.home)).entry("main")?.routerPendingPurchase?.status,
      ).toBe("signed");
    },
  );

  it.each([false, true])(
    "retains an unconfirmed signed purchase (auto-refill %s)",
    async (auto) => {
      const deps = await linkedDeps(vi.fn(), { routerRefill: { belowUsd: 1, tierUsd: 5 } });
      const transport = purchaseTransport(deps.wallets.home, "key-store", ROUTER_BASE, {
        noSettlementHeader: true,
      });
      const fetchImpl: typeof fetch = async (input, init) => {
        const req = input instanceof Request ? input : new Request(input, init);
        if (new URL(req.url).host === "router.example")
          return req.headers.get("authorization") === `Bearer ${ROUTER_KEY}`
            ? new Response("Budget has been exceeded", { status: 429 })
            : Response.json({ choices: [{ message: { content: "usable" } }] });
        return transport.fetchImpl(input, init);
      };
      const options = { ...deps, fetchImpl, refill: refillOptions(deps.wallets) };
      const purchase = auto
        ? (await routerChat(options, request)).refill!
        : await buyRouterBalance({ ...options, ...refillOptions(deps.wallets) }, 5);
      expect(purchase.receipt.settlement?.outcome).toBe("unknown");
      expect(purchase.warnings).toEqual(
        expect.arrayContaining([
          { code: "settlement_unconfirmed", message: expect.stringContaining("not confirmed yet") },
        ]),
      );
      expect(JSON.stringify(purchase.warnings)).not.toMatch(/Payment succeeded|Payment settled/);
      expect(
        (await WalletStore.open(deps.wallets.home)).entry("main")?.routerPendingPurchase?.status,
      ).toBe("signed");
      expect(transport.calls.paid).toBe(1);
    },
  );

  it("rebuilds chain-confirmed receipts with authorization evidence once, preferring success over unknown", async () => {
    const deps = await linkedDeps(vi.fn());
    const record = {
      receiptId: "chain-recovery",
      status: "signed" as const,
      createdAt: NOW.toISOString(),
      tierUsd: 5 as const,
      link: agentLink(),
      network: BASE_MAINNET_CAIP2,
      amountAtomic: "5000000",
      authorization: {
        token: NETWORKS[BASE_MAINNET_CAIP2].usdc,
        from: privateKeyToAccount(PRIVATE_KEY).address,
        nonce: `0x${"ab".repeat(32)}`,
        validBefore: "1",
      },
    };
    await deps.wallets.setRouterPendingPurchase("main", record);
    const receiptsPath = join(deps.wallets.home, "receipts.jsonl");
    await appendReceipt(
      {
        id: record.receiptId,
        timestamp: NOW.toISOString(),
        wallet: "main",
        source: "router.topup",
        status: 200,
        latencyMs: 123,
        paymentId: "purchase_1234567890",
        phases: { requestMs: 100 },
        policy: { capsApplied: true },
        client: { name: "vapi-network", version: "0.23.0" },
        resourceUrl: `${API_BASE}/api/router/top-up/5`,
        settlement: { outcome: "unknown" },
        outcome: "settlement_unknown",
      },
      receiptsPath,
    );
    const transport = purchaseTransport(deps.wallets.home, "key-store", ROUTER_BASE);
    let rpc = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      if (new URL(req.url).pathname === "/api/agents/self/router")
        return Response.json(usageResponse());
      if (new URL(req.url).host === "console.example") return transport.fetchImpl(input, init);
      rpc++;
      return Response.json({ result: `0x${"1".padStart(64, "0")}` });
    };
    const options = { ...deps, fetchImpl, ...refillOptions(deps.wallets) };
    for (let i = 0; i < 2; i++) {
      const result = await buyRouterBalance(options, 5);
      expect(result.receipt).toMatchObject({
        id: record.receiptId,
        payer: record.authorization.from,
        authorization: {
          from: record.authorization.from,
          nonce: record.authorization.nonce,
          validBefore: "1",
        },
        quote: {
          network: record.network,
          asset: record.authorization.token,
          amountAtomic: record.amountAtomic,
        },
        settlement: { outcome: "succeeded" },
      });
    }
    expect(rpc).toBe(1);
    expect(transport.calls.paid).toBe(0);
    const rows = await readReceipts(receiptsPath);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      source: "router.topup",
      status: 200,
      latencyMs: 123,
      paymentId: "purchase_1234567890",
      phases: { requestMs: 100 },
      policy: { capsApplied: true },
      client: { name: "vapi-network", version: "0.23.0" },
      outcome: "paid",
    });
    const raw = await readFile(receiptsPath, "utf8");
    expect(raw.trim().split("\n")).toHaveLength(2);
    expect(rows.filter((row) => row.settlement?.outcome === "succeeded")).toHaveLength(1);
    await expect(ensureRouterPurchaseReceipt(options, record)).rejects.toMatchObject({
      code: "refill_pending",
    });
    expect(await readReceipts(receiptsPath)).toHaveLength(1);
    expect(await readFile(receiptsPath, "utf8")).toBe(raw);
  });
});

describe("routerPurchaseView settlement", () => {
  it.each([undefined, "succeeded", "rejected", "unknown"] as const)(
    "projects settlement %s without provider evidence",
    async (outcome) => {
      const receipt: Receipt = {
        id: "public-purchase",
        timestamp: NOW.toISOString(),
        resourceUrl: `${API_BASE}/api/router/top-up/5`,
        quote: { network: BASE_MAINNET_CAIP2, amountAtomic: "4750000" },
        ...(outcome === undefined
          ? {}
          : {
              settlement: {
                outcome,
                transaction: "0xtransaction",
                evidence: { privateProviderField: "hidden" },
              },
            }),
      };
      expect(routerPurchaseView({ receipt, balance: null })).toEqual({
        receipt: {
          id: receipt.id,
          amountUsd: 4.75,
          network: BASE_MAINNET_CAIP2,
          ...(outcome === undefined ? {} : { settlement: outcome, transaction: "0xtransaction" }),
        },
        balance: null,
      });
    },
  );
});
