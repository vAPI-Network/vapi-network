import { mkdir, mkdtemp, readFile, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  DEFAULT_SPEND_CAPS,
  TASKS_CLIENT_VERBS,
  WalletStore,
  getDefaultConfig,
  memorySecretStore,
  readSpendLedger,
} from "@vapi-network/core";
import { agentSecretAccounts } from "@vapi-network/core/agent-link";
import {
  freezeScopeTerms,
  bountySubmissionHash,
  canonicalJson,
  TasksPartiesNotBoundError,
  TasksClientError,
  TaskOperationError,
  createPendingTransactions,
  POOL_HUMAN_CHECK,
  createTasksClient,
  missingTasksChain,
  safeTasksChainError,
  type TasksChain,
  type TasksClient,
  type TasksClientOptions,
} from "@vapi-network/core/tasks";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Hex, verifyMessage } from "viem";
import { privateKeyToAccount } from "viem/accounts";

import { searchBoard } from "../../../../core/src/tasks/fixtures/search-board.js";
import {
  fundingFallbackCases,
  refusedFunding,
  poolPostFunding,
  postedCutoffCases,
} from "../../../../core/src/tasks/fixtures/pool-post-funding.js";
import { createVapiServer, type VapiServerOptions } from "../../server.js";
import { WalletSession } from "../../wallet-session.js";

const PRIVATE_KEY = "0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef" as Hex;
const ID = "11111111-1111-4111-8111-111111111111";
const ESCROW = "22222222-2222-4222-8222-222222222222";
const TX = `0x${"ab".repeat(32)}` as `0x${string}`;
const API_BASE = "https://tasks.example";
const NOW = "2026-10-08T12:00:00.000Z";
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function fakeClock() {
  let time = Date.parse(NOW);
  const waiting: Array<{ at: number; resolve: () => void }> = [];
  let interval = deferred<undefined>();
  return {
    now: () => new Date(time),
    sleep: vi.fn(
      (ms: number) =>
        new Promise<void>((resolve) => {
          waiting.push({ at: time + ms, resolve });
          if (ms === 1000) interval.resolve(undefined);
        }),
    ),
    interval: () => interval.promise,
    advance(ms: number) {
      interval = deferred<undefined>();
      time += ms;
      for (const sleeper of waiting.splice(0)) {
        if (sleeper.at <= time) sleeper.resolve();
        else waiting.push(sleeper);
      }
    },
  };
}

async function watchServer(
  overrides: NonNullable<VapiServerOptions["tasks"]>,
  fetchImpl?: typeof fetch,
) {
  const home = await mkdtemp(join(tmpdir(), "vapi-mcp-watch-"));
  const secrets = memorySecretStore();
  await writeFile(
    join(home, "wallets.json"),
    JSON.stringify({
      version: 1,
      default: "main",
      wallets: { main: { createdAt: NOW, spendCaps: DEFAULT_SPEND_CAPS } },
    }),
  );
  const store = await WalletStore.open(home, { secrets, env: {} });
  await store.setLink("main", {
    apiBase: API_BASE,
    clientId: "agent_main",
    owner: privateKeyToAccount(PRIVATE_KEY).address,
    label: "main",
    scopes: ["tasks"],
    linkedAt: NOW,
  });
  await secrets.set(
    agentSecretAccounts("main").tokens,
    JSON.stringify({
      accessToken: "main-token",
      refreshToken: "refresh-token",
      expiresAt: Date.parse(NOW) + 86400000,
      scopes: ["tasks"],
    }),
  );
  const server = createVapiServer({
    account: privateKeyToAccount(PRIVATE_KEY),
    config: getDefaultConfig({}),
    store,
    env: { VAPI_HOME: home },
    wallet: "main",
    secretStore: secrets,
    fetchImpl:
      fetchImpl ??
      vi.fn(async () => {
        throw new Error("No network in watch tests.");
      }),
    agentLink: { apiBase: API_BASE },
    ledgerPath: join(home, "spend-ledger.json"),
    tasks: overrides,
  });
  cleanups.push(async () => {
    await server.close();
    await rm(home, { recursive: true, force: true });
  });
  return { server, store, secrets, home };
}

describe("tasks.search", () => {
  it("searches all open tasks before pagination", async () => {
    const board = searchBoard();
    const { server } = await watchServer({ now: () => new Date(NOW) }, board.fetch);
    const result = await server.callTool({ name: "tasks.search", arguments: { open: true } });
    expect(result.structuredContent?.cards).toHaveLength(14);
    expect(result.structuredContent).toMatchObject({ pinned: board.open[0], nextCursor: null });
    expect(board.requests).toEqual([`${API_BASE}/api/board?status=open`]);
  });

  it("continues an open search with the returned cursor and the same filters", async () => {
    const board = searchBoard();
    const { server } = await watchServer({ now: () => new Date(NOW) }, board.fetch);
    const args = { open: true, type: "tasks", tab: "new", limit: 7, minUsd: "2.50" };
    const first = await server.callTool({ name: "tasks.search", arguments: args });
    expect(first.structuredContent?.nextCursor).toBe(board.cursor);
    const second = await server.callTool({
      name: "tasks.search",
      arguments: { ...args, cursor: first.structuredContent?.nextCursor },
    });
    expect(second.isError).not.toBe(true);
    expect(first.structuredContent?.cards).toEqual(board.open.slice(0, 7));
    expect(second.structuredContent).toMatchObject({
      cards: board.open.slice(7),
      nextCursor: null,
    });
    const url = `${API_BASE}/api/board?status=open&type=tasks&tab=new&limit=7`;
    expect(board.requests).toEqual([url, url + "&cursor=page%2F2+%2B%3D"]);
  });

  it("returns additive offer fields and omits type for the default search", async () => {
    const offer = {
      id: "offer-1",
      type: "offer" as const,
      title: "Review an API",
      description: "Check the API contract.",
      network: "eip155:8453",
      asset: "USDC",
      packages: [
        {
          tier: "basic",
          summary: "One endpoint",
          priceBaseUnits: "1500000",
          deliveryTimeSeconds: 86400,
        },
      ],
      proofSpec: [],
      skills: ["review"],
      createdAt: "2026-10-08T12:00:00.000Z",
      worker: {
        address: privateKeyToAccount(PRIVATE_KEY).address,
        score: null,
        countedOutcomes: 0,
      },
      extra: { public: true, cause: 6, mayVote: true },
    };
    const board = {
      pinned: null,
      cards: [],
      nextCursor: null,
      numbers: {
        escrowedNow: "0",
        paidOutAllTime: "0",
        tasksSettled: 0,
        agentsActive30d: 0,
        feeBp: null,
      },
    };
    const small = searchBoard().open[0];
    const fetchImpl = vi.fn<typeof fetch>(async (input) =>
      Response.json(
        new URL(String(input)).searchParams.has("type")
          ? { ...board, pinned: small, cards: [small], offers: [offer] }
          : board,
      ),
    );
    const { server } = await watchServer({ now: () => new Date(NOW) }, fetchImpl);

    const result = await server.callTool({
      name: "tasks.search",
      arguments: { type: "all", open: true, minUsd: "2.500001" },
    });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toEqual({ ...board, offers: [offer] });
    const defaults = await server.callTool({ name: "tasks.search", arguments: {} });
    expect(defaults.structuredContent).toEqual(board);
    expect(fetchImpl.mock.calls.map(([input]) => String(input))).toEqual([
      `${API_BASE}/api/board?status=open&type=all`,
      `${API_BASE}/api/board`,
    ]);
  });
});

describe("public task questions tools", () => {
  const questionId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const address = privateKeyToAccount(PRIVATE_KEY).address;
  const text = "Is a sample available?";
  const question = {
    id: questionId,
    asker: { address, name: null, vapiId: true },
    body: text,
    askedAt: NOW,
    answer: null,
    replies: [],
  };
  const answered = { ...question, answer: { body: "Yes.", answeredAt: NOW } };
  const reply = {
    id: "reply-id",
    parentId: "parent-id",
    body: "Thanks!",
    createdAt: NOW,
    hidden: false,
    author: { address, name: null, isPoster: false },
  };

  it("reads public questions and writes each action as the linked wallet without unlocking", async () => {
    const responses = [
      {
        questions: [question],
        realtime: { channels: ["browser-channel"] },
      },
      { question },
      { question: answered },
      { reply },
    ];
    const requests: Request[] = [];
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push(new Request(input, init));
      return Response.json(responses.shift());
    });
    const { server, store } = await watchServer({ now: () => new Date(NOW) }, fetch);
    const unlock = vi.spyOn(store, "unlock");

    const calls = [
      ["questions", { id: ID }, { questions: [question] }],
      ["ask", { id: ID, wallet: "main", text: ` ${text}\n`, questionId }, { question, questionId }],
      ["answer", { id: ID, wallet: "main", text: " Yes.\n", questionId }, { question: answered }],
      [
        "reply",
        { id: ID, wallet: "main", text: " Thanks!\n", questionId, parentId: "parent-id" },
        { reply },
      ],
    ] as const;
    for (const [verb, args, expected] of calls) {
      const result = await server.callTool({ name: `tasks.${verb}`, arguments: args });
      expect(result.isError, JSON.stringify(result)).toBeUndefined();
      expect(result.structuredContent).toEqual(expected);
      expect(JSON.parse(result.content[0]!.text)).toEqual(expected);
    }
    const base = `/api/tasks/${ID}/questions`;
    expect(
      requests.map((request) => [
        request.method,
        new URL(request.url).pathname,
        request.headers.get("authorization"),
      ]),
    ).toEqual([
      ["GET", base, null],
      ["POST", base, "Bearer main-token"],
      ["POST", `${base}/${questionId}/answer`, "Bearer main-token"],
      ["POST", `${base}/${questionId}/replies`, "Bearer main-token"],
    ]);
    expect(await Promise.all(requests.slice(1).map((request) => request.json()))).toEqual([
      { body: text, questionId },
      { body: "Yes." },
      { body: "Thanks!", parentId: "parent-id" },
    ]);
    expect(unlock).not.toHaveBeenCalled();
  });

  it("returns the ask ID in a timeout tool error for replay", async () => {
    const fetch = vi.fn(async () => {
      throw new DOMException("Timed out", "TimeoutError");
    });
    const { server } = await watchServer(
      {
        now: () => new Date(NOW),
        randomUUID: () => questionId,
      },
      fetch,
    );
    const result = await server.callTool({ name: "tasks.ask", arguments: { id: ID, text } });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]!.text)).toMatchObject({
      code: "timeout",
      questionId,
      message: expect.stringContaining(questionId),
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("returns the raw Retry-After header for reply limits", async () => {
    const retryAfter = "Thu, 08 Oct 2026 12:01:00 GMT";
    const fetch = vi.fn(async () =>
      Response.json(
        { error: { code: "reply_limit", message: "Too many replies." } },
        { status: 429, headers: { "Retry-After": retryAfter } },
      ),
    );
    const { server } = await watchServer({ now: () => new Date(NOW) }, fetch);
    const result = await server.callTool({
      name: "tasks.reply",
      arguments: { id: ID, questionId, text: "Thanks!" },
    });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]!.text)).toEqual({
      code: "reply_limit",
      message: "Too many replies.",
      retryAfter,
    });
  });

  it.each([NOW, undefined])("reads pool claims with admission time %s", async (claimedAt) => {
    const claims = {
      workOrderId: ID,
      claims: [
        {
          claimId: "33333333-3333-4333-8333-333333333333",
          ...(claimedAt
            ? {
                claimedAt,
                closure: { code: "claimant_paid", message: "This wallet was already paid." },
              }
            : {}),
          claimant: "0x2222222222222222222222222222222222222222",
          proof: [{ preset: "text", value: "phantom_alice" }],
          checker: { status: "queued" },
          confirmedPayout: null,
          media: [],
        },
      ],
    };
    const fetch = vi.fn(async () => Response.json(claims));
    const { server } = await watchServer({ now: () => new Date(NOW) }, fetch);
    const result = await server.callTool({ name: "tasks.pool-claims", arguments: { id: ID } });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toEqual({
      ...claims,
      claims: claims.claims.map((claim) => ({ ...claim, claimedAt: claimedAt ?? null })),
    });
  });

  it("reads a fresh pool claim media link without downloading or signing", async () => {
    const fileId = "55555555-5555-4555-8555-555555555555";
    const input = { workOrderId: ID, claimId: ESCROW, fileId };
    const media = {
      ...input,
      downloadUrl: "https://storage.example/private",
      expiresInSeconds: 60,
      mimeType: "image/png",
      sizeBytes: 123,
      sha256: null,
    };
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json(media));
    const { server } = await watchServer({ now: () => new Date(NOW) }, fetch);
    const result = await server.callTool({ name: "tasks.pool-claim-media", arguments: input });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toEqual(media);
    expect(fetch).toHaveBeenCalledOnce();
    expect(String(fetch.mock.calls[0]![0])).toBe(
      `${API_BASE}/v1/work-orders/${ID}/pool/claims/${ESCROW}/media/${fileId}`,
    );
    expect(fetch.mock.calls[0]![1]?.method).toBe("GET");
  });

  it("returns a coded 403 as a Tasks tool error", async () => {
    const code = "not_allowlisted";
    const message = "This wallet is not on the list.";
    const fetch = vi.fn(async () => Response.json({ error: { code, message } }, { status: 403 }));
    const { server } = await watchServer({ now: () => new Date(NOW) }, fetch);
    const result = await server.callTool({ name: "tasks.pool-claims", arguments: { id: ID } });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]!.text)).toEqual({ code, message });
  });

  it("omits an echoed request token from a coded 403 tool result", async () => {
    const code = "not_allowlisted";
    const fetch = vi.fn<typeof globalThis.fetch>(async (_input, init) => {
      const authorization = new Headers(init?.headers).get("Authorization");
      expect(authorization).toBe("Bearer main-token");
      return Response.json(
        { error: { code, message: `Refused the token ${authorization!.slice(7)}.` } },
        { status: 403 },
      );
    });
    const { server } = await watchServer({ now: () => new Date(NOW) }, fetch);
    const result = await server.callTool({ name: "tasks.pool-claims", arguments: { id: ID } });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]!.text)).toEqual({ code, message: code });
  });

  it("keeps a coded 403 and its retry delay from the V2 version lookup", async () => {
    const code = "not_allowed";
    const message = "This wallet cannot read the task.";
    const fetch = vi.fn(async () =>
      Response.json(
        { error: { code, message } },
        { status: 403, headers: { "Retry-After": "060" } },
      ),
    );
    const { server } = await watchServer({ now: () => new Date(NOW) }, fetch);
    const result = await server.callTool({ name: "tasks.release", arguments: { id: ID } });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]!.text)).toEqual({ code, message, retryAfter: "60" });
  });

  it("refuses an HTTP pool claim media link", async () => {
    const fileId = "55555555-5555-4555-8555-555555555555";
    const input = { workOrderId: ID, claimId: ESCROW, fileId };
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({
        ...input,
        downloadUrl: "http://storage.example/private",
        expiresInSeconds: 60,
        mimeType: "image/png",
        sizeBytes: 123,
        sha256: null,
      }),
    );
    const { server } = await watchServer({ now: () => new Date(NOW) }, fetch);
    const result = await server.callTool({ name: "tasks.pool-claim-media", arguments: input });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]!.text)).toMatchObject({
      code: "pool_claim_media_insecure",
    });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each(["design-content", "design_content"])(
    "posts a deliverable and returns warnings with category %s",
    async (category) => {
      const warnings = ["vague_title", "future_warning"];
      const createOrder = vi.fn(async () => ({ workOrder: { id: ID }, warnings }));
      const { server } = await watchServer({
        client: {
          deployment: async () => ({ configured: true, network: "eip155:8453", feeBp: 0 }),
          createOrder,
        } as unknown as TasksClient,
        now: () => new Date(NOW),
        randomUUID: () => ID,
      });
      const result = await server.callTool({
        name: "tasks.post",
        arguments: {
          title: "Record a proof",
          brief: "Submit a working proof.",
          deliverable: "  A public recording  ",
          deadline: "48h",
          amountUsd: "1.23",
          category,
        },
      });
      expect(result.structuredContent).toMatchObject({ warnings });
      const deadlineAt = new Date(Date.parse(NOW) + 48 * 3600_000).toISOString();
      expect(createOrder).toHaveBeenCalledWith(
        expect.objectContaining({
          shape: "task",
          milestones: [
            { index: 1, amountBaseUnits: "1230000", acceptance: "A public recording", deadlineAt },
          ],
          market: expect.objectContaining({ deadlineAt }),
          category: "design_content",
          policyFamily: "design-content",
        }),
        expect.anything(),
      );
    },
  );

  it("returns a saved private post without funding", async () => {
    const saved = { action: "draft_saved", draftId: ID, url: "https://tasks.example/orders/" + ID };
    const createOrder = vi.fn(async () => saved);
    const { server } = await watchServer({
      client: {
        deployment: async () => ({ configured: true, network: "eip155:8453", feeBp: 0 }),
        createOrder,
      } as unknown as TasksClient,
      now: () => new Date(NOW),
      randomUUID: () => ID,
    });
    const result = await server.callTool({
      name: "tasks.post",
      arguments: {
        title: "Record a proof",
        brief: "Submit working proof.",
        deadline: "48h",
        amountUsd: "100",
        draft: true,
        category: "software-api",
      },
    });
    expect(result.structuredContent).toMatchObject(saved);
    expect(createOrder).toHaveBeenCalledWith(
      expect.objectContaining({ draft: true, policyFamily: "software-api" }),
      expect.anything(),
    );
  });
  it.each([
    [{ draft: true, fund: true }, "draft and fund"],
    [{ draft: true, webhookUrl: "https://hooks.example/tasks" }, "draft and webhookUrl"],
  ])("refuses a draft with %j before any request", async (options, message) => {
    const client = { deployment: vi.fn(), createOrder: vi.fn(), post: vi.fn() };
    const { server } = await watchServer({
      client: client as unknown as TasksClient,
      now: () => new Date(NOW),
      randomUUID: () => ID,
    });
    const result = await server.callTool({
      name: "tasks.post",
      arguments: {
        title: "Record a proof",
        brief: "Submit working proof.",
        deadline: "48h",
        amountUsd: "100",
        ...options,
      },
    });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain(message);
    for (const method of Object.values(client)) expect(method).not.toHaveBeenCalled();
  });
  it("says that a webhook was not configured on an automatic draft", async () => {
    const saved = { action: "draft_saved", draftId: ID, url: "https://tasks.example/orders/" + ID };
    const configureWebhook = vi.fn();
    const { server } = await watchServer({
      client: {
        deployment: async () => ({ configured: true, network: "eip155:8453", feeBp: 0 }),
        createOrder: async () => saved,
        configureWebhook,
      } as unknown as TasksClient,
      now: () => new Date(NOW),
      randomUUID: () => ID,
    });
    const result = await server.callTool({
      name: "tasks.post",
      arguments: {
        title: "Record a proof",
        brief: "Submit working proof.",
        deadline: "48h",
        amountUsd: "100",
        webhookUrl: "https://hooks.example/tasks",
      },
    });
    expect(result.structuredContent).toMatchObject({ ...saved, webhookConfigured: false });
    expect(configureWebhook).not.toHaveBeenCalled();
  });
  it.each([
    ["2026-10-09T12:00:00Z", "pool", true],
    ["24h", "pool", true],
    ["2026-10-09T12:00:00.1234Z", "pool", false],
    [NOW, "pool", false],
    ["48h", "pool", false],
    ["24h", "task", false],
  ] as const)("validates the post cutoff %s for %s", async (claimsCloseAt, shape, valid) => {
    const client = {
      deployment: vi.fn(async () => ({ configured: true, network: "eip155:8453", feeBp: 0 })),
      createOrder: vi.fn(async () => ({ workOrder: { id: ID } })),
    } as unknown as TasksClient;
    const { server } = await watchServer({
      client,
      now: () => new Date(NOW),
      randomUUID: () => ID,
    });
    const result = await server.callTool({
      name: "tasks.post",
      arguments: {
        title: "Record a proof",
        brief: "Submit working proof.",
        deadline: "48h",
        shape,
        ...(shape === "pool" ? { budget: "100", rewardPerClaim: "1" } : { amountUsd: "100" }),
        claimsCloseAt,
      },
    });
    if (valid) {
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      expect(client.createOrder).toHaveBeenCalledWith(
        expect.objectContaining({ claimsCloseAt: "2026-10-09T12:00:00.000Z" }),
        { idempotencyKey: ID },
      );
    } else {
      expect(result.isError).toBe(true);
      expect(JSON.parse(result.content[0]!.text)).toMatchObject({ code: "claims_close_invalid" });
      expect(client.createOrder).not.toHaveBeenCalled();
      expect(client.deployment).not.toHaveBeenCalled();
    }
  });

  it("surfaces pending answers for the poster", async () => {
    const answer = {
      orderId: ID,
      title: "Build a page",
      action: "answer",
      role: "poster",
      clientVerb: "answer",
      summary: "2 unanswered questions",
      deepLink: `/tasks/${ID}#task-questions-title`,
    };
    const fetch = vi.fn(async () => Response.json({ pendingActions: [answer] }));
    const { server } = await watchServer({ now: () => new Date(NOW) }, fetch);
    const result = await server.callTool({ name: "tasks.pending", arguments: { role: "poster" } });
    expect(result.structuredContent).toEqual({ pendingActions: [answer] });
  });
});

