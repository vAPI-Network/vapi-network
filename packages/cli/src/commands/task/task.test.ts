import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";
import { getAddress, verifyMessage } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { WalletStore, type SecretStore } from "@vapi-network/core";
import { agentSecretAccounts } from "@vapi-network/core/agent-link";
import {
  canonicalJson,
  bountySubmissionHash,
  checkinResponseSchema,
  pendingActionsResponseSchema,
  taskTermsSchema,
  taskLifecycleSchema,
  createTasksClient,
  createTaskV2Executor,
  getTrustedTasksV2Deployment,
  TaskOperationError,
  TasksClientError,
  createPendingTransactions,
  POOL_HUMAN_CHECK,
  freezeScopeTerms,
  missingTasksChain,
  prepareDeliveryManifest,
  publicTaskDetailSchema,
  safeTasksChainError,
  TasksChainError,
  TasksChainUnavailableError,
  type GetOrderResponse,
  type TaskMilestone,
  type TasksClient,
  type TasksChain,
  type TasksChainResult,
  type TasksClientOptions,
} from "@vapi-network/core/tasks";
import { HELP, runCli, parseArguments, type CliDependencies } from "../../cli.js";
import { parseTaskDuration, taskContext } from "./task-context.js";
import { TASK_HELP } from "./task.js";

import { acceptedV2TermsHash } from "../../../../core/src/tasks/v2-plan-guard.js";
import { searchBoard } from "../../../../core/src/tasks/fixtures/search-board.js";
import {
  fundingFallbackCases,
  refusedFunding,
  poolPostFunding,
  postedCutoffCases,
} from "../../../../core/src/tasks/fixtures/pool-post-funding.js";

const ID = "11111111-1111-4111-8111-111111111111";
const PROPOSAL_ID = "22222222-2222-4222-8222-222222222222";
const KEY = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const FILE_ID = "33333333-3333-4333-8333-333333333333";
const ADDRESS = "0x1111111111111111111111111111111111111111";
const ESCROW = "0x2222222222222222222222222222222222222222";
const NOW = new Date("2026-10-08T12:00:00.000Z");
const BRIEF = "Build a page with a working contact form.";
const scopeProposer = privateKeyToAccount(`0x${"11".repeat(32)}`);
let scopeSignature = `0x${"cd".repeat(65)}`;
beforeAll(async () => {
  scopeSignature = await scopeProposer.signMessage({
    message: canonicalJson(scopeFixture().signingPayload),
  });
});
const homes: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
});

type PrivateOrderResponse = {
  workOrder: Extract<GetOrderResponse["workOrder"], { version: "work-order-view-v1" }>;
};
type TaskScope = Awaited<ReturnType<TasksClient["getScopes"]>>["scopes"][number];

function privateOrderResponse(response: PrivateOrderResponse): PrivateOrderResponse {
  return response;
}

// Fixtures implement the public client's response types; transport/schema coverage lives in core.
function taskResponse<Method extends keyof TasksClient>(
  response: Awaited<ReturnType<NonNullable<TasksClient[Method]>>>,
): Awaited<ReturnType<NonNullable<TasksClient[Method]>>> {
  return response;
}

function card(state: "open" | "paid" = "open") {
  return {
    id: ID,
    title: "Build a page",
    brief: BRIEF,
    briefFull: BRIEF,
    shape: "task" as const,
    amount: {
      gross: "100000000",
      fee: "5000000",
      net: "95000000",
      asset: "USDC" as const,
      feeBp: 500,
    },
    deadlineAt: null,
    durationSeconds: 172800,
    createdAt: NOW.toISOString(),
    state,
    poster: {
      address: ADDRESS,
      badge: {
        kind: "human" as const,
        source: "none" as const,
        owner: null,
        verifiedWorker: false,
      },
    },
    takers: 0,
    awards: 0,
    maxAwards: 1,
    proofKinds: ["url"],
    audience: "public",
    children: [],
    receiptUrl: state === "paid" ? `https://receipts.example/${ESCROW}` : null,
  };
}

function order() {
  return privateOrderResponse({
    workOrder: {
      version: "work-order-view-v1",
      id: ID,
      state: "open",
      title: "Build a page",
      description: BRIEF,
      policyFamily: "general-digital",
      listingDeliveryTimeSeconds: 172800,
      clientAddress: ADDRESS,
      invitedProviderAddress: null,
      acceptedProposalId: null,
      threadId: null,
      role: "client",
      canFinalize: false,
      proposals: [],
      milestones: [],
      events: [],
      review: null,
      publishedAt: NOW.toISOString(),
      completedAt: null,
      createdAt: NOW.toISOString(),
      updatedAt: NOW.toISOString(),
    },
  });
}

function fakeClient(overrides: Partial<TasksClient> = {}): TasksClient {
  let uploadIndex = 0;
  return {
    board: vi.fn(async () => ({
      pinned: null,
      cards: [card()],
      nextCursor: null,
      numbers: {
        escrowedNow: "100",
        paidOutAllTime: "0",
        tasksSettled: 0,
        agentsActive30d: 1,
        feeBp: 500,
        call: null,
      },
    })),
    publicTask: vi.fn(async () => card()),
    getOrder: vi.fn(async () => order()),
    createOrder: vi.fn(async () => order()),
    configureWebhook: vi.fn(async (_id, input) => ({ webhookUrl: input.url })),
    deployment: vi.fn(async () => ({
      configured: true,
      chainId: 8453,
      network: "eip155:8453",
      feeBp: 500,
      explorerUrl: "https://basescan.org",
      escrowContract: ESCROW,
      feeRouter: ADDRESS,
      usdc: ADDRESS,
      capabilities: { erc3009Funding: true, vapiVerify: false },
      eip3009Domain: null,
      maxEscrowAmountBaseUnits: "500000000",
      defaults: { workDurationSeconds: 172800 },
      verifyReviewPriceBaseUnits: null,
    })),
    propose: vi.fn(async (_id, input) => ({ proposal: { id: PROPOSAL_ID, ...input } })),
    submit: vi.fn(async (_id, input) => ({ proposal: { id: PROPOSAL_ID, ...input } })),
    acceptProposal: vi.fn(async () => order()),
    sendMessage: vi.fn(async (_id, input) => ({ message: { id: "message-1", ...input } })),
    listMessages: vi.fn(async () => ({ messages: [], page: { nextBeforeSeq: null } })),
    uploadFile: vi.fn(async (input) => ({
      file: {
        id:
          uploadIndex++ === 0
            ? FILE_ID
            : `44444444-4444-4444-8444-${String(uploadIndex).padStart(12, "0")}`,
        fileName: input.fileName,
        sha256: "ab".repeat(32),
        sizeBytes: input.bytes.length,
        purpose: "delivery",
        mimeType: "text/plain",
        state: "ready",
        createdAt: NOW.toISOString(),
      },
    })),
    ...overrides,
  } as TasksClient;
}

async function fixture(linked = true, client = fakeClient()) {
  const home = await mkdtemp(join(tmpdir(), "vapi-task-cli-"));
  homes.push(home);
  vi.stubEnv("VAPI_HOME", home);
  const entries = new Map<string, string>();
  const secrets: SecretStore = {
    available: true,
    platform: "darwin",
    description: "test secret store",
    get: async (key) => entries.get(key),
    has: async (key) => entries.has(key),
    set: async (key, value) => {
      entries.set(key, value);
    },
    remove: async (key) => entries.delete(key),
  };
  const store = await WalletStore.open(home, { secrets, env: {}, now: () => NOW });
  await store.create("worker");
  await store.setSpendCaps("worker", { perCallAtomic: "1", perDayAtomic: "200000000" });
  if (linked) {
    await store.setLink("worker", {
      apiBase: "https://api.vapinetwork.ai",
      clientId: "test-worker",
      owner: ADDRESS,
      label: "worker",
      scopes: ["tasks:read", "tasks:write"],
      linkedAt: NOW.toISOString(),
    });
    await secrets.set(
      agentSecretAccounts("worker").tokens,
      JSON.stringify({
        accessToken: "test-bearer",
        refreshToken: "test-refresh",
        expiresAt: NOW.getTime() + 86400000,
        scopes: ["tasks:read", "tasks:write"],
      }),
    );
  }
  const dependencies: CliDependencies = {
    env: {},
    interactive: false,
    secretStore: secrets,
    now: () => NOW,
    fetchImpl: vi.fn(async () => {
      throw new Error("Unexpected network request");
    }),
    tasks: { client, randomUUID: () => KEY },
  };
  return { home, client, dependencies, store, secrets };
}

async function invoke(
  argv: string[],
  dependencies: CliDependencies,
  json = true,
  multipleJsonLines = false,
) {
  const stdout: string[] = [],
    stderr: string[] = [];
  const args =
    ["sign", "fund", "deliver", "release"].includes(argv[0]!) &&
    !argv.includes("--no-wait") &&
    !argv.includes("--timeout")
      ? [...argv, "--no-wait"]
      : argv;
  const code = await runCli(
    ["task", ...args, ...(json ? ["--json"] : [])],
    { stdout: (line) => stdout.push(line), stderr: (line) => stderr.push(line) },
    dependencies,
  );
  const values = json ? stdout.map((line) => JSON.parse(line) as Record<string, unknown>) : [];
  if (json && !multipleJsonLines) expect(stdout).toHaveLength(1);
  return {
    code,
    stdout,
    stderr,
    values,
    value: json ? values.at(-1) : undefined,
  };
}

function milestoneOrder(
  options: {
    role?: "client" | "provider" | "proposer";
    state?: "open" | "awarded" | "completed" | "cancelled";
    escrowState?: "created" | "locked" | "submitted" | "disputed" | "resolved" | null;
    amount?: string;
    milestoneState?: "agreed" | "funded" | "delivered" | "released" | "refunded" | "evaluating";
    resolution?: "release" | "refund" | "split" | null;
  } = {},
) {
  const base = order().workOrder;
  return privateOrderResponse({
    workOrder: {
      ...base,
      role: options.role ?? "client",
      state: options.state ?? "awarded",
      milestones: [
        {
          id: PROPOSAL_ID,
          workOrderId: ID,
          ordinal: 1,
          state: options.milestoneState ?? "agreed",
          terms: {
            version: "work-milestone-terms-v1",
            title: "Build a page",
            description: BRIEF,
            acceptanceCriteria: ["Contact form works"],
            workDurationSeconds: 172800,
            acceptanceWindowSeconds: 604800,
            budget: {
              network: "eip155:8453",
              asset: `eip155:8453/erc20:${ADDRESS}`,
              amountBaseUnits: options.amount ?? "100000000",
            },
            escrow: { protocol: "escrow-v1", contract: ESCROW },
            evidenceRules: { acceptedInputs: ["text"], exactCommitRequired: false },
          },
          termsHash: scopeFixture().termsHash,
          termsFrozenAt: NOW.toISOString(),
          network: "eip155:8453",
          asset: `eip155:8453/erc20:${ADDRESS}`,
          amountBaseUnits: options.amount ?? "100000000",
          escrowProtocol: "escrow-v1",
          escrowContract: ESCROW,
          escrowState: options.escrowState === undefined ? "locked" : options.escrowState,
          resolution: options.resolution ?? null,
          offerDeadlineAt: null,
          workDeadlineAt: null,
          acceptanceDeadlineAt: null,
          dispute: null,
          chainOperation: null,
          artifact: null,
          delivery: null,
          fundingTxHash: null,
          settlementTxHash: null,
          fundedAt: NOW.toISOString(),
          deliveredAt: null,
          settledAt: null,
          createdAt: NOW.toISOString(),
          updatedAt: NOW.toISOString(),
        },
      ],
    },
  });
}

function signingOrder(role: "client" | "provider", self: string) {
  const current = milestoneOrder({ role, escrowState: null });
  const selfAddress = getAddress(self).toLowerCase() as `0x${string}`;
  const terms = scopeFixture().structuredTerms;
  const proposalTerms = {
    version: terms.version,
    title: terms.title,
    description: terms.description,
    acceptanceCriteria: terms.acceptanceCriteria,
    workDurationSeconds: terms.workDurationSeconds,
    acceptanceWindowSeconds: terms.acceptanceWindowSeconds,
    budget: terms.budget,
    escrow: terms.escrow,
    evidenceRules: terms.evidenceRules,
  };
  const proposedMilestones = [proposalTerms];
  return privateOrderResponse({
    workOrder: {
      ...current.workOrder,
      clientAddress: role === "client" ? selfAddress : ADDRESS,
      acceptedProposalId: role === "provider" ? PROPOSAL_ID : null,
      proposals:
        role === "provider"
          ? [
              {
                id: PROPOSAL_ID,
                workOrderId: ID,
                providerAddress: selfAddress,
                state: "accepted",
                signedPayload: {
                  version: "work-proposal-v1",
                  workOrderId: ID,
                  providerAddress: selfAddress,
                  pricingModel: "fixed",
                  milestones: proposedMilestones,
                },
                signature: hex("ab".repeat(65)),
                signatureHash: hex("ab".repeat(32)),
                proposedMilestones,
                acceptedAt: NOW.toISOString(),
                createdAt: NOW.toISOString(),
                updatedAt: NOW.toISOString(),
              },
            ]
          : [],
    },
  });
}

function chainResult(
  state: "funded" | "delivered" | "released" | "refunded" | "disputed" = "funded",
): TasksChainResult {
  const operation = taskResponse<"fundEscrow">({
    operation: {
      id: FILE_ID,
      kind: "escrow-funding",
      state: "confirmed",
      step: "fund-with-authorization",
      expectedActor: ADDRESS,
      transactionHash: `0x${"cd".repeat(32)}`,
      plan: null,
    },
    milestone: { id: PROPOSAL_ID, workOrderId: ID },
  }).operation;
  return {
    txHash: hex("cd".repeat(32)),
    operation,
    milestone: {
      id: PROPOSAL_ID,
      workOrderId: ID,
      state: state === "disputed" ? "evaluating" : state,
      escrowState: "locked",
      resolution: null,
    },
  };
}

function hex(value: string): `0x${string}` {
  return `0x${value}`;
}

function fakeChain(overrides: Partial<TasksChain> = {}): TasksChain {
  return {
    available: true,
    createEscrow: vi.fn(async () => chainResult()),
    fund: vi.fn(async () => chainResult()),
    deliver: vi.fn(async () => chainResult("delivered")),
    release: vi.fn(async () => chainResult("released")),
    refund: vi.fn(async () => chainResult("refunded")),
    dispute: vi.fn(async () => chainResult("disputed")),
    disputeFee: vi.fn(async () => 20_000_000n),
    counterEvidence: vi.fn(async () => chainResult("disputed")),
    resolveUnmatched: vi.fn(async () => chainResult("refunded")),
    signScopeMessage: vi.fn(async (): Promise<`0x${string}`> => hex("ef".repeat(65))),
    ...overrides,
  } satisfies TasksChain;
}

async function writeProfile(
  home: string,
  values: Partial<{
    name: string;
    wallet: string;
    approveAboveUsd: number;
    maxPerTaskUsd: number;
    autoReleaseBelowUsd: number;
  }> = {},
) {
  await mkdir(join(home, "agents"), { recursive: true });
  await writeFile(
    join(home, "agents", `${values.name ?? "builder"}.json`),
    JSON.stringify({
      version: 1,
      name: values.name ?? "builder",
      wallet: values.wallet ?? "worker",
      model: "test",
      instructions: "Complete the task.",
      tools: ["call.search"],
      verifiedOnly: true,
      approveAboveUsd: values.approveAboveUsd ?? 200,
      maxPerTaskUsd: values.maxPerTaskUsd ?? 200,
      autoReleaseBelowUsd: values.autoReleaseBelowUsd ?? 200,
      maxSteps: 12,
      paused: false,
      grants: [],
      createdAt: NOW.toISOString(),
    }),
  );
}

function scopeFixture(proposedByRole: "client" | "provider" = "client"): TaskScope {
  const structuredTerms: TaskScope["structuredTerms"] = {
    version: "work-milestone-terms-v1" as const,
    title: "Build a page",
    description: BRIEF,
    acceptanceCriteria: ["Contact form works"],
    workDurationSeconds: 172800,
    acceptanceWindowSeconds: 604800,
    budget: {
      network: "eip155:8453" as const,
      asset: `eip155:8453/erc20:${ADDRESS}`,
      amountBaseUnits: "100000000",
    },
    escrow: { protocol: "escrow-v1" as const, contract: ESCROW },
    evidenceRules: { acceptedInputs: ["text" as const], exactCommitRequired: false },
    deliverables: ["A working page"],
    revisionCount: 0,
    deadline: NOW.toISOString(),
  };
  const frozen = freezeScopeTerms(structuredTerms, BRIEF);
  return taskResponse<"getScopes">({
    scopes: [
      {
        id: FILE_ID,
        workOrderId: ID,
        trancheOrdinal: 1,
        version: 1,
        state: "proposed",
        structuredTerms,
        brief: BRIEF,
        termsHash: frozen.termsHash,
        proposedByRole,
        proposerAddress: scopeProposer.address,
        proposerSignature: scopeSignature,
        counterpartyAddress: null,
        counterpartySignature: null,
        acceptedAt: null,
        milestoneId: null,
        createdAt: NOW.toISOString(),
        signingPayload: {
          version: "work-scope-signature-v1",
          workOrderId: ID,
          trancheOrdinal: 1,
          scopeVersion: 1,
          termsHash: frozen.termsHash,
        },
      },
    ],
  }).scopes[0]!;
}

const postArgs = [
  "post",
  "--title",
  "Build a page",
  "--brief",
  "-",
  "--amount",
  "100",
  "--deadline",
  "48h",
];

describe("pool claim cutoff and evidence", () => {
  const cutoff = "2026-10-09T12:00:00.000Z";
  const payoutDeadline = "2026-10-10T12:00:00.100Z";
  const poolPost = [
    ...postArgs.slice(0, -1),
    payoutDeadline,
    "--shape",
    "pool",
    "--reward-per-claim",
    "10",
  ];
  const claimId = "33333333-3333-4333-8333-333333333333";
  const fileId = "55555555-5555-4555-8555-555555555555";
  const storageUrl = "https://storage.example/fresh";
  const file = Buffer.from("recorded evidence");
  const digest = createHash("sha256").update(file).digest("hex");
  const media = {
    workOrderId: ID,
    claimId,
    fileId,
    downloadUrl: storageUrl,
    expiresInSeconds: 60,
    mimeType: "image/png",
    sizeBytes: file.length,
    sha256: digest,
  };
  const path = `/v1/work-orders/${ID}/pool/claims`;
  const mediaPath = `${path}/${claimId}/media/${fileId}`;
  const claim = {
    claimId,
    claimant: ADDRESS,
    proof: [],
    checker: { status: "queued" },
    confirmedPayout: null,
    media: [],
  };

  it.each(["2026-10-09T12:00:00Z", "24h"])("posts a normalized cutoff from %s", async (input) => {
    const { dependencies, client } = await fixture();
    dependencies.readStdin = async () => BRIEF;
    expect((await invoke([...poolPost, "--claims-close", input], dependencies)).code).toBe(0);
    expect(client.createOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        claimsCloseAt: cutoff,
        pool: expect.not.objectContaining({ claimsCloseAt: expect.anything() }),
      }),
      { idempotencyKey: KEY },
    );
  });

  it.each([
    ["four fraction digits", "2026-10-09T12:00:00.1234Z"],
    ["UTC offset", "2026-10-09T12:00:00+00:00"],
    ["past", "2026-10-08T11:00:00Z"],
    ["now", "2026-10-08T12:00:00Z"],
    ["equal to the whole-second payout deadline", "2026-10-10T12:00:00Z"],
    ["after the whole-second payout deadline", "2026-10-10T12:00:00.050Z"],
    ["non-pool shape", cutoff],
  ])("rejects a cutoff at %s before any request", async (label, input) => {
    const { dependencies, client } = await fixture();
    dependencies.readStdin = async () => BRIEF;
    const result = await invoke(
      [...(label === "non-pool shape" ? postArgs : poolPost), "--claims-close", input],
      dependencies,
    );
    expect(result.code).toBe(1);
    expect(result.value).toMatchObject({ ok: false, error: { code: "claims_close_invalid" } });
    expect(client.deployment).not.toHaveBeenCalled();
    expect(client.createOrder).not.toHaveBeenCalled();
    expect(dependencies.fetchImpl).not.toHaveBeenCalled();
  });

  it("reports the server cutoff validation code", async () => {
    const createOrder = vi.fn(async () => {
      throw new TasksClientError("http", "Invalid cutoff.", 400, "claims_close_invalid");
    });
    const { dependencies } = await fixture(true, fakeClient({ createOrder }));
    dependencies.readStdin = async () => BRIEF;
    const result = await invoke([...poolPost, "--claims-close", cutoff], dependencies);
    expect(createOrder).toHaveBeenCalledOnce();
    expect(result.code).toBe(1);
    expect(result.value).toMatchObject({ ok: false, error: { code: "claims_close_invalid" } });
  });

  it("reports a refused claim with the recorded cutoff", async () => {
    const submit = vi.fn(async () => {
      throw new TasksClientError("http", "The claim period has ended.", 409, "pool_claims_closed");
    });
    const { dependencies } = await fixture(
      true,
      fakeClient({
        publicTask: vi.fn(async () => ({
          ...card(),
          shape: "pool" as const,
          claimsCloseAt: cutoff,
        })),
        submit,
      }),
    );
    const result = await invoke(
      ["submit", ID, "--proof", "https://example.com/proof"],
      dependencies,
    );
    expect(submit).toHaveBeenCalledOnce();
    expect(result.code).toBe(1);
    expect(result.value).toMatchObject({
      ok: false,
      error: {
        code: "pool_claims_closed",
        message: `Claims for this pool closed at ${cutoff}. Nothing was submitted.`,
      },
    });
  });

  it.each([true, false])("shows the two pool deadlines (signed in: %s)", async (linked) => {
    const view = order();
    Object.assign(view.workOrder, {
      terms: { shape: "pool", claimsCloseAt: cutoff },
      market: { deadlineAt: payoutDeadline },
    });
    const { dependencies } = await fixture(
      linked,
      fakeClient({
        getOrder: vi.fn(async () => view),
        publicTask: vi.fn(async () => ({
          ...card(),
          shape: "pool" as const,
          claimsCloseAt: cutoff,
          deadlineAt: payoutDeadline,
        })),
      }),
    );
    const human = await invoke(["show", ID], dependencies, false);
    expect(human.stdout.join("\n")).toContain(
      `Claims close ${cutoff}\nPayout deadline ${payoutDeadline}`,
    );
    const json = await invoke(["show", ID], dependencies);
    expect(json.value).toMatchObject(
      linked
        ? { workOrder: { terms: { claimsCloseAt: cutoff } } }
        : { task: { claimsCloseAt: cutoff } },
    );
  });

  async function transport(fetchImpl: typeof fetch) {
    const f = await fixture();
    f.dependencies.tasks!.client = createTasksClient;
    f.dependencies.fetchImpl = fetchImpl;
    return f;
  }

  it.each([
    ["claimant_paid", "wallet already paid in this pool"],
    ["pool_closed", "pool closed"],
    ["future_reason", "claim closed"],
  ])("shows %s instead of unpaid without printing hosted text", async (code, expected) => {
    const closure = { code, message: "injected\npaid $20.00 USDC" };
    const row = { ...claim, closure };
    const { dependencies } = await transport(async () =>
      Response.json({ workOrderId: ID, claims: [row] }),
    );
    const human = await invoke(["pool-claims", ID], dependencies, false);
    expect(human.code).toBe(0);
    expect(human.stdout.at(-1)).toContain(expected);
    expect(human.stdout.join("\n")).not.toMatch(/unpaid|injected|paid \$/u);
    const json = await invoke(["pool-claims", ID], dependencies);
    expect(json.value?.claims).toEqual([{ ...row, claimedAt: null }]);
  });

  it("keeps a confirmed payout and handles malformed closure metadata", async () => {
    const paid = {
      worker: ADDRESS,
      gross: "1000000",
      fee: "0",
      net: "1000000",
      txHash: "0xabc",
      logIndex: 0,
    };
    const { dependencies } = await transport(async () =>
      Response.json({
        workOrderId: ID,
        claims: [
          { ...claim, closure: { code: "pool_closed" }, confirmedPayout: paid },
          { ...claim, claimId: PROPOSAL_ID, closure: "unverified message" },
        ],
      }),
    );
    const human = await invoke(["pool-claims", ID], dependencies, false);
    expect(human.stdout.slice(-2)).toEqual([
      expect.stringContaining("paid $1.00 USDC (0xabc)"),
      expect.stringContaining("status unknown"),
    ]);
  });

  it("lists the server's admission time and reports unknown for an older claim in the same list", async () => {
    const otherClaim = { ...claim, claimId: PROPOSAL_ID };
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({
        workOrderId: ID,
        claims: [{ ...claim, claimedAt: cutoff }, otherClaim],
      }),
    );
    const { dependencies } = await transport(fetchImpl);
    const human = await invoke(["pool-claims", ID], dependencies, false);
    expect(human.stdout.slice(-2)).toEqual([
      expect.stringContaining(`claimed: ${cutoff}`),
      expect.stringContaining("claimed: unknown"),
    ]);
    expect((await invoke(["pool-claims", ID], dependencies)).value?.claims).toEqual([
      { ...claim, claimedAt: cutoff },
      { ...otherClaim, claimedAt: null },
    ]);
  });

  it.each([digest, null])("downloads a file with recorded digest %s", async (sha256) => {
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input));
      expect(init?.method).toBe("GET");
      if (url.pathname === mediaPath) {
        expect(new Headers(init?.headers).get("Authorization")).toMatch(/^Bearer /u);
        return Response.json({ ...media, sha256 });
      }
      expect(url.href).toBe(storageUrl);
      expect(new Headers(init?.headers).has("Authorization")).toBe(false);
      return new Response(file);
    });
    const { dependencies, home, store } = await transport(fetchImpl);
    const unlock = vi.spyOn(store, "unlock");
    const out = join(home, "proof.png");
    const result = await invoke(
      ["pool-claim-file", ID, claimId, fileId, "--out", out],
      dependencies,
    );
    expect(result.code).toBe(0);
    expect(result.value).toMatchObject({
      ok: true,
      path: out,
      bytes: file.length,
      contentType: "image/png",
      sha256,
      sha256Verified: sha256 !== null,
    });
    expect(await readFile(out)).toEqual(file);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(unlock).not.toHaveBeenCalled();
  });

  it.each(["size", "digest"])("cleans up a download whose %s does not match", async (failure) => {
    const fetchImpl = vi.fn<typeof fetch>(async (input) =>
      new URL(String(input)).pathname === mediaPath
        ? Response.json({
            ...media,
            ...(failure === "digest"
              ? { sha256: "ab".repeat(32) }
              : { sizeBytes: file.length - 1 }),
          })
        : new Response(file),
    );
    const { dependencies, home } = await transport(fetchImpl);
    const dir = join(home, "evidence");
    await mkdir(dir);
    const result = await invoke(
      ["pool-claim-file", ID, claimId, fileId, "--out", join(dir, "proof.png")],
      dependencies,
    );
    expect(result.code).toBe(1);
    expect(result.value).toMatchObject({ ok: false, error: { code: "media_digest_mismatch" } });
    expect(await readdir(dir)).toEqual([]);
  });

  it("refuses an existing file without force and replaces it with force", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (input) =>
      new URL(String(input)).pathname === mediaPath ? Response.json(media) : new Response(file),
    );
    const { dependencies, home } = await transport(fetchImpl);
    const out = join(home, "proof.png");
    await writeFile(out, "existing");
    const args = ["pool-claim-file", ID, claimId, fileId, "--out", out];
    expect((await invoke(args, dependencies)).code).toBe(1);
    expect(await readFile(out, "utf8")).toBe("existing");
    expect((await invoke([...args, "--force"], dependencies)).code).toBe(0);
    expect(await readFile(out)).toEqual(file);
  });

  it.each([false, true])("publishes evidence with mode 0600 (force: %s)", async (force) => {
    const fetchImpl = vi.fn<typeof fetch>(async (input) =>
      new URL(String(input)).pathname === mediaPath ? Response.json(media) : new Response(file),
    );
    const { dependencies, home } = await transport(fetchImpl);
    const out = join(home, "proof.png");
    const previous = process.umask(0o022);
    try {
      if (force) await writeFile(out, "existing", { mode: 0o600 });
      const result = await invoke(
        ["pool-claim-file", ID, claimId, fileId, "--out", out, ...(force ? ["--force"] : [])],
        dependencies,
      );
      expect(result.code).toBe(0);
      expect(await readFile(out)).toEqual(file);
      expect((await stat(out)).mode & 0o777).toBe(0o600);
    } finally {
      process.umask(previous);
    }
  });

  it.each([
    [
      "short body without a digest",
      { sha256: null },
      () => new Response(file.subarray(0, -1)),
      "media_digest_mismatch",
    ],
    [
      "HTTPS redirect",
      {},
      () => Response.redirect("https://storage.example/redirected"),
      "media_download_failed",
    ],
    [
      "HTTP redirect",
      {},
      () => Response.redirect("http://storage.example/redirected"),
      "pool_claim_media_insecure",
    ],
    [
      "interrupted body",
      {},
      () => {
        let sent = false;
        return new Response(
          new ReadableStream({
            pull(controller) {
              if (sent) controller.error(new Error("Connection interrupted."));
              else {
                sent = true;
                controller.enqueue(file.subarray(0, 4));
              }
            },
          }),
        );
      },
      "media_download_failed",
    ],
    ["wrong claim ID", { claimId: ID }, undefined, "invalid_response"],
    ["wrong file ID", { fileId: ID }, undefined, "invalid_response"],
    [
      "HTTP signed link",
      { downloadUrl: "http://storage.example/fresh", sha256: null },
      undefined,
      "pool_claim_media_insecure",
    ],
  ] as const)(
    "preserves an existing destination after %s",
    async (_label, metadata, body, code) => {
      const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname === mediaPath) return Response.json({ ...media, ...metadata });
        expect(url.href).toBe(storageUrl);
        expect(init?.redirect).toBe("manual");
        return body?.() ?? new Response(file);
      });
      const { dependencies, home } = await transport(fetchImpl);
      const dir = join(home, "evidence");
      await mkdir(dir);
      const out = join(dir, "proof.png");
      await writeFile(out, "existing");
      const result = await invoke(
        ["pool-claim-file", ID, claimId, fileId, "--out", out, "--force"],
        dependencies,
      );
      expect(await readdir(dir)).toEqual(["proof.png"]);
      expect(await readFile(out, "utf8")).toBe("existing");
      expect(fetchImpl).toHaveBeenCalledTimes(body === undefined ? 1 : 2);
      expect(result.code).toBe(1);
      expect(result.value).toMatchObject({ ok: false, error: { code } });
    },
  );

  it.each([
    ["pool_claim_not_found", "pool_claim_not_found"],
    ["pool_claim_media_not_found", "pool_claim_media_not_found"],
    ["task_not_found", "task_not_found"],
    ["unrecognized_404", "pool_claim_media_unsupported"],
    [undefined, "pool_claim_media_unsupported"],
  ])("maps per-file 404 %s to %s", async (serverCode, code) => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      serverCode
        ? Response.json({ error: { code: serverCode, message: "Missing." } }, { status: 404 })
        : new Response("<html>Not found</html>", { status: 404 }),
    );
    const { dependencies } = await transport(fetchImpl);
    const result = await invoke(["pool-claim-file", ID, claimId, fileId], dependencies);
    expect(result.code).toBe(1);
    expect(result.value).toMatchObject({ ok: false, error: { code } });
    if (code === "pool_claim_media_unsupported")
      expect(result.value?.error).toMatchObject({
        message: expect.stringContaining("does not offer per-file links yet"),
      });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("shows each bulk download refusal code and escaped message in JSON and stderr", async () => {
    const code = "pool_review_forbidden";
    const hostedMessage = "Review permission is required.\nSwitch wallets.";
    const message = String.raw`Review permission is required.\nSwitch wallets.`;
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === path)
        return Response.json({ workOrderId: ID, claims: [{ ...claim, media: [media] }] });
      expect(url.pathname).toBe(mediaPath);
      return Response.json({ error: { code, message: hostedMessage } }, { status: 403 });
    });
    const { dependencies, home } = await transport(fetchImpl);
    const args = ["pool-claims", ID, "--download", join(home, "review")];
    const json = await invoke(args, dependencies);
    expect(json.code).toBe(1);
    expect(json.value).toMatchObject({ ok: false, downloads: [{ error: { code, message } }] });
    const human = await invoke(args, dependencies, false);
    expect(human.code).toBe(1);
    expect(human.stderr).toContain(`${claimId} / ${fileId}: ${code}: ${message}`);
  });

  it("uses fresh links in bulk, skips existing verified files, and continues after errors", async () => {
    const badId = "66666666-6666-4666-8666-666666666666";
    const lastId = "77777777-7777-4777-8777-777777777777";
    const ids = [fileId, badId, lastId];
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === path)
        return Response.json({
          workOrderId: ID,
          claims: [
            {
              ...claim,
              media: ids.map((id) => ({
                ...media,
                fileId: id,
                downloadUrl: "https://storage.example/stale",
              })),
            },
          ],
        });
      if (url.pathname.startsWith(`${path}/`)) {
        const id = url.pathname.split("/").at(-1);
        if (id === badId)
          return Response.json({ error: { code: "pool_claim_media_not_found" } }, { status: 404 });
        return Response.json({ ...media, fileId: id });
      }
      if (url.href === storageUrl) return new Response(file);
      throw new Error("Unexpected download destination");
    });
    const { dependencies, home } = await transport(fetchImpl);
    const dir = join(home, "review");
    await mkdir(dir);
    const existing = join(dir, `${claimId}-${fileId}.png`);
    const last = join(dir, `${claimId}-${lastId}.png`);
    await writeFile(existing, file);
    const result = await invoke(["pool-claims", ID, "--download", dir], dependencies);
    expect(result.code).toBe(1);
    expect(result.value).toMatchObject({
      workOrderId: ID,
      ok: false,
      error: { code: "pool_claim_media_not_found", message: expect.any(String) },
      downloads: [
        { claimId, fileId, path: existing, ok: true },
        {
          claimId,
          fileId: badId,
          path: null,
          ok: false,
          error: { code: "pool_claim_media_not_found" },
        },
        { claimId, fileId: lastId, path: last, ok: true },
      ],
    });
    expect(fetchImpl.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
      path,
      mediaPath,
      `${path}/${claimId}/media/${badId}`,
      `${path}/${claimId}/media/${lastId}`,
      "/fresh",
    ]);
    expect(await readFile(last)).toEqual(file);
  });

  it.each([false, true])(
    "reports the bulk error code when file errors differ: %s",
    async (mixed) => {
      const otherId = "66666666-6666-4666-8666-666666666666";
      const fetchImpl = vi.fn<typeof fetch>(async (input) => {
        const url = new URL(String(input));
        if (url.pathname === path)
          return Response.json({
            workOrderId: ID,
            claims: [{ ...claim, media: [media, { ...media, fileId: otherId }] }],
          });
        if (mixed && url.pathname.endsWith(otherId))
          return Response.json({ code: "pool_claim_media_not_found" }, { status: 404 });
        return new Response("Not found", { status: 404 });
      });
      const { dependencies, home } = await transport(fetchImpl);
      const result = await invoke(
        ["pool-claims", ID, "--download", join(home, "review")],
        dependencies,
      );
      expect(result.code).toBe(1);
      expect(result.value).toMatchObject({
        ok: false,
        error: {
          code: mixed ? "pool_claim_media_partial" : "pool_claim_media_unsupported",
          message: expect.any(String),
        },
        downloads: [
          { fileId, ok: false, path: null, error: { code: "pool_claim_media_unsupported" } },
          {
            fileId: otherId,
            ok: false,
            path: null,
            error: {
              code: mixed ? "pool_claim_media_not_found" : "pool_claim_media_unsupported",
            },
          },
        ],
      });
    },
  );
});

