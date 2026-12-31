import { taskReadWithoutBallots } from "./v2-public.js";
import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";

import { missingTasksChain } from "./chain-port.js";
import {
  createTasksClient,
  parseTasksRefusal,
  tasksHttpError,
  TasksClientError,
  type TasksClient,
} from "./client.js";
import { TaskOperationError } from "./operation-support.js";
import { showTask, taskStatus } from "./operations.js";
import { freezeScopeTerms } from "./scope-terms.js";
import { createOrderInputSchema, tasksResponseSchemas } from "./types.js";
import { declaredTaskTermsSchema, taskLifecycleSchema, type TaskNextAction } from "./v2.js";
import { taskV2OperationResponseSchema } from "./v2-write.js";
import type {
  CreateOrderInput,
  DeliverEscrowInput,
  FundEscrowInput,
  ProposeInput,
  ProposeScopeInput,
  SendMessageInput,
} from "./types.js";

const ID = "11111111-1111-4111-8111-111111111111";
const OTHER_ID = "22222222-2222-4222-8222-222222222222";
const KEY = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ADDRESS = "0x1111111111111111111111111111111111111111";
const OTHER_ADDRESS = "0x2222222222222222222222222222222222222222";
const HASH = `0x${"ab".repeat(32)}`;
const SIGNATURE = `0x${"cd".repeat(65)}`;
const NOW = "2026-08-17T12:00:00.000Z";
const CUID = "cmg0w1abc0000q8lc3rnl0u5t";

it("rejects a non-HTTPS pool claim media URL in the response schema", () => {
  const result = tasksResponseSchemas.poolClaimMedia.safeParse({
    workOrderId: ID,
    claimId: OTHER_ID,
    fileId: KEY,
    downloadUrl: "http://storage.example/private",
    expiresInSeconds: 60,
    mimeType: "image/png",
    sizeBytes: 123,
    sha256: null,
  });
  expect(result.success).toBe(false);
});

function scopeTerms() {
  return {
    version: "work-milestone-terms-v1" as const,
    title: "Ship the integration",
    description: "Implement and document it.",
    acceptanceCriteria: ["Tests pass"],
    workDurationSeconds: 604_800,
    acceptanceWindowSeconds: 86_400,
    budget: {
      network: "eip155:84532" as const,
      asset: `eip155:84532/erc20:${OTHER_ADDRESS}`,
      amountBaseUnits: "2500000",
    },
    escrow: { protocol: "escrow-v1" as const, contract: OTHER_ADDRESS },
    evidenceRules: { acceptedInputs: ["text" as const], exactCommitRequired: true },
  };
}

const publicOrder = {
  id: ID,
  state: "open",
  title: "Audit an API",
  description: "Review the public API and provide findings.",
  policyFamily: "software-api",
  listingDeliveryTimeSeconds: 86_400,
  publishedAt: NOW,
  createdAt: NOW,
  updatedAt: NOW,
} as const;

const milestone = {
  id: OTHER_ID,
  workOrderId: ID,
  ordinal: 1,
  state: "agreed",
  terms: scopeTerms(),
  termsHash: HASH,
  termsFrozenAt: NOW,
  network: "eip155:84532",
  asset: `eip155:84532/erc20:${OTHER_ADDRESS}`,
  amountBaseUnits: "2500000",
  escrowProtocol: "escrow-v1",
  escrowContract: OTHER_ADDRESS,
  escrowState: null,
  resolution: null,
  offerDeadlineAt: null,
  workDeadlineAt: null,
  acceptanceDeadlineAt: null,
  dispute: null,
  chainOperation: null,
  artifact: null,
  delivery: null,
  fundingTxHash: null,
  settlementTxHash: null,
  fundedAt: null,
  deliveredAt: null,
  settledAt: null,
  createdAt: NOW,
  updatedAt: NOW,
} as const;

const privateOrder = {
  ...publicOrder,
  version: "work-order-view-v1",
  clientAddress: ADDRESS,
  invitedProviderAddress: null,
  acceptedProposalId: null,
  threadId: OTHER_ID,
  role: "client",
  canFinalize: false,
  proposals: [],
  milestones: [milestone],
  events: [
    {
      id: "cmg0w1abc0000q8lc3rnl0u5t",
      sequence: 1,
      type: "work-order.created",
      actor: ADDRESS,
      milestoneId: null,
      payload: { source: "tasks-client-test" },
      txHash: null,
      createdAt: NOW,
    },
  ],
  review: null,
  completedAt: null,
} as const;

const proposal = {
  id: ID,
  workOrderId: ID,
  providerAddress: ADDRESS,
  state: "pending",
  signedPayload: {
    version: "work-proposal-v1",
    workOrderId: ID,
    providerAddress: ADDRESS,
    pricingModel: "fixed",
    milestones: [scopeTerms()],
  },
  signature: SIGNATURE,
  signatureHash: HASH,
  proposedMilestones: [scopeTerms()],
  acceptedAt: null,
  createdAt: NOW,
  updatedAt: NOW,
} as const;

const operation = {
  operation: {
    id: OTHER_ID,
    kind: "escrow-funding",
    state: "prepared",
    step: "fund-with-authorization",
    expectedActor: ADDRESS,
    transactionHash: null,
    plan: {
      version: "work-transaction-plan-v2",
      operationId: OTHER_ID,
      step: "fund-with-authorization",
      chainId: 84_532,
      network: "eip155:84532",
      from: ADDRESS,
      to: OTHER_ADDRESS,
      data: "0x1234",
      value: "0",
    },
  },
  milestone: { id: ID, workOrderId: ID },
} as const;

const structuredScopeTerms = {
  version: "work-milestone-terms-v1",
  title: "Ship the integration",
  description: "Implement and document it.",
  deliverables: ["Source code"],
  acceptanceCriteria: ["Tests pass"],
  revisionCount: 1,
  deadline: "2026-09-01T12:00:00.000Z",
  workDurationSeconds: 604_800,
  acceptanceWindowSeconds: 86_400,
  budget: {
    network: "eip155:84532",
    asset: `eip155:84532/erc20:${OTHER_ADDRESS}`,
    amountBaseUnits: "2500000",
  },
  escrow: { protocol: "escrow-v1", contract: OTHER_ADDRESS },
  evidenceRules: { acceptedInputs: ["text"], exactCommitRequired: true },
} as const;
const scopeBrief = "Ship the exact agreed integration.";
const frozenScope = freezeScopeTerms(structuredScopeTerms, scopeBrief);

const scope = {
  id: ID,
  workOrderId: ID,
  trancheOrdinal: 1,
  version: 1,
  state: "proposed",
  structuredTerms: structuredScopeTerms,
  brief: scopeBrief,
  termsHash: frozenScope.termsHash,
  proposedByRole: "client",
  proposerAddress: ADDRESS,
  proposerSignature: SIGNATURE,
  counterpartyAddress: null,
  counterpartySignature: null,
  acceptedAt: null,
  milestoneId: null,
  createdAt: NOW,
  signingPayload: {
    version: "work-scope-signature-v1",
    workOrderId: ID,
    trancheOrdinal: 1,
    scopeVersion: 1,
    termsHash: frozenScope.termsHash,
  },
} as const;

const message = {
  id: ID,
  threadId: OTHER_ID,
  senderProfileId: OTHER_ID,
  workOrderId: ID,
  orderId: OTHER_ID,
  seq: 7,
  senderRole: "client",
  kind: "text",
  body: "Here are the final details.",
  refType: null,
  refId: null,
  createdAt: NOW,
  attachments: [],
} as const;

const questionReply = {
  id: "reply-id",
  parentId: OTHER_ID,
  body: "",
  createdAt: NOW,
  hidden: true,
  author: { address: ADDRESS, name: null, isPoster: true },
};
const questionWithoutReplies = {
  id: OTHER_ID,
  asker: { address: OTHER_ADDRESS, name: "Provider", vapiId: true },
  body: "Is a sample available?",
  askedAt: NOW,
  answer: { body: "Yes.", answeredAt: NOW },
};
const question = { ...questionWithoutReplies, replies: [questionReply] };

const file = {
  id: ID,
  purpose: "delivery",
  fileName: "result.json",
  mimeType: "application/json",
  sizeBytes: 2,
  sha256: "ab".repeat(32),
  state: "ready",
  createdAt: NOW,
} as const;

const deployment = {
  configured: true,
  chainId: 84_532,
  network: "eip155:84532",
  explorerUrl: "https://sepolia.basescan.org",
  escrowContract: ADDRESS,
  feeRouter: OTHER_ADDRESS,
  usdc: "0x3333333333333333333333333333333333333333",
  capabilities: { erc3009Funding: true, vapiVerify: true },
  eip3009Domain: {
    name: "USDC",
    version: "2",
    chainId: 84_532,
    verifyingContract: "0x3333333333333333333333333333333333333333",
  },
  maxEscrowAmountBaseUnits: "500000000",
  defaults: { workDurationSeconds: 604_800 },
  verifyReviewPriceBaseUnits: null,
} as const;

function json(value: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { "content-type": "application/json" },
    ...init,
  });
}

function recordedFetch(...responses: Response[]) {
  const requests: Request[] = [];
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push(
      input instanceof Request && init === undefined ? input : new Request(input, init),
    );
    const response = responses.shift();
    if (!response) throw new Error("No canned response");
    return response;
  });
  return { fetch, requests };
}