describe("V2 task fee interfaces", () => {
  it.each(["dispute", "counter-evidence"])("refuses %s fee approval through MCP", async (verb) => {
    const client = {
      getOrder: vi.fn(async () => ({
        workOrder: {
          version: "work-order-view-v1",
          id: ID,
          milestones: [
            {
              id: ESCROW,
              workOrderId: ID,
              amountBaseUnits: "100000000",
              escrowContract: "0x1111111111111111111111111111111111111111",
            },
          ],
        },
      })),
      deployment: vi.fn(async () => ({ configured: true, feeBp: 500 })),
    } as unknown as TasksClient;
    const chain = {
      ...missingTasksChain,
      available: true,
      disputeFee: vi.fn(async () => 20_000_000n),
      dispute: vi.fn(),
      counterEvidence: vi.fn(),
      resolveUnmatched: vi.fn(),
    };
    const { server, home, store } = await watchServer({ client, chain, now: () => new Date(NOW) });
    await store.setSpendCaps("main", { perCallAtomic: "100000000", perDayAtomic: "100000000" });
    await mkdir(join(home, "agents"));
    await writeFile(
      join(home, "agents", "strict.json"),
      JSON.stringify({
        version: 1,
        name: "strict",
        wallet: "main",
        model: "test",
        instructions: "Require approval",
        maxPerTaskUsd: 100,
        approveAboveUsd: 10,
        createdAt: NOW,
      }),
    );
    const result = await server.callTool({
      name: `tasks.${verb}`,
      arguments: { id: ID, evidenceHash: TX },
    });
    expect(result, JSON.stringify(result)).toMatchObject({
      isError: true,
      structuredContent: {
        ok: false,
        approval: true,
        disputeFee: { baseUnits: "20000000", usd: "20.00" },
      },
    });
    expect(chain.dispute).not.toHaveBeenCalled();
    expect(chain.counterEvidence).not.toHaveBeenCalled();
  });
});

describe("task chain indexing waits", () => {
  async function fundFixture(advanceToLocked: boolean) {
    let time = Date.parse(NOW);
    let broadcast = false;
    let postBroadcastReads = 0;
    const milestone = {
      id: ESCROW,
      workOrderId: ID,
      amountBaseUnits: "100000",
      state: "agreed",
      escrowState: "created" as "created" | "locked",
      resolution: null,
      escrowContract: "0x1111111111111111111111111111111111111111",
    };
    const getOrder = vi.fn(async () => {
      if (broadcast) postBroadcastReads++;
      return {
        workOrder: {
          version: "work-order-view-v1" as const,
          id: ID,
          role: "client",
          milestones: [milestone],
        },
      };
    });
    const client = {
      getOrder,
      deployment: vi.fn(async () => ({ configured: true, feeBp: 250 })),
    } as unknown as TasksClient;
    const result = {
      txHash: TX,
      operation: {},
      milestone: {
        id: ESCROW,
        workOrderId: ID,
        state: "agreed",
        escrowState: "created",
        resolution: null,
      },
    } as never;
    const chain = {
      ...missingTasksChain,
      available: true,
      fund: vi.fn(async () => {
        broadcast = true;
        return result;
      }),
    } satisfies TasksChain;
    const sleep = vi.fn(async (ms: number) => {
      time += ms;
      if (advanceToLocked) milestone.escrowState = "locked";
    });
    const fixture = await watchServer({ client, chain, sleep, now: () => new Date(time) });
    return { ...fixture, chain, getOrder, postBroadcastReads: () => postBroadcastReads, sleep };
  }

  it("waits by default for funding to appear in the indexed order", async () => {
    const fixture = await fundFixture(true);

    const result = await fixture.server.callTool({ name: "tasks.fund", arguments: { id: ID } });

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      wait: { reached: true, polls: 2, elapsedMs: 3_000 },
    });
    expect(fixture.chain.fund).toHaveBeenCalledOnce();
    expect(fixture.postBroadcastReads()).toBe(2);
    expect(fixture.sleep).toHaveBeenCalledOnce();
  });

  it("skips every post-operation order read when wait is false", async () => {
    const fixture = await fundFixture(true);

    const result = await fixture.server.callTool({
      name: "tasks.fund",
      arguments: { id: ID, wait: false },
    });

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({ wait: null });
    expect(fixture.chain.fund).toHaveBeenCalledOnce();
    expect(fixture.postBroadcastReads()).toBe(0);
    expect(fixture.sleep).not.toHaveBeenCalled();
  });

  it("returns a normal result after exactly 60 seconds when indexing does not advance", async () => {
    const fixture = await fundFixture(false);

    const result = await fixture.server.callTool({ name: "tasks.fund", arguments: { id: ID } });

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      wait: { reached: false, elapsedMs: 60_000 },
    });
    expect(fixture.chain.fund).toHaveBeenCalledOnce();
    expect(fixture.sleep).toHaveBeenCalledTimes(20);
  });

  it("preserves a polling server code without repeating funding", async () => {
    const fixture = await fundFixture(false);
    fixture.getOrder.mockResolvedValueOnce(await fixture.getOrder());
    fixture.getOrder.mockRejectedValueOnce(
      new TasksClientError("http", "Indexer unavailable", 503, "indexer_down"),
    );
    const result = await fixture.server.callTool({ name: "tasks.fund", arguments: { id: ID } });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]!.text)).toMatchObject({
      code: "indexer_down",
      message: "Indexer unavailable",
    });
    expect(fixture.chain.fund).toHaveBeenCalledOnce();
    expect(fixture.sleep).not.toHaveBeenCalled();
  });

  it("does not poll after a poster signs because posters do not create escrow", async () => {
    const poster = privateKeyToAccount(PRIVATE_KEY);
    const provider = privateKeyToAccount(`0x${"11".repeat(32)}`);
    const structuredTerms = {
      version: "work-milestone-terms-v1" as const,
      title: "Write a report",
      description: "Write a complete useful report.",
      deliverables: ["A report"],
      acceptanceCriteria: ["Complete"],
      revisionCount: 0,
      deadline: NOW,
      workDurationSeconds: 86_400,
      acceptanceWindowSeconds: 604_800,
      budget: {
        network: "eip155:8453" as const,
        asset: "eip155:8453/erc20:0x1111111111111111111111111111111111111111",
        amountBaseUnits: "100000",
      },
      escrow: {
        protocol: "escrow-v1" as const,
        contract: "0x2222222222222222222222222222222222222222",
      },
      evidenceRules: { acceptedInputs: ["text" as const], exactCommitRequired: false },
    };
    const brief = "The exact report.";
    const frozen = freezeScopeTerms(structuredTerms, brief);
    const signingPayload = {
      version: "work-scope-signature-v1",
      workOrderId: ID,
      trancheOrdinal: 1,
      scopeVersion: 1,
      termsHash: frozen.termsHash,
    } as const;
    const scope = {
      id: ESCROW,
      workOrderId: ID,
      version: 1,
      trancheOrdinal: 1,
      state: "proposed",
      proposedByRole: "provider",
      structuredTerms,
      brief,
      termsHash: frozen.termsHash,
      signingPayload,
      proposerAddress: provider.address,
      proposerSignature: await provider.signMessage({ message: canonicalJson(signingPayload) }),
    } as const;
    const milestone = {
      id: ESCROW,
      workOrderId: ID,
      ordinal: 1,
      termsHash: frozen.termsHash,
      escrowState: null,
    };
    const acceptance = {
      scope: { ...scope, state: "accepted" as const, milestoneId: ESCROW },
      milestone,
    };
    const getOrder = vi.fn(async () => ({
      workOrder: {
        version: "work-order-view-v1" as const,
        id: ID,
        role: "client",
        clientAddress: poster.address,
        acceptedProposalId: ESCROW,
        proposals: [{ id: ESCROW, providerAddress: provider.address }],
        milestones: [milestone],
      },
    }));
    const client = {
      getOrder,
      getScopes: vi.fn(async () => ({ scopes: [scope] })),
      signScope: vi.fn(async () => acceptance),
    } as unknown as TasksClient;
    vi.spyOn(WalletSession.prototype, "payment").mockResolvedValue({
      wallet: { name: "main" },
      account: poster,
    });
    vi.spyOn(WalletSession.prototype, "addressesFor").mockResolvedValue({
      wallet: { name: "main" },
      address: poster.address,
    });
    const sleep = vi.fn(async () => undefined);
    const { server } = await watchServer({ client, sleep, now: () => new Date(NOW) });

    const result = await server.callTool({
      name: "tasks.sign",
      arguments: { id: ID, counterparty: provider.address },
    });

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({ escrowCreation: null, wait: null });
    expect(getOrder).toHaveBeenCalledTimes(2);
    expect(sleep).not.toHaveBeenCalled();
  });
});

describe("bounded task watch", () => {
  it("polls until the window expires without polling at or beyond the deadline", async () => {
    const clock = fakeClock();
    const events = vi.fn(async () => ({ events: [], nextAfter: 3 }));
    const { server } = await watchServer({
      client: { events } as unknown as TasksClient,
      now: clock.now,
      sleep: clock.sleep,
    });
    const result = server.callTool({
      name: "tasks.watch",
      arguments: { id: ID, after: 3, waitSeconds: 2 },
    });
    await clock.interval();
    expect(events).toHaveBeenCalledTimes(1);
    clock.advance(1000);
    await clock.interval();
    expect(events).toHaveBeenCalledTimes(2);
    clock.advance(1000);
    expect(await result).toMatchObject({
      structuredContent: { events: [], nextCursor: 3, timedOut: true },
    });
    expect(clock.now().getTime() - Date.parse(NOW)).toBe(2000);
    expect(events).toHaveBeenCalledTimes(2);
    clock.advance(30000);
    await Promise.resolve();
    expect(events).toHaveBeenCalledTimes(2);
  });

  it("bounds a pending events request and aborts its transport", async () => {
    const clock = fakeClock();
    const started = deferred<AbortSignal>();
    const events = vi.fn<TasksClient["events"]>(async (_id, _query, request) => {
      started.resolve(request!.signal!);
      return await new Promise<never>(() => undefined);
    });
    const { server } = await watchServer({
      client: { events } as unknown as TasksClient,
      now: clock.now,
      sleep: clock.sleep,
    });
    const result = server.callTool({
      name: "tasks.watch",
      arguments: { id: ID, after: 7, waitSeconds: 25 },
    });
    const signal = await started.promise;
    clock.advance(25000);
    expect(await result).toMatchObject({
      structuredContent: { events: [], nextCursor: 7, timedOut: true },
    });
    expect(signal.aborted).toBe(true);
    expect(events).toHaveBeenCalledOnce();
  });

  it("stops waiting for a pending sign-in refresh, lets it finish and starts no poll after timeout", async () => {
    const clock = fakeClock();
    const started = deferred<AbortSignal>();
    const refresh = deferred<Response>();
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      started.resolve(init!.signal!);
      return await refresh.promise;
    });
    const events = vi.fn();
    const { server, secrets } = await watchServer(
      { client: { events } as unknown as TasksClient, now: clock.now, sleep: clock.sleep },
      fetchImpl,
    );
    await secrets.set(
      agentSecretAccounts("main").tokens,
      JSON.stringify({
        accessToken: "expired-token",
        refreshToken: "refresh-token",
        expiresAt: Date.parse(NOW),
        scopes: ["tasks"],
      }),
    );
    const result = server.callTool({ name: "tasks.watch", arguments: { id: ID, waitSeconds: 1 } });
    const signal = await started.promise;
    clock.advance(1000);
    expect(await result).toMatchObject({
      structuredContent: { events: [], nextCursor: 0, timedOut: true },
    });
    // The watch gave up, but the refresh request itself must run on and store its pair.
    expect(signal.aborted).toBe(false);
    expect(events).not.toHaveBeenCalled();
    refresh.resolve(
      Response.json({
        access_token: "refreshed",
        token_type: "Bearer",
        expires_in: 3600,
        refresh_token: "next",
        scope: "tasks",
      }),
    );
    await vi.waitFor(async () =>
      expect(JSON.parse((await secrets.get(agentSecretAccounts("main").tokens))!)).toMatchObject({
        accessToken: "refreshed",
        refreshToken: "next",
      }),
    );
    expect(events).not.toHaveBeenCalled();
  });

  it("preserves the cursor when a late page is discarded", async () => {
    const clock = fakeClock();
    const events = vi.fn(async () => {
      clock.advance(2000);
      return {
        events: [{ sequence: 9, type: "task.paid", payload: { state: "paid" } }],
        nextAfter: 9,
      };
    });
    const { server } = await watchServer({
      client: { events } as unknown as TasksClient,
      now: clock.now,
      sleep: () => new Promise<void>(() => undefined),
    });
    const result = await server.callTool({
      name: "tasks.watch",
      arguments: { id: ID, after: 7, waitSeconds: 1 },
    });
    expect(result).toMatchObject({
      structuredContent: { events: [], nextCursor: 7, timedOut: true },
    });
  });

  it("returns immediately for a zero-second window", async () => {
    const clock = fakeClock();
    const events = vi.fn();
    const { server } = await watchServer({
      client: { events } as unknown as TasksClient,
      now: clock.now,
      sleep: clock.sleep,
    });
    expect(
      await server.callTool({
        name: "tasks.watch",
        arguments: { id: ID, after: 5, waitSeconds: 0 },
      }),
    ).toMatchObject({ structuredContent: { events: [], nextCursor: 5, timedOut: true } });
    expect(events).not.toHaveBeenCalled();
    expect(clock.sleep).not.toHaveBeenCalled();
  });
});

