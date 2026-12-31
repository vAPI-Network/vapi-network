import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  getVapiPaths,
  WalletStore,
  type SecretStore,
  type VapiPaymentAccount,
} from "@vapi-network/core";
import { agentSecretAccounts } from "@vapi-network/core/agent-link";
import {
  bountySubmissionHash,
  canonicalJson,
  createTasksRpcFor,
  createTaskV2Executor,
  V2_RESOLVER_ACTIONS,
  type TasksClient,
} from "@vapi-network/core/tasks";
import { createHostedTasksClient } from "@vapi-network/mcp";
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";

import { createVapiClient } from "./client.js";
import type { VapiTasks } from "./tasks.js";

vi.mock("@vapi-network/core/tasks", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@vapi-network/core/tasks")>();
  return {
    ...actual,
    createTasksRpcFor: vi.fn(actual.createTasksRpcFor),
    createTaskV2Executor: vi.fn(actual.createTaskV2Executor),
  };
});

vi.mock("@vapi-network/mcp", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@vapi-network/mcp")>();
  return { ...actual, createHostedTasksClient: vi.fn(actual.createHostedTasksClient) };
});

// Load the fixture at runtime so declaration checking skips its private Vitest spy types.
const { poolPostFunding } = await vi.importActual<{
  poolPostFunding(
    account: VapiPaymentAccount,
    id: string,
  ): {
    client: {
      deployment: TasksClient["deployment"];
      prepareV2: Mock;
      operationV2: Mock<NonNullable<TasksClient["operationV2"]>>;
    };
    rpcFor: ReturnType<typeof createTasksRpcFor>;
    sign: Mock;
    signTyped: Mock;
    send: Mock;
  };
}>("../../core/src/tasks/fixtures/pool-post-funding.js");

const PRIVATE_KEY = "0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const OWNER = "0x2222222222222222222222222222222222222222";
const ID = "11111111-1111-4111-8111-111111111111";
const ENTRY = "22222222-2222-4222-8222-222222222222";
const NOW = "2026-10-08T12:00:00.000Z";
const TOKEN_KEY = agentSecretAccounts("main").tokens;
const FUND = { id: ID, write: { action: "fund" } } as const;
const CAPS = { perCallAtomic: "1000000", perDayAtomic: "1000000" };
const homes: string[] = [];

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
});

function memorySecrets() {
  const entries = new Map<string, string>();
  return {
    available: true,
    platform: "darwin",
    description: "test keychain",
    get: vi.fn(async (key: string) => entries.get(key)),
    has: vi.fn(async (key: string) => entries.has(key)),
    set: async (key, value) => {
      entries.set(key, value);
    },
    remove: async (key) => entries.delete(key),
  } satisfies SecretStore;
}

async function setToken(secrets: SecretStore, accessToken: string) {
  await secrets.set(
    TOKEN_KEY,
    JSON.stringify({
      accessToken,
      refreshToken: "fixture-refresh",
      expiresAt: Number.MAX_SAFE_INTEGER,
      scopes: ["mcp:tasks"],
    }),
  );
}

async function setup(linked = true) {
  const home = await mkdtemp(join(tmpdir(), "vapi-sdk-tasks-"));
  homes.push(home);
  const env = {};
  const secrets = memorySecrets();
  const store = await WalletStore.open(home, { secrets, env });
  await store.importKey("main", PRIVATE_KEY, { spendCaps: CAPS });
  if (linked) {
    await store.setLink("main", {
      apiBase: "https://api.vapinetwork.ai",
      clientId: `agent_${OWNER}`,
      owner: OWNER,
      label: "main",
      scopes: ["mcp:tasks"],
      linkedAt: NOW,
    });
    await setToken(secrets, "fixture-access");
  }
  const fetch = vi.fn<typeof globalThis.fetch>(async () => {
    throw new Error("Unexpected request");
  });
  return {
    home,
    env,
    secrets,
    store,
    fetch,
    client: (account?: VapiPaymentAccount) =>
      createVapiClient({
        home,
        env,
        secretStore: secrets,
        fetch,
        ...(account === undefined ? {} : { account }),
      }),
  };
}

async function otherAccount(store: WalletStore) {
  await store.importKey("other", `0x${"ab".repeat(32)}`, { spendCaps: CAPS });
  return await store.unlock("other", "");
}

