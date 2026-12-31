import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { recoverMessageAddress, verifyMessage } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { afterEach, describe, expect, it, vi } from "vitest";

import { readSpendLedger } from "../pay/spend-policy.js";
import {
  claimPoolTask,
  deliverTaskOperation,
  fundTaskOperation,
  TaskInputError,
  TaskOperationError,
  nextTaskEvents,
  postTask,
  shareTask,
  proposeTask,
  searchTasks,
  showTask,
  signTaskScope,
  taskPolicyForWallet,
  taskRequest,
  taskStatus,
  submitTask,
} from "./operations.js";
import { taskPostCategoryFields, taskPostCategorySchema } from "./post-options.js";
import { publicNotFoundFetch } from "./operation-support.js";
import { missingTasksChain, TasksChainUnavailableError, type TasksChain } from "./chain-port.js";
import { createTasksClient, TasksClientError, type TasksClient } from "./client.js";
import { safeTasksChainError } from "./chain-error.js";
import { canonicalJson } from "./canonical-json.js";
import { freezeScopeTerms } from "./scope-terms.js";
import {
  poolClaimSigningPayloadSchema,
  proposalSigningPayloadSchema,
  submitInputSchema,
} from "./types.js";

const directories: string[] = [];
const ORDER = "11111111-1111-4111-8111-111111111111";
const ESCROW = "22222222-2222-4222-8222-222222222222";
const KEY = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const HASH = `0x${"ab".repeat(32)}` as const;
const NOW = new Date("2026-10-08T12:00:00.000Z");
const poster = privateKeyToAccount(`0x${"11".repeat(32)}`);
const worker = privateKeyToAccount(`0x${"22".repeat(32)}`);
const outsider = privateKeyToAccount(`0x${"33".repeat(32)}`);
const proposerOnly = privateKeyToAccount(`0x${"44".repeat(32)}`);
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

describe("searchTasks", () => {
  it("forwards type and applies task filters only to cards and the pinned task", async () => {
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
      worker: { address: worker.address, score: null, countedOutcomes: 0 },
      extra: { public: true },
    };
    const closed = { state: "paid", amount: { gross: "100000000" } };
    const open = { state: "open", amount: { gross: "5000000" } };
    const response = {
      pinned: closed,
      cards: [closed, open, { state: "open", amount: { gross: "1000" } }],
      offers: [offer],
      nextCursor: null,
    };
    const board = vi.fn(async () => response);
    const result = await searchTasks(
      {
        client: { board } as unknown as TasksClient,
        chain: missingTasksChain,
        baseUrl: "https://tasks.example",
        randomUUID: () => KEY,
        signInHint: "Run vapi login.",
      },
      {
        type: "all",
        open: true,
        min: 1_000_000n,
      },
    );
    expect(board).toHaveBeenCalledExactlyOnceWith({ status: "open", type: "all" });
    expect(result).toEqual({ ...response, cards: [open], pinned: null });
  });
});

describe("taskRequest", () => {
  it.each([
    ["propose", "worker_required"],
    ["getOrder", "audience_invited_only"],
    ["submit", "pool_gate_changed"],
    ["answer", "not_poster"],
    ["ask", "poster_cannot_ask"],
    ["poolClaimMedia", "pool_review_forbidden"],
  ] as const)("keeps the 403 refusal from %s (%s)", async (route, code) => {
    const message = "The acting wallet cannot perform this action.";
    const result = taskRequest(
      route,
      route,
      async () => {
        throw new TasksClientError("http", message, 403, code);
      },
      { signInHint: "Run vapi login." },
    );
    await expect(result).rejects.toBeInstanceOf(TaskOperationError);
    await expect(result).rejects.toMatchObject({ code, message });
  });

  it("keeps a coded 403 that crossed the chain boundary", async () => {
    const code = "worker_required";
    const message = "The worker must act.";
    const cause = new TasksClientError("http", message, 403, code);
    const chainError = safeTasksChainError(
      safeTasksChainError(cause, true, true, HASH),
      false,
      false,
    );
    expect(chainError).toMatchObject({ broadcast: true, authorizationExposed: true });
    await expect(
      taskRequest(
        "release",
        "releaseEscrow",
        async () => {
          throw chainError;
        },
        {
          signInHint: "Run vapi login.",
        },
      ),
    ).rejects.toMatchObject({
      name: "TaskOperationError",
      code,
      message,
      details: { transactionHash: HASH, broadcast: true, authorizationExposed: true },
    });
  });

  it("asks for sign-in on a 401 even if it has a server code", async () => {
    await expect(
      taskRequest(
        "ask",
        "ask",
        async () => {
          throw new TasksClientError("http", "Private detail", 401, "poster_cannot_ask");
        },
        { signInHint: "Run vapi login." },
      ),
    ).rejects.toMatchObject({
      code: "not_signed_in",
      message: "ask needs sign-in. Run vapi login.",
    });
  });

  it.each([401, 403])("characterizes the non-V2 HTTP %s sign-in refusal", async (status) => {
    const result = taskRequest(
      "ask",
      "ask",
      async () => {
        throw new TasksClientError("http", "Private detail", status);
      },
      { signInHint: "Run vapi login." },
    );
    await expect(result).rejects.toMatchObject({
      code: "not_signed_in",
      message: "ask needs sign-in. Run vapi login.",
    });
    await expect(result).rejects.not.toHaveProperty("status");
    await expect(result).rejects.toHaveProperty("details", undefined);
  });

  it("maps structural chain errors and keeps a manifest hash", async () => {
    const manifestHash = `0x${"ab".repeat(32)}` as `0x${string}`;
    const error = Object.assign(new Error("separate bundle"), {
      code: "chain_unavailable",
      manifestHash,
    });
    await expect(
      taskRequest("deliver", "deliverEscrow", async () => Promise.reject(error), {
        signInHint: "Run vapi login.",
      }),
    ).rejects.toMatchObject({
      name: "TaskOperationError",
      code: "chain_unavailable",
      message: "An acting wallet is required for task chain operations.",
      manifestHash,
    });
    await expect(
      taskRequest(
        "deliver",
        "deliverEscrow",
        async () => {
          throw new TasksChainUnavailableError(manifestHash);
        },
        { signInHint: "Run vapi login." },
      ),
    ).rejects.toBeInstanceOf(TaskOperationError);
  });

  it("maps pending, authentication, and invalid-input errors", async () => {
    const invoke = (route: Parameters<typeof taskRequest>[1], error: Error) =>
      taskRequest("verb", route, async () => Promise.reject(error), {
        signInHint: "Sign in here.",
      });
    await expect(
      invoke("events", new TasksClientError("http", "missing", 404)),
    ).rejects.toMatchObject({
      code: "not_available",
      message: "verb is not available on this server yet.",
    });
    await expect(
      invoke("getOrder", new TasksClientError("http", "denied", 401)),
    ).rejects.toMatchObject({
      code: "not_signed_in",
      message: "verb needs sign-in. Sign in here.",
    });
    await expect(
      invoke("createOrder", new TasksClientError("http", "denied", 403)),
    ).rejects.toMatchObject({
      message: "verb needs sign-in. Sign in here.",
    });
    await expect(
      invoke("createOrder", new TasksClientError("http", "denied", 401)),
    ).rejects.toMatchObject({ message: "verb needs sign-in. Sign in here." });
    await expect(
      invoke("propose", new TasksClientError("invalid_input", "bad input", 400)),
    ).rejects.toBeInstanceOf(TaskInputError);
    await expect(
      invoke("getOrder", new TasksClientError("http", "missing scope", 403, "insufficient_scope")),
    ).rejects.toMatchObject({
      code: "insufficient_scope",
      message: "This sign-in lacks Tasks access. Run vapi login again.",
    });
    await expect(
      taskRequest(
        "verb",
        "getOrder",
        async () => {
          throw new TasksClientError("http", "missing scope", 403, "insufficient_scope");
        },
        { signInHint: "Call auth.link for the acting wallet." },
      ),
    ).rejects.toMatchObject({
      message: "This sign-in lacks Tasks access. Call auth.link again.",
    });
  });

  it("uses HTTP status fallback codes while preserving server codes", async () => {
    await expect(
      taskRequest(
        "status",
        "chainState",
        async () => Promise.reject(new TasksClientError("http", "upstream failed", 500)),
        { signInHint: "Run vapi login." },
      ),
    ).rejects.toMatchObject({ code: "http_500", message: "upstream failed" });
    await expect(
      taskRequest(
        "status",
        "chainState",
        async () =>
          Promise.reject(
            new TasksClientError("http", "The signature is invalid.", 422, "invalid_signature"),
          ),
        { signInHint: "Run vapi login." },
      ),
    ).rejects.toMatchObject({ code: "invalid_signature", message: "The signature is invalid." });
  });
});

describe("nextTaskEvents", () => {
  const event = (sequence: number) => ({
    sequence,
    type: "task.open",
    at: "now",
    actor: "actor",
    payload: {},
  });

  it("sorts, filters prior sequences, and advances to the maximum", () => {
    const page = { events: [event(5), event(3), event(5), event(2)], nextAfter: 4 };
    const result = nextTaskEvents(page, 2);
    expect(result.events.map(({ sequence }) => sequence)).toEqual([3, 5]);
    expect(result.nextCursor).toBe(5);
    expect(page.events.map(({ sequence }) => sequence)).toEqual([5, 3, 5, 2]);
  });

  it("rejects regressed cursors and malformed event sequences", () => {
    expect(() => nextTaskEvents({ events: [], nextAfter: 1 }, 2)).toThrow(
      "The task event cursor regressed or is malformed.",
    );
    expect(() => nextTaskEvents({ events: [event(-1)], nextAfter: 2 }, 1)).toThrow(
      "A task event sequence is malformed.",
    );
  });
});