describe("task wallet and route boundaries", () => {
  it("shows a public task with an empty wallet store and no wallet selection", async () => {
    const home = await mkdtemp(join(tmpdir(), "vapi-mcp-empty-wallets-"));
    const secrets = memorySecretStore();
    const store = await WalletStore.open(home, { secrets, env: {} });
    const client = {
      publicTask: vi.fn(async () => ({ id: ID, title: "Public task", receiptUrl: null })),
      getOrder: vi.fn(),
    } as unknown as TasksClient;
    const factory = vi.fn<(options: TasksClientOptions) => TasksClient>(() => client);
    const server = createVapiServer({
      account: privateKeyToAccount(PRIVATE_KEY),
      config: getDefaultConfig({}),
      store,
      env: { VAPI_HOME: home },
      secretStore: secrets,
      fetchImpl: vi.fn(async () => {
        throw new Error("public task read used injected client");
      }),
      agentLink: { apiBase: API_BASE },
      tasks: { client: factory },
    });
    cleanups.push(async () => {
      await server.close();
      await rm(home, { recursive: true, force: true });
    });

    const result = await server.callTool({ name: "tasks.show", arguments: { id: ID } });
    const status = await server.callTool({ name: "tasks.status", arguments: { id: ID } });

    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    expect(result.structuredContent).toMatchObject({ task: { id: ID, title: "Public task" } });
    expect(status.isError, JSON.stringify(status)).not.toBe(true);
    expect(status.structuredContent).toMatchObject({ task: { id: ID, title: "Public task" } });
    expect(client.publicTask).toHaveBeenCalledTimes(2);
    expect(client.getOrder).not.toHaveBeenCalled();
    expect(factory).toHaveBeenCalledTimes(2);
    for (const [options] of factory.mock.calls) expect(options).not.toHaveProperty("token");
  });

  it.each(["tool argument", "server option", "environment"] as const)(
    "rejects a missing wallet selected by %s without fetching the public task",
    async (selection) => {
      const home = await mkdtemp(join(tmpdir(), "vapi-mcp-missing-wallet-"));
      const secrets = memorySecretStore();
      const store = await WalletStore.open(home, { secrets, env: {} });
      const client = { publicTask: vi.fn(), getOrder: vi.fn() } as unknown as TasksClient;
      const factory = vi.fn<(options: TasksClientOptions) => TasksClient>(() => client);
      const server = createVapiServer({
        account: privateKeyToAccount(PRIVATE_KEY),
        config: getDefaultConfig({}),
        store,
        env: {
          VAPI_HOME: home,
          ...(selection === "environment" ? { VAPI_WALLET: "missing" } : {}),
        },
        ...(selection === "server option" ? { wallet: "missing" } : {}),
        secretStore: secrets,
        fetchImpl: vi.fn(async () => {
          throw new Error("missing wallet must fail before fetching");
        }),
        agentLink: { apiBase: API_BASE },
        tasks: { client: factory },
      });
      cleanups.push(async () => {
        await server.close();
        await rm(home, { recursive: true, force: true });
      });

      const result = await server.callTool({
        name: "tasks.show",
        arguments: { id: ID, ...(selection === "tool argument" ? { wallet: "missing" } : {}) },
      });
      const status = await server.callTool({
        name: "tasks.status",
        arguments: { id: ID, ...(selection === "tool argument" ? { wallet: "missing" } : {}) },
      });

      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).toContain("No account named missing");
      expect(status.isError).toBe(true);
      expect(JSON.stringify(status)).toContain("No account named missing");
      expect(factory).not.toHaveBeenCalled();
      expect(client.publicTask).not.toHaveBeenCalled();
      expect(client.getOrder).not.toHaveBeenCalled();
    },
  );

  it("keeps the unlinked status fallback separate from show without writing to stdout", async () => {
    const publicTask = vi.fn().mockResolvedValue({ id: ID, receiptUrl: null });
    const factory = vi.fn(() => ({ publicTask }) as unknown as TasksClient);
    const { server, store } = await watchServer({ client: factory, now: () => new Date(NOW) });
    await store.clearLink("main");
    const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    for (const name of ["tasks.show", "tasks.status"]) {
      const result = await server.callTool({ name, arguments: { id: ID } });
      expect(result.structuredContent).toMatchObject({ task: { id: ID } });
      expect(factory).toHaveBeenCalledTimes(name === "tasks.show" ? 1 : 2);
      factory.mockClear();
    }
    expect(write).not.toHaveBeenCalled();
  });

  it("uses the public status card when the selected wallet is not linked", async () => {
    const payment = vi.spyOn(WalletSession.prototype, "payment");
    const client = {
      publicTask: vi.fn(async () => ({ id: ID, title: "Public task", receiptUrl: null })),
      chainState: vi.fn(),
      events: vi.fn(),
    } as unknown as TasksClient;
    const factory = vi.fn<(options: TasksClientOptions) => TasksClient>(() => client);
    const { server, store } = await watchServer({ client: factory, now: () => new Date(NOW) });
    await store.clearLink("main");

    const status = await server.callTool({ name: "tasks.status", arguments: { id: ID } });

    expect(status.isError, JSON.stringify(status)).not.toBe(true);
    expect(status.structuredContent).toMatchObject({ task: { id: ID, title: "Public task" } });
    expect(client.publicTask).toHaveBeenCalledOnce();
    expect(client.chainState).not.toHaveBeenCalled();
    expect(client.events).not.toHaveBeenCalled();
    for (const [options] of factory.mock.calls) expect(options).not.toHaveProperty("token");
    expect(payment).not.toHaveBeenCalled();
  });

  it("refuses scope signing without the human-confirmed counterparty before signing or persistence", async () => {
    const signer = privateKeyToAccount(PRIVATE_KEY);
    const signMessage = vi.fn(signer.signMessage);
    const payment = vi
      .spyOn(WalletSession.prototype, "payment")
      .mockResolvedValue({ wallet: { name: "main" }, account: { ...signer, signMessage } });
    const client = { getOrder: vi.fn() } as unknown as TasksClient;
    const { server, home } = await watchServer({ client });

    const result = await server.callTool({ name: "tasks.sign", arguments: { id: ID } });

    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]!.text)).toEqual({
      code: "counterparty_required",
      message:
        "Supply counterparty from tasks.show to confirm the task's money direction before signing.",
    });
    expect(payment).not.toHaveBeenCalled();
    expect(client.getOrder).not.toHaveBeenCalled();
    expect(signMessage).not.toHaveBeenCalled();
    await expect(
      readFile(join(home, "tasks", "scope-bindings.json"), "utf8"),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("preserves the missing local party-binding message through tasks.fund", async () => {
    const message =
      "The task parties are not bound on this machine. Sign the scope with `vapi task sign` on this machine first; an explicit --counterparty only confirms an existing binding.";
    const client = {
      getOrder: vi.fn(async () => ({
        workOrder: {
          version: "work-order-view-v1",
          id: ID,
          role: "client",
          milestones: [
            {
              id: ESCROW,
              workOrderId: ID,
              amountBaseUnits: "100000",
              state: "agreed",
              escrowState: "created",
              resolution: null,
              escrowContract: "0x1111111111111111111111111111111111111111",
            },
          ],
        },
      })),
      deployment: vi.fn(async () => ({ configured: true, feeBp: 250 })),
    } as unknown as TasksClient;
    const chain = {
      ...missingTasksChain,
      available: true,
      fund: vi.fn(async () => {
        throw new TasksPartiesNotBoundError();
      }),
    };
    const { server, home } = await watchServer({ client, chain, now: () => new Date(NOW) });

    const result = await server.callTool({ name: "tasks.fund", arguments: { id: ID } });

    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]!.text)).toEqual({ code: "task_error", message });
    expect(chain.fund).toHaveBeenCalledOnce();
    await expect(
      readFile(join(home, "tasks", "scope-bindings.json"), "utf8"),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("reports missing chain after signing a worker scope and preserves the acceptance", async () => {
    const structuredTerms = {
      version: "work-milestone-terms-v1" as const,
      title: "Write a report",
      description: "Write a complete useful report.",
      acceptanceCriteria: ["Report is complete"],
      workDurationSeconds: 86_400,
      acceptanceWindowSeconds: 604_800,
      budget: {
        network: "eip155:8453" as const,
        asset: "eip155:8453/erc20:0x1111111111111111111111111111111111111111",
        amountBaseUnits: "1000000",
      },
      escrow: {
        protocol: "escrow-v1" as const,
        contract: "0x2222222222222222222222222222222222222222",
      },
      evidenceRules: { acceptedInputs: ["text" as const], exactCommitRequired: false },
      deliverables: ["A written report"],
      revisionCount: 0,
      deadline: NOW,
    };
    const brief = "Write and deliver the agreed report.";
    const frozen = freezeScopeTerms(structuredTerms, brief);
    const payload = {
      version: "work-scope-signature-v1",
      workOrderId: ID,
      trancheOrdinal: 1,
      scopeVersion: 1,
      termsHash: frozen.termsHash,
    };
    const scope = {
      id: ESCROW,
      workOrderId: ID,
      version: 1,
      trancheOrdinal: 1,
      state: "proposed",
      proposedByRole: "client",
      structuredTerms,
      brief,
      termsHash: frozen.termsHash,
      signingPayload: payload,
      proposerAddress: privateKeyToAccount(`0x${"11".repeat(32)}`).address,
      proposerSignature: await privateKeyToAccount(`0x${"11".repeat(32)}`).signMessage({
        message: canonicalJson(payload),
      }),
    };
    const milestone = {
      id: ESCROW,
      workOrderId: ID,
      ordinal: 1,
      termsHash: frozen.termsHash,
      escrowState: null as null | "locked",
    };
    const acceptance = { scope: { ...scope, state: "accepted", milestoneId: ESCROW }, milestone };
    const signer = privateKeyToAccount(PRIVATE_KEY);
    const client = {
      getOrder: vi.fn(async () => ({
        workOrder: {
          id: ID,
          version: "work-order-view-v1",
          role: "provider",
          clientAddress: scope.proposerAddress,
          acceptedProposalId: ESCROW,
          proposals: [{ id: ESCROW, providerAddress: signer.address }],
          milestones: [milestone],
        },
      })),
      getScopes: vi.fn(async () => ({ scopes: [scope] })),
      signScope: vi.fn(async () => acceptance),
    } as unknown as TasksClient;
    const payment = vi
      .spyOn(WalletSession.prototype, "payment")
      .mockResolvedValue({ wallet: { name: "main" }, account: signer });
    vi.spyOn(WalletSession.prototype, "addressesFor").mockResolvedValue({
      wallet: { name: "main" },
      address: signer.address,
    });
    const { server } = await watchServer({
      client,
      chain: { ...missingTasksChain, signingAddress: signer.address },
      now: () => new Date(NOW),
      randomUUID: () => ID,
    });
    const result = await server.callTool({
      name: "tasks.sign",
      arguments: { id: ID, counterparty: scope.proposerAddress },
    });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]!.text)).toEqual({
      code: "chain_unavailable",
      message: "An acting wallet is required for task chain operations.",
      acceptance: {
        ...acceptance,
        terms: {
          role: "provider",
          self: signer.address,
          direction: "you deliver work to the poster",
          counterparty: privateKeyToAccount(`0x${"11".repeat(32)}`).address,
          amountBaseUnits: "1000000",
          asset: structuredTerms.budget.asset,
          network: "eip155:8453",
          deadline: NOW,
          deliverables: ["A written report"],
          title: "Write a report",
        },
      },
    });
    expect(payment).toHaveBeenCalledWith("main");
    expect(client.signScope).toHaveBeenCalledOnce();
    expect(JSON.stringify(result)).not.toContain(PRIVATE_KEY);

    milestone.escrowState = "locked";
    const succeeded = await server.callTool({
      name: "tasks.sign",
      arguments: { id: ID, counterparty: scope.proposerAddress },
    });
    expect(succeeded.isError).toBeFalsy();
    expect(succeeded.structuredContent).toMatchObject({
      wait: null,
      terms: {
        amountBaseUnits: "1000000",
        asset: structuredTerms.budget.asset,
        network: "eip155:8453",
        deadline: NOW,
        deliverables: ["A written report"],
        title: "Write a report",
      },
    });
  });

  it("recovers accepted worker signing through the lazy wallet identity without a new scope signature", async () => {
    const signer = privateKeyToAccount(PRIVATE_KEY);
    const other = privateKeyToAccount(`0x${"11".repeat(32)}`);
    const structuredTerms = {
      version: "work-milestone-terms-v1" as const,
      title: "Write a report",
      description: "Write a complete useful report.",
      deliverables: ["A report"],
      acceptanceCriteria: ["Complete"],
      revisionCount: 0,
      deadline: NOW,
      workDurationSeconds: 86400,
      acceptanceWindowSeconds: 604800,
      budget: {
        network: "eip155:8453" as const,
        asset: "eip155:8453/erc20:0x1111111111111111111111111111111111111111",
        amountBaseUnits: "1000000",
      },
      escrow: {
        protocol: "escrow-v1" as const,
        contract: "0x2222222222222222222222222222222222222222",
      },
      evidenceRules: { acceptedInputs: ["text" as const], exactCommitRequired: false },
    };
    const brief = "The exact report.";
    const frozen = freezeScopeTerms(structuredTerms, brief);
    const signingPayload = {
      version: "work-scope-signature-v1",
      workOrderId: ID,
      trancheOrdinal: 1,
      scopeVersion: 1,
      termsHash: frozen.termsHash,
    };
    const message = canonicalJson(signingPayload);
    const scope = {
      id: ESCROW,
      workOrderId: ID,
      version: 1,
      trancheOrdinal: 1,
      state: "accepted",
      proposedByRole: "client",
      structuredTerms,
      brief,
      termsHash: frozen.termsHash,
      signingPayload,
      milestoneId: ESCROW,
      acceptedAt: NOW,
      proposerAddress: other.address,
      proposerSignature: await other.signMessage({ message }),
      counterpartyAddress: signer.address,
      counterpartySignature: await signer.signMessage({ message }),
    };
    const milestone = {
      id: ESCROW,
      workOrderId: ID,
      ordinal: 1,
      termsHash: frozen.termsHash,
      termsFrozenAt: NOW,
      escrowState: null,
    };
    const signMessage = vi.fn(signer.signMessage);
    vi.spyOn(WalletSession.prototype, "payment").mockResolvedValue({
      wallet: { name: "main" },
      account: { ...signer, signMessage },
    });
    vi.spyOn(WalletSession.prototype, "addressesFor").mockResolvedValue({
      wallet: { name: "main" },
      address: signer.address,
    });
    const client = {
      getOrder: vi.fn(async () => ({
        workOrder: {
          id: ID,
          version: "work-order-view-v1",
          role: "provider",
          clientAddress: other.address,
          acceptedProposalId: ESCROW,
          proposals: [{ id: ESCROW, providerAddress: signer.address }],
          milestones: [milestone],
        },
      })),
      getScopes: vi.fn(async () => ({ scopes: [scope] })),
      signScope: vi.fn(),
      deployment: vi.fn(async () => ({ configured: false })),
    } as unknown as TasksClient;
    const { server, home } = await watchServer({ client, now: () => new Date(NOW) });
    const result = await server.callTool({
      name: "tasks.sign",
      arguments: { id: ID, counterparty: other.address },
    });
    expect(JSON.parse(result.content[0]!.text)).toMatchObject({
      acceptance: { scope: { state: "accepted" }, terms: { counterparty: other.address } },
    });
    expect(await readFile(join(home, "tasks", "scope-bindings.json"), "utf8")).toContain(
      signer.address,
    );
    expect(client.signScope).not.toHaveBeenCalled();
    expect(signMessage).not.toHaveBeenCalled();
  });

  it("signs proposals and submissions using the selected wallet without returning secrets", async () => {
    const signer = privateKeyToAccount(PRIVATE_KEY);
    const signMessage = vi.fn(signer.signMessage);
    const payment = vi
      .spyOn(WalletSession.prototype, "payment")
      .mockResolvedValue({ wallet: { name: "work" }, account: { ...signer, signMessage } });
    const proposal = vi.fn(async () => ({ proposal: { id: ESCROW } }));
    const submission = vi.fn(async () => ({ submission: { id: ESCROW } }));
    const createOrder = vi.fn(async () => ({ workOrder: { id: ID } }));
    const configureWebhook = vi.fn(async () => ({
      webhookUrl: "https://example.test/hook",
      secret: "webhook-secret",
    }));
    const deployment = {
      configured: true,
      feeBp: 250,
      network: "eip155:8453",
      usdc: "0x1111111111111111111111111111111111111111",
      escrowContract: "0x2222222222222222222222222222222222222222",
    };
    const client = {
      getOrder: vi.fn(async () => ({
        workOrder: {
          id: ID,
          title: "Write a report",
          description: "Write a complete useful report.",
        },
      })),
      deployment: vi.fn(async () => deployment),
      propose: proposal,
      submit: submission,
      createOrder,
      configureWebhook,
      sendMessage: vi.fn(async () => {
        throw new TasksClientError("http", "Denied", 403, "insufficient_scope");
      }),
      chainState: vi.fn(async () => ({ workOrderId: ID, milestones: [], observedAt: NOW })),
      events: vi.fn(async () => ({ events: [], nextAfter: 0 })),
      publicTask: vi.fn(async () => ({
        id: ID,
        title: "Write a report",
        briefFull: "Write a complete useful report.",
        durationSeconds: 3600,
        amount: { gross: "100000" },
      })),
    } as unknown as TasksClient;
    let clock = Date.parse(NOW);
    let advanceDuringClientSetup = false;
    const factory = vi.fn<(options: TasksClientOptions) => TasksClient>(() => {
      if (advanceDuringClientSetup) {
        clock += 5 * 60 * 1_000;
        advanceDuringClientSetup = false;
      }
      return client;
    });
    const { server, store, secrets } = await watchServer({
      client: factory,
      now: () => new Date(clock),
    });
    await store.create("work");
    await store.setLink("work", {
      apiBase: API_BASE,
      clientId: "agent_work",
      owner: signer.address,
      label: "work",
      scopes: ["tasks"],
      linkedAt: NOW,
    });
    await secrets.set(
      agentSecretAccounts("work").tokens,
      JSON.stringify({
        accessToken: "work-token",
        refreshable: false,
        expiresAt: Date.parse(NOW) + 86400000,
        scopes: ["tasks"],
      }),
    );
    const proposed = await server.callTool({
      name: "tasks.propose",
      arguments: {
        id: ID,
        wallet: "work",
        priceUsd: "0.10",
        duration: "10m",
        note: "A complete proposal note.",
      },
    });
    const submitted = await server.callTool({
      name: "tasks.submit",
      arguments: { id: ID, wallet: "work", proofUrls: ["https://example.test/proof"] },
    });
    advanceDuringClientSetup = true;
    const posted = await server.callTool({
      name: "tasks.post",
      arguments: {
        wallet: "work",
        title: "Build an API",
        brief: "Build a complete useful API.",
        amountUsd: "12.50",
        deadline: "1h",
        intake: "submissions",
        maxAwards: 3,
        webhookUrl: "https://example.test/hook",
      },
    });
    const insufficient = await server.callTool({
      name: "tasks.message",
      arguments: { id: ID, wallet: "work", text: "Hello" },
    });
    const factoriesBeforeStatus = factory.mock.calls.length;
    const status = await server.callTool({
      name: "tasks.status",
      arguments: { id: ID, wallet: "work" },
    });
    expect(proposed.isError, JSON.stringify(proposed)).not.toBe(true);
    expect(submitted.isError, JSON.stringify(submitted)).not.toBe(true);
    expect(posted.isError, JSON.stringify(posted)).not.toBe(true);
    expect(status.isError, JSON.stringify(status)).not.toBe(true);
    expect(status.structuredContent).toMatchObject({
      task: { id: ID },
      chainState: { workOrderId: ID },
      events: [],
      nextAfter: 0,
    });
    expect(factory.mock.calls).toHaveLength(factoriesBeforeStatus + 1);
    expect(factory.mock.lastCall?.[0]).toMatchObject({ token: "work-token" });
    expect(client.chainState).toHaveBeenCalledWith(ID);
    expect(client.events).toHaveBeenCalledWith(ID, { wait: 0 });
    expect(createOrder).toHaveBeenCalledWith(
      {
        title: "Build an API",
        description: "Build a complete useful API.",
        policyFamily: "general-digital",
        market: {
          intake: "submissions",
          maxAwards: 3,
          audience: "anyone",
          proofKinds: ["url", "file"],
          budget: { network: "eip155:8453", asset: "USDC", amountBaseUnits: "12500000" },
          deadlineAt: "2026-10-08T13:00:00.000Z",
        },
      },
      expect.objectContaining({ idempotencyKey: expect.any(String) }),
    );
    expect(configureWebhook).toHaveBeenCalledWith(ID, { url: "https://example.test/hook" });
    expect(JSON.parse(insufficient.content[0]!.text)).toEqual({
      code: "insufficient_scope",
      message: "This sign-in lacks Tasks access. Run vapi login again.",
    });
    expect(payment.mock.calls).toEqual([["work"], ["work"]]);
    expect(signMessage).toHaveBeenCalledTimes(2);
    for (const [input] of signMessage.mock.calls) expect(typeof input.message).toBe("string");
    for (const [input] of factory.mock.calls) expect(input.token).toBe("work-token");
    for (const result of [proposed, submitted]) {
      expect(JSON.stringify(result)).not.toContain(PRIVATE_KEY);
      expect(JSON.stringify(result)).not.toContain("work-token");
    }
  });

  it("rejects a wallet linked to a different API origin before querying task data", async () => {
    const client = { sendMessage: vi.fn(), publicTask: vi.fn() } as unknown as TasksClient;
    const factory = vi.fn<(options: TasksClientOptions) => TasksClient>(() => client);
    const { server, store } = await watchServer({ client: factory, now: () => new Date(NOW) });
    await store.setLink("main", {
      apiBase: "https://other.example",
      clientId: "other",
      owner: privateKeyToAccount(PRIVATE_KEY).address,
      label: "main",
      scopes: ["tasks"],
      linkedAt: NOW,
    });
    const result = await server.callTool({
      name: "tasks.message",
      arguments: { id: ID, text: "Hello" },
    });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]!.text)).toEqual({
      code: "not_signed_in",
      message:
        "The acting wallet is linked to a different server. Not linked to a vAPI account. Run vapi login.",
    });
    expect(factory).not.toHaveBeenCalled();
    expect(client.sendMessage).not.toHaveBeenCalled();

    const show = await server.callTool({ name: "tasks.show", arguments: { id: ID } });
    expect(show.isError).toBe(true);
    expect(JSON.parse(show.content[0]!.text)).toEqual({
      code: "not_signed_in",
      message:
        "The acting wallet is linked to a different server. Not linked to a vAPI account. Run vapi login.",
    });
    expect(factory).not.toHaveBeenCalled();
    expect(client.publicTask).not.toHaveBeenCalled();
  });

  it.each(["search", "status"] as const)(
    "maps a pending %s route to its availability error",
    async (verb) => {
      const absent = vi.fn(async () => {
        throw new TasksClientError("http", "Route missing", 404);
      });
      const client = { board: absent, chainState: absent } as unknown as TasksClient;
      const { server } = await watchServer({ client, now: () => new Date(NOW) });
      const result = await server.callTool({
        name: `tasks.${verb}`,
        arguments: verb === "search" ? {} : { id: ID },
      });
      expect(JSON.parse(result.content[0]!.text)).toEqual({
        code: "not_available",
        message:
          verb === "status"
            ? "GET /v1/work-orders/:id/chain-state is not available on this server."
            : "search is not available on this server yet.",
      });
      expect(result.isError).toBe(true);
    },
  );

  it("uses signed chain state and participant events for status", async () => {
    const payment = vi.spyOn(WalletSession.prototype, "payment");
    const chainState = { workOrderId: ID, milestones: [], observedAt: NOW };
    const events = [
      { sequence: 3, type: "task.paid", at: NOW, actor: "poster", payload: {} },
      { sequence: 1, type: "task.posted", at: NOW, actor: "poster", payload: {} },
    ];
    const client = {
      chainState: vi.fn(async () => chainState),
      events: vi.fn(async () => ({ events, nextAfter: 3 })),
      publicTask: vi.fn(),
    } as unknown as TasksClient;
    const factory = vi.fn<(options: TasksClientOptions) => TasksClient>(() => client);
    const { server } = await watchServer({ client: factory, now: () => new Date(NOW) });
    const status = await server.callTool({ name: "tasks.status", arguments: { id: ID } });
    expect(status.structuredContent).toEqual({
      task: { id: ID },
      chainState,
      events: [events[1], events[0]],
      nextAfter: 3,
    });
    expect(factory.mock.calls[0]?.[0]).toMatchObject({ token: "main-token" });
    expect(client.chainState).toHaveBeenCalledWith(ID);
    expect(client.events).toHaveBeenCalledWith(ID, { wait: 0 });
    expect(client.publicTask).not.toHaveBeenCalled();
    expect(payment).not.toHaveBeenCalled();
  });

  it("reads both signed status routes with the bearer token", async () => {
    const payment = vi.spyOn(WalletSession.prototype, "payment");
    const chainState = { workOrderId: ID, milestones: [], observedAt: NOW };
    const events = [
      { sequence: 4, type: "task.paid", at: NOW, actor: "poster", payload: {} },
      { sequence: 2, type: "task.funded", at: NOW, actor: "poster", payload: {} },
    ];
    const requests: Request[] = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      requests.push(request);
      if (request.url === `${API_BASE}/v1/work-orders/${ID}/chain-state`)
        return Response.json(chainState);
      if (request.url === `${API_BASE}/v1/work-orders/${ID}/events?wait=0`)
        return Response.json({ events, nextAfter: 4 });
      return Response.json({ code: "unexpected_route" }, { status: 404 });
    });
    const { server } = await watchServer({ now: () => new Date(NOW) }, fetchImpl as typeof fetch);

    const status = await server.callTool({ name: "tasks.status", arguments: { id: ID } });

    expect(status.structuredContent).toEqual({
      task: { id: ID },
      chainState,
      events: [events[1], events[0]],
      nextAfter: 4,
    });
    expect(requests.map(({ method, url }) => [method, url])).toEqual([
      ["GET", `${API_BASE}/v1/work-orders/${ID}/chain-state`],
      ["GET", `${API_BASE}/v1/work-orders/${ID}/events?wait=0`],
    ]);
    for (const request of requests)
      expect(request.headers.get("authorization")).toBe("Bearer main-token");
    expect(payment).not.toHaveBeenCalled();
  });

  it("keeps signed status when participant events are unavailable", async () => {
    const chainState = { workOrderId: ID, milestones: [], observedAt: NOW };
    const client = {
      chainState: vi.fn(async () => chainState),
      events: vi.fn(async () => {
        throw new TasksClientError("http", "Not a participant", 404, "task_not_found");
      }),
    } as unknown as TasksClient;
    const { server } = await watchServer({ client, now: () => new Date(NOW) });

    const status = await server.callTool({ name: "tasks.status", arguments: { id: ID } });

    expect(status.structuredContent).toEqual({
      task: { id: ID },
      chainState,
      events: null,
      nextAfter: null,
    });
  });

  it("preserves a signed status server error code", async () => {
    const client = {
      chainState: vi.fn(async () => {
        throw new TasksClientError(
          "http",
          "The request signature is invalid.",
          400,
          "invalid_signature",
        );
      }),
    } as unknown as TasksClient;
    const { server } = await watchServer({ client, now: () => new Date(NOW) });

    const status = await server.callTool({ name: "tasks.status", arguments: { id: ID } });

    expect(status.isError).toBe(true);
    expect(JSON.parse(status.content[0]!.text)).toEqual({
      code: "invalid_signature",
      message: "The request signature is invalid.",
    });
  });
});