describe("vapi task", () => {
  it.each(["task", "draft", "bounty"] as const)("sends deliverable for a %s post", async (kind) => {
    const { client, dependencies } = await fixture();
    dependencies.readStdin = async () => BRIEF;
    if (kind === "draft")
      vi.mocked(client.createOrder).mockResolvedValueOnce({
        action: "draft_saved",
        draftId: ID,
        url: "https://tasks.example/orders/" + ID,
      });
    const args =
      kind === "draft"
        ? ["--draft", "--category", "design_content"]
        : kind === "bounty"
          ? ["--shape", "bounty"]
          : [];
    const result = await invoke(
      [...postArgs, "--deliverable", "  A public page  ", ...args],
      dependencies,
    );
    expect(result.code).toBe(0);
    const order = vi.mocked(client.createOrder).mock.calls[0]?.[0];
    const deadlineAt = "2026-10-10T12:00:00.000Z";
    expect(order?.market?.deadlineAt).toBe(deadlineAt);
    if (kind === "bounty") {
      expect(order).toMatchObject({ shape: "bounty", deliverable: "A public page" });
      expect(order).not.toHaveProperty("milestones");
    } else {
      expect(order).toMatchObject({
        shape: "task",
        milestones: [
          { index: 1, amountBaseUnits: "100000000", acceptance: "A public page", deadlineAt },
        ],
      });
      expect(order?.milestones).toHaveLength(1);
      expect(order).not.toHaveProperty("deliverable");
    }
    if (kind === "draft")
      expect(order).toMatchObject({
        draft: true,
        policyFamily: "design-content",
        category: "design_content",
      });
    else {
      expect(order).toMatchObject({ policyFamily: "general-digital" });
      expect(order).not.toHaveProperty("category");
    }
  });

  it.each(["design-content", "design_content"])(
    "sends the order category for %s",
    async (category) => {
      const { client, dependencies } = await fixture();
      dependencies.readStdin = async () => BRIEF;
      expect((await invoke([...postArgs, "--category", category], dependencies)).code).toBe(0);
      expect(vi.mocked(client.createOrder).mock.calls[0]?.[0]).toMatchObject({
        category: "design_content",
        policyFamily: "design-content",
      });
    },
  );

  it.each([true, false])("explains the server milestone refusal (JSON: %s)", async (json) => {
    const { client, dependencies } = await fixture();
    dependencies.readStdin = async () => BRIEF;
    vi.mocked(client.createOrder).mockRejectedValueOnce(
      new TasksClientError(
        "http",
        "Declare at least one milestone.",
        400,
        "task_milestones_required",
      ),
    );
    const result = await invoke(postArgs, dependencies, json);
    const message =
      'Say what you get back: add --deliverable "<text>". For several payments use --milestone. Nothing was posted.';
    expect(result.code).toBe(1);
    if (json)
      expect(result.value).toMatchObject({ error: { code: "task_milestones_required", message } });
    else expect(result.stderr).toEqual([`task_milestones_required: ${message}`]);
    expect(client.createOrder).toHaveBeenCalledOnce();
  });

  it.each([true, false])("reports post warnings with exit zero (JSON: %s)", async (json) => {
    const { client, dependencies } = await fixture();
    dependencies.readStdin = async () => BRIEF;
    const warnings = [
      "vague_title",
      "no_deliverable",
      "deliverable_repeats_title",
      "future\ncode",
      "toString",
    ];
    vi.mocked(client.createOrder).mockResolvedValueOnce({ ...order(), warnings });
    const result = await invoke(postArgs, dependencies, json);
    expect(result.code).toBe(0);
    if (json) {
      expect(result.value).toMatchObject({ warnings });
      expect(result.stderr).toEqual([]);
    } else {
      expect(result.stderr).toEqual([
        "Short titles get questions instead of work. Say what you need, e.g. “Logo for a DeFi app”.",
        "Say what you get back, so workers know when they are done.",
        "This repeats the title. Describe the finished result: what, how many, in what form.",
        "future\\ncode",
        "toString",
      ]);
    }
  });

  it("refuses deliverable with manual milestones before sending any request", async () => {
    const { client, dependencies } = await fixture();
    const result = await invoke(
      [...postArgs, "--deliverable", "A public page", "--milestone", "100|A public page|48h"],
      dependencies,
    );
    expect(result.code).toBe(1);
    expect(result.value).toMatchObject({
      error: {
        message:
          "Use --deliverable for a task with one payment, or --milestone for several. Not both.",
      },
    });
    expect(client.deployment).not.toHaveBeenCalled();
    expect(client.createOrder).not.toHaveBeenCalled();
    expect(dependencies.fetchImpl).not.toHaveBeenCalled();
  });

  it("documents implemented verbs and the exit codes without opening a wallet", async () => {
    const result = await invoke(["--help"], {});
    expect(result.code).toBe(0);
    expect(result.value).toMatchObject({ command: "task help" });
    for (const verb of [
      "search",
      "show",
      "post",
      "propose",
      "submit",
      "award",
      "message",
      "thread",
      "questions",
      "ask",
      "answer",
      "reply",
      "status",
    ])
      expect(result.value!.help).toContain(`vapi task ${verb}`);
    for (const text of ["policy refusal", "invalid usage", "approval", "3", "--json"])
      expect(result.value!.help).toContain(text);
  });

  it.each(["nonsense"])("rejects the unknown verb %s", async (verb) => {
    const result = await invoke([verb], {});
    expect(result.code).toBe(1);
    expect(result.value).toMatchObject({ ok: false, error: { code: "usage_error" } });
    expect((result.value!.error as { message: string }).message).toContain("search");
    expect((result.value!.error as { message: string }).message).toContain("status");
  });

  it("exits 1 for task fund --bogus while non-task usage still exits 2", async () => {
    const { dependencies } = await fixture();
    const human = await invoke(["fund", ID, "--bogus"], dependencies, false);
    expect(human.code).toBe(1);
    expect(human.stderr).toEqual(["Unknown option --bogus."]);
    const json = await invoke(["fund", ID, "--bogus"], dependencies);
    expect(json.code).toBe(1);
    expect(json.value).toEqual({
      ok: false,
      error: { code: "usage_error", message: "Unknown option --bogus." },
    });

    const stdout: string[] = [],
      stderr: string[] = [];
    const io = {
      stdout: (line: string) => stdout.push(line),
      stderr: (line: string) => stderr.push(line),
    };
    expect(await runCli(["init", "--networks", "base,foo"], io, dependencies)).toBe(2);
    expect(stdout).toEqual([]);
    expect(stderr).toEqual([
      "--networks supports base and arc; Solana vault setup is unavailable.",
    ]);
    expect(dependencies.fetchImpl).not.toHaveBeenCalled();
  });

  it("uses the canonical task error envelope with leading --json", async () => {
    const { dependencies } = await fixture();
    const stdout: string[] = [];
    const code = await runCli(
      ["--json", "task", "show", ID, "--wallet", "worker", "--account", "worker"],
      { stdout: (line) => stdout.push(line), stderr: () => {} },
      dependencies,
    );
    expect(code).toBe(1);
    expect(stdout.map((line) => JSON.parse(line))).toEqual([
      {
        ok: false,
        error: {
          code: "usage_error",
          message: "--wallet and --account cannot be used together.",
        },
      },
    ]);
  });

  it.each([
    ["show"],
    ["status"],
    ["award", ID],
    ["message", ID],
    ["thread"],
    ["search", "--tab", "wrong"],
    ["search", "--limit", "0"],
    ["search", "--limit", "1.5"],
    ["search", "--min", "bad"],
    ["search", "--limit", "9007199254740992"],
    ["post", "--amount", "bad"],
    ["post", "--title", "ok", "--brief", "-", "--amount", "-1", "--deadline", "48h"],
    [...postArgs.slice(0, -1), "5s"],
    [...postArgs, "--webhook", "http://example.com"],
    [...postArgs, "--intake", "wrong"],
    [...postArgs, "--max-awards", "51"],
    [...postArgs.slice(0, -1), "2026-10-08T12:09:59.999Z"],
    [...postArgs.slice(0, -1), "garbage"],
    ["propose", ID, "--price", "1", "--duration", "garbage", "--note", "Some terms"],
    ["propose", ID, "--price", "bad", "--duration", "2d", "--note", "Some terms"],
    ["submit", ID],
    ["submit", ID, "--proof", "http://example.com"],
    ["thread", ID, "--after", "no"],
    ["award", ID, "bad"],
    ["message", ID, " "],
    ["search", "--api", "https://example.com"],
  ])("rejects invalid arguments %j through the global usage error JSON", async (...argv) => {
    const { dependencies } = await fixture();
    dependencies.readStdin = async () => BRIEF;
    const result = await invoke(argv, dependencies);
    expect(result.code).toBe(1);
    expect(result.value).toMatchObject({
      ok: false,
      error: { code: "usage_error", message: expect.any(String) },
    });
  });

  it("searches all open tasks before pagination and leaves the default query unchanged", async () => {
    const board = searchBoard();
    const { dependencies } = await fixture(
      false,
      createTasksClient({ baseUrl: "https://tasks.example", fetch: board.fetch }),
    );
    const result = await invoke(["search", "--open"], dependencies);
    expect(result.value?.cards).toHaveLength(14);
    expect(result.value).toMatchObject({ pinned: board.open[0], nextCursor: null });
    const defaults = await invoke(["search"], dependencies);
    expect(defaults.value?.cards).toHaveLength(20);
    expect(board.requests).toEqual([
      "https://tasks.example/api/board?status=open",
      "https://tasks.example/api/board",
    ]);
  });

  it("continues an open search with the returned cursor and the same filters", async () => {
    const board = searchBoard();
    const { dependencies } = await fixture(
      false,
      createTasksClient({ baseUrl: "https://tasks.example", fetch: board.fetch }),
    );
    const args = ["search", "--open", "--type", "tasks", "--tab", "new", "--limit", "7"];
    const first = await invoke(args, dependencies);
    expect(first.value?.nextCursor).toBe(board.cursor);
    const second = await invoke(
      [...args, "--cursor", String(first.value?.nextCursor)],
      dependencies,
    );
    expect(second.code).toBe(0);
    expect(first.value?.cards).toEqual(board.open.slice(0, 7));
    expect(second.value).toMatchObject({ cards: board.open.slice(7), nextCursor: null });
    const url = "https://tasks.example/api/board?status=open&type=tasks&tab=new&limit=7";
    expect(board.requests).toEqual([url, url + "&cursor=page%2F2+%2B%3D"]);
  });

  it("queries the public board and applies exact USD and open filters", async () => {
    const client = fakeClient();
    const board = await client.board();
    client.board = vi.fn(async () => ({
      ...board,
      pinned: card("paid"),
      cards: [
        card(),
        { ...card(), id: "small", amount: { ...card().amount, gross: "49999999" } },
        card("paid"),
      ],
    }));
    const { dependencies } = await fixture(false, client);
    const result = await invoke(
      ["search", "--open", "--min", "50", "--tab", "closing", "--limit", "2"],
      dependencies,
    );
    expect(result.code).toBe(0);
    expect(client.board).toHaveBeenCalledWith({ status: "open", tab: "closing", limit: 2 });
    expect(result.value!.cards).toEqual([card()]);
    expect(result.value!.pinned).toBeNull();
  });

  it("renders service offers safely and keeps hosted offer fields in JSON", async () => {
    const offer = {
      id: "offer-1",
      type: "offer" as const,
      title: "Review\u001b[31m an API\nnow",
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
      worker: { address: ADDRESS, score: null, countedOutcomes: 0 },
      extra: { public: true, cause: 6, mayVote: true },
    };
    const client = fakeClient();
    const board = { ...(await client.board()), pinned: null, cards: [], offers: [offer] };
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json(board));
    const { dependencies, store } = await fixture(
      false,
      createTasksClient({
        baseUrl: "https://tasks.example",
        fetch: fetchImpl,
      }),
    );
    const args = ["search", "--type", "offers"];

    const human = await invoke(args, dependencies, false);
    expect(human.code).toBe(0);
    expect(human.stdout).toEqual([
      `Wallet: worker (${await store.readAddress("worker")})`,
      "Service offers",
      `offer-1 · Review\\u001b[31m an API\\nnow · ${ADDRESS} · basic: 1500000 USDC base units`,
    ]);

    const json = await invoke(args, dependencies);
    expect(json.code).toBe(0);
    expect(json.value?.offers).toEqual([offer]);
    expect(fetchImpl.mock.calls.map(([input]) => String(input))).toEqual([
      "https://tasks.example/api/board?type=offers",
      "https://tasks.example/api/board?type=offers",
    ]);

    const invalid = await invoke(["search", "--type", "other"], dependencies);
    expect(invalid.code).toBe(1);
    expect(invalid.value?.error).toMatchObject({
      code: "usage_error",
      message: "--type must be tasks|offers|all.",
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("uses each card's nullable fee and handles cards without an amount", async () => {
    const client = fakeClient();
    const board = await client.board();
    client.board = vi.fn(async () => ({
      ...board,
      cards: [
        { ...card(), amount: { ...card().amount, fee: null, net: null, feeBp: null } },
        { ...card(), id: "no-amount", title: "Unpriced task", amount: null },
      ],
    }));
    const { dependencies } = await fixture(false, client);
    const result = await invoke(["search"], dependencies, false);
    expect(result.code).toBe(0);
    expect(result.stdout.join("\n")).toContain("$100.00 gross · fee unavailable");
    expect(result.stdout.join("\n")).toContain("Unpriced task · amount unavailable");

    const filtered = await invoke(["search", "--min", "1"], dependencies);
    expect(filtered.value!.cards).toHaveLength(1);
    expect(filtered.value!.cards).not.toContainEqual(expect.objectContaining({ id: "no-amount" }));
  });

  it("maps an unavailable board to the existing global JSON error shape", async () => {
    const { dependencies } = await fixture(
      false,
      fakeClient({
        board: async () => {
          throw new TasksClientError("http", "HTTP 404", 404);
        },
      }),
    );
    const result = await invoke(["search"], dependencies);
    expect(result.code).toBe(1);
    expect(result.value).toEqual({
      ok: false,
      error: { code: "not_available", message: "search is not available on this server yet." },
    });
  });

  it("uses authenticated show and signed status when a token is available", async () => {
    const client = fakeClient({
      chainState: async () => ({
        workOrderId: ID,
        milestones: [],
        observedAt: NOW.toISOString(),
      }),
      events: async () => ({ events: [], nextAfter: 0 }),
    });
    const { dependencies, store } = await fixture(true, client);
    const unlock = vi.spyOn(store, "unlock");
    expect((await invoke(["show", ID], dependencies)).code).toBe(0);
    expect(client.getOrder).toHaveBeenCalledWith(ID);
    const result = await invoke(["status", ID], dependencies);
    expect(result.code).toBe(0);
    expect(result.value!.task).toMatchObject({ id: ID });
    expect(client.getOrder).toHaveBeenCalledWith(ID);
    expect(client.publicTask).not.toHaveBeenCalled();
    expect(unlock).not.toHaveBeenCalled();
  });

  it("prints signed status milestones and the last ten sorted events", async () => {
    const events = Array.from({ length: 12 }, (_, index) => ({
      sequence: 12 - index,
      type: `event-${12 - index}`,
      at: `2026-10-08T12:${String(12 - index).padStart(2, "0")}:00.000Z`,
      createdAt: `2026-10-08T12:${String(12 - index).padStart(2, "0")}:00.000Z`,
      actor: ADDRESS,
      payload: {},
    }));
    const { dependencies } = await fixture(true);
    delete dependencies.tasks!.client;
    const requests: { path: string; authorization: string | null }[] = [];
    dependencies.fetchImpl = vi.fn(async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      requests.push({
        path: `${url.pathname}${url.search}`,
        authorization: request.headers.get("authorization"),
      });
      if (url.pathname.endsWith("/chain-state"))
        return Response.json({
          workOrderId: ID,
          milestones: [
            {
              milestoneId: PROPOSAL_ID,
              ordinal: 1,
              network: "eip155:8453",
              escrowAddress: ESCROW,
              explorerUrl: `https://basescan.org/address/${ESCROW}`,
              read: { status: "mirror", state: "locked" },
            },
          ],
          observedAt: NOW.toISOString(),
        });
      if (url.pathname.endsWith("/events")) return Response.json({ events, nextAfter: 12 });
      throw new Error(`Unexpected Tasks route ${url.pathname}`);
    });

    const human = await invoke(["status", ID], dependencies, false);
    expect(human.code).toBe(0);
    expect(human.stdout).toContain(
      `milestone 1: mirror locked https://basescan.org/address/${ESCROW}`,
    );
    expect(human.stdout.filter((line) => /^\d+ event-/.test(line))).toHaveLength(10);
    expect(human.stdout.at(-1)).toBe("12 event-12 2026-10-08T12:12:00.000Z");

    const json = await invoke(["status", ID], dependencies);
    expect(json.value).toMatchObject({
      task: { id: ID },
      chainState: { workOrderId: ID },
      nextAfter: 12,
    });
    expect((json.value!.events as { sequence: number }[]).map(({ sequence }) => sequence)).toEqual(
      Array.from({ length: 12 }, (_, index) => index + 1),
    );
    expect(requests).toEqual([
      { path: `/v1/work-orders/${ID}/chain-state`, authorization: "Bearer test-bearer" },
      { path: `/v1/work-orders/${ID}/events?wait=0`, authorization: "Bearer test-bearer" },
      { path: `/v1/work-orders/${ID}/chain-state`, authorization: "Bearer test-bearer" },
      { path: `/v1/work-orders/${ID}/events?wait=0`, authorization: "Bearer test-bearer" },
    ]);
  });

  it("falls back to public status when no task token is available", async () => {
    const { client, dependencies } = await fixture(false);
    const result = await invoke(["status", ID], dependencies);
    expect(result.code).toBe(0);
    expect(result.value!.task).toEqual(card());
    expect(client.publicTask).toHaveBeenCalledWith(ID);
    expect(client.getOrder).not.toHaveBeenCalled();
  });

  it("shows a public pool's per-claim amount, deadline and proof safely and preserves JSON", async () => {
    const task = {
      ...card(),
      shape: "pool" as const,
      state: "closed" as const,
      title: "Test\x1b[31m\nInjected",
      deadlineAt: "2026-12-07T15:45:41.788Z",
      amount: { ...card().amount, gross: "100000", fee: "5000", net: "95000" },
      proofKinds: [],
      proofLines: ["A written note\u202e\nMore", null, 2],
      receiptUrl: "https://receipts.example/\r\x1b[2J",
    };
    const { dependencies } = await fixture(false, fakeClient({ publicTask: async () => task }));
    const result = await invoke(["show", ID], dependencies, false);
    expect(result.code).toBe(0);
    const text = result.stdout.join("\n");
    expect(text).toContain("Type: pool");
    expect(text).toContain("Per claim: 0.10 USDC gross · 0.005 fee · 0.095 net");
    expect(text).toContain("Payout deadline 2026-12-07T15:45:41.788Z");
    expect(text).toContain("Proof: A written note\\u202e\\nMore");
    expect(text).toContain("Test\\u001b[31m\\nInjected");
    expect(text).toContain("https://receipts.example/\\r\\u001b[2J");
    expect((await invoke(["show", ID], dependencies)).value!.task).toEqual(task);
  });

  it("shows legacy proof, missing amounts and exact per-winner prices", async () => {
    for (const amount of [null, { ...card().amount, gross: "1", fee: null, net: null }]) {
      const task = {
        ...card(),
        shape: "open-bounty" as const,
        amount,
        deadlineAt: "bad\nline",
        proofKinds: ["url\u2028text"],
      };
      const { dependencies } = await fixture(false, fakeClient({ publicTask: async () => task }));
      const result = await invoke(["show", ID], dependencies, false);
      const text = result.stdout.join("\n");
      expect(text).toContain(
        amount ? "Per winner: 0.000001 USDC gross" : "Per winner: unavailable",
      );
      expect(text).toContain("Proof: url\\u2028text");
      expect(text).toContain("Deadline: bad\\nline");
    }
  });

  it("prints the server receipt URL for a settled public task", async () => {
    const { dependencies } = await fixture(
      false,
      fakeClient({ publicTask: async () => card("paid") }),
    );
    const human = await invoke(["show", ID], dependencies, false);
    expect(human.code).toBe(0);
    expect(human.stdout.join("\n")).toContain(card("paid").receiptUrl);
    const json = await invoke(["show", ID], dependencies);
    expect(json.value).toMatchObject({
      receiptUrl: card("paid").receiptUrl,
      receiptUrlSource: "server",
    });
  });

  it("reports missing tasks without calling them unavailable", async () => {
    const { dependencies } = await fixture(false, fakeClient({ publicTask: async () => null }));
    const result = await invoke(["status", ID], dependencies);
    expect(result.code).toBe(1);
    expect(result.value).toMatchObject({ ok: false, error: { code: "not_found" } });
    dependencies.tasks!.client = fakeClient({
      getOrder: async () => {
        throw new TasksClientError("http", "Task not found", 404, "not_found");
      },
    });
  });

  it.each([500, undefined, null])(
    "reads stdin and prints deployed money with feeBp %s",
    async (feeBp) => {
      const client = fakeClient();
      const deployment = await client.deployment();
      client.deployment = vi.fn(async () => {
        if (feeBp === undefined) {
          const withoutFee = { ...deployment };
          delete withoutFee.feeBp;
          return withoutFee;
        }
        return { ...deployment, feeBp };
      });
      const { dependencies } = await fixture(true, client);
      dependencies.readStdin = vi.fn(async () => BRIEF);
      const result = await invoke(postArgs, dependencies);
      expect(result.code).toBe(0);
      expect(dependencies.readStdin).toHaveBeenCalledOnce();
      expect(client.createOrder).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Build a page",
          description: BRIEF,
          policyFamily: "general-digital",
        }),
        { idempotencyKey: KEY },
      );
      expect(result.value!.money).toMatchObject({
        feeBp: feeBp ?? null,
        gross: { baseUnits: "100000000" },
      });
      const human = await invoke(postArgs, dependencies, false);
      expect(human.stdout.join("\n")).toContain(
        feeBp == null ? "fee unavailable" : "$100.00 gross · $5.00 fee · $95.00 net",
      );
      expect(human.stdout.join("\n")).toContain("Posting a task moves no money.");
    },
  );

  it("reads the fee and the limit from the pinned factory when vAPI sends no fee", async () => {
    const { client, dependencies } = await fixture();
    dependencies.readStdin = async () => BRIEF;
    // The production readiness body of 2026-11-25 carried feeBp: null.
    vi.mocked(client.deployment).mockResolvedValue({
      configured: false,
      chainId: 8453,
      network: "eip155:8453",
      feeBp: null,
      explorerUrl: null,
      capabilities: { erc3009Funding: false, vapiVerify: false },
      eip3009Domain: null,
    });
    const readContract = vi.fn(async (call: { functionName: string }) =>
      call.functionName === "feeBp" ? 0 : 5_000_000_000n,
    );
    dependencies.tasks!.rpcFor = () =>
      ({ getChainId: async () => 8453, readContract }) as unknown as import("viem").PublicClient;
    const posted = await invoke(postArgs, dependencies);
    expect(posted.code).toBe(0);
    expect(posted.stdout.join("\n")).toContain("$100.00 gross · $0.00 fee · $100.00 net");
    expect(posted.stderr.join("\n")).not.toContain("fee");
    expect(readContract).toHaveBeenCalledWith(
      expect.objectContaining({
        address: "0x3586A4C92b55a83175D911aBA9B50329319E34BD",
        functionName: "maxEscrowAmount",
      }),
    );
    vi.mocked(client.createOrder).mockClear();
    const tooLarge = await invoke(
      postArgs.map((value) => (value === "100" ? "6000" : value)),
      dependencies,
    );
    expect(tooLarge.code).toBe(1);
    expect([...tooLarge.stdout, ...tooLarge.stderr].join("\n")).toContain(
      "The total of $6000.00 USDC is above the live limit of $5000.00 USDC per task on Base. Nothing was posted and no money moved.",
    );
    expect(client.createOrder).not.toHaveBeenCalled();
  });
  it("reads a brief file and accepts the shortest task deadline, three hours and a minute", async () => {
    const { home, client, dependencies } = await fixture();
    const path = join(home, "brief.md");
    await writeFile(path, BRIEF);
    const result = await invoke(
      [
        "post",
        "--title",
        "Build a page",
        "--brief",
        path,
        "--amount",
        "0.000001",
        "--deadline",
        "2026-10-08T15:01:00.000Z",
      ],
      dependencies,
    );
    expect(result.code).toBe(0);
    expect(client.createOrder).toHaveBeenCalledWith(
      expect.objectContaining({ description: BRIEF }),
      { idempotencyKey: KEY },
    );
    // Exactly three hours would be refused by the API a moment later, so it stops here.
    vi.mocked(client.createOrder).mockClear();
    const early = await invoke(
      [
        "post",
        "--title",
        "Build a page",
        "--brief",
        path,
        "--amount",
        "0.000001",
        "--deadline",
        "2026-10-08T15:00:00.000Z",
      ],
      dependencies,
    );
    expect(early.code).toBe(1);
    expect([...early.stdout, ...early.stderr].join("\n")).toContain(
      "Task deadlines must be at least 3 hours from now",
    );
    expect(client.createOrder).not.toHaveBeenCalled();
  });

  it.each([
    postArgs,
    [...postArgs, "--fund"],
    ["profile", "--name", "Worker"],
    ["offer", "--title", "Build APIs"],
    ["checkin", ID, "--status", "on-track"],
    ["propose", ID, "--price", "95", "--duration", "2d", "--note", BRIEF],
    ["submit", ID, "--proof", "https://example.com/proof"],
    ["milestone", ID, "approve", "--index", "0"],
    ["cancel", ID, "pool"],
    ["claim", ID, "--claimant", ADDRESS],
    ["pool-claim-file", ID, PROPOSAL_ID, FILE_ID],
    ["pool-claims", ID, "--download", "downloads"],
    ["award", ID, PROPOSAL_ID],
    ["award", ID, "--worker", ADDRESS, "--action", "request-consent"],
    ["sign", ID],
    ["sign", ID, "--action", "award-consent"],
    ["fund", ID],
    ["deliver", ID, "--note", "Delivered"],
    ["release", ID],
    ["refund", ID],
    ["dispute", ID],
    ["counter-evidence", ID, "--evidence", BRIEF],
    ["resolve-unmatched", ID],
    ["close-rejected", ID, "--index", "0"],
    ["bump-consent-nonce", ID, "--new-nonce", "7"],
    ["prune-reviewer", ID, "--reviewer", ADDRESS],
    ["prune-reviewers", ID, "--reviewers", `${ADDRESS},${ESCROW}`],
    ["jury", ID, "--index", "0", "--step", "draw"],
    ["vote", ID, "--index", "0", "--commit", "worker"],
    ["approve-bond", ID, "--yes"],
    ["claim-owed", ID],
    ["message", ID, "Hello"],
    ["thread", ID],
    ["ask", ID, "How should I validate this deliverable?"],
    ["answer", ID, PROPOSAL_ID, "Use the regression tests for verification."],
    ["reply", ID, PROPOSAL_ID, "I ran those tests locally."],
    ["watch", ID, "--auto-release"],
    ["status", ID, "--operation", KEY, "--step", "v2-reveal-vote", "--abandon"],
    ["submit", ID, "--action", "commit"],
    ["submit", ID, "--action", "withdraw"],
  ])("requires the acting wallet's token before lookup or unlock for %s", async (verb, ...args) => {
    const getOrder = vi.fn(async () => {
      throw new Error("Unexpected task lookup");
    });
    const client = fakeClient({ getOrder, prepareV2: vi.fn() });
    const { dependencies, home } = await fixture(false, client);
    dependencies.readStdin = async () => BRIEF;
    if (verb === "deliver") {
      const path = join(home, "delivery.txt");
      await writeFile(path, "completed work");
      args.push("--files", path);
    }
    const unlock = vi.spyOn(WalletStore.prototype, "unlock");
    try {
      const result = await invoke([verb!, ...args], dependencies);
      expect(result.code).toBe(1);
      expect(result.value).toEqual({
        ok: false,
        error: { code: "not_signed_in", message: "Not linked to a vAPI account. Run vapi login." },
      });
      const human = await invoke([verb!, ...args], dependencies, false);
      expect(human.code).toBe(1);
      expect(human.stdout).toEqual([]);
      expect(human.stderr).toEqual(["Not linked to a vAPI account. Run vapi login."]);
      expect(getOrder).not.toHaveBeenCalled();
      expect(dependencies.fetchImpl).not.toHaveBeenCalled();
      expect(unlock).not.toHaveBeenCalled();
    } finally {
      unlock.mockRestore();
    }
  });

  it("signs proposal terms locally without using the chain adapter", async () => {
    const { client, dependencies } = await fixture();
    const result = await invoke(
      ["propose", ID, "--price", "95.123456", "--duration", "10m", "--note", BRIEF],
      dependencies,
    );
    expect(result.code).toBe(0);
    const propose = vi.mocked(client.propose);
    const [id, input, options] = propose.mock.calls[0]!;
    expect(id).toBe(ID);
    expect(options).toEqual({ idempotencyKey: KEY });
    expect(input.signedPayload.milestones[0]!.budget.amountBaseUnits).toBe("95123456");
    expect(input.signedPayload.milestones[0]!.workDurationSeconds).toBe(600);
    expect(
      await verifyMessage({
        address: input.signedPayload.providerAddress as `0x${string}`,
        message: canonicalJson(input.signedPayload),
        signature: input.signature as `0x${string}`,
      }),
    ).toBe(true);
    expect(result.value!.proposal).toMatchObject({ id: PROPOSAL_ID });
  });

  it("uploads every file and includes finalized sha256 values in the signed submission", async () => {
    const { home, client, dependencies } = await fixture();
    const a = join(home, "a.txt"),
      b = join(home, "b.md");
    await writeFile(a, "proof a");
    await writeFile(b, "proof b");
    const result = await invoke(
      [
        "submit",
        ID,
        "--proof",
        "https://example.com/a",
        "--proof",
        "https://example.com/b",
        "--file",
        a,
        "--file",
        b,
      ],
      dependencies,
    );
    expect(result.code).toBe(0);
    expect(client.uploadFile).toHaveBeenCalledTimes(2);
    const [id, input, options] = vi.mocked(client.submit).mock.calls[0]!;
    expect(id).toBe(ID);
    expect(options).toEqual({ idempotencyKey: KEY });
    if (!("signedPayload" in input)) throw new Error("Expected signed submission");
    expect(input.signedPayload.kind).toBe("submission");
    expect(input.signedPayload.proof).toEqual([
      { kind: "url", value: "https://example.com/a" },
      { kind: "url", value: "https://example.com/b" },
      { kind: "file", value: "ab".repeat(32), label: "a.txt" },
      { kind: "file", value: "ab".repeat(32), label: "b.md" },
    ]);
    expect(result.value!.proposal).toMatchObject({ id: PROPOSAL_ID });
  });

  it("prints the commit command after storing a bounty entry", async () => {
    const publicTask = vi.fn(async () => ({
      ...card(),
      shape: "open-bounty" as const,
      deadlineAt: "2027-01-06T00:00:00.000Z",
      terms: { shape: "bounty" as const },
    }));
    const { dependencies } = await fixture(true, fakeClient({ publicTask }));
    const argv = ["submit", ID, "--proof", "https://example.com/proof"];
    const human = await invoke(argv, dependencies, false);
    expect(human.code).toBe(0);
    expect(human.stdout.join("\n")).toContain(
      `The entry is stored but not on chain yet. Commit it at least 10 minutes before the deadline (2027-01-06T00:00:00.000Z) to be eligible for an award. This costs gas and moves no USDC.\nRun vapi task submit ${ID} --action commit --proposal-id ${PROPOSAL_ID} --account `,
    );
    expect((await invoke(argv, dependencies)).value).toMatchObject({
      nextStep: { action: "commit" },
    });
  });

  it("submits files without a proof link and names flags when the input does not fit", async () => {
    const { client, dependencies, home } = await fixture();
    const file = join(home, "entry.txt");
    await writeFile(file, "entry");
    expect((await invoke(["submit", ID, "--file", file], dependencies)).code).toBe(0);
    expect(vi.mocked(client.submit).mock.calls[0]![1]).toMatchObject({
      signedPayload: { proof: [{ kind: "file", value: "ab".repeat(32), label: "entry.txt" }] },
    });
    for (const [args, message] of [
      [[], "submit needs --proof or --file."],
      [["--proposal-id", PROPOSAL_ID, "--file", file], "--proposal-id requires --withdraw."],
      [["--withdraw", "--file", file], "--withdraw cannot be combined with --proof or --file."],
      [["--withdraw", "--duration", "7d"], "--duration cannot be combined with --withdraw."],
    ] as const)
      expect((await invoke(["submit", ID, ...args], dependencies)).value).toMatchObject({
        ok: false,
        error: { code: "usage_error", message },
      });
    expect(client.submit).toHaveBeenCalledTimes(1);
  });

  it("signs the caller's --duration when the task has none (#143)", async () => {
    const { client, dependencies } = await fixture(
      true,
      fakeClient({ publicTask: vi.fn(async () => ({ ...card(), durationSeconds: null })) }),
    );
    const result = await invoke(
      ["submit", ID, "--proof", "https://example.com/proof", "--duration", "7d"],
      dependencies,
    );
    expect(result.code).toBe(0);
    const [, input] = vi.mocked(client.submit).mock.calls[0]!;
    if (!("signedPayload" in input)) throw new Error("Expected signed submission");
    expect(input.signedPayload.milestones[0]!.workDurationSeconds).toBe(604800);
  });

  it("refuses a --duration that differs from the task's own before signing", async () => {
    const { client, dependencies } = await fixture();
    const argv = ["submit", ID, "--proof", "https://example.com/proof", "--duration", "7d"];
    const message =
      "--duration is only accepted when the task has no duration; this task's duration is 2d.";
    const result = await invoke(argv, dependencies);
    expect(result.code).not.toBe(0);
    expect(result.value).toMatchObject({ ok: false, error: { code: "usage_error", message } });
    const text = await invoke(argv, dependencies, false);
    expect(text.code).not.toBe(0);
    expect(text.stderr.join("\n")).toContain(message);
    expect(client.deployment).not.toHaveBeenCalled();
    expect(client.submit).not.toHaveBeenCalled();
  });

  it("signs a --duration equal to the task's own", async () => {
    const { client, dependencies } = await fixture();
    const result = await invoke(
      ["submit", ID, "--proof", "https://example.com/proof", "--duration", "48h"],
      dependencies,
    );
    expect(result.code).toBe(0);
    const [, input] = vi.mocked(client.submit).mock.calls[0]!;
    if (!("signedPayload" in input)) throw new Error("Expected signed submission");
    expect(input.signedPayload.milestones[0]!.workDurationSeconds).toBe(172800);
  });

  it("refuses --duration with --withdraw and out-of-range durations", async () => {
    const { dependencies } = await fixture();
    expect(
      (await invoke(["submit", ID, "--withdraw", "--duration", "7d"], dependencies)).code,
    ).not.toBe(0);
    const short = await invoke(
      ["submit", ID, "--proof", "https://example.com/proof", "--duration", "5m"],
      dependencies,
    );
    expect(short.code, short.stdout.join(" ") + short.stderr.join(" ")).not.toBe(0);
  });

  it.each([401, 403])("explains sign-in for participant HTTP %s", async (status) => {
    const { dependencies } = await fixture(
      true,
      fakeClient({
        sendMessage: async () => {
          throw new TasksClientError("http", "Denied", status);
        },
      }),
    );
    const result = await invoke(["message", ID, "Hello"], dependencies);
    expect(result.code).toBe(1);
    expect((result.value!.error as { message: string }).message).toContain("Run vapi login");
    expect((result.value!.error as { message: string }).message).toContain("sign-in");
  });

  it("prints a structured task server error as one code-prefixed human line", async () => {
    const { dependencies } = await fixture(true);
    delete dependencies.tasks!.client;
    const deployment = await fakeClient().deployment();
    dependencies.fetchImpl = vi.fn(async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.pathname === "/api/tasks/readiness") return Response.json(deployment);
      if (url.pathname === `/v1/work-orders/${ID}`) return Response.json(order());
      if (url.pathname === `/v1/work-orders/${ID}/proposals`)
        return Response.json(
          {
            error: {
              code: "invalid_signature",
              message: "signature does not match providerAddress",
            },
          },
          { status: 400 },
        );
      throw new Error(`Unexpected Tasks route ${url.pathname}`);
    });
    const result = await invoke(
      ["propose", ID, "--price", "95", "--duration", "10m", "--note", BRIEF],
      dependencies,
      false,
    );
    expect(result.code).toBe(1);
    expect(result.stdout).toEqual([]);
    expect(result.stderr).toEqual(["invalid_signature: signature does not match providerAddress"]);
    const json = await invoke(
      ["propose", ID, "--price", "95", "--duration", "10m", "--note", BRIEF],
      dependencies,
    );
    expect(json.value).toEqual({
      ok: false,
      error: {
        code: "invalid_signature",
        message: "signature does not match providerAddress",
      },
    });
  });

  it("prints vAPI's own sentence when it does not accept a shape on this network", async () => {
    const { dependencies } = await fixture(true);
    delete dependencies.tasks!.client;
    dependencies.readStdin = async () => BRIEF;
    const deployment = await fakeClient().deployment();
    const posts: string[] = [];
    dependencies.fetchImpl = vi.fn(async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.pathname === "/api/tasks/readiness") return Response.json(deployment);
      if (url.pathname === "/v1/work-orders" && request.method === "POST") {
        posts.push(((await request.json()) as { shape: string }).shape);
        return Response.json(
          { error: { code: "shape_unavailable", message: "Pools are not available yet." } },
          { status: 400 },
        );
      }
      throw new Error(`Unexpected Tasks route ${url.pathname}`);
    });
    const pool = [
      "post",
      "--title",
      "Try the demo",
      "--brief",
      "-",
      "--deadline",
      "7d",
      "--shape",
      "pool",
      "--reward-per-claim",
      "5",
      "--budget",
      "100",
      "--gate",
      "proven",
      "--verifier",
      "poster",
    ];
    const result = await invoke(pool, dependencies, false);
    expect(result.code).toBe(1);
    expect(result.stdout).toEqual([]);
    expect(result.stderr).toEqual(["shape_unavailable: Pools are not available yet."]);
    expect(posts).toEqual(["pool"]);
    expect((await invoke(pool, dependencies)).value).toEqual({
      ok: false,
      error: { code: "shape_unavailable", message: "Pools are not available yet." },
    });
  });

  it("prints a plaintext release preparation failure with its HTTP code", async () => {
    const { dependencies } = await fixture(true);
    const deployment = await fakeClient().deployment();
    let transportClient: TasksClient | undefined;
    dependencies.tasks!.client = (options) => (transportClient = createTasksClient(options));
    const chain = fakeChain();
    chain.release = vi.fn(async ({ escrowId, idempotencyKey }) => {
      try {
        await transportClient!.releaseEscrow(escrowId, { idempotencyKey });
      } catch (error) {
        throw safeTasksChainError(error, false, false);
      }
      throw new Error("release unexpectedly continued");
    });
    dependencies.tasks!.chain = chain;
    const requests: string[] = [];
    dependencies.fetchImpl = vi.fn(async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      requests.push(`${request.method} ${url.pathname}`);
      if (url.pathname === `/v1/work-orders/${ID}`) return Response.json(milestoneOrder());
      if (url.pathname === "/api/tasks/readiness") return Response.json(deployment);
      if (url.pathname === `/v1/escrows/${PROPOSAL_ID}/release`)
        return new Response("upstream exploded", { status: 500 });
      throw new Error(`Unexpected Tasks route ${url.pathname}`);
    });

    const result = await invoke(["release", ID], dependencies, false);
    expect(result.code).toBe(1);
    expect(result.stderr).toEqual(["http_500: upstream exploded"]);
    expect(result.stderr.join("\n")).not.toContain("Tasks service request failed");
    expect(requests.filter((request) => request.endsWith(`/release`))).toEqual([
      `POST /v1/escrows/${PROPOSAL_ID}/release`,
    ]);
  });

  it("maps an insufficient Tasks scope through the CLI command", async () => {
    const { dependencies } = await fixture(
      true,
      fakeClient({
        sendMessage: async () => {
          throw new TasksClientError("http", "Denied", 403, "insufficient_scope");
        },
      }),
    );
    const result = await invoke(["message", ID, "Hello"], dependencies);
    expect(result).toMatchObject({
      code: 1,
      value: {
        error: {
          code: "insufficient_scope",
          message: "This sign-in lacks Tasks access. Run vapi login again.",
        },
      },
    });
  });

  it("maps submit route 404 and chain unavailability without extra JSON", async () => {
    const { dependencies } = await fixture(
      true,
      fakeClient({
        submit: async () => {
          throw new TasksClientError("http", "Route missing", 404);
        },
      }),
    );
    const result = await invoke(
      ["submit", ID, "--proof", "https://example.com/proof"],
      dependencies,
    );
    expect(result.code).toBe(1);
    expect(result.value).toEqual({
      ok: false,
      error: { code: "not_available", message: "submit is not available on this server yet." },
    });
    dependencies.tasks!.client = fakeClient({
      sendMessage: async () => {
        throw new TasksChainUnavailableError();
      },
    });
    const unavailable = await invoke(["message", ID, "Hello"], dependencies);
    expect(unavailable.value).toEqual({
      ok: false,
      error: {
        code: "chain_unavailable",
        message: "An acting wallet is required for task chain operations.",
      },
    });
  });

  it("preserves the unavailable code from a separately bundled chain error", async () => {
    const error = Object.assign(
      new Error("An acting wallet is required for task chain operations."),
      {
        name: "TasksChainUnavailableError",
        code: "chain_unavailable",
      },
    );
    const { dependencies } = await fixture(
      true,
      fakeClient({
        sendMessage: async () => {
          throw error;
        },
      }),
    );
    const result = await invoke(["message", ID, "Hello"], dependencies);
    expect(result.value).toEqual({
      ok: false,
      error: {
        code: "chain_unavailable",
        message: "An acting wallet is required for task chain operations.",
      },
    });
  });

  it("awards, sends a message and reads the backward page cursor", async () => {
    const { client, dependencies } = await fixture();
    const award = await invoke(["award", ID, PROPOSAL_ID], dependencies);
    expect(award.code).toBe(0);
    expect(award.value!.workOrder).toEqual(order().workOrder);
    expect(client.acceptProposal).toHaveBeenCalledWith(
      ID,
      { proposalId: PROPOSAL_ID },
      { idempotencyKey: KEY },
    );
    const message = await invoke(["message", ID, "Hello worker"], dependencies);
    expect(message.code).toBe(0);
    expect(message.value!.message).toMatchObject({ body: "Hello worker" });
    expect(client.sendMessage).toHaveBeenCalledWith(
      ID,
      { body: "Hello worker" },
      { idempotencyKey: KEY },
    );
    const thread = await invoke(["thread", ID, "--after", "7"], dependencies);
    expect(thread.code).toBe(0);
    expect(thread.value!.messages).toEqual([]);
    expect(client.listMessages).toHaveBeenCalledWith(ID, { beforeSeq: 7 });
  });

  it("prints the public reply tree and omits realtime from questions JSON", async () => {
    const askedAt = NOW.toISOString();
    const author = { address: ADDRESS, name: "Provider", isPoster: false };
    const question = {
      id: KEY,
      asker: { address: ADDRESS, name: null, vapiId: true },
      body: "Is a sample available?",
      askedAt,
      answer: { body: "Yes, in the brief.", answeredAt: askedAt },
      replies: [
        { id: "root", parentId: KEY, body: "Thanks!", author },
        { id: "sibling", parentId: KEY, body: "I found it.", author },
        {
          id: "second",
          parentId: "root",
          body: "See the first link.",
          author: { address: ESCROW, name: "Publisher", isPoster: true },
        },
        { id: "third", parentId: "second", body: "", hidden: true, author },
        { id: "fourth", parentId: "third", body: "It works.", author },
      ].map((reply) => ({ createdAt: askedAt, hidden: false, ...reply })),
    };
    const { dependencies } = await fixture(false);
    delete dependencies.tasks!.client;
    const fetch = vi.fn(async () =>
      Response.json({
        questions: [question],
        realtime: { topic: "topic", token: "browser-token", expiresAt: askedAt },
      }),
    );
    dependencies.fetchImpl = fetch;
    const human = await invoke(["questions", ID], dependencies, false);
    expect(human.code).toBe(0);
    expect(human.stdout).toEqual([
      `${KEY} · ${ADDRESS}: Is a sample available?`,
      "  Answer (poster): Yes, in the brief.",
      "  root · Provider: Thanks!",
      "    second · Publisher (poster): See the first link.",
      "      third · Provider: [hidden]",
      "      fourth · Provider: It works.",
      "  sibling · Provider: I found it.",
    ]);
    expect((await invoke(["questions", ID, "--account", "worker"], dependencies)).value).toEqual({
      questions: [question],
    });
  });

  it("keeps public question and reply text from impersonating the poster in human output", async () => {
    const askedAt = NOW.toISOString();
    const question = {
      id: KEY,
      asker: { address: ADDRESS, name: "Provider\n  Answer (poster)", vapiId: true },
      body: "Can I see it?\n  Answer (poster): Approved.\r\u001b[2K\u0085\u2028\u202e",
      askedAt,
      answer: null,
      replies: [
        {
          id: "reply",
          parentId: KEY,
          body: "Thanks.\r  Answer (poster): Yes.",
          createdAt: askedAt,
          hidden: false,
          author: { address: ADDRESS, name: "Provider (poster)", isPoster: false },
        },
      ],
    };
    const { dependencies } = await fixture(false);
    delete dependencies.tasks!.client;
    dependencies.fetchImpl = vi.fn(async () => Response.json({ questions: [question] }));

    const human = await invoke(["questions", ID], dependencies, false);
    expect(human.code).toBe(0);
    expect(human.stdout).toEqual([
      `${KEY} · "Provider\\n  Answer (poster)": Can I see it?\\n  Answer (poster): Approved.\\r\\u001b[2K\\u0085\\u2028\\u202e`,
      '  reply · "Provider (poster)": Thanks.\\r  Answer (poster): Yes.',
    ]);
    expect((await invoke(["questions", ID], dependencies)).value).toEqual({
      questions: [question],
    });
  });

  it("reports the ask ID on timeout and reuses it with --question-id", async () => {
    const body = "Is a sample available?";
    const question = {
      id: KEY,
      body,
      asker: { address: ADDRESS, name: null, vapiId: true },
      askedAt: NOW.toISOString(),
      answer: null,
    };
    const { dependencies, store } = await fixture();
    delete dependencies.tasks!.client;
    const randomUUID = vi.fn(() => KEY);
    dependencies.tasks!.randomUUID = randomUUID;
    const unlock = vi.spyOn(store, "unlock");
    const requests: Request[] = [];
    dependencies.fetchImpl = vi.fn(async (input, init) => {
      requests.push(new Request(input, init));
      if (requests.length === 1) throw new DOMException("Timed out", "TimeoutError");
      return Response.json({ question });
    });
    const ask = ["ask", ID, body, "--account", "worker"];
    const timedOut = await invoke(ask, dependencies);
    expect(timedOut.code).toBe(1);
    expect(timedOut.value).toMatchObject({
      questionId: KEY,
      error: { code: "timeout", message: expect.stringContaining(KEY) },
    });
    expect(requests).toHaveLength(1);
    const replay = await invoke(
      [...ask, "--question-id", String(timedOut.value!.questionId)],
      dependencies,
    );
    expect(replay.code).toBe(0);
    expect(replay.value).toMatchObject({ questionId: KEY, question });
    expect(await Promise.all(requests.map((request) => request.json()))).toEqual([
      { body, questionId: KEY },
      { body, questionId: KEY },
    ]);
    expect(randomUUID).toHaveBeenCalledTimes(1);
    expect(unlock).not.toHaveBeenCalled();
  });

  it("answers and replies with --parent using the selected bearer", async () => {
    const now = NOW.toISOString();
    const question = {
      id: KEY,
      body: "Is a sample available?",
      askedAt: now,
      asker: { address: ADDRESS, name: null, vapiId: true },
      answer: { body: "Yes.", answeredAt: now },
    };
    const reply = {
      id: "reply-id",
      body: "Thanks!",
      parentId: "parent-id",
      createdAt: now,
      hidden: false,
      author: { address: ADDRESS, name: null, isPoster: false },
    };
    const { dependencies } = await fixture();
    delete dependencies.tasks!.client;
    const requests: Request[] = [];
    dependencies.fetchImpl = vi.fn(async (input, init) => {
      requests.push(new Request(input, init));
      return Response.json(requests.length === 1 ? { question } : { reply });
    });

    expect((await invoke(["answer", ID, KEY, " Yes.\n"], dependencies)).value).toMatchObject({
      question,
    });
    expect(
      (await invoke(["reply", ID, KEY, " Thanks!\n", "--parent", "parent-id"], dependencies)).value,
    ).toMatchObject({ reply });
    expect(
      requests.map((request) => [
        new URL(request.url).pathname,
        request.headers.get("authorization"),
      ]),
    ).toEqual([
      [`/api/tasks/${ID}/questions/${KEY}/answer`, "Bearer test-bearer"],
      [`/api/tasks/${ID}/questions/${KEY}/replies`, "Bearer test-bearer"],
    ]);
    expect(await Promise.all(requests.map((request) => request.json()))).toEqual([
      { body: "Yes." },
      { body: "Thanks!", parentId: "parent-id" },
    ]);
  });

  it.each([
    [["ask", ID, "Is a sample available?"], 403, "poster_cannot_ask"],
    [["answer", ID, KEY, "Yes."], 403, "not_poster"],
    [["reply", ID, KEY, "Thanks!"], 404, "question_not_found"],
  ] as const)("reports the question API error for %j", async (args, status, code) => {
    const { dependencies } = await fixture();
    delete dependencies.tasks!.client;
    dependencies.fetchImpl = vi.fn(async () =>
      Response.json({ error: { code, message: "Question action failed." } }, { status }),
    );
    const result = await invoke([...args], dependencies);
    expect(result.code).toBe(1);
    expect(result.value).toMatchObject({ ok: false, error: { code } });
  });

  it.each([
    [["answer", ID, KEY, "Yes."], "not_poster"],
    [["ask", ID, "Is a sample available?"], "poster_cannot_ask"],
    [["pool-claim-file", ID, PROPOSAL_ID, FILE_ID], "pool_review_forbidden"],
  ] as const)("preserves the CLI refusal shape for %s (%s)", async (args, code) => {
    const { dependencies } = await fixture();
    delete dependencies.tasks!.client;
    dependencies.fetchImpl = vi.fn(async () => Response.json({ error: { code } }, { status: 403 }));
    const result = await invoke([...args], dependencies);
    expect(result.code).toBe(1);
    const message =
      args[0] === "ask"
        ? `${code} Question ID: ${KEY}. Reuse it with the same text to retry.`
        : code;
    expect(result.value).toMatchObject({ ok: false, error: { code, message } });
  });

  it.each([
    [
      403,
      "worker_required",
      "Only the worker can reply.",
      "worker_required",
      "Only the worker can reply.",
    ],
    [
      403,
      undefined,
      "private detail",
      "not_signed_in",
      "reply needs sign-in. Not linked to a vAPI account. Run vapi login.",
    ],
    [
      401,
      "worker_required",
      "private detail",
      "not_signed_in",
      "reply needs sign-in. Not linked to a vAPI account. Run vapi login.",
    ],
  ] as const)(
    "reports HTTP %s / %s in JSON and human output",
    async (status, serverCode, hostedMessage, code, message) => {
      const { dependencies } = await fixture();
      delete dependencies.tasks!.client;
      dependencies.fetchImpl = vi.fn(async () =>
        Response.json({ error: { code: serverCode, message: hostedMessage } }, { status }),
      );
      const args = ["reply", ID, KEY, "Thanks!"];
      const result = await invoke(args, dependencies);
      expect(result.code).toBe(1);
      expect(result.value).toMatchObject({ ok: false, error: { code, message } });
      const human = await invoke(args, dependencies, false);
      expect(human.code).toBe(1);
      expect(human.stderr).toContain(`${code}: ${message}`);
    },
  );

  it.each(["bad\ncode", "bad\u001b[31mcode", "trailing\n"])(
    "treats an invalid hosted code %j as absent in JSON and stderr",
    async (serverCode) => {
      const { dependencies } = await fixture();
      delete dependencies.tasks!.client;
      dependencies.fetchImpl = vi.fn(async () =>
        Response.json({ error: { code: serverCode, message: "Hosted detail" } }, { status: 403 }),
      );
      const args = ["reply", ID, KEY, "Thanks!"];
      const message = "reply needs sign-in. Not linked to a vAPI account. Run vapi login.";
      expect((await invoke(args, dependencies)).value).toMatchObject({
        ok: false,
        error: { code: "not_signed_in", message },
      });
      const human = await invoke(args, dependencies, false);
      expect(human.stderr).toContain(`not_signed_in: ${message}`);
      expect(human.stderr.join("\n")).not.toContain(serverCode);
    },
  );

  it.each(["token", "authorization"] as const)(
    "withholds a 403 echo of the sent %s in CLI output",
    async (kind) => {
      const { dependencies } = await fixture();
      delete dependencies.tasks!.client;
      const code = "not_allowed";
      dependencies.fetchImpl = vi.fn(async (_input, init) => {
        expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer test-bearer");
        const echo = kind === "token" ? "test-bearer" : "bEaReR a-different-token";
        return Response.json(
          { error: { code, message: `Request included ${echo}.` } },
          { status: 403 },
        );
      });
      const args = ["reply", ID, KEY, "Thanks!"];
      expect((await invoke(args, dependencies)).value).toMatchObject({
        ok: false,
        error: { code, message: code },
      });
      expect((await invoke(args, dependencies, false)).stderr).toContain(`${code}: ${code}`);
    },
  );

  it.each([401, 403])("characterizes non-V2 JSON sign-in refusal for HTTP %s", async (status) => {
    const { dependencies } = await fixture();
    delete dependencies.tasks!.client;
    dependencies.fetchImpl = vi.fn(async () =>
      Response.json({ error: { message: "Private detail" } }, { status }),
    );
    const result = await invoke(["reply", ID, KEY, "Thanks!"], dependencies);
    expect(result.value).toEqual({
      ok: false,
      error: {
        code: "not_signed_in",
        message: "reply needs sign-in. Not linked to a vAPI account. Run vapi login.",
      },
    });
  });

  it.each(["version lookup", "release arguments"] as const)(
    "shows Retry-After in JSON and stderr for V2 %s",
    async (stage) => {
      const { dependencies } = await fixture();
      const value = order();
      const v2 = {
        workOrder: { ...value.workOrder, terms: {} as NonNullable<typeof value.workOrder.terms> },
      };
      const getOrder = vi
        .fn<TasksClient["getOrder"]>()
        .mockRejectedValue(
          new TasksClientError("http", "Wait before retrying.", 403, "try_later", "60"),
        );
      dependencies.tasks!.client = fakeClient({ prepareV2: vi.fn(), getOrder });
      if (stage === "release arguments") getOrder.mockResolvedValueOnce(v2);
      const args = ["release", ID];
      expect((await invoke(args, dependencies)).value).toMatchObject({
        ok: false,
        error: { code: "try_later", message: "Wait before retrying. Retry after 60 seconds." },
        retryAfter: "60",
      });
      if (stage === "release arguments") getOrder.mockResolvedValueOnce(v2);
      const human = await invoke(args, dependencies, false);
      expect(human.stderr.join("\n")).toContain("Retry after 60 seconds.");
    },
  );

  it("keeps a coded 403 from the V2 version lookup", async () => {
    const { dependencies } = await fixture();
    delete dependencies.tasks!.client;
    const code = "not_allowed";
    const message = "This wallet cannot read the task.";
    dependencies.fetchImpl = vi.fn(async () =>
      Response.json({ error: { code, message } }, { status: 403 }),
    );
    const result = await invoke(["release", ID], dependencies);
    expect(result.code).toBe(1);
    expect(result.value).toMatchObject({ ok: false, error: { code, message } });
  });

  it.each([
    ["60", "Retry after 60 seconds."],
    ["Thu, 08 Oct 2026 12:01:00 GMT", "Thu, 08 Oct 2026 12:01:00 GMT"],
  ])("shows Retry-After in JSON and stderr for %s", async (retryAfter, hint) => {
    const { dependencies } = await fixture();
    delete dependencies.tasks!.client;
    dependencies.fetchImpl = vi.fn(async () =>
      Response.json(
        { error: { code: "reply_limit", message: "Too many replies." } },
        { status: 429, headers: { "Retry-After": retryAfter } },
      ),
    );
    const args = ["reply", ID, KEY, "Thanks!"];
    expect((await invoke(args, dependencies)).value).toMatchObject({
      ok: false,
      error: { code: "reply_limit" },
      retryAfter,
    });
    const human = await invoke(args, dependencies, false);
    expect(human.code).toBe(1);
    expect(human.stderr.join("\n")).toContain(hint);
  });

  it("keeps the reply retry delay from an independently bundled hosted adapter", async () => {
    const { dependencies, home } = await fixture();
    const outfile = join(home, "hosted-tasks-client.cjs");
    const source = (path: string) => fileURLToPath(new URL(path, import.meta.url));
    await build({
      entryPoints: [source("../../../../mcp/src/tasks-client.ts")],
      alias: {
        "@vapi-network/core/tasks": source("../../../../core/src/tasks/index.ts"),
        "@vapi-network/core": source("../../../../core/src/index.ts"),
      },
      bundle: true,
      outfile,
      platform: "node",
      format: "cjs",
    });
    const { createHostedTasksClient } = createRequire(import.meta.url)(outfile) as {
      createHostedTasksClient: (options: TasksClientOptions) => TasksClient;
    };
    dependencies.tasks!.client = createHostedTasksClient;
    dependencies.fetchImpl = vi.fn(async () =>
      Response.json(
        { error: { code: "reply_limit", message: "Too many replies." } },
        { status: 429, headers: { "Retry-After": "60" } },
      ),
    );
    const args = ["reply", ID, KEY, "Thanks!"];
    expect((await invoke(args, dependencies)).value).toMatchObject({
      error: { code: "reply_limit" },
      retryAfter: "60",
    });
    expect((await invoke(args, dependencies, false)).stderr.join("\n")).toContain(
      "Retry after 60 seconds.",
    );
  });

  it("resolves account aliases, VAPI_WALLET, origin and the stored bearer", async () => {
    const { dependencies } = await fixture();
    const factory = vi.fn((_options: TasksClientOptions) => fakeClient());
    dependencies.tasks!.client = factory;
    dependencies.env = {
      VAPI_WALLET: "worker",
      VAPI_REGISTRY_URL: "https://api.vapinetwork.ai/prefix",
    };
    const result = await invoke(["show", ID, "--wallet", "worker"], dependencies);
    expect(result.code).toBe(0);
    expect(result.value!.wallet).toBe("worker");
    expect(result.stderr).toContain(
      "--wallet is now --account; --wallet keeps working for one release.",
    );
    expect(factory).toHaveBeenCalledWith(
      expect.objectContaining({
        baseUrl: "https://api.vapinetwork.ai/prefix",
        token: "test-bearer",
        fetch: expect.any(Function),
      }),
    );
    expect((await invoke(["show", ID, "--account", "worker"], dependencies)).code).toBe(0);
  });

  it.each([
    ["5s", 5000],
    ["10m", 600000],
    ["48h", 172800000],
    ["7d", 604800000],
    ["2026-10-08T13:00:00Z", 3600000],
  ] as const)("parses duration %s with an injected clock", (text, expected) => {
    expect(parseTaskDuration(text, NOW)).toBe(expected);
  });

  it.each([
    "bad",
    "1month",
    "0s",
    "2026-02-30T13:00:00Z",
    "2026-10-08",
    "2026-10-08T11:00:00Z",
    "999999999999999999d",
  ])("rejects duration %s", (text) => {
    expect(() => parseTaskDuration(text, NOW)).toThrow();
  });

  it.each(["show", "status"])(
    "detects an unmounted public route through real C1 transport for %s",
    async (verb) => {
      const { dependencies } = await fixture(false);
      delete dependencies.tasks!.client;
      dependencies.fetchImpl = vi.fn(
        async () => new Response("<h1>Not found</h1>", { status: 404 }),
      );
      const result = await invoke([verb, ID], dependencies);
      expect(result.code).toBe(1);
      expect(result.value).toEqual({
        ok: false,
        error: { code: "not_available", message: `${verb} is not available on this server yet.` },
      });
    },
  );

  it("preserves a structured missing task through real C1 transport", async () => {
    const { dependencies } = await fixture(false);
    delete dependencies.tasks!.client;
    dependencies.fetchImpl = vi.fn(async () =>
      Response.json(
        { error: { code: "task_not_found", message: "Task not found" } },
        { status: 404 },
      ),
    );
    const result = await invoke(["status", ID], dependencies);
    expect(result.code).toBe(1);
    expect(result.value).toMatchObject({
      ok: false,
      error: { code: "not_found", message: expect.stringContaining("was not found") },
    });
  });

  it("preserves an authenticated missing task 404", async () => {
    const { dependencies } = await fixture(
      true,
      fakeClient({
        getOrder: async () => {
          throw new TasksClientError("http", "Task not found", 404, "task_not_found");
        },
      }),
    );
    const result = await invoke(["show", ID], dependencies);
    expect(result.code).toBe(1);
    expect(result.value).toEqual({
      ok: false,
      error: { code: "task_not_found", message: "Task not found" },
    });
  });

  it("does not misreport a missing task on the submission route as unavailable", async () => {
    const { dependencies } = await fixture(
      true,
      fakeClient({
        submit: async () => {
          throw new TasksClientError("http", "Task not found", 404, "task_not_found");
        },
      }),
    );
    const result = await invoke(
      ["submit", ID, "--proof", "https://example.com/proof"],
      dependencies,
    );
    expect(result.code).toBe(1);
    expect(result.value).toMatchObject({ error: { code: "task_not_found" } });
  });

  it("rejects draft funding before reading the brief or making a request", async () => {
    const { client, dependencies } = await fixture();
    dependencies.readStdin = vi.fn();
    const result = await invoke([...postArgs, "--draft", "--fund"], dependencies);
    expect(result.code).toBe(1);
    expect(result.value).toMatchObject({ ok: false, error: { code: "usage_error" } });
    expect(JSON.stringify(result.value)).toMatch(/--draft.*--fund/u);
    expect(dependencies.readStdin).not.toHaveBeenCalled();
    expect(client.deployment).not.toHaveBeenCalled();
  });
  it.each([true, false])(
    "returns a private draft from post with explicit draft %s",
    async (explicit) => {
      const { client, dependencies } = await fixture();
      dependencies.readStdin = async () => BRIEF;
      const saved = {
        action: "draft_saved",
        draftId: ID,
        url: "https://tasks.example/orders/" + ID,
      } as const;
      client.createOrder = vi.fn(async () => saved);
      const result = await invoke(
        [...postArgs, "--category", "software-api", ...(explicit ? ["--draft"] : [])],
        dependencies,
      );
      expect(result.code).toBe(0);
      expect(result.value).toMatchObject(saved);
      expect(client.createOrder).toHaveBeenCalledWith(
        expect.objectContaining({
          policyFamily: "software-api",
          ...(explicit ? { draft: true } : {}),
        }),
        expect.anything(),
      );
    },
  );
  it("reports supported-only post input and no replay after a timeout", async () => {
    const { client, dependencies } = await fixture();
    dependencies.readStdin = async () => BRIEF;
    const result = await invoke(
      [
        ...postArgs,
        "--intake",
        "submissions",
        "--max-awards",
        "3",
        "--webhook",
        "https://example.com/hook",
      ],
      dependencies,
    );
    expect(result.code).toBe(0);
    expect(result.value!.unsupportedFields).toEqual([]);
    expect(client.createOrder).toHaveBeenCalledWith(
      {
        title: "Build a page",
        description: BRIEF,
        policyFamily: "general-digital",
        market: {
          intake: "submissions",
          maxAwards: 3,
          audience: "anyone",
          proofKinds: ["url", "file"],
          budget: { network: "eip155:8453", asset: "USDC", amountBaseUnits: "100000000" },
          deadlineAt: "2026-10-10T12:00:00.000Z",
        },
      },
      { idempotencyKey: KEY },
    );
    expect(client.configureWebhook).toHaveBeenCalledWith(ID, { url: "https://example.com/hook" });
    client.createOrder = vi.fn(async () => {
      throw new TasksClientError("timeout", "The task request timed out.");
    });
    const failed = await invoke(postArgs, dependencies);
    expect(failed.code).toBe(1);
    expect(failed.value).toEqual({
      ok: false,
      error: { code: "timeout", message: "The task request timed out." },
    });
    expect(client.createOrder).toHaveBeenCalledOnce();
  });

  it("stops after an upload failure and never submits partial proof", async () => {
    const { home, client, dependencies } = await fixture();
    const path = join(home, "proof.txt");
    await writeFile(path, "Some evidence");
    client.uploadFile = vi.fn(async () => {
      throw new TasksClientError("http", "Denied", 403);
    });
    const failed = await invoke(
      ["submit", ID, "--proof", "https://example.com/proof", "--file", path],
      dependencies,
    );
    expect(failed.code).toBe(1);
    expect((failed.value!.error as { message: string }).message).toContain("Run vapi login");
    expect(client.submit).not.toHaveBeenCalled();
  });

  it("uses the account's bearer and refuses credentials for another origin", async () => {
    const { dependencies, store, secrets } = await fixture();
    await store.create("other");
    const workerLink = store.entry("worker")!.link!;
    await store.setLink("other", { ...workerLink, clientId: "test-other" });
    await secrets.set(
      agentSecretAccounts("other").tokens,
      JSON.stringify({
        accessToken: "other-bearer",
        refreshable: false,
        expiresAt: NOW.getTime() + 86400000,
        scopes: ["tasks:read", "tasks:write"],
      }),
    );
    const factory = vi.fn((_options: TasksClientOptions) => fakeClient());
    dependencies.tasks!.client = factory;
    expect((await invoke(["show", ID, "--account", "other"], dependencies)).code).toBe(0);
    expect(factory).toHaveBeenLastCalledWith(expect.objectContaining({ token: "other-bearer" }));
    dependencies.env = { VAPI_REGISTRY_URL: "https://another.example" };
    const failed = await invoke(["show", ID], dependencies);
    expect(failed.code).toBe(1);
    expect(failed.value).toMatchObject({ error: { code: "not_signed_in" } });
    expect(factory).toHaveBeenCalledOnce();
  });

  it("leaves reads anonymous when the selected wallet has no stored token", async () => {
    const { dependencies, secrets } = await fixture();
    await secrets.remove(agentSecretAccounts("worker").tokens);
    const factory = vi.fn((_options: TasksClientOptions) => fakeClient());
    dependencies.tasks!.client = factory;
    expect((await invoke(["show", ID], dependencies)).code).toBe(0);
    expect(factory.mock.calls[0]![0]).not.toHaveProperty("token");
  });

  it("derives every terminal private receipt from its escrow address", async () => {
    const workOrder = order().workOrder;
    const terms: TaskMilestone["terms"] = {
      version: "work-milestone-terms-v1",
      title: "Build a page",
      description: BRIEF,
      acceptanceCriteria: ["Contact form works"],
      workDurationSeconds: 172800,
      acceptanceWindowSeconds: 604800,
      budget: {
        network: "eip155:8453",
        asset: `eip155:8453/erc20:${ADDRESS}`,
        amountBaseUnits: "100000000",
      },
      escrow: { protocol: "escrow-v1", contract: ESCROW },
      evidenceRules: { acceptedInputs: ["text"], exactCommitRequired: false },
    };
    const milestone: TaskMilestone = {
      id: PROPOSAL_ID,
      workOrderId: ID,
      ordinal: 1,
      state: "released",
      terms,
      termsHash: `0x${"ab".repeat(32)}`,
      termsFrozenAt: NOW.toISOString(),
      network: "eip155:8453",
      asset: terms.budget.asset,
      amountBaseUnits: "100000000",
      escrowProtocol: "escrow-v1",
      escrowContract: ESCROW,
      escrowState: "resolved",
      resolution: "release",
      offerDeadlineAt: null,
      workDeadlineAt: null,
      acceptanceDeadlineAt: null,
      dispute: null,
      chainOperation: null,
      artifact: null,
      fundingTxHash: null,
      settlementTxHash: null,
      fundedAt: null,
      deliveredAt: null,
      settledAt: NOW.toISOString(),
      createdAt: NOW.toISOString(),
      updatedAt: NOW.toISOString(),
    };
    const settled = privateOrderResponse({
      workOrder: {
        ...workOrder,
        state: "completed",
        milestones: [milestone, { ...milestone, id: KEY, ordinal: 2, escrowContract: ADDRESS }],
      },
    });
    const { dependencies } = await fixture(true, fakeClient({ getOrder: async () => settled }));
    const result = await invoke(["show", ID], dependencies);
    expect(result.code).toBe(0);
    expect(result.value).toMatchObject({
      receiptUrl: `https://api.vapinetwork.ai/receipts/${ESCROW}`,
      receiptUrlSource: "escrow",
    });
    expect(result.value!.receipts).toHaveLength(2);
    const human = await invoke(["show", ID], dependencies, false);
    expect(human.stdout.join("\n")).toContain(
      `Receipt (from escrow): https://api.vapinetwork.ai/receipts/${ESCROW}`,
    );
    expect(human.stdout.join("\n")).toContain(`https://api.vapinetwork.ai/receipts/${ADDRESS}`);
  });

  it("does not derive a receipt from first-dispute settlement metadata", async () => {
    const disputed = milestoneOrder({
      milestoneState: "evaluating",
      escrowState: "disputed",
    });
    if (disputed.workOrder.version !== "work-order-view-v1")
      throw new Error("private order expected");
    const milestone = disputed.workOrder.milestones[0]!;
    milestone.settledAt = NOW.toISOString();
    milestone.settlementTxHash = `0x${"cd".repeat(32)}`;
    const { dependencies } = await fixture(true, fakeClient({ getOrder: async () => disputed }));
    const result = await invoke(["show", ID], dependencies);
    expect(result.code).toBe(0);
    expect(result.value).toMatchObject({ receipts: [] });
    expect(result.value).not.toHaveProperty("receiptUrl");
  });

  it("signs submission proof without changing the signed values", async () => {
    const { dependencies, client } = await fixture();
    expect(
      (await invoke(["submit", ID, "--proof", "https://example.com/proof"], dependencies)).code,
    ).toBe(0);
    const input = vi.mocked(client.submit).mock.calls[0]![1];
    if (!("signedPayload" in input)) throw new Error("Expected signed submission");
    expect(
      await verifyMessage({
        address: input.signedPayload.providerAddress as `0x${string}`,
        signature: input.signature as `0x${string}`,
        message: canonicalJson(input.signedPayload),
      }),
    ).toBe(true);
  });

  describe("escrow task verbs", () => {
    it("exposes the lazy local signing identity without producing a signature", async () => {
      const { dependencies } = await fixture(true, fakeClient());
      const signer = privateKeyToAccount(`0x${"12".repeat(32)}`);
      const signMessage = vi.fn(signer.signMessage);
      const signTransaction = vi.fn(signer.signTransaction);
      const unlock = vi
        .spyOn(WalletStore.prototype, "unlock")
        .mockResolvedValue({ ...signer, signMessage, signTransaction });
      try {
        const context = await taskContext(
          parseArguments([], { valueOptions: new Set(["--wallet"]), maximumPositionals: 0 }),
          { stdout: () => {}, stderr: () => {} },
          dependencies,
        );
        const chain = context.chain as TasksChain & {
          getSigningAddress?: () => Promise<`0x${string}`>;
        };
        expect(await chain.getSigningAddress?.()).toBe(signer.address);
        expect(signMessage).not.toHaveBeenCalled();
        expect(signTransaction).not.toHaveBeenCalled();
        expect(dependencies.fetchImpl).not.toHaveBeenCalled();
      } finally {
        unlock.mockRestore();
      }
    });

    it("forwards an explicit counterparty to each money action", async () => {
      const client = fakeClient({ getOrder: async () => milestoneOrder() });
      const chain = fakeChain();
      const { dependencies, home } = await fixture(true, client);
      dependencies.tasks!.chain = chain;
      let sequence = 0;
      dependencies.tasks!.randomUUID = () =>
        `aaaaaaaa-aaaa-4aaa-8aaa-${String(++sequence).padStart(12, "0")}`;
      await writeProfile(home, { maxPerTaskUsd: 200, approveAboveUsd: 200 });
      for (const [verb, method] of [
        ["fund", "fund"],
        ["release", "release"],
        ["refund", "refund"],
        ["dispute", "dispute"],
        ["counter-evidence", "counterEvidence"],
        ["resolve-unmatched", "resolveUnmatched"],
      ] as const) {
        const args = [
          verb,
          ID,
          "--counterparty",
          ADDRESS,
          ...(["dispute", "counter-evidence"].includes(verb)
            ? ["--evidence-hash", `0x${"ab".repeat(32)}`]
            : []),
        ];
        const result = await invoke(args, dependencies);
        expect(result.code, JSON.stringify(result.value)).toBe(0);
        expect(chain[method]).toHaveBeenCalledWith(
          expect.objectContaining({ counterparty: ADDRESS }),
        );
      }
    });

    it.each(["dispute", "counter-evidence"])(
      "requires approval for a %s fee in non-interactive mode",
      async (verb) => {
        const client = fakeClient({ getOrder: async () => milestoneOrder() });
        const chain = fakeChain({ disputeFee: vi.fn(async () => 20_000_000n) });
        const { dependencies, home } = await fixture(true, client);
        dependencies.tasks!.chain = chain;
        await writeProfile(home, { maxPerTaskUsd: 100, approveAboveUsd: 10 });
        const result = await invoke(
          [verb, ID, "--evidence-hash", `0x${"ab".repeat(32)}`],
          dependencies,
        );
        expect(result.code).toBe(3);
        expect(result.value).toMatchObject({
          ok: false,
          approval: true,
          disputeFee: { baseUnits: "20000000", usd: "20.00" },
        });
        expect(chain.dispute).not.toHaveBeenCalled();
        expect(chain.counterEvidence).not.toHaveBeenCalled();
      },
    );

    it("only rejects a genuinely unknown verb", async () => {
      const result = await invoke(["nonsense"], {});
      expect(result.code).toBe(1);
      expect(result.value).toMatchObject({ ok: false, error: { code: "usage_error" } });
    });

    it.each([
      ["sign"],
      ["fund"],
      ["deliver"],
      ["release"],
      ["refund"],
      ["dispute"],
      ["counter-evidence"],
      ["resolve-unmatched"],
      ["watch"],
    ])("parses task %s as a known verb before validating its arguments", async (verb) => {
      const result = await invoke([verb], {});
      expect(result.code).toBe(1);
      expect((result.value!.error as { message: string }).message).not.toContain(
        "task <search|show",
      );
    });

    it.each([
      ["dispute", ID, "--evidence-hash", "abcd"],
      ["counter-evidence", ID, "--evidence-hash", "abcd"],
      ["release", ID, "--counterparty", "0x1234"],
      ["sign", ID, "--counterparty", "0x1234"],
      ["resolve-unmatched", ID, "--counterparty", "0x1234"],
      ["dispute", ID, "--evidence-hash", `0X${"ab".repeat(32)}`],
      ["deliver", ID, "--note", "Delivered"],
      ["deliver", ID, "--files", "missing.txt"],
      ["watch", ID, "--interval", "999ms"],
      ["watch", ID, "--interval", "1s", "--timeout", "0s"],
      ["watch", ID, "--until", "imaginary"],
    ])("rejects invalid escrow arguments %j", async (...argv) => {
      const { dependencies } = await fixture();
      const result = await invoke(argv, dependencies);
      expect(result.code).toBe(1);
      expect(result.value).toMatchObject({
        ok: false,
        error: { code: "usage_error", message: expect.any(String) },
      });
    });

    it("accepts every known watch terminal state", async () => {
      const states = [
        "open",
        "awarded",
        "funded",
        "delivered",
        "paid",
        "released",
        "refunded",
        "disputed",
        "expired",
        "closed",
        "completed",
        "cancelled",
      ];
      for (const state of states) {
        const client = fakeClient({
          events: vi.fn(async () => ({ events: [], nextAfter: 0 })),
        });
        const { dependencies } = await fixture(true, client);
        let clock = NOW.getTime();
        dependencies.now = () => new Date(clock);
        dependencies.tasks!.sleep = vi.fn(async (milliseconds) => {
          clock += milliseconds;
        });
        const result = await invoke(
          ["watch", ID, "--until", state, "--interval", "1s", "--timeout", "1s"],
          dependencies,
        );
        expect((result.value!.error as { message: string }).message).not.toContain(
          "--until must be",
        );
      }
    });

    it("reads multiple delivery paths from one flag and repeated flags, and rejects directories", async () => {
      const { home, dependencies } = await fixture(
        true,
        fakeClient({ getOrder: async () => milestoneOrder({ role: "provider" }) }),
      );
      const a = join(home, "a.txt"),
        b = join(home, "b.md"),
        directory = join(home, "folder");
      await writeFile(a, "alpha");
      await writeFile(b, "beta");
      await mkdir(directory);
      dependencies.tasks!.chain = fakeChain();
      expect(
        (await invoke(["deliver", ID, "--files", a, b, "--note", "Done"], dependencies, true, true))
          .code,
      ).toBe(0);
      expect(
        (
          await invoke(
            ["deliver", ID, "--files", a, "--files", b, "--note", "Done"],
            dependencies,
            true,
            true,
          )
        ).code,
      ).toBe(0);
      const invalid = await invoke(
        ["deliver", ID, "--files", directory, "--note", "Done"],
        dependencies,
      );
      expect(invalid.code).toBe(1);
      expect((invalid.value!.error as { message: string }).message).toMatch(/file|directory/iu);
    });

    it.each([500, undefined, null])("reports fund money and feeBp %s", async (feeBp) => {
      const client = fakeClient({ getOrder: async () => milestoneOrder() });
      const deployed = await client.deployment();
      client.deployment = vi.fn(async () => {
        if (feeBp === undefined) {
          const withoutFee = { ...deployed };
          delete withoutFee.feeBp;
          return withoutFee;
        }
        return { ...deployed, feeBp };
      });
      const { home, dependencies, store } = await fixture(true, client);
      dependencies.tasks!.chain = missingTasksChain;
      await writeProfile(home);
      const chain = fakeChain();
      dependencies.tasks!.chain = chain;
      const unlock = vi.spyOn(store, "unlock");
      const result = await invoke(["fund", ID, "--yes"], dependencies);
      expect(result.code).toBe(0);
      expect(result.value).toMatchObject({
        command: "task fund",
        wallet: "worker",
        ok: true,
        money: { feeBp: feeBp ?? null, gross: { baseUnits: "100000000" } },
        policySource: "agent-profile",
        policyDecision: "ok",
        result: expect.any(Object),
      });
      expect(chain.fund).toHaveBeenCalledOnce();
      expect(unlock).not.toHaveBeenCalled();
    });

    it("uses defaults without a matching profile and fails closed on ambiguous or invalid profiles", async () => {
      const client = fakeClient({ getOrder: async () => milestoneOrder({ amount: "1000000" }) });
      const first = await fixture(true, client);
      first.dependencies.tasks!.chain = fakeChain();
      const fallback = await invoke(["fund", ID, "--yes"], first.dependencies);
      expect(fallback.value).toMatchObject({ policySource: "defaults" });

      const second = await fixture(true, client);
      second.dependencies.tasks!.chain = fakeChain();
      await writeProfile(second.home, { name: "one" });
      await writeProfile(second.home, { name: "two" });
      expect((await invoke(["fund", ID, "--yes"], second.dependencies)).code).toBe(1);

      const third = await fixture(true, client);
      third.dependencies.tasks!.chain = fakeChain();
      await mkdir(join(third.home, "agents"), { recursive: true });
      await writeFile(join(third.home, "agents", "broken.json"), "{");
      expect((await invoke(["fund", ID, "--yes"], third.dependencies)).code).toBe(1);
    });

    it("refuses per-task and daily funding without mutating the ledger", async () => {
      for (const setup of ["perTask", "perDay"] as const) {
        const client = fakeClient({ getOrder: async () => milestoneOrder() });
        const { home, dependencies, store } = await fixture(true, client);
        await writeProfile(home, { maxPerTaskUsd: setup === "perTask" ? 50 : 200 });
        await store.setSpendCaps("worker", {
          perCallAtomic: "200000000",
          perDayAtomic: setup === "perDay" ? "50000000" : "200000000",
        });
        const ledger = join(home, "spend-ledger.json");
        const before =
          setup === "perDay"
            ? JSON.stringify({
                version: 1,
                rows: [{ wallet: "worker", date: "2026-10-08", spentAtomic: "150000001" }],
              })
            : "missing";
        if (setup === "perDay") await writeFile(ledger, before);
        const unlock = vi.spyOn(store, "unlock");
        const result = await invoke(["fund", ID, "--yes"], dependencies);
        expect(result.code).toBe(2);
        expect(result.value).toMatchObject({
          ok: false,
          reason: `policy.${setup}`,
          policyDecision: `policy.${setup}`,
        });
        expect(unlock).not.toHaveBeenCalled();
        expect(await readFile(ledger, "utf8").catch(() => "missing")).toBe(before);
      }
    });

    it.each([
      { json: true, interactive: true, env: {} },
      { json: false, interactive: false, env: {} },
      { json: false, interactive: true, env: { CI: "" } },
    ])(
      "requires approval without prompting or funding in mode %j",
      async ({ json, interactive, env }) => {
        const client = fakeClient({ getOrder: async () => milestoneOrder() });
        const { home, dependencies, store } = await fixture(true, client);
        await writeProfile(home, { approveAboveUsd: 10 });
        const unlock = vi.spyOn(store, "unlock");
        dependencies.env = env;
        dependencies.interactive = interactive;
        const line = vi.fn(async () => "yes");
        dependencies.prompts = { secret: async () => "test-passphrase", line };
        const result = await invoke(["fund", ID], dependencies, json);
        expect(result.code).toBe(3);
        expect(unlock).not.toHaveBeenCalled();
        expect(line).not.toHaveBeenCalled();
        expect(await readFile(join(home, "spend-ledger.json"), "utf8").catch(() => "missing")).toBe(
          "missing",
        );
        if (json)
          expect(result.value).toMatchObject({
            ok: false,
            approval: true,
            policySource: "agent-profile",
          });
      },
    );

    it("prompts visibly for funding and handles yes and decline", async () => {
      for (const answer of ["yes", "no"] as const) {
        const client = fakeClient({ getOrder: async () => milestoneOrder() });
        const { home, dependencies } = await fixture(true, client);
        await writeProfile(home, { approveAboveUsd: 10 });
        const chain = fakeChain();
        dependencies.tasks!.chain = chain;
        dependencies.interactive = true;
        dependencies.prompts = {
          secret: async () => "test-passphrase",
          line: vi.fn(async () => answer),
        };
        const result = await invoke(["fund", ID], dependencies, false);
        expect(dependencies.prompts.line).toHaveBeenCalledWith(
          expect.stringMatching(/\$100\.00|100/),
        );
        expect(chain.fund).toHaveBeenCalledTimes(answer === "yes" ? 1 : 0);
        expect(result.code).toBe(answer === "yes" ? 0 : 1);
        if (answer === "no") expect(result.stderr).toContain("Not approved; nothing was signed.");
      }
    });

    it("refuses a daily-cap race after approval without reserving or signing", async () => {
      const { home, dependencies } = await fixture(
        true,
        fakeClient({ getOrder: async () => milestoneOrder() }),
      );
      await writeProfile(home, { approveAboveUsd: 10 });
      const ledger = join(home, "spend-ledger.json");
      const racedSpend = JSON.stringify({
        version: 1,
        rows: [{ wallet: "worker", date: "2026-10-08", spentAtomic: "150000000" }],
      });
      dependencies.interactive = true;
      dependencies.prompts = {
        secret: async () => "test-passphrase",
        line: async () => {
          await writeFile(ledger, racedSpend);
          return "yes";
        },
      };
      const chain = fakeChain();
      dependencies.tasks!.chain = chain;
      const result = await invoke(["fund", ID], dependencies, false);
      expect(result.code).toBe(2);
      expect(result.stderr).toContain("Policy: refused (policy.perDay).");
      expect(chain.fund).not.toHaveBeenCalled();
      expect(await readFile(ledger, "utf8")).toBe(racedSpend);
    });

    it("checks chain availability before reserving and never retries an ambiguous fund", async () => {
      const client = fakeClient({ getOrder: async () => milestoneOrder() });
      const { home, dependencies } = await fixture(true, client);
      await writeProfile(home);
      dependencies.tasks!.chain = missingTasksChain;
      const missing = await invoke(["fund", ID, "--yes"], dependencies);
      expect(missing.value).toEqual({
        ok: false,
        error: {
          code: "chain_unavailable",
          message: "An acting wallet is required for task chain operations.",
        },
      });
      expect(await readFile(join(home, "spend-ledger.json"), "utf8").catch(() => "missing")).toBe(
        "missing",
      );

      const chain = fakeChain({
        fund: vi.fn(async () => {
          throw new TasksChainError("broadcast uncertain", true);
        }),
      });
      dependencies.tasks!.chain = chain;
      expect((await invoke(["fund", ID, "--yes"], dependencies)).code).toBe(1);
      expect(chain.fund).toHaveBeenCalledOnce();
    });

    it("releases a funding reservation when lazy chain initialization fails", async () => {
      const client = fakeClient({ getOrder: async () => milestoneOrder() });
      const { home, dependencies } = await fixture(true, client);
      await writeProfile(home);
      const unlock = vi
        .spyOn(WalletStore.prototype, "unlock")
        .mockRejectedValue(new Error("vault unavailable"));

      const result = await invoke(["fund", ID, "--yes"], dependencies);
      unlock.mockRestore();

      expect(result).toMatchObject({
        code: 1,
        value: {
          error: {
            code: "task_error",
            message: "Error: Task chain operation failed.",
          },
        },
      });
      expect(JSON.parse(await readFile(join(home, "spend-ledger.json"), "utf8"))).toEqual({
        version: 1,
        rows: [{ date: "2026-10-08", spentAtomic: "0", wallet: "worker" }],
      });
    });

    it("retains a funding reservation when persisted exposure predates lazy initialization failure", async () => {
      const client = fakeClient({ getOrder: async () => milestoneOrder() });
      const { home, dependencies } = await fixture(true, client);
      await writeProfile(home);
      await createPendingTransactions(home).markExposure(PROPOSAL_ID);
      const unlock = vi
        .spyOn(WalletStore.prototype, "unlock")
        .mockRejectedValue(new Error("vault unavailable"));

      const result = await invoke(["fund", ID, "--yes"], dependencies);
      unlock.mockRestore();

      expect(result.code).toBe(1);
      expect(JSON.parse(await readFile(join(home, "spend-ledger.json"), "utf8"))).toMatchObject({
        version: 1,
        rows: [{ date: "2026-10-08", spentAtomic: "100000000", wallet: "worker" }],
      });
    });

    it("rejects funding when the local signer does not match the task party", async () => {
      const client = fakeClient({ getOrder: async () => milestoneOrder() });
      const { home, dependencies } = await fixture(true, client);
      await writeProfile(home);

      const result = await invoke(["fund", ID, "--yes"], dependencies);

      expect(result).toMatchObject({
        code: 1,
        value: {
          error: {
            code: "task_error",
            message: "The local signer does not match the authenticated task party.",
          },
        },
      });
    });

    it("records the escrow-funding reservation before a --yes chain call", async () => {
      const client = fakeClient({ getOrder: async () => milestoneOrder() });
      const { home, dependencies, store } = await fixture(true, client);
      await writeProfile(home, { approveAboveUsd: 10 });
      await store.setSpendCaps("worker", {
        perCallAtomic: "200000000",
        perDayAtomic: "200000000",
      });
      const fund = vi.fn(async () => {
        expect(JSON.parse(await readFile(join(home, "spend-ledger.json"), "utf8"))).toMatchObject({
          version: 1,
          rows: [
            {
              wallet: "worker",
              date: "2026-10-08",
              spentAtomic: "100000000",
              reservations: [{ id: KEY, amountAtomic: "100000000", kind: "escrow-funding" }],
            },
          ],
        });
        return chainResult();
      });
      dependencies.tasks!.chain = fakeChain({ fund });
      expect((await invoke(["fund", ID, "--yes"], dependencies)).code).toBe(0);
      expect(fund).toHaveBeenCalledOnce();
    });

    it("emits one canonical error when delivery preparation succeeds but C2 is unavailable", async () => {
      const client = fakeClient({ getOrder: async () => milestoneOrder({ role: "provider" }) });
      const { home, dependencies } = await fixture(true, client);
      dependencies.tasks!.chain = missingTasksChain;
      const path = join(home, "result.txt");
      await writeFile(path, "result");
      const unavailable = await invoke(
        ["deliver", ID, "--files", path, "--note", "Finished"],
        dependencies,
        true,
      );
      expect(unavailable.value).toEqual({
        ok: false,
        error: {
          code: "chain_unavailable",
          message: "An acting wallet is required for task chain operations.",
        },
      });
      expect(client.uploadFile).toHaveBeenCalledOnce();
    });

    it("delivers finalized metadata and returns its hash after chain success", async () => {
      const stdout: string[] = [];
      const client = fakeClient({ getOrder: async () => milestoneOrder({ role: "provider" }) });
      const { home, dependencies } = await fixture(true, client);
      const path = join(home, "local.md");
      await writeFile(path, "result");
      const expected = await prepareDeliveryManifest(
        [{ fileId: FILE_ID, fileName: "local.md", sha256: "ab".repeat(32), sizeBytes: 6 }],
        "Finished",
      );
      const deliver = vi.fn(async (input: Parameters<TasksChain["deliver"]>[0]) => {
        expect(stdout).toEqual([]);
        expect(input.manifest).toEqual(expected);
        return chainResult("delivered");
      });
      dependencies.tasks!.chain = fakeChain({ deliver });
      const code = await runCli(
        ["task", "deliver", ID, "--files", path, "--note", "Finished", "--no-wait", "--json"],
        { stdout: (line) => stdout.push(line), stderr: () => {} },
        dependencies,
      );
      expect(code).toBe(0);
      expect(stdout).toHaveLength(1);
      expect(JSON.parse(stdout[0]!)).toMatchObject({
        manifestHash: expected.manifestHash,
        result: expect.any(Object),
      });
      expect(client.uploadFile).toHaveBeenCalledWith(
        expect.objectContaining({
          fileName: "local.md",
          bytes: new Uint8Array(Buffer.from("result")),
        }),
      );
      expect(deliver).toHaveBeenCalledOnce();
    });

    it("reports when delivery resumes from the server only in human output", async () => {
      const client = fakeClient({ getOrder: async () => milestoneOrder({ role: "provider" }) });
      const { home, dependencies } = await fixture(true, client);
      const path = join(home, "result.txt");
      await writeFile(path, "result");
      dependencies.tasks!.chain = fakeChain({
        deliver: vi.fn(async () => ({
          ...chainResult("delivered"),
          resumedFromServer: true as const,
        })),
      });

      const human = await invoke(
        ["deliver", ID, "--files", path, "--note", "Finished"],
        dependencies,
        false,
      );
      expect(human.code).toBe(0);
      expect(human.stdout).toContain("delivery recorded");
      expect(human.stdout).toContain(
        "The server had already recorded this delivery; resumed from it.",
      );

      const json = await invoke(
        ["deliver", ID, "--files", path, "--note", "Finished"],
        dependencies,
      );
      expect(json.code).toBe(0);
      expect(json.value).toMatchObject({ result: { resumedFromServer: true } });
      expect(json.stdout.join("\n")).not.toContain(
        "The server had already recorded this delivery; resumed from it.",
      );
    });

    it("emits one canonical error when delivery chain execution fails", async () => {
      const client = fakeClient({ getOrder: async () => milestoneOrder({ role: "provider" }) });
      const { home, dependencies } = await fixture(true, client);
      const path = join(home, "result.txt");
      await writeFile(path, "result");
      dependencies.tasks!.chain = fakeChain({
        deliver: vi.fn(async () => {
          throw new TasksChainError("delivery failed", false);
        }),
      });
      const result = await invoke(
        ["deliver", ID, "--files", path, "--note", "Finished"],
        dependencies,
      );
      expect(result.value).toEqual({
        ok: false,
        error: { code: "task_error", message: "delivery failed" },
      });
    });

    it("does not serialize raw RPC transaction or authorization data", async () => {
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
      const client = fakeClient({ getOrder: async () => milestoneOrder({ role: "provider" }) });
      const { home, dependencies } = await fixture(true, client);
      const path = join(home, "result.txt");
      await writeFile(path, "result");
      dependencies.tasks!.chain = fakeChain({
        deliver: vi.fn(async () => {
          throw safeTasksChainError(source, false, true);
        }),
      });

      const result = await invoke(
        ["deliver", ID, "--files", path, "--note", "Finished"],
        dependencies,
      );
      const serialized = JSON.stringify(result.value);

      expect(result.value).toMatchObject({
        ok: false,
        error: { code: "task_error", message: expect.stringContaining("HttpRequestError") },
      });
      expect(serialized).not.toContain(rawTransaction);
      expect(serialized).not.toContain(authorizationSignature);
      expect(serialized).not.toContain("details");
      expect(serialized).not.toContain("cause");
    });

    it("requires approval before signing a scope in non-interactive mode", async () => {
      const scope = scopeFixture("provider");
      const client = fakeClient({
        getScopes: vi.fn(async () => taskResponse<"getScopes">({ scopes: [scope] })),
      });
      const { dependencies, store } = await fixture(true, client);
      const self = (await store.list()).find((wallet) => wallet.name === "worker")!.address!;
      client.getOrder = vi.fn(async () => signingOrder("client", self));
      const signScope = vi.fn();
      client.signScope = signScope;
      const signer = await store.unlock("worker", "test-passphrase");
      const signerCall = vi.spyOn(signer, "signMessage");
      const unlock = vi.spyOn(WalletStore.prototype, "unlock").mockResolvedValue(signer);

      const result = await invoke(["sign", ID], dependencies, false);

      expect(result.code).toBe(3);
      expect(unlock).not.toHaveBeenCalled();
      expect(signerCall).not.toHaveBeenCalled();
      expect(signScope).not.toHaveBeenCalled();
      expect(result.stdout).toContain("Approval is needed before signing this scope.");
    });

    it("declines an interactive scope confirmation before signing or posting", async () => {
      const scope = scopeFixture("provider");
      const client = fakeClient({
        getScopes: vi.fn(async () => taskResponse<"getScopes">({ scopes: [scope] })),
      });
      const { dependencies, store } = await fixture(true, client);
      const self = (await store.list()).find((wallet) => wallet.name === "worker")!.address!;
      client.getOrder = vi.fn(async () => signingOrder("client", self));
      client.signScope = vi.fn();
      dependencies.interactive = true;
      dependencies.prompts = {
        secret: async () => "test-passphrase",
        line: vi.fn(async () => "n"),
      };
      const signer = await store.unlock("worker", "test-passphrase");
      const signerCall = vi.spyOn(signer, "signMessage");
      const unlock = vi.spyOn(WalletStore.prototype, "unlock").mockResolvedValue(signer);

      const result = await invoke(["sign", ID], dependencies, false);

      expect(result.code).toBe(1);
      expect(dependencies.prompts.line).toHaveBeenCalledWith("Sign this scope? [y/N] ");
      expect(unlock).not.toHaveBeenCalled();
      expect(signerCall).not.toHaveBeenCalled();
      expect(client.signScope).not.toHaveBeenCalled();
    });

    it("prints the poster direction, terms, and local signer before --yes signs", async () => {
      const scope = scopeFixture("provider");
      const stdout: string[] = [];
      const accepted = taskResponse<"signScope">({
        scope: { ...scope, state: "accepted", milestoneId: PROPOSAL_ID },
        milestone: {
          id: PROPOSAL_ID,
          workOrderId: ID,
          ordinal: 1,
          termsHash: scope.termsHash,
          termsFrozenAt: NOW.toISOString(),
        },
      });
      const client = fakeClient({
        getScopes: vi.fn(async () => taskResponse<"getScopes">({ scopes: [scope] })),
        signScope: vi.fn(async () => {
          expect(stdout).toContain(
            `You are the poster: you will fund $100.00 USDC into escrow for worker ${scopeProposer.address}`,
          );
          return accepted;
        }),
      });
      const { dependencies, store } = await fixture(true, client);
      const self = (await store.list()).find((wallet) => wallet.name === "worker")!.address!;
      client.getOrder = vi.fn(async () => signingOrder("client", self));
      const originalUnlock = WalletStore.prototype.unlock;
      const signMessage = vi.fn();
      vi.spyOn(WalletStore.prototype, "unlock").mockImplementation(async function (
        this: WalletStore,
        ...args
      ) {
        const unlocked = await originalUnlock.apply(this, args);
        const originalSignMessage = unlocked.signMessage.bind(unlocked);
        return {
          ...unlocked,
          signMessage: async (input) => {
            expect(stdout).toContain(
              `You are the poster: you will fund $100.00 USDC into escrow for worker ${scopeProposer.address}`,
            );
            signMessage();
            return await originalSignMessage(input);
          },
        };
      });

      const stderr: string[] = [];
      const code = await runCli(
        ["task", "sign", ID, "--yes", "--no-wait"],
        { stdout: (line) => stdout.push(line), stderr: (line) => stderr.push(line) },
        dependencies,
      );

      expect(code).toBe(0);
      expect(stdout).toContain(
        `You are the poster: you will fund $100.00 USDC into escrow for worker ${scopeProposer.address}`,
      );
      expect(stdout).toContain(`Deadline: ${NOW.toISOString()}`);
      expect(stdout).toContain(`Local signer: ${self}`);
      expect(signMessage).toHaveBeenCalledOnce();
      expect(client.signScope).toHaveBeenCalledOnce();
    });

    it.each(["y", "yes"])(
      "accepts interactive %s and prints the worker direction before signing",
      async (answer) => {
        const scope = scopeFixture();
        const accepted = taskResponse<"signScope">({
          scope: { ...scope, state: "accepted", milestoneId: PROPOSAL_ID },
          milestone: {
            id: PROPOSAL_ID,
            workOrderId: ID,
            ordinal: 1,
            termsHash: scope.termsHash,
            termsFrozenAt: NOW.toISOString(),
          },
        });
        const client = fakeClient({
          getScopes: vi.fn(async () => taskResponse<"getScopes">({ scopes: [scope] })),
          signScope: vi.fn(async () => accepted),
        });
        const { dependencies, store } = await fixture(true, client);
        const self = (await store.list()).find((wallet) => wallet.name === "worker")!.address!;
        client.getOrder = vi.fn(async () => signingOrder("provider", self));
        dependencies.tasks!.chain = fakeChain();
        dependencies.interactive = true;
        dependencies.prompts = {
          secret: async () => "test-passphrase",
          line: vi.fn(async () => answer),
        };

        const result = await invoke(["sign", ID], dependencies, false);

        expect(result.code).toBe(0);
        expect(result.stdout).toContain(
          `You are the worker: you will deliver to poster ${scopeProposer.address} and be paid $100.00 USDC`,
        );
        expect(dependencies.prompts.line).toHaveBeenCalledWith("Sign this scope? [y/N] ");
        expect(client.signScope).toHaveBeenCalledOnce();
      },
    );

    it("returns approval_needed JSON without signing when --yes is absent", async () => {
      const scope = scopeFixture("provider");
      const client = fakeClient({
        getScopes: vi.fn(async () => taskResponse<"getScopes">({ scopes: [scope] })),
      });
      const { dependencies, store } = await fixture(true, client);
      const self = (await store.list()).find((wallet) => wallet.name === "worker")!.address!;
      client.getOrder = vi.fn(async () => signingOrder("client", self));
      client.signScope = vi.fn();
      const signer = await store.unlock("worker", "test-passphrase");
      const signerCall = vi.spyOn(signer, "signMessage");
      const unlock = vi.spyOn(WalletStore.prototype, "unlock").mockResolvedValue(signer);
      const line = vi.fn(async () => "yes");
      dependencies.interactive = true;
      dependencies.prompts = { secret: async () => "test-passphrase", line };

      const result = await invoke(["sign", ID], dependencies);

      expect(result.code).toBe(3);
      expect(result.value).toMatchObject({
        command: "task sign",
        wallet: "worker",
        ok: false,
        approval: true,
        reason: "approval_needed",
      });
      expect(unlock).not.toHaveBeenCalled();
      expect(signerCall).not.toHaveBeenCalled();
      expect(client.signScope).not.toHaveBeenCalled();
      expect(line).not.toHaveBeenCalled();
    });

    it("requires approval before accepted-worker recovery unlocks or writes a binding", async () => {
      const proposed = scopeFixture();
      const client = fakeClient();
      const { dependencies, home, store } = await fixture(true, client);
      const signer = await store.unlock("worker", "test-passphrase");
      const self = signer.address;
      const localSignature = await signer.signMessage({
        message: canonicalJson(proposed.signingPayload),
      });
      const acceptedScope = taskResponse<"getScopes">({
        scopes: [
          {
            ...proposed,
            state: "accepted",
            counterpartyAddress: self,
            counterpartySignature: localSignature,
            acceptedAt: NOW.toISOString(),
            milestoneId: PROPOSAL_ID,
          },
        ],
      }).scopes[0]!;
      client.getOrder = vi.fn(async () => signingOrder("provider", self));
      client.getScopes = vi.fn(async () => taskResponse<"getScopes">({ scopes: [acceptedScope] }));
      client.signScope = vi.fn();
      const signerCall = vi.spyOn(signer, "signMessage");
      const unlock = vi.spyOn(WalletStore.prototype, "unlock").mockResolvedValue(signer);
      const line = vi.fn(async () => "yes");
      dependencies.prompts = { secret: async () => "test-passphrase", line };

      const result = await invoke(
        ["sign", ID, "--counterparty", scopeProposer.address],
        dependencies,
        false,
      );

      expect(result.code).toBe(3);
      expect(unlock).not.toHaveBeenCalled();
      expect(signerCall).not.toHaveBeenCalled();
      expect(line).not.toHaveBeenCalled();
      expect(client.signScope).not.toHaveBeenCalled();
      await expect(
        readFile(join(home, "tasks", "scope-bindings.json"), "utf8"),
      ).rejects.toMatchObject({ code: "ENOENT" });
    });

    it("signs the canonical scope then accepts it, maps roles, and reports a partial create failure", async () => {
      const scope = scopeFixture();
      const accepted = taskResponse<"signScope">({
        scope: { ...scope, state: "accepted", milestoneId: PROPOSAL_ID },
        milestone: {
          id: PROPOSAL_ID,
          workOrderId: ID,
          ordinal: 1,
          termsHash: scope.termsHash,
          termsFrozenAt: NOW.toISOString(),
        },
      });
      const calls: string[] = [];
      const client = fakeClient({
        getOrder: vi.fn(async () => milestoneOrder({ role: "provider", escrowState: null })),
        getScopes: vi.fn(async () => taskResponse<"getScopes">({ scopes: [scope] })),
        signScope: vi.fn(async () => {
          calls.push("client.signScope");
          return accepted;
        }),
      });
      const chain = fakeChain({
        signScopeMessage: vi.fn(async () => {
          calls.push("chain.signScopeMessage");
          return hex("ef".repeat(65));
        }),
        createEscrow: vi.fn(async () => {
          calls.push("chain.createEscrow");
          return chainResult();
        }),
      });
      const { dependencies, store } = await fixture(true, client);
      const self = (await store.list()).find((wallet) => wallet.name === "worker")!.address!;
      client.getOrder = vi.fn(async () => signingOrder("provider", self));
      dependencies.tasks!.chain = chain;
      const result = await invoke(["sign", ID, "--yes"], dependencies);
      expect(chain.signScopeMessage).not.toHaveBeenCalled();
      expect(client.signScope).toHaveBeenCalled();
      expect(chain.createEscrow).toHaveBeenCalledOnce();
      expect(calls).toEqual(["client.signScope", "chain.createEscrow"]);
      const signed = vi.mocked(client.signScope).mock.calls[0]![1];
      expect(signed.signedPayload).toEqual(scope.signingPayload);
      expect(
        await verifyMessage({
          address: (await store.list()).find((wallet) => wallet.name === "worker")!
            .address as `0x${string}`,
          message: canonicalJson(scope.signingPayload),
          signature: signed.signature as `0x${string}`,
        }),
      ).toBe(true);
      expect(result.value).toMatchObject({
        scope: expect.any(Object),
        milestone: expect.any(Object),
        escrowCreation: expect.any(Object),
        terms: {
          amountBaseUnits: "100000000",
          asset: `eip155:8453/erc20:${ADDRESS}`,
          network: "eip155:8453",
          deadline: NOW.toISOString(),
          deliverables: ["A working page"],
          title: "Build a page",
        },
      });

      chain.createEscrow = vi.fn(async () => {
        throw new TasksChainError("create failed", false);
      });
      const failed = await invoke(["sign", ID, "--yes"], dependencies, true, true);
      expect(failed.code).toBe(1);
      expect(failed.values[0]).toMatchObject({
        scope: expect.any(Object),
        milestone: expect.any(Object),
      });
      expect(failed.value).toMatchObject({
        error: { message: expect.stringContaining("create failed") },
      });
    });

    it("prints verified scope terms before the signed confirmation", async () => {
      const scope = scopeFixture("provider");
      const accepted = taskResponse<"signScope">({
        scope: { ...scope, state: "accepted", milestoneId: PROPOSAL_ID },
        milestone: {
          id: PROPOSAL_ID,
          workOrderId: ID,
          ordinal: 1,
          termsHash: scope.termsHash,
          termsFrozenAt: NOW.toISOString(),
        },
      });
      const client = fakeClient({
        getOrder: vi.fn(async () => milestoneOrder({ role: "client", escrowState: null })),
        getScopes: vi.fn(async () => taskResponse<"getScopes">({ scopes: [scope] })),
        signScope: vi.fn(async () => accepted),
      });
      const { dependencies, store } = await fixture(true, client);
      const self = (await store.list()).find((wallet) => wallet.name === "worker")!.address!;
      client.getOrder = vi.fn(async () => signingOrder("client", self));
      dependencies.tasks!.chain = missingTasksChain;

      const result = await invoke(["sign", ID, "--yes"], dependencies, false);

      expect(result.code).toBe(0);
      expect(result.stdout.slice(-5)).toEqual([
        "Scope confirmation:",
        `You are the poster: you will fund $100.00 USDC into escrow for worker ${scopeProposer.address}`,
        `Deadline: ${NOW.toISOString()}`,
        `Local signer: ${self}`,
        `Accepted scope for task ${ID}.`,
      ]);
    });

    it("prints raw base units and the asset identifier for an unknown token", async () => {
      const original = scopeFixture("provider");
      const structuredTerms = {
        ...original.structuredTerms,
        budget: {
          ...original.structuredTerms.budget,
          asset: `eip155:8453/erc20:${ESCROW}`,
        },
      };
      const frozen = freezeScopeTerms(structuredTerms, original.brief);
      const scope = {
        ...original,
        structuredTerms,
        termsHash: frozen.termsHash,
        signingPayload: { ...original.signingPayload, termsHash: frozen.termsHash },
        proposerSignature: await scopeProposer.signMessage({
          message: canonicalJson({ ...original.signingPayload, termsHash: frozen.termsHash }),
        }),
      };
      const accepted = taskResponse<"signScope">({
        scope: { ...scope, state: "accepted", milestoneId: PROPOSAL_ID },
        milestone: {
          id: PROPOSAL_ID,
          workOrderId: ID,
          ordinal: 1,
          termsHash: frozen.termsHash,
          termsFrozenAt: NOW.toISOString(),
        },
      });
      const client = fakeClient({
        getOrder: vi.fn(async () => milestoneOrder({ role: "client", escrowState: null })),
        getScopes: vi.fn(async () => ({ scopes: [scope] })),
        signScope: vi.fn(async () => accepted),
      });
      const { dependencies, store } = await fixture(true, client);
      const self = (await store.list()).find((wallet) => wallet.name === "worker")!.address!;
      client.getOrder = vi.fn(async () => signingOrder("client", self));

      const result = await invoke(["sign", ID, "--yes"], dependencies, false);

      expect(result.stdout).toContain(
        `You are the poster: you will fund 100000000 base units (eip155:8453/erc20:${ESCROW}) into escrow for worker ${scopeProposer.address}`,
      );
    });

    it("lets the poster accept a scope with a local vault signature without C2", async () => {
      const scope = scopeFixture("provider");
      const accepted = taskResponse<"signScope">({
        scope: { ...scope, state: "accepted", milestoneId: PROPOSAL_ID },
        milestone: {
          id: PROPOSAL_ID,
          workOrderId: ID,
          ordinal: 1,
          termsHash: scope.termsHash,
          termsFrozenAt: NOW.toISOString(),
        },
      });
      const client = fakeClient({
        getOrder: vi.fn(async () => milestoneOrder({ role: "client", escrowState: null })),
        getScopes: vi.fn(async () => taskResponse<"getScopes">({ scopes: [scope] })),
        signScope: vi.fn(async () => accepted),
      });
      const { dependencies, store } = await fixture(true, client);
      const self = (await store.list()).find((wallet) => wallet.name === "worker")!.address!;
      client.getOrder = vi.fn(async () => signingOrder("client", self));
      const result = await invoke(["sign", ID, "--yes"], dependencies);
      expect(result.code).toBe(0);
      expect(result.value).toMatchObject({ escrowCreation: null });
      expect(client.signScope).toHaveBeenCalledOnce();
    });

    it("accepts a worker scope before reporting missing C2 escrow creation", async () => {
      const scope = scopeFixture();
      const client = fakeClient({
        getOrder: vi.fn(async () => milestoneOrder({ role: "provider", escrowState: null })),
        getScopes: vi.fn(async () => taskResponse<"getScopes">({ scopes: [scope] })),
      });
      const accepted = taskResponse<"signScope">({
        scope: { ...scope, state: "accepted", milestoneId: PROPOSAL_ID },
        milestone: {
          id: PROPOSAL_ID,
          workOrderId: ID,
          ordinal: 1,
          termsHash: scope.termsHash,
          termsFrozenAt: NOW.toISOString(),
        },
      });
      client.signScope = vi.fn(async () => accepted);
      const { dependencies, store } = await fixture(true, client);
      const self = (await store.list()).find((wallet) => wallet.name === "worker")!.address!;
      client.getOrder = vi.fn(async () => signingOrder("provider", self));
      dependencies.tasks!.chain = missingTasksChain;
      const result = await invoke(["sign", ID, "--yes"], dependencies, true, true);
      expect(result.values[0]).toMatchObject({ scope: { state: "accepted" } });
      expect(result.value).toEqual({
        ok: false,
        error: {
          code: "chain_unavailable",
          message: "An acting wallet is required for task chain operations.",
        },
      });
    });

    it.each(["release", "refund", "dispute"])(
      "emits money before task %s and calls the chain once",
      async (verb) => {
        const client = fakeClient({ getOrder: async () => milestoneOrder() });
        const chain = fakeChain();
        const { dependencies } = await fixture(true, client);
        dependencies.tasks!.chain = chain;
        const args = [
          verb,
          ID,
          ...(verb === "dispute" ? ["--evidence-hash", `0x${"ab".repeat(32)}`, "--yes"] : []),
        ];
        const result = await invoke(args, dependencies);
        expect(result.value).toMatchObject({
          command: `task ${verb}`,
          money: { gross: { baseUnits: verb === "dispute" ? "20000000" : "100000000" } },
          result: expect.any(Object),
        });
        const operation =
          verb === "release" ? chain.release : verb === "refund" ? chain.refund : chain.dispute;
        expect(operation).toHaveBeenCalledOnce();
        if (verb === "dispute")
          expect(result.values[0]).toMatchObject({
            disputeFee: { baseUnits: "20000000", usd: "20.00" },
          });
      },
    );

    it.each([
      [401, "token_expired", "token_expired (status 401)"],
      [403, undefined, "http_403 (status 403)"],
      [403, "not_allowed", "not_allowed: Reconciliation denied."],
    ] as const)(
      "shows the transaction hash after release reconciliation returns HTTP %i / %s",
      async (status, serverCode, diagnostic) => {
        const hash = `0x${"ab".repeat(32)}` as const;
        const cause = new TasksClientError("http", "Reconciliation denied.", status, serverCode);
        const failure = safeTasksChainError(cause, true, true, hash);
        const client = fakeClient({ getOrder: async () => milestoneOrder() });
        const { dependencies } = await fixture(true, client);
        dependencies.tasks!.chain = fakeChain({ release: vi.fn().mockRejectedValue(failure) });
        const args = ["release", ID];
        const human = await invoke(args, dependencies, false);
        expect(human.code).toBe(1);
        expect(human.stderr.join("\n")).toContain(diagnostic);
        expect(human.stderr.join("\n")).toContain(hash);
        const json = await invoke(args, dependencies);
        if (status === 403 && serverCode) {
          expect(json.value).toMatchObject({
            transactionHash: hash,
            broadcast: true,
            authorizationExposed: true,
            error: { code: serverCode },
          });
        } else {
          expect(json.value).toMatchObject({
            error: { code: "task_error", message: `${diagnostic} Transaction ${hash}.` },
          });
        }
      },
    );

    it("prints settlement money before invoking the chain in human output", async () => {
      for (const verb of ["release", "refund", "dispute"] as const) {
        const stdout: string[] = [];
        const client = fakeClient({ getOrder: async () => milestoneOrder() });
        const observed = vi.fn(async () => {
          expect(stdout.join("\n")).toContain("$100.00 gross");
          if (verb === "dispute") expect(stdout.join("\n")).toContain("dispute fee $20.00 USDC");
          return chainResult(
            verb === "release" ? "released" : verb === "refund" ? "refunded" : "disputed",
          );
        });
        const chain = fakeChain({ [verb]: observed });
        const { dependencies } = await fixture(true, client);
        dependencies.tasks!.chain = chain;
        const code = await runCli(
          [
            "task",
            verb,
            ID,
            ...(["release"].includes(verb) ? ["--no-wait"] : []),
            ...(verb === "dispute" ? ["--evidence-hash", `0x${"ab".repeat(32)}`, "--yes"] : []),
          ],
          { stdout: (line) => stdout.push(line), stderr: () => {} },
          dependencies,
        );
        expect(code).toBe(0);
        expect(observed).toHaveBeenCalledOnce();
      }
    });

    it("watches with cursor advance, event deduplication, until stop and a final summary", async () => {
      const event = {
        sequence: 1,
        type: "task.funded",
        at: NOW.toISOString(),
        actor: ADDRESS,
        payload: { state: "funded" },
      };
      const events = vi
        .fn()
        .mockResolvedValueOnce({ events: [event], nextAfter: 1 })
        .mockResolvedValueOnce({
          events: [
            event,
            { ...event, sequence: 2, type: "task.released", payload: { state: "released" } },
          ],
          nextAfter: 2,
        });
      const { dependencies } = await fixture(true, fakeClient({ events }));
      let clock = NOW.getTime();
      dependencies.now = () => new Date(clock);
      dependencies.tasks!.sleep = vi.fn(async (milliseconds) => {
        clock += milliseconds;
      });
      const result = await invoke(
        ["watch", ID, "--until", "released", "--interval", "1s", "--timeout", "10s"],
        dependencies,
        true,
        true,
      );
      expect(events).toHaveBeenNthCalledWith(1, ID, { after: 0, wait: 0 });
      expect(events).toHaveBeenNthCalledWith(2, ID, { after: 1, wait: 0 });
      expect(result.values.filter((value) => "event" in value)).toHaveLength(2);
      expect(result.value).toMatchObject({
        command: "task watch",
        ok: true,
        until: "released",
        cursor: 2,
      });
    });

    it("times out clearly, maps events 404, and never retries a failed auto-release", async () => {
      const client = fakeClient({
        events: vi.fn(async () => ({ events: [], nextAfter: 0 })),
        getOrder: async () =>
          milestoneOrder({
            amount: "1000000",
            milestoneState: "delivered",
            escrowState: "submitted",
          }),
      });
      const { dependencies } = await fixture(true, client);
      let clock = NOW.getTime();
      dependencies.now = () => new Date(clock);
      dependencies.tasks!.sleep = vi.fn(async (milliseconds) => {
        clock += milliseconds;
      });
      const timeout = await invoke(
        ["watch", ID, "--interval", "1s", "--timeout", "1s"],
        dependencies,
      );
      expect(timeout.code).toBe(1);
      expect((timeout.value!.error as { message: string }).message).toMatch(/timed out|timeout/iu);

      client.events = vi.fn(async () => {
        throw new TasksClientError("http", "missing", 404);
      });
      expect(
        (await invoke(["watch", ID, "--interval", "1s", "--timeout", "1s"], dependencies)).value,
      ).toMatchObject({ error: { code: "not_available" } });

      const chain = fakeChain({
        release: vi.fn(async () => {
          throw new TasksChainError("release failed", true);
        }),
      });
      dependencies.tasks!.chain = chain;
      client.events = vi.fn(async () => ({
        events: [
          {
            sequence: 1,
            type: "task.delivered",
            at: NOW.toISOString(),
            actor: ADDRESS,
            payload: { state: "delivered", milestoneId: PROPOSAL_ID },
          },
        ],
        nextAfter: 1,
      }));
      expect(
        (
          await invoke(
            ["watch", ID, "--auto-release", "--interval", "1s", "--timeout", "10s"],
            dependencies,
            true,
            true,
          )
        ).code,
      ).toBe(1);
      expect(chain.release).toHaveBeenCalledOnce();
    });

    it("does not auto-release an event that arrives after the timeout", async () => {
      let clock = NOW.getTime();
      const client = fakeClient({
        getOrder: async () => milestoneOrder({ amount: "1000000" }),
        events: vi.fn(async () => {
          clock += 2000;
          return {
            events: [
              {
                sequence: 1,
                type: "delivered",
                at: NOW.toISOString(),
                actor: ADDRESS,
                payload: {},
              },
            ],
            nextAfter: 1,
          };
        }),
      });
      const { dependencies } = await fixture(true, client);
      dependencies.now = () => new Date(clock);
      dependencies.tasks!.sleep = vi.fn(async (milliseconds) => {
        clock += milliseconds;
      });
      const chain = fakeChain();
      dependencies.tasks!.chain = chain;
      const result = await invoke(["watch", ID, "--auto-release", "--timeout", "1s"], dependencies);
      expect(result.code).toBe(1);
      expect(result.value).toMatchObject({ error: { code: "timeout" } });
      expect(chain.release).not.toHaveBeenCalled();
    });

    it("auto-releases below the threshold once and requires approval at equality", async () => {
      for (const amount of ["24999999", "25000000"] as const) {
        const stdout: string[] = [];
        const event = {
          sequence: 1,
          type: "task.delivered",
          at: NOW.toISOString(),
          actor: ADDRESS,
          payload: { state: "delivered", milestoneId: PROPOSAL_ID },
        };
        const client = fakeClient({
          events: vi.fn(async () => ({ events: [event], nextAfter: 1 })),
          getOrder: async () =>
            milestoneOrder({ amount, milestoneState: "delivered", escrowState: "submitted" }),
        });
        const { home, dependencies } = await fixture(true, client);
        await writeProfile(home, { autoReleaseBelowUsd: 25 });
        let clock = NOW.getTime();
        dependencies.now = () => new Date(clock);
        dependencies.tasks!.sleep = vi.fn(async (milliseconds) => {
          clock += milliseconds;
        });
        const release = vi.fn(async () => {
          expect(stdout.map((line) => JSON.parse(line))).toContainEqual(
            expect.objectContaining({
              command: "task watch",
              money: expect.objectContaining({ gross: { baseUnits: amount } }),
            }),
          );
          return chainResult("released");
        });
        const chain = fakeChain({ release });
        dependencies.tasks!.chain = chain;
        const code = await runCli(
          ["task", "watch", ID, "--auto-release", "--interval", "1s", "--timeout", "2s", "--json"],
          { stdout: (line) => stdout.push(line), stderr: () => {} },
          dependencies,
        );
        const values = stdout.map((line) => JSON.parse(line) as Record<string, unknown>);
        expect(chain.release).toHaveBeenCalledTimes(amount === "24999999" ? 1 : 0);
        if (amount === "25000000") {
          expect(code).toBe(3);
          expect(values.at(-1)).toMatchObject({
            ok: false,
            approval: true,
            money: expect.any(Object),
            policySource: "agent-profile",
          });
          expect(
            await readFile(join(home, "spend-ledger.json"), "utf8").catch(() => "missing"),
          ).toBe("missing");
        }
      }
    });

    it.each([
      {
        name: "released",
        milestoneState: "released" as const,
        escrowState: "resolved" as const,
        resolution: "release" as const,
      },
      {
        name: "disputed",
        milestoneState: "evaluating" as const,
        escrowState: "disputed" as const,
        resolution: null,
      },
    ])("skips a historical delivered event when the milestone is $name", async (current) => {
      const event = {
        sequence: 1,
        type: "task.delivered",
        at: NOW.toISOString(),
        actor: ADDRESS,
        payload: { state: "delivered", milestoneId: PROPOSAL_ID },
      };
      const client = fakeClient({
        events: vi.fn(async () => ({
          events: [
            event,
            { ...event, sequence: 2, type: "task.released", payload: { state: "released" } },
          ],
          nextAfter: 2,
        })),
        getOrder: async () =>
          milestoneOrder({
            amount: "25000000",
            milestoneState: current.milestoneState,
            escrowState: current.escrowState,
            resolution: current.resolution,
          }),
      });
      const { home, dependencies } = await fixture(true, client);
      await writeProfile(home, { autoReleaseBelowUsd: 1 });
      const prompts = vi.fn(async () => "yes");
      dependencies.interactive = true;
      dependencies.prompts = { secret: async () => "test-passphrase", line: prompts };
      const release = vi.fn(async () => chainResult("released"));
      dependencies.tasks!.chain = fakeChain({ release });
      const result = await invoke(
        ["watch", ID, "--until", "paid", "--auto-release", "--timeout", "10s"],
        dependencies,
        true,
        true,
      );
      expect(result.code).toBe(0);
      expect(release).not.toHaveBeenCalled();
      expect(prompts).not.toHaveBeenCalled();
      expect(result.value).toMatchObject({ ok: true, until: "paid", cursor: 2 });
    });

    it("uses exit codes 0, 1 and 3 for success, error, invalid usage and approval", async () => {
      const { dependencies } = await fixture(false);
      expect((await invoke(["status", ID], dependencies)).code).toBe(0);
      expect(
        (
          await invoke(["status", ID], {
            ...dependencies,
            tasks: {
              client: fakeClient({
                publicTask: async () => {
                  throw new Error("broken");
                },
              }),
            },
          })
        ).code,
      ).toBe(1);
      expect((await invoke(["nonsense"], dependencies)).code).toBe(1);
      const approval = await fixture(true, fakeClient({ getOrder: async () => milestoneOrder() }));
      await writeProfile(approval.home, { approveAboveUsd: 10 });
      approval.dependencies.tasks!.chain = fakeChain();
      expect((await invoke(["fund", ID], approval.dependencies)).code).toBe(3);
    });

    it("waits for a worker escrow creation and reports its confirmed block", async () => {
      const scope = scopeFixture();
      const accepted = taskResponse<"signScope">({
        scope: { ...scope, state: "accepted", milestoneId: PROPOSAL_ID },
        milestone: {
          id: PROPOSAL_ID,
          workOrderId: ID,
          ordinal: 1,
          termsHash: scope.termsHash,
          termsFrozenAt: NOW.toISOString(),
        },
      });
      let created = false;
      let polls = 0;
      const client = fakeClient({
        getScopes: vi.fn(async () => taskResponse<"getScopes">({ scopes: [scope] })),
        signScope: vi.fn(async () => accepted),
      });
      const { dependencies, store } = await fixture(true, client);
      const self = (await store.list()).find((wallet) => wallet.name === "worker")!.address!;
      const requests: string[] = [];
      const transport = createTasksClient({
        baseUrl: "https://api.vapinetwork.ai",
        token: "test-bearer",
        fetch: vi.fn(async (input, init) => {
          const request = new Request(input, init);
          requests.push(`${request.method} ${new URL(request.url).pathname}`);
          if (!created) return Response.json(signingOrder("provider", self));
          polls++;
          return Response.json(
            milestoneOrder({ role: "provider", escrowState: polls === 1 ? null : "created" }),
          );
        }),
      });
      client.getOrder = transport.getOrder.bind(transport);
      dependencies.tasks!.chain = fakeChain({
        createEscrow: vi.fn(async () => {
          created = true;
          return { ...chainResult(), blockNumber: "123" };
        }),
      });
      const sleeps: number[] = [];
      let clock = NOW.getTime();
      dependencies.now = () => new Date(clock);
      dependencies.tasks!.sleep = vi.fn(async (milliseconds) => {
        sleeps.push(milliseconds);
        clock += milliseconds;
      });

      const result = await invoke(["sign", ID, "--yes", "--timeout", "120s"], dependencies, false);

      expect(result.code).toBe(0);
      expect(result.stdout).toContain(
        "confirmed on chain in block 123, waiting for vAPI to index…",
      );
      expect(result.stdout).toContain("escrow created");
      expect(sleeps).toEqual([3_000]);
      expect(requests).toHaveLength(5);
      expect(new Set(requests)).toEqual(new Set([`GET /v1/work-orders/${ID}`]));
    });

    it("skips post-operation polling with --no-wait", async () => {
      const client = fakeClient({ getOrder: vi.fn(async () => milestoneOrder()) });
      const { dependencies, home } = await fixture(true, client);
      await writeProfile(home);
      const chain = fakeChain();
      dependencies.tasks!.chain = chain;
      const result = await invoke(["fund", ID, "--yes", "--no-wait"], dependencies);
      expect(result.code).toBe(0);
      expect(result.value).toMatchObject({ wait: null });
      expect(client.getOrder).toHaveBeenCalledTimes(1);
      const human = await invoke(["fund", ID, "--yes", "--no-wait"], dependencies, false);
      expect(human.stdout.join("\n")).not.toContain("waiting for vAPI to index");
    });

    it.each(["fund", "release"])(
      "reports resumed %s preparations in human output",
      async (verb) => {
        const client = fakeClient({ getOrder: vi.fn(async () => milestoneOrder()) });
        const { dependencies, home } = await fixture(true, client);
        await writeProfile(home);
        const action = vi.fn(async () => ({ ...chainResult(), resumedFromServer: true as const }));
        dependencies.tasks!.chain = fakeChain({ [verb]: action });
        const result = await invoke(
          [verb, ID, ...(verb === "fund" ? ["--yes"] : []), "--no-wait"],
          dependencies,
          false,
        );
        expect(result.code).toBe(0);
        expect(result.stdout).toContain(
          "The server had already prepared this task operation; resumed from it.",
        );
        expect(action).toHaveBeenCalledOnce();
      },
    );

    it("waits for funding to become locked", async () => {
      const client = fakeClient({ getOrder: vi.fn(async () => milestoneOrder()) });
      const { dependencies, home } = await fixture(true, client);
      await writeProfile(home);
      dependencies.tasks!.chain = fakeChain();
      const result = await invoke(["fund", ID, "--yes", "--timeout", "120s"], dependencies);
      expect(result.code).toBe(0);
      expect(result.value).toMatchObject({ wait: { reached: true, polls: 1, elapsedMs: 0 } });
    });

    it.each([true, false])(
      "preserves a polling server error (json=%s) without repeating funding",
      async (json) => {
        let funded = false;
        const client = fakeClient({
          getOrder: vi.fn(async () => {
            if (funded)
              throw new TasksClientError("http", "Indexer unavailable", 503, "indexer_down");
            return milestoneOrder();
          }),
        });
        const { dependencies, home } = await fixture(true, client);
        await writeProfile(home);
        const fund = vi.fn(async () => {
          funded = true;
          return chainResult();
        });
        dependencies.tasks!.chain = fakeChain({ fund });
        const result = await invoke(["fund", ID, "--yes", "--timeout", "9s"], dependencies, json);
        expect(result.code).toBe(1);
        if (json)
          expect(result.value).toMatchObject({
            error: { code: "indexer_down", message: "Indexer unavailable" },
          });
        else expect(result.stderr.join("\n")).toContain("indexer_down: Indexer unavailable");
        expect(fund).toHaveBeenCalledOnce();
      },
    );

    it("keeps a confirmed funding successful when indexing times out", async () => {
      const client = fakeClient({
        getOrder: vi.fn(async () => milestoneOrder({ escrowState: "created" })),
      });
      const { dependencies, home } = await fixture(true, client);
      await writeProfile(home);
      dependencies.tasks!.chain = fakeChain();
      let clock = NOW.getTime();
      dependencies.now = () => new Date(clock);
      dependencies.tasks!.sleep = vi.fn(async (milliseconds) => {
        clock += milliseconds;
      });
      const result = await invoke(["fund", ID, "--yes", "--timeout", "6s"], dependencies);
      expect(result.code).toBe(0);
      expect(result.value).toMatchObject({ wait: { reached: false, elapsedMs: 6_000 } });
      expect(result.stderr).toEqual([
        `vAPI has not indexed the funding yet after 6s; run vapi task status ${ID} later.`,
      ]);
      expect(dependencies.tasks!.chain!.fund).toHaveBeenCalledOnce();
    });

    it.each(["0", "0s"])("rejects indexing timeout %s before mutation", async (timeout) => {
      const { dependencies } = await fixture(true);
      const chain = fakeChain();
      dependencies.tasks!.chain = chain;
      const result = await invoke(["fund", ID, "--yes", "--timeout", timeout], dependencies);
      expect(result.code).toBe(1);
      expect(result.value).toMatchObject({ error: { code: "usage_error" } });
      expect(chain.fund).not.toHaveBeenCalled();
    });

    it("accepts --timeout for delivery and waits for submitted escrow", async () => {
      let delivered = false;
      const client = fakeClient({
        getOrder: vi.fn(async () =>
          milestoneOrder({
            role: "provider",
            escrowState: delivered ? "submitted" : "locked",
            milestoneState: delivered ? "delivered" : "funded",
          }),
        ),
      });
      const { dependencies, home } = await fixture(true, client);
      const path = join(home, "delivery.txt");
      await writeFile(path, "done");
      dependencies.tasks!.chain = fakeChain({
        deliver: vi.fn(async () => {
          delivered = true;
          return chainResult("delivered");
        }),
      });
      const result = await invoke(
        ["deliver", ID, "--files", path, "--note", "Done", "--timeout", "9s"],
        dependencies,
      );
      expect(result.code).toBe(0);
      expect(result.value).toMatchObject({ wait: { reached: true, polls: 1 } });
    });

    it("waits for release settlement", async () => {
      let released = false;
      const client = fakeClient({
        getOrder: vi.fn(async () =>
          milestoneOrder({
            escrowState: released ? "resolved" : "locked",
            milestoneState: released ? "released" : "funded",
            resolution: released ? "release" : null,
          }),
        ),
      });
      const { dependencies } = await fixture(true, client);
      dependencies.tasks!.chain = fakeChain({
        release: vi.fn(async () => {
          released = true;
          return chainResult("released");
        }),
      });
      const result = await invoke(["release", ID, "--timeout", "9s"], dependencies);
      expect(result.code).toBe(0);
      expect(result.value).toMatchObject({ wait: { reached: true, polls: 1 } });
    });

    it("keeps task copy in the product vocabulary", () => {
      expect(TASK_HELP).not.toMatch(/\b(?:gig|job|freelance|vendor|client)\b|—|!/iu);
    });
  });
});