async function fundingSetup(injected = false) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(NOW));
  const local = await setup();
  const account = await local.store.unlock("main", "");
  const fixture = poolPostFunding(account, ID);
  const prepared = await fixture.client.operationV2(
    ID,
    "recover",
    { step: "v2-fund" },
    { idempotencyKey: ID },
  );
  fixture.client.operationV2.mockClear();
  fixture.client.prepareV2.mockResolvedValue(prepared);
  vi.mocked(createHostedTasksClient).mockReturnValueOnce(
    fixture.client as unknown as ReturnType<typeof createHostedTasksClient>,
  );
  vi.mocked(createTasksRpcFor).mockReturnValueOnce(fixture.rpcFor);
  const unlock = vi.spyOn(WalletStore.prototype, "unlock").mockResolvedValue(account);
  const { tasks } = await local.client(injected ? account : undefined);
  const ledger = getVapiPaths(local.home).ledger;

  async function expectNoSpend() {
    expect(fixture.sign).not.toHaveBeenCalled();
    expect(fixture.signTyped).not.toHaveBeenCalled();
    expect(fixture.send).not.toHaveBeenCalled();
    await expect(readFile(ledger)).rejects.toMatchObject({ code: "ENOENT" });
  }
  return { ...local, ...fixture, account, tasks, ledger, unlock, expectNoSpend };
}

const putPolicy = (store: WalletStore, maxPerTaskUsd: number, approveAboveUsd = 0.25) =>
  store.updateAccountLimits("main", () => ({ taskPolicy: { maxPerTaskUsd, approveAboveUsd } }));