describe("task MCP tools", () => {
  it.each([
    ["preserves an invited provider address exactly", "0xAbCdEf0123456789AbCdEf0123456789AbCdEf01"],
    ["omits the invited provider address when vendor is omitted", undefined],
  ] as const)("%s in the posted work order", async (_label, vendor) => {
    const requests: Request[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const request = new Request(input, init);
      requests.push(request);
      if (request.url === `${API_BASE}/api/tasks/readiness`)
        return Response.json({
          configured: true,
          feeBp: 250,
          chainId: 8453,
          network: "eip155:8453",
          explorerUrl: "https://basescan.org",
          escrowContract: "0x1111111111111111111111111111111111111111",
          feeRouter: "0x2222222222222222222222222222222222222222",
          usdc: "0x3333333333333333333333333333333333333333",
          capabilities: { erc3009Funding: true, vapiVerify: true },
          eip3009Domain: {
            name: "USDC",
            version: "2",
            chainId: 8453,
            verifyingContract: "0x3333333333333333333333333333333333333333",
          },
          maxEscrowAmountBaseUnits: "500000000",
          defaults: { workDurationSeconds: 86400 },
          verifyReviewPriceBaseUnits: null,
        });
      if (request.url === `${API_BASE}/v1/work-orders` && request.method === "POST")
        return Response.json({
          workOrder: {
            version: "work-order-view-v1",
            id: ID,
            state: "open",
            title: "Build an API",
            description: "Build a complete and carefully documented API integration.",
            policyFamily: "general-digital",
            listingDeliveryTimeSeconds: null,
            clientAddress: privateKeyToAccount(PRIVATE_KEY).address,
            invitedProviderAddress: vendor ?? null,
            acceptedProposalId: null,
            threadId: null,
            role: "client",
            canFinalize: false,
            proposals: [],
            milestones: [],
            events: [],
            review: null,
            publishedAt: NOW,
            completedAt: null,
            createdAt: NOW,
            updatedAt: NOW,
          },
        });
      return Response.json({ code: "unexpected_route" }, { status: 404 });
    });
    const { server } = await watchServer(
      { now: () => new Date(NOW), randomUUID: () => ID },
      fetchImpl,
    );

    const result = await server.callTool({
      name: "tasks.post",
      arguments: {
        title: "Build an API",
        brief: "Build a complete and carefully documented API integration.",
        amountUsd: "12.50",
        deadline: "1d",
        ...(vendor === undefined ? {} : { vendor }),
      },
    });

    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    const posts = requests.filter(
      ({ method, url }) => method === "POST" && url === `${API_BASE}/v1/work-orders`,
    );
    expect(posts).toHaveLength(1);
    const body = JSON.parse(await posts[0]!.text()) as Record<string, unknown>;
    if (vendor === undefined) expect(body).not.toHaveProperty("invitedProviderAddress");
    else expect(body.invitedProviderAddress).toBe(vendor);
  });

  it("rejects an invalid invited provider address before making a request", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      throw new Error("Invalid task input must not reach the network.");
    });
    const { server } = await watchServer({ now: () => new Date(NOW) }, fetchImpl);

    const result = await server.callTool({
      name: "tasks.post",
      arguments: {
        title: "Build an API",
        brief: "Build a complete and carefully documented API integration.",
        amountUsd: "12.50",
        deadline: "1d",
        vendor: "not-an-address",
      },
    });

    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]!.text).code).toBe("invalid_input");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("retains funding when persisted exposure predates lazy wallet initialization failure", async () => {
    const client = {
      getOrder: vi.fn(async () => ({
        workOrder: {
          version: "work-order-view-v1",
          id: ID,
          role: "client",
          milestones: [
            {
              id: ESCROW,
              workOrderId: ID,
              amountBaseUnits: "100000",
              state: "agreed",
              escrowState: "created",
              resolution: null,
              escrowContract: "0x1111111111111111111111111111111111111111",
            },
          ],
        },
      })),
      deployment: vi.fn(async () => ({
        configured: true,
        network: "eip155:8453",
        escrowContract: "0x2222222222222222222222222222222222222222",
        usdc: "0x3333333333333333333333333333333333333333",
        feeBp: 250,
      })),
    } as unknown as TasksClient;
    const payment = vi
      .spyOn(WalletSession.prototype, "payment")
      .mockRejectedValue(new Error("vault unavailable"));
    const { server, home } = await watchServer({
      client,
      randomUUID: () => "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      now: () => new Date(NOW),
    });
    await createPendingTransactions(home).markExposure(ESCROW);

    const result = await server.callTool({ name: "tasks.fund", arguments: { id: ID } });

    expect(result.isError).toBe(true);
    expect(payment).toHaveBeenCalledOnce();
    expect(JSON.parse(await readFile(join(home, "spend-ledger.json"), "utf8"))).toMatchObject({
      date: "2026-10-08",
      spentAtomic: "100000",
      reservations: [
        {
          id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          amountAtomic: "100000",
          kind: "escrow-funding",
        },
      ],
    });
  });

  it("registers the complete documented task surface in canonical order with safe schemas", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      throw new Error("No network in task tests.");
    });
    const client = Object.fromEntries(
      Object.keys(createTasksClient({ baseUrl: API_BASE, fetch: fetchImpl })).map((name) => [
        name,
        vi.fn(),
      ]),
    ) as unknown as TasksClient;
    const chain = {
      ...missingTasksChain,
      available: true,
      fund: vi.fn(),
      deliver: vi.fn(),
      release: vi.fn(),
      refund: vi.fn(),
      dispute: vi.fn(),
      disputeFee: vi.fn(),
      counterEvidence: vi.fn(),
      resolveUnmatched: vi.fn(),
      createEscrow: vi.fn(),
      signScopeMessage: vi.fn(),
    } satisfies TasksChain;
    const server = createVapiServer({
      account: privateKeyToAccount(PRIVATE_KEY),
      config: getDefaultConfig({}),
      fetchImpl,
      env: {},
      tasks: { client, chain, now: () => new Date("2026-10-08T12:00:00Z") },
    });
    const guide = await readFile(new URL("../../../../../docs/mcp.md", import.meta.url), "utf8");

    try {
      const allTools = (await server.listTools()).tools;
      expect(allTools.some(({ description }) => description?.startsWith("Moves money"))).toBe(
        false,
      );
      const tools = allTools.filter(({ name }) => name.startsWith("tasks."));
      expect(tools.map(({ name }) => name)).toEqual(
        TASKS_CLIENT_VERBS.map(
          (verb) => `tasks.${verb === "pool-claim-file" ? "pool-claim-media" : verb}`,
        ),
      );

      for (const tool of tools) {
        const verb = tool.name.slice("tasks.".length);
        expect(guide).toContain(`\`${tool.name}\``);
        if (
          [
            "fund",
            "release",
            "refund",
            "dispute",
            "counter-evidence",
            "resolve-unmatched",
            "close-rejected",
            "approve-bond",
            "claim-owed",
          ].includes(verb)
        ) {
          expect(tool.description).toMatch(/^Executes the user's own /u);
          expect(tool.description).toContain("nothing is custodial");
        } else if (verb === "post") {
          expect(tool.description).toContain("Posts a task with a budget");
          expect(tool.description).toContain("local vault");
          expect(tool.description).toContain("policy");
        } else if (["award", "milestone", "cancel", "claim", "submit"].includes(verb)) {
          expect(tool.description).toMatch(/hosted-prepared/u);
        } else {
          expect(tool.description).toContain("Does not move money");
        }
        expect(tool.inputSchema).toMatchObject({ additionalProperties: false });
        expect(tool.outputSchema).toBeUndefined();
        expect(tool.description).not.toMatch(
          /Lane|plan 032|\b[BC][1-8]\b|vendor|client|gig|job|freelance|—/u,
        );
      }

      const byVerb = Object.fromEntries(tools.map((tool) => [tool.name.slice(6), tool]));
      expect(byVerb.show?.inputSchema).toMatchObject({
        required: ["id"],
        properties: { id: { format: "uuid" }, wallet: { type: "string" } },
      });
      expect(byVerb.status?.inputSchema).toMatchObject({
        required: ["id"],
        properties: { id: { format: "uuid" }, wallet: { type: "string" } },
      });
      expect(byVerb.search?.inputSchema).toMatchObject({
        properties: {
          open: { type: "boolean" },
          limit: { type: "integer" },
        },
      });
      expect(byVerb.deliver?.inputSchema).toMatchObject({
        properties: { files: { minItems: 1, maxItems: 20 } },
      });
      expect(byVerb.sign?.description).toContain(
        "the human confirms the money direction via counterparty",
      );
      expect(byVerb.sign?.description).toMatch(/^Signs the user's own task scope locally/u);
      expect(byVerb.sign?.description).toContain("Does not move money");
      expect(byVerb.sign?.inputSchema).toMatchObject({
        properties: {
          counterparty: {
            description:
              "Checksummed 0x address of the other party, taken from tasks.show (the poster's clientAddress when you are the worker; the accepted proposal's providerAddress when you are the poster). The human must supply it; it is compared with the signed scope and stored as local consent. Without it tasks.sign refuses and no local party binding is created, so tasks.fund/deliver/release cannot run from this machine.",
          },
        },
      });
      expect(byVerb.watch?.inputSchema).toMatchObject({
        properties: {
          after: { default: 0, type: "integer" },
          waitSeconds: { default: 25, type: "integer", minimum: 0, maximum: 25 },
        },
      });
      expect(JSON.stringify(byVerb.watch?.inputSchema)).not.toContain("autoRelease");
      expect(JSON.stringify(byVerb.fund?.inputSchema)).not.toMatch(/yes|approve|confirm/u);
      for (const verb of ["sign", "fund", "deliver", "release"]) {
        expect(byVerb[verb]?.inputSchema).toMatchObject({
          properties: {
            wait: {
              type: "boolean",
              default: true,
              description:
                "Wait up to 60 seconds for vAPI to index the chain result before returning.",
            },
          },
        });
        expect(JSON.stringify(byVerb[verb]?.inputSchema)).not.toMatch(/timeout/i);
      }
      for (const verb of ["refund", "dispute", "counter-evidence", "resolve-unmatched"]) {
        expect(
          (byVerb[verb]?.inputSchema as { properties?: Record<string, unknown> } | undefined)
            ?.properties,
        ).not.toHaveProperty("wait");
      }

      const idVerbs = TASKS_CLIENT_VERBS.filter(
        (verb) => verb !== "search" && verb !== "post" && verb !== "pool-claim-file",
      );
      for (const verb of idVerbs) {
        const result = await server.callTool({
          name: `tasks.${verb}`,
          arguments: { id: "not-a-uuid" },
        });
        expect(result.isError, `${verb} must reject a malformed id`).toBe(true);
        expect(JSON.parse(result.content[0]!.text).code).toBe("invalid_input");
      }

      const invalidCalls = [
        ["tasks.search", { minUsd: "-1" }],
        ["tasks.search", { minUsd: "1.0000001" }],
        ["tasks.search", { limit: 0 }],
        ["tasks.search", { type: "other" }],
        [
          "tasks.post",
          {
            title: "Valid title",
            brief: "A sufficiently long brief",
            amountUsd: "1",
            deadline: "9m",
          },
        ],
        [
          "tasks.post",
          {
            title: "Valid title",
            brief: "A sufficiently long brief",
            amountUsd: "1",
            deadline: "10m",
            webhookUrl: "http://example.com/hook",
          },
        ],
        ["tasks.deliver", { id: "11111111-1111-4111-8111-111111111111", files: [], note: "ok" }],
        [
          "tasks.deliver",
          {
            id: "11111111-1111-4111-8111-111111111111",
            files: Array.from({ length: 21 }, (_, index) => `/tmp/${index}`),
            note: "ok",
          },
        ],
        ["tasks.dispute", { id: "11111111-1111-4111-8111-111111111111", evidenceHash: "0x1234" }],
        ["tasks.watch", { id: "11111111-1111-4111-8111-111111111111", waitSeconds: 26 }],
        ["tasks.fund", { id: "11111111-1111-4111-8111-111111111111", yes: true }],
        ["tasks.fund", { id: ID, approve: true }],
        ["tasks.dispute", { id: ID, evidenceHash: TX, yes: true }],
        ["tasks.counter-evidence", { id: ID, evidenceHash: TX, approve: true }],
        ["tasks.resolve-unmatched", { id: ID, counterparty: "0x1234" }],
        ["tasks.sign", { id: ID, counterparty: "0x1234" }],
        ["tasks.fund", { id: ID, confirm: true }],
        ["tasks.watch", { id: ID, autoRelease: true }],
        ["tasks.thread", { id: ID, after: 0 }],
        [
          "tasks.post",
          { title: "A task", brief: "A sufficiently long brief", amountUsd: "0", deadline: "10m" },
        ],
        ["tasks.propose", { id: ID, priceUsd: "1", duration: "9m", note: "Terms" }],
        ["tasks.submit", { id: ID, proofUrls: ["http://example.test/proof"] }],
      ] as const;
      for (const [name, arguments_] of invalidCalls) {
        const result = await server.callTool({ name, arguments: arguments_ });
        expect(result.isError, `${name} must reject ${JSON.stringify(arguments_)}`).toBe(true);
        expect(JSON.parse(result.content[0]!.text).code).toBe("invalid_input");
      }
      for (const method of Object.values(client)) expect(method).not.toHaveBeenCalled();
      for (const method of Object.values(chain))
        if (typeof method === "function") expect(method).not.toHaveBeenCalled();
      expect(fetchImpl).not.toHaveBeenCalled();

      const home = await mkdtemp(join(tmpdir(), "vapi-mcp-tasks-"));
      const ledgerPath = join(home, "spend-ledger.json");
      const secrets = memorySecretStore();
      await writeFile(
        join(home, "wallets.json"),
        `${JSON.stringify({
          version: 1,
          default: "main",
          wallets: {
            main: { createdAt: "2026-10-08T00:00:00.000Z", spendCaps: DEFAULT_SPEND_CAPS },
          },
        })}\n`,
      );
      const store = await WalletStore.open(home, { secrets, env: {} });
      await store.setLink("main", {
        apiBase: API_BASE,
        clientId: "agent_main",
        owner: privateKeyToAccount(PRIVATE_KEY).address,
        label: "main",
        scopes: ["tasks"],
        linkedAt: "2026-10-08T00:00:00.000Z",
      });
      await secrets.set(
        agentSecretAccounts("main").tokens,
        JSON.stringify({
          accessToken: "main-token",
          refreshToken: "main-refresh",
          expiresAt: Date.parse("2026-10-09T00:00:00.000Z"),
          scopes: ["tasks"],
        }),
      );

      const calls: string[] = [];
      let indexedTime = Date.parse("2026-10-08T12:00:00.000Z");
      let fundingBroadcast = false;
      let postFundingReads = 0;
      const moneyOrder = {
        workOrder: {
          version: "work-order-view-v1",
          id: ID,
          role: "client",
          milestones: [
            {
              id: ESCROW,
              workOrderId: ID,
              amountBaseUnits: "100000",
              state: "agreed",
              escrowState: "created",
              resolution: null as "release" | null,
              escrowContract: "0x1111111111111111111111111111111111111111",
            },
          ],
        },
      };
      const event = (sequence: number, state: string) => ({
        sequence,
        type: `task.${state}`,
        at: "2026-10-08T12:00:00.000Z",
        actor: "worker",
        payload: { state },
      });
      const getOrder = vi.fn(async () => {
        if (fundingBroadcast && postFundingReads++ > 0)
          moneyOrder.workOrder.milestones[0]!.escrowState = "locked";
        return moneyOrder;
      });
      const fakeClient = {
        getOrder,
        deployment: vi.fn(async () => ({
          configured: true,
          network: "eip155:8453",
          escrowContract: "0x2222222222222222222222222222222222222222",
          usdc: "0x3333333333333333333333333333333333333333",
          feeBp: 250,
        })),
        uploadFile: vi.fn(async () => ({
          file: {
            id: "33333333-3333-4333-8333-333333333333",
            fileName: "delivery.txt",
            sha256: "ef".repeat(32),
            sizeBytes: 13,
          },
        })),
        sendMessage: vi.fn(async () => {
          throw new TasksClientError("http", "denied", 401);
        }),
        events: vi
          .fn()
          .mockResolvedValueOnce({
            events: [event(4, "funded"), event(2, "open"), event(4, "funded")],
            nextAfter: 3,
          })
          .mockResolvedValue({ events: [], nextAfter: 4 }),
      } as unknown as TasksClient;
      const chainResult = {
        txHash: TX,
        operation: {},
        milestone: { id: ESCROW, workOrderId: ID },
      } as never;
      const fakeChain = {
        available: true,
        createEscrow: vi.fn(async () => chainResult),
        fund: vi.fn(async () => {
          const ledger = await readSpendLedger(ledgerPath, new Date(NOW));
          expect(ledger.spentAtomic).toBe("100000");
          expect(JSON.parse(await readFile(ledgerPath, "utf8")).reservations).toHaveLength(1);
          fundingBroadcast = true;
          return chainResult;
        }),
        deliver: vi.fn(async () => chainResult),
        release: vi.fn(async () => chainResult),
        refund: vi.fn(async () => chainResult),
        dispute: vi.fn(async () => chainResult),
        disputeFee: vi.fn(async () => 20_000_000n),
        counterEvidence: vi.fn(async () => chainResult),
        resolveUnmatched: vi.fn(async () => chainResult),
        signScopeMessage: vi.fn(async (message: string) => {
          expect(typeof message).toBe("string");
          return `0x${"cd".repeat(65)}` as `0x${string}`;
        }),
      } satisfies TasksChain;
      let sequence = 0;
      const behaviorServer = createVapiServer({
        account: privateKeyToAccount(PRIVATE_KEY),
        config: getDefaultConfig({}),
        store,
        wallet: "main",
        env: {},
        secretStore: secrets,
        agentLink: { apiBase: API_BASE },
        fetchImpl: () => Promise.reject(new Error("injected task client must handle requests")),
        ledgerPath,
        tasks: {
          client: (options) => {
            calls.push(options.token ?? "public");
            return fakeClient;
          },
          chain: fakeChain,
          randomUUID: () => `aaaaaaaa-aaaa-4aaa-8aaa-${String(++sequence).padStart(12, "0")}`,
          now: () => new Date(indexedTime),
          sleep: async (ms) => {
            if (ms !== 3_000) return await new Promise<void>(() => undefined);
            indexedTime += ms;
          },
        },
      });
      try {
        const watched = await behaviorServer.callTool({
          name: "tasks.watch",
          arguments: { id: ID, after: 1, waitSeconds: 1, until: "funded" },
        });
        expect(watched).toMatchObject({
          structuredContent: {
            events: [{ sequence: 2 }, { sequence: 4 }],
            nextCursor: 4,
            reached: "funded",
            timedOut: false,
          },
        });
        expect(fakeClient.events).toHaveBeenCalledWith(
          ID,
          { after: 1, wait: 0 },
          expect.objectContaining({ signal: expect.any(AbortSignal) }),
        );
        expect(fakeChain.release).not.toHaveBeenCalled();

        const funded = await behaviorServer.callTool({ name: "tasks.fund", arguments: { id: ID } });
        expect(funded.isError).not.toBe(true);
        expect(funded.structuredContent).toMatchObject({
          wait: { reached: true, polls: 2, elapsedMs: 3000 },
        });
        expect(fakeChain.fund).toHaveBeenCalledOnce();
        expect(calls).toContain("main-token");
        const timedOutRelease = await behaviorServer.callTool({
          name: "tasks.release",
          arguments: { id: ID },
        });
        expect(timedOutRelease.isError).not.toBe(true);
        expect(timedOutRelease.structuredContent).toMatchObject({
          wait: { reached: false, elapsedMs: 60_000 },
        });
        expect(timedOutRelease.structuredContent).not.toHaveProperty("share");
        expect(timedOutRelease.structuredContent).not.toHaveProperty("shareVariants");
        const share = {
          text: "Just paid 5 USDC.",
          imageUrl: "https://tasks.example/receipt/og.png",
          receiptUrl: "https://tasks.example/receipt",
          role: "poster",
        };
        const shareVariants = { worker: { ...share, role: "worker" }, poster: share };
        const signedInShow = await behaviorServer.callTool({
          name: "tasks.show",
          arguments: { id: ID },
        });
        expect(signedInShow.structuredContent).toMatchObject({
          workOrder: { milestones: [expect.any(Object)] },
        });
        expect(
          (signedInShow.structuredContent?.workOrder as typeof moneyOrder.workOrder).milestones[0],
        ).not.toHaveProperty("share");
        const settledOrder = {
          workOrder: {
            ...moneyOrder.workOrder,
            milestones: [
              {
                ...moneyOrder.workOrder.milestones[0]!,
                state: "released",
                escrowState: "resolved",
                resolution: "release" as const,
                share,
                shareVariants,
              },
            ],
          },
        };
        getOrder
          .mockResolvedValueOnce(settledOrder)
          .mockResolvedValueOnce(settledOrder)
          .mockResolvedValueOnce(settledOrder);
        const sharedRelease = await behaviorServer.callTool({
          name: "tasks.release",
          arguments: { id: ID },
        });
        expect(sharedRelease.structuredContent).toMatchObject({
          share,
          shareVariants,
          wait: { reached: true },
        });
        const sharedShow = await behaviorServer.callTool({
          name: "tasks.show",
          arguments: { id: ID },
        });
        expect(sharedShow.structuredContent).toMatchObject({
          workOrder: { milestones: [{ share, shareVariants }] },
        });
        const rawTransaction = `0x${"12".repeat(96)}`;
        const authorizationSignature = `0x${"34".repeat(65)}`;
        const source = Object.assign(
          new Error(`RPC 503 included ${rawTransaction} and ${authorizationSignature}`),
          {
            name: "HttpRequestError",
            shortMessage: `RPC request failed with status 503: ${rawTransaction} ${authorizationSignature}`,
            details: { rawTransaction, authorizationSignature },
            cause: { status: 503, rawTransaction, authorizationSignature },
          },
        );
        fakeChain.release.mockRejectedValueOnce(safeTasksChainError(source, false, true));
        const failedRelease = await behaviorServer.callTool({
          name: "tasks.release",
          arguments: { id: ID, wait: false },
        });
        const serializedFailure = JSON.stringify(failedRelease);
        expect(failedRelease).toMatchObject({ isError: true });
        expect(serializedFailure).toContain("HttpRequestError");
        expect(serializedFailure).not.toContain(rawTransaction);
        expect(serializedFailure).not.toContain(authorizationSignature);
        expect(serializedFailure).not.toContain("details");
        expect(serializedFailure).not.toContain("cause");
        const unauthorized = await behaviorServer.callTool({
          name: "tasks.message",
          arguments: { id: ID, text: "hello" },
        });
        expect(unauthorized).toMatchObject({ isError: true });
        expect(JSON.stringify(unauthorized)).toContain(
          "message needs sign-in. Not linked to a vAPI account. Run vapi login.",
        );
        const ledgerBeforeRefusal = await readFile(ledgerPath);
        // Policy checks use a fresh milestone: the funded one must refuse another attempt.
        const policyId = "44444444-4444-4444-8444-444444444444";
        const policyOrder = structuredClone(moneyOrder);
        policyOrder.workOrder.id = policyId;
        policyOrder.workOrder.milestones[0]!.id = "55555555-5555-4555-8555-555555555555";
        policyOrder.workOrder.milestones[0]!.workOrderId = policyId;
        policyOrder.workOrder.milestones[0]!.escrowState = "created";
        await mkdir(join(home, "agents"));
        await writeFile(
          join(home, "agents", "strict.json"),
          JSON.stringify({
            version: 1,
            name: "strict",
            wallet: "main",
            model: "router/test",
            instructions: "Stay within the task cap.",
            maxPerTaskUsd: 0.05,
            approveAboveUsd: 0.05,
            createdAt: "2026-10-08T00:00:00.000Z",
          }),
        );
        getOrder.mockResolvedValueOnce(policyOrder);
        const refused = await behaviorServer.callTool({
          name: "tasks.fund",
          arguments: { id: policyId },
        });
        expect(refused).toMatchObject({
          isError: true,
          structuredContent: {
            ok: false,
            reason: "policy.perTask",
            policySource: "agent-profile",
            policyDecision: "policy.perTask",
            money: { gross: { baseUnits: "100000" } },
          },
        });
        expect(await readFile(ledgerPath)).toEqual(ledgerBeforeRefusal);
        expect(fakeChain.fund).toHaveBeenCalledOnce();
        await writeFile(
          join(home, "agents", "strict.json"),
          JSON.stringify({
            version: 1,
            name: "strict",
            wallet: "main",
            model: "router/test",
            instructions: "Require approval.",
            maxPerTaskUsd: 1,
            approveAboveUsd: 0.05,
            createdAt: "2026-10-08T00:00:00.000Z",
          }),
        );
        getOrder.mockResolvedValueOnce(policyOrder);
        const approval = await behaviorServer.callTool({
          name: "tasks.fund",
          arguments: { id: policyId },
        });
        expect(approval).toMatchObject({
          isError: true,
          structuredContent: {
            ok: false,
            approval: true,
            policySource: "agent-profile",
            policyDecision: "approval",
            money: { gross: { baseUnits: "100000" } },
          },
        });
        expect(await readFile(ledgerPath)).toEqual(ledgerBeforeRefusal);
        expect(fakeChain.fund).toHaveBeenCalledOnce();

        await writeFile(
          join(home, "agents", "strict.json"),
          JSON.stringify({
            version: 1,
            name: "strict",
            wallet: "main",
            model: "router/test",
            instructions: "Use the daily cap.",
            maxPerTaskUsd: 1,
            approveAboveUsd: 1,
            createdAt: "2026-10-08T00:00:00.000Z",
          }),
        );
        await store.setSpendCaps("main", { perCallAtomic: "1000000", perDayAtomic: "99999" });
        getOrder.mockResolvedValueOnce(policyOrder);
        const perDay = await behaviorServer.callTool({
          name: "tasks.fund",
          arguments: { id: policyId },
        });
        expect(perDay).toMatchObject({
          isError: true,
          structuredContent: {
            ok: false,
            reason: "policy.perDay",
            policySource: "agent-profile",
            policyDecision: "policy.perDay",
            money: { gross: { baseUnits: "100000" } },
          },
        });
        expect(await readFile(ledgerPath)).toEqual(ledgerBeforeRefusal);
        expect(fakeChain.fund).toHaveBeenCalledOnce();
        await store.setSpendCaps("main", DEFAULT_SPEND_CAPS);

        for (const verb of ["release", "refund"] as const) {
          const settled = await behaviorServer.callTool({
            name: `tasks.${verb}`,
            arguments: { id: ID, ...(verb === "release" ? { wait: false } : {}) },
          });
          expect(settled).toMatchObject({
            structuredContent: {
              money: {
                gross: { baseUnits: "100000" },
                fee: { baseUnits: "2500" },
                net: { baseUnits: "97500" },
              },
              result: { txHash: TX },
            },
          });
        }
        await store.setSpendCaps("main", {
          perCallAtomic: "1000000000",
          perDayAtomic: "1000000000",
        });
        await writeFile(
          join(home, "agents", "strict.json"),
          JSON.stringify({
            version: 1,
            name: "strict",
            wallet: "main",
            model: "router/test",
            instructions: "Permit verified fees",
            maxPerTaskUsd: 100,
            approveAboveUsd: 100,
            createdAt: NOW,
          }),
        );
        const disputed = await behaviorServer.callTool({
          name: "tasks.dispute",
          arguments: { id: ID, evidenceHash: TX },
        });
        expect(disputed).toMatchObject({
          structuredContent: {
            money: { gross: { baseUnits: "20000000" } },
            disputeFee: { baseUnits: "20000000", usd: "20.00" },
            result: { txHash: TX },
          },
        });
        expect(JSON.stringify(disputed)).not.toContain("disputeFeeNote");

        const deliveryFile = join(home, "delivery.txt");
        await writeFile(deliveryFile, "finished work");
        const readsBeforeDelivery = getOrder.mock.calls.length;
        const delivered = await behaviorServer.callTool({
          name: "tasks.deliver",
          arguments: { id: ID, files: [deliveryFile], note: "Complete", wait: false },
        });
        expect(delivered).toMatchObject({
          structuredContent: { ok: true, result: { txHash: TX }, wait: null },
        });
        expect(fakeClient.getOrder).toHaveBeenCalledTimes(readsBeforeDelivery + 1);
        expect(JSON.stringify(delivered)).toMatch(/0x[0-9a-f]{64}/u);

        const noChainServer = createVapiServer({
          account: privateKeyToAccount(PRIVATE_KEY),
          config: getDefaultConfig({}),
          store,
          wallet: "main",
          env: {},
          secretStore: secrets,
          agentLink: { apiBase: API_BASE },
          fetchImpl: () => Promise.reject(new Error("delivery used injected client")),
          ledgerPath: join(home, "missing-chain-ledger.json"),
          tasks: {
            client: fakeClient,
            chain: missingTasksChain,
            now: () => new Date("2026-10-08T12:00:00Z"),
          },
        });
        try {
          getOrder.mockResolvedValueOnce(policyOrder);
          const missingFund = await noChainServer.callTool({
            name: "tasks.fund",
            arguments: { id: policyId },
          });
          expect(missingFund).toMatchObject({ isError: true });
          expect(JSON.parse(missingFund.content[0]!.text)).toEqual({
            code: "chain_unavailable",
            message: "An acting wallet is required for task chain operations.",
          });
          await expect(readFile(join(home, "missing-chain-ledger.json"))).rejects.toMatchObject({
            code: "ENOENT",
          });
          const noChain = await noChainServer.callTool({
            name: "tasks.deliver",
            arguments: { id: ID, files: [deliveryFile], note: "Complete" },
          });
          expect(noChain).toMatchObject({ isError: true });
          expect(JSON.stringify(noChain)).toContain("chain_unavailable");
          expect(JSON.stringify(noChain)).toContain(
            "An acting wallet is required for task chain operations.",
          );
          expect(JSON.stringify(noChain)).toMatch(/manifestHash.*0x[0-9a-f]{64}/u);
        } finally {
          await noChainServer.close();
        }

        const publicClient = {
          publicTask: vi.fn(async () => ({ id: ID, receiptUrl: null })),
        } as unknown as TasksClient;
        const publicServer = createVapiServer({
          account: privateKeyToAccount(PRIVATE_KEY),
          config: getDefaultConfig({}),
          agentLink: { apiBase: API_BASE },
          fetchImpl: () => Promise.reject(new Error("public task read used injected client")),
          tasks: { client: publicClient },
        });
        try {
          await publicServer.callTool({ name: "tasks.status", arguments: { id: ID } });
          await publicServer.callTool({ name: "tasks.show", arguments: { id: ID } });
          expect(publicClient.publicTask).toHaveBeenCalledTimes(2);
          const missingBearer = await publicServer.callTool({
            name: "tasks.message",
            arguments: { id: ID, text: "hello" },
          });
          expect(missingBearer).toMatchObject({ isError: true });
          expect(JSON.parse(missingBearer.content[0]!.text)).toEqual({
            code: "not_signed_in",
            message: "Not linked to a vAPI account. Run vapi login.",
          });
        } finally {
          await publicServer.close();
        }

        const unavailableClient = {
          events: vi.fn(async () => {
            throw new TasksClientError("http", "missing route", 404);
          }),
        } as unknown as TasksClient;
        const unavailableServer = createVapiServer({
          account: privateKeyToAccount(PRIVATE_KEY),
          config: getDefaultConfig({}),
          store,
          wallet: "main",
          env: {},
          secretStore: secrets,
          agentLink: { apiBase: API_BASE },
          fetchImpl: () => Promise.reject(new Error("unavailable task used injected client")),
          tasks: {
            client: unavailableClient,
            now: () => new Date(NOW),
            sleep: () => new Promise<void>(() => undefined),
          },
        });
        try {
          const unavailable = await unavailableServer.callTool({
            name: "tasks.watch",
            arguments: { id: ID, waitSeconds: 1 },
          });
          expect(unavailable).toMatchObject({ isError: true });
          expect(JSON.stringify(unavailable)).toContain(
            "watch is not available on this server yet.",
          );
        } finally {
          await unavailableServer.close();
        }
      } finally {
        await behaviorServer.close();
        await rm(home, { recursive: true, force: true });
      }
    } finally {
      await server.close();
    }
  });
});