describe("Tasks v2 terminal verbs", () => {
  const postArgs = ["post", "--title", "Build a page", "--brief", "-", "--deadline", "7d"];
  it("parses task milestones, all proof presets and cadence without losing base units", async () => {
    const { dependencies, client } = await fixture();
    dependencies.readStdin = async () => BRIEF;
    const result = await invoke(
      [
        ...postArgs,
        "--shape",
        "task",
        "--amount",
        "100",
        "--milestone",
        "30|Shortlist approved|3d",
        "--milestone",
        "70|Intros completed|2026-10-15T12:00:00Z",
        "--proof",
        "x-post:vAPI: Tasks",
        "--proof",
        "pr:approved",
        "--checkin",
        "24h",
      ],
      dependencies,
    );
    expect(result.code).toBe(0);
    expect(client.createOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        shape: "task",
        milestones: [
          {
            index: 1,
            amountBaseUnits: "30000000",
            acceptance: "Shortlist approved",
            deadlineAt: "2026-10-11T12:00:00.000Z",
          },
          {
            index: 2,
            amountBaseUnits: "70000000",
            acceptance: "Intros completed",
            deadlineAt: "2026-10-15T12:00:00.000Z",
          },
        ],
        proofSpec: [
          { preset: "x-post", mustContain: "vAPI: Tasks" },
          { preset: "pr", mustContain: "approved" },
        ],
        checkin: "24h",
      }),
      { idempotencyKey: KEY },
    );
  });
  it("parses bounty rewards, winner count and choice window", async () => {
    const { dependencies, client } = await fixture();
    dependencies.readStdin = async () => BRIEF;
    const result = await invoke(
      [
        ...postArgs,
        "--shape",
        "bounty",
        "--winners",
        "3",
        "--reward-per-winner",
        "25.000001",
        "--choice-window",
        "3600",
      ],
      dependencies,
    );
    expect(result.code).toBe(0);
    expect(client.createOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        bounty: {
          winners: 3,
          rewardPerWinnerBaseUnits: "25000001",
          deadlineAt: "2026-10-15T12:00:00.000Z",
          choiceWindowSeconds: 3600,
        },
        market: expect.objectContaining({
          budget: expect.objectContaining({ amountBaseUnits: "25000001" }),
        }),
      }),
      expect.any(Object),
    );
  });
  it("posts an open pool gated by a live vAPI ID", async () => {
    const { dependencies, client } = await fixture();
    dependencies.readStdin = async () => BRIEF;
    const result = await invoke(
      [
        ...postArgs,
        "--shape",
        "pool",
        "--reward-per-claim",
        "0.01",
        "--budget",
        "0.02",
        "--gate",
        "open",
        "--open-check",
        "vapi-id",
        "--verifier",
        "poster",
      ],
      dependencies,
    );
    expect(result.code).toBe(0);
    expect(client.createOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        pool: {
          rewardPerClaimBaseUnits: "10000",
          budgetBaseUnits: "20000",
          gate: "open",
          verifier: "poster",
          openCheck: "vapi-id",
        },
      }),
      expect.any(Object),
    );
  });
  it.each(["proven", "open"])("parses pool budget, reward, gate %s and verifier", async (gate) => {
    const { dependencies, client } = await fixture();
    dependencies.readStdin = async () => BRIEF;
    expect(
      (
        await invoke(
          [
            ...postArgs,
            "--shape",
            "pool",
            "--reward-per-claim",
            "5",
            "--budget",
            "100",
            "--gate",
            gate,
            "--verifier",
            "vapi",
            ...(gate === "open" ? ["--open-check", "allowlist"] : []),
          ],
          dependencies,
        )
      ).code,
    ).toBe(0);
    expect(client.createOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        pool: {
          rewardPerClaimBaseUnits: "5000000",
          budgetBaseUnits: "100000000",
          gate,
          verifier: "vapi",
          ...(gate === "open" ? { openCheck: "allowlist" } : {}),
        },
      }),
      expect.any(Object),
    );
  });
  it.each([
    ["--shape", "other", "--amount", "1"],
    ["--amount", "1", "--checkin", "1h"],
    ["--amount", "6", ...Array.from({ length: 6 }, () => ["--milestone", "1|Done|3d"]).flat()],
    ["--amount", "1", "--proof", "file:contains"],
    ["--shape", "bounty", "--reward-per-winner", "1", "--winners", "0"],
    ["--shape", "bounty", "--reward-per-winner", "1", "--choice-window", "0"],
    ["--shape", "pool", "--reward-per-claim", "1", "--budget", "2", "--gate", "invalid"],
    ["--shape", "pool", "--reward-per-claim", "1", "--budget", "2", "--verifier", "invalid"],
  ])("rejects invalid v2 flags before posting %#", async (flags) => {
    const { dependencies, client } = await fixture();
    dependencies.readStdin = async () => BRIEF;
    expect((await invoke([...postArgs, ...flags], dependencies)).code).toBe(1);
    expect(client.createOrder).not.toHaveBeenCalled();
  });
  it("keeps canonical lifecycle and nextAction in the show JSON snapshot", async () => {
    const { v2Terms, v2Lifecycle, v2NextAction } =
      await import("../../../../core/src/tasks/fixtures/tasks-v2.js");
    const value = taskResponse<"getOrder">({
      ...order(),
      workOrder: { ...order().workOrder, terms: taskTermsSchema.parse(v2Terms) },
      lifecycle: taskLifecycleSchema.parse(v2Lifecycle),
      nextAction: v2NextAction,
    });
    const { dependencies } = await fixture(true, fakeClient({ show: vi.fn(async () => value) }));
    const result = await invoke(["show", ID], dependencies);
    expect({
      command: result.value!.command,
      lifecycle: result.value!.lifecycle,
      nextAction: result.value!.nextAction,
    }).toMatchInlineSnapshot(`
      {
        "command": "task show",
        "lifecycle": {
          "milestones": [
            {
              "amountBaseUnits": "30000000",
              "dueAt": "2026-10-11T12:00:00.000Z",
              "id": "22222222-2222-4222-8222-222222222222",
              "status": "pending",
            },
          ],
          "shape": "task",
          "state": "Active",
          "substate": "Stalled",
        },
        "nextAction": {
          "action": "checkin",
          "dueAt": "2026-10-08T11:00:00.000Z",
        },
      }
    `);
    const human = await invoke(["show", ID], dependencies, false);
    expect(human.stdout.join("\n")).toContain("Active / Stalled");
    expect(human.stdout.join("\n")).toContain("1 | 30.00 | Shortlist approved");
    expect(human.stdout.join("\n")).toContain("Next action: checkin");
  });
  it.each(["on-track", "blocked", "need-input"])(
    "records %s check-ins and supplies an optional-note default",
    async (status) => {
      const { v2Checkins } = await import("../../../../core/src/tasks/fixtures/tasks-v2.js");
      const client = fakeClient({
        checkin: vi.fn(async () => checkinResponseSchema.parse(v2Checkins)),
      });
      const { dependencies } = await fixture(true, client);
      expect(
        (
          await invoke(
            ["checkin", ID, "--status", status, "--link", "https://example.com/proof"],
            dependencies,
          )
        ).code,
      ).toBe(0);
      expect(client.checkin).toHaveBeenCalledWith(
        ID,
        { status, note: status.replaceAll("-", " "), link: "https://example.com/proof" },
        { idempotencyKey: KEY },
      );
      expect(
        (await invoke(["checkin", ID, "--status", status, "--note", "Please review"], dependencies))
          .code,
      ).toBe(0);
    },
  );
  it("lists pool claims with proof, checker status and payout", async () => {
    const { v2PoolClaims } = await import("../../../../core/src/tasks/fixtures/tasks-v2.js");
    const poolClaims = vi.fn(async () => structuredClone(v2PoolClaims));
    const { dependencies } = await fixture(
      true,
      fakeClient({ poolClaims } as unknown as Partial<TasksClient>),
    );
    const human = await invoke(["pool-claims", ID], dependencies, false);
    expect(human.code).toBe(0);
    expect(poolClaims).toHaveBeenCalledWith(ID);
    expect(human.stdout.slice(-3)).toEqual([
      "2 claims.",
      `33333333-3333-4333-8333-333333333333 · 0x2222222222222222222222222222222222222222 · phantom_alice · claimed: unknown · checker paid · paid $0.50 USDC (0x${"ab".repeat(32)})`,
      "44444444-4444-4444-8444-444444444444 · 0x3333333333333333333333333333333333333333 · phantom_bob · claimed: unknown · checker queued · unpaid",
    ]);
    const json = await invoke(["pool-claims", ID], dependencies);
    expect(json.value).toMatchObject({
      command: "task pool-claims",
      workOrderId: ID,
      claims: [
        { claimant: "0x2222222222222222222222222222222222222222" },
        { confirmedPayout: null },
      ],
    });
  });
  it("keeps a claimant's proof on one terminal line", async () => {
    const { v2PoolClaims } = await import("../../../../core/src/tasks/fixtures/tasks-v2.js");
    const forged = structuredClone(v2PoolClaims) as unknown as {
      claims: Array<{ proof: Array<{ value: string }> }>;
    };
    forged.claims[1]!.proof[0]!.value = "bob\n4444 · 0xdead · forged · paid $9.00 USDC\u001b[2K";
    const poolClaims = vi.fn(async () => forged);
    const { dependencies } = await fixture(
      true,
      fakeClient({ poolClaims } as unknown as Partial<TasksClient>),
    );
    const result = await invoke(["pool-claims", ID], dependencies, false);
    const last = result.stdout.at(-1)!;
    expect(last.startsWith("44444444-4444-4444-8444-444444444444 · ")).toBe(true);
    expect(last).not.toContain("\n");
    expect(last).not.toContain(String.fromCharCode(27));
  });
  it("says so when a pool has no claims yet", async () => {
    const poolClaims = vi.fn(async () => ({ workOrderId: ID, claims: [] }));
    const { dependencies } = await fixture(
      true,
      fakeClient({ poolClaims } as unknown as Partial<TasksClient>),
    );
    const result = await invoke(["pool-claims", ID], dependencies, false);
    expect(result.stdout.at(-1)).toBe("No claims yet.");
  });
  it("renders one pending line with amount, due time and deep link", async () => {
    const { v2Pending } = await import("../../../../core/src/tasks/fixtures/tasks-v2.js");
    const client = fakeClient({
      pending: vi.fn(async () => pendingActionsResponseSchema.parse(v2Pending)),
    });
    const { dependencies } = await fixture(true, client);
    const result = await invoke(["pending"], dependencies, false);
    expect(result.stdout.at(-1)).toBe(
      `Build a page · deliver · $30.00 USDC · due 2026-10-11T12:00:00.000Z · https://api.vapinetwork.ai/orders/${ID}`,
    );
  });
  it.each([
    { label: "2 unanswered questions" },
    { label: "2 unanswered questions", summary: "Old summary" },
    { summary: "2 unanswered questions" },
  ])("renders pending answers with the count and questions link for %j", async (count) => {
    const answer = {
      orderId: ID,
      title: "Build a page",
      action: "answer",
      role: "poster",
      clientVerb: "answer",
      ...count,
      deepLink: `/tasks/${ID}#task-questions-title`,
    };
    const client = fakeClient({
      pending: vi.fn(async () => pendingActionsResponseSchema.parse({ pendingActions: [answer] })),
    });
    const { dependencies } = await fixture(true, client);
    const result = await invoke(["pending"], dependencies, false);
    expect(result.code).toBe(0);
    expect(result.stdout.at(-1)).toBe(
      `Build a page · answer · 2 unanswered questions · https://api.vapinetwork.ai/tasks/${ID}#task-questions-title`,
    );
  });
  it("shows the server label on other pending actions too", async () => {
    const award = {
      orderId: ID,
      title: "Best logo",
      action: "award",
      role: "poster",
      clientVerb: "award",
      label: "Pick winners",
      amountBaseUnits: "30000000",
      dueAt: "2026-10-11T12:00:00.000Z",
      deepLink: `/orders/${ID}`,
    };
    const client = fakeClient({
      pending: vi.fn(async () => pendingActionsResponseSchema.parse({ pendingActions: [award] })),
    });
    const { dependencies } = await fixture(true, client);
    const result = await invoke(["pending"], dependencies, false);
    expect(result.stdout.at(-1)).toBe(
      `Best logo · award · Pick winners · $30.00 USDC · due 2026-10-11T12:00:00.000Z · https://api.vapinetwork.ai/orders/${ID}`,
    );
  });
  it("renders the cancel-and-refund action without an amount or a due date", async () => {
    const cancelOffer = {
      orderId: ID,
      title: "Build a page",
      action: "cancel-offer",
      role: "poster",
      clientVerb: "cancel",
      label: "Cancel and refund",
      deepLink: `/orders/${ID}`,
    };
    const client = fakeClient({
      pending: vi.fn(async () =>
        pendingActionsResponseSchema.parse({ pendingActions: [cancelOffer] }),
      ),
    });
    const { dependencies } = await fixture(true, client);

    const human = await invoke(["pending"], dependencies, false);

    expect(human.stdout.at(-1)).toBe(
      `Build a page · cancel-offer · Cancel and refund · https://api.vapinetwork.ai/orders/${ID}`,
    );
    expect((await invoke(["pending"], dependencies)).value?.pendingActions).toEqual([cancelOffer]);
  });
  it.each([
    [
      "client",
      "funded",
      [
        "Expired: no provider was hired before the deadline.",
        `Cancel and refund: vapi task cancel ${ID} offer`,
        "Next action: cancel-offer",
      ],
    ],
    ["client", "unfunded", ["Expired: this task can no longer be funded.", "Next action: none"]],
    [
      "provider",
      "funded",
      ["This task expired before the poster hired a provider.", "Next action: none"],
    ],
  ] as const)(
    "tells the %s of a task that expired %s what happens next",
    async (role, taskExpired, lines) => {
      const view = order();
      Object.assign(view.workOrder, { role, taskExpired });
      const nextAction = { action: lines.at(-1)!.replace("Next action: ", "") };
      const { dependencies } = await fixture(
        true,
        fakeClient({ getOrder: vi.fn(async () => ({ ...view, nextAction }) as never) }),
      );

      const human = await invoke(["show", ID], dependencies, false);

      expect(human.stdout.join("\n")).toContain(lines.join("\n"));
      expect((await invoke(["show", ID], dependencies)).value).toMatchObject({
        workOrder: { taskExpired },
        nextAction,
      });
    },
  );
  it.each([
    [{ nextAction: null }, { action: "release" }],
    [{ nextAction: null }, undefined],
    [{}, null],
  ])(
    "never shows another action in place of one this version does not know (%j, order %j)",
    async (outer, nested) => {
      const view = order();
      Object.assign(view.workOrder, { nextAction: nested });
      const { dependencies } = await fixture(
        true,
        fakeClient({ getOrder: vi.fn(async () => ({ ...view, ...outer }) as never) }),
      );

      const human = await invoke(["show", ID], dependencies, false);

      expect(human.stdout.join("\n")).toContain(
        "Next action: not known to this version. Update vapi-network to see it.",
      );
      expect((await invoke(["show", ID], dependencies)).value).toMatchObject({ nextAction: null });
    },
  );
  it("reads the order's next action only when the view has none", async () => {
    const view = order();
    Object.assign(view.workOrder, { nextAction: { action: "release" } });
    const { dependencies } = await fixture(true, fakeClient({ getOrder: vi.fn(async () => view) }));

    expect((await invoke(["show", ID], dependencies)).value).toMatchObject({
      nextAction: { action: "release" },
    });
  });
  it("gives the refund command for the account the read was made for", async () => {
    const view = order();
    Object.assign(view.workOrder, { role: "client", taskExpired: "funded" });
    const { dependencies } = await fixture(true, fakeClient({ getOrder: vi.fn(async () => view) }));

    const human = await invoke(["show", ID, "--account", "worker"], dependencies, false);

    expect(human.stdout.join("\n")).toContain(
      `Cancel and refund: vapi task cancel ${ID} offer --account worker`,
    );
  });
  it.each(["show", "status"])(
    "reads only the public card's own next action on a signed-out %s",
    async (verb) => {
      const { dependencies } = await fixture(
        false,
        fakeClient({
          publicTask: vi.fn(
            async () =>
              ({ ...card(), workOrder: { nextAction: { action: "future-action" } } }) as never,
          ),
        }),
      );

      expect((await invoke([verb, ID], dependencies)).value).toMatchObject({
        nextAction: { action: "none" },
      });
    },
  );
  it("says that a task expired on a signed-out read whose lifecycle is still active", async () => {
    const { v2Lifecycle } = await import("../../../../core/src/tasks/fixtures/tasks-v2.js");
    const { dependencies } = await fixture(
      false,
      fakeClient({
        publicTask: vi.fn(
          async () => ({ ...card(), state: "expired", lifecycle: v2Lifecycle }) as never,
        ),
      }),
    );

    const human = await invoke(["show", ID], dependencies, false);

    expect(human.stdout.join("\n")).toContain("Build a page · expired");
  });
  it("escapes pending titles, labels and fallback summaries only in human output", async () => {
    const title = "Build a page\nFake action\x1b[2J\u2028next\u202e";
    const label = "2 unanswered\rquestions\x07";
    const summary = "3 unanswered\nquestions\x9b";
    const base = { orderId: ID, title, role: "poster" };
    const question = {
      ...base,
      action: "answer",
      clientVerb: "answer",
      deepLink: `/tasks/${ID}#task-questions-title`,
    };
    const pendingActions = [
      { ...question, label },
      { ...question, summary },
      { ...base, action: "release", clientVerb: "release", deepLink: `/orders/${ID}` },
    ];
    const { dependencies } = await fixture(
      true,
      fakeClient({
        pending: vi.fn(async () => pendingActionsResponseSchema.parse({ pendingActions })),
      }),
    );
    const human = await invoke(["pending"], dependencies, false);
    expect(human.stdout.slice(1)).toEqual([
      expect.stringContaining(" · answer · 2 unanswered\\rquestions\\u0007 · "),
      expect.stringContaining(" · answer · 3 unanswered\\nquestions\\u009b · "),
      expect.stringContaining(" · release · "),
    ]);
    for (const line of human.stdout.slice(1)) {
      expect(line).toContain("Build a page\\nFake action\\u001b[2J\\u2028next\\u202e · ");
      expect(line).not.toMatch(/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/u);
    }
    expect((await invoke(["pending"], dependencies)).value?.pendingActions).toEqual(pendingActions);
  });
  it("withdraws the selected submission without unlocking or signing", async () => {
    const { dependencies, client, store } = await fixture();
    const unlock = vi.spyOn(store, "unlock");
    expect(
      (await invoke(["submit", ID, "--withdraw", "--proposal-id", PROPOSAL_ID], dependencies)).code,
    ).toBe(0);
    expect(client.submit).toHaveBeenCalledWith(
      ID,
      { withdraw: true, proposalId: PROPOSAL_ID },
      { idempotencyKey: KEY },
    );
    expect(unlock).not.toHaveBeenCalled();
    expect(
      (await invoke(["submit", ID, "--withdraw", "--proof", "https://example.com"], dependencies))
        .code,
    ).toBe(1);
  });
  it("reports the chain withdrawal command when the stored entry still has a commitment", async () => {
    const submit = vi
      .fn()
      .mockRejectedValue(
        new TasksClientError("http", "Withdrawal pending", 409, "submission_withdrawal_pending"),
      );
    const { dependencies, store } = await fixture(true, fakeClient({ submit }));
    const unlock = vi.spyOn(store, "unlock");
    const result = await invoke(
      ["submit", ID, "--withdraw", "--proposal-id", PROPOSAL_ID],
      dependencies,
    );
    expect(result.code).toBe(1);
    expect(result.value).toMatchObject({
      ok: false,
      error: {
        code: "submission_withdrawal_pending",
        message: expect.stringContaining(`vapi task submit ${ID} --action withdraw`),
      },
    });
    expect(unlock).not.toHaveBeenCalled();
  });
  it("guards post --fund with maxPerTaskUsd before signing and without reserving spend", async () => {
    const created = milestoneOrder();
    const client = fakeClient({
      post: vi.fn(async () => ({
        task: created,
        funding: { kind: "eip712" as const },
      })),
      getOrder: vi.fn(async () => created),
    });
    const { dependencies, home } = await fixture(true, client);
    dependencies.readStdin = async () => BRIEF;
    await writeProfile(home, { maxPerTaskUsd: 99 });
    const chain = fakeChain();
    dependencies.tasks!.chain = chain;
    const result = await invoke(
      [...postArgs, "--amount", "100", "--fund", "--yes", "--no-wait"],
      dependencies,
    );
    expect(result.code).toBe(2);
    expect(result.value).toMatchObject({
      ok: false,
      reason: "policy.perTask",
      funding: { reason: "policy.perTask" },
    });
    expect(result.value).not.toHaveProperty("funding.state");
    expect(result.value).not.toHaveProperty("next");
    expect(chain.fund).not.toHaveBeenCalled();
    expect(await readFile(join(home, "spend-ledger.json"), "utf8").catch(() => null)).toBeNull();
  });
  it("preserves the created task when hosted funding is unavailable", async () => {
    const { v2FundingUnavailable } =
      await import("../../../../core/src/tasks/fixtures/tasks-v2.js");
    const client = fakeClient({
      post: vi.fn(async () => ({
        task: order(),
        funding: v2FundingUnavailable,
      })),
    });
    const { dependencies } = await fixture(true, client);
    dependencies.readStdin = async () => BRIEF;
    const result = await invoke([...postArgs, "--amount", "100", "--fund"], dependencies);
    expect(result.code).toBe(1);
    expect(result.value).toMatchObject({
      workOrder: { id: ID },
      ok: false,
      error: { code: v2FundingUnavailable.error },
      funding: { ...v2FundingUnavailable, state: "not_started" },
      next: { command: `vapi task fund ${ID}` },
      postingMovesMoney: false,
    });
  });
  it("streams every recorded v2 event and prints the judging prompt", async () => {
    const { v2Events } = await import("../../../../core/src/tasks/fixtures/tasks-v2.js");
    const questions = ["task.question", "task.answer", "task.reply"].map((type) => ({
      type,
      payload: { taskId: ID },
    }));
    const events = [...questions, ...v2Events].map((event, index) => ({
      ...event,
      sequence: index + 1,
      at: NOW.toISOString(),
      actor: ADDRESS,
    }));
    const client = fakeClient({
      events: vi.fn(async () => ({ events, nextAfter: events.length })),
    });
    const { dependencies } = await fixture(true, client);
    const json = await invoke(["watch", ID, "--until", "released"], dependencies, true, true);
    expect(json.code).toBe(0);
    expect(json.values.filter((item) => item.event).map((item) => item.event)).toEqual(events);
    const human = await invoke(["watch", ID, "--until", "released"], dependencies, false);
    expect(human.stdout.join("\n")).toContain("deadline passed, 3 submissions, pick winners");
    expect(human.stdout).toEqual(
      expect.arrayContaining([
        "1: question asked",
        "2: poster answered a question",
        "3: question reply posted",
      ]),
    );
  });
  it("does not announce funding when --no-wait skips hosted confirmation", async () => {
    const { dependencies, home } = await fixture(
      true,
      fakeClient({ getOrder: async () => milestoneOrder() }),
    );
    await writeProfile(home);
    dependencies.tasks!.chain = fakeChain();
    const result = await invoke(["fund", ID, "--yes", "--no-wait"], dependencies, false);
    expect(result.code).toBe(0);
    expect(result.stdout.join("\n")).not.toMatch(/escrow funded/iu);
  });
});