async function requestBody(request: Request): Promise<unknown> {
  return request.clone().json();
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("tasks client recorded HTTP contract", () => {
  it("keeps create-order metadata outside the declared terms used for hashing", () => {
    const order = createOrderInputSchema.parse({
      title: "Record a proof",
      description: "Submit a working proof.",
      shape: "bounty",
      policyFamily: "research-data",
      category: "research_data",
      deliverable: "  A public report  ",
    });
    expect(order).toMatchObject({
      category: "research_data",
      deliverable: "A public report",
      policyFamily: "research-data",
    });
    expect(declaredTaskTermsSchema.parse(order)).toEqual({ shape: "bounty" });
    expect(
      createOrderInputSchema.safeParse({ ...order, policyFamily: "research_data" }).success,
    ).toBe(false);
    expect(createOrderInputSchema.safeParse({ ...order, category: "research-data" }).success).toBe(
      false,
    );
  });

  it("parses known and future warning strings from createOrder", async () => {
    const warnings = ["vague_title", "future_warning"];
    const recorder = recordedFetch(json({ workOrder: privateOrder, warnings }));
    const client = createTasksClient({ baseUrl: "https://tasks.example", fetch: recorder.fetch });
    const result = await client.createOrder(
      {
        title: "Record a proof",
        description: "Submit a working proof.",
        policyFamily: "general-digital",
      },
      { idempotencyKey: KEY },
    );
    expect(result).toMatchObject({ warnings });
    if (!("workOrder" in result)) throw new Error("Expected a published order");
    expectTypeOf(result.warnings).toEqualTypeOf<string[] | undefined>();
  });

  // The order is already published when warnings arrive. A parse error here would look like a
  // failed post and invite a second one.
  it.each([
    [[3, "vague_title", null], ["vague_title"]],
    ["vague_title", undefined],
    [null, undefined],
  ])("keeps a published order when its warnings are %j", (warnings, expected) => {
    const parsed = tasksResponseSchemas.createOrder.parse({ workOrder: privateOrder, warnings });
    expect(parsed.warnings).toEqual(expected);
  });

  it("accepts CUID message ids from list and send responses", async () => {
    const cuidMessage = { ...message, id: CUID };
    const recorder = recordedFetch(
      json({ messages: [cuidMessage], page: { nextBeforeSeq: null } }),
      json({ message: cuidMessage }),
    );
    const client = createTasksClient({ baseUrl: "https://tasks.example", fetch: recorder.fetch });

    await expect(client.listMessages(ID)).resolves.toMatchObject({ messages: [{ id: CUID }] });
    await expect(
      client.sendMessage(
        ID,
        { body: "Here are the final details.", fileIds: [] },
        { idempotencyKey: KEY },
      ),
    ).resolves.toMatchObject({ message: { id: CUID } });
  });

  it("accepts a CUID dispute id in an order response", async () => {
    const disputedOrder = {
      ...privateOrder,
      milestones: [
        {
          ...milestone,
          dispute: {
            id: CUID,
            state: "open",
            network: "eip155:84532",
            escrowAddress: OTHER_ADDRESS,
            raisedByRole: "client",
            raisedByAddress: ADDRESS,
            evidenceHash: HASH,
            evidenceDeadlineAt: NOW,
            reviewers: [],
            outcome: null,
            executedTxHash: null,
            resolvedAt: null,
          },
        },
      ],
    };
    const recorder = recordedFetch(json({ workOrder: disputedOrder }));

    await expect(
      createTasksClient({ baseUrl: "https://tasks.example", fetch: recorder.fetch }).getOrder(ID),
    ).resolves.toMatchObject({ workOrder: { milestones: [{ dispute: { id: CUID } }] } });
  });

  it("supports V2 counter-evidence and unmatched-resolution routes and steps", async () => {
    const responses = [
      {
        ...operation,
        operation: {
          ...operation.operation,
          kind: "escrow-counter-evidence",
          step: "submit-counter-evidence",
          plan: { ...operation.operation.plan, step: "submit-counter-evidence" },
        },
      },
      {
        ...operation,
        operation: {
          ...operation.operation,
          kind: "escrow-unmatched-resolution",
          step: "resolve-unmatched-dispute",
          plan: { ...operation.operation.plan, step: "resolve-unmatched-dispute" },
        },
      },
    ];
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json(responses.shift()));
    const client = createTasksClient({
      baseUrl: "https://tasks.example",
      token: "secret",
      fetch: fetchImpl,
    });
    await expect(
      client.counterEvidenceEscrow(ID, { evidenceHash: HASH }, { idempotencyKey: KEY }),
    ).resolves.toMatchObject({
      operation: { kind: "escrow-counter-evidence", step: "submit-counter-evidence" },
    });
    await expect(client.resolveUnmatchedEscrow(ID, { idempotencyKey: KEY })).resolves.toMatchObject(
      { operation: { kind: "escrow-unmatched-resolution", step: "resolve-unmatched-dispute" } },
    );
    expect(
      fetchImpl.mock.calls.map(([url, init]) => [
        String(url),
        init?.method,
        JSON.parse(String(init?.body)),
        new Headers(init?.headers).get("Idempotency-Key"),
      ]),
    ).toEqual([
      [
        `https://tasks.example/v1/escrows/${ID}/counter-evidence`,
        "POST",
        { evidenceHash: HASH },
        KEY,
      ],
      [`https://tasks.example/v1/escrows/${ID}/resolve-unmatched`, "POST", {}, KEY],
    ]);
  });

  it("records every JSON method's URL, verb, body, and headers", async () => {
    const orderPage = { workOrders: [publicOrder], page: { nextCursor: OTHER_ID } };
    const orderResponse = { workOrder: publicOrder };
    const privateOrderResponse = { workOrder: privateOrder };
    const proposalResponse = { proposal };
    const scopePage = { scopes: [scope] };
    const scopeResponse = { scope };
    const signedScopeResponse = {
      scope: {
        ...scope,
        state: "accepted",
        counterpartyAddress: OTHER_ADDRESS,
        counterpartySignature: SIGNATURE,
        acceptedAt: NOW,
        milestoneId: OTHER_ID,
      },
      milestone: {
        id: OTHER_ID,
        workOrderId: scope.workOrderId,
        ordinal: 1,
        termsHash: scope.termsHash,
        termsFrozenAt: NOW,
      },
    };
    const messagePage = { messages: [message], page: { nextBeforeSeq: 6 } };
    const messageResponse = { message };
    const deliveryOperation = {
      ...operation,
      operation: {
        ...operation.operation,
        kind: "escrow-delivery",
        step: "submit-delivery",
        plan: { ...operation.operation.plan, step: "submit-delivery" },
      },
      delivery: {
        id: OTHER_ID,
        milestoneId: ID,
        version: 1,
        manifest: {
          files: [{ fileId: ID, fileName: "result.json", sha256: "ab".repeat(32), sizeBytes: 2 }],
          noteSha256: "cd".repeat(32),
        },
        manifestHash: HASH,
        submittedByProfileId: OTHER_ID,
        createdAt: NOW,
      },
    };
    const chainState = {
      workOrderId: ID,
      milestones: [
        {
          milestoneId: OTHER_ID,
          network: "eip155:84532",
          escrowAddress: ADDRESS,
          explorerUrl: "https://sepolia.basescan.org",
          read: {
            status: "confirmed",
            state: "locked",
            resolution: null,
            offerDeadlineAt: NOW,
            workDeadlineAt: NOW,
            reviewDeadlineAt: null,
            amountBaseUnits: "2500000",
            token: "0x3333333333333333333333333333333333333333",
            buyer: ADDRESS,
            seller: OTHER_ADDRESS,
            termsHash: HASH,
            deliveryHash: HASH,
          },
        },
      ],
      observedAt: NOW,
    };
    const upload = {
      file: { ...file, state: "pending", sha256: null },
      uploadUrl: "https://storage.example/upload",
    };
    const recorder = recordedFetch(
      json(orderPage),
      json(orderResponse),
      json(privateOrderResponse),
      json(proposalResponse),
      json(privateOrderResponse),
      json(scopePage),
      json(scopeResponse),
      json(signedScopeResponse),
      json(messagePage),
      json(messageResponse),
      json(operation),
      json(operation),
      json(deliveryOperation),
      json(operation),
      json(operation),
      json(operation),
      json(chainState),
      json(upload),
      json({ file }),
      json(operation),
      json(operation),
      json({ ...operation, recovered: false, scanComplete: true }),
      json({ outcome: "abandoned", operation: null, milestone: operation.milestone }),
      json(operation),
      json({ workOrder: { id: ID, state: "completed", completedAt: NOW } }),
      json({ webhookUrl: "https://example.com/hook", secret: "secret" }),
      json(deployment),
    );
    const client = createTasksClient({
      baseUrl: "https://tasks.example///",
      token: "token-123",
      fetch: recorder.fetch,
    });
    const createInput = {
      title: "Audit an API",
      description: "Review the public API.",
      policyFamily: "software-api",
    } satisfies CreateOrderInput;
    const proposalInput = {
      signedPayload: {
        version: "work-proposal-v1",
        workOrderId: ID,
        providerAddress: ADDRESS,
        pricingModel: "fixed",
        milestones: [scopeTerms()],
      },
      signature: SIGNATURE,
    } satisfies ProposeInput;
    const scopeInput = {
      structuredTerms: {
        ...scope.structuredTerms,
        acceptanceCriteria: [...scope.structuredTerms.acceptanceCriteria],
        deliverables: [...scope.structuredTerms.deliverables],
        evidenceRules: {
          ...scope.structuredTerms.evidenceRules,
          acceptedInputs: [...scope.structuredTerms.evidenceRules.acceptedInputs],
        },
      },
      brief: scope.brief,
      signedPayload: {
        version: "work-scope-signature-v1",
        workOrderId: ID,
        trancheOrdinal: 1,
        scopeVersion: 1,
        termsHash: scope.termsHash,
      },
      signature: SIGNATURE,
    } satisfies ProposeScopeInput;
    const sendInput = {
      body: "Here are the final details.",
      fileIds: [ID],
    } satisfies SendMessageInput;
    const authorization = {
      validAfter: "0",
      validBefore: "18446744073709551615",
      nonce: HASH,
      signature: SIGNATURE,
    };
    const fundingInput = { authorization } satisfies FundEscrowInput;
    const deliveryInput = { fileIds: [ID], note: "Delivered." } satisfies DeliverEscrowInput;

    await client.listOrders({ scope: "public", cursor: OTHER_ID });
    await client.getOrder("an/id");
    await client.createOrder(createInput, { idempotencyKey: KEY });
    await client.propose(ID, proposalInput, { idempotencyKey: KEY });
    await client.acceptProposal(ID, { proposalId: OTHER_ID }, { idempotencyKey: KEY });
    await client.getScopes(ID);
    await client.proposeScope(ID, scopeInput, { idempotencyKey: KEY });
    await client.signScope(
      "scope/id",
      { signedPayload: scope.signingPayload, signature: SIGNATURE },
      { idempotencyKey: KEY },
    );
    await client.listMessages(ID, { beforeSeq: 7 });
    await client.sendMessage(ID, sendInput, { idempotencyKey: KEY });
    await client.createEscrow(ID, { idempotencyKey: KEY });
    await client.fundEscrow(ID, fundingInput, { idempotencyKey: KEY });
    await client.deliverEscrow(ID, deliveryInput, { idempotencyKey: KEY });
    await client.releaseEscrow(ID, { idempotencyKey: KEY });
    await client.refundEscrow(ID, { idempotencyKey: KEY });
    await client.disputeEscrow(ID, { evidenceHash: HASH }, { idempotencyKey: KEY });
    await client.chainState(ID);
    await client.createUpload({
      purpose: "delivery",
      fileName: "result.json",
      mimeType: "application/json",
      sizeBytes: 2,
    });
    await client.finalizeUpload(ID);
    await client.recordTransaction(
      ID,
      { step: "create-escrow", transactionHash: HASH },
      { idempotencyKey: KEY },
    );
    await client.reconcileOperation(
      ID,
      { step: "create-escrow", transactionHash: HASH },
      { idempotencyKey: KEY },
    );
    await client.recoverOperation(ID, { step: "create-escrow" }, { idempotencyKey: KEY });
    await client.abandonOperation(ID, { step: "create-escrow" }, { idempotencyKey: KEY });
    await client.finalizeEscrow(ID, { idempotencyKey: KEY });
    await client.finalizeOrder(ID, { idempotencyKey: KEY });
    await client.configureWebhook(ID, { url: "https://example.com/hook" });
    await client.deployment();

    const expected = [
      [
        "GET",
        `https://tasks.example/v1/work-orders?scope=public&cursor=${OTHER_ID}`,
        undefined,
        false,
      ],
      ["GET", "https://tasks.example/v1/work-orders/an%2Fid", undefined, false],
      ["POST", "https://tasks.example/v1/work-orders", createInput, true],
      ["POST", `https://tasks.example/v1/work-orders/${ID}/proposals`, proposalInput, true],
      ["POST", `https://tasks.example/v1/work-orders/${ID}/accept`, { proposalId: OTHER_ID }, true],
      ["GET", `https://tasks.example/v1/work-orders/${ID}/scopes`, undefined, false],
      ["POST", `https://tasks.example/v1/work-orders/${ID}/scopes`, scopeInput, true],
      [
        "POST",
        "https://tasks.example/v1/scopes/scope%2Fid",
        { action: "accept", signedPayload: scope.signingPayload, signature: SIGNATURE },
        true,
      ],
      ["GET", `https://tasks.example/v1/work-orders/${ID}/messages?beforeSeq=7`, undefined, false],
      ["POST", `https://tasks.example/v1/work-orders/${ID}/messages`, sendInput, true],
      ["POST", `https://tasks.example/v1/work-orders/${ID}/escrow`, {}, true],
      ["POST", `https://tasks.example/v1/escrows/${ID}/fund`, { authorization }, true],
      ["POST", `https://tasks.example/v1/escrows/${ID}/deliver`, deliveryInput, true],
      ["POST", `https://tasks.example/v1/escrows/${ID}/release`, {}, true],
      ["POST", `https://tasks.example/v1/escrows/${ID}/refund`, {}, true],
      ["POST", `https://tasks.example/v1/escrows/${ID}/dispute`, { evidenceHash: HASH }, true],
      ["GET", `https://tasks.example/v1/work-orders/${ID}/chain-state`, undefined, false],
      [
        "POST",
        "https://tasks.example/v1/files",
        {
          purpose: "delivery",
          fileName: "result.json",
          mimeType: "application/json",
          sizeBytes: 2,
        },
        false,
      ],
      ["POST", `https://tasks.example/v1/files/${ID}/finalize`, undefined, false],
      [
        "POST",
        `https://tasks.example/v1/work-operations/${ID}/transactions`,
        { step: "create-escrow", transactionHash: HASH },
        true,
      ],
      [
        "POST",
        `https://tasks.example/v1/work-operations/${ID}/reconcile`,
        { step: "create-escrow", transactionHash: HASH },
        true,
      ],
      [
        "POST",
        `https://tasks.example/v1/work-operations/${ID}/recover`,
        { step: "create-escrow" },
        true,
      ],
      [
        "POST",
        `https://tasks.example/v1/work-operations/${ID}/abandon`,
        { step: "create-escrow" },
        true,
      ],
      ["POST", `https://tasks.example/v1/escrows/${ID}/finalize`, {}, true],
      ["POST", `https://tasks.example/v1/work-orders/${ID}/finalize`, {}, true],
      [
        "POST",
        `https://tasks.example/v1/work-orders/${ID}/webhook`,
        { url: "https://example.com/hook" },
        false,
      ],
      ["GET", "https://tasks.example/api/tasks/readiness", undefined, false],
    ] as const;
    expect(recorder.requests).toHaveLength(expected.length);
    for (const [index, [method, url, body, idempotent]] of expected.entries()) {
      const request = recorder.requests[index]!;
      expect([request.method, request.url]).toEqual([method, url]);
      expect(request.redirect).toBe("manual");
      expect(request.headers.get("accept")).toBe("application/json");
      expect(request.headers.get("authorization")).toBe("Bearer token-123");
      expect(request.headers.get("idempotency-key")).toBe(idempotent ? KEY : null);
      if (body === undefined) {
        expect(request.headers.get("content-type")).toBeNull();
        expect(await request.clone().text()).toBe("");
      } else {
        expect(request.headers.get("content-type")).toBe("application/json");
        expect(await requestBody(request)).toEqual(body);
      }
    }
  });

  it("omits authorization when no token is configured", async () => {
    const recorder = recordedFetch(json({ workOrders: [], page: { nextCursor: null } }));
    await createTasksClient({
      baseUrl: "https://tasks.example",
      fetch: recorder.fetch,
    }).listOrders({ scope: "public" });
    expect(recorder.requests[0]!.headers.has("authorization")).toBe(false);
  });

  it("tolerates unknown response fields and reports the missing field path", async () => {
    const extras = recordedFetch(json({ ...deployment, ignored: "server drift" }));
    await expect(
      createTasksClient({ baseUrl: "https://tasks.example", fetch: extras.fetch }).deployment(),
    ).resolves.toMatchObject(deployment);
    const invalid = recordedFetch(json({ ...deployment, capabilities: { vapiVerify: true } }));
    const error = await createTasksClient({
      baseUrl: "https://tasks.example",
      fetch: invalid.fetch,
    })
      .deployment()
      .catch((value: unknown) => value);
    expect(error).toMatchObject({ name: "TasksClientError", code: "invalid_response" });
    expect(String((error as Error).message)).toContain("capabilities.erc3009Funding");
  });

  it.each([
    [
      "private client address",
      { ...privateOrder, clientAddress: "not-an-address" },
      "clientAddress",
    ],
    [
      "nested proposal address",
      { ...privateOrder, proposals: [{ ...proposal, providerAddress: "not-an-address" }] },
      "providerAddress",
    ],
    [
      "nondecimal signed amount",
      {
        ...privateOrder,
        milestones: [
          {
            ...milestone,
            terms: {
              ...scopeTerms(),
              budget: { ...scopeTerms().budget, amountBaseUnits: "not-a-number" },
            },
          },
        ],
      },
      "amountBaseUnits",
    ],
    [
      "nested milestone amount",
      {
        ...privateOrder,
        milestones: [{ ...milestone, amountBaseUnits: "-1" }],
      },
      "amountBaseUnits",
    ],
    [
      "nested milestone hash",
      {
        ...privateOrder,
        milestones: [{ ...milestone, termsHash: "0x12" }],
      },
      "termsHash",
    ],
    [
      "nested milestone asset",
      { ...privateOrder, milestones: [{ ...milestone, asset: "not-an-asset" }] },
      "asset",
    ],
  ])(
    "rejects %s without downgrading a private order to public",
    async (_label, workOrder, path) => {
      const recorder = recordedFetch(json({ workOrder }));
      const error = await createTasksClient({
        baseUrl: "https://tasks.example",
        fetch: recorder.fetch,
      })
        .getOrder(ID)
        .catch((value: unknown) => value);
      expect(error).toMatchObject({ code: "invalid_response" });
      expect((error as Error).message).toContain(path);
    },
  );

  it.each([
    [{ ...milestone, network: "eip155:1" }, "workOrder.milestones.0.asset"],
    [
      {
        ...milestone,
        terms: {
          ...scopeTerms(),
          budget: { ...scopeTerms().budget, network: "eip155:1" },
        },
      },
      "workOrder.milestones.0.terms.budget.asset",
    ],
  ])("rejects mismatched asset networks", async (invalidMilestone, path) => {
    const recorder = recordedFetch(
      json({ workOrder: { ...privateOrder, milestones: [invalidMilestone] } }),
    );
    const error = await createTasksClient({
      baseUrl: "https://tasks.example",
      fetch: recorder.fetch,
    })
      .getOrder(ID)
      .catch((value: unknown) => value);
    expect(error).toMatchObject({ code: "invalid_response" });
    expect((error as Error).message).toContain(path);
  });

  it.each([
    ["prepared operation without plan", { ...operation.operation, plan: null }, "operation.plan"],
    [
      "plan network and chain mismatch",
      { ...operation.operation, plan: { ...operation.operation.plan, network: "eip155:1" } },
      "operation.plan.network",
    ],
  ])("rejects %s", async (_label, invalidOperation, path) => {
    const recorder = recordedFetch(json({ ...operation, operation: invalidOperation }));
    const error = await createTasksClient({
      baseUrl: "https://tasks.example",
      fetch: recorder.fetch,
    })
      .createEscrow(ID, { idempotencyKey: KEY })
      .catch((value: unknown) => value);
    expect(error).toMatchObject({ code: "invalid_response" });
    expect((error as Error).message).toContain(path);
  });

  it.each([
    ["requested", "2026-12-09T12:00:00.000Z"],
    ["already-requested", "2026-12-09T12:00:00.000Z"],
    ["already-signed", "2026-12-09T12:00:00.000Z"],
    ["already-signed", null],
    ["future", "2026-12-09T12:00:00.000Z"],
  ])("reads the award consent outcome %s with request time %s", async (outcome, requestedAt) => {
    const provider = "0x3333333333333333333333333333333333333333";
    const response = {
      kind: "consent-requested",
      workOrderId: ID,
      providerAddress: provider,
      requestedAt,
      validUntil: "2026-12-10T12:00:00.000Z",
      outcome,
    };
    const recorder = recordedFetch(json(response));
    const client = createTasksClient({ baseUrl: "https://tasks.example", fetch: recorder.fetch });
    await expect(
      client.requestAwardConsentV2(ID, provider, { idempotencyKey: KEY }),
    ).resolves.toEqual(response);
    expect(recorder.requests).toHaveLength(1);
  });

  it.each([
    { outcome: "already-signed", requestedAt: "yesterday" },
    { outcome: "already-signed" },
    { outcome: "requested", requestedAt: null },
    { outcome: "already-requested", requestedAt: null },
    { requestedAt: null },
    { outcome: 123, requestedAt: "2026-12-09T12:00:00.000Z" },
  ])("rejects a malformed award consent outcome %j", async (fields) => {
    const provider = "0x3333333333333333333333333333333333333333";
    const recorder = recordedFetch(
      json({
        kind: "consent-requested",
        workOrderId: ID,
        providerAddress: provider,
        validUntil: "2026-12-10T12:00:00.000Z",
        ...fields,
      }),
    );
    const client = createTasksClient({ baseUrl: "https://tasks.example", fetch: recorder.fetch });
    await expect(
      client.requestAwardConsentV2(ID, provider, { idempotencyKey: KEY }),
    ).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("advertises 24-hour award consent once on every writes mode with custom fetch headers", async () => {
    const baseUrl = "https://tasks.example/api";
    const recorder = recordedFetch(
      ...Array.from(
        { length: 4 },
        () => new Response(null, { status: 302, headers: { Location: "https://other.example/" } }),
      ),
    );
    const client = createTasksClient({
      baseUrl,
      token: "secret",
      fetch: (url, init) => {
        const headers = new Headers(init?.headers);
        headers.set("X-Trace", "example");
        return recorder.fetch(url, { ...init, headers });
      },
    });
    const call = { idempotencyKey: KEY };
    const write = { action: "approve" as const, i: 0 };
    const consent = { action: "award-consent" as const };
    for (const send of [
      () => client.prepareV2(ID, write, call),
      () => client.signV2(ID, consent, call),
      () => client.requestAwardConsentV2(ID, ADDRESS, call),
      () => client.confirmV2Signature(ID, OTHER_ID, SIGNATURE, call),
    ]) {
      await expect(send()).rejects.toMatchObject({ code: "http", status: 302 });
    }

    expect(recorder.requests).toHaveLength(4);
    for (const request of recorder.requests) {
      expect(request.url).toBe(`${baseUrl}/v1/work-orders/${ID}/writes`);
      expect(request.method).toBe("POST");
      expect(request.redirect).toBe("manual");
      expect(request.headers.get("x-vapi-tasks-capabilities")).toBe("award-consent-24h");
      expect(request.headers.get("x-trace")).toBe("example");
      expect(request.headers.get("authorization")).toBe("Bearer secret");
      expect(request.headers.get("idempotency-key")).toBe(KEY);
      expect(request.headers.get("content-type")).toBe("application/json");
    }
    expect(await Promise.all(recorder.requests.map(requestBody))).toEqual([
      { mode: "prepare", write },
      { mode: "sign", consent: { ...consent, workOrderId: ID, idempotencyKey: KEY } },
      { mode: "request-consent", provider: ADDRESS },
      { mode: "confirm-signature", operationId: OTHER_ID, signature: SIGNATURE },
    ]);
  });

  it.each(["public", "private", undefined] as const)(
    "requests full mixed order lists for scope %s without changing other routes",
    async (scope) => {
      const pool = { rewardPerClaimBaseUnits: "1", budgetBaseUnits: "2" };
      const order = scope === "public" ? publicOrder : privateOrder;
      const workOrders = [
        { ...order, terms: { shape: "pool", pool } },
        {
          ...order,
          id: OTHER_ID,
          terms: { shape: "pool", pool: { ...pool, requireHuman: true } },
        },
      ];
      const page = { nextCursor: OTHER_ID };
      const recorder = recordedFetch(
        json({ workOrders, page }),
        json({ workOrder: privateOrder }),
        json({ workOrder: privateOrder }),
      );
      const client = createTasksClient({
        baseUrl: "https://tasks.example",
        fetch: recorder.fetch,
        token: scope === "private" ? "example" : undefined,
      });
      const result = await client.listOrders({ scope, cursor: ID });
      expect(result.workOrders.map((order) => order.terms?.pool?.requireHuman)).toEqual([
        undefined,
        true,
      ]);
      expect(result.page).toEqual(page);
      await client.getOrder(ID);
      await client.createOrder(
        {
          title: "Record a proof",
          description: "Submit a working proof.",
          policyFamily: "general-digital",
        },
        { idempotencyKey: KEY },
      );
      const [list, detail, create] = recorder.requests;
      expect(list!.method).toBe("GET");
      expect(new URL(list!.url).pathname).toBe("/v1/work-orders");
      expect(new URL(list!.url).searchParams.get("scope")).toBe(scope ?? null);
      expect(list!.headers.get("authorization")).toBe(
        scope === "private" ? "Bearer example" : null,
      );
      expect(
        [list, detail, create].map((req) => req!.headers.get("X-Vapi-Tasks-Capabilities")),
      ).toEqual(["pool-require-human", null, null]);
    },
  );

  it("omits Tasks capabilities on other reads, other mutations and presigned storage requests", async () => {
    const uploadUrl = `https://storage.example/v1/work-orders/${ID}/writes`;
    const recorder = recordedFetch(
      json({ workOrder: privateOrder }),
      json({ orderId: ID, outcome: "abandoned", operation: null }),
      json({ file: { ...file, state: "pending", sha256: null }, uploadUrl }),
      new Response(null, { status: 200 }),
      json({ file }),
    );
    const baseUrl = "https://tasks.example";
    const client = createTasksClient({ baseUrl, fetch: recorder.fetch, token: "secret" });
    await client.getOrder(ID);
    await client.operationV2(OTHER_ID, "abandon", { step: "v2-award" }, { idempotencyKey: KEY });
    await client.uploadFile({
      fileName: "result.json",
      bytes: new TextEncoder().encode("{}"),
      contentType: "application/json",
    });
    expect(recorder.requests.map((request) => [request.method, request.url])).toEqual([
      ["GET", `${baseUrl}/v1/work-orders/${ID}`],
      ["POST", `${baseUrl}/v1/work-operations/${OTHER_ID}/abandon`],
      ["POST", `${baseUrl}/v1/files`],
      ["PUT", uploadUrl],
      ["POST", `${baseUrl}/v1/files/${ID}/finalize`],
    ]);
    for (const request of recorder.requests)
      expect(request.headers.has("X-Vapi-Tasks-Capabilities")).toBe(false);
  });

  it("asks a provider to sign award consent through the V2 writes route", async () => {
    const provider = "0x3333333333333333333333333333333333333333";
    const response = {
      kind: "consent-requested",
      workOrderId: ID,
      providerAddress: provider,
      requestedAt: "2026-12-09T12:00:00.000Z",
      validUntil: "2026-12-10T12:00:00.000Z",
    };
    const recorder = recordedFetch(json(response), json({ ...response, kind: "consent" }));
    const client = createTasksClient({
      baseUrl: "https://tasks.example",
      token: "secret",
      fetch: recorder.fetch,
    });
    await expect(
      client.requestAwardConsentV2(ID, provider, { idempotencyKey: KEY }),
    ).resolves.toEqual(response);
    const [request] = recorder.requests;
    expect([request!.method, request!.url]).toEqual([
      "POST",
      `https://tasks.example/v1/work-orders/${ID}/writes`,
    ]);
    expect(request!.headers.get("Idempotency-Key")).toBe(KEY);
    expect(request!.headers.get("authorization")).toBe("Bearer secret");
    expect(await requestBody(request!)).toEqual({ mode: "request-consent", provider });
    await expect(
      client.requestAwardConsentV2(ID, provider, { idempotencyKey: KEY }),
    ).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("exports one response schema for every primitive client method", () => {
    expect(Object.keys(tasksResponseSchemas).sort()).toEqual([
      "abandonOperation",
      "acceptProposal",
      "answer",
      "ask",
      "board",
      "chainState",
      "configureWebhook",
      "counterEvidenceEscrow",
      "createEscrow",
      "createOrder",
      "createPoolInvites",
      "createUpload",
      "deliverEscrow",
      "deployment",
      "disputeEscrow",
      "earn",
      "events",
      "feed",
      "finalizeEscrow",
      "finalizeOrder",
      "finalizeUpload",
      "fundEscrow",
      "getOrder",
      "getScopes",
      "listMessages",
      "listOrders",
      "poolAllowlist",
      "poolClaimMedia",
      "poolClaims",
      "poolInvites",
      "propose",
      "proposeScope",
      "publicTask",
      "questions",
      "receipt",
      "reconcileOperation",
      "recordTransaction",
      "recoverOperation",
      "refundEscrow",
      "releaseEscrow",
      "replacePoolAllowlist",
      "reply",
      "resolveUnmatchedEscrow",
      "sendMessage",
      "setShare",
      "signScope",
      "submit",
    ]);
  });

  it("enforces abandon outcomes and accepts cancelled finalization", () => {
    expect(
      tasksResponseSchemas.abandonOperation.safeParse({
        outcome: "abandoned",
        operation,
        milestone: operation.milestone,
      }).success,
    ).toBe(false);
    expect(
      tasksResponseSchemas.abandonOperation.safeParse({
        outcome: "recovered",
        operation: null,
        milestone: operation.milestone,
      }).success,
    ).toBe(false);
    expect(
      tasksResponseSchemas.finalizeOrder.parse({
        workOrder: { id: ID, state: "cancelled", completedAt: null },
      }),
    ).toMatchObject({ workOrder: { state: "cancelled", completedAt: null } });
  });
});

describe("public task questions", () => {
  it("reads full and older responses without sending the bearer", async () => {
    const full = {
      questions: [question],
      realtime: { topic: "topic", token: "browser-token", expiresAt: NOW },
    };
    const recorder = recordedFetch(json(full), json({ questions: [questionWithoutReplies] }));
    const client = createTasksClient({
      baseUrl: "https://tasks.example/api-base",
      token: "private-token",
      fetch: recorder.fetch,
    });
    await expect(client.questions("id /?")).resolves.toEqual(full);
    await expect(client.questions(ID)).resolves.toEqual({
      questions: [{ ...questionWithoutReplies, replies: [] }],
      realtime: null,
    });
    expect(
      recorder.requests.map((request) => [request.method, new URL(request.url).pathname]),
    ).toEqual([
      ["GET", "/api-base/api/tasks/id%20%2F%3F/questions"],
      ["GET", `/api-base/api/tasks/${ID}/questions`],
    ]);
    for (const request of recorder.requests)
      expect(request.headers.has("authorization")).toBe(false);
  });

  it.each([["browser-channel"], [["browser-channel"]], [{ transport: { version: 2 } }]])(
    "passes through opaque realtime metadata %j",
    async (realtime) => {
      const value = { questions: [question], realtime };
      const recorder = recordedFetch(json(value));
      const client = createTasksClient({ baseUrl: "https://tasks.example", fetch: recorder.fetch });
      await expect(client.questions(ID)).resolves.toEqual(value);
    },
  );

  it("blocks private destinations on the default questions transport", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(json({ questions: [] }));
    const client = createTasksClient({ baseUrl: "https://127.0.0.1" });
    await expect(client.questions(ID)).rejects.toMatchObject({ code: "network" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("posts encoded paths and exact bodies with the existing bearer", async () => {
    const recorder = recordedFetch(
      json({ question }),
      json({ question }),
      json({ question }),
      json({ question }),
      json({ reply: questionReply }),
      json({ reply: questionReply }),
    );
    const client = createTasksClient({
      baseUrl: "https://tasks.example",
      token: "tasks-token",
      fetch: recorder.fetch,
    });
    const body = "😀".repeat(500);
    const generated = await client.ask(ID, { body: ` ${body}\n` });
    expect(generated.questionId).toMatch(
      /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i,
    );
    const questionId = KEY.toUpperCase();
    for (let attempt = 0; attempt < 2; attempt++)
      await expect(client.ask(ID, { body, questionId })).resolves.toEqual({ question, questionId });
    const answerBody = "😀".repeat(1000);
    await expect(client.answer(ID, "question /?", { body: ` ${answerBody}\n` })).resolves.toEqual({
      question,
    });
    await expect(
      client.reply(ID, "question /?", { body: ` ${answerBody}\n`, parentId: "nested-id" }),
    ).resolves.toEqual({ reply: questionReply });
    await client.reply(ID, "question /?", { body: "😀" });
    const base = `/api/tasks/${ID}/questions`;
    expect(recorder.requests.map((request) => new URL(request.url).pathname)).toEqual([
      base,
      base,
      base,
      `${base}/question%20%2F%3F/answer`,
      `${base}/question%20%2F%3F/replies`,
      `${base}/question%20%2F%3F/replies`,
    ]);
    for (const request of recorder.requests) {
      expect(request.method).toBe("POST");
      expect(request.headers.get("authorization")).toBe("Bearer tasks-token");
      expect(request.headers.has("idempotency-key")).toBe(false);
    }
    expect(await Promise.all(recorder.requests.map(requestBody))).toEqual([
      { body, questionId: generated.questionId },
      { body, questionId },
      { body, questionId },
      { body: answerBody },
      { body: answerBody, parentId: "nested-id" },
      { body: "😀" },
    ]);
  });

  it("returns the generated question ID on timeout for an explicit replay", async () => {
    const recorder = recordedFetch(json({ question }));
    recorder.fetch.mockImplementationOnce(async (input, init) => {
      recorder.requests.push(new Request(input, init));
      throw new DOMException("Timed out", "TimeoutError");
    });
    const client = createTasksClient({ baseUrl: "https://tasks.example", fetch: recorder.fetch });
    const failure = await client.ask(ID, { body: question.body }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(TasksClientError);
    const usedId = (failure as TasksClientError).questionId;
    expect(usedId).toEqual(expect.any(String));
    expect(failure).toMatchObject({ code: "timeout" });
    expect(recorder.requests).toHaveLength(1);
    await client.ask(ID, { body: question.body, questionId: usedId! });
    expect(await Promise.all(recorder.requests.map(requestBody))).toEqual([
      { body: question.body, questionId: usedId },
      { body: question.body, questionId: usedId },
    ]);
  });

  it("rejects out-of-range code-point lengths and invalid question UUIDs before sending", async () => {
    const recorder = recordedFetch();
    const client = createTasksClient({ baseUrl: "https://tasks.example", fetch: recorder.fetch });
    for (const body of [` ${"😀".repeat(9)}\n`, "😀".repeat(501)])
      await expect(client.ask(ID, { body })).rejects.toMatchObject({ code: "invalid_input" });
    for (const body of [" \n", "😀".repeat(1001)]) {
      await expect(client.answer(ID, OTHER_ID, { body })).rejects.toMatchObject({
        code: "invalid_input",
      });
      await expect(client.reply(ID, OTHER_ID, { body })).rejects.toMatchObject({
        code: "invalid_input",
      });
    }
    for (const questionId of ["invalid", "aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa"])
      await expect(client.ask(ID, { body: question.body, questionId })).rejects.toMatchObject({
        code: "invalid_input",
      });
    expect(recorder.fetch).not.toHaveBeenCalled();
  });

  it("preserves the reply limit code and retry hint", async () => {
    const recorder = recordedFetch(
      json(
        { error: { code: "reply_limit", message: "Too many replies." } },
        { status: 429, headers: { "Retry-After": "60" } },
      ),
    );
    const client = createTasksClient({ baseUrl: "https://tasks.example", fetch: recorder.fetch });
    await expect(client.reply(ID, OTHER_ID, { body: "Yes." })).rejects.toMatchObject({
      code: "http",
      serverCode: "reply_limit",
      status: 429,
      retryAfter: "60",
    });
  });
});

describe("tasks client errors and transport safety", () => {
  it.each([401, 403, 502])("withholds a bearer in the HTTP %i reason phrase", async (status) => {
    const fetch = recordedFetch(
      new Response(null, { status, statusText: "Echo: tasks-secret" }),
    ).fetch;
    const client = createTasksClient({
      baseUrl: "https://tasks.example",
      fetch,
      token: "tasks-secret\n",
    });
    await expect(client.getOrder(ID)).rejects.toMatchObject({ status, message: `HTTP ${status}` });
  });

  it.each(["read", "coded probe", "uncoded probe"])(
    "drops an echoed numeric token even in a valid Retry-After (%s)",
    async (kind) => {
      const token = "86400";
      const status = kind === "read" ? 429 : 403;
      const body = kind === "uncoded probe" ? {} : { code: "busy" };
      const fetch = recordedFetch(json(body, { status, headers: { "Retry-After": token } })).fetch;
      const client = createTasksClient({ baseUrl: "https://tasks.example", fetch, token });
      const request = kind === "read" ? client.getOrder(ID) : client.fundingChallenge(ID);
      await expect(request).rejects.toMatchObject({ status, retryAfter: undefined });
    },
  );

  it.each([
    ["0.001", "0.001"],
    ["060", "060"],
    ["Thu, 08 Oct 2026 12:01:00 GMT", "Thu, 08 Oct 2026 12:01:00 GMT"],
    ["unsafe\u001b[0m", undefined],
  ])("keeps only usable retry hints on the client error for %j", (hint, expected) => {
    expect(tasksHttpError(409, parseTasksRefusal(""), undefined, hint).retryAfter).toBe(expected);
  });

  it.each([
    [
      422,
      JSON.stringify({ message: "Denied.\n\u001b\u202e" }),
      "",
      String.raw`Denied.\n\u001b\u202e`,
    ],
    [502, "Denied.\u001b\u202e", "", String.raw`Denied.\u001b\u202e`],
    [503, "", "Unavailable\u009b", String.raw`Unavailable\u009b`],
    [500, JSON.stringify({ error: "Bearer other-credential" }), "", "HTTP 500"],
    [409, JSON.stringify({ message: "x".repeat(301) }), "", "x".repeat(300)],
  ] as const)(
    "bounds and escapes hosted text on HTTP %i",
    async (status, body, statusText, message) => {
      const fetch = recordedFetch(new Response(body, { status, statusText })).fetch;
      const client = createTasksClient({ baseUrl: "https://tasks.example", fetch });
      await expect(client.getOrder(ID)).rejects.toMatchObject({ status, message });
    },
  );

  it.each([
    ["exact token in the message", 422, "secret-token", { message: "Echo: secret-token" }],
    ["token configured with a newline", 422, "secret-token\n", { message: "Echo: secret-token" }],
    ["plain text body", 500, " secret-token", "upstream said secret-token"],
    ["token as the code", 409, "secret-token\n", { code: "secret-token", message: "Denied" }],
    ["token in a legacy string error", 400, "secret-token", { error: "bad secret-token" }],
  ] as const)(
    "never shows an echoed bearer token on a refusal outside 403: %s",
    (_name, status, bearerToken, body) => {
      const raw = typeof body === "string" ? body : JSON.stringify(body);
      const error = tasksHttpError(status, parseTasksRefusal(raw), `HTTP ${status}`, undefined, {
        bearerToken,
      });
      expect(error.status).toBe(status);
      expect(JSON.stringify([error.message, error.serverCode])).not.toContain("secret-token");
    },
  );

  it("keeps an ordinary refusal message outside 403 when a bearer token is configured", () => {
    const refusal = parseTasksRefusal(
      JSON.stringify({ code: "invite_limit", message: "Too many codes" }),
    );
    for (const bearerToken of ["secret-token", "   ", ""])
      expect(tasksHttpError(400, refusal, "HTTP 400", undefined, { bearerToken })).toMatchObject({
        status: 400,
        serverCode: "invite_limit",
        message: "Too many codes",
      });
  });

  it("preserves Retry-After on retryable operation conflicts", async () => {
    const recorder = recordedFetch(
      json(
        { error: "Transaction not visible" },
        {
          status: 409,
          headers: { "Retry-After": "2" },
        },
      ),
    );
    await expect(
      createTasksClient({
        baseUrl: "https://tasks.example",
        fetch: recorder.fetch,
      }).recordTransaction(
        ID,
        { step: "release-funds", transactionHash: HASH },
        { idempotencyKey: KEY },
      ),
    ).rejects.toMatchObject({ status: 409, retryAfter: "2" });
  });

  it.each([undefined, "unexpected"])(
    "reports an invalid response discriminator",
    async (configured) => {
      const recorder = recordedFetch(json({ ...deployment, configured }));
      const error = await createTasksClient({
        baseUrl: "https://tasks.example",
        fetch: recorder.fetch,
      })
        .deployment()
        .catch((value: unknown) => value);
      expect(error).toMatchObject({ code: "invalid_response" });
      expect((error as Error).message).toContain("configured");
    },
  );

  it.each([
    [
      422,
      { error: { code: "scope.closed", message: "Scope is closed" } },
      "scope.closed",
      "Scope is closed",
    ],
    [404, { error: "No longer available", code: "gone" }, "gone", "No longer available"],
    [503, {}, undefined, "Service Unavailable"],
    [503, { message: "" }, undefined, "Service Unavailable"],
    [400, { error: { code: 7, message: "malformed" } }, undefined, "malformed"],
  ])("normalizes HTTP status %i errors", async (status, body, serverCode, message) => {
    const recorder = recordedFetch(json(body, { status, statusText: "Service Unavailable" }));
    const error = await createTasksClient({
      baseUrl: "https://tasks.example",
      fetch: recorder.fetch,
    })
      .deployment()
      .catch((value: unknown) => value);
    expect(error).toBeInstanceOf(TasksClientError);
    expect(error).toMatchObject({
      code: "http",
      status,
      ...(serverCode ? { serverCode } : {}),
    });
    expect((error as Error).message).toContain(message);
  });

  it.each([
    [
      400,
      "  providerAddress\n\tcasing mismatch  ",
      "Bad Request",
      "providerAddress casing mismatch",
    ],
    [403, "permission details from upstream", "Forbidden", "Forbidden"],
    [404, "", "", "HTTP 404"],
  ])("normalizes plain HTTP status %i bodies", async (status, body, statusText, message) => {
    const recorder = recordedFetch(new Response(body, { status, statusText }));
    const error = await createTasksClient({
      baseUrl: "https://tasks.example",
      fetch: recorder.fetch,
    })
      .deployment()
      .catch((value: unknown) => value);
    expect(error).toMatchObject({ code: "http", status, message });
    if (status === 400) expect((error as TasksClientError).serverCode).toBeUndefined();
  });

  it("caps normalized plain-text errors at 300 characters", async () => {
    const recorder = recordedFetch(new Response(`  ${"x".repeat(350)}  `, { status: 400 }));
    const error = await createTasksClient({
      baseUrl: "https://tasks.example",
      fetch: recorder.fetch,
    })
      .deployment()
      .catch((value: unknown) => value);
    expect((error as Error).message).toHaveLength(300);
  });

  it.each([
    ["flat", { code: "worker_required", message: "A worker must act." }],
    ["nested", { error: { code: "worker_required", message: "A worker must act." } }],
    [
      "both",
      {
        code: "flat_code",
        message: "Flat reason",
        error: { code: "worker_required", message: "A worker must act." },
      },
    ],
    ["legacy string", { code: "worker_required", error: "A worker must act." }],
  ])("keeps the coded 403 message from a %s body", async (_shape, body) => {
    const recorder = recordedFetch(json(body, { status: 403 }));
    await expect(
      createTasksClient({ baseUrl: "https://tasks.example", fetch: recorder.fetch }).deployment(),
    ).rejects.toMatchObject({
      status: 403,
      serverCode: "worker_required",
      message: "A worker must act.",
    });
  });

  it("keeps a coded 403 message safe and bounded after escaping", async () => {
    const message = `Stop.\n\u001b\u202e${"x".repeat(400)}`;
    const recorder = recordedFetch(json({ code: "worker_required", message }, { status: 403 }));
    const error = await createTasksClient({
      baseUrl: "https://tasks.example",
      fetch: recorder.fetch,
    })
      .deployment()
      .catch((value: unknown) => value);
    expect(error).toMatchObject({
      message: expect.stringMatching(/^Stop\.\\n\\u001b\\u202ex+$/u),
    });
    expect((error as Error).message).toHaveLength(300);
  });

  it.each([0, 290])(
    "withholds a vote echo at offset %i in a coded public-read 403",
    async (offset) => {
      const recorder = recordedFetch(
        json(
          {
            code: "not_allowed",
            message: `${"x".repeat(offset)} ${"ab".repeat(32)}.`,
          },
          { status: 403 },
        ),
      );
      const client = createTasksClient({ baseUrl: "https://tasks.example", fetch: recorder.fetch });
      await expect(taskReadWithoutBallots("show", () => client.show(ID))).rejects.toMatchObject({
        serverCode: "not_allowed",
        message:
          "The hosted API returned an error for show (HTTP 403); its message was withheld because it may echo a vote. Retry the same command.",
      });
    },
  );

  it("cancels a funding probe's HTTP 503 body and keeps the status diagnostic", async () => {
    const cancel = vi.fn();
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode('{"code":"overloaded","message":"Hosted detail"}'),
        );
        controller.close();
      },
      cancel,
    });
    const recorder = recordedFetch(new Response(body, { status: 503 }));
    await expect(
      createTasksClient({
        baseUrl: "https://tasks.example",
        fetch: recorder.fetch,
      }).fundingChallenge(ID),
    ).rejects.toMatchObject({
      status: 503,
      serverCode: undefined,
      message: "Task funding probe returned HTTP 503.",
    });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it.each(["funding probe", "regular read"] as const)(
    "keeps the HTTP refusal when the %s body stream fails",
    async (kind) => {
      const broken = new ReadableStream({
        start(controller) {
          controller.error(new Error("Connection lost"));
        },
      });
      const status = kind === "funding probe" ? 403 : 503;
      const fetch = vi.fn(
        async () => new Response(broken, { status, headers: { "Retry-After": "60" } }),
      );
      const client = createTasksClient({ baseUrl: "https://tasks.example", fetch });
      const response = kind === "funding probe" ? client.fundingChallenge(ID) : client.getOrder(ID);
      await expect(response).rejects.toMatchObject({
        code: "http",
        status,
        serverCode: undefined,
        retryAfter: "60",
        ...(kind === "funding probe" ? { message: "Task funding probe returned HTTP 403." } : {}),
      });
    },
  );

  it.each(["deadline", "caller abort"] as const)(
    "handles a %s while reading a funding probe's HTTP 403 body",
    async (kind) => {
      const timeout = new AbortController();
      const caller = new AbortController();
      vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(timeout.signal);
      const fetch = vi.fn(async (request: RequestInfo | URL) => {
        if (!(request instanceof Request)) throw new Error("Expected a funding request");
        const body = new ReadableStream(
          {
            pull(controller) {
              const abort = () => controller.error(request.signal.reason);
              request.signal.addEventListener("abort", abort, { once: true });
              if (kind === "deadline") timeout.abort(new DOMException("Timed out", "TimeoutError"));
              else caller.abort();
            },
          },
          { highWaterMark: 0 },
        );
        return new Response(body, { status: 403 });
      });
      const client = createTasksClient({ baseUrl: "https://tasks.example", fetch });
      await expect(client.fundingChallenge(ID, { signal: caller.signal })).rejects.toMatchObject(
        kind === "deadline"
          ? { code: "http", status: 403, serverCode: undefined }
          : { code: "network", status: undefined },
      );
    },
  );

  it("keeps a funding probe's coded 403 refusal", async () => {
    const recorder = recordedFetch(
      json({ error: { code: "worker_required", message: "A worker must act." } }, { status: 403 }),
    );
    await expect(
      createTasksClient({
        baseUrl: "https://tasks.example",
        fetch: recorder.fetch,
      }).fundingChallenge(ID),
    ).rejects.toMatchObject({
      status: 403,
      serverCode: "worker_required",
      message: "A worker must act.",
    });
  });

  it("never exposes HTTP 401 authentication response bodies", async () => {
    const status = 401;

    const recorder = recordedFetch(
      json(
        { error: { code: "token_expired", message: "bearer abc expired" } },
        { status, statusText: "Unauthorized" },
      ),
    );
    const error = await createTasksClient({
      baseUrl: "https://tasks.example",
      fetch: recorder.fetch,
    })
      .deployment()
      .catch((value: unknown) => value);
    expect(error).toMatchObject({
      code: "http",
      status,
      serverCode: "token_expired",
      message: "token_expired",
    });
    expect((error as Error).message).not.toContain("abc");
  });

  it("does not follow redirects", async () => {
    const recorder = recordedFetch(
      new Response(null, { status: 302, headers: { location: "https://evil.example" } }),
    );
    await expect(
      createTasksClient({ baseUrl: "https://tasks.example", fetch: recorder.fetch }).deployment(),
    ).rejects.toMatchObject({ code: "http", status: 302 });
    expect(recorder.requests[0]!.redirect).toBe("manual");
  });

  it.each([
    "not a url",
    "ftp://tasks.example",
    "https://user:secret@tasks.example",
    "https://tasks.example?tenant=one",
    "https://tasks.example#fragment",
  ])("rejects invalid base URL %s before fetch", (baseUrl) => {
    const globalFetch = vi.spyOn(globalThis, "fetch");
    expect(() => createTasksClient({ baseUrl })).toThrow(TasksClientError);
    expect(globalFetch).not.toHaveBeenCalled();
  });

  it.each(["https://127.0.0.1", "https://10.2.3.4", "https://[::1]"])(
    "the default transport blocks private base URL %s",
    async (baseUrl) => {
      const globalFetch = vi.spyOn(globalThis, "fetch");
      await expect(createTasksClient({ baseUrl }).deployment()).rejects.toMatchObject({
        code: "network",
      });
      expect(globalFetch).not.toHaveBeenCalled();
    },
  );

  it("classifies transport failures", async () => {
    const fetch = vi.fn().mockRejectedValue(new TypeError("socket closed"));
    await expect(
      createTasksClient({ baseUrl: "https://tasks.example", fetch }).deployment(),
    ).rejects.toMatchObject({ code: "network" });
  });

  it("reports malformed successful JSON at the response root", async () => {
    const recorder = recordedFetch(
      new Response("{not-json", {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await expect(
      createTasksClient({ baseUrl: "https://tasks.example", fetch: recorder.fetch }).deployment(),
    ).rejects.toMatchObject({ code: "invalid_response", status: 200 });
    await expect(
      createTasksClient({
        baseUrl: "https://tasks.example",
        fetch: recordedFetch(new Response("{not-json", { status: 200 })).fetch,
      }).deployment(),
    ).rejects.toThrow("<root>");
  });

  it("does not fetch when the caller signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const fetch = vi.fn();
    await expect(
      createTasksClient({ baseUrl: "https://tasks.example", fetch }).deployment({
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ code: "network" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("uses a 30 second default timeout", async () => {
    vi.useFakeTimers();
    const fetch = vi.fn(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) =>
          init?.signal?.addEventListener(
            "abort",
            () => reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError")),
            { once: true },
          ),
        ),
    );
    const pending = createTasksClient({ baseUrl: "https://tasks.example", fetch }).deployment();
    const expectation = expect(pending).rejects.toMatchObject({ code: "timeout" });
    await vi.advanceTimersByTimeAsync(29_999);
    expect(fetch).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    await expectation;
  });

  it("distinguishes its timeout from a caller abort", async () => {
    vi.useFakeTimers();
    const hangingFetch = vi.fn(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) =>
          init?.signal?.addEventListener(
            "abort",
            () => reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError")),
            { once: true },
          ),
        ),
    );
    const timed = createTasksClient({
      baseUrl: "https://tasks.example",
      fetch: hangingFetch,
      timeoutMs: 25,
    }).deployment();
    const timedExpectation = expect(timed).rejects.toMatchObject({ code: "timeout" });
    await vi.advanceTimersByTimeAsync(25);
    await timedExpectation;
    const controller = new AbortController();
    const aborted = createTasksClient({
      baseUrl: "https://tasks.example",
      fetch: hangingFetch,
      timeoutMs: 1_000,
    }).deployment({ signal: controller.signal });
    controller.abort();
    await expect(aborted).rejects.toMatchObject({ code: "network" });
  });
});

describe("tasks storage upload", () => {
  it.each([
    [{ ...file, sha256: null }, "file.sha256"],
    [{ ...file, state: "pending" }, "file.state"],
  ])("requires a finalized file with its digest", async (invalidFile, path) => {
    const recorder = recordedFetch(json({ file: invalidFile }));
    const error = await createTasksClient({
      baseUrl: "https://tasks.example",
      fetch: recorder.fetch,
    })
      .finalizeUpload(ID)
      .catch((value: unknown) => value);
    expect(error).toMatchObject({ code: "invalid_response" });
    expect((error as Error).message).toContain(path);
  });

  // vAPI checks the stored bytes and can correct the declared type, also to a photo or video
  // type that this client does not offer for uploads.
  it.each([
    ["image/jpeg", "image/heic"],
    ["text/plain", "video/mp4"],
  ] as const)("accepts an upload declared as %s and stored as %s", async (declared, stored) => {
    const pending = { ...file, mimeType: declared, state: "pending", sha256: null };
    const responses = [
      json({ file: pending, uploadUrl: "https://storage.example/object" }),
      new Response(null, { status: 200 }),
      json({ file: { ...file, mimeType: stored } }),
    ];
    const fetch = vi.fn(async () => responses.shift()!);
    const client = createTasksClient({ baseUrl: "https://tasks.example", fetch });

    await expect(
      client.uploadFile({
        fileName: "photo.jpg",
        bytes: new Uint8Array([1, 2]),
        contentType: declared,
      }),
    ).resolves.toMatchObject({ file: { mimeType: stored } });
  });

  it("supports a destructured uploadFile and snapshots bytes before async upload creation", async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const requests: Request[] = [];
    let call = 0;
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request =
        input instanceof Request && init === undefined ? input : new Request(input, init);
      requests.push(request);
      call += 1;
      if (call === 1) {
        bytes.fill(9);
        return json({
          file: { ...file, state: "pending", sha256: null, sizeBytes: 3 },
          uploadUrl: "https://storage.example/object",
        });
      }
      if (call === 2) return new Response(null, { status: 200 });
      return json({ file: { ...file, sizeBytes: 3 } });
    });
    const { uploadFile } = createTasksClient({ baseUrl: "https://tasks.example", fetch });

    await expect(uploadFile({ fileName: "a.txt", bytes })).resolves.toBeDefined();
    expect(new Uint8Array(await requests[1]!.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
  });

  it("uploads bytes without credentials, then finalizes with the same injected fetch", async () => {
    const pending = { ...file, state: "pending", sha256: null };
    const recorder = recordedFetch(
      json({ file: pending, uploadUrl: "https://storage.example/object" }),
      new Response(null, { status: 200 }),
      json({ file }),
    );
    const result = await createTasksClient({
      baseUrl: "https://tasks.example",
      token: "secret",
      fetch: recorder.fetch,
    }).uploadFile({
      fileName: "result.json",
      bytes: new TextEncoder().encode("{}"),
      contentType: "application/json",
    });
    expect(result).toEqual({ file });
    expect(await requestBody(recorder.requests[0]!)).toEqual({
      purpose: "delivery",
      fileName: "result.json",
      mimeType: "application/json",
      sizeBytes: 2,
    });
    const put = recorder.requests[1]!;
    expect([put.method, put.url]).toEqual(["PUT", "https://storage.example/object"]);
    expect(put.headers.get("content-type")).toBe("application/json");
    expect(put.headers.get("x-upsert")).toBe("false");
    expect(put.headers.has("authorization")).toBe(false);
    expect(new Uint8Array(await put.arrayBuffer())).toEqual(new TextEncoder().encode("{}"));
    expect([recorder.requests[2]!.method, recorder.requests[2]!.url]).toEqual([
      "POST",
      `https://tasks.example/v1/files/${ID}/finalize`,
    ]);
  });

  it.each([500, 302])("does not finalize after upload status %i", async (status) => {
    const recorder = recordedFetch(
      json({
        file: { ...file, state: "pending", sha256: null },
        uploadUrl: "https://tasks.example/storage",
      }),
      new Response(null, { status }),
    );
    await expect(
      createTasksClient({
        baseUrl: "https://tasks.example",
        token: "secret",
        fetch: recorder.fetch,
      }).uploadFile({ fileName: "a.txt", bytes: new Uint8Array([1]), contentType: "text/plain" }),
    ).rejects.toMatchObject({ code: "http", status });
    expect(recorder.requests).toHaveLength(2);
    expect(recorder.requests[1]!.headers.has("authorization")).toBe(false);
    expect(recorder.requests[1]!.redirect).toBe("manual");
  });
});

describe("recorded Tasks v2 boundaries (hosted T7)", () => {
  it("preserves v2 terms, lifecycle and next action supplied by an HTTP read", async () => {
    const { v2Terms, v2Lifecycle, v2NextAction } = await import("./fixtures/tasks-v2.js");
    const value = {
      workOrder: { ...privateOrder, terms: v2Terms },
      lifecycle: v2Lifecycle,
      nextAction: v2NextAction,
    };
    const recorder = recordedFetch(json(value));
    expect(
      await createTasksClient({ baseUrl: "https://tasks.example", fetch: recorder.fetch }).show(ID),
    ).toEqual(value);
    expect(recorder.requests[0]!.method).toBe("GET");
  });
  it("reads an open vAPI ID pool so show, fund and claim can act on it", async () => {
    const { v2PoolVapiIdTerms, v2PoolLifecycle } = await import("./fixtures/tasks-v2.js");
    const value = {
      workOrder: { ...privateOrder, terms: v2PoolVapiIdTerms },
      lifecycle: v2PoolLifecycle,
    };
    const client = createTasksClient({
      baseUrl: "https://tasks.example",
      fetch: recordedFetch(json(value), json(value)).fetch,
    });
    // show reads through show(); fund and claim read the order through getOrder() before signing.
    expect(await client.show(ID)).toEqual(value);
    expect(await client.getOrder(ID)).toMatchObject({
      workOrder: { terms: { pool: { gate: "open", openCheck: "vapi-id" } } },
    });
  });
  it("reads pool claims for the poster or verifier", async () => {
    const { v2PoolClaims } = await import("./fixtures/tasks-v2.js");
    const recorder = recordedFetch(json(v2PoolClaims));
    const client = createTasksClient({ baseUrl: "https://tasks.example", fetch: recorder.fetch });
    expect(await client.poolClaims(ID)).toEqual(v2PoolClaims);
    expect(recorder.requests[0]!.method).toBe("GET");
    expect(new URL(recorder.requests[0]!.url).pathname).toBe(`/v1/work-orders/${ID}/pool/claims`);
  });
  it("refuses pool claims that belong to another work order", async () => {
    const { v2PoolClaims } = await import("./fixtures/tasks-v2.js");
    const recorder = recordedFetch(json({ ...v2PoolClaims, workOrderId: OTHER_ID }));
    const client = createTasksClient({ baseUrl: "https://tasks.example", fetch: recorder.fetch });
    await expect(client.poolClaims(ID)).rejects.toMatchObject({ code: "invalid_response" });
  });
  it("posts v2 HTTP terms and leaves one-call preparation to the interface adapter", async () => {
    const recorder = recordedFetch(json({ workOrder: privateOrder }));
    const client = createTasksClient({ baseUrl: "https://tasks.example", fetch: recorder.fetch });
    const input = {
      title: "Build a page",
      description: "Build a working page",
      policyFamily: "general-digital" as const,
      shape: "task" as const,
    };
    expect(await client.post(input, { idempotencyKey: KEY })).toEqual({ workOrder: privateOrder });
    expect(await requestBody(recorder.requests[0]!)).toEqual(input);
    await expect(
      client.post({ ...input, fund: true }, { idempotencyKey: KEY }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    expect(recorder.requests).toHaveLength(1);
  });
  it("records check-ins, reads pending actions and withdraws without a signature", async () => {
    const { v2Checkins, v2Pending } = await import("./fixtures/tasks-v2.js");
    const withdrawn = { ...proposal, state: "withdrawn" };
    const recorder = recordedFetch(
      json(v2Checkins),
      json(v2Pending),
      json({ proposal: withdrawn }),
    );
    const client = createTasksClient({
      baseUrl: "https://tasks.example",
      token: "token",
      fetch: recorder.fetch,
    });
    expect(
      await client.checkin(
        ID,
        { status: "on-track", note: "Shortlist ready" },
        { idempotencyKey: KEY },
      ),
    ).toEqual(v2Checkins);
    expect(await client.pending()).toEqual(v2Pending);
    expect(
      await client.submit(ID, { withdraw: true, proposalId: OTHER_ID }, { idempotencyKey: KEY }),
    ).toEqual({ proposal: withdrawn });
    expect(recorder.requests.map((r) => [r.method, new URL(r.url).pathname])).toEqual([
      ["POST", `/v1/work-orders/${ID}/checkins`],
      ["GET", "/v1/me/pending-actions"],
      ["DELETE", `/v1/work-orders/${ID}/proposals/${OTHER_ID}`],
    ]);
    expect(recorder.requests[2]!.headers.get("idempotency-key")).toBe(KEY);
    expect(await recorder.requests[2]!.text()).toBe("");
  });
  it("keeps typed pending actions when the server adds an unknown action kind", async () => {
    const { v2Pending } = await import("./fixtures/tasks-v2.js");
    const answer = {
      orderId: ID,
      title: "Audit an API",
      action: "answer",
      role: "poster",
      clientVerb: "answer",
      summary: "2 unanswered questions",
      deepLink: `/tasks/${ID}#task-questions-title`,
    };
    const consent = [
      {
        orderId: ID,
        title: "Audit an API",
        action: "request-consent",
        role: "poster",
        clientVerb: "award",
        label: "Ask a provider to sign",
        dueAt: "2030-01-02T00:00:00.000Z",
        deepLink: `/orders/${ID}`,
      },
      {
        orderId: ID,
        title: "Audit an API",
        action: "sign-consent",
        role: "worker",
        clientVerb: "sign",
        dueAt: "2030-01-02T00:00:00.000Z",
        deepLink: `/orders/${ID}`,
      },
    ];
    const future = { action: "future-action", newField: true };
    const expected = [...v2Pending.pendingActions, answer, ...consent];
    const recorder = recordedFetch(json({ pendingActions: [future, ...expected] }));
    const result = await createTasksClient({
      baseUrl: "https://tasks.example",
      fetch: recorder.fetch,
    }).pending();

    expect(result.pendingActions).toEqual(expected);
    expectTypeOf<(typeof result.pendingActions)[number]["action"]>().toEqualTypeOf<
      | "award"
      | "release"
      | "deliver"
      | "counter-evidence"
      | "checkin"
      | "judge"
      | "none"
      | "answer"
      | "request-consent"
      | "sign-consent"
      | "cancel-offer"
      | "pick_winners"
    >();
    expectTypeOf<TaskNextAction["action"]>().toEqualTypeOf<
      (typeof result.pendingActions)[number]["action"]
    >();
    expectTypeOf<TaskNextAction["amountBaseUnits"]>().toEqualTypeOf<string | undefined>();
  });
  it("keeps the cancel-and-refund action of a funded task past its award cutoff", async () => {
    // The entry vAPI sends (pending-actions.service.ts in the vAPI app): no amount, no due date.
    const cancelOffer = {
      orderId: ID,
      title: "Audit an API",
      role: "poster",
      action: "cancel-offer",
      clientVerb: "cancel",
      label: "Cancel and refund",
      deepLink: `/orders/${ID}`,
    };
    const result = await createTasksClient({
      baseUrl: "https://tasks.example",
      fetch: recordedFetch(json({ pendingActions: [cancelOffer] })).fetch,
    }).pending();

    expect(result.pendingActions).toEqual([cancelOffer]);
  });
  it.each(["cancel-offer", "pick_winners"])(
    "reads a task whose next action is %s",
    async (action) => {
      const value = { workOrder: privateOrder, lifecycle: null, nextAction: { action } };
      const client = createTasksClient({
        baseUrl: "https://tasks.example",
        fetch: recordedFetch(json(value)).fetch,
      });

      expect(await client.show(ID)).toEqual(value);
    },
  );
  it("still reads a task when vAPI names a next action this client does not know", async () => {
    const future = { action: "future-action", newField: true };
    const client = createTasksClient({
      baseUrl: "https://tasks.example",
      fetch: recordedFetch(
        json({ workOrder: { ...privateOrder, nextAction: future }, nextAction: future }),
      ).fetch,
    });

    const result = await client.show(ID);

    expect(result.workOrder.id).toBe(ID);
    // null: there is an action this version cannot name. An absent field stays absent.
    expect(result.nextAction).toBeNull();
    expect(result.workOrder.nextAction).toBeNull();
    expect(result.lifecycle).toBeUndefined();
  });
  it("rejects a known next action with a malformed field", async () => {
    const client = createTasksClient({
      baseUrl: "https://tasks.example",
      fetch: recordedFetch(
        json({ workOrder: privateOrder, nextAction: { action: "release", dueAt: "tomorrow" } }),
      ).fetch,
    });

    await expect(client.show(ID)).rejects.toMatchObject({
      code: "invalid_response",
      message: expect.stringContaining("nextAction.dueAt"),
    });
  });
  it("refuses a next action that vAPI sends as null", async () => {
    // null is this client's own reading of an unknown name; vAPI always names an action.
    const client = createTasksClient({
      baseUrl: "https://tasks.example",
      fetch: recordedFetch(json({ workOrder: privateOrder, nextAction: null })).fetch,
    });

    await expect(client.show(ID)).rejects.toMatchObject({
      code: "invalid_response",
      message: expect.stringContaining("nextAction"),
    });
  });
  it.each(["unfunded", "funded"] as const)(
    "reads the expiry of a task that was %s at its award cutoff",
    async (taskExpired) => {
      const client = createTasksClient({
        baseUrl: "https://tasks.example",
        fetch: recordedFetch(json({ workOrder: { ...privateOrder, taskExpired } })).fetch,
      });

      const { workOrder } = await client.getOrder(ID);

      expect(workOrder.taskExpired).toBe(taskExpired);
      expectTypeOf(workOrder.taskExpired).toEqualTypeOf<"unfunded" | "funded" | undefined>();
    },
  );
  it("still reads a task when vAPI names an expiry this client does not know", async () => {
    const client = createTasksClient({
      baseUrl: "https://tasks.example",
      fetch: recordedFetch(json({ workOrder: { ...privateOrder, taskExpired: "future" } })).fetch,
    });

    const { workOrder } = await client.getOrder(ID);

    expect(workOrder.id).toBe(ID);
    expect(workOrder.taskExpired).toBeUndefined();
  });
  it.each([
    [409, "task_expired", "This task expired before the poster hired a provider."],
    [
      503,
      "task_window_unavailable",
      "Could not check whether this task still accepts offers. Try again.",
    ],
  ])("reports an offer refused with %i %s as vAPI worded it", async (status, code, message) => {
    const client = createTasksClient({
      baseUrl: "https://tasks.example",
      fetch: recordedFetch(json({ code, message, error: { code, message } }, { status })).fetch,
    });

    const offer = {
      signedPayload: {
        version: "work-proposal-v1",
        workOrderId: ID,
        providerAddress: ADDRESS,
        pricingModel: "fixed",
        milestones: [scopeTerms()],
      },
      signature: SIGNATURE,
    } satisfies ProposeInput;

    await expect(client.propose(ID, offer, { idempotencyKey: KEY })).rejects.toMatchObject({
      status,
      serverCode: code,
      message,
    });
  });
  it.each([
    "https://another.example/",
    "//another.example/",
    "/\\another.example/",
    "/\t/another.example/",
    "/login",
    `/tasks/${ID}`,
    `/tasks/${ID}#other`,
    "/tasks/vendors/profile#task-questions-title",
    "/orders/../login",
    "/orders/%2e%2e",
    "/orders/foo%2fbar",
  ])("rejects a pending action with an unsupported deep link %j", async (deepLink) => {
    const { v2Pending } = await import("./fixtures/tasks-v2.js");
    const recorder = recordedFetch(
      json({
        pendingActions: [{ ...v2Pending.pendingActions[0], deepLink }],
      }),
    );
    const client = createTasksClient({ baseUrl: "https://tasks.example", fetch: recorder.fetch });
    await expect(client.pending()).rejects.toMatchObject({
      code: "invalid_response",
      message: expect.stringContaining("deepLink"),
    });
  });
  it.each([
    ["answer", `/orders/${OTHER_ID}`],
    ["answer", `/tasks/${OTHER_ID}#task-questions-title`],
    ["answer", `/orders/${ID}`],
    ["deliver", `/orders/${OTHER_ID}`],
    ["deliver", `/tasks/${ID}#task-questions-title`],
  ])("rejects a pending %s link to %s", async (action, deepLink) => {
    const recorder = recordedFetch(
      json({
        pendingActions: [
          { orderId: ID, title: "Audit", role: "poster", clientVerb: action, action, deepLink },
        ],
      }),
    );
    const client = createTasksClient({ baseUrl: "https://tasks.example", fetch: recorder.fetch });
    await expect(client.pending()).rejects.toMatchObject({
      code: "invalid_response",
      message: expect.stringContaining("deepLink"),
    });
  });
  it("recognizes the standard fund challenge and falls back for an unavailable route", async () => {
    const recorder = recordedFetch(
      json({ accepts: [] }, { status: 402 }),
      json({}, { status: 404 }),
      new Response(null, { status: 302, headers: { location: "http://127.0.0.1/" } }),
    );
    const client = createTasksClient({ baseUrl: "https://tasks.example", fetch: recorder.fetch });
    expect((await client.fundingChallenge(ID))?.response.status).toBe(402);
    expect(await client.fundingChallenge(ID)).toBeNull();
    await expect(client.fundingChallenge(ID)).rejects.toMatchObject({ status: 302 });
    expect(recorder.requests[0]!.redirect).toBe("manual");
  });
});

describe("plain show and status keep unrevealed ballots out (hosted echoes)", () => {
  const SALT = `0x${"5a".repeat(32)}`;
  const SPLIT = "40000000";
  // DisputeResolverV3 revealVote selector followed by its arguments, as a prepared reveal plan.
  const REVEAL = `0x583b7b7c${"00".repeat(31)}02${SALT.slice(2)}`;
  const echo = () => ({
    write: { action: "reveal-vote", i: 0, outcome: 2, toWorker: SPLIT, salt: SALT },
    operation: {
      id: OTHER_ID,
      kind: "tasks-v2-write",
      state: "prepared",
      step: "v2-reveal-vote",
      plan: { step: "v2-reveal-vote", to: ADDRESS, data: REVEAL, value: "0" },
    },
    steps: [{ kind: "v2-commit-vote", data: `0x1234${"ab".repeat(32)}`, outcome: 1 }],
    nested: { deeper: [{ salt: SALT }], raw: REVEAL },
  });
  const revealed = { reviewer: ADDRESS, outcome: 2, toWorker: SPLIT, revealed: true };
  const context = (fetch: typeof globalThis.fetch) => ({
    client: createTasksClient({ baseUrl: "https://tasks.example", fetch, token: "tasks-token" }),
    chain: missingTasksChain,
    baseUrl: "https://tasks.example",
    randomUUID: () => KEY,
    signInHint: "Run vapi login.",
  });
  const leaks = (value: unknown) => {
    const text = JSON.stringify(value);
    return {
      salt: text.toLowerCase().includes(SALT.slice(2, 18)),
      reveal: text.toLowerCase().includes("0x583b7b7c"),
      write: text.includes('"reveal-vote","i":0,"outcome"'),
    };
  };
  const clean = { salt: false, reveal: false, write: false };

  it("removes a nested prepared reveal from show and keeps revealed chain votes", async () => {
    const { fetch } = recordedFetch(
      json({
        workOrder: {
          ...privateOrder,
          debug: echo(),
          v2State: { escrow: ADDRESS, votes: [revealed] },
        },
        prepared: echo(),
      }),
    );
    const result = (await showTask(context(fetch), { id: ID, signedIn: true })) as unknown as {
      workOrder: Record<string, unknown> & { v2State: unknown; debug: Record<string, unknown> };
    };
    expect(leaks(result)).toEqual(clean);
    expect(result.workOrder.v2State).toEqual({ escrow: ADDRESS, votes: [revealed] });
    expect(result.workOrder.debug.operation).toMatchObject({
      step: "v2-reveal-vote",
      plan: { data: "[redacted: reveal calldata]" },
    });
    expect(result.workOrder.debug.write).toEqual({ action: "reveal-vote", i: 0 });
    expect(result.workOrder).toMatchObject({ id: ID, title: privateOrder.title });
  });

  it("removes nested salts and vote calldata from status chain state and events", async () => {
    const { fetch } = recordedFetch(
      json({ workOrderId: ID, milestones: [], observedAt: NOW, pending: { vote: echo() } }),
      json({
        events: [
          { sequence: 2, type: "v2.prepared", at: NOW, actor: ADDRESS, payload: echo() },
          { sequence: 1, type: "v2.revealed", at: NOW, actor: ADDRESS, payload: revealed },
        ],
        nextAfter: 2,
      }),
    );
    const result = (await taskStatus(context(fetch), { id: ID, signedIn: true })) as {
      chainState: unknown;
      events: { sequence: number; payload: unknown }[] | null;
    };
    expect(leaks(result)).toEqual(clean);
    expect(result.events?.map((e) => e.sequence)).toEqual([1, 2]);
    // Outside v2State a ballot-shaped object loses its vote, even a revealed one.
    expect(result.events?.[0]!.payload).toEqual({ reviewer: ADDRESS, revealed: true });
    expect(result.chainState).toMatchObject({ workOrderId: ID, observedAt: NOW });
  });

  it("withholds an echoed vote in show and status HTTP and transport errors", async () => {
    const body = `prepared reveal {"salt":"${SALT}","toWorker":"${SPLIT}"}`;
    for (const read of ["show", "status"] as const)
      for (const mode of ["http", "transport"] as const) {
        const fetch = vi.fn(async () => {
          if (mode === "transport") throw new TypeError(`fetch failed: ${body}`);
          return json({ error: { code: "echo", message: body } }, { status: 500 });
        }) as unknown as typeof globalThis.fetch;
        const error = await (
          read === "show"
            ? showTask(context(fetch), { id: ID, signedIn: true })
            : taskStatus(context(fetch), { id: ID, signedIn: true })
        ).catch((caught: unknown) => caught as Error & { code: string; details?: unknown });
        const text = JSON.stringify({
          code: (error as { code?: string }).code,
          message: (error as Error).message,
          details: (error as { details?: unknown }).details,
        });
        expect(text, `${read} ${mode}`).not.toContain(SALT.slice(2, 18));
        expect(text, `${read} ${mode}`).not.toContain(SPLIT);
        expect(error, `${read} ${mode}`).toMatchObject(
          mode === "http"
            ? { code: "echo", message: expect.stringContaining("(HTTP 500)") }
            : { code: "network", message: expect.stringContaining("withheld") },
        );
      }
  });

  it.each([
    [SALT.slice(2), undefined],
    ["9".repeat(64), undefined],
    ["Thu, 08 Oct 2026 12:01:00 GMT vote", undefined],
    ["60", "60"],
    ["0".repeat(64), "0"],
    ["Thu, 08 Oct 2026 12:01:00 GMT", "Thu, 08 Oct 2026 12:01:00 GMT"],
    ["Sunday, 06-Nov-94 08:49:37 GMT", "Sunday, 06-Nov-94 08:49:37 GMT"],
    ["Sun Nov  6 08:49:37 1994", "Sun Nov  6 08:49:37 1994"],
  ])(
    "only includes a valid Retry-After in show and status errors for %j",
    async (retryAfter, expected) => {
      for (const read of [showTask, taskStatus]) {
        for (const signedIn of [true, false]) {
          const { fetch } = recordedFetch(
            json(
              { error: { code: "busy", message: `Pending vote ${SALT}` } },
              {
                status: 429,
                headers: { "Retry-After": retryAfter },
              },
            ),
          );
          await expect(read(context(fetch), { id: ID, signedIn })).rejects.toMatchObject({
            code: "busy",
            message: expect.stringContaining("withheld"),
            details: expected === undefined ? undefined : { retryAfter: expected },
          });
        }
      }
    },
  );

  it("checks Retry-After in errors already mapped by an injected read adapter", async () => {
    const ctx = context(recordedFetch().fetch);
    const client = {
      ...ctx.client,
      show: vi.fn().mockRejectedValue(
        new TaskOperationError("busy", "Server busy", undefined, {
          retryAfter: SALT.slice(2),
          attempts: 2,
        }),
      ),
    };
    await expect(showTask({ ...ctx, client }, { id: ID, signedIn: true })).rejects.toMatchObject({
      code: "busy",
      message: "Server busy",
      details: { attempts: 2 },
    });
    await expect(
      showTask({ ...ctx, client }, { id: ID, signedIn: true }),
    ).rejects.not.toHaveProperty("details.retryAfter");
  });

  it("redacts stringified and unlabelled ballot echoes but keeps tx hashes and v2State votes", async () => {
    const TX = `0x${"9c".repeat(32)}`;
    const stringified = JSON.stringify({ salt: SALT, outcome: 2, toWorker: SPLIT });
    const { fetch } = recordedFetch(
      json({
        workOrder: {
          ...privateOrder,
          debug: stringified,
          note: `retry with salt=${SALT}`,
          pending: { salt: SALT, outcome: 2, toWorker: SPLIT },
          sealed: { outcome: 1, commitment: HASH },
          lastTransactionHash: TX,
          v2State: { escrow: ADDRESS, votes: [revealed], raw: stringified },
        },
      }),
      json({
        workOrderId: ID,
        milestones: [],
        observedAt: NOW,
        transactionHash: TX,
        log: [stringified, { toWorker: SPLIT, vote: "split" }],
      }),
      json({ events: [], nextAfter: 0 }),
    );
    const shown = (await showTask(context(fetch), { id: ID, signedIn: true })) as unknown as {
      workOrder: Record<string, unknown>;
    };
    expect(shown.workOrder).toMatchObject({
      debug: "[redacted]",
      note: "[redacted]",
      pending: {},
      sealed: { commitment: HASH },
      lastTransactionHash: TX,
      v2State: { escrow: ADDRESS, votes: [revealed], raw: stringified },
    });
    expect(JSON.stringify({ ...shown.workOrder, v2State: null })).not.toContain(SPLIT);
    const status = (await taskStatus(context(fetch), { id: ID, signedIn: true })) as {
      chainState: Record<string, unknown>;
    };
    expect(status.chainState).toMatchObject({
      transactionHash: TX,
      log: ["[redacted]", { vote: "split" }],
    });
    expect(JSON.stringify(status)).not.toContain(SPLIT);
  });

  it("withholds outcome-only ballot messages and unsafe server codes in show and status", async () => {
    const cases = [
      { code: "echo", message: "Pending ballot outcome: 2", expected: "echo" },
      { code: "a5".repeat(32), message: "Server error", expected: "http_500" },
      { code: SALT.slice(2), message: "Server error", expected: "http_500" },
      { code: "Vote-Echo.1", message: "Server error", expected: "http_500" },
    ];
    for (const read of ["show", "status"] as const)
      for (const item of cases) {
        const fetch = vi.fn(async () =>
          json({ error: { code: item.code, message: item.message } }, { status: 500 }),
        ) as unknown as typeof globalThis.fetch;
        const error = (await (
          read === "show"
            ? showTask(context(fetch), { id: ID, signedIn: true })
            : taskStatus(context(fetch), { id: ID, signedIn: true })
        ).catch((caught: unknown) => caught)) as Error & { code: string };
        expect(error.code, `${read} ${item.code}`).toBe(item.expected);
        expect(error.message, `${read} ${item.code}`).not.toContain("outcome");
        expect(JSON.stringify({ code: error.code, message: error.message })).not.toMatch(
          /[0-9a-f]{64}/iu,
        );
        expect(error.message).toContain("(HTTP 500)");
      }
  });

  it("keeps ordinary hosted errors and the signed-out read unchanged", async () => {
    const fetch = vi.fn(async () =>
      json(
        { error: { code: "work_order_not_found", message: "Work order not found" } },
        {
          status: 404,
        },
      ),
    ) as unknown as typeof globalThis.fetch;
    await expect(showTask(context(fetch), { id: ID, signedIn: true })).rejects.toMatchObject({
      code: "work_order_not_found",
      message: "Work order not found",
    });
    const task = { id: ID, title: "Audit", receiptUrl: null, extra: { salt: SALT } };
    const client = { publicTask: vi.fn().mockResolvedValue(task) } as unknown as TasksClient;
    const shown = await showTask({ ...context(fetch), client }, { id: ID, signedIn: false });
    expect(shown).toEqual({
      task: { id: ID, title: "Audit", receiptUrl: null, extra: {} },
      lifecycle: null,
      nextAction: { action: "none" },
    });
  });
});

describe("share transport", () => {
  const variant = {
    text: "Just got paid 5 USDC.",
    imageUrl: "https://tasks.example/receipt/og.png",
    receiptUrl: "https://tasks.example/receipt",
  };
  const share = { ...variant, role: "worker" };
  const shareVariants = { worker: share, poster: { ...variant, text: "Just paid 5 USDC." } };

  it.each([
    { name: "valid", fields: { share, shareVariants }, expected: { share, shareVariants } },
    { name: "absent", fields: {}, expected: {} },
    {
      name: "malformed",
      fields: { share: { ...share, role: "outsider" }, shareVariants: [] },
      expected: {},
    },
    {
      name: "insecure",
      fields: {
        share: { ...share, receiptUrl: "http://tasks.example/receipt" },
        shareVariants: {
          ...shareVariants,
          worker: { ...share, imageUrl: "https://user:secret@tasks.example" },
        },
      },
      expected: {},
    },
  ])("parses milestone views with $name share fields", async ({ fields, expected }) => {
    const recorder = recordedFetch(
      json({
        workOrder: {
          ...privateOrder,
          milestones: [{ ...milestone, state: "released", ...fields }],
        },
      }),
    );
    const result = await createTasksClient({
      baseUrl: "https://tasks.example",
      fetch: recorder.fetch,
    }).getOrder(ID);
    const milestones = result.workOrder.milestones;
    expect(milestones).toEqual([{ ...milestone, state: "released", ...expected }]);
    if (fields.share === undefined && Array.isArray(milestones))
      expect(milestones[0]).not.toHaveProperty("share");
  });

  it("parses optional cards in escrow responses, V2 writes and V2 lifecycle milestones", () => {
    const fields = { share, shareVariants };
    expect(
      tasksResponseSchemas.releaseEscrow.parse({
        ...operation,
        milestone: { ...operation.milestone, ...fields },
      }).milestone,
    ).toMatchObject(fields);

    const v2 = {
      orderId: ID,
      operation: {
        id: OTHER_ID,
        kind: "tasks-v2-write",
        state: "confirmed",
        step: "v2-approve",
        expectedActor: ADDRESS,
        transactionHash: HASH,
        plan: null,
      },
      milestone: { id: OTHER_ID, ...fields },
    };
    expect(taskV2OperationResponseSchema.parse(v2).milestone).toEqual(v2.milestone);
    expect(taskV2OperationResponseSchema.parse({ ...v2, share: false }).share).toBeUndefined();

    const lifecycle = {
      shape: "task",
      state: "Settled",
      milestones: [{ id: OTHER_ID, status: "released", amountBaseUnits: "5000000", ...fields }],
    };
    expect(taskLifecycleSchema.parse(lifecycle)).toEqual(lifecycle);
    expect(
      taskLifecycleSchema.parse({
        ...lifecycle,
        milestones: [{ ...lifecycle.milestones[0], share: false, shareVariants: "old server" }],
      }),
    ).toMatchObject({ milestones: [{ id: OTHER_ID, share: undefined, shareVariants: undefined }] });
  });

  it("patches only the share setting with the poster bearer", async () => {
    const recorder = recordedFetch(json({ share: { public: false } }));
    const client = createTasksClient({
      baseUrl: "https://tasks.example",
      token: "poster",
      fetch: recorder.fetch,
    });
    await expect(client.setShare(ID, { public: true })).resolves.toEqual({
      share: { public: false },
    });
    const [request] = recorder.requests;
    expect(request?.method).toBe("PATCH");
    expect(request?.url).toBe(`https://tasks.example/v1/work-orders/${ID}`);
    expect(request?.headers.get("authorization")).toBe("Bearer poster");
    expect(request?.headers.has("idempotency-key")).toBe(false);
    expect(await request?.text()).toBe('{"share":{"public":true}}');

    const invalid = { public: true, other: true };
    await expect(async () => client.setShare(ID, invalid)).rejects.toMatchObject({
      code: "invalid_input",
    });
    expect(recorder.requests).toHaveLength(1);
  });

  it.each([
    [{ code: "share_on_child_order", parentOrderId: OTHER_ID }, OTHER_ID],
    [{ error: { code: "share_on_child_order", parentOrderId: OTHER_ID } }, OTHER_ID],
    [
      { parentOrderId: ID, error: { code: "share_on_child_order", parentOrderId: OTHER_ID } },
      OTHER_ID,
    ],
    [{ parentOrderId: ID, error: { code: "share_on_child_order", parentOrderId: 42 } }, ID],
    [{ code: "share_on_child_order", parentOrderId: "--public" }, undefined],
  ])("exposes only validated parent order IDs from conflicts", async (body, parentOrderId) => {
    const recorder = recordedFetch(Response.json(body, { status: 409 }));
    const client = createTasksClient({ baseUrl: "https://tasks.example", fetch: recorder.fetch });
    await expect(client.setShare(ID, { public: false })).rejects.toMatchObject({
      status: 409,
      serverCode: "share_on_child_order",
      parentOrderId,
    });
  });

  it("decodes a nested string parent ID before the flat field", () => {
    expect(
      parseTasksRefusal(
        JSON.stringify({ parentOrderId: ID, error: { parentOrderId: "--public" } }),
      ),
    ).toMatchObject({ parentOrderId: "--public" });
  });
});

describe("hiring a service package", () => {
  const baseUrl = "https://tasks.example";
  const selection = {
    offerId: OTHER_ID,
    packageTier: "standard",
    title: publicOrder.title,
    brief: publicOrder.description,
    policyFamily: "software-api",
  } as const;
  const call = { idempotencyKey: KEY };
  const draft = { error: { code: "draft_saved" }, draftId: ID, url: baseUrl + "/orders/" + ID };

  it("creates an invited order using only package selection and replays with the same key", async () => {
    const workOrder = { ...privateOrder, invitedProviderAddress: OTHER_ADDRESS };
    const { fetch, requests } = recordedFetch(json({ workOrder }), json({ workOrder }));
    const client = createTasksClient({ baseUrl, fetch, token: "account-token" });
    for (let i = 0; i < 2; i++) {
      await expect(client.hire(selection, call)).resolves.toMatchObject({
        action: "created",
        workOrder: { id: ID },
      });
    }
    expect(requests).toHaveLength(2);
    for (const request of requests) {
      expect(request.url).toBe(baseUrl + "/v1/work-orders");
      expect(request.method).toBe("POST");
      expect(request.headers.get("Authorization")).toBe("Bearer account-token");
      expect(request.headers.get("Idempotency-Key")).toBe(KEY);
      expect(await request.json()).toEqual({
        listingId: OTHER_ID,
        packageTier: "standard",
        title: selection.title,
        brief: selection.brief,
        policyFamily: "software-api",
      });
    }
  });

  it.each([true, false])("accepts a saved post with draft %s", async (explicit) => {
    const { fetch, requests } = recordedFetch(json(draft, { status: 409 }));
    const client = createTasksClient({ baseUrl, fetch, token: "agent-token" });
    const input = {
      title: "Build a page",
      description: "Build a working page",
      policyFamily: "software-api",
      ...(explicit ? { draft: true } : {}),
    } as const;
    await expect(client.createOrder(input, call)).resolves.toEqual({
      action: "draft_saved",
      draftId: ID,
      url: draft.url,
    });
    expect(await requests[0]!.json()).toEqual(input);
  });
  it("keeps the token out of a network error from a custom fetch", async () => {
    const client = createTasksClient({
      baseUrl,
      token: "account-token",
      fetch: async (_url, init) => {
        const sent = new Headers(init?.headers).get("Authorization");
        throw new Error(`failed with ${sent}`);
      },
    });
    await expect(client.hire(selection, call)).rejects.toMatchObject({
      code: "network",
      message: "The task request failed.",
    });
  });
  it("identifies a public order created despite draft", async () => {
    const { fetch } = recordedFetch(json({ workOrder: privateOrder }));
    const client = createTasksClient({ baseUrl, fetch });
    await expect(
      client.createOrder(
        {
          title: "Build a page",
          description: "Build a working page",
          policyFamily: "software-api",
          draft: true,
        },
        call,
      ),
    ).rejects.toThrow(new RegExp(ID, "u"));
  });

  it("rejects an off-origin saved post without exposing the refusal", async () => {
    const { fetch } = recordedFetch(
      json(
        { ...draft, url: "https://other.example/orders/" + ID, message: "private-token" },
        { status: 409 },
      ),
    );
    const client = createTasksClient({ baseUrl, fetch, token: "private-token" });
    await expect(
      client.createOrder(
        {
          title: "Build a page",
          description: "Build a working page",
          policyFamily: "software-api",
          draft: true,
        },
        call,
      ),
    ).rejects.toMatchObject({ code: "invalid_response", message: "Invalid saved task draft." });
  });
  it("recognizes only a validated owner draft and discards the raw hosted text", async () => {
    const { fetch } = recordedFetch(json({ ...draft, message: "agent-token" }, { status: 409 }));
    const client = createTasksClient({ baseUrl, fetch, token: "agent-token" });
    await expect(client.hire(selection, call)).resolves.toEqual({
      action: "draft_saved",
      draftId: ID,
      url: draft.url,
    });
  });

  it.each([
    [draft.url + "?token=bad", "agent-token"],
    ["https://other.example/orders/" + ID, "agent-token"],
    [baseUrl + "/orders/" + OTHER_ID, "agent-token"],
    [draft.url, ID],
  ])("rejects a mismatched or unsafe draft link %s", async (url, token) => {
    const { fetch } = recordedFetch(json({ ...draft, url }, { status: 409 }));
    await expect(
      createTasksClient({ baseUrl, fetch, token }).hire(selection, call),
    ).rejects.toMatchObject({ code: "invalid_response" });
  });

  it.each([
    { brief: "short" },
    { brief: "x".repeat(8001) },
    { offerId: "bad" },
    { packageTier: "custom" },
    { title: "x" },
    { fund: true },
    { amountBaseUnits: "7" },
  ])("refuses invalid input or price overrides before posting %j", async (change) => {
    const { fetch } = recordedFetch();
    const client = createTasksClient({ baseUrl, fetch });
    await expect(
      client.hire({ ...selection, ...change } as typeof selection, call),
    ).rejects.toMatchObject({ code: "invalid_input" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    [404, "offer_not_active"],
    [409, "offer_terms_changed"],
    [409, "idempotency_conflict"],
    [403, "agent_cannot_fund"],
    [503, "v2_writes_disabled"],
  ] as const)("preserves HTTP %i %s", async (status, code) => {
    const { fetch } = recordedFetch(json({ ...draft, error: { code } }, { status }));
    await expect(createTasksClient({ baseUrl, fetch }).hire(selection, call)).rejects.toMatchObject(
      { status, serverCode: code },
    );
  });

  it("does not mistake a regular public listing for an invited order", async () => {
    const { fetch } = recordedFetch(json({ workOrder: privateOrder }));
    await expect(createTasksClient({ baseUrl, fetch }).hire(selection, call)).rejects.toMatchObject(
      { code: "invalid_response" },
    );
  });
});