describe("Tasks v2 local MCP parity", () => {
  it("posts native v2 terms, records check-ins, filters pending actions and withdraws without signing", async () => {
    const { v2Terms, v2Checkins, v2Pending } =
      await import("../../../../core/src/tasks/fixtures/tasks-v2.js");
    const client = {
      deployment: vi.fn(async () => ({ configured: true, network: "eip155:8453", feeBp: 0 })),
      createOrder: vi.fn(async () => ({ workOrder: { id: ID } })),
      checkin: vi.fn(async () => v2Checkins),
      pending: vi.fn(async () => v2Pending),
      submit: vi.fn(async () => ({ proposal: { id: ESCROW, state: "withdrawn" } })),
    } as unknown as TasksClient;
    const chain = { ...missingTasksChain, signScopeMessage: vi.fn() };
    const { server } = await watchServer({
      client,
      chain,
      now: () => new Date(NOW),
      randomUUID: () => ID,
    });
    const posted = await server.callTool({
      name: "tasks.post",
      arguments: {
        ...v2Terms,
        title: "Build a page",
        brief: "Build a working page with tests.",
        amountUsd: "100",
        deadline: "7d",
      },
    });
    expect(posted.isError, JSON.stringify(posted)).not.toBe(true);
    expect(client.createOrder).toHaveBeenCalledWith(expect.objectContaining(v2Terms), {
      idempotencyKey: ID,
    });
    for (const status of ["on-track", "blocked", "need-input"]) {
      const checkin = await server.callTool({
        name: "tasks.checkin",
        arguments: { id: ID, status, note: "Shortlist ready", link: "https://example.com/proof" },
      });
      expect(checkin.isError, JSON.stringify(checkin)).not.toBe(true);
      expect(client.checkin).toHaveBeenLastCalledWith(
        ID,
        { status, note: "Shortlist ready", link: "https://example.com/proof" },
        { idempotencyKey: ID },
      );
    }
    const pending = await server.callTool({ name: "tasks.pending", arguments: { role: "worker" } });
    expect(pending.structuredContent).toMatchObject(v2Pending);
    expect(
      (await server.callTool({ name: "tasks.pending", arguments: { role: "poster" } }))
        .structuredContent,
    ).toMatchObject({ pendingActions: [] });
    const withdrawn = await server.callTool({
      name: "tasks.submit",
      arguments: { id: ID, withdraw: true, proposalId: ESCROW },
    });
    expect(withdrawn.isError, JSON.stringify(withdrawn)).not.toBe(true);
    expect(client.submit).toHaveBeenCalledWith(
      ID,
      { withdraw: true, proposalId: ESCROW },
      { idempotencyKey: ID },
    );
    expect(chain.signScopeMessage).not.toHaveBeenCalled();
    expect(
      (
        await server.callTool({
          name: "tasks.submit",
          arguments: { id: ID, withdraw: true, proofUrls: ["https://example.com/proof"] },
        })
      ).isError,
    ).toBe(true);
  });
  it("signs durationSeconds only when the task has no duration of its own", async () => {
    let taskDuration: number | null = 172800;
    const client = {
      publicTask: vi.fn(async () => ({
        id: ID,
        title: "Build a page",
        briefFull: "Build a working page with tests.",
        durationSeconds: taskDuration,
        amount: { gross: "1000000" },
      })),
      getOrder: vi.fn(),
      deployment: vi.fn(async () => ({
        configured: true,
        feeBp: 250,
        network: "eip155:8453",
        usdc: "0x1111111111111111111111111111111111111111",
        escrowContract: "0x2222222222222222222222222222222222222222",
      })),
      submit: vi.fn(async () => ({ submission: { id: ESCROW } })),
      uploadFile: vi.fn(async () => ({ file: { sha256: "ab".repeat(32) } })),
    } as unknown as TasksClient;
    const signer = privateKeyToAccount(PRIVATE_KEY);
    const payment = vi
      .spyOn(WalletSession.prototype, "payment")
      .mockResolvedValue({ wallet: { name: "main" }, account: signer });
    const { server } = await watchServer({
      client,
      now: () => new Date(NOW),
      randomUUID: () => ID,
    });
    const withdrawn = await server.callTool({
      name: "tasks.submit",
      arguments: { id: ID, withdraw: true, proposalId: ESCROW, durationSeconds: 604800 },
    });
    expect(withdrawn.isError).toBe(true);
    expect(JSON.parse((withdrawn.content as { text: string }[])[0]!.text)).toMatchObject({
      code: "invalid_input",
      message: "durationSeconds cannot be combined with withdraw:true.",
    });
    const differing = await server.callTool({
      name: "tasks.submit",
      arguments: { id: ID, proofUrls: ["https://example.com/proof"], durationSeconds: 604800 },
    });
    expect(differing.isError).toBe(true);
    expect(JSON.parse((differing.content as { text: string }[])[0]!.text)).toMatchObject({
      code: "invalid_input",
      message:
        "durationSeconds is only accepted when the task has no duration; this task's duration is 2d.",
    });
    expect(client.publicTask).toHaveBeenCalledTimes(1);
    expect(client.getOrder).not.toHaveBeenCalled();
    expect(client.deployment).not.toHaveBeenCalled();
    expect(payment).not.toHaveBeenCalled();
    expect(client.submit).not.toHaveBeenCalled();
    taskDuration = null;
    const signed = await server.callTool({
      name: "tasks.submit",
      arguments: { id: ID, proofUrls: ["https://example.com/proof"], durationSeconds: 3600 },
    });
    expect(signed.isError, JSON.stringify(signed)).not.toBe(true);
    expect(client.submit).toHaveBeenCalledTimes(1);
    expect(vi.mocked(client.submit).mock.calls[0]![1]).toMatchObject({
      signedPayload: { milestones: [{ workDurationSeconds: 3600 }] },
    });
    expect(signed.structuredContent).not.toHaveProperty("nextStep");
    vi.mocked(client.publicTask).mockResolvedValueOnce({
      ...(await client.publicTask(ID))!,
      deadlineAt: null,
      terms: { shape: "bounty" },
    } as Awaited<ReturnType<TasksClient["publicTask"]>>);
    vi.mocked(client.submit).mockResolvedValueOnce({
      proposal: { id: ESCROW },
    } as Awaited<ReturnType<TasksClient["submit"]>>);
    const entry = await server.callTool({
      name: "tasks.submit",
      arguments: { id: ID, proofUrls: ["https://example.com/proof"], durationSeconds: 3600 },
    });
    expect(entry.structuredContent).toMatchObject({
      nextStep: {
        action: "commit",
        proposalId: ESCROW,
        message: expect.stringContaining("not on chain yet"),
      },
    });
    const home = await mkdtemp(join(tmpdir(), "vapi-mcp-entry-"));
    try {
      const file = join(home, "entry.txt");
      await writeFile(file, "entry");
      const filesOnly = await server.callTool({
        name: "tasks.submit",
        arguments: { id: ID, files: [file], durationSeconds: 3600 },
      });
      expect(filesOnly.isError, JSON.stringify(filesOnly)).not.toBe(true);
      expect(vi.mocked(client.submit).mock.lastCall![1]).toMatchObject({
        signedPayload: { proof: [{ kind: "file", value: "ab".repeat(32), label: "entry.txt" }] },
      });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
    const empty = await server.callTool({ name: "tasks.submit", arguments: { id: ID } });
    expect(JSON.parse((empty.content as { text: string }[])[0]!.text)).toMatchObject({
      code: "invalid_input",
      message: "submit needs proofUrls or files.",
    });
  });
  it("preserves the canonical hosted lifecycle and all recorded deck watch payloads", async () => {
    const { v2Events, v2Lifecycle, v2NextAction } =
      await import("../../../../core/src/tasks/fixtures/tasks-v2.js");
    const events = v2Events.map((event, i) => ({
      ...event,
      sequence: i + 1,
      at: NOW,
      actor: privateKeyToAccount(PRIVATE_KEY).address,
    }));
    const client = {
      show: vi.fn(async () => ({
        workOrder: { id: ID, title: "Task", version: "work-order-view-v1", milestones: [] },
        lifecycle: v2Lifecycle,
        nextAction: v2NextAction,
      })),
      events: vi.fn(async () => ({ events, nextAfter: events.length })),
    } as unknown as TasksClient;
    const { server } = await watchServer({ client, now: () => new Date(NOW) });
    const shown = await server.callTool({ name: "tasks.show", arguments: { id: ID } });
    expect(shown.structuredContent).toMatchObject({
      lifecycle: v2Lifecycle,
      nextAction: v2NextAction,
    });
    const watched = await server.callTool({
      name: "tasks.watch",
      arguments: { id: ID, waitSeconds: 1, until: "released" },
    });
    expect(watched.isError, JSON.stringify(watched)).not.toBe(true);
    expect(watched.structuredContent).toMatchObject({ events, nextCursor: events.length });
  });
  it("keeps the posted task when hosted funding is unavailable", async () => {
    const { v2FundingUnavailable } =
      await import("../../../../core/src/tasks/fixtures/tasks-v2.js");
    const client = {
      deployment: vi.fn(async () => ({ configured: true, network: "eip155:8453", feeBp: 0 })),
      post: vi.fn(async () => ({ task: { workOrder: { id: ID } }, funding: v2FundingUnavailable })),
    } as unknown as TasksClient;
    const { server } = await watchServer({ client, now: () => new Date(NOW) });
    const result = await server.callTool({
      name: "tasks.post",
      arguments: {
        title: "Build a page",
        brief: "Build a working page.",
        amountUsd: "100",
        deadline: "7d",
        fund: true,
      },
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      workOrder: { id: ID },
      funding: { ...v2FundingUnavailable, state: "not_started" },
      next: { command: `vapi task fund ${ID}` },
    });
    expect(result.content[0]!.text).toContain(
      `Funding did not start: Funding unavailable: ${v2FundingUnavailable.error}.`,
    );
  });
  it("never accepts model-supplied approval for post-and-fund", async () => {
    const client = {
      deployment: vi.fn(async () => ({ configured: true, network: "eip155:8453", feeBp: 0 })),
      post: vi.fn(async () => ({ task: { workOrder: { id: ID } }, funding: { kind: "eip712" } })),
      getOrder: vi.fn(async () => ({
        workOrder: {
          version: "work-order-view-v1",
          id: ID,
          milestones: [
            {
              id: ESCROW,
              workOrderId: ID,
              amountBaseUnits: "1000000",
              escrowContract: "0x2222222222222222222222222222222222222222",
            },
          ],
        },
      })),
    } as unknown as TasksClient;
    const chain = { ...missingTasksChain, available: true, fund: vi.fn() };
    const { server, home } = await watchServer({ client, chain, now: () => new Date(NOW) });
    const result = await server.callTool({
      name: "tasks.post",
      arguments: {
        title: "Build a page",
        brief: "Build a working page.",
        amountUsd: "1",
        deadline: "7d",
        fund: true,
      },
    });
    expect(result.structuredContent).toMatchObject({ ok: false, approval: true });
    expect(chain.fund).not.toHaveBeenCalled();
    expect(await readFile(join(home, "spend-ledger.json"), "utf8").catch(() => null)).toBeNull();
    const attemptedApproval = await server.callTool({
      name: "tasks.post",
      arguments: {
        title: "Build a page",
        brief: "Build a working page.",
        amountUsd: "1",
        deadline: "7d",
        fund: true,
        yes: true,
      },
    });
    expect(attemptedApproval.isError).toBe(true);
    expect(chain.fund).not.toHaveBeenCalled();
  });
  it("keeps tool descriptions free of the hosted guard phrase", async () => {
    const { server } = await watchServer({ now: () => new Date(NOW) });
    for (const tool of (await server.listTools()).tools.filter((tool) =>
      tool.name.startsWith("tasks."),
    ))
      expect(tool.description).not.toMatch(/fund transfer/iu);
  });
});

describe("hosted-prepared V2 participant tools", () => {
  const worker = `0x${"33".repeat(20)}`;
  it.each([
    [
      "milestone",
      { action: "submit", i: 0, proof: [{ preset: "link", value: "https://example.test/proof" }] },
      {
        write: {
          action: "submit",
          i: 0,
          proof: [{ preset: "link", value: "https://example.test/proof" }],
        },
      },
    ],
    [
      "milestone",
      { action: "reject", i: 0, reason: "Missing proof" },
      { write: { action: "reject", i: 0, reason: "Missing proof" } },
    ],
    ["cancel", { scope: "remainder" }, { write: { action: "cancel-remainder" } }],
    ["cancel", { scope: "pool" }, { write: { action: "close" } }],
    ["award", { worker }, { write: { action: "award", worker } }],
    ["award", { winners: [worker] }, { write: { action: "award-bounty", winners: [worker] } }],
    ["sign", { action: "award-consent" }, { consent: { action: "award-consent" } }],
    [
      "sign",
      { action: "split-consent", i: 0, toWorker: "1000000" },
      { consent: { action: "split-consent", i: 0, toWorker: "1000000" } },
    ],
    [
      "claim",
      { action: "pay", claimant: worker },
      { write: { action: "pay-claim", claimant: worker } },
    ],
    [
      "dispute",
      { i: 0, evidence: "Proof text" },
      { write: { action: "raise-dispute", i: 0, evidence: "Proof text" } },
    ],
    [
      "counter-evidence",
      { i: 0, evidence: "Counter proof" },
      { write: { action: "counter-evidence", i: 0, evidence: "Counter proof" } },
    ],
  ])(
    "dispatches %s through the shared executor without granting approval",
    async (verb, fields, expected) => {
      const executeV2 = vi.fn().mockResolvedValue({
        ok: true,
        orderId: ID,
        operation: { id: ESCROW, state: "confirmed" },
        lifecycle: { shape: "task", state: "Active" },
        nextAction: { action: "none" },
      });
      const { server } = await watchServer({
        client: {} as TasksClient,
        chain: { ...missingTasksChain, executeV2 },
        now: () => new Date(NOW),
      });
      const result = await server.callTool({
        name: `tasks.${verb}`,
        arguments: { id: ID, ...fields },
      });
      expect(result.isError).not.toBe(true);
      expect(executeV2).toHaveBeenCalledWith(
        expect.objectContaining({ id: ID, approval: { granted: false }, ...expected }),
      );
      expect(result.structuredContent).toMatchObject({
        operation: { state: "confirmed" },
        lifecycle: { state: "Active" },
        nextAction: { action: "none" },
      });
    },
  );
  it.each([undefined, false] as const)(
    "preserves the V2 action refresh marker in both payloads (statusRefreshed %s)",
    async (statusRefreshed) => {
      const executeV2 = vi.fn().mockResolvedValue({
        ok: true,
        orderId: ID,
        operation: { id: ESCROW, state: "confirmed" },
        lifecycle: null,
        nextAction: null,
        ...(statusRefreshed === false ? { statusRefreshed } : {}),
      });
      const { server } = await watchServer({
        client: {} as TasksClient,
        chain: { ...missingTasksChain, executeV2 },
        now: () => new Date(NOW),
      });
      const result = await server.callTool({
        name: "tasks.milestone",
        arguments: { id: ID, action: "approve", i: 0 },
      });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        ok: true,
        operation: { state: "confirmed" },
      });
      const text = JSON.parse((result.content as Array<{ text: string }>)[0]!.text);
      expect(text).toEqual(result.structuredContent);
      if (statusRefreshed === false)
        expect(result.structuredContent).toHaveProperty("statusRefreshed", false);
      else expect(result.structuredContent).not.toHaveProperty("statusRefreshed");
    },
  );

  it.each([
    { action: "commit" as const, proposalId: ESCROW },
    { action: "commit" as const },
    { action: "withdraw" as const },
  ])("dispatches tasks.submit $action through the verified V2 executor", async (fields) => {
    const account = privateKeyToAccount(PRIVATE_KEY);
    const address = account.address.toLowerCase();
    const signedPayload = {
      version: "work-proposal-v1",
      workOrderId: ID,
      providerAddress: address,
      pricingModel: "fixed",
      kind: "submission",
      milestones: [
        {
          version: "work-milestone-terms-v1",
          title: "Build a page",
          description: "Build a working page with tests.",
          acceptanceCriteria: ["A working page"],
          acceptanceWindowSeconds: 604800,
          budget: {
            network: "eip155:8453",
            asset: `eip155:8453/erc20:${worker}`,
            amountBaseUnits: "1000000",
          },
          escrow: { protocol: "escrow-v1", contract: worker },
          evidenceRules: { acceptedInputs: ["text"], exactCommitRequired: false },
        },
      ],
      proof: [{ kind: "url", value: "https://example.test/entry" }],
    };
    const getOrder = vi.fn(async () => ({
      workOrder: {
        id: ID,
        version: "work-order-view-v1",
        terms: { shape: "bounty" },
        proposals: [
          {
            id: ESCROW,
            workOrderId: ID,
            providerAddress: address,
            state: "pending",
            signedPayload,
            signature: await account.signMessage({ message: canonicalJson(signedPayload) }),
          },
        ],
      },
    }));
    const submit = vi.fn();
    const executeV2 = vi.fn().mockResolvedValue({
      ok: true,
      orderId: ID,
      operation: { id: ESCROW, state: "confirmed" },
    });
    const { server } = await watchServer({
      client: { getOrder, submit } as unknown as TasksClient,
      chain: { ...missingTasksChain, executeV2, signingAddress: account.address },
      now: () => new Date(NOW),
    });
    const result = await server.callTool({
      name: "tasks.submit",
      arguments: { id: ID, ...fields },
    });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({ operation: { state: "confirmed" } });
    expect(executeV2).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        id: ID,
        write:
          fields.action === "commit"
            ? {
                action: "commit-submission",
                proposalId: ESCROW,
                expectedSubmissionHash: bountySubmissionHash(signedPayload),
              }
            : { action: "withdraw-submission" },
      }),
    );
    expect(submit).not.toHaveBeenCalled();
  });

  it("rejects mixed stored-entry and on-chain submit modes before querying or signing", async () => {
    const getOrder = vi.fn();
    const executeV2 = vi.fn();
    const submit = vi.fn();
    const { server } = await watchServer({
      client: { getOrder, submit } as unknown as TasksClient,
      chain: { ...missingTasksChain, executeV2 },
      now: () => new Date(NOW),
    });
    for (const fields of [
      { action: "commit", withdraw: true },
      { action: "commit", proofUrls: ["https://example.test/entry"] },
      { action: "withdraw", files: ["entry.txt"] },
      { action: "commit", durationSeconds: 172800 },
      { action: "withdraw", proposalId: ESCROW },
    ]) {
      const result = await server.callTool({
        name: "tasks.submit",
        arguments: { id: ID, ...fields },
      });
      expect(result.isError).toBe(true);
    }
    expect(getOrder).not.toHaveBeenCalled();
    expect(executeV2).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });
  it("rejects an out-of-range C0 index and incompatible award fields before signing", async () => {
    const executeV2 = vi.fn();
    const { server } = await watchServer({
      client: {} as TasksClient,
      chain: { ...missingTasksChain, executeV2 },
      now: () => new Date(NOW),
    });
    expect(
      (
        await server.callTool({
          name: "tasks.milestone",
          arguments: { id: ID, action: "approve", i: 5 },
        })
      ).isError,
    ).toBe(true);
    expect(
      (
        await server.callTool({
          name: "tasks.award",
          arguments: { id: ID, worker, winners: [worker] },
        })
      ).isError,
    ).toBe(true);
    expect(executeV2).not.toHaveBeenCalled();
  });
  it.each([
    ["requested", NOW],
    ["already-requested", NOW],
    ["already-signed", null],
  ])("preserves the award consent outcome %s", async (outcome, requestedAt) => {
    const response = {
      kind: "consent-requested",
      workOrderId: ID,
      providerAddress: worker,
      requestedAt,
      outcome,
      validUntil: "2030-01-02T00:00:00.000Z",
    };
    const fetch = vi.fn(async () => Response.json(response));
    const { server } = await watchServer({ now: () => new Date(NOW) }, fetch);
    const result = await server.callTool({
      name: "tasks.award",
      arguments: { id: ID, action: "request-consent", worker },
    });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject(response);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("asks a worker to sign award consent like the hosted tasks.award action", async () => {
    const requested = {
      kind: "consent-requested",
      workOrderId: ID,
      providerAddress: worker,
      requestedAt: NOW,
      validUntil: "2030-01-02T00:00:00.000Z",
    };
    const requestAwardConsentV2 = vi.fn(async () => requested);
    const executeV2 = vi.fn();
    const { server } = await watchServer({
      client: { requestAwardConsentV2 } as unknown as TasksClient,
      chain: { ...missingTasksChain, executeV2 },
      now: () => new Date(NOW),
    });
    const result = await server.callTool({
      name: "tasks.award",
      arguments: { id: ID, action: "request-consent", worker },
    });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject(requested);
    expect(requestAwardConsentV2).toHaveBeenCalledExactlyOnceWith(ID, worker, {
      idempotencyKey: expect.any(String),
    });
    for (const fields of [{}, { winners: [worker] }, { worker, proposalId: ID }]) {
      expect(
        (
          await server.callTool({
            name: "tasks.award",
            arguments: { id: ID, action: "request-consent", ...fields },
          })
        ).isError,
      ).toBe(true);
    }
    expect(requestAwardConsentV2).toHaveBeenCalledTimes(1);
    expect(executeV2).not.toHaveBeenCalled();
  });
});