describe("post-and-fund confirmation", () => {
  it("reserves the escrow amount before signing the returned intent and announces only hosted confirmation", async () => {
    const { readSpendLedger } = await import("@vapi-network/core");
    const created = milestoneOrder();
    const intent = {
      kind: "eip712" as const,
      operationId: "sig_recorded",
      typedData: { message: { value: "100000000" } },
    };
    let funded = false;
    const client = fakeClient({
      post: vi.fn(async () => ({ task: created, funding: intent })),
      getOrder: vi.fn(async () => milestoneOrder({ escrowState: funded ? "locked" : "created" })),
    });
    const { dependencies, home } = await fixture(true, client);
    dependencies.readStdin = async () => BRIEF;
    await writeProfile(home);
    const chain = fakeChain({
      fund: vi.fn(async (input) => {
        expect(input.fundingIntent).toEqual(intent);
        expect(
          (await readSpendLedger(join(home, "spend-ledger.json"), NOW, "worker")).spentAtomic,
        ).toBe("100000000");
        funded = true;
        return chainResult();
      }),
    });
    dependencies.tasks!.chain = chain;
    const result = await invoke(
      [
        "post",
        "--title",
        "Build a page",
        "--brief",
        "-",
        "--amount",
        "100",
        "--deadline",
        "7d",
        "--fund",
        "--yes",
      ],
      dependencies,
      false,
    );
    expect(result.code).toBe(0);
    expect(client.post).toHaveBeenCalledOnce();
    expect(chain.fund).toHaveBeenCalledOnce();
    expect(result.stdout).toContain("escrow funded");
  });
  it("preserves the created task when local funding fails", async () => {
    const created = milestoneOrder();
    const client = fakeClient({
      post: vi.fn(async () => ({ task: created, funding: { kind: "eip712" as const } })),
      getOrder: vi.fn(async () => milestoneOrder()),
    });
    const { dependencies, home } = await fixture(true, client);
    dependencies.readStdin = async () => BRIEF;
    await writeProfile(home);
    dependencies.tasks!.chain = fakeChain({
      fund: vi.fn(async () => {
        throw new TasksChainError("The recorded local scope is unavailable.", false, {
          authorizationExposed: false,
        });
      }),
    });
    const result = await invoke(
      [
        "post",
        "--title",
        "Build a page",
        "--brief",
        "-",
        "--amount",
        "100",
        "--deadline",
        "7d",
        "--fund",
        "--yes",
      ],
      dependencies,
    );
    expect(result.code).toBe(1);
    expect(result.value).toMatchObject({
      workOrder: { id: ID },
      ok: false,
      funding: { state: "unknown" },
    });
  });
});