describe("vapi.tasks", () => {
  it("does no Tasks setup, transport or token work at client creation", async () => {
    const local = await setup();
    const unlock = vi.spyOn(WalletStore.prototype, "unlock");
    local.secrets.get.mockClear();
    await local.client();
    expect(local.fetch).not.toHaveBeenCalled();
    expect(local.secrets.get).not.toHaveBeenCalledWith(TOKEN_KEY);
    expect(unlock).not.toHaveBeenCalled();
    expect(createHostedTasksClient).not.toHaveBeenCalled();
    expect(createTasksRpcFor).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "searches and reads public tasks without credentials (injected %s)",
    async (injected) => {
      const local = await setup(false);
      const account = injected ? await local.store.unlock("main", "") : undefined;
      const unlock = vi.spyOn(WalletStore.prototype, "unlock");
      const { tasks } = await local.client(account);
      const authorizations: (string | null)[] = [];
      const card = {
        id: ID,
        title: "Write a report",
        brief: "Write a report.",
        shape: "task",
        amount: null,
        deadlineAt: null,
        durationSeconds: null,
        createdAt: NOW,
        state: "open",
        poster: {
          address: OWNER,
          badge: {
            kind: "human",
            source: "none",
            owner: null,
            verifiedWorker: false,
          },
        },
        takers: 0,
        awards: 0,
        maxAwards: 1,
        proofKinds: [],
        audience: "anyone",
        receiptUrl: null,
      };
      local.fetch.mockImplementation(async (input, init) => {
        const request = new Request(input, init);
        authorizations.push(request.headers.get("Authorization"));
        switch (new URL(request.url).pathname) {
          case "/api/board":
            return Response.json({
              cards: [card],
              pinned: null,
              nextCursor: null,
              numbers: {
                escrowedNow: "0",
                paidOutAllTime: "0",
                tasksSettled: 0,
                agentsActive30d: 0,
                feeBp: 0,
              },
            });
          case `/api/tasks/${ID}`:
            return Response.json({ ...card, briefFull: card.brief, children: [] });
          default:
            throw new Error("Unexpected request");
        }
      });
      local.secrets.get.mockClear();
      local.secrets.has.mockClear();
      await expect(tasks.search({ open: true })).resolves.toMatchObject({ cards: [{ id: ID }] });
      await expect(tasks.show({ id: ID })).resolves.toMatchObject({ task: { id: ID } });
      await expect(tasks.status({ id: ID })).resolves.toMatchObject({ task: { id: ID } });
      expect(authorizations).toEqual([null, null, null]);
      expect(local.secrets.get).not.toHaveBeenCalled();
      expect(local.secrets.has).not.toHaveBeenCalled();
      expect(unlock).not.toHaveBeenCalled();
    },
  );

  it("keeps questions public even with a linked wallet", async () => {
    const local = await setup();
    const { tasks } = await local.client();
    local.secrets.get.mockClear();
    local.fetch.mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      expect(new URL(request.url).pathname).toBe(`/api/tasks/${ID}/questions`);
      expect(request.headers.has("Authorization")).toBe(false);
      return Response.json({ questions: [] });
    });
    await expect(tasks.questions(ID)).resolves.toEqual({ questions: [] });
    expect(local.secrets.get).not.toHaveBeenCalled();
  });

  it("returns the CLI sign-in hint for an unlinked named wallet", async () => {
    const local = await setup(false);
    const { tasks } = await local.client();
    await expect(tasks.pending()).rejects.toMatchObject({
      code: "not_signed_in",
      message: "Not linked to a vAPI account. Run vapi login.",
    });
    expect(local.fetch).not.toHaveBeenCalled();
  });

  it("requires an account link for an injected signer on signed-in methods", async () => {
    const local = await setup(false);
    const { tasks } = await local.client(await local.store.unlock("main", ""));
    await expect(tasks.pending()).rejects.toThrow(
      "Not linked. Run vapi login on this machine, or set VAPI_HOME to a linked home.",
    );
    expect(local.fetch).not.toHaveBeenCalled();
  });

  it.each(["different", "missing", "unreadable"] as const)(
    "refuses an injected account with a %s recorded address before reading its bearer",
    async (kind) => {
      const local = await setup();
      const signer = await otherAccount(local.store);
      const unlock = vi.spyOn(WalletStore.prototype, "unlock");
      const sign = vi.spyOn(signer, "signTransaction");
      const { tasks } = await local.client(signer);
      const message =
        kind === "different"
          ? /injected account address differs/u
          : /Cannot read the address of wallet main/u;
      if (kind === "missing")
        vi.spyOn(WalletStore.prototype, "readAddress").mockResolvedValue(undefined);
      if (kind === "unreadable")
        vi.spyOn(WalletStore.prototype, "readAddress").mockRejectedValue(new Error("bad vault"));
      local.secrets.get.mockClear();
      await expect(tasks.pending()).rejects.toThrow(message);
      await expect(tasks.show({ id: ID })).rejects.toThrow(message);
      await expect(tasks.status({ id: ID })).rejects.toThrow(message);
      await expect(tasks.execute(FUND)).rejects.toThrow(message);
      expect(local.secrets.get).not.toHaveBeenCalledWith(TOKEN_KEY);
      expect(local.fetch).not.toHaveBeenCalled();
      expect(unlock).not.toHaveBeenCalled();
      expect(sign).not.toHaveBeenCalled();
    },
  );

  it("refuses a replacement named wallet before reading its bearer", async () => {
    const local = await setup();
    const client = await local.client();
    const link = local.store.entry("main")!.link!;
    await local.store.remove("main", { allowDefault: true });
    await local.store.importKey("main", `0x${"ab".repeat(32)}`, { spendCaps: CAPS });
    await local.store.setLink("main", link);
    await setToken(local.secrets, "replacement-access");
    expect(await local.store.readAddress("main")).not.toBe(client.wallet.address);
    local.secrets.get.mockClear();

    for (const request of [
      () => client.tasks.pending(),
      () => client.tasks.show({ id: ID }),
      () => client.tasks.execute(FUND),
    ]) {
      await expect(request()).rejects.toMatchObject({ code: "wallet_address_mismatch" });
    }
    expect(local.secrets.get).not.toHaveBeenCalledWith(TOKEN_KEY);
    expect(local.fetch).not.toHaveBeenCalled();
  });

  it("refuses a private request if the wallet changes while loading its bearer", async () => {
    const local = await setup();
    const { tasks } = await local.client();
    const address = vi.spyOn(WalletStore.prototype, "readAddress");
    const get = local.secrets.get.getMockImplementation()!;
    local.secrets.get.mockImplementation(async (key) => {
      if (key === TOKEN_KEY) address.mockResolvedValue(OWNER);
      return await get(key);
    });

    await expect(tasks.pending()).rejects.toMatchObject({ code: "wallet_address_mismatch" });
    expect(local.fetch).not.toHaveBeenCalled();
  });

  it("uses the current bearer on each signed-in call without opening the vault", async () => {
    const local = await setup();
    const calls: (string | null)[] = [];
    local.fetch.mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      expect(new URL(request.url).pathname).toBe("/v1/me/pending-actions");
      calls.push(request.headers.get("Authorization"));
      return Response.json({ pendingActions: [] });
    });
    const unlock = vi.spyOn(WalletStore.prototype, "unlock");
    const { tasks } = await local.client();
    await expect(tasks.pending()).resolves.toEqual({ pendingActions: [] });
    await setToken(local.secrets, "replacement-access");
    await expect(tasks.pending()).resolves.toEqual({ pendingActions: [] });
    expect(calls).toEqual(["Bearer fixture-access", "Bearer replacement-access"]);
    expect(unlock).not.toHaveBeenCalled();
    expect(createTasksRpcFor).toHaveBeenCalledOnce();
  });

  it("filters pending roles and uses the default check-in note without signing", async () => {
    const local = await setup();
    const unlock = vi.spyOn(WalletStore.prototype, "unlock");
    const requestBodies: unknown[] = [];
    const worker = {
      orderId: ID,
      title: "Write a report",
      role: "worker",
      action: "deliver",
      clientVerb: "deliver",
      deepLink: `/orders/${ID}`,
    };
    local.fetch.mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      switch (new URL(request.url).pathname) {
        case "/v1/me/pending-actions":
          return Response.json({ pendingActions: [worker, { ...worker, role: "poster" }] });
        case `/v1/work-orders/${ID}/checkins`:
          expect(request.headers.get("Idempotency-Key")).toMatch(/^[0-9a-f-]{36}$/u);
          requestBodies.push(await request.json());
          return Response.json({ entries: [] });
        default:
          throw new Error("Unexpected request");
      }
    });
    const { tasks } = await local.client();
    await expect(tasks.pending({ role: "worker" })).resolves.toMatchObject({
      pendingActions: [worker],
    });
    await expect(tasks.checkin({ id: ID, status: "need-input" })).resolves.toEqual({ entries: [] });
    expect(requestBodies).toEqual([{ status: "need-input", note: "need input" }]);
    expect(unlock).not.toHaveBeenCalled();
  });

  it.each(["task", "explicit", "legacy"] as const)(
    "posts a %s order with deliverable and reports warnings and the total escrow",
    async (kind) => {
      const local = await setup();
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(NOW));
      const deployment = poolPostFunding(await local.store.unlock("main", ""), ID).client
        .deployment;
      const warnings = ["vague_title", "future_warning"];
      const createOrder = vi.fn<TasksClient["createOrder"]>().mockResolvedValue({
        workOrder: { id: ID },
        warnings,
      } as Awaited<ReturnType<TasksClient["createOrder"]>>);
      const post = vi.fn();
      vi.mocked(createHostedTasksClient).mockReturnValueOnce({
        deployment: async () => ({ ...(await deployment()), chainId: undefined }),
        createOrder,
        post,
      } as unknown as ReturnType<typeof createHostedTasksClient>);
      const { tasks } = await local.client();
      const input = {
        title: "Write a report",
        description: "Write a report using the published data.",
        deadline: "48h",
        deliverable: "  A report in PDF format  ",
        ...(kind === "explicit"
          ? ({ shape: "bounty", winners: 3, rewardPerWinner: "0.50" } as const)
          : kind === "legacy"
            ? ({ intake: "submissions", maxAwards: 3, amountUsd: "0.50" } as const)
            : { amountUsd: "0.50", category: "design_content" as const }),
        market: { audience: "verified" as const, proofKinds: ["photo" as const] },
        listingDeliveryTimeSeconds: 3600,
        policyFamily: "research-data" as const,
        fund: true,
      };
      await expect(tasks.post(input)).resolves.toMatchObject({
        money: { gross: { baseUnits: "500000" } },
        expected: {
          expectedGrossBaseUnits: kind === "task" ? 500_000n : 1_500_000n,
          expectedClaimsCloseAt: null,
        },
        warnings,
        postingMovesMoney: false,
      });
      expect(post).not.toHaveBeenCalled();
      expect(createOrder.mock.calls[0]?.[0]).not.toHaveProperty("fund");
      expect(createOrder.mock.calls[0]?.[0]).toMatchObject({
        policyFamily: "research-data",
        listingDeliveryTimeSeconds: 3600,
        market: {
          audience: "verified",
          proofKinds: ["photo"],
          budget: { amountBaseUnits: "500000" },
        },
        ...(kind === "explicit" ? { bounty: { winners: 3 } } : {}),
      });
      const order = createOrder.mock.calls[0]?.[0];
      if (kind === "task") {
        expect(order).toMatchObject({
          shape: "task",
          category: "design_content",
          milestones: [
            {
              index: 1,
              amountBaseUnits: "500000",
              acceptance: "A report in PDF format",
              deadlineAt: order?.market?.deadlineAt,
            },
          ],
        });
        expect(order?.milestones).toHaveLength(1);
        expect(order?.market?.deadlineAt).toBe(
          new Date(Date.parse(NOW) + 48 * 3600_000).toISOString(),
        );
        expect(order).not.toHaveProperty("deliverable");
      } else {
        expect(order).toHaveProperty("deliverable", "A report in PDF format");
        expect(order).not.toHaveProperty("milestones");
        expect(order).not.toHaveProperty("category");
      }
      if (kind === "legacy") expect(order).not.toHaveProperty("shape");
      expect(local.fetch).not.toHaveBeenCalled();
    },
  );

  it("asks for a draft and returns it without funding terms", async () => {
    const local = await setup();
    const saved = {
      action: "draft_saved" as const,
      draftId: ID,
      url: `https://tasks.example/orders/${ID}`,
    };
    const createOrder = vi.fn<TasksClient["createOrder"]>().mockResolvedValue(saved);
    vi.mocked(createHostedTasksClient).mockReturnValueOnce({
      deployment: async () => ({ configured: true, network: "eip155:8453", feeBp: 0 }),
      createOrder,
    } as unknown as ReturnType<typeof createHostedTasksClient>);
    const { tasks } = await local.client();
    await expect(
      tasks.post({
        title: "Write a report",
        description: "Write a report using the published data.",
        deadline: "48h",
        amountUsd: "0.50",
        draft: true,
      }),
    ).resolves.toEqual(saved);
    expect(createOrder.mock.calls[0]?.[0]).toMatchObject({ draft: true });
  });

  it("rejects market terms that would override the computed funding amount or deadline", async () => {
    const local = await setup();
    const { tasks } = await local.client();
    const input = {
      title: "Write a report",
      description: "Write a report using the published data.",
      deadline: "48h",
      amountUsd: "0.50",
      market: { budget: { asset: "USDC", amountBaseUnits: "1", network: "eip155:8453" } },
    };
    await expect(tasks.post(input as Parameters<VapiTasks["post"]>[0])).rejects.toThrow(
      "Set the budget and deadline through the posting terms.",
    );
    expect(local.fetch).not.toHaveBeenCalled();
  });

  it("rejects jury and vote actions and requires exactly one of write or consent", async () => {
    const local = await setup();
    const { tasks } = await local.client();
    for (const action of V2_RESOLVER_ACTIONS) {
      const hash = `0x${"ab".repeat(32)}`;
      const fields =
        action === "commit-vote"
          ? { commitment: hash }
          : action === "reveal-vote"
            ? { outcome: 0, toWorker: "0", salt: hash }
            : {};
      await expect(
        tasks.execute({ id: ID, write: { action, i: 0, ...fields } } as unknown as Parameters<
          VapiTasks["execute"]
        >[0]),
      ).rejects.toThrow(/runTaskV2Jury and runTaskV2Vote/u);
    }
    for (const input of [{ id: ID }, { ...FUND, consent: { action: "award-consent" } }]) {
      await expect(tasks.execute(input as Parameters<VapiTasks["execute"]>[0])).rejects.toThrow(
        "Pass exactly one of write or consent.",
      );
    }
    expect(local.fetch).not.toHaveBeenCalled();
    expect(createHostedTasksClient).not.toHaveBeenCalled();
  });
});