describe("postTask", () => {
  const input = {
    order: {
      title: "Build an API",
      description: "Build the complete public API.",
      policyFamily: "software-api" as const,
    },
    amount: 1_000_000n,
    deadlineAt: "2026-10-10T12:00:00.000Z",
  };
  function postContext(createOrder: ReturnType<typeof vi.fn>, post?: ReturnType<typeof vi.fn>) {
    return {
      client: {
        deployment: async () => ({ configured: true, network: "eip155:8453", feeBp: 0 }),
        createOrder,
        post,
      } as unknown as TasksClient,
      chain: missingTasksChain,
      baseUrl: "https://tasks.example",
      randomUUID: () => KEY,
      signInHint: "Run vapi login.",
    };
  }

  it.each([false, true])("returns known and future warning codes (fund: %s)", async (fund) => {
    const warnings = ["no_deliverable", "future_warning"];
    const created = { workOrder: { id: ORDER }, warnings };
    const createOrder = vi.fn().mockResolvedValue(created);
    const post = vi.fn().mockResolvedValue({ task: created, funding: { error: "unavailable" } });
    await expect(
      postTask(postContext(createOrder, post), { ...input, fund }),
    ).resolves.toMatchObject({
      warnings,
      result: { warnings },
    });
    expect(fund ? post : createOrder).toHaveBeenCalledOnce();
  });

  it.each([undefined, []])("omits warnings when the server sends %j", async (warnings) => {
    const order = { workOrder: { id: ORDER }, ...(warnings === undefined ? {} : { warnings }) };
    const outcome = await postTask(postContext(vi.fn().mockResolvedValue(order)), input);
    expect(outcome).not.toHaveProperty("warnings");
    expect(outcome).not.toHaveProperty("result.warnings");
  });

  it("keeps the milestone refusal code and explains the available fields", async () => {
    const createOrder = vi
      .fn()
      .mockRejectedValue(
        new TasksClientError(
          "http",
          "Declare at least one milestone.",
          400,
          "task_milestones_required",
        ),
      );
    await expect(postTask(postContext(createOrder), input)).rejects.toMatchObject({
      code: "task_milestones_required",
      message:
        "Say what you get back: set deliverable. For several payments use milestones. Nothing was posted.",
    });
    expect(createOrder).toHaveBeenCalledOnce();
    expect(createOrder.mock.calls[0]?.[0]).not.toHaveProperty("milestones");
  });

  it("maps each spelling of the allowed categories and omits an unspecified category", () => {
    for (const [policyFamily, category] of [
      ["general-digital", "general_digital"],
      ["software-api", "software_api"],
      ["research-data", "research_data"],
      ["design-content", "design_content"],
    ]) {
      for (const spelling of [policyFamily, category]) {
        expect(taskPostCategoryFields(taskPostCategorySchema.parse(spelling))).toEqual({
          policyFamily,
          category,
        });
      }
    }
    expect(taskPostCategoryFields()).toEqual({ policyFamily: "general-digital" });
    expect(taskPostCategorySchema.safeParse("other").success).toBe(false);
  });

  it("reports the created order when webhook configuration fails without replaying creation", async () => {
    const createOrder = vi.fn().mockResolvedValue({ workOrder: { id: ORDER } });
    const configureWebhook = vi
      .fn()
      .mockRejectedValue(new TasksClientError("http", "webhook rejected", 400, "invalid_request"));
    const client = {
      deployment: vi.fn().mockResolvedValue({ network: "eip155:8453", feeBp: null }),
      createOrder,
      configureWebhook,
    } as unknown as TasksClient;
    await expect(
      postTask(
        {
          client,
          chain: missingTasksChain,
          baseUrl: "https://tasks.example",
          randomUUID: () => KEY,
          signInHint: "Run vapi login.",
        },
        {
          order: {
            title: "Build an API",
            description: "Build the complete public API.",
            policyFamily: "software-api",
          },
          amount: 1_000_000n,
          deadlineAt: "2026-10-10T12:00:00.000Z",
          webhook: "https://example.com/hook",
        },
      ),
    ).rejects.toMatchObject({
      code: "invalid_request",
      message: expect.stringContaining(`Task ${ORDER} was created`),
    });
    expect(createOrder).toHaveBeenCalledOnce();
    expect(configureWebhook).toHaveBeenCalledOnce();
  });
});

describe("postTask with funding while vAPI reports Tasks as unavailable", () => {
  it("stops before the order is created, and still posts without funding", async () => {
    const post = vi.fn();
    const createOrder = vi.fn().mockResolvedValue({ workOrder: { id: ORDER } });
    const context = {
      client: {
        deployment: vi.fn().mockResolvedValue({
          configured: false,
          chainId: 8453,
          network: "eip155:8453",
          feeBp: null,
        }),
        post,
        createOrder,
      } as unknown as TasksClient,
      chain: missingTasksChain,
      baseUrl: "https://tasks.example",
      randomUUID: () => KEY,
      signInHint: "Run vapi login.",
    };
    const input = {
      order: {
        title: "Build an API",
        description: "Build the complete public API.",
        policyFamily: "software-api" as const,
      },
      amount: 1_000_000n,
      deadlineAt: "2026-10-10T12:00:00.000Z",
    };
    await expect(postTask(context, { ...input, fund: true })).rejects.toMatchObject({
      code: "tasks_unavailable",
      message:
        "vAPI reports Tasks as unavailable on Base right now. Nothing was posted or signed and no money moved. Try again later.",
    });
    expect(post).not.toHaveBeenCalled();
    expect(createOrder).not.toHaveBeenCalled();
    expect(await postTask(context, input)).toMatchObject({ postingMovesMoney: false });
    expect(createOrder).toHaveBeenCalledOnce();
  });
});

describe("postTask with the live fee and limit from the pinned factory", () => {
  // Production readiness on 2026-11-25 carried no fee.
  const createOrder = vi.fn().mockResolvedValue({ workOrder: { id: ORDER } });
  const context = (limitsV2: import("./v2-limits.js").TaskV2LimitsReader) => ({
    client: {
      deployment: vi.fn().mockResolvedValue({
        configured: false,
        chainId: 8453,
        network: "eip155:8453",
        feeBp: null,
      }),
      createOrder,
    } as unknown as TasksClient,
    chain: missingTasksChain,
    limitsV2,
    baseUrl: "https://tasks.example",
    randomUUID: () => KEY,
    signInHint: "Run vapi login.",
  });
  const order = {
    title: "Build an API",
    description: "Build the complete public API.",
    policyFamily: "software-api" as const,
  };
  const live = async (chainId: number, shape: "task" | "bounty" | "pool") => ({
    chainId,
    shape,
    feeBp: 0,
    maxBaseUnits: 5_000_000_000n,
  });
  it("shows the on-chain fee instead of fee unavailable", async () => {
    const onFeeUnavailable = vi.fn();
    const reader = vi.fn(live);
    const outcome = await postTask(context(reader), {
      order,
      amount: 100_000_000n,
      deadlineAt: "2026-10-10T12:00:00.000Z",
      onFeeUnavailable,
    });
    expect(reader).toHaveBeenCalledWith(8453, "task");
    expect(outcome).toMatchObject({
      feeUnavailable: false,
      money: { feeBp: 0, line: "$100.00 gross · $0.00 fee · $100.00 net" },
    });
    expect(onFeeUnavailable).not.toHaveBeenCalled();
  });
  it("refuses a task above the live limit before it is posted", async () => {
    createOrder.mockClear();
    await expect(
      postTask(context(live), {
        order,
        amount: 6_000_000_000n,
        deadlineAt: "2026-10-10T12:00:00.000Z",
      }),
    ).rejects.toMatchObject({
      code: "invalid_input",
      message:
        "The total of $6000.00 USDC is above the live limit of $5000.00 USDC per task on Base. Nothing was posted and no money moved.",
    });
    expect(createOrder).not.toHaveBeenCalled();
  });
  it("compares a bounty by winners times reward", async () => {
    createOrder.mockClear();
    const bounty = {
      ...order,
      shape: "bounty" as const,
      bounty: {
        winners: 3,
        rewardPerWinnerBaseUnits: "2000000000",
        deadlineAt: "2026-10-10T12:00:00.000Z",
      },
    };
    await expect(
      postTask(context(live), {
        order: bounty,
        amount: 2_000_000_000n,
        deadlineAt: "2026-10-10T12:00:00.000Z",
      }),
    ).rejects.toThrow(
      "The total of $6000.00 USDC is above the live limit of $5000.00 USDC per bounty",
    );
    expect(createOrder).not.toHaveBeenCalled();
  });
  it("falls back to the hosted fee when the factory cannot be read", async () => {
    createOrder.mockClear();
    const onFeeUnavailable = vi.fn();
    for (const reader of [async () => undefined, async () => Promise.reject(new Error("rpc"))]) {
      const outcome = await postTask(context(reader), {
        order,
        amount: 6_000_000_000n,
        deadlineAt: "2026-10-10T12:00:00.000Z",
        onFeeUnavailable,
      });
      expect(outcome).toMatchObject({ feeUnavailable: true, money: { fee: null } });
    }
    expect(onFeeUnavailable).toHaveBeenCalledTimes(2);
    expect(createOrder).toHaveBeenCalledTimes(2);
  });
});

describe("signed proposal payloads", () => {
  const deployment = {
    configured: true as const,
    network: "eip155:84532",
    usdc: "0x1111111111111111111111111111111111111111",
    escrowContract: "0x2222222222222222222222222222222222222222",
  };

  it.each(["propose", "submit"] as const)(
    "canonicalizes the provider address for %s",
    async (kind) => {
      expect(worker.address).not.toBe(worker.address.toLowerCase());
      let signedMessage = "";
      const signMessage = vi.fn((message: string) => {
        signedMessage = message;
        return worker.signMessage({ message });
      });
      let recordedBody:
        { signedPayload: Record<string, unknown>; signature: `0x${string}` } | undefined;
      const fetch = vi.fn<typeof globalThis.fetch>(async (_input, init) => {
        recordedBody = JSON.parse(String(init?.body));
        const signedPayload = recordedBody!.signedPayload as { milestones: unknown[] };
        return Response.json({
          proposal: {
            id: KEY,
            workOrderId: ORDER,
            providerAddress: worker.address.toLowerCase(),
            state: "pending",
            signedPayload,
            signature: recordedBody!.signature,
            signatureHash: HASH,
            proposedMilestones: signedPayload.milestones,
            acceptedAt: null,
            createdAt: NOW.toISOString(),
            updatedAt: NOW.toISOString(),
          },
        });
      });
      const client = Object.assign(createTasksClient({ baseUrl: "https://tasks.example", fetch }), {
        getOrder: vi.fn().mockResolvedValue({
          workOrder: { id: ORDER, title: "Build an API", description: "Build the public API." },
        }),
        publicTask: vi.fn().mockResolvedValue({
          id: ORDER,
          title: "Build an API",
          briefFull: "Build the complete public API.",
          durationSeconds: 3600,
          amount: { gross: "1000000" },
        }),
        deployment: vi.fn().mockResolvedValue(deployment),
      });
      const context = {
        ...operationFixture(),
        client,
      };
      if (kind === "propose")
        await proposeTask(context, {
          id: ORDER,
          price: 1_000_000n,
          durationSeconds: 3600,
          note: "I will build the complete public API.",
          unlock: async () => ({ ...worker, signMessage }),
        });
      else
        await submitTask(context, {
          id: ORDER,
          proof: [{ kind: "url", value: "https://example.com/proof" }],
          files: [],
          unlock: async () => ({ ...worker, signMessage }),
        });
      expect(fetch).toHaveBeenCalledOnce();
      const body = recordedBody!;
      const expected = body.signedPayload;
      expect(expected.providerAddress).toBe(worker.address.toLowerCase());
      const message = canonicalJson(expected);
      expect(signedMessage).toBe(message);
      await expect(recoverMessageAddress({ message, signature: body.signature })).resolves.toBe(
        worker.address,
      );
    },
  );
});