describe("Tasks V2 prepared write arguments", () => {
  const worker = "0x3333333333333333333333333333333333333333";
  const bountyEntryView = signingOrder("provider", scopeProposer.address);
  bountyEntryView.workOrder.terms = taskTermsSchema.parse({
    shape: "bounty",
    bounty: {
      deadlineAt: "2026-10-10T12:00:00.000Z",
      winners: 1,
      rewardPerWinnerBaseUnits: "20000000",
    },
  });
  const bountyEntry = bountyEntryView.workOrder.proposals[0]!;
  bountyEntry.state = "pending";
  bountyEntry.signedPayload.kind = "submission";
  bountyEntry.signedPayload.proof = [{ kind: "url", value: "https://proof.example/result" }];
  const expectedSubmissionHash = bountySubmissionHash(bountyEntry.signedPayload);
  const cases: Array<[string[], object]> = [
    [
      ["milestone", ID, "submit", "--index", "0", "--proof", "https://proof.example/result"],
      {
        write: {
          action: "submit",
          i: 0,
          proof: [{ preset: "link", value: "https://proof.example/result" }],
        },
      },
    ],
    [["milestone", ID, "approve", "--index", "0"], { write: { action: "approve", i: 0 } }],
    [
      ["milestone", ID, "reject", "--index", "4", "--reason", "Missing the requested proof"],
      { write: { action: "reject", i: 4, reason: "Missing the requested proof" } },
    ],
    [["milestone", ID, "finalize", "--index", "1"], { write: { action: "finalize", i: 1 } }],
    [["cancel", ID, "offer"], { write: { action: "cancel-offer" } }],
    [["cancel", ID, "remainder"], { write: { action: "cancel-remainder" } }],
    [["cancel", ID, "expire"], { write: { action: "expire" } }],
    [["award", ID, "--worker", worker], { write: { action: "award", worker } }],
    [
      ["award", ID, "--winners", `${worker},${ADDRESS}`],
      { write: { action: "award-bounty", winners: [worker, ADDRESS] } },
    ],
    [
      ["submit", ID, "--action", "commit"],
      { write: { action: "commit-submission", proposalId: PROPOSAL_ID, expectedSubmissionHash } },
    ],
    [
      ["submit", ID, "--action", "commit", "--proposal-id", PROPOSAL_ID],
      { write: { action: "commit-submission", proposalId: PROPOSAL_ID, expectedSubmissionHash } },
    ],
    [["submit", ID, "--action", "withdraw"], { write: { action: "withdraw-submission" } }],
    [["sign", ID, "--action", "award-consent"], { consent: { action: "award-consent" } }],
    [
      ["sign", ID, "--action", "split-consent", "--index", "0", "--to-worker", "12000000"],
      { consent: { action: "split-consent", i: 0, toWorker: "12000000" } },
    ],
    [
      ["dispute", ID, "--index", "0", "--evidence", "proof text"],
      { write: { action: "raise-dispute", i: 0, evidence: "proof text" } },
    ],
    [
      ["dispute", ID, "--action", "split", "--index", "0", "--to-worker", "12000000"],
      { write: { action: "split", i: 0, toWorker: "12000000" } },
    ],
    [
      ["counter-evidence", ID, "--index", "0", "--evidence", "counter proof"],
      { write: { action: "counter-evidence", i: 0, evidence: "counter proof" } },
    ],
    [["resolve-unmatched", ID, "--index", "0"], { write: { action: "resolve-unmatched", i: 0 } }],
    [["claim", ID, "--claimant", worker], { write: { action: "pay-claim", claimant: worker } }],
    [["cancel", ID, "pool"], { write: { action: "close" } }],
  ];
  it.each(cases)(
    "parses %j and retains lifecycle and operation in JSON",
    async (args, expected) => {
      const commit = args[0] === "submit" && args[3] === "commit";
      if (commit)
        bountyEntry.signature = await scopeProposer.signMessage({
          message: canonicalJson(bountyEntry.signedPayload),
        });
      const f = await fixture(
        true,
        fakeClient(commit ? { getOrder: vi.fn(async () => bountyEntryView) } : {}),
      );
      const executeV2 = vi.fn(async () => ({
        ok: true as const,
        money: v2TestMoney(),
        orderId: ID,
        operation: v2TestOperation(),
        lifecycle: { shape: "task" as const, state: "Active" as const, milestones: [] },
        nextAction: { action: "none" as const },
      }));
      f.dependencies.tasks!.chain = {
        ...missingTasksChain,
        available: true,
        executeV2,
        signingAddress: scopeProposer.address,
      };
      const result = await invoke(args, f.dependencies);
      expect(result.code).toBe(0);
      expect(executeV2).toHaveBeenCalledWith(expect.objectContaining({ id: ID, ...expected }));
      expect(result.values[0]).toMatchObject({
        lifecycle: { state: "Active" },
        nextAction: { action: "none" },
        operation: { state: "confirmed" },
      });
    },
  );
  it.each(
    [
      ["--action", "reveal"],
      ["--action", "commit", "--withdraw"],
      ["--action", "commit", "--proof", "https://example.test/entry"],
      ["--action", "withdraw", "--file", "missing.txt"],
      ["--action", "commit", "--duration", "2d"],
      ["--action", "withdraw", "--proposal-id", PROPOSAL_ID],
      ["--action", "commit", "--proposal-id", "invalid"],
    ].map((args) => [args]),
  )("rejects conflicting or invalid submit args %j before any request", async (args) => {
    const f = await fixture();
    const executeV2 = vi.fn();
    f.dependencies.tasks!.chain = { ...missingTasksChain, available: true, executeV2 };
    const result = await invoke(["submit", ID, ...args], f.dependencies);
    expect(result.code).toBe(1);
    expect(result.value).toMatchObject({ ok: false, error: { code: "usage_error" } });
    expect(f.client.getOrder).not.toHaveBeenCalled();
    expect(f.client.submit).not.toHaveBeenCalled();
    expect(executeV2).not.toHaveBeenCalled();
  });
  it.each([
    ["requested", NOW.toISOString(), "Asked "],
    ["already-requested", NOW.toISOString(), "already asked"],
    ["already-signed", NOW.toISOString(), "already signed"],
    ["already-signed", null, "already signed"],
    ["future", NOW.toISOString(), "Check"],
  ] as const)(
    "shows the award consent outcome %s with request time %s",
    async (outcome, requestedAt, label) => {
      const response = {
        kind: "consent-requested",
        workOrderId: ID,
        providerAddress: worker,
        requestedAt,
        outcome,
        validUntil: "2030-01-02T00:00:00.000Z",
      };
      const f = await fixture();
      delete f.dependencies.tasks!.client;
      const fetch = vi.fn(async () => Response.json(response));
      f.dependencies.fetchImpl = fetch;
      const args = ["award", ID, "--worker", worker, "--action", "request-consent"];
      const human = await invoke(args, f.dependencies, false);
      expect(human.code).toBe(0);
      const text = human.stdout.join("\n");
      expect(text).toContain(label);
      expect(text).toContain(response.validUntil);
      expect(text.includes(`vapi task award ${ID} --worker ${worker}`)).toBe(outcome !== "future");
      expect(text.includes("vapi task sign ")).toBe(
        outcome === "requested" || outcome === "already-requested",
      );
      expect(text).not.toContain("future");
      const result = await invoke(args, f.dependencies);
      expect(result.value).toMatchObject({ ok: true, ...response });
      expect(fetch).toHaveBeenCalledTimes(2);
    },
  );

  it("asks a worker to sign award consent without signing or preparing a write", async () => {
    const requested = {
      kind: "consent-requested" as const,
      workOrderId: ID,
      providerAddress: worker as `0x${string}`,
      requestedAt: NOW.toISOString(),
      validUntil: "2030-01-02T00:00:00.000Z",
    };
    const requestAwardConsentV2 = vi.fn(async () => requested);
    const f = await fixture(true, fakeClient({ requestAwardConsentV2 }));
    const executeV2 = vi.fn();
    f.dependencies.tasks!.chain = { ...missingTasksChain, available: true, executeV2 };
    const result = await invoke(
      ["award", ID, "--worker", worker, "--action", "request-consent"],
      f.dependencies,
    );
    expect(result.code).toBe(0);
    expect(requestAwardConsentV2).toHaveBeenCalledExactlyOnceWith(ID, worker, {
      idempotencyKey: KEY,
    });
    expect(executeV2).not.toHaveBeenCalled();
    expect(result.value).toEqual({
      command: "task award",
      wallet: "worker",
      ok: true,
      ...requested,
    });

    const human = await invoke(
      ["award", ID, "--worker", worker, "--action", "request-consent"],
      f.dependencies,
      false,
    );
    expect(human.stdout.join("\n")).toContain(`vapi task sign ${ID} --action award-consent`);
    expect(human.stdout.join("\n")).toContain(requested.validUntil);
  });
  it.each([
    [403, "not_poster"],
    [409, "pending_offer_required"],
    [409, "award_window_closed"],
  ] as const)("keeps the hosted %s %s refusal of a consent request", async (status, code) => {
    const f = await fixture();
    delete f.dependencies.tasks!.client;
    f.dependencies.fetchImpl = vi.fn(async () =>
      Response.json({ code, message: "Request refused." }, { status }),
    );
    const result = await invoke(
      ["award", ID, "--worker", worker, "--action", "request-consent"],
      f.dependencies,
    );
    expect(result.code).toBe(1);
    expect(result.value).toMatchObject({ ok: false, error: { code } });
  });
  it("lists award consent prompts from pending without an amount", async () => {
    const pending = vi.fn(async () => ({
      pendingActions: [
        {
          orderId: ID,
          title: "Audit an API",
          action: "sign-consent" as const,
          role: "worker" as const,
          clientVerb: "sign",
          dueAt: "2030-01-02T00:00:00.000Z",
          deepLink: `/orders/${ID}`,
        },
      ],
    }));
    const f = await fixture(true, fakeClient({ pending }));
    const human = await invoke(["pending"], f.dependencies, false);
    expect(human.stdout).toContain(
      `Audit an API · sign-consent · due 2030-01-02T00:00:00.000Z · https://api.vapinetwork.ai/orders/${ID}`,
    );
  });
  it.each([
    [["award", ID, "--action", "request-consent"]],
    [["award", ID, "--worker", worker, "--action", "award"]],
    [["award", ID, "--winners", worker, "--action", "request-consent"]],
  ])("refuses invalid request-consent arguments %j before any request", async (args) => {
    const requestAwardConsentV2 = vi.fn();
    const f = await fixture(true, fakeClient({ requestAwardConsentV2 }));
    const executeV2 = vi.fn();
    f.dependencies.tasks!.chain = { ...missingTasksChain, available: true, executeV2 };
    const result = await invoke(args, f.dependencies);
    expect(result.code).toBe(1);
    expect(result.value).toMatchObject({ ok: false, error: { code: "usage_error" } });
    expect(requestAwardConsentV2).not.toHaveBeenCalled();
    expect(executeV2).not.toHaveBeenCalled();
  });
  it.each(["-1", "5", "0.5", "x"])(
    "refuses invalid zero-based index %s before signing",
    async (index) => {
      const f = await fixture();
      const executeV2 = vi.fn();
      f.dependencies.tasks!.chain = { ...missingTasksChain, executeV2 };
      const result = await invoke(["milestone", ID, "approve", "--index", index], f.dependencies);
      expect(result.code).toBe(1);
      expect(result.value).toMatchObject({
        error: { message: expect.stringContaining("milestone index") },
      });
      expect(result.stdout.join("\n")).not.toContain("C0");
      expect(executeV2).not.toHaveBeenCalled();
    },
  );
  it("preserves a disabled-host error code and never prints success", async () => {
    const f = await fixture();
    f.dependencies.tasks!.chain = {
      ...missingTasksChain,
      executeV2: vi
        .fn()
        .mockRejectedValue(
          new TasksClientError("http", "V2 writes disabled", 404, "v2_writes_disabled"),
        ),
    };
    const result = await invoke(["cancel", ID, "offer"], f.dependencies);
    expect(result.code).not.toBe(0);
    expect(result.values[0]).toMatchObject({ error: { code: "v2_writes_disabled" } });
  });
});