describe("vapi.tasks.execute", () => {
  it("re-reads per-task policy and refuses funding without signing or writing the ledger", async () => {
    const fixture = await fundingSetup();
    await putPolicy(fixture.store, 0.25);
    fixture.unlock.mockRejectedValue(new Error("Vault locked"));
    await expect(fixture.tasks.execute({ ...FUND, approve: true })).resolves.toMatchObject({
      ok: false,
      reason: "policy.perTask",
    });
    await fixture.expectNoSpend();
    expect(fixture.unlock).not.toHaveBeenCalled();
  });

  it("applies a daily cap lowered in a second store after client creation despite approval", async () => {
    const fixture = await fundingSetup();
    await putPolicy(fixture.store, 1);
    const second = await WalletStore.open(fixture.home, {
      secrets: fixture.secrets,
      env: fixture.env,
    });
    await second.setSpendCaps("main", { ...CAPS, perDayAtomic: "499999" });
    await expect(fixture.tasks.execute({ ...FUND, approve: true })).resolves.toMatchObject({
      ok: false,
      reason: "policy.perDay",
    });
    await fixture.expectNoSpend();
  });

  it.each([undefined, "yes"])(
    "requires boolean approval above the threshold (approve %s)",
    async (approve) => {
      const fixture = await fundingSetup();
      await putPolicy(fixture.store, 1);
      const input = {
        ...FUND,
        approve,
        approval: { granted: true },
      } as Parameters<VapiTasks["execute"]>[0];
      await expect(fixture.tasks.execute(input)).resolves.toMatchObject({
        ok: false,
        approval: true,
      });
      await fixture.expectNoSpend();
      expect(fixture.unlock).not.toHaveBeenCalled();
    },
  );

  it("ignores caller-supplied policy, caps and approval on refusal", async () => {
    const fixture = await fundingSetup();
    await putPolicy(fixture.store, 1);
    await fixture.store.setSpendCaps("main", { ...CAPS, perDayAtomic: "499999" });
    const input = {
      ...FUND,
      policy: { maxPerTaskUsd: 100, approveAboveUsd: 100 },
      caps: CAPS,
      approval: { granted: true },
    };
    await expect(fixture.tasks.execute(input)).resolves.toMatchObject({
      ok: false,
      reason: "policy.perDay",
    });
    await fixture.expectNoSpend();
  });

  it.each([false, true])(
    "signs and confirms with the selected signer and local ledger (injected %s)",
    async (injected) => {
      const fixture = await fundingSetup(injected);
      await putPolicy(fixture.store, 1);
      const otherLedger = join(fixture.home, "other-ledger.json");
      const beforeSigning = vi.fn(async () => {
        throw new Error("Caller must not control signing");
      });
      const input = {
        ...FUND,
        approve: true,
        policy: { maxPerTaskUsd: 0, approveAboveUsd: 0 },
        caps: { perCallAtomic: "1", perDayAtomic: "1" },
        wallet: "other",
        ledgerPath: otherLedger,
        approval: { granted: false },
        prepared: { kind: "fabricated" },
        preparationKey: "caller-controlled-key",
        beforeSigning,
      };
      await expect(fixture.tasks.execute(input)).resolves.toMatchObject({
        ok: true,
        operation: { step: "v2-fund", state: "confirmed" },
      });
      expect(fixture.client.prepareV2).toHaveBeenCalledExactlyOnceWith(
        ID,
        FUND.write,
        expect.objectContaining({ idempotencyKey: expect.stringMatching(/^[0-9a-f-]{36}$/u) }),
      );
      expect(beforeSigning).not.toHaveBeenCalled();
      expect(fixture.sign).toHaveBeenCalledOnce();
      expect(fixture.signTyped).not.toHaveBeenCalled();
      expect(fixture.send).toHaveBeenCalledOnce();
      expect(fixture.unlock).toHaveBeenCalledTimes(injected ? 0 : 1);
      expect(JSON.parse(await readFile(fixture.ledger, "utf8"))).toMatchObject({
        spentAtomic: "500000",
        reservations: [{ kind: "escrow-funding", taskKey: ID, amountAtomic: "500000" }],
      });
      await expect(readFile(otherLedger)).rejects.toMatchObject({ code: "ENOENT" });
    },
  );

  it("leaves the spend ledger untouched if an approved signature cannot open the vault", async () => {
    const fixture = await fundingSetup();
    fixture.unlock.mockRejectedValue(new Error("Vault locked"));
    await expect(fixture.tasks.execute({ ...FUND, approve: true })).rejects.toMatchObject({
      code: "chain_error",
    });
    expect(fixture.unlock).toHaveBeenCalledOnce();
    await fixture.expectNoSpend();
  });

  it("refuses to sign after the recorded address changes during hosted preparation", async () => {
    const fixture = await fundingSetup(true);
    const readAddress = vi.spyOn(WalletStore.prototype, "readAddress");
    fixture.client.prepareV2.mockImplementationOnce(async () => {
      readAddress.mockResolvedValue(OWNER);
      return fixture.client.operationV2(ID, "recover", { step: "v2-fund" }, { idempotencyKey: ID });
    });
    await expect(fixture.tasks.execute({ ...FUND, approve: true })).rejects.toThrow(
      /signing account address differs/u,
    );
    expect(fixture.unlock).not.toHaveBeenCalled();
    await fixture.expectNoSpend();
  });

  it("refuses a signer that differs from the per-call recorded wallet address", async () => {
    const fixture = await fundingSetup();
    const other: VapiPaymentAccount = { ...fixture.account, address: OWNER };
    const sign = vi.spyOn(other, "signTransaction");
    fixture.unlock.mockResolvedValue(other);
    await expect(fixture.tasks.execute({ ...FUND, approve: true })).rejects.toThrow(
      /signing account address differs/u,
    );
    expect(sign).not.toHaveBeenCalled();
    await fixture.expectNoSpend();
  });
});