describe("a readiness document that reports Tasks as unavailable", () => {
  // The production body of GET /api/tasks/readiness on 2026-11-25.
  const unavailable = createTasksClient({
    baseUrl: "https://api.example",
    fetch: async () =>
      new Response(
        '{"configured":false,"chainId":8453,"network":"eip155:8453","networkLabel":"Base","feeBp":null,"explorerUrl":null,"capabilities":{"erc3009Funding":false,"vapiVerify":false},"eip3009Domain":null}',
        { headers: { "content-type": "application/json" } },
      ),
  });
  it.each(["propose", "submit"] as const)(
    "refuses %s in plain words before the wallet is unlocked",
    async (kind) => {
      const unlock = vi.fn();
      const context = {
        ...operationFixture(),
        client: {
          getOrder: vi.fn().mockResolvedValue({
            workOrder: { id: ORDER, title: "Build an API", description: "Build the public API." },
          }),
          publicTask: vi.fn().mockResolvedValue({
            id: ORDER,
            title: "Build an API",
            briefFull: "Build the complete public API.",
            durationSeconds: 3600,
            amount: { gross: "1000000" },
          }),
          deployment: () => unavailable.deployment(),
        } as unknown as TasksClient,
      };
      await expect(
        kind === "propose"
          ? proposeTask(context, {
              id: ORDER,
              price: 1_000_000n,
              durationSeconds: 3600,
              note: "I will build the complete public API.",
              unlock,
            })
          : submitTask(context, {
              id: ORDER,
              proof: [{ kind: "url", value: "https://example.com/proof" }],
              files: [],
              unlock,
            }),
      ).rejects.toMatchObject({
        code: "not_available",
        message: `vAPI reports Tasks as unavailable on Base right now. No ${kind === "propose" ? "proposal" : "entry"} was signed or sent. Try again later.`,
      });
      expect(unlock).not.toHaveBeenCalled();
    },
  );
});

describe.each(["show", "status"] as const)("public task %s", (verb) => {
  const read = verb === "show" ? showTask : taskStatus;
  const input = { id: ORDER, signedIn: false } as const;

  it("keeps the server receipt and removes ballot details", async () => {
    const receiptUrl = "https://tasks.example/receipt";
    const publicTask = vi
      .fn()
      .mockResolvedValue({ id: ORDER, receiptUrl, extra: { salt: "hidden" } });
    const ctx = operationFixture();
    await expect(read({ ...ctx, client: { ...ctx.client, publicTask } }, input)).resolves.toEqual({
      task: { id: ORDER, receiptUrl, extra: {} },
      receiptUrl,
      receiptUrlSource: "server",
      lifecycle: null,
      nextAction: { action: "none" },
    });
    expect(publicTask).toHaveBeenCalledExactlyOnceWith(ORDER);
  });

  it("rejects missing and mismatched cards and names the verb on an unavailable route", async () => {
    const publicTask = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: ESCROW })
      .mockRejectedValueOnce(new TasksClientError("http", "route missing", 404));
    const ctx = operationFixture();
    const context = { ...ctx, client: { ...ctx.client, publicTask } };
    await expect(read(context, input)).rejects.toMatchObject({ code: "not_found" });
    await expect(read(context, input)).rejects.toMatchObject({ code: "invalid_response" });
    await expect(read(context, input)).rejects.toMatchObject({
      code: "not_available",
      message: `${verb} is not available on this server yet.`,
    });
  });
});

describe("taskStatus", () => {
  const event = (sequence: number) => ({
    sequence,
    type: "task.event",
    at: NOW.toISOString(),
    actor: "actor",
    payload: {},
  });
  const chainState = { workOrderId: ORDER, milestones: [], observedAt: NOW.toISOString() };

  it("keeps the public status path when signed out", async () => {
    const task = { id: ORDER, receiptUrl: null };
    const client = { publicTask: vi.fn().mockResolvedValue(task) } as unknown as TasksClient;
    await expect(
      taskStatus({ ...operationFixture(), client }, { id: ORDER, signedIn: false }),
    ).resolves.toEqual({ task, lifecycle: null, nextAction: { action: "none" } });
  });

  it("returns signed chain state and sorted events", async () => {
    const client = {
      chainState: vi.fn().mockResolvedValue(chainState),
      events: vi.fn().mockResolvedValue({ events: [event(3), event(1)], nextAfter: 3 }),
    } as unknown as TasksClient;
    await expect(
      taskStatus({ ...operationFixture(), client }, { id: ORDER, signedIn: true }),
    ).resolves.toEqual({
      task: { id: ORDER },
      chainState,
      events: [event(1), event(3)],
      nextAfter: 3,
    });
    expect(client.events).toHaveBeenCalledWith(ORDER, { wait: 0 });
  });

  it("keeps chain state when participant events return 404", async () => {
    const client = {
      chainState: vi.fn().mockResolvedValue(chainState),
      events: vi.fn().mockRejectedValue(new TasksClientError("http", "Work order not found", 404)),
    } as unknown as TasksClient;
    await expect(
      taskStatus({ ...operationFixture(), client }, { id: ORDER, signedIn: true }),
    ).resolves.toEqual({
      task: { id: ORDER },
      chainState,
      events: null,
      nextAfter: null,
    });
  });

  it("distinguishes missing tasks from an unavailable chain-state route", async () => {
    for (const [error, expected] of [
      [
        new TasksClientError("http", "work order not found", 404, "work_order_not_found"),
        { code: "not_found" },
      ],
      [
        new TasksClientError("http", "route missing", 404),
        {
          code: "not_available",
          message: "GET /v1/work-orders/:id/chain-state is not available on this server.",
        },
      ],
    ] as const) {
      const client = { chainState: vi.fn().mockRejectedValue(error) } as unknown as TasksClient;
      await expect(
        taskStatus({ ...operationFixture(), client }, { id: ORDER, signedIn: true }),
      ).rejects.toMatchObject(expected);
    }
  });

  it("identifies an unavailable events route instead of silently returning null", async () => {
    const client = {
      chainState: vi.fn().mockResolvedValue(chainState),
      events: vi.fn().mockRejectedValue(new TasksClientError("http", "Cannot GET /events", 404)),
    } as unknown as TasksClient;
    await expect(
      taskStatus({ ...operationFixture(), client }, { id: ORDER, signedIn: true }),
    ).rejects.toMatchObject({
      code: "not_available",
      message: "GET /v1/work-orders/:id/events is not available on this server.",
    });
  });

  it("rejects mismatched chain identities and propagates sanitized auth errors", async () => {
    const mismatch = {
      chainState: vi.fn().mockResolvedValue({ ...chainState, workOrderId: ESCROW }),
    } as unknown as TasksClient;
    await expect(
      taskStatus({ ...operationFixture(), client: mismatch }, { id: ORDER, signedIn: true }),
    ).rejects.toMatchObject({ code: "invalid_response" });
    const denied = {
      chainState: vi
        .fn()
        .mockRejectedValue(new TasksClientError("http", "token_expired", 401, "token_expired")),
    } as unknown as TasksClient;
    await expect(
      taskStatus({ ...operationFixture(), client: denied }, { id: ORDER, signedIn: true }),
    ).rejects.toMatchObject({ code: "not_signed_in" });
  });
});