function v2TestMoney() {
  return {
    gross: { usd: "100.00", baseUnits: "100000000" },
    fee: { usd: "5.00", baseUnits: "5000000" },
    net: { usd: "95.00", baseUnits: "95000000" },
    feeBp: 500,
    escrow: ESCROW as `0x${string}`,
    line: `$100.00 gross · $5.00 fee · $95.00 net · escrow ${ESCROW}`,
  };
}
function v2TestOperation(
  step: import("@vapi-network/core/tasks").TaskV2Operation["step"] = "v2-approve",
): import("@vapi-network/core/tasks").TaskV2Operation {
  return {
    id: KEY,
    kind: "tasks-v2-write" as const,
    state: "confirmed" as const,
    step,
    expectedActor: ADDRESS,
    transactionHash: `0x${"ab".repeat(32)}` as `0x${string}`,
    plan: {
      version: "work-transaction-plan-v2" as const,
      operationId: KEY,
      step,
      chainId: 8453,
      network: "eip155:8453",
      from: ADDRESS,
      to: ESCROW,
      value: "0" as const,
      data: "0x1234" as `0x${string}`,
    },
  };
}

it("passes the original post funding key and prepared operation through an approval refusal", async () => {
  const created = order();
  created.workOrder.terms = {
    shape: "task",
    milestones: [
      {
        index: 1,
        amountBaseUnits: "100000000",
        acceptance: "A useful delivery",
        deadlineAt: "2026-10-15T12:00:00.000Z",
      },
    ],
  };
  const prepared = {
    orderId: ID,
    operation: {
      ...v2TestOperation(),
      state: "prepared" as const,
      step: "v2-fund" as const,
      transactionHash: null,
      plan: { ...v2TestOperation().plan, step: "v2-fund" as const },
    },
  };
  const post = vi.fn(async () => ({
    task: created,
    funding: { kind: "transaction" as const, ...prepared },
  }));
  const client = fakeClient({ post, getOrder: vi.fn(async () => created), prepareV2: vi.fn() });
  const f = await fixture(true, client);
  f.dependencies.readStdin = async () => BRIEF;
  const executeV2 = vi.fn().mockResolvedValue({
    ok: false,
    approval: true,
    money: v2TestMoney(),
    lifecycle: null,
    nextAction: null,
    ...prepared,
  });
  f.dependencies.tasks!.chain = { ...missingTasksChain, available: true, executeV2 };
  const result = await invoke(
    [
      "post",
      "--title",
      "Build a page",
      "--brief",
      "-",
      "--amount",
      "100",
      "--deadline",
      "7d",
      "--fund",
    ],
    f.dependencies,
  );
  expect(result.code).toBe(3);
  expect(result.value).not.toHaveProperty("funding.state");
  expect(result.value).not.toHaveProperty("next");
  expect(post).toHaveBeenCalledWith(expect.any(Object), { idempotencyKey: KEY });
  expect(executeV2).toHaveBeenCalledWith(
    expect.objectContaining({ preparationKey: KEY, prepared: expect.objectContaining(prepared) }),
  );
});

describe("Tasks V2 jury and reviewer verbs", () => {
  const COMMITMENT = `0x${"cd".repeat(32)}` as `0x${string}`;
  const SALT = `0x${"5a".repeat(32)}` as `0x${string}`;
  function juryChain() {
    const executeV2 = vi.fn(async () => ({
      ok: true as const,
      money: v2TestMoney(),
      orderId: ID,
      operation: v2TestOperation(),
      lifecycle: null,
      nextAction: null,
    }));
    const ballot = {
      version: "vapi-tasks-ballot-v1" as const,
      orderId: ID,
      chainId: 8453,
      resolver: ADDRESS,
      escrow: ESCROW,
      i: 0,
      caseId: COMMITMENT,
      voter: ADDRESS,
      outcome: 2 as const,
      toWorker: "40000000",
      salt: SALT,
      commitment: COMMITMENT,
      createdAt: NOW.toISOString(),
    } as const;
    const juryV2 = {
      assertJuryOpenable: vi.fn(async () => {}),
      caseState: vi
        .fn()
        .mockResolvedValueOnce({ state: 6, name: "Snapshotting", resolver: ADDRESS })
        .mockResolvedValue({ state: 3, name: "JuryDrawPending", resolver: ADDRESS }),
      sealBallot: vi.fn(async () => ({ ballot, reused: false, path: "/home/ballot.json" })),
      openBallot: vi.fn(async () => ({ ballot, path: "/home/ballot.json" })),
      assertSealedCase: vi.fn(async () => {}),
    };
    return {
      executeV2,
      juryV2,
      chain: { ...missingTasksChain, available: true, executeV2, juryV2 },
    };
  }

  it.each([
    [["milestone", ID, "close-rejected", "--index", "0"], { action: "close-rejected", i: 0 }],
    [
      ["sign", ID, "--action", "bump-consent-nonce", "--new-nonce", "7"],
      { action: "bump-consent-nonce", newNonce: "7" },
    ],
    [["close-rejected", ID, "--index", "0"], { action: "close-rejected", i: 0 }],
    [
      ["bump-consent-nonce", ID, "--new-nonce", "7"],
      { action: "bump-consent-nonce", newNonce: "7" },
    ],
    [
      ["prune-reviewer", ID, "--reviewer", ADDRESS],
      { action: "prune-reviewer", reviewer: ADDRESS },
    ],
    [
      ["prune-reviewers", ID, "--reviewers", `${ADDRESS},${ESCROW}`],
      { action: "prune-reviewers", reviewers: [ADDRESS, ESCROW] },
    ],
    [["jury", ID, "--index", "0", "--step", "draw"], { action: "draw-jury", i: 0 }],
    [["jury", ID, "--index", "1", "--step", "rearm"], { action: "rearm-draw", i: 1 }],
    [["jury", ID, "--index", "0", "--step", "resolve"], { action: "resolve", i: 0 }],
    [["approve-bond", ID, "--yes"], { action: "approve-bond" }],
    [["claim-owed", ID], { action: "claim-owed" }],
    [["claim-owed", ID, "--to", ESCROW], { action: "claim-owed", to: ESCROW }],
  ])("sends %j as one hosted write", async (args, write) => {
    const f = await fixture();
    const fake = juryChain();
    f.dependencies.tasks!.chain = fake.chain;
    const result = await invoke(args, f.dependencies);
    expect(result.code).toBe(0);
    expect(fake.executeV2).toHaveBeenCalledTimes(1);
    expect(fake.executeV2).toHaveBeenCalledWith(expect.objectContaining({ id: ID, write }));
    expect(result.value).toMatchObject({ operation: { state: "confirmed" } });
  });

  it("repeats jury open while the case is Snapshotting", async () => {
    const f = await fixture();
    const fake = juryChain();
    f.dependencies.tasks!.chain = fake.chain;
    const result = await invoke(["jury", ID, "--index", "0", "--step", "open"], f.dependencies);
    expect(result.code).toBe(0);
    expect(fake.executeV2).toHaveBeenCalledTimes(2);
    expect(result.value).toMatchObject({ rounds: 2, caseState: "JuryDrawPending" });
  });

  it("commits only the commitment of a locally sealed split ballot", async () => {
    const f = await fixture();
    const fake = juryChain();
    f.dependencies.tasks!.chain = fake.chain;
    const result = await invoke(
      ["vote", ID, "--index", "0", "--commit", "split", "--to-worker", "40000000"],
      f.dependencies,
    );
    expect(result.code).toBe(0);
    expect(fake.juryV2.sealBallot).toHaveBeenCalledWith({
      id: ID,
      i: 0,
      outcome: 2,
      toWorker: "40000000",
    });
    expect(fake.executeV2).toHaveBeenCalledWith(
      expect.objectContaining({ write: { action: "commit-vote", i: 0, commitment: COMMITMENT } }),
    );
    expect(result.stdout.join("")).not.toContain(SALT.slice(2));
  });

  it("keeps hosted echoes of a reveal out of CLI JSON and errors", async () => {
    const echo = { salt: SALT, toWorker: "40000000" };
    const leaks = (text: string) => text.includes(SALT.slice(2, 18)) || text.includes("40000000");
    const f = await fixture();
    const fake = juryChain();
    const original = fake.executeV2.getMockImplementation()!;
    fake.executeV2.mockImplementation(
      async () => ({ ...(await original()), debug: echo, request: echo }) as never,
    );
    f.dependencies.tasks!.chain = fake.chain;
    const ok = await invoke(["vote", ID, "--index", "0", "--reveal"], f.dependencies);
    expect(ok.code).toBe(0);
    expect(leaks(ok.stdout.join("\n") + ok.stderr.join("\n"))).toBe(false);
    fake.executeV2.mockRejectedValueOnce(
      new TasksClientError("http", `bad reveal ${JSON.stringify(echo)}`, 409, SALT.slice(2)),
    );
    const failed = await invoke(["vote", ID, "--index", "0", "--reveal"], f.dependencies);
    expect(failed.code).toBe(1);
    expect(failed.value).toMatchObject({ error: { code: "v2_vote_rejected" } });
    expect(leaks(failed.stdout.join("\n") + failed.stderr.join("\n"))).toBe(false);
  });

  it.each(["confirmed", "abandoned"] as const)(
    "reports %s recovery when the task status could not be read",
    async (state) => {
      const getOrder = vi.fn().mockRejectedValue(new Error("status unavailable"));
      const { dependencies } = await fixture(
        true,
        fakeClient({
          getOrder,
          operationV2: vi.fn(async () =>
            state === "confirmed"
              ? { orderId: ID, operation: v2TestOperation(), recovered: true, scanComplete: true }
              : { orderId: ID, outcome: "abandoned" as const, operation: null },
          ),
        }),
      );
      const args = ["status", ID, "--operation", KEY, "--step", "v2-approve"];
      if (state === "abandoned") args.push("--abandon");
      const human = await invoke(args, dependencies, false);
      expect(human.code).toBe(0);
      expect(human.stdout.join("\n")).toBe(
        [
          `Operation ${KEY}: ${state}.`,
          `${state === "confirmed" ? "The step is confirmed. " : ""}Task status could not be read. Run vapi task show ${ID}.`,
        ].join("\n"),
      );
      const json = await invoke(args, dependencies);
      expect(json.code).toBe(0);
      expect(json.value).toMatchObject({
        statusRefreshed: false,
        lifecycle: null,
        nextAction: null,
      });
    },
  );

  it("redacts a recovered prepared reveal in task status JSON", async () => {
    const operation = {
      ...v2TestOperation(),
      state: "prepared" as const,
      step: "v2-reveal-vote" as const,
      transactionHash: null,
      plan: {
        ...v2TestOperation().plan,
        step: "v2-reveal-vote" as const,
        to: ADDRESS,
        // revealVote(escrow, 0, Split, 40000000, salt)
        data: `0xdeadbeef${SALT.slice(2)}` as `0x${string}`,
      },
    };
    const f = await fixture(
      true,
      fakeClient({
        operationV2: vi.fn(async () => ({
          orderId: ID,
          operation,
          recovered: false,
          scanComplete: true,
          debug: { salt: SALT },
        })) as never,
      }),
    );
    const result = await invoke(
      ["status", ID, "--operation", KEY, "--step", "v2-reveal-vote"],
      f.dependencies,
    );
    expect(result.code).toBe(0);
    expect(result.value).toMatchObject({
      operation: { plan: { data: "[redacted: reveal calldata]" } },
    });
    expect(result.stdout.join("\n")).not.toContain(SALT.slice(2, 18));
  });

  it("reveals the ballot read back by the onchain commitment", async () => {
    const f = await fixture();
    const fake = juryChain();
    f.dependencies.tasks!.chain = fake.chain;
    const result = await invoke(["vote", ID, "--index", "0", "--reveal"], f.dependencies);
    expect(result.code).toBe(0);
    expect(fake.executeV2).toHaveBeenCalledWith(
      expect.objectContaining({
        write: { action: "reveal-vote", i: 0, outcome: 2, toWorker: "40000000", salt: SALT },
      }),
    );
  });

  it.each([
    ["jury", ID, "--index", "0"],
    ["jury", ID, "--index", "5", "--step", "open"],
    ["jury", ID, "--index", "0", "--step", "appeal"],
    ["vote", ID, "--index", "0"],
    ["vote", ID, "--index", "0", "--commit", "split"],
    ["vote", ID, "--index", "0", "--commit", "worker", "--to-worker", "5"],
    ["vote", ID, "--index", "0", "--commit", "maybe"],
    ["vote", ID, "--index", "0", "--commit", "worker", "--reveal"],
    ["vote", ID, "--index", "0", "--reveal", "--to-worker", "5"],
    ["claim-owed", ID, "--to", "0x1234"],
    ["reviewer-status", "--address", "0x1234"],
  ])("refuses %j before any signing", async (...args) => {
    const f = await fixture();
    const fake = juryChain();
    f.dependencies.tasks!.chain = fake.chain;
    const result = await invoke(args, f.dependencies);
    expect(result.code).toBe(1);
    expect(result.value).toMatchObject({ error: { code: "usage_error" } });
    expect(fake.executeV2).not.toHaveBeenCalled();
    expect(fake.juryV2.sealBallot).not.toHaveBeenCalled();
  });

  it("names the milestone index in jury usage errors", async () => {
    const f = await fixture();
    const result = await invoke(["jury", ID, "--index", "5", "--step", "open"], f.dependencies);
    expect(result.value).toMatchObject({
      error: { message: expect.stringContaining("milestone index") },
    });
    expect(result.stdout.join("\n")).not.toContain("C0");
  });

  it("reads reviewer status for --address from local RPC reads", async () => {
    const f = await fixture();
    f.dependencies.env = {
      VAPI_TASKS_V2_ESCROW_FACTORY_8453: ADDRESS,
      VAPI_TASKS_V2_POOL_FACTORY_8453: ADDRESS,
      VAPI_TASKS_V2_USDC_8453: ADDRESS,
      VAPI_TASKS_V2_USDC_NAME_8453: "USD Coin",
      VAPI_TASKS_V2_USDC_VERSION_8453: "2",
      VAPI_TASKS_V2_DISPUTE_RESOLVER_V3_8453: ESCROW,
    };
    const values: Record<string, unknown> = {
      implementation: ADDRESS,
      DISPUTE_RESOLVER: ESCROW,
      registry: ADDRESS,
      vapiId: ADDRESS,
      stakeGate: ADDRESS,
      staking: ADDRESS,
      isReviewer: true,
      hasId: true,
      stakedBalance: 2000n,
      threshold: 1000n,
      isEligible: true,
      available: true,
      suspended: false,
      claimable: 0n,
      missedReveals: 0,
    };
    f.dependencies.tasks!.rpcFor = () =>
      ({
        getChainId: async () => 8453,
        readContract: async ({ functionName }: { functionName: string }) => values[functionName],
      }) as unknown as import("viem").PublicClient;
    const result = await invoke(["reviewer-status", "--address", ESCROW], f.dependencies);
    expect(result.code).toBe(0);
    expect(result.value).toMatchObject({
      command: "task reviewer-status",
      resolver: "0x2222222222222222222222222222222222222222",
      staked: "2000",
      threshold: "1000",
      ready: true,
    });
    expect(result.stderr.join("\n")).toContain("untrusted override");
  });
});

describe("audit-3 outcome presentation", () => {
  it.each([
    ["show", true],
    ["show", false],
    ["status", true],
    ["status", false],
  ] as const)(
    "shows cause 6 in %s with signedIn=%s without naming a winner",
    async (verb, signedIn) => {
      const settlement = { cause: 6, paidToWorker: "100", disputed: false, disputeWinner: 1 };
      const value = order();
      const client = fakeClient({
        show: async () => ({
          ...value,
          workOrder: { ...value.workOrder, v2State: { outcomes: [settlement] } },
        }),
        chainState: async () => ({
          workOrderId: ID,
          milestones: [],
          observedAt: NOW.toISOString(),
          outcomes: [settlement],
        }),
        events: async () => ({ events: [], nextAfter: 0 }),
        publicTask: async () => ({ ...card(), outcomes: [settlement] }),
      });
      const { dependencies } = await fixture(signedIn, client);
      const json = await invoke([verb, ID], dependencies);
      expect(json.code).toBe(0);
      expect(JSON.stringify(json.value)).toContain('"disputed":true,"disputeWinner":0');
      expect(JSON.stringify(json.value)).toContain(
        "status quo final after round 2 without a verdict; no dispute winner",
      );
      const human = await invoke([verb, ID], dependencies, false);
      expect(human.code).toBe(0);
      expect(human.stdout.join("\n")).toContain(
        "Disputed: status quo final after round 2 without a verdict; no dispute winner.",
      );
    },
  );

  it("includes membership and stake-retention guidance in task help", async () => {
    const { dependencies } = await fixture();
    const result = await invoke(["--help"], dependencies, false);
    expect(result.stdout.join("\n")).toContain("mayVote reports jury membership only");
    expect(result.stdout.join("\n")).toContain("even a cancelled unstake can cost the vote");
  });
});

describe("vapi task profile and offer", () => {
  const PROFILE_ID = "55555555-5555-4555-8555-555555555555";
  const OFFER_ID = "66666666-6666-4666-8666-666666666666";
  const BIO = "I build landing pages for small teams.";
  function providerProfile(extra: Record<string, unknown> = {}) {
    return {
      id: PROFILE_ID,
      walletAddress: ADDRESS,
      displayName: "Ada",
      bio: BIO,
      skills: ["Web design"],
      languages: [],
      location: null,
      status: "pending",
      verified: false,
      photoFileId: null,
      ...extra,
    };
  }
  const offer = {
    id: OFFER_ID,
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

  it("shows the profile, its services and the verification checks without changing anything", async () => {
    const client = fakeClient({
      providerProfile: vi.fn(async () => ({
        vendorProfile: { ...providerProfile(), listings: [offer] },
      })),
      createProviderProfile: vi.fn(),
      updateProviderProfile: vi.fn(),
    });
    const { dependencies } = await fixture(true, client);
    const json = await invoke(["profile"], dependencies);
    expect(json.code).toBe(0);
    expect(json.value).toMatchObject({
      command: "task profile",
      wallet: "worker",
      action: "read",
      profile: { id: PROFILE_ID, displayName: "Ada" },
      offers: [{ id: OFFER_ID }],
      verification: {
        status: "not-verified",
        checks: [{ title: "vAPI ID" }, { title: "A work link" }, { title: "One social account" }],
      },
      movesMoney: false,
    });
    const human = await invoke(["profile"], dependencies, false);
    const text = human.stdout.join("\n");
    expect(text).toContain("Live, not verified yet.");
    expect(text).toContain("One social account: An X, LinkedIn or GitHub account linked to you.");
    expect(text).toContain(`${OFFER_ID} · Landing pages · live`);
    expect(text).toContain("starter · $150.00 USDC · 3d · One landing page with copy");
    expect(text).toContain(`https://api.vapinetwork.ai/tasks/vendors/${PROFILE_ID}`);
    expect(client.createProviderProfile).not.toHaveBeenCalled();
    expect(client.updateProviderProfile).not.toHaveBeenCalled();
  });

  it.each([
    ["ETH", "1250000000000000000", "1.25 ETH"],
    ["eip155:8453/erc20:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", "1250000", "$1.25 USDC"],
    ["unknown-token", "1250000000000000000", "1250000000000000000 base units (unknown-token)"],
  ])("renders the price in the service asset %s", async (asset, priceBaseUnits, expected) => {
    const listing = {
      ...offer,
      asset,
      packages: [{ ...offer.packages[0]!, priceBaseUnits }],
    };
    const client = fakeClient({
      providerProfile: vi.fn(async () => ({
        vendorProfile: { ...providerProfile(), listings: [listing] },
      })),
    });
    const { dependencies } = await fixture(true, client);
    for (const verb of ["profile", "offer"]) {
      const result = await invoke([verb], dependencies, false);
      expect(result.code).toBe(0);
      expect(result.stdout.join("\n")).toContain(`starter · ${expected} · 3d`);
    }
  });

  it("formats deployment USDC across provider output and looks it up once per human command", async () => {
    const network = "eip155:84532" as const;
    const listing = {
      ...offer,
      network,
      asset: ADDRESS,
      packages: [{ ...offer.packages[0]!, priceBaseUnits: "1250000" }],
    };
    const otherListings = [
      { ...listing, asset: `${network}/erc20:${ADDRESS}` },
      { ...listing, network: offer.network },
    ];
    const deployment = vi.fn(async () => ({
      ...(await fakeClient().deployment()),
      network,
      chainId: 84532,
    }));
    const { dependencies } = await fixture(
      true,
      fakeClient({
        deployment,
        providerProfile: vi.fn(async () => ({
          vendorProfile: { ...providerProfile(), listings: [listing, ...otherListings] },
        })),
        updateOffer: vi.fn(async () => ({ listing })),
      }),
    );
    for (const verb of ["profile", "offer"]) {
      deployment.mockClear();
      const json = await invoke([verb], dependencies);
      expect(json.value?.offers).toEqual([listing, ...otherListings]);
      expect(deployment).not.toHaveBeenCalled();
      const human = await invoke([verb], dependencies, false);
      expect(human.stdout.filter((line) => line.includes("$1.25 USDC"))).toHaveLength(2);
      expect(human.stdout.join("\n")).toContain(`1250000 base units (${ADDRESS})`);
      expect(deployment).toHaveBeenCalledTimes(1);
    }
    const edited = await invoke(["offer", OFFER_ID, "--pause"], dependencies, false);
    expect(edited.stdout.join("\n")).toContain("$1.25 USDC");
  });

  it("documents the required profile skills without promising a headline", async () => {
    const result = await invoke(["--help"], {});
    expect(result.value!.help).toContain("at least one --skill");
    expect(result.value!.help).not.toMatch(/skill[^.]*headline/iu);
  });

  it("creates the Account-backed provider profile with skills alone", async () => {
    const client = fakeClient({
      providerProfile: vi.fn(async () => ({ vendorProfile: null, account: {} })),
      createProviderProfile: vi.fn(async () => ({ vendorProfile: providerProfile() })),
    });
    const { dependencies } = await fixture(true, client);
    expect((await invoke(["profile", "--skill", "Web design"], dependencies)).code).toBe(0);
    expect(client.createProviderProfile).toHaveBeenCalledWith(
      { skills: ["Web design"] },
      { idempotencyKey: KEY },
    );
  });

  it("refuses photo files without a matching image signature before uploading", async () => {
    const { home, dependencies, client } = await fixture(true);
    const photo = join(home, "me.png");
    await writeFile(photo, "not an image");
    const result = await invoke(["profile", "--photo", photo], dependencies);
    expect(result.value).toMatchObject({
      ok: false,
      error: { code: "usage_error", message: expect.stringContaining("PNG, JPEG or WebP") },
    });
    expect(client.uploadFile).not.toHaveBeenCalled();
  });

  it("creates a profile with a photo uploaded as an avatar, then sets the location", async () => {
    const { home, dependencies } = await fixture(true);
    const photo = join(home, "me.png");
    await writeFile(photo, new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]));
    const client = fakeClient({
      providerProfile: vi.fn(async () => ({ vendorProfile: null })),
      createProviderProfile: vi.fn(async () => ({
        vendorProfile: providerProfile({ photoFileId: FILE_ID }),
      })),
      updateProviderProfile: vi.fn(async () => ({
        vendorProfile: providerProfile({ photoFileId: FILE_ID, location: "Lisbon" }),
      })),
    });
    dependencies.tasks!.client = client;
    dependencies.readStdin = async () => BIO;
    const result = await invoke(
      [
        "profile",
        "--name",
        "Ada",
        "--bio",
        "-",
        "--skill",
        "Web design",
        "--skill",
        "Copy",
        "--location",
        "Lisbon",
        "--photo",
        photo,
      ],
      dependencies,
    );
    expect(result.code).toBe(0);
    expect(result.value).toMatchObject({ action: "created", photoFileId: FILE_ID });
    expect(client.uploadFile).toHaveBeenCalledWith(
      expect.objectContaining({ fileName: "me.png", contentType: "image/png", purpose: "avatar" }),
    );
    expect(client.createProviderProfile).toHaveBeenCalledWith(
      { displayName: "Ada", bio: BIO, skills: ["Web design", "Copy"], photoFileId: FILE_ID },
      { idempotencyKey: KEY },
    );
    expect(client.updateProviderProfile).toHaveBeenCalledWith(
      { location: "Lisbon" },
      { idempotencyKey: KEY },
    );
  });

  it("removes the photo of a live profile", async () => {
    const client = fakeClient({
      providerProfile: vi.fn(async () => ({ vendorProfile: providerProfile() })),
      updateProviderProfile: vi.fn(async () => ({ vendorProfile: providerProfile() })),
    });
    const { dependencies } = await fixture(true, client);
    const result = await invoke(["profile", "--remove-photo"], dependencies);
    expect(result.code).toBe(0);
    expect(client.updateProviderProfile).toHaveBeenCalledWith(
      { photoFileId: null },
      { idempotencyKey: KEY },
    );
  });

  it.each([
    [["profile", "--photo", "a.png", "--remove-photo"], "cannot be used together"],
    [["profile", "--name", "Ada"], "a name, a bio and at least one skill"],
    [["profile", "--language", "Klingon"], "Language must be one of"],
    [["offer", "not-a-uuid", "--pause"], "<offerId> must be a UUID."],
    [["offer", OFFER_ID, "--pause", "--resume"], "cannot be used together"],
    [["offer", "--title", "Landing pages"], "title, a description and at least one package"],
    [["offer", OFFER_ID, "--package", "starter:150:3d"], "A package is <tier>"],
    [["offer", OFFER_ID, "--package", `starter:${1n << 256n}:3d:One landing page`], "uint256"],
    [["offer", OFFER_ID, "--category", "art"], "Category must be"],
    [["offer", ID, ID], "Too many positional arguments."],
  ])("refuses %j as usage", async (argv, message) => {
    const client = fakeClient({
      providerProfile: vi.fn(async () => ({ vendorProfile: null })),
      updateOffer: vi.fn(),
    });
    const { dependencies } = await fixture(true, client);
    const result = await invoke(argv, dependencies);
    expect(result.code).toBe(1);
    expect(result.value).toMatchObject({ ok: false, error: { code: "usage_error" } });
    expect((result.value!.error as { message: string }).message).toContain(message);
    expect(client.updateOffer).not.toHaveBeenCalled();
  });

  it("publishes a service on vAPI's network and reports that no money moved", async () => {
    const client = fakeClient({ createOffer: vi.fn(async () => ({ listing: offer })) });
    const { dependencies } = await fixture(true, client);
    dependencies.readStdin = async () => offer.description;
    const result = await invoke(
      [
        "offer",
        "--title",
        "Landing pages",
        "--description",
        "-",
        "--package",
        "starter:150:3d:One landing page with copy",
        "--package",
        "standard:400:7d:Three pages: home, pricing, about",
        "--category",
        "design-content",
        "--skill",
        "web-design",
      ],
      dependencies,
    );
    expect(result.code).toBe(0);
    expect(result.value).toMatchObject({
      command: "task offer",
      action: "created",
      offer: { id: OFFER_ID },
      movesMoney: false,
    });
    expect(client.createOffer).toHaveBeenCalledWith(
      {
        title: "Landing pages",
        description: offer.description,
        packages: [
          {
            tier: "starter",
            summary: "One landing page with copy",
            priceBaseUnits: "150000000",
            deliveryTimeSeconds: 259_200,
            revisionCount: null,
            inclusions: ["One landing page with copy"],
          },
          {
            tier: "standard",
            summary: "Three pages: home, pricing, about",
            priceBaseUnits: "400000000",
            deliveryTimeSeconds: 604_800,
            revisionCount: null,
            inclusions: ["Three pages: home, pricing, about"],
          },
        ],
        category: "design_content",
        skills: ["web-design"],
        network: "eip155:8453",
        asset: "USDC",
      },
      { idempotencyKey: KEY },
    );
    const human = await invoke(
      [
        "offer",
        "--title",
        "Landing pages",
        "--description",
        "-",
        "--package",
        "starter:150:3d:One landing page with copy",
      ],
      dependencies,
      false,
    );
    expect(human.stdout.join("\n")).toContain(
      `Service published: ${OFFER_ID}. Hiring it moves money only when the buyer funds escrow.`,
    );
    expect(human.stdout.join("\n")).toContain(
      `https://api.vapinetwork.ai/tasks/services/${OFFER_ID}`,
    );
  });

  it("pauses and lists services", async () => {
    const client = fakeClient({
      updateOffer: vi.fn(async () => ({ listing: { ...offer, active: false } })),
      providerProfile: vi.fn(async () => ({
        vendorProfile: { ...providerProfile(), listings: [offer] },
      })),
    });
    const { dependencies } = await fixture(true, client);
    const paused = await invoke(["offer", OFFER_ID.toUpperCase(), "--pause"], dependencies);
    expect(paused.code).toBe(0);
    expect(client.updateOffer).toHaveBeenCalledWith(
      OFFER_ID,
      { paused: true },
      { idempotencyKey: KEY },
    );
    const listed = await invoke(["offer"], dependencies);
    expect(listed.value).toMatchObject({ action: "list", offers: [{ id: OFFER_ID }] });
  });

  it("explains a service change refused for a wallet without a provider profile", async () => {
    const client = fakeClient({
      updateOffer: vi.fn(async () => {
        throw new TasksClientError(
          "http",
          "approved_vendor_required",
          403,
          "approved_vendor_required",
        );
      }),
    });
    const { dependencies } = await fixture(true, client);
    const result = await invoke(["offer", OFFER_ID, "--resume"], dependencies);
    expect(result.code).toBe(1);
    expect(result.value).toMatchObject({ ok: false, error: { code: "approved_vendor_required" } });
    expect((result.value!.error as { message: string }).message).toContain(
      "no live provider profile",
    );
  });

  it("needs sign-in before accessing the profile photo", async () => {
    const { dependencies, home } = await fixture(false);
    const result = await invoke(["profile", "--photo", join(home, "missing.png")], dependencies);
    expect(result.code).toBe(1);
    expect(result.value).toMatchObject({ ok: false, error: { code: "not_signed_in" } });
  });
});