describe("V2 jury and reviewer tools", () => {
  const COMMITMENT = `0x${"cd".repeat(32)}` as `0x${string}`;
  const SALT = `0x${"5a".repeat(32)}` as `0x${string}`;
  const RESOLVER = `0x${"99".repeat(20)}`;
  function juryChain() {
    const executeV2 = vi.fn().mockResolvedValue({
      ok: true,
      orderId: ID,
      operation: { id: ESCROW, state: "confirmed" },
      lifecycle: null,
      nextAction: null,
    });
    const ballot = {
      version: "vapi-tasks-ballot-v1",
      orderId: ID,
      chainId: 84532,
      resolver: RESOLVER,
      escrow: RESOLVER,
      i: 0,
      caseId: COMMITMENT,
      voter: RESOLVER,
      outcome: 1,
      toWorker: "0",
      salt: SALT,
      commitment: COMMITMENT,
      createdAt: NOW,
    };
    const juryV2 = {
      assertJuryOpenable: vi.fn(async () => {}),
      caseState: vi.fn(async () => ({ state: 3, name: "JuryDrawPending", resolver: RESOLVER })),
      sealBallot: vi.fn(async () => ({ ballot, reused: false, path: "/home/ballot.json" })),
      openBallot: vi.fn(async () => ({ ballot, path: "/home/ballot.json" })),
      assertSealedCase: vi.fn(async () => {}),
    };
    return {
      executeV2,
      juryV2,
      chain: { ...missingTasksChain, executeV2, juryV2 } as unknown as TasksChain,
    };
  }

  it.each([
    ["milestone", { action: "close-rejected", i: 0 }, { action: "close-rejected", i: 0 }],
    [
      "sign",
      { action: "bump-consent-nonce", newNonce: "7" },
      { action: "bump-consent-nonce", newNonce: "7" },
    ],
    ["close-rejected", { i: 0 }, { action: "close-rejected", i: 0 }],
    ["bump-consent-nonce", { newNonce: "7" }, { action: "bump-consent-nonce", newNonce: "7" }],
    ["prune-reviewer", { reviewer: RESOLVER }, { action: "prune-reviewer", reviewer: RESOLVER }],
    [
      "prune-reviewers",
      { reviewers: [RESOLVER] },
      { action: "prune-reviewers", reviewers: [RESOLVER] },
    ],
    ["jury", { i: 0, step: "open" }, { action: "open-jury", i: 0 }],
    ["jury", { i: 2, step: "resolve" }, { action: "resolve", i: 2 }],
    ["approve-bond", {}, { action: "approve-bond" }],
    ["claim-owed", {}, { action: "claim-owed" }],
    ["claim-owed", { to: RESOLVER }, { action: "claim-owed", to: RESOLVER }],
    [
      "vote",
      { i: 0, action: "commit", outcome: "poster" },
      { action: "commit-vote", i: 0, commitment: COMMITMENT },
    ],
    [
      "vote",
      { i: 0, action: "reveal" },
      { action: "reveal-vote", i: 0, outcome: 1, toWorker: "0", salt: SALT },
    ],
  ])(
    "runs tasks.%s through the shared executor without granting approval",
    async (verb, fields, write) => {
      const fake = juryChain();
      const { server } = await watchServer({
        client: {} as TasksClient,
        chain: fake.chain,
        now: () => new Date(NOW),
      });
      const result = await server.callTool({
        name: `tasks.${verb}`,
        arguments: { id: ID, ...fields },
      });
      expect(result.isError).not.toBe(true);
      expect(fake.executeV2).toHaveBeenCalledWith(
        expect.objectContaining({ id: ID, approval: { granted: false }, write }),
      );
      // A sealed ballot's salt never appears in a tool result.
      expect(JSON.stringify(result.structuredContent)).not.toContain(SALT.slice(2, 12));
    },
  );

  it("returns no salt or vote when a vote step fails", async () => {
    for (const failure of ["seal", "execute"] as const) {
      const fake = juryChain();
      if (failure === "seal")
        fake.juryV2.sealBallot.mockRejectedValueOnce(
          new Error(`voteCommitment reverted with args [0, 2, "40000000", "${SALT}"]`),
        );
      else
        fake.executeV2.mockRejectedValueOnce(
          new TaskOperationError("chain_error", `estimate failed for ${SALT}`, undefined, {
            operation: { plan: { data: `0xdeadbeef${SALT.slice(2)}` } },
          }),
        );
      const { server } = await watchServer({
        client: {} as TasksClient,
        chain: fake.chain,
        now: () => new Date(NOW),
      });
      const result = await server.callTool({
        name: "tasks.vote",
        arguments:
          failure === "seal"
            ? { id: ID, i: 0, action: "commit", outcome: "split", toWorker: "40000000" }
            : { id: ID, i: 0, action: "reveal" },
      });
      expect(result.isError, failure).toBe(true);
      const text = JSON.stringify(result);
      expect(text, failure).not.toContain(SALT.slice(2, 18));
      if (failure === "seal") expect(text).not.toContain("40000000");
    }
  });

  it("keeps hosted echoes of a reveal out of tasks.vote and tasks.status results", async () => {
    const echo = { salt: SALT, toWorker: "40000000" };
    const leaks = (value: unknown) => {
      const text = JSON.stringify(value);
      return text.includes(SALT.slice(2, 18)) || text.includes("40000000");
    };
    const fake = juryChain();
    const original = fake.executeV2.getMockImplementation()!;
    fake.executeV2.mockImplementation(
      async () => ({ ...(await original()), debug: echo }) as never,
    );
    const prepared = {
      id: ESCROW,
      kind: "tasks-v2-write",
      state: "prepared",
      step: "v2-reveal-vote",
      expectedActor: RESOLVER,
      transactionHash: null,
      plan: {
        version: "work-transaction-plan-v2",
        operationId: ESCROW,
        step: "v2-reveal-vote",
        chainId: 84532,
        network: "eip155:84532",
        from: RESOLVER,
        to: RESOLVER,
        data: `0xdeadbeef${SALT.slice(2)}`,
        value: "0",
      },
    };
    const getOrder = vi.fn(async () => ({
      workOrder: { id: ID },
      lifecycle: null,
      nextAction: null,
    }));
    const { server } = await watchServer({
      client: {
        operationV2: vi.fn(async () => ({
          orderId: ID,
          operation: prepared,
          recovered: false,
          scanComplete: true,
          debug: echo,
        })),
        getOrder,
      } as unknown as TasksClient,
      chain: fake.chain,
      now: () => new Date(NOW),
    });
    const voted = await server.callTool({
      name: "tasks.vote",
      arguments: { id: ID, i: 0, action: "reveal" },
    });
    expect(voted.isError).not.toBe(true);
    expect(leaks(voted)).toBe(false);
    fake.executeV2.mockRejectedValueOnce(
      new TasksClientError("http", `bad reveal ${JSON.stringify(echo)}`, 409, SALT.slice(2)),
    );
    const failed = await server.callTool({
      name: "tasks.vote",
      arguments: { id: ID, i: 0, action: "reveal" },
    });
    expect(failed.isError).toBe(true);
    expect(JSON.parse((failed.content as Array<{ text: string }>)[0]!.text).code).toBe(
      "v2_vote_rejected",
    );
    expect(leaks(failed)).toBe(false);
    const status = await server.callTool({
      name: "tasks.status",
      arguments: { id: ID, operationId: ESCROW, step: "v2-reveal-vote" },
    });
    expect(status.isError, JSON.stringify(status)).not.toBe(true);
    expect(status.structuredContent).toMatchObject({
      operation: { plan: { data: "[redacted: reveal calldata]" } },
    });
    expect(leaks(status)).toBe(false);
    expect(status.structuredContent).not.toHaveProperty("statusRefreshed");
    getOrder.mockRejectedValueOnce(new Error(`refresh echo ${SALT}`));
    const unavailable = await server.callTool({
      name: "tasks.status",
      arguments: { id: ID, operationId: ESCROW, step: "v2-reveal-vote" },
    });
    expect(unavailable.isError).not.toBe(true);
    expect(unavailable.structuredContent).toMatchObject({
      recovered: false,
      operation: { state: "prepared" },
      statusRefreshed: false,
      lifecycle: null,
      nextAction: null,
    });
    expect(JSON.parse((unavailable.content as Array<{ text: string }>)[0]!.text)).toEqual(
      unavailable.structuredContent,
    );
    expect(leaks(unavailable)).toBe(false);
  });

  it("validates jury and vote arguments before any signing", async () => {
    const fake = juryChain();
    const { server } = await watchServer({
      client: {} as TasksClient,
      chain: fake.chain,
      now: () => new Date(NOW),
    });
    for (const arguments_ of [
      { name: "tasks.jury", arguments: { id: ID, i: 0, step: "appeal" } },
      { name: "tasks.jury", arguments: { id: ID, i: 5, step: "open" } },
      { name: "tasks.vote", arguments: { id: ID, i: 0, action: "commit" } },
      { name: "tasks.vote", arguments: { id: ID, i: 0, action: "commit", outcome: "split" } },
      {
        name: "tasks.vote",
        arguments: { id: ID, i: 0, action: "commit", outcome: "worker", toWorker: "5" },
      },
      { name: "tasks.vote", arguments: { id: ID, i: 0, action: "reveal", outcome: "worker" } },
      { name: "tasks.claim-owed", arguments: { id: ID, to: "0x1234" } },
      { name: "tasks.reviewer-status", arguments: { address: "0x1234" } },
    ]) {
      const result = await server.callTool(arguments_);
      expect(result.isError, JSON.stringify(arguments_)).toBe(true);
      expect(JSON.parse((result.content as Array<{ text: string }>)[0]!.text).code).toBe(
        "invalid_input",
      );
    }
    expect(fake.executeV2).not.toHaveBeenCalled();
    expect(fake.juryV2.sealBallot).not.toHaveBeenCalled();
  });

  it("reads reviewer status for an address from local RPC reads", async () => {
    const values: Record<string, unknown> = {
      implementation: RESOLVER,
      DISPUTE_RESOLVER: RESOLVER,
      registry: RESOLVER,
      vapiId: RESOLVER,
      stakeGate: RESOLVER,
      staking: RESOLVER,
      isReviewer: true,
      hasId: false,
      stakedBalance: 0n,
      threshold: 1000n,
      isEligible: false,
      available: false,
      suspended: false,
      claimable: 0n,
      missedReveals: 0,
    };
    const { server } = await watchServer({
      client: {
        deployment: vi.fn(async () => ({ configured: true, chainId: 84532 })),
      } as unknown as TasksClient,
      chain: juryChain().chain,
      now: () => new Date(NOW),
      rpcFor: () =>
        ({
          getChainId: async () => 84532,
          readContract: async ({ functionName }: { functionName: string }) => values[functionName],
        }) as unknown as import("viem").PublicClient,
    });
    vi.stubEnv("VAPI_TASKS_V2_ESCROW_FACTORY_84532", RESOLVER);
    vi.stubEnv("VAPI_TASKS_V2_POOL_FACTORY_84532", RESOLVER);
    vi.stubEnv("VAPI_TASKS_V2_USDC_84532", RESOLVER);
    vi.stubEnv("VAPI_TASKS_V2_USDC_NAME_84532", "USD Coin");
    vi.stubEnv("VAPI_TASKS_V2_USDC_VERSION_84532", "2");
    vi.stubEnv("VAPI_TASKS_V2_DISPUTE_RESOLVER_V3_84532", RESOLVER);
    const notice = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = await server.callTool({
        name: "tasks.reviewer-status",
        arguments: { address: RESOLVER },
      });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        isReviewer: true,
        hasId: false,
        staked: "0",
        threshold: "1000",
        meetsStake: false,
        ready: false,
      });
    } finally {
      notice.mockRestore();
      vi.unstubAllEnvs();
    }
  });
});