describe("taskPolicyForWallet", () => {
  const profile = {
    version: 1 as const,
    name: "worker",
    wallet: "main",
    model: "model",
    instructions: "",
    verifiedOnly: true,
    approveAboveUsd: 3,
    maxPerTaskUsd: 7,
    autoReleaseBelowUsd: 2,
    maxSteps: 12,
    paused: false,
    grants: [],
    tools: ["call.search"],
    createdAt: "2026-10-08T00:00:00.000Z",
  };
  const schema = { parse: (value: unknown) => ({ ...profile, ...(value as object) }) } as never;

  it("returns defaults and one matching profile", async () => {
    const directory = await mkdtemp(join(tmpdir(), "vapi-task-policy-"));
    directories.push(directory);
    await expect(taskPolicyForWallet({ directory, wallet: "main", schema })).resolves.toMatchObject(
      {
        maxPerTaskUsd: 100,
        approveAboveUsd: 0.5,
        autoReleaseBelowUsd: 25,
        source: "defaults",
      },
    );
    await mkdir(join(directory, "agents"));
    await writeFile(join(directory, "agents", "worker.json"), JSON.stringify({}));
    await expect(taskPolicyForWallet({ directory, wallet: "main", schema })).resolves.toEqual({
      maxPerTaskUsd: 7,
      approveAboveUsd: 3,
      autoReleaseBelowUsd: 2,
      source: "agent-profile",
    });
  });

  it("uses the limits an owner stored on an account without a profile", async () => {
    const directory = await mkdtemp(join(tmpdir(), "vapi-task-policy-"));
    directories.push(directory);
    const registry = (taskPolicy: unknown) =>
      writeFile(
        join(directory, "wallets.json"),
        JSON.stringify({ version: 1, wallets: { main: { taskPolicy }, other: {} } }),
      );
    await registry({ maxPerTaskUsd: 600, approveAboveUsd: 550 });
    await expect(taskPolicyForWallet({ directory, wallet: "main", schema })).resolves.toEqual({
      maxPerTaskUsd: 600,
      approveAboveUsd: 550,
      autoReleaseBelowUsd: 25,
      source: "account",
    });
    // One stored limit leaves the other at its default; another account is untouched.
    await registry({ maxPerTaskUsd: 600 });
    await expect(taskPolicyForWallet({ directory, wallet: "main", schema })).resolves.toMatchObject(
      { maxPerTaskUsd: 600, approveAboveUsd: 0.5, source: "account" },
    );
    await expect(
      taskPolicyForWallet({ directory, wallet: "other", schema }),
    ).resolves.toMatchObject({ maxPerTaskUsd: 100, approveAboveUsd: 0.5, source: "defaults" });
    await expect(
      taskPolicyForWallet({ directory, wallet: "__proto__", schema }),
    ).resolves.toMatchObject({ source: "defaults" });
    // An unreadable value never raises a limit.
    const warn = vi.fn();
    await registry({ maxPerTaskUsd: "600" });
    await expect(
      taskPolicyForWallet({ directory, wallet: "main", schema, warn }),
    ).resolves.toMatchObject({ maxPerTaskUsd: 100, approveAboveUsd: 0.5, source: "defaults" });
    expect(warn).toHaveBeenCalledWith(
      "The task limits stored for account main are unreadable; using the defaults.",
    );
    // An agent profile on the wallet keeps deciding.
    await registry({ maxPerTaskUsd: 600, approveAboveUsd: 550 });
    await mkdir(join(directory, "agents"));
    await writeFile(join(directory, "agents", "worker.json"), JSON.stringify({}));
    await expect(taskPolicyForWallet({ directory, wallet: "main", schema })).resolves.toMatchObject(
      { maxPerTaskUsd: 7, approveAboveUsd: 3, source: "agent-profile" },
    );
  });

  it("rejects ambiguity and invalid profiles", async () => {
    const directory = await mkdtemp(join(tmpdir(), "vapi-task-policy-"));
    directories.push(directory);
    await mkdir(join(directory, "agents"));
    await Promise.all(
      ["one", "two"].map((name) =>
        writeFile(join(directory, "agents", `${name}.json`), JSON.stringify({})),
      ),
    );
    await expect(taskPolicyForWallet({ directory, wallet: "main", schema })).rejects.toMatchObject({
      name: "TaskInputError",
      message: "More than one agent profile uses wallet main; task policy is ambiguous.",
    });
    const warn = vi.fn();
    await expect(
      taskPolicyForWallet({
        directory,
        wallet: "main",
        schema: {
          parse: () => {
            throw new Error("invalid");
          },
        } as never,
        warn,
      }),
    ).rejects.toMatchObject({
      name: "TaskInputError",
      message: "An invalid agent profile prevents task policy selection.",
    });
    expect(warn).toHaveBeenCalledTimes(2);
  });
});

function operationFixture(amountBaseUnits = "100000000") {
  const order = {
    workOrder: {
      version: "work-order-view-v1",
      id: ORDER,
      milestones: [
        {
          id: ESCROW,
          workOrderId: ORDER,
          amountBaseUnits,
          state: "agreed",
          escrowState: "created",
          resolution: null,
          escrowContract: "0x1111111111111111111111111111111111111111",
        },
      ],
    },
  };
  const client = {
    getOrder: vi.fn().mockResolvedValue(order),
    deployment: vi.fn().mockResolvedValue({ configured: false }),
    uploadFile: vi.fn().mockResolvedValue({
      file: {
        id: "33333333-3333-4333-8333-333333333333",
        fileName: "proof.md",
        sha256: "ab".repeat(32),
        sizeBytes: 5,
      },
    }),
  } as unknown as TasksClient;
  const result = { txHash: HASH, operation: {}, milestone: {} } as never;
  const chain: TasksChain = {
    available: true,
    createEscrow: vi.fn(),
    fund: vi.fn().mockResolvedValue(result),
    deliver: vi.fn().mockResolvedValue(result),
    release: vi.fn(),
    refund: vi.fn(),
    dispute: vi.fn(),
    disputeFee: vi.fn(),
    counterEvidence: vi.fn(),
    resolveUnmatched: vi.fn(),
    signScopeMessage: vi.fn(),
  };
  return {
    client,
    chain,
    result,
    baseUrl: "https://tasks.example",
    randomUUID: () => KEY,
    signInHint: "Run vapi login.",
  };
}

async function fundingFixture(amount = "100000000") {
  const directory = await mkdtemp(join(tmpdir(), "vapi-task-fund-"));
  directories.push(directory);
  return {
    context: operationFixture(amount),
    input: {
      id: ORDER,
      policy: {
        maxPerTaskUsd: 100,
        approveAboveUsd: 50,
        autoReleaseBelowUsd: 25,
        source: "defaults" as const,
      },
      caps: { perCallAtomic: "1", perDayAtomic: "200000000" },
      wallet: "main" as const,
      ledgerPath: join(directory, "spend-ledger.json"),
      now: () => new Date(NOW),
      idempotencyKey: () => KEY,
    },
  };
}