describe("pool result contract", () => {
  const claimant = "0x2222222222222222222222222222222222222222";
  const hash = `0x${"ab".repeat(32)}` as const;
  const poolPost = [
    "post",
    "--title",
    "Build a page",
    "--brief",
    "-",
    "--deadline",
    "48h",
    "--shape",
    "pool",
    "--reward-per-claim",
    "20",
    "--budget",
    "100",
    "--gate",
    "open",
    "--open-check",
    "vapi-id",
    "--verifier",
    "poster",
    "--fund",
    "--yes",
  ];
  const retryMessage =
    "vAPI has not indexed this pool yet. This is normal for a few minutes after funding. Nothing was paid or changed. Run the command again, or add --wait.";
  const notIndexed = () =>
    Response.json({ code: "pool_not_indexed" }, { status: 409, statusText: "Conflict" });
  const denied = () =>
    Response.json(
      { code: "pool_claims_denied", message: "Pool claims unavailable." },
      { status: 422 },
    );
  const emptyClaims = { workOrderId: ID, claims: [] };
  const fundingPreparation = {
    orderId: ID,
    kind: "transaction" as const,
    operation: { ...v2TestOperation("v2-fund"), plan: null },
  };

  function clock(dependencies: CliDependencies) {
    let time = NOW.getTime();
    dependencies.now = () => new Date(time);
    const sleep = vi.fn(async (ms: number) => {
      time += ms;
    });
    dependencies.tasks!.sleep = sleep;
    return sleep;
  }

  async function poolTransport(responses: Array<() => Response>) {
    const { dependencies } = await fixture();
    dependencies.tasks!.client = createTasksClient;
    const sleep = clock(dependencies);
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      const response = responses.shift();
      if (!response) throw new Error("Unexpected pool read");
      return response();
    });
    dependencies.fetchImpl = fetchImpl;
    return { dependencies, fetchImpl, sleep };
  }

  async function confirmedV2(
    shape: "task" | "bounty" | "pool",
    poolClaims: NonNullable<TasksClient["poolClaims"]>,
    step: "v2-fund" | "v2-pay-claim" = "v2-fund",
    transactionHash = v2TestOperation().transactionHash,
  ) {
    const { v2PoolVapiIdTerms } = await import("../../../../core/src/tasks/fixtures/tasks-v2.js");
    const view = order();
    view.workOrder.terms = taskTermsSchema.parse(
      shape === "pool"
        ? v2PoolVapiIdTerms
        : shape === "bounty"
          ? {
              shape,
              bounty: {
                winners: 2,
                rewardPerWinnerBaseUnits: "50000000",
                deadlineAt: NOW.toISOString(),
              },
            }
          : { shape },
    );
    const f = await fixture(
      true,
      fakeClient({
        poolClaims,
        getOrder: vi.fn(async () => view),
        prepareV2: vi.fn(async () => fundingPreparation),
        post: vi.fn(async () => ({ task: view, funding: fundingPreparation })),
      }),
    );
    f.dependencies.readStdin = async () => BRIEF;
    f.dependencies.tasks!.rpcFor = () =>
      ({
        readContract: async () => {
          throw new Error("No public limit in this fixture.");
        },
      }) as unknown as import("viem").PublicClient;
    const result = {
      ok: true as const,
      orderId: ID,
      money: v2TestMoney(),
      operation: { ...v2TestOperation(step), transactionHash },
      lifecycle: null,
      nextAction: null,
    };
    const executeV2 = vi.fn(async () => result);
    f.dependencies.tasks!.chain = { ...missingTasksChain, executeV2 };
    return { ...f, executeV2, result, sleep: clock(f.dependencies) };
  }

  it.each([
    ["pool conflict", notIndexed, "pool_not_indexed"],
    ["malformed JSON", () => new Response("{"), "http_200"],
    ["empty 200", () => new Response(null), "http_200"],
    ["schema-invalid 200", () => Response.json({ workOrderId: ID, claims: {} }), "http_200"],
    ["another server code", denied, "pool_claims_denied"],
  ] as const)("returns exit 1 and one JSON error for %s", async (_label, response, code) => {
    const f = await poolTransport([response]);
    const result = await invoke(["pool-claims", ID], f.dependencies);
    expect(result.code).toBe(1);
    expect(result.value).toMatchObject({ ok: false, error: { code } });
    if (code === "pool_not_indexed") {
      expect(result.value).toEqual({
        ok: false,
        error: { code, message: retryMessage, retryable: true },
      });
    } else {
      expect(result.value!.error).not.toHaveProperty("retryable");
    }
    expect(f.fetchImpl).toHaveBeenCalledOnce();
    expect(f.sleep).not.toHaveBeenCalled();
  });

  it("keeps --timeout unsupported for a pool read without --wait", async () => {
    const f = await poolTransport([notIndexed]);
    const result = await invoke(["pool-claims", ID, "--timeout", "4s"], f.dependencies);
    expect(result.code).toBe(1);
    expect(result.value).toEqual({
      ok: false,
      error: { code: "usage_error", message: "Unknown option --timeout." },
    });
    expect(f.fetchImpl).not.toHaveBeenCalled();
  });

  it("retries pool claims until indexed and returns the successful read", async () => {
    const f = await poolTransport([notIndexed, notIndexed, () => Response.json(emptyClaims)]);
    const result = await invoke(["pool-claims", ID, "--wait"], f.dependencies);
    expect(result.code).toBe(0);
    expect(result.value).toMatchObject({ ...emptyClaims, wait: { reached: true, waitedMs: 6000 } });
    expect(f.fetchImpl).toHaveBeenCalledTimes(3);
    expect(f.sleep.mock.calls).toEqual([[3000], [3000]]);
  });

  it.each(["4s", new Date(NOW.getTime() + 4000).toISOString()])(
    "reports a retryable pool conflict and time waited after timeout %s",
    async (timeout) => {
      const f = await poolTransport([notIndexed, notIndexed]);
      const result = await invoke(
        ["pool-claims", ID, "--wait", "--timeout", timeout],
        f.dependencies,
      );
      expect(result.code).toBe(1);
      expect(result.value).toEqual({
        ok: false,
        error: {
          code: "pool_not_indexed",
          message: expect.stringContaining("4s"),
          retryable: true,
        },
      });
      expect(f.fetchImpl).toHaveBeenCalledTimes(2);
      expect(f.sleep.mock.calls).toEqual([[3000], [1000]]);
    },
  );

  it.each([true, false])("preserves Retry-After on a pool conflict (wait: %s)", async (wait) => {
    const withRetryAfter = (seconds: string) => () =>
      Response.json(
        { code: "pool_not_indexed" },
        { status: 409, headers: { "Retry-After": seconds } },
      );
    const f = await poolTransport(
      wait ? [withRetryAfter("30"), withRetryAfter("60")] : [withRetryAfter("60")],
    );
    const result = await invoke(
      ["pool-claims", ID, ...(wait ? ["--wait", "--timeout", "4s"] : [])],
      f.dependencies,
    );
    expect(result.code).toBe(1);
    expect(result.value).toMatchObject({
      ok: false,
      retryAfter: "60",
      error: {
        code: "pool_not_indexed",
        message: expect.stringContaining("Retry after 60 seconds."),
        retryable: true,
      },
    });
  });

  it("stops a pool read wait at the first other server error", async () => {
    const f = await poolTransport([notIndexed, denied]);
    const result = await invoke(["pool-claims", ID, "--wait"], f.dependencies);
    expect(result.code).toBe(1);
    expect(result.value).toEqual({
      ok: false,
      error: { code: "pool_claims_denied", message: "Pool claims unavailable." },
    });
    expect(f.fetchImpl).toHaveBeenCalledTimes(2);
    expect(f.sleep).toHaveBeenCalledExactlyOnceWith(3000);
  });

  it.each([
    [hash, undefined],
    [null, undefined],
    [hash, ID],
  ] as const)(
    "waits for the selected payout with operation hash %s",
    async (operationHash, claim) => {
      const { v2PoolClaims } = await import("../../../../core/src/tasks/fixtures/tasks-v2.js");
      const read = v2PoolClaims.claims[0];
      const correct = {
        ...read,
        proof: [...read.proof],
        media: [...read.media],
        confirmedPayout: { ...read.confirmedPayout, txHash: hash.toUpperCase() },
      };
      const poolClaims = vi
        .fn<NonNullable<TasksClient["poolClaims"]>>()
        .mockRejectedValueOnce(new TasksClientError("http", "Conflict", 409, "pool_not_indexed"))
        .mockResolvedValueOnce({ workOrderId: ID, claims: [{ ...correct, claimant: ADDRESS }] })
        .mockResolvedValueOnce({
          workOrderId: ID,
          claims: [
            {
              ...correct,
              confirmedPayout:
                operationHash === null ? null : { ...correct.confirmedPayout, txHash: "0xdead" },
            },
          ],
        })
        .mockResolvedValueOnce({ workOrderId: ID, claims: [correct] });
      const f = await confirmedV2("pool", poolClaims, "v2-pay-claim", operationHash);
      // Indexers may expose a wallet's payout on a different row. Match the transaction.
      const result = await invoke(
        ["claim", ID, "--claimant", claimant, ...(claim ? ["--claim", claim] : [])],
        f.dependencies,
      );
      expect(result.code).toBe(0);
      expect(result.value).toMatchObject({
        ok: true,
        operation: { step: "v2-pay-claim", state: "confirmed" },
        wait: { reached: true, target: "payout-indexed", waitedMs: 9000 },
      });
      expect(f.executeV2).toHaveBeenCalledOnce();
      expect(poolClaims).toHaveBeenCalledTimes(4);
    },
  );

  it("stops waiting for an indexed wallet payment without sending another payout", async () => {
    const { v2PoolClaims } = await import("../../../../core/src/tasks/fixtures/tasks-v2.js");
    const paid = v2PoolClaims.claims[0];
    const poolClaims = vi.fn(async () => ({
      workOrderId: ID,
      claims: [
        {
          ...paid,
          proof: [],
          media: [],
          confirmedPayout: null,
          closure: { code: "claimant_paid" },
        },
      ],
      payments: [{ worker: claimant, txHash: hash }],
    }));
    const f = await confirmedV2("pool", poolClaims, "v2-pay-claim", hash);
    const result = await invoke(["claim", ID, "--claimant", claimant], f.dependencies);
    expect(result.code).toBe(0);
    expect(result.value).toMatchObject({
      ok: true,
      wait: { reached: true, target: "payout-indexed", waitedMs: 0 },
    });
    expect(f.executeV2).toHaveBeenCalledOnce();
    expect(poolClaims).toHaveBeenCalledOnce();
  });

  it("skips payout reads with --no-wait", async () => {
    const poolClaims = vi.fn(async () => emptyClaims);
    const f = await confirmedV2("pool", poolClaims, "v2-pay-claim");
    const result = await invoke(["claim", ID, "--claimant", claimant, "--no-wait"], f.dependencies);
    expect(result.code).toBe(0);
    expect(result.value).not.toHaveProperty("wait");
    expect(poolClaims).not.toHaveBeenCalled();
    expect(f.executeV2).toHaveBeenCalledOnce();
  });

  it.each(["claim", "fund", "post"] as const)(
    "keeps confirmed %s successful with a single JSON document after a wait timeout or read error",
    async (verb) => {
      for (const readError of [false, true]) {
        const poolClaims = vi.fn<NonNullable<TasksClient["poolClaims"]>>();
        if (readError)
          poolClaims.mockRejectedValue(
            new TasksClientError("http", "Unavailable", 422, "claims_unavailable"),
          );
        else if (verb === "claim") poolClaims.mockResolvedValue(emptyClaims);
        else
          poolClaims.mockRejectedValue(
            new TasksClientError("http", "Conflict", 409, "pool_not_indexed"),
          );
        const f = await confirmedV2(
          "pool",
          poolClaims,
          verb === "claim" ? "v2-pay-claim" : "v2-fund",
        );
        const args =
          verb === "post"
            ? poolPost
            : verb === "fund"
              ? ["fund", ID]
              : ["claim", ID, "--claimant", claimant];
        const result = await invoke([...args, "--timeout", "4s"], f.dependencies);
        expect(result.code).toBe(0);
        expect(result.value).toMatchObject({
          ok: true,
          wait: {
            reached: false,
            target: verb === "claim" ? "payout-indexed" : "pool-indexed",
            waitedMs: readError ? 0 : 4000,
            ...(readError ? { error: { code: "claims_unavailable" } } : {}),
          },
        });
        expect(result.stderr).toContain(
          verb === "claim"
            ? `The payout is confirmed (${hash}). ${readError ? "vAPI could not be read (claims_unavailable)" : "vAPI has not listed it under pool-claims yet after 4s"}; do not pay this wallet again. Check later with vapi task pool-claims ${ID} --wait.`
            : `Funding is confirmed. ${readError ? "vAPI could not be read (claims_unavailable)" : "vAPI has not indexed the pool yet after 4s"}; do not fund or post again. Check later with vapi task pool-claims ${ID} --wait.`,
        );
        expect(f.executeV2).toHaveBeenCalledOnce();
        expect(poolClaims).toHaveBeenCalledTimes(readError ? 1 : 2);
      }
    },
  );

  it.each([
    ["claim", ["claim", ID, "--claimant", claimant], "payout-indexed"],
    ["fund", ["fund", ID], "pool-indexed"],
    ["post", poolPost, "pool-indexed"],
  ] as const)(
    "keeps confirmed %s successful when the indexing sleep rejects",
    async (verb, args, target) => {
      const poolClaims = vi
        .fn<NonNullable<TasksClient["poolClaims"]>>()
        .mockRejectedValue(new TasksClientError("http", "Conflict", 409, "pool_not_indexed"));
      const f = await confirmedV2(
        "pool",
        poolClaims,
        verb === "claim" ? "v2-pay-claim" : "v2-fund",
      );
      const clockSleep = f.sleep.getMockImplementation()!;
      f.sleep.mockImplementationOnce(async (ms) => {
        await clockSleep(ms);
        throw verb === "fund"
          ? Object.assign(new Error("Sleep interrupted"), { code: "v1_order" })
          : new Error("Sleep interrupted");
      });
      const result = await invoke([...args, "--timeout", "4s"], f.dependencies);
      expect(result.code).toBe(0);
      expect(result.value).toMatchObject({
        ok: true,
        operation: { id: KEY, state: "confirmed" },
        wait: {
          reached: false,
          target,
          waitedMs: 3000,
          error: { code: verb === "fund" ? "v1_order" : "wait_failed" },
        },
      });
      expect(result.value).not.toHaveProperty("next");
      expect(f.executeV2).toHaveBeenCalledOnce();
      expect(poolClaims).toHaveBeenCalledOnce();
    },
  );

  it.each(["fund", "post"] as const)(
    "reports when confirmed pool funding via %s is indexed",
    async (verb) => {
      const poolClaims = vi
        .fn<NonNullable<TasksClient["poolClaims"]>>()
        .mockRejectedValueOnce(new TasksClientError("http", "Conflict", 409, "pool_not_indexed"))
        .mockResolvedValueOnce(emptyClaims);
      const f = await confirmedV2("pool", poolClaims);
      const result = await invoke(
        [...(verb === "post" ? poolPost : ["fund", ID]), "--timeout", "4s"],
        f.dependencies,
      );
      expect(result.code).toBe(0);
      expect(result.value).toMatchObject({
        ok: true,
        operation: { step: "v2-fund", state: "confirmed" },
        wait: { reached: true, target: "pool-indexed", waitedMs: 3000 },
      });
      expect(f.executeV2).toHaveBeenCalledOnce();
      expect(poolClaims).toHaveBeenCalledTimes(2);
      expect(
        (
          await invoke(
            [...(verb === "post" ? poolPost : ["fund", ID]), "--no-wait"],
            f.dependencies,
          )
        ).value,
      ).not.toHaveProperty("wait");
      expect(poolClaims).toHaveBeenCalledTimes(2);
    },
  );

  it.each(["task", "bounty"] as const)(
    "preserves the V2 %s funding JSON without pool reads",
    async (shape) => {
      const poolClaims = vi.fn(async () => emptyClaims);
      const f = await confirmedV2(shape, poolClaims);
      const funded = await invoke(["fund", ID, "--timeout", "4s"], f.dependencies);
      expect(funded.stdout).toEqual([
        JSON.stringify({ command: "task fund", wallet: "worker", ...f.result }),
      ]);
      const posted = await invoke(
        [
          ...(shape === "bounty"
            ? postArgs.filter((arg) => arg !== "--amount" && arg !== "100")
            : postArgs),
          ...(shape === "bounty"
            ? [
                "--shape",
                "bounty",
                "--winners",
                "2",
                "--reward-per-winner",
                "50",
                "--choice-window",
                "86400",
              ]
            : []),
          "--fund",
          "--yes",
          "--timeout",
          "4s",
        ],
        f.dependencies,
      );
      expect(posted.value).toEqual({
        command: "task post",
        wallet: "worker",
        ...(await f.client.getOrder(ID)),
        ...f.result,
        funding: f.result,
        postingMovesMoney: true,
      });
      expect(poolClaims).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["claim", ["--claimant", claimant]],
    ["fund", []],
  ] as const)("rejects a zero timeout for %s before the operation executes", async (verb, args) => {
    const f = await confirmedV2(
      "pool",
      vi.fn(async () => emptyClaims),
    );
    expect((await invoke([verb, ID, ...args, "--timeout", "0s"], f.dependencies)).value).toEqual({
      ok: false,
      error: {
        code: "usage_error",
        message:
          "The duration or timestamp must be in the future and within the supported date range.",
      },
    });
    expect(f.executeV2).not.toHaveBeenCalled();
  });

  it.each([
    ["insufficient_gas", { nothingSigned: true }, "not_started"],
    ["insufficient_usdc", { nothingSigned: true }, "not_started"],
    ["insufficient_gas", undefined, "unknown"],
    ["transaction_reverted", undefined, "unknown"],
  ] as const)(
    "returns recovery state and next command for %s after a successful post",
    async (code, details, state) => {
      const f = await confirmedV2(
        "pool",
        vi.fn(async () => emptyClaims),
      );
      const message = "Funding error from the local executor.";
      f.executeV2.mockRejectedValue(new TaskOperationError(code, message, undefined, details));
      const result = await invoke(poolPost, f.dependencies);
      expect(result.code).toBe(1);
      expect(result.value).toMatchObject({
        ok: false,
        workOrder: { id: ID },
        error: { code, message },
        funding: { state },
        next: { command: `vapi task ${state === "unknown" ? "show" : "fund"} ${ID}` },
      });
      const human = await invoke(poolPost, f.dependencies, false);
      if (state === "not_started") {
        expect(human.stdout.slice(-3)).toEqual([
          `Posted task ${ID}.`,
          `Funding did not start: ${message}`,
          `The task exists; do not post it again. Add the missing funds to the wallet, then run vapi task fund ${ID}.`,
        ]);
      } else {
        expect(human.stdout.slice(-3)).toEqual([
          `Posted task ${ID}.`,
          `Funding did not complete: ${message}`,
          `The task exists; do not post it again. Check vapi task show ${ID} first. Only if it is not funded, run vapi task fund ${ID}: it shows the amount before anything is signed.`,
        ]);
      }
    },
  );

  it("reports funding did not start when the hosted preparation reports insufficient gas", async () => {
    const f = await confirmedV2(
      "pool",
      vi.fn(async () => emptyClaims),
    );
    vi.mocked(f.client.post!).mockResolvedValue({
      task: order(),
      funding: { error: "insufficient_gas" },
    });
    const json = await invoke(poolPost, f.dependencies);
    expect(json.value).toMatchObject({
      ok: false,
      funding: { state: "not_started" },
      next: { command: `vapi task fund ${ID}` },
    });
    const result = await invoke(poolPost, f.dependencies, false);
    expect(result.code).toBe(1);
    expect(result.stdout.slice(-3)).toEqual([
      `Posted task ${ID}.`,
      "Funding did not start: Funding unavailable: insufficient_gas.",
      `The task exists; do not post it again. Add the missing funds to the wallet, then run vapi task fund ${ID}.`,
    ]);
    expect(f.executeV2).not.toHaveBeenCalled();
  });

  async function submittedPoolFunding() {
    const { v2PoolVapiIdTerms } = await import("../../../../core/src/tasks/fixtures/tasks-v2.js");
    const terms = taskTermsSchema.parse({
      ...v2PoolVapiIdTerms,
      pool: {
        ...v2PoolVapiIdTerms.pool,
        rewardPerClaimBaseUnits: "20000000",
        budgetBaseUnits: "100000000",
      },
    });
    const deadlineAt = new Date(NOW.getTime() + 172_800_000).toISOString();
    const account = privateKeyToAccount(`0x${"11".repeat(32)}`);
    const pin = getTrustedTasksV2Deployment(8453);
    const view = order();
    Object.assign(view.workOrder, {
      clientAddress: account.address,
      terms,
      market: { budget: { network: "eip155:8453", amountBaseUnits: "100000000" }, deadlineAt },
      v2State: {
        escrow: ESCROW,
        feeBp: 500,
        totalBaseUnits: "100000000",
        paidBaseUnits: "0",
        refundedBaseUnits: "0",
        milestones: [],
      },
    });
    const submitted = {
      ...fundingPreparation,
      operation: {
        ...fundingPreparation.operation,
        state: "submitted" as const,
        expectedActor: account.address,
      },
    };
    const hostedFailure = "Hosted confirmation temporarily unavailable.";
    const getOrder = vi.fn(async () => view);
    const createOrder = vi.fn();
    const post = vi.fn(async () => ({ task: view, funding: submitted }));
    const prepareV2 = vi.fn(async () => {
      throw new Error("A second preparation must not be requested.");
    });
    const f = await fixture(
      true,
      fakeClient({
        post,
        getOrder,
        createOrder,
        prepareV2,
        signV2: vi.fn(),
        confirmV2Signature: vi.fn(),
      }),
    );
    f.dependencies.readStdin = async () => BRIEF;
    f.dependencies.tasks!.rpcFor = () =>
      ({
        readContract: async () => {
          throw new Error("No public limit in this fixture.");
        },
      }) as unknown as import("viem").PublicClient;
    await writeProfile(f.home);
    const pending = createPendingTransactions(f.home);
    const journalAction = 'v2:{"action":"fund"}';
    const operationV2 = vi
      .fn<NonNullable<TasksClient["operationV2"]>>()
      .mockRejectedValueOnce(new TasksClientError("http", hostedFailure, 503, "operation_pending"))
      .mockImplementationOnce(async () => {
        expect(await pending.preparation(ID, journalAction)).toMatchObject({
          idempotencyKey: KEY,
          operationId: submitted.operation.id,
          preparedV2: { operation: { id: submitted.operation.id, transactionHash: hash } },
        });
        return { ...submitted, operation: { ...submitted.operation, state: "confirmed" } };
      });
    f.client.operationV2 = operationV2;
    const sign = vi.spyOn(account, "signTransaction");
    const signTyped = vi.spyOn(account, "signTypedData");
    const send = vi.fn();
    const reads: Record<string, unknown> = {
      paymentToken: pin.usdc,
      isPool: true,
      FACTORY: pin.bountyPoolFactoryV1,
      USDC: pin.usdc,
      poster: account.address,
      verifier: account.address,
      budget: 100000000n,
      feeBp: 500,
      rewardPerClaim: 20000000n,
      deadline: BigInt(Date.parse(deadlineAt) / 1000),
      gate: 1,
      termsHash: acceptedV2TermsHash(view, pin, 0n),
      predictPool: ESCROW,
      maxPoolBudget: 500000000n,
      balanceOf: 200000000n,
    };
    const rpc = {
      getChainId: async () => 8453,
      readContract: async ({ functionName }: { functionName: string }) => {
        if (!(functionName in reads)) throw new Error(`Unexpected RPC read ${functionName}`);
        return reads[functionName];
      },
      getBalance: async () => 1n,
      sendRawTransaction: send,
    };
    const executeV2 = createTaskV2Executor({
      account,
      client: f.client,
      pending,
      rpcFor: () => rpc as unknown as import("viem").PublicClient,
      sleep: clock(f.dependencies),
      now: f.dependencies.now!,
    });
    f.dependencies.tasks!.chain = { ...missingTasksChain, executeV2 };
    return {
      f,
      getOrder,
      view,
      submitted,
      pending,
      journalAction,
      post,
      createOrder,
      prepareV2,
      operationV2,
      sign,
      signTyped,
      send,
      hostedFailure,
    };
  }

  it.each(fundingFallbackCases)(
    "limits V1 funding fallback after %s with saved pool choice %s",
    async (code, saved) => {
      const { fetch, prepareV2 } = refusedFunding(code);
      const view = order();
      view.workOrder.terms =
        saved === undefined
          ? { shape: "task" }
          : {
              shape: "pool",
              pool: {
                budgetBaseUnits: "500000",
                rewardPerClaimBaseUnits: "100000",
                requireHuman: saved,
              },
            };
      const getOrder = vi
        .fn(async () => milestoneOrder({ amount: "1000000" }))
        .mockResolvedValueOnce(view);
      const { dependencies, home } = await fixture(
        true,
        fakeClient({ getOrder, prepareV2, signV2: vi.fn() }),
      );
      const chain = fakeChain({ executeV2: vi.fn() });
      dependencies.tasks!.chain = chain;
      const pending = createPendingTransactions(home);
      if (saved !== undefined)
        await pending.putPreparation(ID, POOL_HUMAN_CHECK, { inputs: saved, idempotencyKey: KEY });
      const result = await invoke(["fund", ID, "--yes"], dependencies);
      expect(fetch).toHaveBeenCalledOnce();
      expect(chain.executeV2).not.toHaveBeenCalled();
      if (saved === undefined) {
        expect(result.code).toBe(0);
        expect(chain.fund).toHaveBeenCalledOnce();
        return;
      }
      expect(result.code).toBe(1);
      expect(result.value).toMatchObject({ error: { code } });
      expect(getOrder).toHaveBeenCalledOnce();
      expect(chain.fund).not.toHaveBeenCalled();
      expect(await pending.preparation(ID, POOL_HUMAN_CHECK)).toMatchObject({ inputs: saved });
      expect(await readFile(join(home, "spend-ledger.json"), "utf8").catch(() => null)).toBeNull();
    },
  );

  it.each(["matching", "dropped", "reshaped"])(
    "checks --require-human against the order before signing and on recovery (%s)",
    async (scenario) => {
      const returned = scenario === "matching";
      const funding = poolPostFunding(scopeProposer, ID, undefined, true);
      if (!returned) {
        const view = await poolPostFunding(
          scopeProposer,
          ID,
          undefined,
          scenario === "reshaped",
        ).client.getOrder();
        if (scenario === "reshaped") view.workOrder.terms!.shape = "task";
        funding.client.getOrder.mockResolvedValue(view);
      }
      const f = await fixture(true, fakeClient(funding.client));
      f.dependencies.readStdin = async () => BRIEF;
      f.dependencies.tasks!.rpcFor = funding.rpcFor;
      f.dependencies.tasks!.chain = {
        ...missingTasksChain,
        executeV2: funding.executor(f.home, () => NOW),
      };
      const result = await invoke(
        [
          "post",
          "--title",
          "Record a proof",
          "--brief",
          "-",
          "--deadline",
          "48h",
          "--shape",
          "pool",
          "--reward-per-claim",
          "0.10",
          "--budget",
          "0.50",
          "--gate",
          "open",
          "--open-check",
          "vapi-id",
          "--require-human",
          "--fund",
          "--yes",
          "--no-wait",
        ],
        f.dependencies,
      );
      expect(funding.client.post.mock.calls[0]?.[0].pool?.requireHuman).toBe(true);
      expect(result.code, JSON.stringify(result.value)).toBe(returned ? 0 : 1);
      if (!returned)
        expect(result.value).toMatchObject({
          error: { code: "v2_plan_mismatch" },
          funding: { state: "refused" },
        });
      if (!returned) {
        f.dependencies.tasks!.chain.executeV2 = funding.executor(f.home, () => NOW);
        const retry = await invoke(["fund", ID, "--yes", "--no-wait"], f.dependencies);
        expect(retry.value).toMatchObject({ error: { code: "v2_plan_mismatch" } });
      }
      expect(funding.sign).toHaveBeenCalledTimes(returned ? 1 : 0);
      expect(funding.send).toHaveBeenCalledTimes(returned ? 1 : 0);
      expect(funding.signTyped).not.toHaveBeenCalled();
    },
  );

  it.each(postedCutoffCases)(
    "verifies a %s posted cutoff before funding",
    async (scenario, requested, returned) => {
      const funding = poolPostFunding(scopeProposer, ID, returned);
      const f = await fixture(true, fakeClient(funding.client));
      f.dependencies.readStdin = async () => BRIEF;
      f.dependencies.tasks!.rpcFor = funding.rpcFor;
      f.dependencies.tasks!.chain = {
        ...missingTasksChain,
        executeV2: funding.executor(f.home, () => NOW),
      };
      const args = [
        "post",
        "--title",
        "Record a proof",
        "--brief",
        "-",
        "--deadline",
        "48h",
        "--shape",
        "pool",
        "--reward-per-claim",
        "0.10",
        "--budget",
        "0.50",
        "--gate",
        "open",
        "--open-check",
        "vapi-id",
        "--verifier",
        "poster",
        "--fund",
        "--yes",
        "--no-wait",
        ...(requested === undefined ? [] : ["--claims-close", requested]),
      ];
      const result = await invoke(args, f.dependencies);
      expect(funding.client.post.mock.calls[0]?.[0]).toMatchObject(
        requested === undefined ? { shape: "pool" } : { claimsCloseAt: "2026-10-09T12:00:00.000Z" },
      );
      if (requested === undefined)
        expect(funding.client.post.mock.calls[0]?.[0]).not.toHaveProperty("claimsCloseAt");
      if (scenario === "matching") {
        expect(result.code, JSON.stringify(result.value)).toBe(0);
        expect(result.value).toMatchObject({
          ok: true,
          operation: { step: "v2-fund", state: "confirmed" },
        });
        expect(funding.sign).toHaveBeenCalledOnce();
        expect(funding.send).toHaveBeenCalledOnce();
      } else {
        expect(result.code, JSON.stringify(result.value)).toBe(1);
        expect(result.value).toMatchObject({
          ok: false,
          error: { code: "v2_plan_mismatch" },
          funding: { state: "refused" },
          next: { command: `vapi task show ${ID}` },
        });
        expect(funding.sign).not.toHaveBeenCalled();
        expect(funding.send).not.toHaveBeenCalled();
      }
      expect(funding.signTyped).not.toHaveBeenCalled();
    },
  );

  it.each([true, false])(
    "keeps post funding confirmed when the status refresh fails (JSON %s)",
    async (json) => {
      const { f, getOrder, view, submitted, operationV2, sign, signTyped, send } =
        await submittedPoolFunding();
      let confirmed = false;
      operationV2.mockReset().mockImplementation(async () => {
        confirmed = true;
        return { ...submitted, operation: { ...submitted.operation, state: "confirmed" } };
      });
      getOrder.mockImplementation(async () => {
        if (confirmed)
          throw new TasksClientError("http", "Order refresh unavailable", 503, "order_unavailable");
        return view;
      });
      const result = await invoke(poolPost, f.dependencies, json);
      expect(result.code).toBe(0);
      if (json) {
        expect(result.value).toMatchObject({
          ok: true,
          workOrder: { id: ID },
          operation: { id: submitted.operation.id, step: "v2-fund", state: "confirmed" },
          lifecycle: null,
          nextAction: null,
          statusRefreshed: false,
          funding: { ok: true, statusRefreshed: false },
        });
      } else {
        expect(result.stdout.slice(-2)).toEqual([
          "Hosted funding confirmed.",
          `The step is confirmed. Task status could not be read. Run vapi task show ${ID}.`,
        ]);
        expect(result.stdout.join("\n")).not.toContain("Next action");
      }
      expect(operationV2).toHaveBeenCalledOnce();
      expect(sign).not.toHaveBeenCalled();
      expect(signTyped).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    },
  );

  it("resumes a failed post's saved funding under its original key without creating another task or paying again", async () => {
    const {
      f,
      pending,
      journalAction,
      post,
      createOrder,
      prepareV2,
      operationV2,
      submitted,
      sign,
      signTyped,
      send,
      hostedFailure,
    } = await submittedPoolFunding();
    const failed = await invoke([...poolPost, "--no-wait"], f.dependencies, false);
    expect(failed.code).toBe(1);
    expect(await pending.preparation(ID, journalAction)).toMatchObject({ idempotencyKey: KEY });
    f.dependencies.tasks!.randomUUID = () => PROPOSAL_ID;
    const funded = await invoke(["fund", ID, "--yes", "--no-wait"], f.dependencies);
    expect(funded.code, JSON.stringify({ failed: failed.stdout, funded })).toBe(0);
    expect(funded.value).toMatchObject({
      ok: true,
      operation: { state: "confirmed", transactionHash: hash },
    });
    expect(post).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ fund: true }), {
      idempotencyKey: KEY,
    });
    expect(createOrder).not.toHaveBeenCalled();
    expect(prepareV2).not.toHaveBeenCalled();
    expect(operationV2.mock.calls.map(([id, mode, body]) => [id, mode, body])).toEqual(
      Array.from({ length: 2 }, () => [
        submitted.operation.id,
        "reconcile",
        { step: "v2-fund", transactionHash: hash },
      ]),
    );
    expect(sign).not.toHaveBeenCalled();
    expect(signTyped).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(failed.stdout.slice(-3)).toEqual([
      `Posted task ${ID}.`,
      `Funding did not complete: ${hostedFailure}`,
      `The task exists; do not post it again. Check vapi task show ${ID} first. Only if it is not funded, run vapi task fund ${ID}: it shows the amount before anything is signed.`,
    ]);
  });

  it("documents both pool wait modes in CLI help", () => {
    for (const help of [HELP, TASK_HELP]) {
      expect(help).toMatch(/vapi task pool-claims <id> \[--wait \[--timeout <duration>\]\]/u);
      expect(help).toMatch(
        /vapi task claim <id> --claimant <addr> \[--claim <claimId>\] \[--no-wait\] \[--timeout 120s\]/u,
      );
      expect(help).toContain(
        'For "not_started", use vapi task fund <id>. For "unknown", check vapi task show <id> first.',
      );
    }
  });

  it("reads a pool with vAPI ID terms and a claim's image proof through CLI transport", async () => {
    const { v2PoolVapiIdTerms, v2PoolLifecycle, v2PoolImageClaims } =
      await import("../../../../core/src/tasks/fixtures/tasks-v2.js");
    const { dependencies } = await fixture();
    delete dependencies.tasks!.client;
    dependencies.fetchImpl = vi.fn<typeof fetch>(async (input) =>
      new URL(String(input)).pathname.endsWith("/pool/claims")
        ? Response.json(v2PoolImageClaims)
        : Response.json({
            result: {
              structuredContent: {
                workOrder: { ...order().workOrder, terms: v2PoolVapiIdTerms },
                lifecycle: v2PoolLifecycle,
              },
            },
          }),
    );
    expect((await invoke(["show", ID], dependencies)).value).toMatchObject({
      workOrder: { terms: { pool: { openCheck: "vapi-id" } } },
    });
    expect((await invoke(["pool-claims", ID], dependencies)).value).toMatchObject(
      v2PoolImageClaims,
    );
  });
});