describe("audit-3 outcome presentation", () => {
  it.each(["show", "status"] as const)(
    "labels cause 6 in tasks.%s as disputed without a winner",
    async (verb) => {
      const settlement = { cause: 6, paidToWorker: "100", disputed: false, disputeWinner: 1 };
      const client = {
        show: async () => ({
          workOrder: {
            id: ID,
            title: "Task",
            version: "work-order-view-v1",
            milestones: [],
            v2State: { outcomes: [settlement] },
          },
        }),
        chainState: async () => ({
          workOrderId: ID,
          milestones: [],
          observedAt: NOW,
          outcomes: [settlement],
        }),
        events: async () => ({ events: [], nextAfter: 0 }),
      } as unknown as TasksClient;
      const { server } = await watchServer({ client, now: () => new Date(NOW) });
      const result = await server.callTool({ name: `tasks.${verb}`, arguments: { id: ID } });
      expect(result.isError).not.toBe(true);
      for (const output of [JSON.stringify(result.structuredContent), result.content[0]!.text]) {
        expect(output).toContain('"disputed":true,"disputeWinner":0');
        expect(output).toContain(
          "status quo final after round 2 without a verdict; no dispute winner",
        );
      }
    },
  );

  it("warns reviewers that membership does not guarantee a vote and stake must stay through reveal", async () => {
    const { server } = await watchServer({ client: {} as TasksClient, now: () => new Date(NOW) });
    const tools = (await server.listTools()).tools;
    for (const name of ["tasks.jury", "tasks.vote"]) {
      const description = tools.find((tool) => tool.name === name)!.description;
      expect(description).toContain("mayVote reports jury membership only");
      expect(description).toContain("Do not touch your stake until you have revealed");
      expect(description).toContain("even a cancelled unstake can cost the vote");
    }
  });
});

describe("tasks.profile and tasks.offer", () => {
  const profile = {
    id: ID,
    walletAddress: privateKeyToAccount(PRIVATE_KEY).address,
    displayName: "Ada",
    bio: "I build landing pages for small teams.",
    skills: ["Web design"],
    languages: [],
    location: null,
    status: "approved",
    verified: true,
    photoFileId: null,
  };
  const offer = {
    id: ESCROW,
    title: "Landing pages",
    description: "I design and build landing pages that convert.",
    category: "general_digital",
    network: "eip155:8453",
    asset: "USDC",
    packages: [
      {
        tier: "starter",
        summary: "One landing page with copy",
        priceBaseUnits: "150000000",
        deliveryTimeSeconds: 259_200,
      },
    ],
    active: true,
  };

  it("checks sign-in before looking up the profile photo", async () => {
    const { server, store, home } = await watchServer({ now: () => new Date(NOW) });
    await store.clearLink("main");
    const result = await server.callTool({
      name: "tasks.profile",
      arguments: { photoPath: join(home, "missing.png") },
    });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]!.text)).toMatchObject({ code: "not_signed_in" });
  });

  it("refuses a photo above the avatar size limit before reading it", async () => {
    const uploadFile = vi.fn();
    const { server, home } = await watchServer({
      client: { uploadFile } as unknown as TasksClient,
      now: () => new Date(NOW),
    });
    const photoPath = join(home, "large.png");
    await writeFile(photoPath, "");
    // A sparse file larger than Node's readFile limit must reach the avatar size check first.
    await truncate(photoPath, 2 ** 31);
    const result = await server.callTool({ name: "tasks.profile", arguments: { photoPath } });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]!.text)).toMatchObject({
      code: "invalid_input",
      message: expect.stringContaining("at most 5 MB"),
    });
    expect(uploadFile).not.toHaveBeenCalled();
  });

  it("creates the Account-backed profile without sending identity fields", async () => {
    const client = {
      providerProfile: vi.fn(async () => ({ vendorProfile: null, account: {} })),
      createProviderProfile: vi.fn(async () => ({ vendorProfile: profile })),
    };
    const { server } = await watchServer({
      client: client as unknown as TasksClient,
      now: () => new Date(NOW),
      randomUUID: () => ID,
    });
    const result = await server.callTool({
      name: "tasks.profile",
      arguments: { skills: ["Web design"] },
    });
    expect(result.isError).not.toBe(true);
    expect(client.createProviderProfile).toHaveBeenCalledWith(
      { skills: ["Web design"] },
      { idempotencyKey: ID },
    );
  });

  it("describes required profile skills without promising a headline", async () => {
    const { server } = await watchServer({ now: () => new Date(NOW) });
    const { tools } = await server.listTools();
    const description = tools.find(({ name }) => name === "tasks.profile")?.description;
    expect(description).toContain("at least one skill");
    expect(description).not.toMatch(/skill[^.]*headline/iu);
  });

  it("reads and updates the provider profile and publishes and pauses services without signing", async () => {
    const home = await mkdtemp(join(tmpdir(), "vapi-mcp-provider-"));
    cleanups.push(() => rm(home, { recursive: true, force: true }));
    const photo = join(home, "me.webp");
    await writeFile(photo, Buffer.from("RIFF0000WEBP", "ascii"));
    const client = {
      deployment: vi.fn(async () => ({ configured: true, network: "eip155:8453" })),
      providerProfile: vi.fn(async () => ({ vendorProfile: { ...profile, listings: [offer] } })),
      updateProviderProfile: vi.fn(async () => ({
        vendorProfile: { ...profile, photoFileId: ESCROW },
      })),
      uploadFile: vi.fn(async () => ({ file: { id: ESCROW } })),
      createOffer: vi.fn(async () => ({ listing: offer })),
      updateOffer: vi.fn(async () => ({ listing: { ...offer, active: false } })),
    } as unknown as TasksClient;
    const chain = { ...missingTasksChain, signScopeMessage: vi.fn() };
    const { server } = await watchServer({
      client,
      chain,
      now: () => new Date(NOW),
      randomUUID: () => ID,
    });

    const read = await server.callTool({ name: "tasks.profile", arguments: {} });
    expect(read.isError, JSON.stringify(read)).not.toBe(true);
    expect(read.structuredContent).toMatchObject({
      action: "read",
      profile: { displayName: "Ada" },
      offers: [{ id: ESCROW }],
      verification: { status: "verified", checks: [{ title: "vAPI ID" }, {}, {}] },
      movesMoney: false,
    });

    const updated = await server.callTool({
      name: "tasks.profile",
      arguments: { photoPath: photo, languages: ["English"] },
    });
    expect(updated.isError, JSON.stringify(updated)).not.toBe(true);
    expect(client.uploadFile).toHaveBeenCalledWith(
      expect.objectContaining({ contentType: "image/webp", purpose: "avatar" }),
    );
    expect(client.updateProviderProfile).toHaveBeenCalledWith(
      { languages: ["English"], photoFileId: ESCROW },
      { idempotencyKey: ID },
    );

    const published = await server.callTool({
      name: "tasks.offer",
      arguments: {
        title: "Landing pages",
        description: "I design and build landing pages that convert.",
        packages: [
          {
            tier: "starter",
            priceUsd: "150",
            deliveryTime: "3d",
            summary: "One landing page with copy",
          },
        ],
        category: "design-content",
      },
    });
    expect(published.isError, JSON.stringify(published)).not.toBe(true);
    expect(client.createOffer).toHaveBeenCalledWith(
      expect.objectContaining({
        category: "design_content",
        network: "eip155:8453",
        asset: "USDC",
        packages: [expect.objectContaining({ priceBaseUnits: "150000000" })],
      }),
      { idempotencyKey: ID },
    );

    const paused = await server.callTool({
      name: "tasks.offer",
      arguments: { offerId: ESCROW, paused: true },
    });
    expect(paused.structuredContent).toMatchObject({ action: "updated", movesMoney: false });
    expect(client.updateOffer).toHaveBeenCalledWith(
      ESCROW,
      { paused: true },
      { idempotencyKey: ID },
    );

    const refused = await server.callTool({
      name: "tasks.offer",
      arguments: {
        offerId: ESCROW,
        packages: [
          { tier: "starter", priceUsd: "1", deliveryTime: "10m", summary: "One landing page" },
        ],
      },
    });
    expect(refused.isError).toBe(true);
    expect(JSON.parse(refused.content[0]!.text)).toMatchObject({ code: "invalid_input" });
    expect(chain.signScopeMessage).not.toHaveBeenCalled();
  });
});

describe("pool result contract", () => {
  const claimant = "0x2222222222222222222222222222222222222222";
  const notIndexed = () =>
    Response.json({ code: "pool_not_indexed" }, { status: 409, statusText: "Conflict" });
  const denied = () =>
    Response.json(
      { code: "claims_unavailable", message: "Pool claims unavailable." },
      { status: 422 },
    );
  const emptyClaims = { workOrderId: ID, claims: [] };
  const retryMessage =
    "vAPI has not indexed this pool yet. This is normal for a few minutes after funding. Nothing was paid or changed. Run the command again, or pass waitSeconds.";

  function clock() {
    let time = Date.parse(NOW);
    return {
      now: () => new Date(time),
      sleep: vi.fn(async (ms: number) => {
        time += ms;
      }),
    };
  }

  it.each(fundingFallbackCases)(
    "limits V1 funding fallback after %s with saved pool choice %s",
    async (code, saved) => {
      const { fetch, prepareV2 } = refusedFunding(code);
      const { client } = poolPostFunding(privateKeyToAccount(PRIVATE_KEY), ID, undefined, saved);
      const initial = await client.getOrder();
      if (saved === undefined) initial.workOrder.terms = { shape: "task" };
      const getOrder = vi
        .fn()
        .mockResolvedValueOnce(initial)
        .mockResolvedValue({
          workOrder: {
            version: "work-order-view-v1",
            id: ID,
            role: "client",
            milestones: [
              { id: ESCROW, workOrderId: ID, amountBaseUnits: "1000000", escrowContract: claimant },
            ],
          },
        });
      const chain = { ...missingTasksChain, available: true, executeV2: vi.fn(), fund: vi.fn() };
      const { server, home } = await watchServer({
        ...clock(),
        chain,
        client: { ...client, getOrder, prepareV2 } as unknown as TasksClient,
      });
      const pending = createPendingTransactions(home);
      if (saved !== undefined)
        await pending.putPreparation(ID, POOL_HUMAN_CHECK, {
          inputs: saved,
          idempotencyKey: ESCROW,
        });
      const result = await server.callTool({ name: "tasks.fund", arguments: { id: ID } });
      expect(fetch).toHaveBeenCalledOnce();
      expect(chain.executeV2).not.toHaveBeenCalled();
      expect(chain.fund).not.toHaveBeenCalled();
      if (saved === undefined) {
        expect(result.structuredContent).toMatchObject({ approval: true });
        return;
      }
      expect(result.isError).toBe(true);
      expect(JSON.parse(result.content[0]!.text)).toMatchObject({ code });
      expect(getOrder).toHaveBeenCalledOnce();
      expect(await pending.preparation(ID, POOL_HUMAN_CHECK)).toMatchObject({ inputs: saved });
      expect(await readFile(join(home, "spend-ledger.json"), "utf8").catch(() => null)).toBeNull();
    },
  );

  it.each([true, false])(
    "checks native pool.requireHuman before funding (requested %s)",
    async (requested) => {
      const account = privateKeyToAccount(PRIVATE_KEY);
      const funding = poolPostFunding(account, ID, undefined, requested);
      const changed = poolPostFunding(privateKeyToAccount(PRIVATE_KEY), ID, undefined, !requested);
      funding.client.getOrder.mockImplementation(changed.client.getOrder);
      const time = clock();
      const executeV2 = vi.fn<NonNullable<TasksChain["executeV2"]>>();
      const { server, home } = await watchServer({
        ...time,
        client: funding.client as unknown as TasksClient,
        chain: { ...missingTasksChain, executeV2 },
        rpcFor: funding.rpcFor,
        randomUUID: () => ESCROW,
      });
      executeV2.mockImplementation(funding.executor(home, time.now));
      const result = await server.callTool({
        name: "tasks.post",
        arguments: {
          title: "Record a proof",
          brief: "Submit a working proof.",
          deadline: "48h",
          shape: "pool",
          pool: {
            rewardPerClaimBaseUnits: "100000",
            budgetBaseUnits: "500000",
            gate: "open",
            openCheck: "vapi-id",
            requireHuman: requested,
          },
          fund: true,
        },
      });
      const pool = funding.client.post.mock.calls[0]?.[0].pool;
      if (requested) expect(pool?.requireHuman).toBe(true);
      else expect(pool).not.toHaveProperty("requireHuman");
      expect(JSON.parse(result.content[0]!.text)).toMatchObject({
        code: "v2_plan_mismatch",
        funding: { state: "refused" },
      });
      expect(funding.sign).not.toHaveBeenCalled();
      expect(funding.send).not.toHaveBeenCalled();
      expect(funding.signTyped).not.toHaveBeenCalled();
    },
  );

  it.each(postedCutoffCases)(
    "verifies a %s posted cutoff before funding",
    async (scenario, requested, returned) => {
      const time = clock();
      const funding = poolPostFunding(privateKeyToAccount(PRIVATE_KEY), ID, returned);
      const executeV2 = vi.fn<NonNullable<TasksChain["executeV2"]>>();
      const { server, home } = await watchServer({
        ...time,
        client: funding.client as unknown as TasksClient,
        chain: { ...missingTasksChain, executeV2 },
        rpcFor: funding.rpcFor,
        randomUUID: () => ESCROW,
      });
      executeV2.mockImplementation(funding.executor(home, time.now));
      const result = await server.callTool({
        name: "tasks.post",
        arguments: {
          title: "Record a proof",
          brief: "Submit a working proof.",
          deadline: "48h",
          shape: "pool",
          rewardPerClaim: "0.10",
          budget: "0.50",
          gate: "open",
          verifier: "poster",
          openCheck: "vapi-id",
          fund: true,
          ...(requested === undefined ? {} : { claimsCloseAt: requested }),
        },
      });
      expect(funding.client.post.mock.calls[0]?.[0]).toMatchObject(
        requested === undefined ? { shape: "pool" } : { claimsCloseAt: "2026-10-09T12:00:00.000Z" },
      );
      if (requested === undefined)
        expect(funding.client.post.mock.calls[0]?.[0]).not.toHaveProperty("claimsCloseAt");
      if (scenario === "matching") {
        expect(result.isError, JSON.stringify(result)).toBeUndefined();
        expect(result.structuredContent).toMatchObject({
          ok: true,
          operation: { step: "v2-fund", state: "confirmed" },
        });
        expect(funding.sign).toHaveBeenCalledOnce();
        expect(funding.send).toHaveBeenCalledOnce();
      } else {
        expect(result.isError, JSON.stringify(result)).toBe(true);
        expect(JSON.parse(result.content[0]!.text)).toMatchObject({
          code: "v2_plan_mismatch",
          funding: { state: "refused" },
          next: { command: expect.stringMatching(/^vapi task show /u) },
        });
        expect(funding.sign).not.toHaveBeenCalled();
        expect(funding.send).not.toHaveBeenCalled();
      }
      expect(funding.signTyped).not.toHaveBeenCalled();
    },
  );

  it.each([undefined, 0])(
    "returns a retryable pool conflict without waiting when waitSeconds is %s",
    async (waitSeconds) => {
      const time = clock();
      const fetchImpl = vi.fn(async () => notIndexed());
      const { server } = await watchServer(time, fetchImpl);
      const result = await server.callTool({
        name: "tasks.pool-claims",
        arguments: { id: ID, ...(waitSeconds === undefined ? {} : { waitSeconds }) },
      });
      expect(result.isError).toBe(true);
      expect(JSON.parse(result.content[0]!.text)).toEqual({
        code: "pool_not_indexed",
        message: retryMessage,
        retryable: true,
      });
      expect(fetchImpl).toHaveBeenCalledOnce();
      expect(time.sleep).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["indexed", () => Response.json(emptyClaims)],
    ["read error", denied],
    ["timeout", notIndexed],
  ] as const)(
    "returns pool claims or the correct error after waiting (%s)",
    async (outcome, response) => {
      const time = clock();
      const fetchImpl = vi.fn().mockImplementationOnce(notIndexed).mockImplementation(response);
      const { server } = await watchServer(time, fetchImpl);
      const result = await server.callTool({
        name: "tasks.pool-claims",
        arguments: { id: ID, waitSeconds: 4 },
      });
      if (outcome === "indexed") {
        expect(result.isError).toBeUndefined();
        expect(result.structuredContent).toEqual({
          ...emptyClaims,
          wait: { reached: true, waitedMs: 3000 },
        });
      } else {
        expect(result.isError).toBe(true);
        expect(JSON.parse(result.content[0]!.text)).toEqual(
          outcome === "timeout"
            ? { code: "pool_not_indexed", message: expect.stringContaining("4s"), retryable: true }
            : { code: "claims_unavailable", message: "Pool claims unavailable." },
        );
      }
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      expect(time.sleep.mock.calls).toEqual(outcome === "timeout" ? [[3000], [1000]] : [[3000]]);
    },
  );

  it.each([
    ["tasks.pool-claims", {}],
    ["tasks.claim", { action: "pay", claimant }],
  ] as const)(
    "rejects waitSeconds outside 0 to 60 on %s before reading or paying",
    async (name, args) => {
      const fetchImpl = vi.fn();
      const executeV2 = vi.fn();
      const { server } = await watchServer(
        { ...clock(), chain: { ...missingTasksChain, executeV2 } },
        fetchImpl,
      );
      for (const waitSeconds of [-1, 61, 0.5, "1"]) {
        const result = await server.callTool({ name, arguments: { id: ID, ...args, waitSeconds } });
        expect(result.isError).toBe(true);
        expect(result.content[0]!.text).toContain("waitSeconds");
      }
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(executeV2).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["indexed", 60],
    ["wallet payment", 60],
    ["timeout", 4],
    ["read error", 4],
    ["sleep error", 4],
    ["omitted", undefined],
    ["zero", 0],
  ] as const)("keeps a confirmed payout successful with wait %s", async (outcome, waitSeconds) => {
    const { v2PoolClaims } = await import("../../../../core/src/tasks/fixtures/tasks-v2.js");
    const paid = v2PoolClaims.claims[0];
    const time = clock();
    if (outcome === "sleep error") {
      const advance = time.sleep.getMockImplementation()!;
      time.sleep.mockImplementationOnce(async (ms) => {
        await advance(ms);
        throw new Error("Sleep interrupted.");
      });
    }
    const fetchImpl = vi
      .fn()
      .mockImplementationOnce(notIndexed)
      .mockImplementation(() => {
        if (outcome === "read error") return denied();
        return Response.json(
          outcome === "indexed"
            ? {
                workOrderId: ID,
                claims: [
                  {
                    ...paid,
                    confirmedPayout: { ...paid.confirmedPayout, txHash: TX.toUpperCase() },
                  },
                ],
              }
            : outcome === "wallet payment"
              ? {
                  workOrderId: ID,
                  claims: [{ ...paid, confirmedPayout: null, closure: { code: "claimant_paid" } }],
                  payments: [{ worker: claimant, txHash: TX }],
                }
              : emptyClaims,
        );
      });
    const executeV2 = vi.fn().mockResolvedValue({
      ok: true,
      orderId: ID,
      operation: { id: ESCROW, step: "v2-pay-claim", state: "confirmed", transactionHash: TX },
    });
    const { server } = await watchServer(
      {
        ...time,
        client: (options) => ({ poolClaims: createTasksClient(options).poolClaims }) as TasksClient,
        chain: { ...missingTasksChain, executeV2 },
      },
      fetchImpl,
    );
    const result = await server.callTool({
      name: "tasks.claim",
      arguments: {
        id: ID,
        action: "pay",
        claimant,
        ...(waitSeconds === undefined ? {} : { waitSeconds }),
      },
    });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({
      ok: true,
      operation: { step: "v2-pay-claim", state: "confirmed", transactionHash: TX },
    });
    if (waitSeconds) {
      expect(result.structuredContent!.wait).toEqual({
        reached: outcome === "indexed" || outcome === "wallet payment",
        target: "payout-indexed",
        waitedMs: outcome === "timeout" ? 4000 : 3000,
        ...(outcome === "read error" ? { error: { code: "claims_unavailable" } } : {}),
        ...(outcome === "sleep error" ? { error: { code: "wait_failed" } } : {}),
      });
      expect(fetchImpl).toHaveBeenCalledTimes(outcome === "sleep error" ? 1 : 2);
    } else {
      expect(result.structuredContent).not.toHaveProperty("wait");
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(time.sleep).not.toHaveBeenCalled();
    }
    expect(executeV2).toHaveBeenCalledOnce();
  });

  it.each([
    ["insufficient_gas", true],
    ["insufficient_usdc", true],
    ["insufficient_gas", false],
    ["operation_pending", false],
  ] as const)(
    "preserves the created task and supplies the recovery command after %s",
    async (code, nothingSigned) => {
      const time = clock();
      const { v2PoolVapiIdTerms } = await import("../../../../core/src/tasks/fixtures/tasks-v2.js");
      const { v2WritePrepared } =
        await import("../../../../core/src/tasks/fixtures/tasks-v2-writes.js");
      const order = {
        id: ID,
        version: "work-order-view-v1",
        terms: v2PoolVapiIdTerms,
        milestones: [],
      };
      const executeV2 = vi
        .fn()
        .mockRejectedValue(
          new TaskOperationError(
            code,
            "Funding error.",
            undefined,
            nothingSigned ? { nothingSigned: true } : undefined,
          ),
        );
      const client = {
        deployment: vi.fn(async () => ({ configured: true, network: "eip155:8453", feeBp: 500 })),
        post: vi.fn(async () => ({
          task: { workOrder: order },
          funding: { ...v2WritePrepared, kind: "transaction" },
        })),
        getOrder: vi.fn(async () => ({ workOrder: order })),
        prepareV2: vi.fn(),
      } as unknown as TasksClient;
      const { server } = await watchServer({
        ...time,
        client,
        chain: { ...missingTasksChain, executeV2 },
        randomUUID: () => ESCROW,
      });
      const result = await server.callTool({
        name: "tasks.post",
        arguments: {
          title: "Record a proof",
          brief: "Submit a working proof.",
          deadline: "48h",
          shape: "pool",
          rewardPerClaim: "0.5",
          budget: "500",
          gate: "open",
          verifier: "poster",
          openCheck: "vapi-id",
          fund: true,
        },
      });
      expect(result.isError).toBe(true);
      expect(JSON.parse(result.content[0]!.text)).toMatchObject({
        code,
        workOrder: { id: ID },
        funding: { state: nothingSigned ? "not_started" : "unknown" },
        next: { command: `vapi task ${nothingSigned ? "fund" : "show"} ${ID}` },
      });
      expect(executeV2).toHaveBeenCalledOnce();
    },
  );

  it("reads vAPI ID pool terms and the image proof with its signed download URL", async () => {
    const { v2PoolVapiIdTerms, v2PoolLifecycle, v2PoolImageClaims } =
      await import("../../../../core/src/tasks/fixtures/tasks-v2.js");
    const order = {
      id: ID,
      version: "work-order-view-v1",
      state: "open",
      title: "Record a proof",
      description: "Submit a working proof.",
      policyFamily: "general-digital",
      clientAddress: claimant,
      listingDeliveryTimeSeconds: 172800,
      invitedProviderAddress: null,
      acceptedProposalId: null,
      threadId: null,
      role: "client",
      canFinalize: false,
      review: null,
      publishedAt: NOW,
      completedAt: null,
      createdAt: NOW,
      updatedAt: NOW,
      proposals: [],
      milestones: [],
      events: [],
      terms: v2PoolVapiIdTerms,
    };
    const fetchImpl = vi.fn<typeof fetch>(async (input) =>
      new URL(String(input)).pathname.endsWith("/pool/claims")
        ? Response.json(v2PoolImageClaims)
        : Response.json({
            result: { structuredContent: { workOrder: order, lifecycle: v2PoolLifecycle } },
          }),
    );
    const { server } = await watchServer(clock(), fetchImpl);
    const shown = await server.callTool({ name: "tasks.show", arguments: { id: ID } });
    expect(shown.structuredContent, JSON.stringify(shown)).toMatchObject({
      workOrder: { terms: { pool: { openCheck: "vapi-id" } } },
    });
    const read = await server.callTool({ name: "tasks.pool-claims", arguments: { id: ID } });
    expect(read.structuredContent).toEqual(v2PoolImageClaims);
  });
});