describe("vapi.tasks.commitEntry", () => {
  async function entrySetup(shape: "bounty" | "task" = "bounty") {
    const fixture = await fundingSetup();
    const signedPayload = {
      version: "work-proposal-v1",
      workOrderId: ID,
      providerAddress: fixture.account.address.toLowerCase(),
      pricingModel: "fixed",
      milestones: [
        {
          version: "work-milestone-terms-v1",
          title: "Bounty entry",
          description: "Deliver evidence for this bounty.",
          acceptanceCriteria: ["Evidence for this bounty"],
          acceptanceWindowSeconds: 604800,
          budget: {
            network: "eip155:8453",
            asset: `eip155:8453/erc20:${OWNER}`,
            amountBaseUnits: "500000",
          },
          escrow: { protocol: "escrow-v1", contract: OWNER },
          evidenceRules: { acceptedInputs: ["text"], exactCommitRequired: false },
        },
      ],
      kind: "submission",
      proof: [{ kind: "url", value: "https://example.test/entry" }],
    };
    const getOrder = vi.fn(async () => ({
      workOrder: {
        id: ID,
        version: "work-order-view-v1",
        terms: { shape },
        proposals: [
          {
            id: ENTRY,
            workOrderId: ID,
            providerAddress: fixture.account.address,
            state: "pending",
            signedPayload,
            signature: await fixture.account.signMessage({ message: canonicalJson(signedPayload) }),
          },
        ],
      },
    }));
    Object.assign(fixture.client, { getOrder });
    fixture.client.prepareV2.mockRejectedValue(new Error("Stop after preparation"));
    return { ...fixture, signedPayload };
  }

  it("prepares the commitment of the wallet's own stored entry", async () => {
    const fixture = await entrySetup();
    await expect(fixture.tasks.commitEntry({ id: ID })).rejects.toThrow();
    expect(fixture.client.prepareV2).toHaveBeenCalledExactlyOnceWith(
      ID,
      {
        action: "commit-submission",
        proposalId: ENTRY,
        expectedSubmissionHash: bountySubmissionHash(fixture.signedPayload),
      },
      expect.objectContaining({ idempotencyKey: expect.any(String) }),
    );
    await fixture.expectNoSpend();
  });

  it("rechecks the recorded wallet right before a saved transaction is sent again", async () => {
    const fixture = await entrySetup();
    const execute = vi.fn<ReturnType<typeof createTaskV2Executor>>();
    vi.mocked(createTaskV2Executor).mockReturnValueOnce(execute);
    await fixture.tasks.commitEntry({ id: ID });
    const { beforeSigning } = execute.mock.calls[0]![0];
    await expect(beforeSigning?.()).resolves.toBeUndefined();
    vi.spyOn(WalletStore.prototype, "readAddress").mockResolvedValue(OWNER);
    await expect(beforeSigning!()).rejects.toThrow(/signing account address differs/u);
  });

  it("refuses a task that is not a bounty before any preparation", async () => {
    const fixture = await entrySetup("task");
    await expect(fixture.tasks.commitEntry({ id: ID, proposalId: ENTRY })).rejects.toThrow(
      "Only a verified bounty accepts entry commitments.",
    );
    expect(fixture.client.prepareV2).not.toHaveBeenCalled();
    await fixture.expectNoSpend();
  });
});