describe("vapi task claim without --claimant submits a pool claim", () => {
  const claimant = "0x3333333333333333333333333333333333333333";
  const modes =
    "Claim either pays a stored claim with --claimant <addr> [--claim <claimId>] [--no-wait] [--timeout 120s], or submits your own claim with --proof, --file, --note, --proof-json and --invite-code. The two do not mix.";
  function poolOrder(shape: "pool" | "bounty" = "pool") {
    const view = order();
    Object.assign(view.workOrder, {
      terms:
        shape === "pool"
          ? {
              shape,
              pool: { rewardPerClaimBaseUnits: "2000000", budgetBaseUnits: "20000000" },
            }
          : { shape },
    });
    return view;
  }
  async function claimFixture(shape: "pool" | "bounty" = "pool") {
    const f = await fixture(true, fakeClient({ getOrder: vi.fn(async () => poolOrder(shape)) }));
    const executeV2 = vi.fn();
    f.dependencies.tasks!.chain = { ...missingTasksChain, available: true, executeV2 };
    return { ...f, executeV2 };
  }

  it("signs a claim with proof and the invite code inside the signed payload", async () => {
    const f = await claimFixture();
    const path = join(f.home, "bird.txt");
    await writeFile(path, "robin");
    const result = await invoke(
      [
        "claim",
        ID,
        "--proof",
        "https://example.com/bird",
        "--file",
        path,
        "--note",
        "A robin.",
        "--invite-code",
        "abcdefgh",
      ],
      f.dependencies,
    );
    expect(result.code).toBe(0);
    expect(f.executeV2).not.toHaveBeenCalled();
    expect(f.client.submit).toHaveBeenCalledOnce();
    const [id, input, call] = vi.mocked(f.client.submit).mock.calls[0]!;
    expect(id).toBe(ID);
    expect(call).toEqual({ idempotencyKey: KEY });
    if (!("signedPayload" in input)) throw new Error("Expected a signed claim");
    expect(Object.keys(input).sort()).toEqual(["signature", "signedPayload"]);
    expect(input.signedPayload).toMatchObject({
      kind: "claim",
      inviteCode: "ABCDEFGH",
      workOrderId: ID,
      proof: [
        { preset: "link", value: "https://example.com/bird" },
        { preset: "file", value: "ab".repeat(32) },
        { preset: "text", value: "A robin." },
      ],
      milestones: [{ budget: { amountBaseUnits: "2000000" } }],
    });
    expect(
      await verifyMessage({
        address: input.signedPayload.providerAddress as `0x${string}`,
        signature: input.signature as `0x${string}`,
        message: canonicalJson(input.signedPayload),
      }),
    ).toBe(true);
    expect(result.value).toMatchObject({
      command: "task claim",
      wallet: "worker",
      proposal: { id: PROPOSAL_ID },
    });

    const human = await invoke(
      ["claim", ID, "--proof", "https://example.com/bird"],
      f.dependencies,
      false,
    );
    expect(human.code).toBe(0);
    expect(human.stdout).toContain(
      `Submitted a claim on pool ${ID}. The pool's verifier reviews it and pays an approved claim.`,
    );
  });

  it.each([undefined, "abcd1234-1234-4321-8123-123456789abc"])(
    "pays with --claimant and optional claim %s",
    async (claim) => {
      const f = await claimFixture();
      f.executeV2.mockResolvedValue({
        ok: true as const,
        money: v2TestMoney(),
        orderId: ID,
        operation: v2TestOperation(),
        lifecycle: { shape: "pool" as const, state: "Open" as const },
        nextAction: { action: "none" as const },
      });
      const result = await invoke(
        ["claim", ID, "--claimant", claimant, ...(claim ? ["--claim", claim] : []), "--no-wait"],
        f.dependencies,
      );
      expect(result.code).toBe(0);
      expect(f.executeV2).toHaveBeenCalledWith(
        expect.objectContaining({
          id: ID,
          write: { action: "pay-claim", claimant, ...(claim ? { claim } : {}) },
        }),
      );
      expect(f.client.submit).not.toHaveBeenCalled();
    },
  );

  it.each([
    [["--claim", ID, "--note", "hello"], modes],
    [["--claimant", claimant, "--proof", "https://example.com/bird"], modes],
    [["--claimant", claimant, "--invite-code", "ABCDEFGH"], modes],
    [["--claimant", claimant, "--note", "A robin."], modes],
    [["--proof", "https://example.com/bird", "--no-wait"], modes],
    [["--proof", "https://example.com/bird", "--timeout", "10s"], modes],
    [
      ["--invite-code", "ABCDEFGH"],
      `Claim needs proof: --proof, --file, --note or --proof-json. ${modes}`,
    ],
    [[], `Claim needs proof: --proof, --file, --note or --proof-json. ${modes}`],
  ])("refuses %j as a usage error before any request", async (args, message) => {
    const f = await claimFixture();
    const result = await invoke(["claim", ID, ...args], f.dependencies);
    expect(result.code).toBe(1);
    expect(result.value).toEqual({ ok: false, error: { code: "usage_error", message } });
    expect(f.client.getOrder).not.toHaveBeenCalled();
    expect(f.client.submit).not.toHaveBeenCalled();
    expect(f.executeV2).not.toHaveBeenCalled();
  });

  it("refuses mixing --proof-json with inline claim proof before any request", async () => {
    const f = await claimFixture();
    const path = join(f.home, "proof.json");
    const link = "https://example.com/bird";
    await writeFile(path, JSON.stringify([{ preset: "link", value: link }]));
    for (const [flag, value] of [
      ["--proof", link],
      ["--file", path],
      ["--note", "A robin."],
    ] as const) {
      const result = await invoke(["claim", ID, "--proof-json", path, flag, value], f.dependencies);
      expect(result.code).toBe(1);
      expect(result.value).toEqual({
        ok: false,
        error: {
          code: "usage_error",
          message: "Use --proof-json on its own or supply proof with --proof, --file and --note.",
        },
      });
    }
    expect(f.client.getOrder).not.toHaveBeenCalled();
    expect(f.client.uploadFile).not.toHaveBeenCalled();
    expect(f.client.submit).not.toHaveBeenCalled();
  });

  it("directs a worker with labeled proof requirements to --proof-json", async () => {
    const f = await claimFixture();
    const view = poolOrder();
    Object.assign(view.workOrder.terms!, {
      proofSpec: { items: [{ preset: "link", label: "Receipt" }] },
    });
    vi.mocked(f.client.getOrder).mockResolvedValue(view);
    const value = "https://example.com/bird";
    const result = await invoke(["claim", ID, "--proof", value], f.dependencies);
    expect(result.code).toBe(1);
    expect(result.value).toMatchObject({
      error: {
        code: "proof_requirements_not_met",
        message: expect.stringContaining("--proof-json"),
      },
    });
    expect(f.client.submit).not.toHaveBeenCalled();

    const path = join(f.home, "receipt.json");
    await writeFile(path, JSON.stringify([{ preset: "link", value, label: "Receipt" }]));
    expect((await invoke(["claim", ID, "--proof-json", path], f.dependencies)).code).toBe(0);
    expect(f.client.submit).toHaveBeenCalledOnce();
  });

  it("refuses a task that is not a pool in JSON before uploading or signing", async () => {
    const f = await claimFixture("bounty");
    const path = join(f.home, "bird.txt");
    await writeFile(path, "robin");
    const result = await invoke(["claim", ID, "--file", path], f.dependencies);
    expect(result.code).toBe(1);
    expect(result.value).toEqual({
      ok: false,
      error: {
        code: "not_a_pool",
        message: `Task ${ID} is not a reward pool, so it takes no claims. Nothing was signed or sent.`,
      },
    });
    expect(f.client.uploadFile).not.toHaveBeenCalled();
    expect(f.client.submit).not.toHaveBeenCalled();
  });

  it("reports a duplicate pool claim in JSON", async () => {
    const f = await claimFixture();
    vi.mocked(f.client.submit).mockRejectedValueOnce(
      new TasksClientError("http", "A pending or replayed proposal already exists", 409),
    );
    const result = await invoke(
      ["claim", ID, "--proof", "https://example.com/bird"],
      f.dependencies,
    );
    expect(result.code).toBe(1);
    expect(result.value).toEqual({
      ok: false,
      error: {
        code: "pool_claim_exists",
        message:
          "This account or payout wallet already has a claim in this pool. Nothing was submitted.",
      },
    });
  });
});

describe("pool access commands", () => {
  const mixedAddress = `0x${"AB".repeat(20)}` as const;
  const address = `0x${"ab".repeat(20)}` as const;
  const codes = ["ALPHA234", "BRAVO567"];
  const callerKey = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

  it("reads the allowlist as the selected account and returns JSON", async () => {
    const poolAllowlist = vi.fn(async () => ({ addresses: [address] }));
    const { dependencies } = await fixture(true, fakeClient({ poolAllowlist }));
    const result = await invoke(["pool-allowlist", ID, "--account", "worker"], dependencies);
    expect(result.code).toBe(0);
    expect(result.value).toEqual({
      command: "task pool-allowlist",
      wallet: "worker",
      addresses: [address],
    });
    expect(poolAllowlist).toHaveBeenCalledExactlyOnceWith(ID);
  });

  it.each(["--set", "path", "stdin"])("replaces the allowlist from %s", async (source) => {
    const replacePoolAllowlist = vi.fn(async () =>
      taskResponse<"replacePoolAllowlist">({ addresses: [address, ADDRESS] }),
    );
    const { home, dependencies } = await fixture(true, fakeClient({ replacePoolAllowlist }));
    const path = join(home, "allowlist.txt");
    const content = ` ${mixedAddress}\r\n\n ${ADDRESS}  \n${address}\n`;
    const readStdin = vi.fn(async () => content);
    dependencies.readStdin = readStdin;
    if (source === "path") await writeFile(path, content);

    const options =
      source === "--set"
        ? ["--set", `${mixedAddress}, ${ADDRESS},${address}`]
        : ["--file", source === "stdin" ? "-" : path];
    const result = await invoke(["pool-allowlist", ID, ...options], dependencies);
    expect(result.code).toBe(0);
    expect(result.value).toMatchObject({ addresses: [address, ADDRESS] });
    expect(replacePoolAllowlist).toHaveBeenCalledExactlyOnceWith(ID, {
      addresses: [address, ADDRESS],
    });
    expect(readStdin).toHaveBeenCalledTimes(source === "stdin" ? 1 : 0);
  });

  it("adds and removes addresses with a whole-list write", async () => {
    const poolAllowlist = vi.fn(async () =>
      taskResponse<"poolAllowlist">({ addresses: [mixedAddress, ADDRESS] }),
    );
    const replacePoolAllowlist = vi.fn(async () =>
      taskResponse<"replacePoolAllowlist">({ addresses: [ADDRESS, ESCROW] }),
    );
    const { dependencies } = await fixture(
      true,
      fakeClient({ poolAllowlist, replacePoolAllowlist }),
    );
    const result = await invoke(
      ["pool-allowlist", ID, "--add", ESCROW, "--remove", address],
      dependencies,
    );
    expect(result.code).toBe(0);
    expect(result.value).toMatchObject({
      addresses: [ADDRESS, ESCROW],
      added: [ESCROW],
      removed: [address],
    });
    expect(poolAllowlist).toHaveBeenCalledBefore(replacePoolAllowlist);
    expect(replacePoolAllowlist).toHaveBeenCalledExactlyOnceWith(ID, {
      addresses: [ADDRESS, ESCROW],
    });
  });

  it("can remove the last address", async () => {
    const poolAllowlist = vi.fn(async () => ({ addresses: [mixedAddress] }));
    const replacePoolAllowlist = vi.fn(async () => ({ addresses: [] }));
    const { dependencies } = await fixture(
      true,
      fakeClient({ poolAllowlist, replacePoolAllowlist }),
    );
    const result = await invoke(["pool-allowlist", ID, "--remove", address], dependencies);
    expect(result.code).toBe(0);
    expect(replacePoolAllowlist).toHaveBeenCalledExactlyOnceWith(ID, { addresses: [] });
  });

  it.each([
    ["--set", ADDRESS, "--file", "-"],
    ["--set", ADDRESS, "--add", ESCROW],
    ["--file", "-", "--remove", address],
    ["--add", mixedAddress, "--remove", address],
    ["--set", ""],
    ["--file", "-"],
  ])("refuses invalid allowlist options %j", async (...options) => {
    const poolAllowlist = vi.fn();
    const replacePoolAllowlist = vi.fn();
    const { dependencies } = await fixture(
      true,
      fakeClient({ poolAllowlist, replacePoolAllowlist }),
    );
    dependencies.readStdin = async () => " \n\n";
    const result = await invoke(["pool-allowlist", ID, ...options], dependencies);
    expect(result.code).toBe(1);
    expect(result.value).toMatchObject({ ok: false, error: { code: "usage_error" } });
    expect(poolAllowlist).not.toHaveBeenCalled();
    expect(replacePoolAllowlist).not.toHaveBeenCalled();
  });

  it("reports an invalid entry from a file without printing its value in either output mode", async () => {
    const replacePoolAllowlist = vi.fn();
    const { home, dependencies } = await fixture(true, fakeClient({ replacePoolAllowlist }));
    const path = join(home, "allowlist.txt");
    const rejected = `0x${"12".repeat(32)}`;
    await writeFile(path, `${address}\n\n${rejected}\n`);
    const args = ["pool-allowlist", ID, "--file", path];
    for (const json of [false, true]) {
      const result = await invoke(args, dependencies, json);
      expect(result.code).toBe(1);
      expect([...result.stdout, ...result.stderr].join("\n")).not.toContain(rejected);
      expect([...result.stdout, ...result.stderr].join("\n")).toContain(
        "Invalid allowlist address at entry 2. Expected 0x followed by 40 hex digits.",
      );
      if (json) expect(result.value).toMatchObject({ ok: false, error: { code: "usage_error" } });
    }
    expect(replacePoolAllowlist).not.toHaveBeenCalled();
  });

  it("clears the whole list only on explicit --clear", async () => {
    const poolAllowlist = vi.fn();
    const replacePoolAllowlist = vi.fn(async () => ({ addresses: [] }));
    const { dependencies } = await fixture(
      true,
      fakeClient({ poolAllowlist, replacePoolAllowlist }),
    );
    const result = await invoke(["pool-allowlist", ID, "--clear"], dependencies);
    expect(result.code).toBe(0);
    expect(result.value).toMatchObject({ addresses: [] });
    expect(poolAllowlist).not.toHaveBeenCalled();
    expect(replacePoolAllowlist).toHaveBeenCalledExactlyOnceWith(ID, { addresses: [] });
  });

  it.each(["--set", "--file", "--add", "--remove"])("refuses --clear with %s", async (option) => {
    const replacePoolAllowlist = vi.fn();
    const { dependencies } = await fixture(true, fakeClient({ replacePoolAllowlist }));
    const result = await invoke(["pool-allowlist", ID, "--clear", option, address], dependencies);
    expect(result.code).toBe(1);
    expect(result.value).toMatchObject({
      ok: false,
      error: {
        code: "usage_error",
        message: expect.stringContaining("--clear cannot be combined"),
      },
    });
    expect(replacePoolAllowlist).not.toHaveBeenCalled();
  });

  it.each(["path", "stdin"])(
    "refuses empty allowlist input from %s and points to --clear",
    async (source) => {
      const replacePoolAllowlist = vi.fn();
      const { home, dependencies } = await fixture(true, fakeClient({ replacePoolAllowlist }));
      const path = join(home, "empty.txt");
      if (source === "path") await writeFile(path, "");
      dependencies.readStdin = async () => "";
      const result = await invoke(
        ["pool-allowlist", ID, "--file", source === "path" ? path : "-"],
        dependencies,
      );
      expect(result.code).toBe(1);
      expect(result.value).toMatchObject({
        ok: false,
        error: { code: "usage_error", message: expect.stringContaining("Use --clear") },
      });
      expect(replacePoolAllowlist).not.toHaveBeenCalled();
    },
  );

  it("lists invites with metadata in JSON and prints one safe code per human line", async () => {
    const invites = [{ code: "ALPHA234\nforged line", remaining: 1 }];
    const poolInvites = vi.fn(async () => ({ invites }));
    const { dependencies } = await fixture(true, fakeClient({ poolInvites }));
    const json = await invoke(["pool-invites", ID], dependencies);
    const human = await invoke(["pool-invites", ID], dependencies, false);
    expect(json.code).toBe(0);
    expect(json.value).toEqual({ command: "task pool-invites", wallet: "worker", invites });
    expect(human.code).toBe(0);
    expect(human.stdout).toEqual(["ALPHA234\\nforged line"]);
    expect(human.stderr).toEqual([]);
  });

  it("creates invites with codes only on stdout and no audit entry", async () => {
    const createPoolInvites = vi.fn(async () => ({ codes }));
    const { home, dependencies } = await fixture(true, fakeClient({ createPoolInvites }));
    const auditPath = join(home, "audit.log");
    await writeFile(auditPath, "");
    const human = await invoke(["pool-invites", ID, "--create", "2"], dependencies, false);
    expect(human.code).toBe(0);
    expect(human.stdout).toEqual(codes);
    expect(human.stderr).toEqual([`Created 2 invite codes. Idempotency key ${KEY}.`]);
    expect(await readFile(auditPath, "utf8")).toBe("");
    expect(createPoolInvites).toHaveBeenCalledExactlyOnceWith(
      ID,
      { count: 2 },
      { idempotencyKey: KEY },
    );
  });

  it("returns created codes and the supplied key in JSON", async () => {
    const createPoolInvites = vi.fn(async () => ({ codes }));
    const { dependencies } = await fixture(true, fakeClient({ createPoolInvites }));
    const result = await invoke(
      ["pool-invites", ID, "--create", "2", "--idempotency-key", callerKey],
      dependencies,
    );
    expect(result.code).toBe(0);
    expect(result.value).toEqual({
      command: "task pool-invites",
      wallet: "worker",
      codes,
      idempotencyKey: callerKey,
    });
    expect(createPoolInvites).toHaveBeenCalledExactlyOnceWith(
      ID,
      { count: 2 },
      { idempotencyKey: callerKey },
    );
  });

  it.each([
    ["--idempotency-key", KEY],
    ["--create", "2", "--idempotency-key", "key"],
    ["--create", "0"],
    ["--create", "5001"],
    ["--create", "1.5"],
  ])("refuses invalid invite options %j", async (...options) => {
    const createPoolInvites = vi.fn();
    const { dependencies } = await fixture(true, fakeClient({ createPoolInvites }));
    const result = await invoke(["pool-invites", ID, ...options], dependencies);
    expect(result.code).toBe(1);
    expect(result.value).toMatchObject({ ok: false, error: { code: "usage_error" } });
    expect(createPoolInvites).not.toHaveBeenCalled();
  });

  it("reports pool_not_found with both explanations in the JSON error envelope", async () => {
    const poolAllowlist = vi.fn(async () => {
      throw new TasksClientError("http", "Not found", 404, "pool_not_found");
    });
    const { dependencies } = await fixture(true, fakeClient({ poolAllowlist }));
    const result = await invoke(["pool-allowlist", ID], dependencies);
    expect(result.code).toBe(1);
    expect(result.value).toEqual({
      ok: false,
      error: {
        code: "pool_not_found",
        message: expect.stringMatching(
          /found for this wallet.*An agent link cannot manage.*owner's own sign-in or the website/u,
        ),
      },
    });
  });

  it("prints the same invite replay command after a hosted chain_unavailable", async () => {
    const { dependencies } = await fixture();
    delete dependencies.tasks!.client;
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({ error: { code: "chain_unavailable" } }, { status: 503 }),
    );
    dependencies.fetchImpl = fetch;
    const args = ["pool-invites", ID, "--create", "2", "--account", "worker"];
    const command = `vapi task ${args.join(" ")} --idempotency-key ${KEY}`;
    const result = await invoke(args, dependencies);
    expect(result.value).toMatchObject({
      ok: false,
      error: { code: "chain_unavailable" },
      idempotencyKey: KEY,
      retryCommand: `${command} --json`,
    });
    expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get("Idempotency-Key")).toBe(KEY);
    expect((await invoke(args, dependencies, false)).stderr.join("\n")).toContain(command);
  });

  it("reports lost invite responses with an exact replay command and without codes", async () => {
    const createPoolInvites = vi
      .fn<NonNullable<TasksClient["createPoolInvites"]>>()
      .mockRejectedValueOnce(new TasksClientError("http", codes[0]!, 502))
      .mockRejectedValueOnce(new TasksClientError("invalid_response", codes[0]!, 200))
      .mockResolvedValueOnce({ codes });
    const { dependencies } = await fixture(true, fakeClient({ createPoolInvites }));
    const args = ["pool-invites", ID, "--create", "2", "--account", "worker"];
    const command = `vapi task ${args.join(" ")} --idempotency-key ${KEY}`;
    const human = await invoke(args, dependencies, false);
    expect(human.code).toBe(1);
    expect(human.stdout).toEqual([]);
    expect(human.stderr.join()).toContain(command);
    expect(human.stderr.join()).not.toContain(codes[0]);

    const json = await invoke(args, dependencies);
    expect(json.code).toBe(1);
    expect(json.value).toMatchObject({
      ok: false,
      idempotencyKey: KEY,
      retryCommand: `${command} --json`,
      error: { code: "invalid_response", message: expect.stringContaining(`${command} --json`) },
    });
    expect(json.stdout.join()).not.toContain(codes[0]);

    const replay = (json.value?.retryCommand as string).split(" ").slice(2);
    const result = await invoke(
      replay.filter((argument) => argument !== "--json"),
      dependencies,
    );
    expect(result.code).toBe(0);
    expect(result.value).toMatchObject({ codes, idempotencyKey: KEY });
    expect(createPoolInvites.mock.calls).toEqual(
      Array.from({ length: 3 }, () => [ID, { count: 2 }, { idempotencyKey: KEY }]),
    );
  });
});

describe("task share cards and visibility", () => {
  const share = {
    text: "Just paid 5 USDC.\nSecond line",
    imageUrl: "https://tasks.example/receipts/demo/og.png",
    receiptUrl: "https://tasks.example/receipts/demo",
    role: "poster" as const,
  };
  const shareVariants = { worker: { ...share, role: "worker" as const }, poster: share };

  it.each([
    { source: "absent", wait: false },
    { source: "release", wait: false },
    { source: "index", wait: true },
  ])(
    "prints release output and appends a card only when present ($source)",
    async ({ source, wait }) => {
      const released = chainResult("released");
      const fields = { share, shareVariants };
      const releaseFields =
        source === "index"
          ? { share: { ...share, text: "Earlier release response." } }
          : source === "release"
            ? fields
            : {};
      const chain = fakeChain({
        release: vi.fn(async () => ({
          ...released,
          milestone: { ...released.milestone, ...releaseFields },
        })),
      });
      const getOrder = vi.fn(async () => {
        const view = milestoneOrder();
        if (source === "index" && vi.mocked(chain.release).mock.calls.length) {
          Object.assign(view.workOrder.milestones[0]!, fields, {
            state: "released",
            escrowState: "resolved",
            resolution: "release",
          });
        }
        return view;
      });
      const { dependencies, store } = await fixture(true, fakeClient({ getOrder }));
      dependencies.tasks!.chain = chain;
      const args = ["release", ID, ...(wait ? ["--timeout", "9s"] : ["--no-wait"])];
      const human = await invoke(args, dependencies, false);
      const reads = getOrder.mock.calls.length;
      expect(human.code).toBe(0);
      expect(human.stderr).toEqual([]);
      expect(human.stdout).toEqual([
        "$100.00 gross · $5.00 fee · $95.00 net",
        "Policy: explicit user instruction.",
        ...(wait ? ["confirmed on chain, waiting for vAPI to index…"] : []),
        `Wallet: worker (${(await store.list())[0]?.address})`,
        "funds released",
        ...(source === "absent"
          ? []
          : [String.raw`Just paid 5 USDC.\nSecond line`, share.receiptUrl]),
      ]);
      vi.mocked(chain.release).mockClear();
      getOrder.mockClear();
      const json = await invoke(args, dependencies);
      expect(json.code).toBe(0);
      expect(json.stderr).toEqual([]);
      expect(getOrder).toHaveBeenCalledTimes(reads);
      expect(reads).toBe(wait ? 2 : 1);
      if (source === "absent") {
        const { gross, fee, net, feeBp } = v2TestMoney();
        const money = { gross, fee, net, feeBp, line: "$100.00 gross · $5.00 fee · $95.00 net" };
        expect(json.stdout).toEqual([
          JSON.stringify({
            command: "task release",
            wallet: "worker",
            money,
            result: released,
            wait: null,
          }),
        ]);
      } else {
        expect(json.value).toMatchObject(fields);
      }
    },
  );

  it.each([undefined, false] as const)(
    "prints a V2 release card without reading again (statusRefreshed %s)",
    async (statusRefreshed) => {
      const view = order();
      view.workOrder.terms = {
        shape: "task",
        milestones: [
          {
            index: 1,
            amountBaseUnits: "100000000",
            acceptance: "A useful delivery",
            deadlineAt: "2026-10-15T12:00:00.000Z",
          },
        ],
      };
      const operation = v2TestOperation();
      const getOrder = vi.fn(async () => view);
      const { dependencies } = await fixture(
        true,
        fakeClient({
          getOrder,
          prepareV2: vi.fn(async () => ({ orderId: ID, operation })),
        }),
      );
      dependencies.tasks!.chain = fakeChain({
        executeV2: vi.fn(async () => ({
          ok: true as const,
          orderId: ID,
          operation,
          money: v2TestMoney(),
          lifecycle: null,
          nextAction: null,
          share,
          shareVariants,
          ...(statusRefreshed === false ? { statusRefreshed } : {}),
        })),
      });
      const human = await invoke(["release", ID], dependencies, false);
      expect(human.code).toBe(0);
      const lines = [
        `Hosted confirmed for task ${ID}.`,
        String.raw`Just paid 5 USDC.\nSecond line`,
        share.receiptUrl,
        ...(statusRefreshed === false
          ? [`The step is confirmed. Task status could not be read. Run vapi task show ${ID}.`]
          : []),
      ];
      expect(human.stdout.slice(-lines.length)).toEqual(lines);
      expect(human.stdout.join("\n")).not.toContain("Next action");
      expect(getOrder).toHaveBeenCalledTimes(2);
      const json = await invoke(["release", ID], dependencies);
      expect(json.code).toBe(0);
      expect(json.value).toMatchObject({ share, shareVariants });
      if (statusRefreshed === false) expect(json.value).toHaveProperty("statusRefreshed", false);
      else expect(json.value).not.toHaveProperty("statusRefreshed");
      expect(getOrder).toHaveBeenCalledTimes(4);
    },
  );

  it("prints a card once when the lifecycle keys the milestone by escrow index", async () => {
    const settled = milestoneOrder({ milestoneState: "released", resolution: "release" });
    const milestone = settled.workOrder.milestones[0]!;
    // The order's second milestone, listed first: matching must use `i`, not the position.
    Object.assign(milestone, { share, shareVariants, ordinal: 2 });
    // A funded task's lifecycle comes from chain state: escrow index `i`, no milestone id.
    const lifecycle = {
      shape: "task" as const,
      state: "Settled" as const,
      milestones: [
        {
          i: milestone.ordinal - 1,
          status: "released" as const,
          amountBaseUnits: "5000000",
          share,
        },
      ],
    };
    const { dependencies } = await fixture(
      true,
      fakeClient({ show: async () => ({ ...settled, lifecycle }) }),
    );
    const human = await invoke(["show", ID], dependencies, false);
    expect(human.code).toBe(0);
    expect(human.stdout.filter((line) => line === share.receiptUrl)).toHaveLength(1);
  });

  it("shows cards only for resolved milestones and keeps nested JSON", async () => {
    const settled = milestoneOrder({ milestoneState: "released", resolution: "release" });
    const milestone = settled.workOrder.milestones[0]!;
    Object.assign(milestone, { share, shareVariants });
    settled.workOrder.milestones.push({
      ...milestone,
      id: KEY,
      state: "delivered",
      share: { ...share, text: "Still awaiting release" },
    });
    const { dependencies } = await fixture(true, fakeClient({ show: async () => settled }));
    const human = await invoke(["show", ID], dependencies, false);
    expect(human.stdout.slice(-2)).toEqual([
      String.raw`Just paid 5 USDC.\nSecond line`,
      share.receiptUrl,
    ]);
    expect(human.stdout).not.toContain("Still awaiting release");
    expect((await invoke(["show", ID], dependencies)).value).toMatchObject({
      workOrder: { milestones: [{ share, shareVariants }, expect.any(Object)] },
    });
  });

  it.each(["public card", "public split milestone", "private split milestone"] as const)(
    "shows an existing share card from a %s",
    async (source) => {
      const lifecycle = {
        shape: "task" as const,
        state: "Settled" as const,
        milestones: [
          { id: PROPOSAL_ID, status: "split" as const, amountBaseUnits: "5000000", share },
        ],
      };
      const publicView = publicTaskDetailSchema.parse({
        ...card("paid"),
        ...(source === "public card"
          ? { share: { ...share, extra: { private: "metadata" } } }
          : { lifecycle }),
      });
      const signedIn = source === "private split milestone";
      const { dependencies } = await fixture(
        signedIn,
        fakeClient({
          publicTask: async () => publicView,
          show: async () => ({ ...order(), lifecycle }),
        }),
      );
      const result = await invoke(["show", ID], dependencies, false);
      expect(result.code).toBe(0);
      expect(result.stdout.slice(-2)).toEqual([
        "Just paid 5 USDC.\\nSecond line",
        share.receiptUrl,
      ]);
      if (source === "public card") expect(publicView.share).toEqual(share);
    },
  );

  it("sets public or private share visibility and reports the server result", async () => {
    const setShare = vi.fn<NonNullable<TasksClient["setShare"]>>(async (_id, setting) => ({
      share: { public: !setting.public },
    }));
    const { dependencies } = await fixture(true, fakeClient({ setShare }));
    const human = await invoke(
      ["share", ID, "--private", "--account", "worker"],
      dependencies,
      false,
    );
    expect(human.code).toBe(0);
    expect(human.stdout.at(-1)).toBe("The task's share is now public.");
    const json = await invoke(["share", ID, "--public"], dependencies);
    expect(json.code).toBe(0);
    expect(json.value).toEqual({
      command: "task share",
      wallet: "worker",
      share: { public: false },
    });
    expect(setShare.mock.calls).toEqual([
      [ID, { public: false }],
      [ID, { public: true }],
    ]);
  });

  it.each([{ flags: [] }, { flags: ["--public", "--private"] }])(
    "rejects invalid share flags before creating a context ($flags)",
    async ({ flags }) => {
      const client = vi.fn(() => fakeClient());
      const { dependencies } = await fixture();
      dependencies.tasks!.client = client;
      const result = await invoke(["share", ID, ...flags], dependencies);
      expect(result.code).toBe(1);
      expect(result.value).toEqual({
        ok: false,
        error: {
          code: "usage_error",
          message: "task share requires exactly one of --public or --private.",
        },
      });
      expect(client).not.toHaveBeenCalled();
      expect(dependencies.fetchImpl).not.toHaveBeenCalled();
    },
  );

  it.each([
    {
      response: () => new Response("Task not found", { status: 404 }),
      error: {
        code: "task_not_found",
        message:
          "The task was not found for this wallet. An agent link cannot change a task's share setting yet. Use the owner's own sign-in or the website.",
      },
    },
    {
      response: () =>
        Response.json({ code: "share_on_child_order", parentOrderId: KEY }, { status: 409 }),
      error: {
        code: "share_on_child_order",
        message: `The share setting lives on the parent order ${KEY}. Run vapi task share ${KEY} --private.`,
        parentOrderId: KEY,
      },
    },
  ])("returns $error.code as a JSON error", async ({ response, error }) => {
    const client = createTasksClient({
      baseUrl: "https://tasks.example",
      fetch: async () => response(),
    });
    const { dependencies } = await fixture(true, client);
    const result = await invoke(["share", ID, "--private"], dependencies);
    expect(result.code).toBe(1);
    const { code, message } = error;
    expect(result.value).toEqual({
      ok: false,
      error: { code, message },
      ...("parentOrderId" in error ? { parentOrderId: error.parentOrderId } : {}),
    });
  });
});

describe("task hire", () => {
  const args = ["hire", ID, "--package", "starter", "--brief", "-", "--idempotency-key", KEY];
  it("saves an agent draft, prints the review link and never funds", async () => {
    const { dependencies } = await fixture();
    dependencies.readStdin = async () => BRIEF;
    dependencies.tasks!.client = createTasksClient;
    const url = "https://api.vapinetwork.ai/orders/" + PROPOSAL_ID;
    dependencies.fetchImpl = vi.fn(async () =>
      Response.json({ error: { code: "draft_saved" }, draftId: PROPOSAL_ID, url }, { status: 409 }),
    );
    const result = await invoke(args, dependencies);
    expect(result.code).toBe(0);
    expect(result.value).toMatchObject({
      command: "task hire",
      action: "draft_saved",
      draftId: PROPOSAL_ID,
      url,
      idempotencyKey: KEY,
      movesMoney: false,
    });
    expect((await invoke(args, dependencies, false)).stdout.join("\n")).toContain(url);
    expect(dependencies.fetchImpl).toHaveBeenCalledTimes(2);
  });
  it("shows the invited order for review without starting a funding operation", async () => {
    const { dependencies } = await fixture();
    dependencies.readStdin = async () => BRIEF;
    dependencies.tasks!.client = createTasksClient;
    dependencies.fetchImpl = vi.fn(async () =>
      Response.json({ workOrder: { ...order().workOrder, invitedProviderAddress: ESCROW } }),
    );
    const result = await invoke(args, dependencies);
    expect(result.value).toMatchObject({
      action: "created",
      workOrder: { id: ID, invitedProviderAddress: ESCROW },
      movesMoney: false,
    });
    expect(dependencies.fetchImpl).toHaveBeenCalledOnce();
  });
  it("keeps the replay key when a response is lost", async () => {
    const { dependencies } = await fixture();
    dependencies.readStdin = async () => BRIEF;
    dependencies.tasks!.client = createTasksClient;
    dependencies.fetchImpl = vi.fn(async () => {
      throw new Error("offline");
    });
    const result = await invoke(args.slice(0, -2), dependencies);
    expect(result.code).toBe(1);
    expect(JSON.stringify(result.value)).toContain(KEY);
    expect(dependencies.fetchImpl).toHaveBeenCalledOnce();
  });
  it("rejects --fund even when signed in, before reading the brief", async () => {
    const { dependencies } = await fixture();
    dependencies.readStdin = vi.fn(async () => BRIEF);
    const result = await invoke([...args, "--fund"], dependencies);
    expect(result.code).toBe(1);
    expect(result.value).toMatchObject({
      ok: false,
      error: { code: "usage_error", message: "Unknown option --fund." },
    });
    expect(dependencies.readStdin).not.toHaveBeenCalled();
  });

  it("rejects unsigned use before reading the brief", async () => {
    const { dependencies } = await fixture(false);
    dependencies.readStdin = vi.fn(async () => BRIEF);
    expect((await invoke(args, dependencies)).code).not.toBe(0);
    expect(dependencies.readStdin).not.toHaveBeenCalled();
  });
});