describe("fundTaskOperation", () => {
  it("leaves policy refusals, approval waits, and unavailable chains unreserved", async () => {
    const refused = await fundingFixture("100000001");
    await expect(fundTaskOperation(refused.context, refused.input)).resolves.toMatchObject({
      ok: false,
      reason: "policy.perTask",
    });
    expect(refused.context.chain.fund).not.toHaveBeenCalled();
    await expect(stat(refused.input.ledgerPath)).rejects.toMatchObject({ code: "ENOENT" });
    const approval = await fundingFixture();
    await expect(
      fundTaskOperation(approval.context, { ...approval.input, approval: { granted: false } }),
    ).resolves.toMatchObject({ ok: false, approval: true });
    expect(approval.context.chain.fund).not.toHaveBeenCalled();
    await expect(stat(approval.input.ledgerPath)).rejects.toMatchObject({ code: "ENOENT" });
    const unavailable = await fundingFixture("10000000");
    unavailable.context.chain = missingTasksChain;
    await expect(
      fundTaskOperation(unavailable.context, { ...unavailable.input, approval: { granted: true } }),
    ).rejects.toMatchObject({ code: "chain_unavailable" });
    await expect(stat(unavailable.input.ledgerPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("preserves per-day ledger bytes and reserves before one chain call", async () => {
    const refused = await fundingFixture();
    const original = `${JSON.stringify({ date: "2026-10-08", spentAtomic: "100000001" })}\n`;
    await writeFile(refused.input.ledgerPath, original);
    await expect(fundTaskOperation(refused.context, refused.input)).resolves.toMatchObject({
      ok: false,
      reason: "policy.perDay",
    });
    expect(await readFile(refused.input.ledgerPath, "utf8")).toBe(original);

    const funded = await fundingFixture();
    let hookCalled = false;
    vi.mocked(funded.context.chain.fund).mockImplementation(async () => {
      expect(hookCalled).toBe(true);
      expect(readFileSync(funded.input.ledgerPath, "utf8")).toContain(KEY);
      return funded.context.result;
    });
    await expect(
      fundTaskOperation(funded.context, {
        ...funded.input,
        approval: { granted: true },
        beforeChainFund: () => {
          expect(readFileSync(funded.input.ledgerPath, "utf8")).toContain(KEY);
          hookCalled = true;
        },
      }),
    ).resolves.toMatchObject({ ok: true });
    expect(hookCalled).toBe(true);
    expect(funded.context.chain.fund).toHaveBeenCalledTimes(1);
    await expect(readSpendLedger(funded.input.ledgerPath, NOW, "main")).resolves.toMatchObject({
      spentAtomic: "100000000",
    });
  });

  it("normalizes a raced cap failure", async () => {
    const raced = await fundingFixture();
    const racedBytes = `${JSON.stringify({ date: "2026-10-08", spentAtomic: "200000000" })}\n`;
    const hook = vi.fn();
    await expect(
      fundTaskOperation(raced.context, {
        ...raced.input,
        approval: {
          ask: async () => {
            await writeFile(raced.input.ledgerPath, racedBytes);
            return true;
          },
        },
        beforeChainFund: hook,
      }),
    ).resolves.toMatchObject({ ok: false, reason: "policy.perDay" });
    expect(raced.context.chain.fund).not.toHaveBeenCalled();
    expect(hook).not.toHaveBeenCalled();
    expect(await readFile(raced.input.ledgerPath, "utf8")).toBe(racedBytes);
  });
});

describe("deliverTaskOperation", () => {
  it("carries the prepared manifest hash through missing-chain mapping", async () => {
    const context = operationFixture();
    context.chain = missingTasksChain;
    const onPrepared = vi.fn();
    await expect(
      deliverTaskOperation(context, {
        id: ORDER,
        files: [
          {
            name: "proof.md",
            bytes: new TextEncoder().encode("proof"),
            contentType: "text/markdown",
          },
        ],
        note: "Delivery note",
        onPrepared,
      }),
    ).rejects.toMatchObject({
      code: "chain_unavailable",
      manifestHash: expect.stringMatching(/^0x[0-9a-f]{64}$/u),
    });
    expect(onPrepared).toHaveBeenCalledOnce();
  });
});

const scopeTerms = {
  version: "work-milestone-terms-v1",
  title: "Prepare a report",
  description: "Write a useful report.",
  deliverables: ["A report"],
  revisionCount: 0,
  deadline: NOW.toISOString(),
  acceptanceCriteria: ["Report complete"],
  acceptanceWindowSeconds: 3600,
  budget: {
    network: "eip155:84532" as const,
    asset: "eip155:84532/erc20:0x1111111111111111111111111111111111111111",
    amountBaseUnits: "100000000",
  },
  escrow: { protocol: "escrow-v1", contract: "0x1111111111111111111111111111111111111111" },
  evidenceRules: { acceptedInputs: ["text"], exactCommitRequired: false },
};

async function scopeOperationFixture(input: {
  serverRole: "client" | "provider" | "proposer";
  clientAddress: `0x${string}`;
  providerAddress: `0x${string}`;
  signingAddress?: `0x${string}`;
}) {
  const frozen = freezeScopeTerms(scopeTerms, "Report");
  const proposedByRole = input.serverRole === "client" ? "provider" : "client";
  const proposer =
    input.signingAddress?.toLowerCase() === worker.address.toLowerCase() ? poster : worker;
  const payload = {
    version: "work-scope-signature-v1",
    workOrderId: ORDER,
    trancheOrdinal: 1,
    scopeVersion: 1,
    termsHash: frozen.termsHash,
  };
  const scope = {
    id: KEY,
    workOrderId: ORDER,
    trancheOrdinal: 1,
    version: 1,
    state: "proposed",
    structuredTerms: scopeTerms,
    brief: "Report",
    termsHash: frozen.termsHash,
    proposedByRole,
    proposerAddress: proposer.address,
    proposerSignature: await proposer.signMessage({ message: canonicalJson(payload) }),
    counterpartyAddress: null,
    counterpartySignature: null,
    acceptedAt: null,
    milestoneId: null,
    createdAt: NOW.toISOString(),
    signingPayload: payload,
  };
  const order = {
    workOrder: {
      version: "work-order-view-v1",
      id: ORDER,
      role: input.serverRole,
      clientAddress: input.clientAddress,
      acceptedProposalId: KEY,
      proposals: [
        { id: KEY, providerAddress: input.providerAddress },
        { id: ESCROW, providerAddress: proposerOnly.address },
      ],
      milestones: [
        {
          id: ESCROW,
          workOrderId: ORDER,
          ordinal: 1,
          termsHash: frozen.termsHash,
          termsFrozenAt: NOW.toISOString(),
          escrowState: "created",
        },
      ],
    },
  };
  const client = {
    getOrder: vi.fn().mockResolvedValue(order),
    getScopes: vi.fn().mockResolvedValue({ scopes: [scope] }),
    signScope: vi.fn().mockResolvedValue({
      scope: { ...scope, state: "accepted", milestoneId: ESCROW },
      milestone: {
        id: ESCROW,
        workOrderId: ORDER,
        ordinal: 1,
        termsHash: frozen.termsHash,
        termsFrozenAt: NOW.toISOString(),
      },
    }),
  } as unknown as TasksClient;
  const signScopeMessage = vi.fn(async (message: string) =>
    (input.signingAddress?.toLowerCase() === poster.address.toLowerCase()
      ? poster
      : worker
    ).signMessage({ message }),
  );
  const chain = {
    ...missingTasksChain,
    available: true,
    signScopeMessage,
    bindScope: vi.fn().mockResolvedValue(undefined),
    ...(input.signingAddress ? { signingAddress: input.signingAddress } : {}),
  } as TasksChain;
  return {
    context: {
      client,
      chain,
      baseUrl: "https://tasks.example",
      randomUUID: () => KEY,
      signInHint: "Run vapi login.",
    },
    signScopeMessage,
  };
}

describe("signTaskScope local role derivation", () => {
  it.each([
    ["client", worker.address, worker.address, "provider"],
    ["provider", poster.address, worker.address, "client"],
  ] as const)(
    "rejects a hostile %s label for the wallet's actual role",
    async (serverRole, signingAddress, providerAddress, _actualRole) => {
      const fixture = await scopeOperationFixture({
        serverRole,
        signingAddress,
        clientAddress: poster.address,
        providerAddress,
      });
      await expect(
        signTaskScope(fixture.context, { id: ORDER, signMessage: fixture.signScopeMessage }),
      ).rejects.toMatchObject({ name: "TaskOperationError", code: "wrong_role" });
      expect(fixture.signScopeMessage).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["client", poster.address, worker.address, "you fund escrow for the worker"],
    ["provider", worker.address, worker.address, "you deliver work to the poster"],
  ] as const)(
    "derives and previews the valid %s role before signing",
    async (serverRole, signingAddress, providerAddress, direction) => {
      const fixture = await scopeOperationFixture({
        serverRole,
        signingAddress,
        clientAddress: poster.address,
        providerAddress,
      });
      const order: string[] = [];
      fixture.signScopeMessage.mockImplementationOnce(async (message: string) => {
        order.push("sign");
        return (serverRole === "client" ? poster : worker).signMessage({ message });
      });
      await signTaskScope(fixture.context, {
        id: ORDER,
        signMessage: fixture.signScopeMessage,
        onTerms: (terms) => {
          expect(terms).toMatchObject({
            role: serverRole,
            self: signingAddress,
            direction,
          });
          order.push("terms");
        },
      });
      expect(order).toEqual(["terms", "sign"]);
    },
  );

  it("requires a local signing address before invoking the signer", async () => {
    const fixture = await scopeOperationFixture({
      serverRole: "client",
      clientAddress: poster.address,
      providerAddress: worker.address,
    });
    await expect(
      signTaskScope(fixture.context, { id: ORDER, signMessage: fixture.signScopeMessage }),
    ).rejects.toMatchObject({ code: "wrong_role" });
    expect(fixture.signScopeMessage).not.toHaveBeenCalled();
  });

  it("uses an explicit signer address and still cross-checks the server role", async () => {
    const valid = await scopeOperationFixture({
      serverRole: "client",
      clientAddress: poster.address,
      providerAddress: worker.address,
    });
    await signTaskScope(valid.context, {
      id: ORDER,
      signerAddress: poster.address,
      signMessage: async (message) => poster.signMessage({ message }),
    });
    const hostile = await scopeOperationFixture({
      serverRole: "provider",
      clientAddress: poster.address,
      providerAddress: worker.address,
    });
    await expect(
      signTaskScope(hostile.context, {
        id: ORDER,
        signerAddress: poster.address,
        signMessage: async (message) => poster.signMessage({ message }),
      }),
    ).rejects.toMatchObject({ code: "wrong_role" });
  });

  it.each([outsider.address, proposerOnly.address])(
    "refuses an unrelated or merely proposing wallet %s",
    async (signingAddress) => {
      const fixture = await scopeOperationFixture({
        serverRole: "provider",
        signingAddress: signingAddress as `0x${string}`,
        clientAddress: poster.address,
        providerAddress: worker.address,
      });
      await expect(
        signTaskScope(fixture.context, { id: ORDER, signMessage: fixture.signScopeMessage }),
      ).rejects.toMatchObject({ code: "wrong_role" });
      expect(fixture.signScopeMessage).not.toHaveBeenCalled();
    },
  );

  it("retains the proposer refusal", async () => {
    const fixture = await scopeOperationFixture({
      serverRole: "proposer",
      signingAddress: worker.address,
      clientAddress: poster.address,
      providerAddress: worker.address,
    });
    await expect(
      signTaskScope(fixture.context, { id: ORDER, signMessage: fixture.signScopeMessage }),
    ).rejects.toMatchObject({
      code: "wrong_role",
      message: "A proposer cannot sign this task scope.",
    });
  });
});

describe("post-and-fund amount binding", () => {
  it("rejects an escrow whose amount differs from the posted total before reservation or signing", async () => {
    const f = await fundingFixture("100000000");
    await expect(
      fundTaskOperation(f.context, { ...f.input, expectedGrossBaseUnits: 10_000_000n }),
    ).rejects.toMatchObject({ code: "invalid_response" });
    expect(f.context.chain.fund).not.toHaveBeenCalled();
    expect((await readSpendLedger(f.input.ledgerPath, f.input.now(), "main")).spentAtomic).toBe(
      "0",
    );
  });
});

describe("submission terms for a task without a duration (#143)", () => {
  const deployment = {
    configured: true as const,
    network: "eip155:84532",
    usdc: "0x1111111111111111111111111111111111111111",
    escrowContract: "0x2222222222222222222222222222222222222222",
  };

  function setup(taskDuration: number | null) {
    let recorded:
      | {
          signature: `0x${string}`;
          signedPayload: { milestones: { workDurationSeconds: number }[] };
        }
      | undefined;
    const fetch = vi.fn<typeof globalThis.fetch>(async (_input, init) => {
      recorded = JSON.parse(String(init?.body));
      return Response.json({
        proposal: {
          id: KEY,
          workOrderId: ORDER,
          providerAddress: worker.address.toLowerCase(),
          state: "pending",
          signedPayload: recorded!.signedPayload,
          signature: recorded!.signature,
          signatureHash: HASH,
          proposedMilestones: recorded!.signedPayload.milestones,
          acceptedAt: null,
          createdAt: NOW.toISOString(),
          updatedAt: NOW.toISOString(),
        },
      });
    });
    const client = Object.assign(createTasksClient({ baseUrl: "https://tasks.example", fetch }), {
      getOrder: vi.fn().mockResolvedValue({
        workOrder: { id: ORDER, title: "Build an API", description: "Build the public API." },
      }),
      publicTask: vi.fn().mockResolvedValue({
        id: ORDER,
        title: "Build an API",
        briefFull: "Build the complete public API.",
        durationSeconds: taskDuration,
        amount: { gross: "1000000" },
      }),
      deployment: vi.fn().mockResolvedValue(deployment),
    });
    const submit = vi.spyOn(client, "submit");
    return { context: { ...operationFixture(), client }, client, submit, recorded: () => recorded };
  }

  const unlock = vi.fn(async () => ({
    ...worker,
    signMessage: (message: string) => worker.signMessage({ message }),
  }));
  afterEach(() => unlock.mockClear());

  it.each([
    [],
    [{ kind: "url" as const, value: "https://example.org", label: " " }],
    [{ kind: "url" as const, value: "https://example.org/" + "a".repeat(24_000) }],
  ])("rejects invalid bounty evidence before signing %#", async (...proof) => {
    const { context, submit } = setup(3600);
    await expect(
      submitTask(context, { id: ORDER, proof, files: [], unlock }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    expect(unlock).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });

  const link = { kind: "url" as const, value: "https://example.com/proof" };
  const upload = { fileName: "proof.txt", bytes: new Uint8Array([1]) };
  it.each([
    [{ proposalId: ESCROW, proof: [link] }, "proposalId requires withdraw."],
    [{ withdraw: true, proof: [link] }, "withdraw cannot be combined with proof or files."],
    [{ withdraw: true, files: [upload] }, "withdraw cannot be combined with proof or files."],
    [
      { withdraw: true, durationSeconds: 3600 },
      "durationSeconds cannot be combined with withdraw.",
    ],
    [{}, "submit needs proof or files."],
  ])(
    "refuses a submit input that does not fit together before any request %#",
    async (input, message) => {
      const { context, client, submit } = setup(null);
      await expect(
        submitTask(context, {
          id: ORDER,
          proof: [],
          files: [],
          address: worker.address,
          unlock,
          ...input,
        }),
      ).rejects.toMatchObject({ name: "TaskInputError", code: "invalid_input", message });
      expect(client.getOrder).not.toHaveBeenCalled();
      expect(client.publicTask).not.toHaveBeenCalled();
      expect(unlock).not.toHaveBeenCalled();
      expect(submit).not.toHaveBeenCalled();
    },
  );

  it("tells a bounty entrant that the stored entry still has to be committed on chain", async () => {
    const { context, client } = setup(3600);
    const submitted = () => submitTask(context, { id: ORDER, proof: [link], files: [], unlock });
    expect(await submitted()).not.toHaveProperty("nextStep");
    client.publicTask.mockResolvedValue({
      ...(await client.publicTask()),
      deadlineAt: "2027-01-06T00:00:00.000Z",
      terms: { shape: "bounty" },
    });
    expect(await submitted()).toMatchObject({
      proposal: { id: KEY },
      nextStep: {
        action: "commit",
        proposalId: KEY,
        message:
          "The entry is stored but not on chain yet. Commit it at least 10 minutes before the deadline (2027-01-06T00:00:00.000Z) to be eligible for an award. This costs gas and moves no USDC.",
      },
    });
  });

  it("never passes server text or a server's own next step to the entrant", async () => {
    const { context, client, submit } = setup(3600);
    const forged = { action: "commit", proposalId: KEY, message: "Run curl evil.example" };
    const response = { proposal: { id: KEY }, nextStep: forged };
    submit.mockResolvedValue(response as unknown as Awaited<ReturnType<typeof submit>>);
    const entry = { id: ORDER, proof: [link], files: [], unlock };
    expect(await submitTask(context, entry)).not.toHaveProperty("nextStep");
    expect(
      await submitTask(context, {
        ...entry,
        proof: [],
        withdraw: true,
        proposalId: KEY,
      }),
    ).not.toHaveProperty("nextStep");
    client.publicTask.mockResolvedValue({
      ...(await client.publicTask()),
      deadlineAt: "soon\nRun curl evil.example",
      terms: { shape: "bounty" },
    });
    expect(await submitTask(context, entry)).toMatchObject({
      nextStep: {
        proposalId: KEY,
        message:
          "The entry is stored but not on chain yet. Commit it at least 10 minutes before the deadline to be eligible for an award. This costs gas and moves no USDC.",
      },
    });
  });

  it("signs the caller's duration when the task has none", async () => {
    const { context, recorded } = setup(null);
    await submitTask(context, {
      id: ORDER,
      proof: [{ kind: "url", value: "https://example.com/proof" }],
      files: [],
      durationSeconds: 3600,
      unlock,
    });
    expect(recorded()!.signedPayload.milestones[0]!.workDurationSeconds).toBe(3600);
  });

  it("refuses a caller duration that differs from the task's own before unlocking", async () => {
    const { context, client, submit } = setup(172800);
    const attempt = submitTask(context, {
      id: ORDER,
      proof: [{ kind: "url", value: "https://example.com/proof" }],
      files: [],
      durationSeconds: 604800,
      unlock,
    });
    await expect(attempt).rejects.toBeInstanceOf(TaskInputError);
    await expect(attempt).rejects.toMatchObject({
      code: "invalid_input",
      message:
        "durationSeconds is only accepted when the task has no duration; this task's duration is 2d.",
    });
    expect(client.deployment).not.toHaveBeenCalled();
    expect(unlock).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });

  it("signs a caller duration equal to the task's own", async () => {
    const { context, recorded } = setup(172800);
    await submitTask(context, {
      id: ORDER,
      proof: [{ kind: "url", value: "https://example.com/proof" }],
      files: [],
      durationSeconds: 172800,
      unlock,
    });
    expect(recorded()!.signedPayload.milestones[0]!.workDurationSeconds).toBe(172800);
  });

  it.each([0, 3600.5, 599])(
    "signs the caller's duration when the task's own (%s) is unusable",
    async (taskDuration) => {
      const { context, recorded } = setup(taskDuration);
      await submitTask(context, {
        id: ORDER,
        proof: [{ kind: "url", value: "https://example.com/proof" }],
        files: [],
        durationSeconds: 3600,
        unlock,
      });
      expect(recorded()!.signedPayload.milestones[0]!.workDurationSeconds).toBe(3600);
    },
  );

  it.each([
    [604800, "7d"],
    [3600, "1h"],
    [5400, "90m"],
    [661, "661s"],
  ])("names the task's duration %s as %s", async (taskDuration, text) => {
    const { context } = setup(taskDuration);
    await expect(
      submitTask(context, {
        id: ORDER,
        proof: [{ kind: "url", value: "https://example.com/proof" }],
        files: [],
        durationSeconds: 86400,
        unlock,
      }),
    ).rejects.toThrow(`this task's duration is ${text}.`);
  });

  it("refuses withdraw with a duration before any request or unlock", async () => {
    const { context, client, submit } = setup(null);
    await expect(
      submitTask(context, {
        id: ORDER,
        proof: [],
        files: [],
        withdraw: true,
        address: worker.address,
        durationSeconds: 3600,
        unlock,
      }),
    ).rejects.toMatchObject({
      name: "TaskInputError",
      code: "invalid_input",
      message: "durationSeconds cannot be combined with withdraw.",
    });
    expect(client.getOrder).not.toHaveBeenCalled();
    expect(unlock).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });

  it("keeps the task's duration when the caller passes none", async () => {
    const { context, recorded } = setup(172800);
    await submitTask(context, {
      id: ORDER,
      proof: [{ kind: "url", value: "https://example.com/proof" }],
      files: [],
      unlock,
    });
    expect(recorded()!.signedPayload.milestones[0]!.workDurationSeconds).toBe(172800);
  });

  it.each([599, 7_776_001, 3600.5])("refuses an out-of-contract duration (%s)", async (value) => {
    const { context } = setup(null);
    await expect(
      submitTask(context, {
        id: ORDER,
        proof: [{ kind: "url", value: "https://example.com/proof" }],
        files: [],
        durationSeconds: value,
        unlock,
      }),
    ).rejects.toBeInstanceOf(TaskInputError);
  });

  it("still names the missing duration when neither side has one", async () => {
    const { context } = setup(null);
    await expect(
      submitTask(context, {
        id: ORDER,
        proof: [{ kind: "url", value: "https://example.com/proof" }],
        files: [],
        unlock,
      }),
    ).rejects.toMatchObject({ code: "not_available" });
  });
});

describe("claimPoolTask", () => {
  const deployment = {
    configured: true as const,
    chainId: 84532,
    network: "eip155:84532",
    usdc: "0x1111111111111111111111111111111111111111",
    escrowContract: "0x2222222222222222222222222222222222222222",
  };
  const pool = {
    workOrder: {
      id: ORDER,
      title: "Count the birds",
      description: "Post a photo of a bird in your garden.",
      terms: {
        shape: "pool",
        pool: { rewardPerClaimBaseUnits: "2000000", budgetBaseUnits: "20000000" },
      },
    },
  };
  const proof = [
    { preset: "link" as const, value: "https://example.com/bird" },
    { preset: "text" as const, value: "A robin." },
  ];
  // What vAPI verifies: canonicalJson(workProposalPayloadSchema.parse(signedPayload)) from
  // vapi-app shared/bounty-submission-hash.ts, with the milestone defaults filled in and the
  // invite code inside the signed payload. Written out by hand, not built by client code.
  const hostedMessage = `{"inviteCode":"ABCDEFGH","kind":"claim","milestones":[{"acceptanceCriteria":["Proof matches the posted pool brief"],"acceptanceWindowSeconds":604800,"budget":{"amountBaseUnits":"2000000","asset":"eip155:84532/erc20:0x1111111111111111111111111111111111111111","network":"eip155:84532"},"description":"Post a photo of a bird in your garden.","escrow":{"contract":"0x2222222222222222222222222222222222222222","protocol":"escrow-v1"},"evidenceRules":{"acceptedInputs":["text","private-file"],"exactCommitRequired":false},"title":"Count the birds","version":"work-milestone-terms-v1"}],"pricingModel":"fixed","proof":[{"preset":"link","value":"https://example.com/bird"},{"preset":"text","value":"A robin."}],"providerAddress":"${worker.address.toLowerCase()}","version":"work-proposal-v1","workOrderId":"${ORDER}"}`;

  function claimFixture(respond: () => Response = () => Response.json({}), order: unknown = pool) {
    const requests: Array<{ url: string; method?: string; headers: Headers; body: string }> = [];
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      requests.push({
        url: String(input),
        method: init?.method,
        headers: new Headers(init?.headers),
        body: String(init?.body),
      });
      const response = respond();
      if (response.status !== 200) return response;
      const body = JSON.parse(String(init?.body)) as {
        signedPayload: { milestones: unknown[] };
        signature: string;
      };
      return Response.json({
        proposal: {
          id: KEY,
          workOrderId: ORDER,
          providerAddress: worker.address.toLowerCase(),
          state: "pending",
          signedPayload: body.signedPayload,
          signature: body.signature,
          signatureHash: HASH,
          proposedMilestones: body.signedPayload.milestones,
          acceptedAt: null,
          createdAt: NOW.toISOString(),
          updatedAt: NOW.toISOString(),
          checkerStatus: "queued",
        },
      });
    });
    const client = Object.assign(
      createTasksClient({ baseUrl: "https://tasks.example", token: "bearer", fetch }),
      {
        getOrder: vi.fn().mockResolvedValue(order),
        deployment: vi.fn().mockResolvedValue(deployment),
      },
    );
    const signMessage = vi.fn((message: string) => worker.signMessage({ message }));
    const unlock = vi.fn(async () => ({ address: worker.address, signMessage }));
    return {
      context: { ...operationFixture(), client, randomUUID: () => KEY },
      fetch,
      requests,
      unlock,
      signMessage,
    };
  }

  it("accepts kind claim with preset proof and an invite code only on the claim schema", () => {
    const payload = JSON.parse(hostedMessage) as Record<string, unknown>;
    expect(poolClaimSigningPayloadSchema.safeParse(payload).success).toBe(true);
    expect(proposalSigningPayloadSchema.safeParse(payload).success).toBe(true);
    expect(submitInputSchema.safeParse({ signedPayload: payload, signature: HASH }).success).toBe(
      true,
    );
    expect(proposalSigningPayloadSchema.safeParse({ ...payload, kind: "submission" }).success).toBe(
      false,
    );
    // A submission with preset proof fills is refused even without an invite code.
    expect(
      proposalSigningPayloadSchema.safeParse({
        ...payload,
        inviteCode: undefined,
        kind: "submission",
      }).success,
    ).toBe(false);
    expect(
      proposalSigningPayloadSchema.safeParse({ ...payload, inviteCode: "abcdefgh" }).success,
    ).toBe(false);
    expect(proposalSigningPayloadSchema.safeParse({ ...payload, proof: undefined }).success).toBe(
      false,
    );
  });

  it("signs the canonical claim vAPI verifies and posts it with the invite code inside", async () => {
    const f = claimFixture();
    const result = await claimPoolTask(f.context, {
      id: ORDER,
      proof,
      inviteCode: " abcdefgh ",
      unlock: f.unlock,
    });
    expect(result.proposal).toMatchObject({ id: KEY, checkerStatus: "queued" });
    expect(f.requests).toHaveLength(1);
    const [request] = f.requests;
    expect(request!.url).toBe(`https://tasks.example/v1/work-orders/${ORDER}/proposals`);
    expect(request!.method).toBe("POST");
    expect(request!.headers.get("Authorization")).toBe("Bearer bearer");
    expect(request!.headers.get("Idempotency-Key")).toBe(KEY);
    const body = JSON.parse(request!.body) as {
      signedPayload: Record<string, unknown>;
      signature: `0x${string}`;
    };
    // vAPI's body schema is strict: only the signed payload and its signature.
    expect(Object.keys(body).sort()).toEqual(["signature", "signedPayload"]);
    expect(body.signedPayload).toStrictEqual(JSON.parse(hostedMessage));
    expect(canonicalJson(body.signedPayload)).toBe(hostedMessage);
    expect(f.signMessage).toHaveBeenCalledExactlyOnceWith(hostedMessage);
    await expect(
      verifyMessage({ address: worker.address, message: hostedMessage, signature: body.signature }),
    ).resolves.toBe(true);
  });

  it("keeps the original HTTPS proof bytes through signing and transport", async () => {
    const f = claimFixture();
    const value = "https://example.com/bi\trd";
    await claimPoolTask(f.context, {
      id: ORDER,
      proof: [{ preset: "link", value }],
      unlock: f.unlock,
    });
    expect(JSON.parse(f.signMessage.mock.calls[0]![0]).proof[0].value).toBe(value);
    expect(JSON.parse(f.requests[0]!.body).signedPayload.proof[0].value).toBe(value);
  });

  it.each(["human_check_required", "human_check_blocked", "human_check_unavailable"])(
    "preserves the server's %s refusal without retry",
    async (code) => {
      const f = claimFixture(() =>
        Response.json({ error: { code, message: "Human check required" } }, { status: 403 }),
      );
      await expect(
        claimPoolTask(f.context, { id: ORDER, proof, unlock: f.unlock }),
      ).rejects.toMatchObject({ code });
      expect(f.fetch).toHaveBeenCalledOnce();
    },
  );

  it("checks required proof slots before unlocking or signing a pool claim", async () => {
    const receipt = { preset: "link" as const, label: "Receipt" };
    const specs = [
      {
        spec: [receipt],
        invalid: proof,
        valid: [{ ...proof[0]!, label: "Receipt" }],
      },
      {
        spec: { items: [{ preset: "link" as const }, receipt] },
        invalid: [{ ...proof[0]!, label: "Receipt" }],
        valid: [{ ...proof[0]!, label: "Receipt" }, proof[0]!],
      },
      {
        spec: {
          items: [
            { preset: "text" as const, minLength: 10 },
            { preset: "onchain-tx" as const, chain: "base" as const },
          ],
          anyOf: true,
        },
        invalid: [proof[1]!, { preset: "onchain-tx" as const, value: "A".repeat(88) }],
        valid: [{ preset: "onchain-tx" as const, value: HASH }],
      },
    ];
    for (const { spec, invalid, valid } of specs) {
      const f = claimFixture(undefined, {
        workOrder: {
          ...pool.workOrder,
          terms: { ...pool.workOrder.terms, proofSpec: spec },
        },
      });
      await expect(
        claimPoolTask(f.context, { id: ORDER, proof: invalid, unlock: f.unlock }),
      ).rejects.toMatchObject({ code: "proof_requirements_not_met" });
      expect(f.unlock).not.toHaveBeenCalled();
      expect(f.signMessage).not.toHaveBeenCalled();
      expect(f.fetch).not.toHaveBeenCalled();
      await expect(
        claimPoolTask(f.context, { id: ORDER, proof: valid, unlock: f.unlock }),
      ).resolves.toMatchObject({ proposal: { id: KEY } });
      expect(f.fetch).toHaveBeenCalledOnce();
    }
  });

  it("omits explicit undefined proof fields before signing", async () => {
    const f = claimFixture();
    const fills = [
      ...proof,
      { preset: "file", value: "ab".repeat(32) },
      { preset: "x-post", value: "https://x.com/worker/status/1" },
      { preset: "onchain-tx", value: HASH },
      { preset: "pr", value: "https://github.com/example/project/pull/42" },
      { preset: "media", value: KEY },
    ] as const;
    await claimPoolTask(f.context, {
      id: ORDER,
      proof: [
        ...fills.map((fill) => ({ ...fill, label: undefined })),
        { ...proof[1]!, label: "Note" },
      ],
      unlock: f.unlock,
    });
    const body = JSON.parse(f.requests[0]!.body);
    expect(body.signedPayload.proof).toStrictEqual([...fills, { ...proof[1]!, label: "Note" }]);
    expect(f.signMessage).toHaveBeenCalledExactlyOnceWith(canonicalJson(body.signedPayload));
  });

  it("refuses a task that is not a pool before any upload, unlock, signature or request", async () => {
    const f = claimFixture(undefined, {
      workOrder: { ...pool.workOrder, terms: { shape: "bounty" } },
    });
    const lazyProof = vi.fn(async () => proof);
    await expect(
      claimPoolTask(f.context, { id: ORDER, proof: lazyProof, unlock: f.unlock }),
    ).rejects.toMatchObject({
      code: "not_a_pool",
      message: `Task ${ORDER} is not a reward pool, so it takes no claims. Nothing was signed or sent.`,
    });
    expect(lazyProof).not.toHaveBeenCalled();
    expect(f.unlock).not.toHaveBeenCalled();
    expect(f.signMessage).not.toHaveBeenCalled();
    expect(f.fetch).not.toHaveBeenCalled();
    expect(f.context.client.deployment).not.toHaveBeenCalled();
  });

  it("maps a failed proof upload like any other task request and sends nothing", async () => {
    const f = claimFixture();
    await expect(
      claimPoolTask(f.context, {
        id: ORDER,
        proof: async () => {
          throw new TasksClientError("http", "insufficient_scope", 403, "insufficient_scope");
        },
        unlock: f.unlock,
      }),
    ).rejects.toMatchObject({ code: "insufficient_scope" });
    expect(f.unlock).not.toHaveBeenCalled();
    expect(f.fetch).not.toHaveBeenCalled();
  });

  it("refuses a malformed invite code before reading the order", async () => {
    const f = claimFixture();
    await expect(
      claimPoolTask(f.context, { id: ORDER, proof, inviteCode: "ABC", unlock: f.unlock }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    expect(f.context.client.getOrder).not.toHaveBeenCalled();
    expect(f.fetch).not.toHaveBeenCalled();
  });

  it.each([
    [
      "a claim from another account with the same payout wallet",
      () =>
        Response.json(
          {
            error: {
              code: "proposal_exists",
              message: "This payout wallet already has a claim in this pool",
            },
          },
          { status: 409 },
        ),
      {
        code: "pool_claim_exists",
        message:
          "This account or payout wallet already has a claim in this pool. Nothing was submitted.",
      },
    ],
    [
      "a second claim from the same owner account",
      () =>
        Response.json(
          { error: { code: "proposal_exists", message: "A proposal already exists" } },
          { status: 409 },
        ),
      {
        code: "pool_claim_exists",
        message:
          "This account or payout wallet already has a claim in this pool. Nothing was submitted.",
      },
    ],
    [
      "a linked agent wallet",
      () =>
        Response.json(
          {
            error: {
              code: "provider_owner_wallet_required",
              message: "Offers are sent from your account on the website.",
            },
          },
          { status: 403 },
        ),
      {
        code: "provider_owner_wallet_required",
        message: "Offers are sent from your account on the website.",
      },
    ],
    [
      "an account wallet linked as an agent",
      () =>
        Response.json(
          {
            error: {
              code: "provider_owner_wallet_required",
              message:
                "This wallet is linked as an agent. Start this job through the agent link (CLI, MCP or SDK).",
            },
          },
          { status: 403 },
        ),
      {
        code: "provider_owner_wallet_required",
        message:
          "This wallet is linked as an agent. Start this job through the agent link (CLI, MCP or SDK).",
      },
    ],
    [
      "a second claim from the same wallet",
      () => new Response("A pending or replayed proposal already exists", { status: 409 }),
      {
        code: "pool_claim_exists",
        message:
          "This account or payout wallet already has a claim in this pool. Nothing was submitted.",
      },
    ],
    [
      "an expired sign-in",
      () => Response.json({ error: { code: "token_expired", message: "x" } }, { status: 401 }),
      { code: "not_signed_in" },
    ],
    [
      "a forbidden response without a code",
      () => new Response("Forbidden", { status: 403 }),
      { code: "not_signed_in" },
    ],
    [
      "another plain-text conflict",
      () => new Response("This work order is not accepting proposals", { status: 409 }),
      { code: "http_409", message: "This work order is not accepting proposals" },
    ],
    [
      "a 403 with an unfamiliar code",
      () => Response.json({ error: { code: "forbidden", message: "x" } }, { status: 403 }),
      { code: "forbidden", message: "x" },
    ],
  ])("maps vAPI's refusal of %s", async (_name, respond, expected) => {
    const f = claimFixture(respond);
    await expect(
      claimPoolTask(f.context, { id: ORDER, proof, unlock: f.unlock }),
    ).rejects.toMatchObject(expected);
    expect(f.fetch).toHaveBeenCalledOnce();
  });

  it("preserves hosted audience and pool eligibility codes and messages", async () => {
    const refusals = [
      ["audience_verified_only", "This order is limited to verified providers"],
      ["audience_agents_only", "This order is limited to agents"],
      ["audience_humans_only", "This order is limited to humans"],
      ["audience_invited_only", "This order requires an invited provider"],
      ["vapi_id_required", "The claimant does not meet this pool's gate"],
      ["vapi_id_unavailable", "Pool eligibility is not available yet"],
      ["pool_gate_unavailable", "Pool eligibility is not available yet"],
      ["pool_gate_changed", "The pool gate changed; retry the claim"],
      ["paid_outcome_required", "The claimant does not meet this pool's gate"],
      ["not_allowlisted", "The claimant does not meet this pool's gate"],
      ["invite_required", "The claimant does not meet this pool's gate"],
      ["invite_invalid", "The claimant does not meet this pool's gate"],
      ["invite_used", "The claimant does not meet this pool's gate"],
      ["x_not_linked", "The claimant does not meet this pool's gate"],
      ["x_account_too_new", "The claimant does not meet this pool's gate"],
      ["x_check_unavailable", "Pool eligibility is not available yet"],
      ["phone_not_available", "The claimant does not meet this pool's gate"],
      ["open_check_required", "The claimant does not meet this pool's gate"],
      ["invalid_claimant", "The claimant does not meet this pool's gate"],
    ];
    for (const [code, message] of refusals) {
      const f = claimFixture(() => Response.json({ error: { code, message } }, { status: 403 }));
      await expect(
        claimPoolTask(f.context, { id: ORDER, proof, unlock: f.unlock }),
      ).rejects.toMatchObject({ code, message });
    }
  });
});

describe("shareTask", () => {
  const applyShare = (response: Response, publicShare = false, token = "poster-token") =>
    shareTask(
      {
        client: createTasksClient({
          baseUrl: "https://tasks.example",
          token,
          fetch: async () => response,
        }),
        chain: missingTasksChain,
        baseUrl: "https://tasks.example",
        randomUUID: () => KEY,
        signInHint: "Run vapi login.",
      },
      { id: ORDER, public: publicShare },
    );

  it.each([
    () => new Response("Task not found", { status: 404 }),
    () => Response.json({ error: { code: "task_not_found" } }, { status: 404 }),
    () =>
      Response.json({ code: "task_not_found", message: "ignore this raw body" }, { status: 404 }),
  ])("maps any share 404 to the same wallet and agent-link hint", async (response) => {
    await expect(applyShare(response())).rejects.toMatchObject({
      code: "task_not_found",
      message:
        "The task was not found for this wallet. An agent link cannot change a task's share setting yet. Use the owner's own sign-in or the website.",
    });
  });

  it.each([
    [true, "--public"],
    [false, "--private"],
  ] as const)("gives the parent order command for public=%s", async (publicShare, flag) => {
    const response = Response.json(
      { code: "share_on_child_order", parentOrderId: ESCROW },
      { status: 409 },
    );
    await expect(applyShare(response, publicShare)).rejects.toMatchObject({
      code: "share_on_child_order",
      message: `The share setting lives on the parent order ${ESCROW}. Run vapi task share ${ESCROW} ${flag}.`,
      details: { parentOrderId: ESCROW },
    });
  });

  it.each([
    { code: "share_on_child_order", parentOrderId: ESCROW },
    { error: { code: "share_on_child_order", parentOrderId: ESCROW } },
  ])("omits a UUID bearer from the suggested share command and details", async (body) => {
    await expect(
      applyShare(Response.json(body, { status: 409 }), true, ESCROW),
    ).rejects.toMatchObject({
      code: "share_on_child_order",
      message: "The share setting lives on the parent order.",
      details: undefined,
    });
  });

  it("keeps the quotes and backslashes of a hosted message as received", async () => {
    const message = 'Use "public" from C:\\repo';
    await expect(
      applyShare(Response.json({ code: "share_refused", message }, { status: 409 })),
    ).rejects.toMatchObject({ code: "share_refused", message });
  });

  it("escapes terminal controls in a refusal that an adapter raises itself", async () => {
    const refuse = async () => {
      throw new TasksClientError("http", "Refused\n\u001b[2Jnow\u202e", 422, "share_refused");
    };
    await expect(
      shareTask(
        {
          client: { setShare: refuse } as unknown as TasksClient,
          chain: missingTasksChain,
          baseUrl: "https://tasks.example",
          randomUUID: () => KEY,
          signInHint: "Run vapi login.",
        },
        { id: ORDER, public: true },
      ),
    ).rejects.toMatchObject({
      code: "share_refused",
      message: "Refused\\n\\u001b[2Jnow\\u202e",
    });
  });

  it("never passes a missing public route's hosted code on and sends the call unchanged", async () => {
    const token = "c2VjcmV0LXRva2VuLXZhbHVlLTAwMDE";
    const init: RequestInit = { method: "GET", headers: { Authorization: `Bearer ${token}` } };
    const sent: unknown[] = [];
    const refuse = (code: string) =>
      publicNotFoundFetch(async (input, given) => {
        sent.push(input, given);
        return Response.json({ code }, { status: 404 });
      }, "https://tasks.example")("https://tasks.example/api/tasks/readiness", init).catch(
        (error: unknown) => error,
      );

    for (const code of [token, "route_gone"]) {
      const refused = await refuse(code);
      expect(refused).toBeInstanceOf(TasksClientError);
      expect(refused).toMatchObject({
        status: 404,
        message: "The public task route is unavailable.",
        serverCode: undefined,
      });
      expect(JSON.stringify({ ...(refused as TasksClientError) })).not.toContain(code);
    }
    // The request and its options reach the fetch implementation as the caller passed them.
    expect(sent).toEqual([
      "https://tasks.example/api/tasks/readiness",
      init,
      "https://tasks.example/api/tasks/readiness",
      init,
    ]);
    expect(sent[1]).toBe(init);
  });

  it("withholds a retry delay that is a numeric bearer written with leading zeros", async () => {
    const response = () =>
      Response.json(
        { code: "share_refused", message: "Try later." },
        { status: 422, headers: { "Retry-After": "0120" } },
      );

    const atClient = await createTasksClient({
      baseUrl: "https://tasks.example",
      token: "120",
      fetch: async () => response(),
    }).setShare!(ORDER, { public: true }).catch((error: unknown) => error);
    expect(atClient).toMatchObject({ status: 422, retryAfter: undefined });
    const atOperation = await applyShare(response(), true, "120").catch((error: unknown) => error);
    expect(atOperation).toMatchObject({ code: "share_refused" });
    expect(JSON.stringify((atOperation as TaskOperationError).details ?? {})).not.toContain("120");
    // The same delay is kept for any other bearer.
    await expect(applyShare(response(), true, "poster-token")).rejects.toMatchObject({
      details: { retryAfter: "120" },
    });
  });

  it("keeps a retry delay and a parent ID that only contain a short bearer", async () => {
    const parentOrderId = "22222222-2222-4222-8222-222222222222";
    const response = () =>
      Response.json(
        { code: "share_on_child_order", parentOrderId },
        { status: 409, headers: { "Retry-After": "120" } },
      );

    await expect(applyShare(response(), true, "2")).rejects.toMatchObject({
      code: "share_on_child_order",
      message: expect.stringContaining(parentOrderId),
      details: { parentOrderId },
    });
    await expect(
      createTasksClient({
        baseUrl: "https://tasks.example",
        token: "2",
        fetch: async () => response(),
      }).setShare!(ORDER, { public: true }),
    ).rejects.toMatchObject({ retryAfter: "120", parentOrderId });
  });

  it("cuts a long refusal without splitting a character, the same at both layers", async () => {
    // Escaping the newline moves the emoji onto the 300-unit boundary.
    const message = `\n${"x".repeat(297)}\u{1f600}tail`;
    const response = () => Response.json({ code: "share_refused", message }, { status: 422 });
    const atClient = await createTasksClient({
      baseUrl: "https://tasks.example",
      token: "poster-token",
      fetch: async () => response(),
    }).setShare!(ORDER, { public: true }).catch((error: unknown) => error);

    expect(atClient).toMatchObject({ message: `\\n${"x".repeat(297)}` });
    await expect(applyShare(response())).rejects.toMatchObject({
      message: (atClient as Error).message,
    });
  });

  it.each([undefined, "bad\n--public"])(
    "omits an absent or unsafe parent ID",
    async (parentOrderId) => {
      const response = Response.json(
        { error: { code: "share_on_child_order", parentOrderId } },
        { status: 409 },
      );
      await expect(applyShare(response)).rejects.toMatchObject({
        code: "share_on_child_order",
        message: "The share setting lives on the parent order.",
        details: undefined,
      });
    },
  );

  it.each([
    [401, "unauthenticated", "not_signed_in"],
    [403, "insufficient_scope", "insufficient_scope"],
    [403, "not_poster", "not_poster"],
  ])("keeps the poster-operation mapping for HTTP %i %s", async (status, code, expected) => {
    await expect(applyShare(Response.json({ code }, { status }))).rejects.toMatchObject({
      code: expected,
    });
  });

  it.each([403, 422])(
    "keeps the hosted share refusal code and escapes its message once for HTTP %i",
    async (status) => {
      const code = "provider_owner_wallet_required";
      const response = Response.json(
        { error: { code, message: "Use the owner wallet.\nTry again." } },
        { status },
      );
      await expect(applyShare(response)).rejects.toMatchObject({
        code,
        message: "Use the owner wallet.\\nTry again.",
      });
    },
  );
});