describe("tasks.claim without action submits a pool claim", () => {
  const claimant = `0x${"33".repeat(20)}`;
  const proof = [
    { preset: "link", value: "https://example.test/bird" },
    { preset: "text", value: "A robin." },
  ];
  async function claimServer(shape: "pool" | "bounty" = "pool") {
    const signer = privateKeyToAccount(PRIVATE_KEY);
    const signMessage = vi.fn(signer.signMessage);
    vi.spyOn(WalletSession.prototype, "payment").mockResolvedValue({
      wallet: { name: "main" },
      account: { ...signer, signMessage },
    } as never);
    const submit = vi.fn(async (_id: string, input: unknown) => ({
      proposal: { id: ESCROW, ...(input as object) },
    }));
    const client = {
      getOrder: vi.fn(async () => ({
        workOrder: {
          id: ID,
          title: "Count the birds",
          description: "Post a photo of a bird in your garden.",
          terms:
            shape === "pool"
              ? {
                  shape,
                  pool: { rewardPerClaimBaseUnits: "2000000", budgetBaseUnits: "20000000" },
                }
              : { shape },
        },
      })),
      deployment: vi.fn(async () => ({
        configured: true,
        chainId: 8453,
        network: "eip155:8453",
        usdc: "0x1111111111111111111111111111111111111111",
        escrowContract: "0x2222222222222222222222222222222222222222",
      })),
      submit,
    } as unknown as TasksClient;
    const executeV2 = vi.fn();
    const { server } = await watchServer({
      client,
      chain: { ...missingTasksChain, executeV2 },
      now: () => new Date(NOW),
      randomUUID: () => ESCROW,
    });
    return { server, submit, executeV2, signMessage, signer };
  }

  it("signs the claim locally with the invite code inside the signed payload", async () => {
    const f = await claimServer();
    const result = await f.server.callTool({
      name: "tasks.claim",
      arguments: { id: ID, proof, inviteCode: "abcdefgh" },
    });
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    expect(f.executeV2).not.toHaveBeenCalled();
    expect(f.submit).toHaveBeenCalledOnce();
    const [id, input, call] = f.submit.mock.calls[0]! as unknown as [
      string,
      { signedPayload: Record<string, unknown>; signature: Hex },
      unknown,
    ];
    expect(id).toBe(ID);
    expect(call).toEqual({ idempotencyKey: ESCROW });
    expect(Object.keys(input).sort()).toEqual(["signature", "signedPayload"]);
    expect(input.signedPayload).toMatchObject({
      kind: "claim",
      inviteCode: "ABCDEFGH",
      proof,
      providerAddress: f.signer.address.toLowerCase(),
    });
    expect(f.signMessage).toHaveBeenCalledExactlyOnceWith({
      message: canonicalJson(input.signedPayload),
    });
    await expect(
      verifyMessage({
        address: f.signer.address,
        message: canonicalJson(input.signedPayload),
        signature: input.signature,
      }),
    ).resolves.toBe(true);
    expect(JSON.stringify(result)).not.toContain(PRIVATE_KEY.slice(2));
  });

  it("refuses a task that is not a pool before signing", async () => {
    const f = await claimServer("bounty");
    const result = await f.server.callTool({ name: "tasks.claim", arguments: { id: ID, proof } });
    expect(result.isError).toBe(true);
    expect(JSON.parse((result.content as Array<{ text: string }>)[0]!.text)).toMatchObject({
      code: "not_a_pool",
    });
    expect(f.signMessage).not.toHaveBeenCalled();
    expect(f.submit).not.toHaveBeenCalled();
  });

  it.each([undefined, "abcd1234-1234-4321-8123-123456789abc"])(
    "pays with claimant and optional claim %s",
    async (claim) => {
      const f = await claimServer();
      f.executeV2.mockResolvedValue({
        ok: true,
        orderId: ID,
        operation: { id: ESCROW, state: "confirmed" },
        lifecycle: { shape: "pool", state: "Open" },
        nextAction: { action: "none" },
      });
      const result = await f.server.callTool({
        name: "tasks.claim",
        arguments: { id: ID, action: "pay", claimant, ...(claim ? { claim } : {}) },
      });
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      expect(f.executeV2).toHaveBeenCalledWith(
        expect.objectContaining({
          id: ID,
          write: { action: "pay-claim", claimant, ...(claim ? { claim } : {}) },
        }),
      );
      expect(f.submit).not.toHaveBeenCalled();
    },
  );

  it.each([
    [{ proof, claim: ID }],
    [{ action: "pay", claimant, proof }],
    [{ action: "pay", claimant, inviteCode: "ABCDEFGH" }],
    [{ action: "pay" }],
    [{ claimant }],
    [{ proof, waitSeconds: 5 }],
    [{ inviteCode: "ABCDEFGH" }],
  ])("refuses the mixed or incomplete arguments %j", async (fields) => {
    const f = await claimServer();
    const result = await f.server.callTool({
      name: "tasks.claim",
      arguments: { id: ID, ...fields },
    });
    expect(result.isError).toBe(true);
    expect(JSON.parse((result.content as Array<{ text: string }>)[0]!.text)).toMatchObject({
      code: "invalid_input",
    });
    expect(f.executeV2).not.toHaveBeenCalled();
    expect(f.submit).not.toHaveBeenCalled();
    expect(f.signMessage).not.toHaveBeenCalled();
  });
});

describe("pool access tools", () => {
  const address = `0x${"ab".repeat(20)}`;
  const key = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

  it("reads the allowlist and replaces it with an explicitly empty list", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ addresses: [address] }))
      .mockResolvedValueOnce(Response.json({ addresses: [] }));
    const { server } = await watchServer({ now: () => new Date(NOW) }, fetch);
    const args = { id: ID, wallet: "main" };
    const read = await server.callTool({ name: "tasks.pool-allowlist", arguments: args });
    expect(read.isError).toBeUndefined();
    expect(read.structuredContent).toEqual({ addresses: [address] });
    const write = await server.callTool({
      name: "tasks.pool-allowlist",
      arguments: { ...args, addresses: [] },
    });
    expect(write.isError).toBeUndefined();
    expect(write.structuredContent).toEqual({ addresses: [] });
    expect(fetch.mock.calls.map(([, init]) => [init?.method, init?.body])).toEqual([
      ["GET", undefined],
      ["PUT", '{"addresses":[]}'],
    ]);
  });

  it("lists invites and creates a batch with a new UUID per invocation", async () => {
    const invites = [{ code: "BOARD234", remaining: 1 }];
    const nextKey = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const randomUUID = vi.fn().mockReturnValueOnce(key).mockReturnValueOnce(nextKey);
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ invites }))
      .mockResolvedValueOnce(Response.json({ codes: ["BOARD234"] }))
      .mockResolvedValueOnce(Response.json({ codes: ["ALPHA234"] }));
    const { server } = await watchServer({ now: () => new Date(NOW), randomUUID }, fetch);
    const name = "tasks.pool-invites";
    const read = await server.callTool({ name, arguments: { id: ID } });
    expect(read.isError).toBeUndefined();
    expect(read.structuredContent).toEqual({ invites });
    const args = { id: ID, count: 1 };
    const first = await server.callTool({ name, arguments: args });
    const second = await server.callTool({ name, arguments: args });
    expect(first.isError).toBeUndefined();
    expect(first.structuredContent).toEqual({ codes: ["BOARD234"], idempotencyKey: key });
    expect(second.isError).toBeUndefined();
    expect(second.structuredContent).toEqual({ codes: ["ALPHA234"], idempotencyKey: nextKey });
    expect(
      fetch.mock.calls.map(([, init]) => [
        init?.method,
        new Headers(init?.headers).get("Idempotency-Key"),
      ]),
    ).toEqual([
      ["GET", null],
      ["POST", key],
      ["POST", nextKey],
    ]);
  });

  it("rejects a private-key-shaped address with its position and format only", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const { server } = await watchServer({ now: () => new Date(NOW) }, fetch);
    const rejected = `0x${"12".repeat(32)}`;
    const result = await server.callTool({
      name: "tasks.pool-allowlist",
      arguments: { id: ID, addresses: [address, rejected] },
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain(rejected);
    const { code, message } = JSON.parse(result.content[0]!.text);
    expect(code).toBe("invalid_input");
    expect(JSON.parse(message)).toMatchObject([
      { path: ["addresses", 1], message: "Expected 0x followed by 40 hex digits." },
    ]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("replays an invite timeout with the reported arguments, body and key", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockRejectedValueOnce(new DOMException("Timed out", "TimeoutError"))
      .mockResolvedValueOnce(Response.json({ codes: ["BOARD234"] }));
    const randomUUID = vi.fn(() => key);
    const { server } = await watchServer({ now: () => new Date(NOW), randomUUID }, fetch);
    const name = "tasks.pool-invites";
    const first = await server.callTool({ name, arguments: { id: ID, count: 1 } });
    expect(first.isError).toBe(true);
    const error = JSON.parse(first.content[0]!.text);
    expect(error).toMatchObject({
      code: "timeout",
      idempotencyKey: key,
      retryArgs: { id: ID, wallet: "main", count: 1, idempotencyKey: key },
    });

    const replay = await server.callTool({ name, arguments: error.retryArgs });
    expect(replay.isError).toBeUndefined();
    expect(replay.structuredContent).toEqual({ codes: ["BOARD234"], idempotencyKey: key });
    expect(
      fetch.mock.calls.map(([, init]) => [
        init?.method,
        init?.body,
        new Headers(init?.headers).get("Idempotency-Key"),
      ]),
    ).toEqual([
      ["POST", '{"count":1}', key],
      ["POST", '{"count":1}', key],
    ]);
    expect(randomUUID).toHaveBeenCalledOnce();
  });

  it.each([{ idempotencyKey: key }, { count: 1, idempotencyKey: "bad-key" }])(
    "rejects an invite key without a count or a valid UUID",
    async (args) => {
      const fetch = vi.fn<typeof globalThis.fetch>();
      const { server } = await watchServer({ now: () => new Date(NOW) }, fetch);
      const result = await server.callTool({
        name: "tasks.pool-invites",
        arguments: { id: ID, ...args },
      });
      expect(result.isError).toBe(true);
      expect(JSON.parse(result.content[0]!.text)).toMatchObject({ code: "invalid_input" });
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it("returns pool_not_found with the owner sign-in guidance", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({ error: { code: "pool_not_found" } }, { status: 404 }),
    );
    const { server } = await watchServer({ now: () => new Date(NOW) }, fetch);
    const result = await server.callTool({ name: "tasks.pool-invites", arguments: { id: ID } });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]!.text)).toMatchObject({
      code: "pool_not_found",
      message: expect.stringMatching(
        /found for this wallet.*An agent link cannot manage.*owner's own sign-in or the website/u,
      ),
    });
  });
});

describe("tasks.share", () => {
  it("uses the selected wallet bearer and returns the server's visibility", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const request = new Request(input, init);
      expect(request.url).toBe(`${API_BASE}/v1/work-orders/${ID}`);
      expect(request.method).toBe("PATCH");
      expect(request.headers.get("Authorization")).toBe("Bearer main-token");
      expect(await request.text()).toBe('{"share":{"public":true}}');
      return Response.json({ share: { public: false } });
    });
    const { server } = await watchServer({ now: () => new Date(NOW) }, fetch);
    const result = await server.callTool({
      name: "tasks.share",
      arguments: { id: ID, public: true, wallet: "main" },
    });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toEqual({ share: { public: false } });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([
    {
      respond: () => new Response("Task not found", { status: 404 }),
      expected: {
        code: "task_not_found",
        message:
          "The task was not found for this wallet. An agent link cannot change a task's share setting yet. Use the owner's own sign-in or the website.",
      },
    },
    {
      respond: () =>
        Response.json(
          { error: { code: "share_on_child_order", parentOrderId: ESCROW } },
          { status: 409 },
        ),
      expected: {
        code: "share_on_child_order",
        message: `The share setting lives on the parent order ${ESCROW}. Run vapi task share ${ESCROW} --private.`,
        parentOrderId: ESCROW,
      },
    },
  ])("returns $expected.code and its hint", async ({ respond, expected }) => {
    const { server } = await watchServer({ now: () => new Date(NOW) }, async () => respond());
    const result = await server.callTool({
      name: "tasks.share",
      arguments: { id: ID, public: false },
    });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]!.text)).toEqual(expected);
  });
});

describe("tasks.hire", () => {
  const args = {
    offerId: ID,
    packageTier: "starter",
    brief: "Build a working contact page.",
    idempotencyKey: ESCROW,
  };
  it("returns an owner draft for the selected agent without funding", async () => {
    const url = API_BASE + "/orders/" + ESCROW;
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const request = new Request(input, init);
      expect(request.url).toBe(API_BASE + "/v1/work-orders");
      expect(request.headers.get("Authorization")).toBe("Bearer main-token");
      expect(request.headers.get("Idempotency-Key")).toBe(ESCROW);
      expect(await request.json()).toMatchObject({
        listingId: ID,
        packageTier: "starter",
        brief: args.brief,
      });
      return Response.json(
        { error: { code: "draft_saved" }, draftId: ESCROW, url },
        { status: 409 },
      );
    });
    const { server } = await watchServer({ now: () => new Date(NOW) }, fetchImpl);
    const result = await server.callTool({ name: "tasks.hire", arguments: args });
    expect(result.structuredContent).toEqual({
      action: "draft_saved",
      draftId: ESCROW,
      url,
      idempotencyKey: ESCROW,
      movesMoney: false,
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });
  it("keeps both the generated key and retry delay after a temporary refusal", async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json(
        { error: { code: "v2_writes_disabled" } },
        { status: 503, headers: { "Retry-After": "30" } },
      ),
    );
    const { server } = await watchServer(
      { now: () => new Date(NOW), randomUUID: () => ESCROW },
      fetchImpl,
    );
    const result = await server.callTool({
      name: "tasks.hire",
      arguments: { offerId: ID, packageTier: "starter", brief: args.brief },
    });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]!.text)).toMatchObject({
      code: "v2_writes_disabled",
      idempotencyKey: ESCROW,
      retryAfter: "30",
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });
  it("rejects an implicit payment or unrecognized tier without sending a request", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const { server } = await watchServer({}, fetchImpl);
    for (const change of [{ fund: true }, { packageTier: "unknown" }, { brief: "too short" }]) {
      const result = await server.callTool({
        name: "tasks.hire",
        arguments: { ...args, ...change },
      });
      expect(result.isError).toBe(true);
      expect(JSON.parse(result.content[0]!.text).code).toBe("invalid_input");
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
