import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  encodeFunctionData,
  decodeFunctionData,
  keccak256,
  parseAbi,
  type Abi,
  type Hex,
  type PublicClient,
  getAddress,
  parseTransaction,
  toHex,
  zeroAddress,
  zeroHash,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { createTasksClient, TasksClientError, type TasksClient } from "./client.js";
import type { GetOrderResponse } from "./types.js";
import {
  escrowFactoryV2Abi,
  escrowV2Abi,
  bountyEscrowV2Abi,
  bountyPoolV1Abi,
  bountyPoolFactoryV1Abi,
  reviewerRegistryV2Abi,
} from "./v2-abi.js";
import { acceptedV2TermsHash } from "./v2-plan-guard.js";
import { createTasksChain, type TasksChainOptions } from "./chain.js";
import { createPendingTransactions } from "./pending-transactions.js";
import { taskPostFundingRecovery } from "./post-options.js";
import {
  createTaskV2Executor,
  commitBountyEntryTask,
  withdrawBountyCommitmentTask,
  executeTaskV2,
  recoverTaskV2,
  taskUsesV2,
  type TaskV2ExecutionInput,
} from "./v2-execution.js";
import {
  taskV2ActionSchema,
  taskV2OperationResponseSchema,
  taskV2PreparedSchema,
  taskV2RecoverySchema,
  taskV2AbandonSchema,
  type TaskV2OperationResponse,
  type TaskV2Action,
} from "./v2-write.js";
import {
  v2WritePrepared,
  v2WriteConfirmed,
  v2WriteScanning,
  v2WriteSubmitted,
  V2_WRITE_ORDER,
  V2_WRITE_OPERATION,
} from "./fixtures/tasks-v2-writes.js";
import { publicTaskV2Operation } from "./v2-public.js";
import { TRUSTED_TASKS_V2_DEPLOYMENTS, type TasksV2Deployment } from "./v2-trust.js";
import { canonicalJson } from "./canonical-json.js";
import { bountySubmissionHash, signedBountyEntry } from "./bounty-submission-hash.js";
import { prepareTransactionRequest } from "viem/actions";
import { missingTasksChain } from "./chain-port.js";
import { readSpendLedger, reserveSpend } from "../pay/spend-policy.js";
import type { WalletName } from "../wallet/wallet-name.js";

vi.mock("viem/actions", () => ({
  prepareTransactionRequest: vi.fn(async (_rpc, request) => ({
    ...request,
    type: "eip1559",
    gas: 100000n,
    maxFeePerGas: 10n,
    maxPriorityFeePerGas: 1n,
  })),
}));
const homes: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(homes.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});
const account = privateKeyToAccount(`0x${"77".repeat(32)}`);
const USDC = `0x${"44".repeat(20)}` as const;
const FACTORY = `0x${"55".repeat(20)}` as const;
const POOL_FACTORY = `0x${"66".repeat(20)}` as const;
const IMPLEMENTATION = `0x${"67".repeat(20)}` as const;
const selectedClaim = "abcd1234-1234-4321-8123-123456789abc";
const WORKER = `0x${"88".repeat(20)}` as const;
const RESOLVER = `0x${"99".repeat(20)}` as const;
const NOW_SECONDS = BigInt(Date.parse("2026-10-26T12:00:00Z") / 1000);
const DEADLINE = "2026-10-28T12:00:00.000Z";
const PIN = {
  escrowFactoryV2: FACTORY,
  disputeResolverV3: RESOLVER,
  bountyPoolFactoryV1: POOL_FACTORY,
  usdc: USDC,
  usdcName: "USD Coin",
  usdcVersion: "2",
  offerTtlSeconds: 86400,
};
const state = {
  escrow: v2WritePrepared.operation.plan.to,
  feeBp: 500,
  totalBaseUnits: "100000000",
  paidBaseUnits: "0",
  refundedBaseUnits: "0",
  milestones: [
    { amountBaseUnits: "100000000", status: "submitted", dispute: undefined as unknown },
  ],
};
const statuses = ["pending", "submitted", "released", "refunded", "disputed", "split"];
/** IEscrowV2.Terms fields; the fixture answers terms() from one pseudo read per field. */
const TERM_FIELDS = [
  "shape",
  "poster",
  "worker",
  "termsHash",
  "offerTtl",
  "reviewWindow",
  "choiceWindow",
  "bountyDeadline",
  "objectionWindow",
  "workerBondBp",
  "feeBp",
  "winners",
  "rewardPerWinner",
] as const;
function fullView() {
  return {
    workOrder: {
      id: V2_WRITE_ORDER,
      clientAddress: account.address,
      title: "Deliver useful proof",
      description: "Deliver the requested proof for this task.",
      market: { budget: { network: "eip155:84532", amountBaseUnits: "100000000" } },
      terms: {
        shape: "task",
        milestones: [
          {
            index: 1,
            amountBaseUnits: "100000000",
            acceptance: "A useful proof",
            deadlineAt: DEADLINE,
          },
        ],
      },
      v2State: { ...state, milestones: state.milestones.map((m) => ({ ...m })) },
    },
    lifecycle: { shape: "task", state: "Active" },
    nextAction: { action: "none" },
  };
}
/** vapi-app v2TermsFromOrder for the fixture order: the exact EscrowFactoryV2 creation inputs. */
function creationArgs(view = fullView(), pin: TasksV2Deployment = PIN, feeBp = 500) {
  return [
    {
      shape: 0,
      poster: account.address,
      worker: zeroAddress,
      termsHash: acceptedV2TermsHash(
        view as unknown as import("./types.js").GetOrderResponse,
        pin,
        604800n,
      ),
      offerTtl: BigInt(pin.offerTtlSeconds ?? 604800),
      reviewWindow: 604800n,
      choiceWindow: 0n,
      bountyDeadline: 0n,
      objectionWindow: 604800n,
      workerBondBp: 0,
      feeBp,
      winners: 0,
      rewardPerWinner: 0n,
    },
    [
      {
        amount: 100000000n,
        deadline: BigInt(Date.parse(DEADLINE) / 1000),
        status: 0,
        deliveryHash: zeroHash,
      },
    ],
    keccak256(toHex(V2_WRITE_ORDER)),
  ] as const;
}
const CREATE_DATA = () =>
  encodeFunctionData({
    abi: escrowFactoryV2Abi,
    functionName: "createEscrow",
    args: creationArgs(),
  });
const FUND_DATA = () => encodeFunctionData({ abi: escrowV2Abi, functionName: "fund" });
const HASH_EVIDENCE = (s: string) => keccak256(toHex(JSON.stringify(s)));
type PlannedResponse = TaskV2OperationResponse & {
  operation: { plan: NonNullable<TaskV2OperationResponse["operation"]["plan"]> };
};
/**
 * What the hosted journal really returns: the plan only for a prepared, validated step. A
 * submitted or confirmed operation, and an unfinished recovery scan, carry `plan: null`. Every
 * mocked answer passes through this.
 */
function asHosted<T>(value: T): T {
  if (!value || typeof value !== "object" || !("operation" in value)) return value;
  const operation = (value as { operation: unknown }).operation;
  if (!operation || typeof operation !== "object" || !("state" in operation)) return value;
  const scanning = "scanComplete" in value && value.scanComplete === false;
  return operation.state !== "prepared" || scanning
    ? { ...value, operation: { ...operation, plan: null } }
    : value;
}
async function fixture(step: TaskV2OperationResponse["operation"]["step"] = "v2-approve") {
  const home = await mkdtemp(join(tmpdir(), "vapi-v2-write-"));
  homes.push(home);
  const view = fullView();
  const data =
    step === "v2-fund"
      ? FUND_DATA()
      : step === "v2-raise-dispute"
        ? encodeFunctionData({
            abi: escrowV2Abi,
            functionName: "raiseDispute",
            args: [0, HASH_EVIDENCE("Proof text")],
          })
        : encodeFunctionData({ abi: escrowV2Abi, functionName: "approveMilestone", args: [0] });
  const prepared = taskV2OperationResponseSchema.parse({
    ...v2WritePrepared,
    operation: {
      ...v2WritePrepared.operation,
      expectedActor: account.address,
      step,
      plan: {
        ...v2WritePrepared.operation.plan,
        from: account.address,
        step,
        data,
        to: v2WritePrepared.operation.plan.to,
      },
    },
  }) as PlannedResponse;
  const sign = vi.spyOn(account, "signTransaction");
  const typedSign = vi.spyOn(account, "signTypedData");
  type Read = { functionName: string; args?: readonly unknown[]; address?: string };
  const rpc = {
    getChainId: vi.fn(async () => 84532),
    getTransactionCount: vi.fn(async () => 0),
    sendRawTransaction: vi.fn(async ({ serializedTransaction }: { serializedTransaction: Hex }) =>
      keccak256(serializedTransaction),
    ),
    waitForTransactionReceipt: vi.fn(async () => ({ status: "success" })),
    getBlockNumber: vi.fn(async () => 123n),
    getBlock: vi.fn(
      async (_block?: {
        blockNumber?: bigint;
        blockTag?: string;
      }): Promise<{ timestamp: bigint; number?: bigint; hash?: Hex }> => ({
        timestamp: NOW_SECONDS,
      }),
    ),
    readContract: vi.fn(async (call: Read): Promise<unknown> => {
      const pool = view.workOrder.terms.shape === "pool";
      switch (call.functionName) {
        case "isEscrow":
        case "isPool":
          return true;
        case "paymentToken":
        case "USDC":
          return USDC;
        case "FACTORY":
          return pool ? POOL_FACTORY : FACTORY;
        case "implementation":
          return IMPLEMENTATION;
        case "name":
          return "USD Coin";
        case "version":
          return "2";
        case "terms": {
          // Each field is its own pseudo read so a test can override one of them.
          const terms: Record<string, unknown> = {};
          for (const field of TERM_FIELDS)
            terms[field] = await rpc.readContract({ ...call, functionName: `terms.${field}` });
          return terms;
        }
        case "terms.poster":
        case "poster":
          return account.address;
        case "terms.worker":
          return WORKER;
        case "terms.shape":
        case "terms.winners":
        case "terms.workerBondBp":
          return 0;
        case "terms.rewardPerWinner":
        case "terms.choiceWindow":
        case "terms.bountyDeadline":
          return 0n;
        case "terms.offerTtl":
          return 86400n;
        case "terms.reviewWindow":
        case "terms.objectionWindow":
          return 604800n;
        case "terms.feeBp":
        case "feeBp":
          return 500;
        case "terms.termsHash":
        case "termsHash":
          return acceptedV2TermsHash(
            view as unknown as import("./types.js").GetOrderResponse,
            PIN,
            pool ? 0n : 604800n,
          );
        case "totalPrincipal":
        case "budget":
          return BigInt(view.workOrder.v2State.totalBaseUnits);
        case "milestoneCount":
          return view.workOrder.v2State.milestones.length;
        case "milestone": {
          const m = view.workOrder.v2State.milestones[Number(call.args![0])]!;
          return {
            amount: BigInt(m.amountBaseUnits),
            deadline: BigInt(Date.parse(DEADLINE) / 1000),
            status: statuses.indexOf(m.status),
            deliveryHash: zeroHash,
          };
        }
        case "MIN_WORK_TIME":
          return 3600n;
        case "balanceOf":
          return 1_000_000_000_000n;
        case "disputeRounds":
          return 1;
        case "registry":
          return USDC;
        case "consentNonces":
          return 0n;
        case "disputeFee":
          return 20000000n;
        case "DISPUTE_RESOLVER":
          return RESOLVER;
        case "caseData":
          return {
            state: 1,
            raisedBy: WORKER,
            evidenceDeadline: NOW_SECONDS - 1n,
            commitDeadline: 0n,
            revealDeadline: 0n,
            drawBlock: 100n,
            rearms: 0,
          };
        case "submissionCommitment":
          return [`0x${"5e".repeat(32)}`, NOW_SECONDS - 10n, true];
        case "predictEscrow":
        case "predictBountyEscrow":
        case "predictPool":
          return state.escrow;
        default:
          throw new Error(`Unexpected RPC read ${call.functionName}`);
      }
    }),
  };
  const client = {
    prepareV2: vi.fn<NonNullable<TasksClient["prepareV2"]>>(async () => prepared),
    signV2: vi.fn(),
    confirmV2Signature: vi.fn(),
    operationV2: vi.fn(
      async (_id: string, mode: string, body: { transactionHash?: string }): Promise<unknown> =>
        mode === "recover"
          ? { ...prepared, recovered: false, scanComplete: true }
          : {
              ...prepared,
              operation: {
                ...prepared.operation,
                state: mode === "transaction" ? "submitted" : "confirmed",
                transactionHash: body.transactionHash,
              },
            },
    ),
    getOrder: vi.fn(async () => view),
    deployment: vi.fn(async () => ({
      configured: true,
      chainId: 84532,
      network: "eip155:84532",
      usdc: USDC,
      feeBp: 500,
    })),
  };
  const pending = createPendingTransactions(home);
  const sleep = vi.fn(async () => {});
  const notice = vi.fn();
  const hosted = new Proxy(client, {
    get(mock, name, receiver) {
      const value = Reflect.get(mock, name, receiver) as unknown;
      return name === "operationV2" || name === "confirmV2Signature"
        ? async (...args: unknown[]) =>
            asHosted(await (value as (...a: unknown[]) => Promise<unknown>)(...args))
        : value;
    },
  });
  const options: TasksChainOptions = {
    client: hosted as unknown as TasksClient,
    account,
    pending,
    rpcFor: () => rpc as unknown as PublicClient,
    sleep,
    env: {},
    trustedV2Deployments: { 84532: PIN },
    onV2UntrustedOverride: notice,
    now: () => new Date("2026-10-26T12:00:00Z"),
  };
  const execute = createTaskV2Executor(options);
  const input: TaskV2ExecutionInput = {
    id: V2_WRITE_ORDER,
    write: { action: "approve", i: 0 },
    policy: { maxPerTaskUsd: 200, approveAboveUsd: 200 },
    caps: { perCallAtomic: "1", perDayAtomic: "200000000" },
    wallet: "worker" as WalletName,
    ledgerPath: join(home, "spend-ledger.json"),
  };
  return {
    execute,
    input,
    client,
    rpc,
    pending,
    home,
    prepared,
    sign,
    typedSign,
    sleep,
    view,
    options,
    notice,
  };
}

/**
 * The hosted fresh-funding sequence (vapi-app funding preparation): createEscrow on the
 * pinned factory, then approve the clone, then fund() on the clone. The clone is unregistered
 * until the creation transaction confirms.
 */
function freshFunding(
  f: Awaited<ReturnType<typeof fixture>>,
  createData = CREATE_DATA(),
  pin: Pick<TasksV2Deployment, "escrowFactoryV2" | "usdc"> = PIN,
) {
  f.prepared.operation.step = "v2-create-escrow";
  f.prepared.operation.plan.step = "v2-create-escrow";
  f.prepared.operation.plan.to = pin.escrowFactoryV2.toLowerCase() as Hex;
  f.prepared.operation.plan.data = createData;
  let registered = false;
  const registrations: boolean[] = [];
  const original = f.rpc.readContract.getMockImplementation()!;
  f.rpc.readContract.mockImplementation(async (call) => {
    if (call.functionName === "isEscrow") {
      registrations.push(registered);
      return registered;
    }
    if (!registered && call.address?.toLowerCase() === state.escrow.toLowerCase())
      throw new Error("Cannot read the escrow before creation");
    return original(call);
  });
  f.rpc.waitForTransactionReceipt.mockImplementation(async () => {
    if (f.rpc.sendRawTransaction.mock.calls.length === 1) registered = true;
    return { status: "success" };
  });
  const approval = encodeFunctionData({
    abi: parseAbi(["function approve(address,uint256) returns (bool)"]),
    functionName: "approve",
    args: [state.escrow, BigInt(f.view.workOrder.v2State.totalBaseUnits)],
  });
  let current = f.prepared;
  const advance = (step: "v2-approve-usdc" | "v2-fund", to: string, data: Hex) => {
    current = {
      ...current,
      operation: {
        ...current.operation,
        step,
        plan: { ...current.operation.plan, step, to: to.toLowerCase() as Hex, data },
      },
    };
    return current;
  };
  f.client.operationV2.mockImplementation(async (_id, mode, body) => {
    if (mode === "recover") return { ...current, recovered: false, scanComplete: true };
    if (mode === "reconcile" && current.operation.step === "v2-create-escrow")
      return advance("v2-approve-usdc", pin.usdc, approval);
    if (mode === "reconcile" && current.operation.step === "v2-approve-usdc")
      return advance("v2-fund", state.escrow, FUND_DATA());
    return {
      ...current,
      operation: {
        ...current.operation,
        state: mode === "transaction" ? "submitted" : "confirmed",
        transactionHash: body.transactionHash,
      },
    };
  });
  return { registrations, registered: () => registered };
}

describe("recorded T11 operation boundaries", () => {
  it("parses confirm, recover and abandon without a milestone", () => {
    expect(taskV2PreparedSchema.parse(v2WritePrepared)).toEqual(v2WritePrepared);
    expect(taskV2OperationResponseSchema.parse(v2WriteSubmitted).operation.state).toBe("submitted");
    expect(
      taskV2RecoverySchema.parse({ ...v2WriteConfirmed, recovered: true, scanComplete: true })
        .orderId,
    ).toBe(V2_WRITE_ORDER);
    expect(
      taskV2AbandonSchema.parse({ orderId: V2_WRITE_ORDER, operation: null, outcome: "abandoned" })
        .operation,
    ).toBeNull();
    expect(
      taskV2RecoverySchema.safeParse({ ...v2WriteConfirmed, recovered: true, scanComplete: false })
        .success,
    ).toBe(false);
  });
  it("parses what the API sends after broadcast: no plan once submitted or confirmed", async () => {
    // The hosted journal answers with `plan: null` unless the step is prepared and validated.
    // 0.16.0 required an object and reported a mined step as failed.
    for (const sent of [v2WriteSubmitted, v2WriteConfirmed]) {
      const parsed = taskV2OperationResponseSchema.parse(sent);
      expect(parsed.operation.plan).toBeNull();
      expect(publicTaskV2Operation(parsed.operation)).toMatchObject({
        state: sent.operation.state,
        plan: null,
      });
    }
    expect(taskV2RecoverySchema.parse(v2WriteScanning).operation.plan).toBeNull();
    expect(
      taskV2RecoverySchema.parse({ ...v2WriteConfirmed, recovered: true, scanComplete: true })
        .operation.plan,
    ).toBeNull();
    // A plan that is present must still bind to its operation, step and actor.
    expect(
      taskV2OperationResponseSchema.safeParse({
        ...v2WritePrepared,
        operation: {
          ...v2WritePrepared.operation,
          plan: { ...v2WritePrepared.operation.plan, from: `0x${"99".repeat(20)}` },
        },
      }).success,
    ).toBe(false);
    // A submitted step without a transaction hash stays invalid.
    expect(
      taskV2OperationResponseSchema.safeParse({
        ...v2WriteSubmitted,
        operation: { ...v2WriteSubmitted.operation, transactionHash: null },
      }).success,
    ).toBe(false);
    const sent = [v2WriteSubmitted, v2WriteConfirmed, v2WriteScanning];
    const fetch = vi.fn(async () => Response.json(sent.shift()));
    const client = createTasksClient({ baseUrl: "https://tasks.example", fetch });
    const call = { idempotencyKey: V2_WRITE_OPERATION };
    const body = {
      step: "v2-approve",
      transactionHash: v2WriteSubmitted.operation.transactionHash,
    };
    expect(await client.operationV2(V2_WRITE_OPERATION, "transaction", body, call)).toMatchObject({
      operation: { state: "submitted", plan: null },
    });
    expect(await client.operationV2(V2_WRITE_OPERATION, "reconcile", body, call)).toMatchObject({
      operation: { state: "confirmed", plan: null },
    });
    expect(
      await client.operationV2(V2_WRITE_OPERATION, "recover", { step: "v2-approve" }, call),
    ).toMatchObject({ scanComplete: false, operation: { state: "prepared", plan: null } });
  });
  it("retains the selected claim on the wire and never retries without it", async () => {
    const fetch = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      Response.json({ code: "claim_unavailable" }, { status: 409 }),
    );
    const client = createTasksClient({ baseUrl: "https://tasks.example", fetch });
    const write = { action: "pay-claim" as const, claimant: WORKER, claim: selectedClaim };
    expect(taskV2ActionSchema.safeParse({ ...write, claim: "invalid" }).success).toBe(false);
    await expect(
      client.prepareV2(
        V2_WRITE_ORDER,
        { ...write, claim: selectedClaim.toUpperCase() },
        { idempotencyKey: V2_WRITE_OPERATION },
      ),
    ).rejects.toMatchObject({ serverCode: "claim_unavailable" });
    expect(fetch).toHaveBeenCalledOnce();
    const request = new Request(...fetch.mock.calls[0]!);
    expect(request.headers.get("idempotency-key")).toBe(V2_WRITE_OPERATION);
    expect(await request.json()).toEqual({ mode: "prepare", write });
  });
  it("sends the expired authorization proof to the hosted abandon route", async () => {
    const fetch = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      Response.json({ orderId: V2_WRITE_ORDER, operation: null, outcome: "abandoned" }),
    );
    const client = createTasksClient({ baseUrl: "https://tasks.example", fetch });
    const body = { step: "v2-fund", proof: "expired-authorization" } as const;
    await expect(
      client.operationV2(V2_WRITE_OPERATION, "abandon", body, {
        idempotencyKey: V2_WRITE_OPERATION,
      }),
    ).resolves.toMatchObject({ outcome: "abandoned" });
    const request = new Request(...fetch.mock.calls[0]!);
    expect(new URL(request.url).pathname).toBe(`/v1/work-operations/${V2_WRITE_OPERATION}/abandon`);
    expect(await request.json()).toEqual(body);
  });
  it.each([
    "chain_preflight_unavailable",
    "v2_binding_mismatch",
    "v2_funding_snapshot_unavailable",
    "v1_order",
    "v2_writes_disabled",
  ])("preserves hosted error %s without signing", async (code) => {
    const fetch = vi.fn(async () =>
      Response.json({ code }, { status: code === "v2_writes_disabled" ? 404 : 503 }),
    );
    const client = createTasksClient({ baseUrl: "https://tasks.example", fetch });
    await expect(
      client.prepareV2(V2_WRITE_ORDER, { action: "fund" }, { idempotencyKey: V2_WRITE_OPERATION }),
    ).rejects.toMatchObject({ serverCode: code });
  });
});

describe("local V2 execution", () => {
  it.each([
    ["a 503", new TasksClientError("http", "status unavailable", 503)],
    ["a non-client error", new TypeError("malformed order view")],
    ["an order mismatch", undefined],
  ] as const)("keeps funding confirmed after %s in the status refresh", async (_label, error) => {
    const baseline = await fixture("v2-fund");
    const baselineResult = await baseline.execute({ ...baseline.input, write: { action: "fund" } });
    expect(baselineResult).toMatchObject({
      ok: true,
      lifecycle: baseline.view.lifecycle,
      nextAction: baseline.view.nextAction,
    });
    expect(baselineResult).not.toHaveProperty("statusRefreshed");

    const f = await fixture("v2-fund");
    const complete = vi.spyOn(f.pending, "completePreparation");
    f.client.getOrder.mockResolvedValueOnce(f.view);
    if (error) f.client.getOrder.mockRejectedValueOnce(error);
    else
      f.client.getOrder.mockResolvedValueOnce({
        ...f.view,
        workOrder: { ...f.view.workOrder, id: V2_WRITE_OPERATION },
      });
    const result = f.execute({ ...f.input, write: { action: "fund" } });
    await expect(result).resolves.toMatchObject({
      ok: true,
      money: { gross: { baseUnits: "100000000" } },
      orderId: V2_WRITE_ORDER,
      operation: { state: "confirmed" },
      lifecycle: null,
      nextAction: null,
      statusRefreshed: false,
    });
    expect(f.client.getOrder).toHaveBeenCalledTimes(2);
    expect(complete).toHaveBeenCalledTimes(1);
    expect(f.rpc.sendRawTransaction).toHaveBeenCalledTimes(1);
    expect(complete.mock.invocationCallOrder[0]).toBeLessThan(
      f.client.getOrder.mock.invocationCallOrder[1]!,
    );
    const ledger = await readSpendLedger(f.input.ledgerPath, f.options.now!(), f.input.wallet);
    expect(ledger.spentAtomic).toBe("100000000");
    expect(ledger).toEqual(
      await readSpendLedger(
        baseline.input.ledgerPath,
        baseline.options.now!(),
        baseline.input.wallet,
      ),
    );
  });

  it("still rejects when only the funding approval is confirmed", async () => {
    const f = await fixture("v2-approve-usdc");
    f.prepared.operation.plan.to = USDC;
    f.prepared.operation.plan.data = encodeFunctionData({
      abi: parseAbi(["function approve(address,uint256) returns (bool)"]),
      functionName: "approve",
      args: [state.escrow, 100000000n],
    });
    const complete = vi.spyOn(f.pending, "completePreparation");
    await expect(f.execute({ ...f.input, write: { action: "fund" } })).rejects.toThrow(
      "An approval alone cannot complete the requested action.",
    );
    expect(complete).not.toHaveBeenCalled();
    expect(f.client.getOrder).toHaveBeenCalledTimes(1);
  });

  it("still rejects if completing the preparation fails", async () => {
    const f = await fixture();
    vi.spyOn(f.pending, "completePreparation").mockRejectedValueOnce(new Error("disk unavailable"));
    await expect(f.execute(f.input)).rejects.toMatchObject({ code: "chain_error" });
    expect(f.rpc.sendRawTransaction).toHaveBeenCalledTimes(1);
    expect(f.client.getOrder).toHaveBeenCalledTimes(1);
  });

  it.each([
    "refreshed milestone",
    "operation milestone",
    "operation milestone without status",
  ] as const)(
    "returns only documented share fields from the confirmed release's %s",
    async (source) => {
      const f = await fixture();
      const share = {
        text: "Just paid 5 USDC.",
        imageUrl: "https://tasks.example/receipt/og.png",
        receiptUrl: "https://tasks.example/receipt",
        role: "poster",
      };
      const worker = { ...share, role: "worker" };
      const shareVariants = { worker, poster: share };
      const fields = {
        share: { ...share, extra: { private: "server metadata" } },
        shareVariants: {
          worker: { ...worker, extra: { private: "worker metadata" } },
          poster: { ...share, extra: { private: "poster metadata" } },
          extra: "variants metadata",
        },
      };
      const refreshed = {
        ...f.view,
        lifecycle: { ...f.view.lifecycle, milestones: [] },
        workOrder: {
          ...f.view.workOrder,
          milestones: [
            {
              id: V2_WRITE_OPERATION,
              workOrderId: V2_WRITE_ORDER,
              ordinal: 1,
              state: "released",
              ...(source === "refreshed milestone" ? fields : {}),
            },
          ],
        },
      };
      f.client.getOrder.mockResolvedValueOnce(f.view);
      if (source === "operation milestone without status")
        f.client.getOrder.mockRejectedValueOnce(new TypeError("status unavailable"));
      else f.client.getOrder.mockResolvedValueOnce(refreshed);
      if (source !== "refreshed milestone") {
        const respond = f.client.operationV2.getMockImplementation()!;
        f.client.operationV2.mockImplementation(async (id, mode, body) => {
          const response = await respond(id, mode, body);
          return mode === "reconcile" ? { ...(response as object), milestone: fields } : response;
        });
      }
      const result = await f.execute(f.input);
      expect(result).toMatchObject({ ok: true, operation: { state: "confirmed" } });
      if (source === "operation milestone without status")
        expect(result).toMatchObject({ statusRefreshed: false, lifecycle: null, nextAction: null });
      else expect(result).not.toHaveProperty("statusRefreshed");
      expect("share" in result && result.share).toEqual(share);
      expect("shareVariants" in result && result.shareVariants).toEqual(shareVariants);
      expect(f.client.getOrder).toHaveBeenCalledTimes(2);
    },
  );

  it("refuses above maxPerTaskUsd before any signature, broadcast or spend-state mutation", async () => {
    const f = await fixture("v2-fund");
    const result = await f.execute({
      ...f.input,
      write: { action: "fund" },
      policy: { maxPerTaskUsd: 99, approveAboveUsd: 200 },
    });
    expect(result).toMatchObject({ ok: false, reason: "policy.perTask" });
    expect(f.sign).not.toHaveBeenCalled();
    expect(f.typedSign).not.toHaveBeenCalled();
    expect(f.rpc.sendRawTransaction).not.toHaveBeenCalled();
    await expect(readFile(f.input.ledgerPath)).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("keeps polling after chain confirmation until the hosted order operation is confirmed", async () => {
    const f = await fixture();
    let reconciles = 0;
    f.client.operationV2.mockImplementation(async (_id, mode, body) => {
      if (mode === "recover") return { ...f.prepared, recovered: false, scanComplete: true };
      const confirmed = mode === "reconcile" && ++reconciles === 3;
      return {
        ...f.prepared,
        operation: {
          ...f.prepared.operation,
          state: confirmed ? "confirmed" : "submitted",
          transactionHash: body.transactionHash,
        },
      };
    });
    const money = vi.fn();
    const result = await f.execute({ ...f.input, onMoney: money });
    expect(result).toMatchObject({
      ok: true,
      orderId: V2_WRITE_ORDER,
      operation: { state: "confirmed" },
      money: { gross: { usd: "100.00" }, fee: { usd: "5.00" }, net: { usd: "95.00" } },
    });
    expect(money).toHaveBeenCalledWith(
      expect.objectContaining({
        escrow: state.escrow,
        line: expect.stringContaining(state.escrow),
      }),
    );
    expect(reconciles).toBe(3);
    expect(f.sign).toHaveBeenCalledTimes(1);
    expect(money.mock.invocationCallOrder[0]).toBeLessThan(f.sign.mock.invocationCallOrder[0]!);
    expect(await f.pending.get(V2_WRITE_OPERATION, "v2-approve")).toBeDefined();
  });
  it("stops an approval → fund sequence at the first stable hosted error", async () => {
    const f = await fixture("v2-approve-usdc");
    f.prepared.operation.plan.to = USDC;
    f.prepared.operation.plan.data = encodeFunctionData({
      abi: parseAbi(["function approve(address,uint256) returns (bool)"]),
      functionName: "approve",
      args: [state.escrow, 100000000n],
    });
    f.client.operationV2.mockImplementation(async (_id, mode, body) => {
      if (mode === "recover") return { ...f.prepared, recovered: false, scanComplete: true };
      if (mode === "reconcile")
        throw new TasksClientError(
          "http",
          "preflight unavailable",
          503,
          "chain_preflight_unavailable",
        );
      return {
        ...f.prepared,
        operation: {
          ...f.prepared.operation,
          state: "submitted",
          transactionHash: body.transactionHash,
        },
      };
    });
    await expect(f.execute({ ...f.input, write: { action: "fund" } })).rejects.toMatchObject({
      code: "chain_preflight_unavailable",
      details: {
        orderId: V2_WRITE_ORDER,
        operation: { id: V2_WRITE_OPERATION, state: "submitted" },
      },
    });
    expect(f.sign).toHaveBeenCalledTimes(1);
    expect(f.rpc.sendRawTransaction).toHaveBeenCalledTimes(1);
    expect(await readFile(f.input.ledgerPath, "utf8")).toContain("100000000");
  });
  it("sends approval and final action in order and charges only once", async () => {
    const f = await fixture("v2-approve-usdc");
    f.prepared.operation.plan.to = USDC;
    f.prepared.operation.plan.data = encodeFunctionData({
      abi: parseAbi(["function approve(address,uint256) returns (bool)"]),
      functionName: "approve",
      args: [state.escrow, 100000000n],
    });
    let current = f.prepared;
    f.client.operationV2.mockImplementation(async (_id, mode, body) => {
      if (mode === "recover") return { ...current, recovered: false, scanComplete: true };
      if (mode === "reconcile" && current.operation.step === "v2-approve-usdc") {
        current = {
          ...current,
          operation: {
            ...current.operation,
            step: "v2-fund",
            plan: {
              ...current.operation.plan,
              step: "v2-fund",
              to: state.escrow,
              data: FUND_DATA(),
            },
          },
        };
        return current;
      }
      return {
        ...current,
        operation: {
          ...current.operation,
          state: mode === "transaction" ? "submitted" : "confirmed",
          transactionHash: body.transactionHash,
        },
      };
    });
    expect(await f.execute({ ...f.input, write: { action: "fund" } })).toMatchObject({
      ok: true,
      operation: { step: "v2-fund", state: "confirmed" },
    });
    expect(f.sign).toHaveBeenCalledTimes(2);
    expect(
      (await readSpendLedger(f.input.ledgerPath, new Date("2026-10-26T12:00:00Z"), f.input.wallet))
        .spentAtomic,
    ).toBe("100000000");
  });
  it("does not sign while order-only recovery is scanning", async () => {
    const f = await fixture();
    f.client.operationV2.mockResolvedValueOnce({
      ...f.prepared,
      recovered: false,
      scanComplete: false,
    });
    expect(await f.execute(f.input)).toMatchObject({ ok: true });
    expect(f.sleep).toHaveBeenCalledWith(1000);
    expect(f.sign).toHaveBeenCalledTimes(1);
  });
  it("reports a mined step as confirmed when the API answers without a plan", async () => {
    const f = await fixture();
    const answers: unknown[] = [];
    const answer = f.client.operationV2.getMockImplementation()!;
    f.client.operationV2.mockImplementation(async (...args) => {
      const value = asHosted(await answer(...args));
      answers.push(value);
      return value;
    });
    const result = await f.execute(f.input);
    expect(result).toMatchObject({
      ok: true,
      orderId: V2_WRITE_ORDER,
      operation: { state: "confirmed", step: "v2-approve", plan: null },
    });
    // recover (plan), transaction (submitted, no plan), reconcile (confirmed, no plan).
    expect(answers).toMatchObject([
      { operation: { state: "prepared", plan: { step: "v2-approve" } } },
      { operation: { state: "submitted", plan: null } },
      { operation: { state: "confirmed", plan: null } },
    ]);
    expect(f.sign).toHaveBeenCalledTimes(1);
    expect(f.rpc.sendRawTransaction).toHaveBeenCalledTimes(1);
  });
  it("finishes a resumed step the API already holds as submitted, without signing again", async () => {
    const f = await fixture();
    // A retried prepare returns the journal record as it is now: submitted, no plan.
    f.client.prepareV2.mockResolvedValue({
      ...f.prepared,
      operation: {
        ...f.prepared.operation,
        state: "submitted",
        transactionHash: v2WriteSubmitted.operation.transactionHash,
        plan: null,
      },
    });
    expect(await f.execute(f.input)).toMatchObject({
      ok: true,
      operation: { state: "confirmed", plan: null },
    });
    expect(f.sign).not.toHaveBeenCalled();
    expect(f.rpc.sendRawTransaction).not.toHaveBeenCalled();
    expect(f.client.operationV2).toHaveBeenCalledWith(
      V2_WRITE_OPERATION,
      "reconcile",
      { step: "v2-approve", transactionHash: v2WriteSubmitted.operation.transactionHash },
      expect.anything(),
    );
  });
  it("refuses a plan that changed while a recovery scan answered without one", async () => {
    const f = await fixture();
    f.client.operationV2
      .mockResolvedValueOnce({ ...f.prepared, recovered: false, scanComplete: false })
      .mockResolvedValueOnce({
        ...f.prepared,
        operation: {
          ...f.prepared.operation,
          plan: {
            ...f.prepared.operation.plan,
            data: encodeFunctionData({
              abi: escrowV2Abi,
              functionName: "approveMilestone",
              args: [1],
            }),
          },
        },
        recovered: false,
        scanComplete: true,
      });
    await expect(f.execute(f.input)).rejects.toThrow("Recovery changed the prepared plan.");
    expect(f.sign).not.toHaveBeenCalled();
  });
  it("refuses a prepared step that never carries a plan", async () => {
    const f = await fixture();
    f.client.operationV2.mockResolvedValue({
      ...f.prepared,
      operation: { ...f.prepared.operation, plan: null },
      recovered: false,
      scanComplete: true,
    });
    await expect(f.execute(f.input)).rejects.toThrow("carries no plan to sign");
    expect(f.sign).not.toHaveBeenCalled();
  });
  it("polls order-only recovery/abandon and rejects a different order", async () => {
    const f = await fixture();
    const client = {
      operationV2: vi
        .fn()
        .mockResolvedValueOnce({
          orderId: V2_WRITE_ORDER,
          outcome: "scanning",
          operation: f.prepared.operation,
        })
        .mockResolvedValueOnce({ orderId: V2_WRITE_ORDER, outcome: "abandoned", operation: null }),
      getOrder: f.client.getOrder,
    } as unknown as TasksClient;
    const context = {
      client,
      chain: missingTasksChain,
      randomUUID: () => V2_WRITE_OPERATION,
      sleep: f.sleep,
      baseUrl: "https://tasks.example",
      signInHint: "test",
    };
    expect(
      await recoverTaskV2(context, {
        id: V2_WRITE_ORDER,
        operationId: V2_WRITE_OPERATION,
        step: "v2-approve",
        abandon: true,
      }),
    ).toMatchObject({ outcome: "abandoned", operation: null });
    expect(f.sleep).toHaveBeenCalledTimes(1);
    vi.mocked(client.operationV2!).mockResolvedValueOnce({
      ...v2WriteConfirmed,
      orderId: V2_WRITE_OPERATION,
    });
    await expect(
      recoverTaskV2(context, {
        id: V2_WRITE_ORDER,
        operationId: V2_WRITE_OPERATION,
        step: "v2-approve",
      }),
    ).rejects.toThrow("another task");
  });
  it.each(["503", "other order", "success"] as const)(
    "returns completed recovery when the status refresh gives %s",
    async (refresh) => {
      const f = await fixture();
      f.client.operationV2.mockResolvedValue({
        ...v2WriteConfirmed,
        recovered: true,
        scanComplete: true,
      });
      if (refresh === "503")
        f.client.getOrder.mockRejectedValueOnce(
          new TasksClientError("http", "status unavailable", 503),
        );
      else if (refresh === "other order")
        f.client.getOrder.mockResolvedValueOnce({
          ...f.view,
          workOrder: { ...f.view.workOrder, id: V2_WRITE_OPERATION },
        });
      const result = await recoverTaskV2(
        {
          client: f.options.client,
          chain: missingTasksChain,
          randomUUID: () => V2_WRITE_OPERATION,
          baseUrl: "https://tasks.example",
          signInHint: "test",
        },
        { id: V2_WRITE_ORDER, operationId: V2_WRITE_OPERATION, step: "v2-approve" },
      );
      expect(result).toMatchObject({ recovered: true, operation: { state: "confirmed" } });
      if (refresh === "success") {
        expect(result).toMatchObject({
          lifecycle: f.view.lifecycle,
          nextAction: f.view.nextAction,
        });
        expect(result).not.toHaveProperty("statusRefreshed");
      } else {
        expect(result).toMatchObject({ statusRefreshed: false, lifecycle: null, nextAction: null });
      }
      expect(f.client.getOrder).toHaveBeenCalledTimes(1);
    },
  );
  it("keeps an old adapter on the V1 path without making a V2 request", async () => {
    const getOrder = vi.fn();
    expect(
      await taskUsesV2({ client: { getOrder } as unknown as TasksClient }, V2_WRITE_ORDER),
    ).toBe(false);
    expect(getOrder).not.toHaveBeenCalled();
  });
});

async function consentFixture(split = false) {
  const f = await fixture("v2-award");
  f.view.workOrder.clientAddress = WORKER;
  const original = f.rpc.readContract.getMockImplementation()!;
  f.rpc.readContract.mockImplementation(async (call) =>
    call.functionName === "terms.poster"
      ? WORKER
      : call.functionName === "terms.worker"
        ? `0x${"00".repeat(20)}`
        : original(call),
  );
  const typedData = {
    domain: {
      name: "vAPI Tasks Escrow",
      version: "2",
      chainId: 84532,
      verifyingContract: state.escrow,
    },
    types: {
      AwardConsent: [
        { name: "escrow", type: "address" },
        { name: "worker", type: "address" },
        { name: "termsHash", type: "bytes32" },
        { name: "nonce", type: "uint256" },
        { name: "expiry", type: "uint64" },
      ],
    },
    primaryType: "AwardConsent",
    message: {
      escrow: state.escrow,
      worker: account.address,
      termsHash: acceptedV2TermsHash(
        f.view as unknown as import("./types.js").GetOrderResponse,
        PIN,
        604800n,
      ),
      nonce: "0",
      expiry: (NOW_SECONDS + 300n).toString(),
    },
  };
  f.client.signV2.mockResolvedValue({
    kind: "eip712",
    signer: account.address,
    operationId: `sig_${V2_WRITE_OPERATION}`,
    typedData,
  });
  f.client.confirmV2Signature.mockResolvedValue({
    kind: "consent",
    workOrderId: V2_WRITE_ORDER,
    consent: "award",
    signer: account.address,
    expiry: (NOW_SECONDS + 300n).toString(),
  });

  if (split) {
    const read = f.rpc.readContract.getMockImplementation()!;
    f.rpc.readContract.mockImplementation(async (call) =>
      call.functionName === "terms.worker" ? account.address : read(call),
    );
    f.client.signV2.mockResolvedValue({
      kind: "eip712",
      signer: account.address,
      operationId: `sig_${V2_WRITE_OPERATION}`,
      typedData: {
        ...typedData,
        primaryType: "SplitConsent",
        types: {
          SplitConsent: [
            { name: "escrow", type: "address" },
            { name: "milestone", type: "uint8" },
            { name: "round", type: "uint32" },
            { name: "toWorker", type: "uint96" },
            { name: "termsHash", type: "bytes32" },
            { name: "signer", type: "address" },
            { name: "nonce", type: "uint256" },
            { name: "expiry", type: "uint64" },
          ],
        },
        message: {
          escrow: state.escrow,
          milestone: 0,
          round: 0,
          toWorker: "1",
          termsHash: typedData.message.termsHash,
          signer: account.address,
          nonce: "0",
          expiry: typedData.message.expiry,
        },
      },
    });
    f.client.confirmV2Signature.mockResolvedValue({
      kind: "consent",
      workOrderId: V2_WRITE_ORDER,
      consent: "split",
      signer: account.address,
      expiry: typedData.message.expiry,
    });
  }
  const consent = split
    ? { action: "split-consent" as const, i: 0, toWorker: "1" }
    : { action: "award-consent" as const };
  return { ...f, consent, typedData };
}

describe("hosted EIP-712 consent", () => {
  it("signs only the returned consent and confirms it without broadcasting", async () => {
    const f = await consentFixture();
    const { typedData } = f;
    const result = await f.execute({
      ...f.input,
      write: undefined,
      consent: { action: "award-consent" },
    });
    expect(result).toMatchObject({ ok: true, kind: "consent" });
    expect(f.typedSign).toHaveBeenCalledWith(typedData);
    expect(f.client.confirmV2Signature).toHaveBeenCalledWith(
      V2_WRITE_ORDER,
      `sig_${V2_WRITE_OPERATION}`,
      expect.stringMatching(/^0x/u),
      expect.any(Object),
    );
    expect(f.rpc.sendRawTransaction).not.toHaveBeenCalled();
  });
  describe("consent expiry bounds", () => {
    async function withExpiry(expiry: bigint, split = false, cutoff?: bigint) {
      const f = await consentFixture(split);
      const signed = (await f.client.signV2()) as { typedData: { message: { expiry: string } } };
      f.client.signV2.mockClear();
      signed.typedData.message.expiry = expiry.toString();
      if (cutoff !== undefined) {
        // The award cutoff is the earliest milestone deadline minus MIN_WORK_TIME.
        const read = f.rpc.readContract.getMockImplementation()!;
        f.rpc.readContract.mockImplementation(async (call) =>
          call.functionName === "MIN_WORK_TIME"
            ? BigInt(Date.parse(DEADLINE) / 1000) - cutoff
            : read(call),
        );
      }
      return {
        f,
        run: () => f.execute({ ...f.input, write: undefined, consent: f.consent }),
      };
    }

    it.each([
      ["award", 1_800n, true],
      ["award", 86_400n + 301n, false],
      ["split", 3_601n, false],
    ] as const)(
      "checks the %s consent from the writes route at %s seconds",
      async (kind, lifetime, accepted) => {
        const { f, run } = await withExpiry(NOW_SECONDS + lifetime, kind === "split");
        const intent = await f.client.signV2();
        const fetch = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
          Response.json(intent),
        );
        const client = createTasksClient({
          baseUrl: "https://tasks.example",
          token: "token",
          fetch,
        });
        f.client.signV2.mockImplementation(client.signV2);

        if (accepted) {
          await expect(run()).resolves.toMatchObject({ kind: "consent", ok: true });
          expect(f.typedSign).toHaveBeenCalledOnce();
        } else {
          await expect(run()).rejects.toMatchObject({ code: "v2_plan_mismatch" });
          expect(f.typedSign).not.toHaveBeenCalled();
          expect(f.client.confirmV2Signature).not.toHaveBeenCalled();
        }
        expect(fetch).toHaveBeenCalledOnce();
        const request = new Request(...fetch.mock.calls[0]!);
        expect(request.headers.get("X-Vapi-Tasks-Capabilities")).toBe("award-consent-24h");
      },
    );

    it("signs an award consent that lasts 24 hours", async () => {
      const { f, run } = await withExpiry(NOW_SECONDS + 86_400n);
      await expect(run()).resolves.toMatchObject({ ok: true, kind: "consent" });
      expect(f.typedSign).toHaveBeenCalledOnce();
    });

    it("signs an award consent that ends at the award cutoff, before 24 hours", async () => {
      const { run } = await withExpiry(NOW_SECONDS + 7_200n, false, NOW_SECONDS + 7_200n);
      await expect(run()).resolves.toMatchObject({ ok: true, kind: "consent" });
    });

    it.each([
      ["past the award cutoff", NOW_SECONDS + 7_201n, NOW_SECONDS + 7_200n],
      ["beyond 24 hours and the clock allowance", NOW_SECONDS + 86_400n + 301n, undefined],
      ["already expired", NOW_SECONDS, undefined],
    ])("refuses an award consent %s", async (_case, expiry, cutoff) => {
      const { f, run } = await withExpiry(expiry, false, cutoff);
      await expect(run()).rejects.toMatchObject({ code: "v2_plan_mismatch" });
      expect(f.typedSign).not.toHaveBeenCalled();
    });

    it("accepts an award consent at exactly 24 hours plus the clock allowance", async () => {
      const { run } = await withExpiry(NOW_SECONDS + 86_400n + 300n);
      await expect(run()).resolves.toMatchObject({ ok: true, kind: "consent" });
    });

    it("reads MIN_WORK_TIME for the award cutoff from the escrow clone", async () => {
      const deadline = BigInt(Date.parse(DEADLINE) / 1000);
      // The clone's MIN_WORK_TIME puts the cutoff at NOW + 2h; any other contract's would not.
      const { f, run } = await withExpiry(NOW_SECONDS + 7_201n);
      const read = f.rpc.readContract.getMockImplementation()!;
      f.rpc.readContract.mockImplementation(async (call) =>
        call.functionName === "MIN_WORK_TIME"
          ? call.address?.toLowerCase() === state.escrow.toLowerCase()
            ? deadline - (NOW_SECONDS + 7_200n)
            : 3_600n
          : read(call),
      );
      await expect(run()).rejects.toMatchObject({
        code: "v2_plan_mismatch",
        message: "Consent signer, escrow, terms, nonce or expiry mismatch.",
      });
      expect(f.typedSign).not.toHaveBeenCalled();
    });

    it.each([NOW_SECONDS + 3_601n, NOW_SECONDS + 7_200n, NOW_SECONDS + 86_400n])(
      "keeps split consent within one hour (expiry %s)",
      async (expiry) => {
        const { f, run } = await withExpiry(expiry, true);
        await expect(run()).rejects.toMatchObject({
          code: "v2_plan_mismatch",
          message: "Consent signer, escrow, terms, nonce or expiry mismatch.",
        });
        expect(f.typedSign).not.toHaveBeenCalled();
      },
    );
  });

  it("does not say nothing was signed when a consent may have been signed and uploaded", async () => {
    const f = await consentFixture();
    const consent = { ...f.input, write: undefined, consent: { action: "award-consent" } as const };
    // Signed and uploaded; the answer is lost.
    f.client.confirmV2Signature.mockRejectedValueOnce(new Error("socket hang up"));
    await expect(f.execute(consent)).rejects.toMatchObject({ code: "chain_error" });
    expect(f.typedSign).toHaveBeenCalledTimes(1);
    const earlier = `This run signed nothing and moved no money. A consent this wallet signed earlier for this task may still be valid until it expires; vapi task bump-consent-nonce ${V2_WRITE_ORDER} --new-nonce <n> revokes it. Try again later.`;
    f.client.deployment.mockResolvedValue({
      configured: false,
      chainId: 84532,
      network: "eip155:84532",
    } as never);
    await expect(f.execute(consent)).rejects.toMatchObject({
      code: "tasks_unavailable",
      message: `vAPI reports Tasks as unavailable on Base Sepolia right now. ${earlier}`,
    });
    f.client.deployment.mockRejectedValue(new TasksClientError("network", "offline"));
    await expect(f.execute(consent)).rejects.toMatchObject({
      code: "tasks_unavailable",
      message: `vAPI's Tasks status could not be read. ${earlier}`,
    });
    // Hiring still waits: no second signature, no second upload.
    expect(f.typedSign).toHaveBeenCalledTimes(1);
    expect(f.client.confirmV2Signature).toHaveBeenCalledTimes(1);
  });
  it("refuses a consent naming another wallet", async () => {
    const f = await fixture();
    f.view.workOrder.clientAddress = WORKER;
    const original = f.rpc.readContract.getMockImplementation()!;
    f.rpc.readContract.mockImplementation(async (call) =>
      call.functionName === "terms.poster"
        ? WORKER
        : call.functionName === "terms.worker"
          ? `0x${"00".repeat(20)}`
          : original(call),
    );
    f.client.signV2.mockResolvedValue({
      kind: "eip712",
      signer: USDC,
      operationId: "sig_wrong",
      typedData: {
        domain: {
          name: "vAPI Tasks Escrow",
          version: "2",
          chainId: 84532,
          verifyingContract: state.escrow,
        },
        types: {},
        primaryType: "AwardConsent",
        message: {},
      },
    });
    await expect(
      f.execute({ ...f.input, write: undefined, consent: { action: "award-consent" } }),
    ).rejects.toThrow("another signer");
    expect(f.typedSign).not.toHaveBeenCalled();
    expect(f.rpc.sendRawTransaction).not.toHaveBeenCalled();
  });
});

describe("V2 amounts paid by the wallet", () => {
  it("reserves funding once before signing hosted authorization and transaction", async () => {
    const f = await fixture("v2-fund");
    const typedData = {
      domain: { name: "USD Coin", version: "2", chainId: 84532, verifyingContract: USDC },
      types: {
        ReceiveWithAuthorization: [
          { name: "from", type: "address" },
          { name: "to", type: "address" },
          { name: "value", type: "uint256" },
          { name: "validAfter", type: "uint256" },
          { name: "validBefore", type: "uint256" },
          { name: "nonce", type: "bytes32" },
        ],
      },
      primaryType: "ReceiveWithAuthorization",
      message: {
        from: account.address,
        to: state.escrow,
        value: "100000000",
        // The hosted authorization starts at 0 (vapi-app funding).
        validAfter: "0",
        validBefore: (NOW_SECONDS + 300n).toString(),
        nonce: `0x${"12".repeat(32)}`,
      },
    };
    f.client.prepareV2.mockResolvedValue({
      kind: "eip712",
      signer: account.address,
      operationId: `sig_${V2_WRITE_OPERATION}`,
      escrow: state.escrow,
      typedData,
    });
    f.client.confirmV2Signature.mockImplementation(
      async (_id: string, _op: string, signature: `0x${string}`) => {
        // A registered clone is funded on the clone itself.
        f.prepared.operation.plan.data = encodeFunctionData({
          abi: escrowV2Abi,
          functionName: "fundWithAuthorization",
          args: [
            account.address,
            0n,
            NOW_SECONDS + 300n,
            typedData.message.nonce as `0x${string}`,
            signature,
          ],
        });
        return f.prepared;
      },
    );
    expect(await f.execute({ ...f.input, write: { action: "fund" } })).toMatchObject({
      ok: true,
      operation: { state: "confirmed" },
    });
    expect(f.typedSign).toHaveBeenCalledWith(typedData);
    expect(f.sign).toHaveBeenCalledTimes(1);
    expect(
      (await readSpendLedger(f.input.ledgerPath, new Date("2026-10-26T12:00:00Z"), f.input.wallet))
        .spentAtomic,
    ).toBe("100000000");
  });
  it("applies the task cap to the returned dispute fee rather than the escrow total", async () => {
    const f = await fixture("v2-raise-dispute");
    expect(
      await f.execute({
        ...f.input,
        write: { action: "raise-dispute", i: 0, evidence: "Proof text" },
        policy: { maxPerTaskUsd: 25, approveAboveUsd: 25 },
      }),
    ).toMatchObject({ ok: true, money: { gross: { usd: "20.00" } } });
    expect(f.rpc.readContract).toHaveBeenCalledWith(
      expect.objectContaining({ functionName: "disputeFee", args: [0] }),
    );
    expect(
      (await readSpendLedger(f.input.ledgerPath, new Date("2026-10-26T12:00:00Z"), f.input.wallet))
        .spentAtomic,
    ).toBe("20000000");
  });
});

it("signs every V2 write with a 25% buffer over the gas estimate", async () => {
  const f = await fixture();
  expect(await f.execute(f.input)).toMatchObject({ ok: true });
  expect(f.sign).toHaveBeenCalledTimes(1);
  // The mocked node estimate is 100000.
  expect(f.sign.mock.calls[0]![0].gas).toBe(125000n);
  const saved = await f.pending.get(V2_WRITE_OPERATION, "v2-approve");
  expect(parseTransaction(saved!.raw as Hex).gas).toBe(125000n);
});

it("refuses to broadcast signed bytes that differ from the hosted plan", async () => {
  const f = await fixture();
  const wrong = await account.signTransaction({
    chainId: 84532,
    to: USDC,
    data: "0x1234",
    value: 0n,
    nonce: 0,
    gas: 100000n,
    type: "eip1559",
    maxFeePerGas: 10n,
    maxPriorityFeePerGas: 1n,
  });
  f.sign.mockClear().mockResolvedValueOnce(wrong);
  await expect(f.execute(f.input)).rejects.toThrow("signed transaction differs");
  expect(f.rpc.sendRawTransaction).not.toHaveBeenCalled();
  expect(await f.pending.get(V2_WRITE_OPERATION, "v2-approve")).toBeUndefined();
});

describe("review: locally anchored V2 plans", () => {
  const transfer = () =>
    encodeFunctionData({
      abi: parseAbi(["function transfer(address,uint256) returns (bool)"]),
      functionName: "transfer",
      args: [USDC, 999999999n],
    });
  it.each(["transfer selector", "foreign contract", "wrong milestone", "unknown selector"])(
    "refuses %s disguised as milestone approval",
    async (attack) => {
      const f = await fixture();
      if (attack === "transfer selector") f.prepared.operation.plan.data = transfer();
      if (attack === "foreign contract") f.prepared.operation.plan.to = USDC;
      if (attack === "wrong milestone")
        f.prepared.operation.plan.data = encodeFunctionData({
          abi: escrowV2Abi,
          functionName: "approveMilestone",
          args: [1],
        });
      if (attack === "unknown selector") f.prepared.operation.plan.data = "0x01020304";
      await expect(f.execute(f.input)).rejects.toMatchObject({ code: "v2_plan_mismatch" });
      expect(f.sign).not.toHaveBeenCalled();
      expect(f.typedSign).not.toHaveBeenCalled();
      expect(f.rpc.sendRawTransaction).not.toHaveBeenCalled();
      await expect(readFile(f.input.ledgerPath)).rejects.toMatchObject({ code: "ENOENT" });
    },
  );
  it("refuses an approval whose spender is foreign before reserving spend", async () => {
    const f = await fixture("v2-approve-usdc");
    f.prepared.operation.plan.to = USDC;
    f.prepared.operation.plan.data = encodeFunctionData({
      abi: parseAbi(["function approve(address,uint256) returns (bool)"]),
      functionName: "approve",
      args: [WORKER, 100000000n],
    });
    await expect(f.execute({ ...f.input, write: { action: "fund" } })).rejects.toThrow("spender");
    expect(f.sign).not.toHaveBeenCalled();
    await expect(readFile(f.input.ledgerPath)).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("does not trust server readiness as a deployment pin", async () => {
    const f = await fixture();
    f.options.trustedV2Deployments = {};
    await expect(f.execute(f.input)).rejects.toMatchObject({ code: "v2_trust_unavailable" });
    expect(f.sign).not.toHaveBeenCalled();
    expect(f.rpc.readContract).not.toHaveBeenCalled();
  });
  it("logs explicit staging overrides and verifies factory membership", async () => {
    const f = await fixture();
    await f.execute(f.input);
    expect(f.notice).toHaveBeenCalledWith(expect.stringContaining("untrusted override"));
    expect(f.rpc.readContract).toHaveBeenCalledWith(
      expect.objectContaining({
        address: getAddress(FACTORY),
        functionName: "isEscrow",
        args: [getAddress(state.escrow)],
      }),
    );
  });
  it.each(["unregistered", "foreign poster", "foreign token"])(
    "refuses a locally unverified target: %s",
    async (attack) => {
      const f = await fixture();
      const original = f.rpc.readContract.getMockImplementation()!;
      f.rpc.readContract.mockImplementation(async (call) => {
        if (attack === "unregistered" && call.functionName === "isEscrow") return false;
        if (attack === "foreign poster" && call.functionName === "terms.poster") return WORKER;
        if (attack === "foreign token" && call.functionName === "paymentToken") return WORKER;
        return original(call);
      });
      await expect(f.execute(f.input)).rejects.toMatchObject({ code: "v2_plan_mismatch" });
      expect(f.sign).not.toHaveBeenCalled();
      expect(f.typedSign).not.toHaveBeenCalled();
    },
  );
});

function fundingIntent(chainId = 84532, usdc: `0x${string}` = USDC) {
  return {
    kind: "eip712" as const,
    operationId: `sig_${V2_WRITE_OPERATION}`,
    signer: account.address,
    escrow: state.escrow,
    typedData: {
      domain: { name: "USD Coin", version: "2", chainId, verifyingContract: usdc },
      types: {
        ReceiveWithAuthorization: [
          { name: "from", type: "address" },
          { name: "to", type: "address" },
          { name: "value", type: "uint256" },
          { name: "validAfter", type: "uint256" },
          { name: "validBefore", type: "uint256" },
          { name: "nonce", type: "bytes32" },
        ],
      },
      primaryType: "ReceiveWithAuthorization",
      message: {
        from: account.address,
        to: state.escrow,
        value: "100000000",
        validAfter: (NOW_SECONDS - 1n).toString(),
        validBefore: (NOW_SECONDS + 300n).toString(),
        nonce: `0x${"12".repeat(32)}`,
      },
    },
  };
}
describe("review: funding authorizations", () => {
  it("resolves a deferred signer only after approving a typed funding authorization", async () => {
    const f = await fixture("v2-fund");
    f.client.prepareV2.mockResolvedValue(fundingIntent());
    const resolveV2Signer = vi.fn(async () => {
      throw new Error("Vault locked");
    });
    const execute = createTaskV2Executor({ ...f.options, resolveV2Signer });
    const input = {
      ...f.input,
      write: { action: "fund" } as const,
      policy: { maxPerTaskUsd: 200, approveAboveUsd: 50 },
    };
    await expect(execute(input)).resolves.toMatchObject({ ok: false, approval: true });
    expect(resolveV2Signer).not.toHaveBeenCalled();

    await expect(execute({ ...input, approval: { granted: true } })).rejects.toMatchObject({
      code: "chain_error",
    });
    expect(resolveV2Signer).toHaveBeenCalledOnce();
    expect(f.typedSign).not.toHaveBeenCalled();
    expect(f.rpc.sendRawTransaction).not.toHaveBeenCalled();
    await expect(readFile(f.input.ledgerPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each([
    "recipient",
    "unregistered recipient",
    "domain name",
    "domain version",
    "domain token",
    "domain chain",
    "value",
    "nonce",
    "schema",
    "future start",
    "expired",
    "unbounded window",
    "onchain domain",
    "review window",
    "prediction",
    "self-consistent API",
    "accepted terms",
  ])("refuses %s before signing or reserving", async (attack) => {
    const f = await fixture("v2-fund");
    const intent = fundingIntent();
    const { domain, message, types } = intent.typedData;
    if (attack === "recipient") {
      intent.escrow = WORKER;
      message.to = WORKER;
    }
    if (attack === "unregistered recipient") {
      f.rpc.readContract.mockImplementation(async (call) =>
        call.functionName === "paymentToken" ? USDC : false,
      );
    }
    if (attack === "domain name") domain.name = "Evil Coin";
    if (attack === "domain version") domain.version = "3";
    if (attack === "domain token") domain.verifyingContract = WORKER;
    if (attack === "domain chain") domain.chainId = 1;
    if (attack === "value") message.value = "100000001";
    if (attack === "nonce") message.nonce = "0x12";
    if (attack === "schema") types.ReceiveWithAuthorization[0]!.type = "bytes32";
    if (attack === "future start") message.validAfter = (NOW_SECONDS + 1n).toString();
    if (attack === "expired") message.validBefore = (NOW_SECONDS - 1n).toString();
    if (attack === "unbounded window") message.validBefore = (NOW_SECONDS + 7200n).toString();
    if (attack === "review window") {
      const original = f.rpc.readContract.getMockImplementation()!;
      f.rpc.readContract.mockImplementation(async (call) =>
        call.functionName === "terms.reviewWindow" ? 86400n : original(call),
      );
    }
    if (attack === "prediction") {
      const original = f.rpc.readContract.getMockImplementation()!;
      f.rpc.readContract.mockImplementation(async (call) =>
        call.functionName === "predictEscrow" ? WORKER : original(call),
      );
    }
    if (attack === "self-consistent API") {
      intent.escrow = WORKER;
      message.to = WORKER;
      domain.verifyingContract = WORKER;
      f.view.workOrder.v2State.escrow = WORKER;
      f.client.deployment.mockResolvedValue({ ...(await f.client.deployment()), usdc: WORKER });
      const original = f.rpc.readContract.getMockImplementation()!;
      f.rpc.readContract.mockImplementation(async (call) =>
        call.functionName === "isEscrow" ? false : original(call),
      );
    }
    if (attack === "onchain domain" || attack === "accepted terms") {
      const original = f.rpc.readContract.getMockImplementation()!;
      f.rpc.readContract.mockImplementation(async (call) =>
        call.functionName === (attack === "onchain domain" ? "name" : "terms.termsHash")
          ? attack === "onchain domain"
            ? "Evil Coin"
            : `0x${"ff".repeat(32)}`
          : original(call),
      );
    }
    f.client.prepareV2.mockResolvedValue(intent);
    await expect(f.execute({ ...f.input, write: { action: "fund" } })).rejects.toBeInstanceOf(
      Error,
    );
    expect(f.sign).not.toHaveBeenCalled();
    expect(f.typedSign).not.toHaveBeenCalled();
    expect(f.rpc.sendRawTransaction).not.toHaveBeenCalled();
    await expect(readFile(f.input.ledgerPath)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe("review: settlement and refund previews", () => {
  it.each(["worker", "poster"])(
    "previews unmatched settlement to the %s with verified state",
    async (winner) => {
      const f = await fixture("v2-resolve-unmatched");
      const raisedBy = winner === "worker" ? WORKER : account.address;
      f.view.workOrder.v2State.milestones[0]!.status = "disputed";
      f.view.workOrder.v2State.milestones[0]!.dispute = {
        stage: "Raised",
        matched: false,
        raisedBy,
      };
      const original = f.rpc.readContract.getMockImplementation()!;
      f.rpc.readContract.mockImplementation(async (call) =>
        call.functionName === "caseData"
          ? { ...((await original(call)) as object), raisedBy }
          : original(call),
      );
      f.prepared.operation.plan.data = encodeFunctionData({
        abi: escrowV2Abi,
        functionName: "resolveUnmatched",
        args: [0],
      });
      const preview = vi.fn();
      expect(
        await f.execute({
          ...f.input,
          write: { action: "resolve-unmatched", i: 0 },
          onMoney: preview,
        }),
      ).toMatchObject({
        ok: true,
        money: {
          gross: { usd: "100.00" },
          fee: { usd: winner === "worker" ? "5.00" : "0.00" },
          net: { usd: winner === "worker" ? "95.00" : "100.00" },
        },
      });
      expect(preview.mock.invocationCallOrder[0]).toBeLessThan(f.sign.mock.invocationCallOrder[0]!);
    },
  );
  it("refuses unmatched settlement through a resolver that differs from the local pin", async () => {
    const f = await fixture("v2-resolve-unmatched");
    f.view.workOrder.v2State.milestones[0]!.status = "disputed";
    f.view.workOrder.v2State.milestones[0]!.dispute = {
      stage: "Raised",
      matched: false,
      raisedBy: WORKER,
    };
    f.prepared.operation.plan.data = encodeFunctionData({
      abi: escrowV2Abi,
      functionName: "resolveUnmatched",
      args: [0],
    });
    const original = f.rpc.readContract.getMockImplementation()!;
    f.rpc.readContract.mockImplementation(async (call) =>
      // The clone's immutable resolver is the trust chain; it must match the local pin.
      call.functionName === "DISPUTE_RESOLVER" ? `0x${"aa".repeat(20)}` : original(call),
    );
    const preview = vi.fn();
    await expect(
      f.execute({
        ...f.input,
        write: { action: "resolve-unmatched", i: 0 },
        onMoney: preview,
      }),
    ).rejects.toMatchObject({
      code: "v2_plan_mismatch",
      message: "The verified escrow's dispute resolver differs from the local pin.",
    });
    expect(f.rpc.readContract.mock.calls.some(([call]) => call.functionName === "caseData")).toBe(
      false,
    );
    expect(preview).not.toHaveBeenCalled();
    expect(f.sign).not.toHaveBeenCalled();
    expect(f.typedSign).not.toHaveBeenCalled();
    expect(f.rpc.sendRawTransaction).not.toHaveBeenCalled();
    await expect(readFile(f.input.ledgerPath)).rejects.toMatchObject({ code: "ENOENT" });
  });
  it.each(["no snapshot", "no dispute", "matched", "unclosed window", "unverified opener"])(
    "refuses unmatched settlement with %s",
    async (reason) => {
      const f = await fixture("v2-resolve-unmatched");
      f.view.workOrder.v2State.milestones[0]!.status = "disputed";
      f.view.workOrder.v2State.milestones[0]!.dispute = {
        stage: "Raised",
        matched: false,
        raisedBy: WORKER,
      };
      if (reason === "no snapshot")
        f.client.getOrder.mockResolvedValueOnce({
          ...f.view,
          workOrder: { ...f.view.workOrder, v2State: undefined },
        } as unknown as ReturnType<typeof fullView>);
      if (reason === "no dispute") f.view.workOrder.v2State.milestones[0]!.dispute = undefined;
      if (reason === "matched")
        f.view.workOrder.v2State.milestones[0]!.dispute = {
          stage: "Matched",
          matched: true,
          raisedBy: WORKER,
        };
      if (reason === "unclosed window") {
        const original = f.rpc.readContract.getMockImplementation()!;
        f.rpc.readContract.mockImplementation(async (call) =>
          call.functionName === "caseData"
            ? { ...((await original(call)) as object), evidenceDeadline: NOW_SECONDS + 1n }
            : original(call),
        );
      }
      if (reason === "unverified opener") {
        const original = f.rpc.readContract.getMockImplementation()!;
        f.rpc.readContract.mockImplementation(async (call) =>
          call.functionName === "caseData"
            ? { ...((await original(call)) as object), raisedBy: USDC }
            : original(call),
        );
      }
      await expect(
        f.execute({ ...f.input, write: { action: "resolve-unmatched", i: 0 } }),
      ).rejects.toBeInstanceOf(Error);
      expect(f.sign).not.toHaveBeenCalled();
      expect(f.rpc.sendRawTransaction).not.toHaveBeenCalled();
    },
  );
  it.each(["refund", "cancel-remainder"] as const)(
    "computes %s eligibility separately across mixed statuses",
    async (action) => {
      const f = await fixture(action === "refund" ? "v2-refund" : "v2-cancel-remainder");
      f.view.workOrder.v2State.milestones = [
        "pending",
        "submitted",
        "disputed",
        "released",
        "refunded",
      ].map((status, i) => ({
        amountBaseUnits: String((i + 1) * 10000000),
        status,
        dispute: undefined,
      }));
      f.view.workOrder.v2State.totalBaseUnits = "150000000";
      f.view.workOrder.market.budget.amountBaseUnits = "150000000";
      f.view.workOrder.terms.milestones = f.view.workOrder.v2State.milestones.map((m, i) => ({
        index: i + 1,
        amountBaseUnits: m.amountBaseUnits,
        acceptance: "A useful proof",
        deadlineAt: DEADLINE,
      }));
      if (action === "refund") {
        f.view.workOrder.clientAddress = WORKER;
        const original = f.rpc.readContract.getMockImplementation()!;
        f.rpc.readContract.mockImplementation(async (call) =>
          call.functionName === "terms.worker"
            ? account.address
            : call.functionName === "terms.poster"
              ? WORKER
              : original(call),
        );
      }
      f.prepared.operation.plan.data =
        action === "refund"
          ? encodeFunctionData({ abi: escrowV2Abi, functionName: "refundRemainder" })
          : encodeFunctionData({ abi: escrowV2Abi, functionName: "cancelRemainder" });
      expect(await f.execute({ ...f.input, write: { action } })).toMatchObject({
        ok: true,
        money: { gross: { usd: action === "refund" ? "30.00" : "10.00" }, fee: { usd: "0.00" } },
      });
    },
  );
});

it.each([
  [401, "not_signed_in", "read task needs sign-in. Sign in with the acting wallet."],
  [403, "http_403", "vAPI refused read task without giving a reason (HTTP 403)."],
])("matches the non-V2 uncoded refusal for HTTP %s", async (status, code, message) => {
  const client = {
    prepareV2: vi.fn(),
    getOrder: vi.fn().mockRejectedValue(new TasksClientError("http", "Private detail", status)),
  } as unknown as TasksClient;
  const result = taskUsesV2({ client }, V2_WRITE_ORDER);
  await expect(result).rejects.toMatchObject({ code, message });
  await expect(result).rejects.not.toHaveProperty("status");
  await expect(result).rejects.toHaveProperty("details", undefined);
});

it.each(["version lookup", "SDK preparation", "executor preparation", "executor step"] as const)(
  "keeps a coded 403 retry delay from V2 %s",
  async (stage) => {
    const f = await fixture();
    const client = f.client as unknown as TasksClient;
    const error = new TasksClientError("http", "Wait before retrying.", 403, "try_later", "60");
    let result: Promise<unknown>;
    if (stage === "version lookup") {
      f.client.getOrder.mockRejectedValueOnce(error);
      result = taskUsesV2({ client }, V2_WRITE_ORDER);
    } else if (stage === "SDK preparation") {
      f.client.prepareV2.mockRejectedValueOnce(error);
      result = executeTaskV2(
        {
          client,
          chain: { ...missingTasksChain, executeV2: vi.fn() },
          baseUrl: "https://api.example",
          randomUUID: () => V2_WRITE_OPERATION,
          signInHint: "Run vapi login.",
        },
        f.input,
      );
    } else {
      if (stage === "executor preparation") f.client.prepareV2.mockRejectedValueOnce(error);
      else f.client.operationV2.mockRejectedValueOnce(error);
      result = f.execute(f.input);
    }
    await expect(result).rejects.toMatchObject({
      code: "try_later",
      message: "Wait before retrying.",
    });
    if (stage === "executor step") {
      await expect(result).rejects.toMatchObject({ details: { orderId: V2_WRITE_ORDER } });
    }
    await expect(result).rejects.toHaveProperty("details.retryAfter", "60");
  },
);

it("withholds the hosted code, message and retry delay on a vote refusal", async () => {
  const f = await fixture();
  const client = createTasksClient({
    baseUrl: "https://tasks.example",
    fetch: vi.fn(async () =>
      Response.json(
        { error: { code: "try_later", message: "Ballot echo" } },
        { status: 403, headers: { "Retry-After": "60" } },
      ),
    ),
  });
  f.client.prepareV2.mockImplementationOnce(client.prepareV2!);
  const result = f.execute({
    ...f.input,
    preparationKey: V2_WRITE_OPERATION,
    write: { action: "reveal-vote", i: 0, salt: zeroHash, outcome: 1, toWorker: "0" },
  });
  await expect(result).rejects.toMatchObject({
    code: "v2_vote_rejected",
    message:
      "The hosted API refused the vote step (HTTP 403). The sealed ballot stays on this machine; check the case state and retry.",
    details: undefined,
  });
});

it("rethrows the original HTTP 503 from the V2 version lookup", async () => {
  const error = new TasksClientError("http", "Unavailable", 503);
  const client = {
    prepareV2: vi.fn(),
    getOrder: vi.fn().mockRejectedValue(error),
  } as unknown as TasksClient;
  await expect(taskUsesV2({ client }, V2_WRITE_ORDER)).rejects.toBe(error);
});

it("preserves the original V2 preparation error for a 401", async () => {
  const f = await fixture("v2-award");
  f.client.prepareV2.mockRejectedValue(
    new TasksClientError("http", "private detail", 401, "token_expired"),
  );
  const executeV2 = vi.fn();
  await expect(
    executeTaskV2(
      {
        client: f.client as unknown as TasksClient,
        chain: { ...missingTasksChain, executeV2 },
        baseUrl: "https://api.example",
        randomUUID: () => V2_WRITE_OPERATION,
        signInHint: "Run vapi login.",
      },
      { ...f.input, write: { action: "award", worker: WORKER } },
    ),
  ).rejects.toMatchObject({
    code: "token_expired",
    message: "private detail",
  });
  expect(executeV2).not.toHaveBeenCalled();
});

it("resumes the supplied post funding operation after approval refusal without preparing again", async () => {
  const f = await fixture("v2-approve-usdc");
  const fresh = freshFunding(f);
  const postKey = "33333333-3333-4333-8333-333333333333";
  const policy = { maxPerTaskUsd: 200, approveAboveUsd: 50 };
  expect(
    await f.execute({
      ...f.input,
      write: { action: "fund" },
      prepared: f.prepared,
      preparationKey: postKey,
      policy,
    }),
  ).toMatchObject({ approval: true });
  const journal = await f.pending.preparation(V2_WRITE_ORDER, 'v2:{"action":"fund"}');
  expect(journal).toMatchObject({
    idempotencyKey: postKey,
    preparedV2: { operation: { id: V2_WRITE_OPERATION } },
  });
  f.client.prepareV2.mockRejectedValue(
    new TasksClientError("http", "already prepared", 409, "operation_in_progress"),
  );
  const context = {
    client: f.client as unknown as TasksClient,
    chain: { ...missingTasksChain, executeV2: f.execute },
    pending: f.pending,
    randomUUID: () => postKey,
    baseUrl: "https://tasks.example",
    signInHint: "test",
  };
  expect(
    await executeTaskV2(context, {
      ...f.input,
      write: { action: "fund" },
      policy,
      approval: { granted: true },
    }),
  ).toMatchObject({ ok: true, operation: { state: "confirmed" } });
  expect(f.client.prepareV2).not.toHaveBeenCalled();
  expect(f.sign).toHaveBeenCalledTimes(3);
  expect(fresh.registrations[0]).toBe(false);
  expect(fresh.registered()).toBe(true);
});

it.each(["bounty", "pool"] as const)(
  "checks the %s reward against the verified contract before a payout signature",
  async (shape) => {
    const f = await fixture(shape === "bounty" ? "v2-award-bounty" : "v2-pay-claim");
    const terms =
      shape === "bounty"
        ? {
            shape,
            bounty: { winners: 5, rewardPerWinnerBaseUnits: "20000000", deadlineAt: DEADLINE },
          }
        : {
            shape,
            pool: {
              rewardPerClaimBaseUnits: "20000000",
              budgetBaseUnits: "100000000",
              gate: "proven",
              verifier: "poster",
            },
          };
    Object.assign(f.view.workOrder, {
      terms,
      market: { ...f.view.workOrder.market, deadlineAt: DEADLINE },
    });
    const original = f.rpc.readContract.getMockImplementation()!;
    f.rpc.readContract.mockImplementation(async (call) => {
      if (["terms.rewardPerWinner", "rewardPerClaim"].includes(call.functionName)) return 30000000n;
      if (call.functionName === "terms.shape") return 1;
      if (call.functionName === "terms.winners") return 5;
      if (call.functionName === "verifier") return account.address;
      if (call.functionName === "gate") return 0;
      if (call.functionName === "deadline") return BigInt(Date.parse(DEADLINE) / 1000);
      return original(call);
    });
    f.prepared.operation.plan.data =
      shape === "bounty"
        ? encodeFunctionData({
            abi: bountyEscrowV2Abi,
            functionName: "awardBounty",
            args: [[WORKER], [`0x${"5e".repeat(32)}`]],
          })
        : encodeFunctionData({
            abi: bountyPoolV1Abi,
            functionName: "payClaim",
            args: [WORKER, `0x${"12".repeat(32)}`],
          });
    const write =
      shape === "bounty"
        ? { action: "award-bounty" as const, winners: [WORKER] }
        : { action: "pay-claim" as const, claimant: WORKER };
    await expect(f.execute({ ...f.input, write })).rejects.toThrow(/accepted|reward differs/u);
    expect(f.sign).not.toHaveBeenCalled();
    expect(f.rpc.sendRawTransaction).not.toHaveBeenCalled();
  },
);

describe("repair2: bind every registered action to its accepted order and role", () => {
  it.each(["different terms", "identical terms, different order salt"])(
    "refuses task A approval routed to registered escrow B with %s and the same poster",
    async (attack) => {
      const f = await fixture();
      const other = `0x${"ab".repeat(20)}` as const;
      f.view.workOrder.v2State.escrow = other;
      f.prepared.operation.plan.to = other;
      const original = f.rpc.readContract.getMockImplementation()!;
      f.rpc.readContract.mockImplementation(async (call) => {
        if (
          call.functionName === "termsHash" &&
          call.address?.toLowerCase() === other.toLowerCase() &&
          attack === "different terms"
        )
          return `0x${"ff".repeat(32)}`;
        // Both escrows are registered and have the same poster and money snapshot.
        return original(call);
      });
      await expect(f.execute(f.input)).rejects.toMatchObject({ code: "v2_plan_mismatch" });
      expect(f.sign).not.toHaveBeenCalled();
      expect(f.typedSign).not.toHaveBeenCalled();
      expect(f.rpc.sendRawTransaction).not.toHaveBeenCalled();
      await expect(readFile(f.input.ledgerPath)).rejects.toMatchObject({ code: "ENOENT" });
    },
  );

  it.each([
    { action: "approve", i: 0 },
    { action: "reject", i: 0, reason: "Revise the proof" },
    { action: "award", worker: WORKER },
    { action: "cancel-remainder" },
    { action: "submit", i: 0, proof: [{ preset: "text", value: "Proof text" }] },
    { action: "refund" },
    { action: "raise-dispute", i: 0, evidence: "Proof text" },
    { action: "counter-evidence", i: 0, evidence: "Proof text" },
    { action: "split", i: 0, toWorker: "1000000" },
  ] satisfies NonNullable<TaskV2ExecutionInput["write"]>[])(
    "refuses $action from a wallet without the required on-chain role",
    async (write) => {
      const f = await fixture();
      if (!["submit", "refund"].includes(write.action)) {
        f.view.workOrder.clientAddress = USDC;
        const original = f.rpc.readContract.getMockImplementation()!;
        f.rpc.readContract.mockImplementation(async (call) =>
          call.functionName === "terms.poster" ? USDC : original(call),
        );
      }
      await expect(f.execute({ ...f.input, write })).rejects.toThrow("on-chain role");
      expect(f.sign).not.toHaveBeenCalled();
      expect(f.typedSign).not.toHaveBeenCalled();
      expect(f.rpc.sendRawTransaction).not.toHaveBeenCalled();
    },
  );

  it("checks the on-chain party before signing split consent", async () => {
    const f = await fixture();
    f.view.workOrder.clientAddress = USDC;
    const original = f.rpc.readContract.getMockImplementation()!;
    f.rpc.readContract.mockImplementation(async (call) =>
      call.functionName === "terms.poster" ? USDC : original(call),
    );
    f.client.signV2.mockResolvedValue({
      kind: "eip712",
      signer: account.address,
      operationId: "sig_split",
      typedData: {
        domain: {
          name: "vAPI Tasks Escrow",
          version: "2",
          chainId: 84532,
          verifyingContract: state.escrow,
        },
        types: {},
        primaryType: "SplitConsent",
        message: {},
      },
    });
    await expect(
      f.execute({
        ...f.input,
        write: undefined,
        consent: { action: "split-consent", i: 0, toWorker: "1" },
      }),
    ).rejects.toThrow("on-chain role");
    expect(f.typedSign).not.toHaveBeenCalled();
  });
});

describe("repair2: fresh createEscrow → approve → fund funding", () => {
  it("creates the clone on the pinned factory, approves the clone and funds it", async () => {
    const f = await fixture("v2-approve-usdc");
    const fresh = freshFunding(f);
    f.client.getOrder.mockResolvedValue({
      ...f.view,
      workOrder: { ...f.view.workOrder, v2State: undefined },
    } as unknown as ReturnType<typeof fullView>);
    expect(await f.execute({ ...f.input, write: { action: "fund" } })).toMatchObject({
      ok: true,
      operation: { step: "v2-fund", state: "confirmed" },
      money: { escrow: state.escrow },
    });
    expect(fresh.registrations[0]).toBe(false);
    expect(fresh.registered()).toBe(true);
    expect(f.sign).toHaveBeenCalledTimes(3);
    const [creation, approval, funding] = f.sign.mock.calls.map(([tx]) => tx);
    expect(creation!.to).toBe(FACTORY);
    expect(decodeFunctionData({ abi: escrowFactoryV2Abi, data: creation!.data! })).toMatchObject({
      functionName: "createEscrow",
      args: creationArgs(),
    });
    expect(approval!.to).toBe(USDC);
    expect(funding!.to).toBe(state.escrow);
    expect(
      (await readSpendLedger(f.input.ledgerPath, new Date("2026-10-26T12:00:00Z"), f.input.wallet))
        .spentAtomic,
    ).toBe("100000000");
    expect(f.typedSign).not.toHaveBeenCalled();
  });

  it.each(["offer TTL", "objection window", "worker"])(
    "refuses a createEscrow plan that changes the locally accepted %s",
    async (changed) => {
      const f = await fixture("v2-approve-usdc");
      const creation = creationArgs();
      freshFunding(
        f,
        encodeFunctionData({
          abi: escrowFactoryV2Abi,
          functionName: "createEscrow",
          args: [
            {
              ...creation[0],
              ...(changed === "offer TTL"
                ? { offerTtl: 1n }
                : changed === "objection window"
                  ? { objectionWindow: 86400n }
                  : { worker: WORKER }),
            },
            creation[1],
            creation[2],
          ],
        }),
      );
      await expect(f.execute({ ...f.input, write: { action: "fund" } })).rejects.toMatchObject({
        code: "v2_plan_mismatch",
      });
      expect(f.sign).not.toHaveBeenCalled();
      expect(f.rpc.sendRawTransaction).not.toHaveBeenCalled();
      expect(f.typedSign).not.toHaveBeenCalled();
    },
  );
});

const POOL_CUTOFF = "2026-10-27T12:00:00Z";
function frozenPoolHash(
  order: { title: string; description: string },
  terms: Record<string, unknown>,
) {
  return keccak256(
    toHex(
      canonicalJson({
        version: "work-pool-terms-v2",
        title: order.title,
        description: order.description,
        terms,
      }),
    ),
  );
}

async function poolPayoutFixture(verifier: "poster" | "vapi", claimsCloseAt?: string) {
  const f = await fixture("v2-pay-claim");
  if (verifier === "vapi") f.view.workOrder.clientAddress = WORKER;
  const terms = {
    shape: "pool",
    ...(claimsCloseAt ? { claimsCloseAt } : {}),
    pool: {
      rewardPerClaimBaseUnits: "20000000",
      budgetBaseUnits: "100000000",
      gate: "proven",
      verifier,
    },
  };
  const termsHash = frozenPoolHash(f.view.workOrder, terms);
  Object.assign(f.view.workOrder, {
    terms,
    market: { ...f.view.workOrder.market, deadlineAt: DEADLINE },
  });
  const original = f.rpc.readContract.getMockImplementation()!;
  f.rpc.readContract.mockImplementation(async (call) => {
    if (call.functionName === "termsHash") return termsHash;
    if (call.functionName === "poster") return f.view.workOrder.clientAddress;
    if (call.functionName === "verifier") return account.address;
    if (call.functionName === "rewardPerClaim") return 20000000n;
    if (call.functionName === "deadline") return BigInt(Date.parse(DEADLINE) / 1000);
    if (call.functionName === "gate") return 0;
    return original(call);
  });
  f.prepared.operation.plan.data = encodeFunctionData({
    abi: bountyPoolV1Abi,
    functionName: "payClaim",
    args: [WORKER, `0x${"12".repeat(32)}`],
  });
  return f;
}

it("does not fall back to a wallet-only payout if the selected claim is refused", async () => {
  const f = await poolPayoutFixture("poster");
  f.client.prepareV2.mockRejectedValue(
    new TasksClientError("http", "Unavailable", 409, "claim_unavailable"),
  );
  const write = { action: "pay-claim" as const, claimant: WORKER, claim: selectedClaim };
  await expect(f.execute({ ...f.input, write })).rejects.toMatchObject({
    serverCode: "claim_unavailable",
  });
  expect(f.client.prepareV2).toHaveBeenCalledOnce();
  expect(f.client.prepareV2).toHaveBeenCalledWith(V2_WRITE_ORDER, write, expect.anything());
  expect(f.sign).not.toHaveBeenCalled();
});
it.each([
  "selected",
  "different proof",
  "wrong pool",
  "wrong payee",
  "missing",
  "duplicate",
  "empty proof",
  "missing reader",
] as const)("checks a selected pool claim before signing with %s", async (variant) => {
  const f = await poolPayoutFixture("poster");
  const first = [{ value: "first", preset: "text" }];
  const second = [{ value: "second", preset: "text" }];
  const row = {
    claimant: variant === "wrong payee" ? account.address : WORKER,
    claimId: selectedClaim,
    proof: variant === "empty proof" ? [] : second,
  };
  if (variant !== "missing reader")
    Object.assign(f.client, {
      poolClaims: vi.fn(async () => ({
        workOrderId: variant === "wrong pool" ? V2_WRITE_OPERATION : V2_WRITE_ORDER,
        claims: [
          { claimId: V2_WRITE_OPERATION, claimant: WORKER, proof: first },
          ...(variant === "missing" ? [] : [row]),
          ...(variant === "duplicate" ? [row] : []),
        ],
      })),
    });
  f.prepared.operation.plan.data = encodeFunctionData({
    abi: bountyPoolV1Abi,
    functionName: "payClaim",
    args: [
      WORKER,
      keccak256(toHex(canonicalJson(variant === "different proof" ? first : row.proof))),
    ],
  });
  const result = f.execute({
    ...f.input,
    write: { action: "pay-claim", claimant: WORKER, claim: selectedClaim },
  });
  if (variant === "selected") {
    await expect(result).resolves.toMatchObject({ ok: true });
    expect(f.sign).toHaveBeenCalledOnce();
    expect(f.client.prepareV2).toHaveBeenCalledWith(
      V2_WRITE_ORDER,
      { action: "pay-claim", claimant: WORKER, claim: selectedClaim },
      expect.anything(),
    );
  } else {
    await expect(result).rejects.toMatchObject({ code: "v2_plan_mismatch" });
    expect(f.sign).not.toHaveBeenCalled();
  }
  await noLedger(f);
});

it.each([
  ["poster", undefined],
  ["vapi", undefined],
  ["poster", POOL_CUTOFF],
  ["vapi", POOL_CUTOFF],
] as const)(
  "preserves a registered pool payout by its %s verifier with accepted terms",
  async (verifier, claimsCloseAt) => {
    const f = await poolPayoutFixture(verifier, claimsCloseAt);
    expect(
      await f.execute({ ...f.input, write: { action: "pay-claim", claimant: WORKER } }),
    ).toMatchObject({ ok: true, money: { gross: { usd: "20.00" }, escrow: state.escrow } });
    expect(f.sign).toHaveBeenCalledTimes(1);
    await noLedger(f);
  },
);

it.each([undefined, POOL_CUTOFF])("closes a vAPI ID pool with cutoff %s", async (cutoff) => {
  const f = await fixture("v2-close");
  const terms = {
    shape: "pool",
    ...(cutoff ? { claimsCloseAt: cutoff } : {}),
    pool: {
      rewardPerClaimBaseUnits: "20000000",
      budgetBaseUnits: "100000000",
      gate: "open",
      verifier: "poster",
      openCheck: "vapi-id",
    },
  };
  const termsHash = frozenPoolHash(f.view.workOrder, terms);
  Object.assign(f.view.workOrder, {
    terms,
    market: { ...f.view.workOrder.market, deadlineAt: DEADLINE },
  });
  const original = f.rpc.readContract.getMockImplementation()!;
  f.rpc.readContract.mockImplementation(async (call) => {
    if (call.functionName === "termsHash") return termsHash;
    if (call.functionName === "poster") return f.view.workOrder.clientAddress;
    if (call.functionName === "verifier") return account.address;
    if (call.functionName === "rewardPerClaim") return 20000000n;
    if (call.functionName === "deadline") return BigInt(Date.parse(DEADLINE) / 1000);
    if (call.functionName === "gate") return 1;
    if (call.functionName === "balanceOf") return 80000000n;
    return original(call);
  });
  f.prepared.operation.plan.data = encodeFunctionData({
    abi: bountyPoolV1Abi,
    functionName: "close",
  });
  expect(await f.execute({ ...f.input, write: { action: "close" } })).toMatchObject({
    ok: true,
    money: { gross: { usd: "80.00" } },
    operation: { step: "v2-close", state: "confirmed" },
  });
  expect(f.sign).toHaveBeenCalledTimes(1);
  await noLedger(f);
});

it.each([undefined, "2026-10-27T13:00:00Z"])(
  "refuses to close a pool when its frozen cutoff is replaced with %s",
  async (replacement) => {
    const f = await fixture("v2-close");
    const terms = {
      shape: "pool",
      pool: {
        rewardPerClaimBaseUnits: "20000000",
        budgetBaseUnits: "100000000",
        gate: "proven",
        verifier: "poster",
      },
    };
    const termsHash = frozenPoolHash(f.view.workOrder, { ...terms, claimsCloseAt: POOL_CUTOFF });
    Object.assign(f.view.workOrder, {
      terms: { ...terms, ...(replacement ? { claimsCloseAt: replacement } : {}) },
      market: { ...f.view.workOrder.market, deadlineAt: DEADLINE },
    });
    const original = f.rpc.readContract.getMockImplementation()!;
    f.rpc.readContract.mockImplementation(async (call) => {
      if (call.functionName === "termsHash") return termsHash;
      if (call.functionName === "rewardPerClaim") return 20000000n;
      if (call.functionName === "deadline") return BigInt(Date.parse(DEADLINE) / 1000);
      if (call.functionName === "gate") return 0;
      if (call.functionName === "verifier") return account.address;
      return original(call);
    });
    f.prepared.operation.plan.data = encodeFunctionData({
      abi: bountyPoolV1Abi,
      functionName: "close",
    });
    await expect(f.execute({ ...f.input, write: { action: "close" } })).rejects.toMatchObject({
      code: "v2_plan_mismatch",
    });
    expect(f.sign).not.toHaveBeenCalled();
    expect(f.rpc.sendRawTransaction).not.toHaveBeenCalled();
  },
);

it.each(["close", "pay-claim"] as const)(
  "refuses %s calldata with bytes beyond the decoded call",
  async (kind) => {
    const f = await fixture(kind === "close" ? "v2-close" : "v2-pay-claim");
    Object.assign(f.view.workOrder, {
      terms: {
        shape: "pool",
        pool: {
          rewardPerClaimBaseUnits: "20000000",
          budgetBaseUnits: "100000000",
          gate: "open",
          verifier: "poster",
          openCheck: "vapi-id",
        },
      },
      market: { ...f.view.workOrder.market, deadlineAt: DEADLINE },
    });
    const original = f.rpc.readContract.getMockImplementation()!;
    f.rpc.readContract.mockImplementation(async (call) => {
      if (call.functionName === "poster") return f.view.workOrder.clientAddress;
      if (call.functionName === "verifier") return account.address;
      if (call.functionName === "rewardPerClaim") return 20000000n;
      if (call.functionName === "deadline") return BigInt(Date.parse(DEADLINE) / 1000);
      if (call.functionName === "gate") return 1;
      if (call.functionName === "balanceOf") return 80000000n;
      return original(call);
    });
    const exact =
      kind === "close"
        ? encodeFunctionData({ abi: bountyPoolV1Abi, functionName: "close" })
        : encodeFunctionData({
            abi: bountyPoolV1Abi,
            functionName: "payClaim",
            args: [WORKER, `0x${"12".repeat(32)}`],
          });
    f.prepared.operation.plan.data = `${exact}deadbeef`;
    const write =
      kind === "close"
        ? { action: "close" as const }
        : { action: "pay-claim" as const, claimant: WORKER };
    await expect(f.execute({ ...f.input, write })).rejects.toThrow(/beyond the decoded call/u);
    expect(f.sign).not.toHaveBeenCalled();
  },
);

it("refuses to sign a pool close against a task escrow", async () => {
  const f = await fixture("v2-close");
  f.prepared.operation.plan.data = encodeFunctionData({
    abi: bountyPoolV1Abi,
    functionName: "close",
  });
  await expect(f.execute({ ...f.input, write: { action: "close" } })).rejects.toThrow();
  expect(f.sign).not.toHaveBeenCalled();
  expect(f.rpc.sendRawTransaction).not.toHaveBeenCalled();
});

// Hashes recorded from the hosted v2TermsFromOrder + freezeScopeTerms path on tasks-v1.
// The market budget is $20 per award; the frozen budget/milestone is $20 × winners.
const bountyTermsHashes = {
  1: "0x893c9023b664935b7337a4d46361f7f5d12ffafca2c7a370fc9f208956c04a4e",
  3: "0xcfaf5a1abdb1252d5656eab7058823f05cc746b1be842248b919e9f25b5cb160",
} as const;
async function bountyFixture(winners: 1 | 3, step: TaskV2OperationResponse["operation"]["step"]) {
  const f = await fixture(step);
  f.options.trustedV2Deployments = { 84532: { ...PIN, choiceWindowSeconds: 604800 } };
  const total = BigInt(winners) * 20000000n;
  Object.assign(f.view.workOrder, {
    terms: {
      shape: "bounty",
      bounty: {
        winners,
        rewardPerWinnerBaseUnits: "20000000",
        deadlineAt: DEADLINE,
        choiceWindowSeconds: 86400,
      },
    },
  });
  f.view.workOrder.market.budget.amountBaseUnits = "20000000";
  f.view.workOrder.v2State.totalBaseUnits = total.toString();
  f.view.workOrder.v2State.milestones[0]!.amountBaseUnits = total.toString();
  const bountyDeadline = BigInt(Date.parse(DEADLINE) / 1000);
  const args = [
    {
      ...creationArgs()[0],
      shape: 1,
      winners,
      rewardPerWinner: 20000000n,
      choiceWindow: 86400n,
      bountyDeadline,
      termsHash: bountyTermsHashes[winners],
    },
    [],
    keccak256(toHex(V2_WRITE_ORDER)),
  ] as const;
  const createData = encodeFunctionData({
    abi: escrowFactoryV2Abi,
    functionName: "createEscrow",
    args,
  });
  const original = f.rpc.readContract.getMockImplementation()!;
  f.rpc.readContract.mockImplementation(async (call) => {
    if (call.functionName === "terms.shape") return 1;
    if (call.functionName === "terms.winners") return winners;
    if (call.functionName === "terms.rewardPerWinner") return 20000000n;
    if (call.functionName === "terms.choiceWindow") return 86400n;
    if (call.functionName === "terms.bountyDeadline") return bountyDeadline;
    if (call.functionName === "terms.termsHash") return bountyTermsHashes[winners];
    if (call.functionName === "milestoneCount") throw new Error("A bounty clone has no milestones");
    return original(call);
  });
  return { ...f, args, createData };
}

describe("V2 bounty entry writes", () => {
  const proposalId = V2_WRITE_ORDER;
  async function entryFixture(action: "commit" | "withdraw", isBounty = true) {
    const step = action === "commit" ? "v2-commit-submission" : "v2-withdraw-submission";
    const f = isBounty ? await bountyFixture(1, step) : await fixture(step);
    const signedPayload = {
      version: "work-proposal-v1",
      workOrderId: V2_WRITE_ORDER,
      providerAddress: account.address.toLowerCase(),
      pricingModel: "fixed",
      milestones: [
        {
          version: "work-milestone-terms-v1",
          title: "Bounty entry",
          description: "Deliver evidence for this bounty.",
          acceptanceCriteria: ["Evidence for this bounty"],
          acceptanceWindowSeconds: 604800,
          budget: {
            network: "eip155:84532",
            asset: `eip155:84532/erc20:${USDC}`,
            amountBaseUnits: "20000000",
          },
          escrow: { protocol: "escrow-v1", contract: FACTORY },
          evidenceRules: { acceptedInputs: ["text"], exactCommitRequired: false },
        },
      ],
      kind: "submission" as const,
      proof: [{ kind: "url" as const, value: "https://example.test/entry" }],
    };
    const proposal = {
      id: proposalId,
      workOrderId: V2_WRITE_ORDER,
      providerAddress: account.address,
      state: "pending",
      signedPayload,
      signature: await account.signMessage({ message: canonicalJson(signedPayload) }),
    };
    // The hosted view can advertise a hash. The client must use the signed payload.
    Object.assign(f.view.workOrder, {
      version: "work-order-view-v1",
      role: "proposer",
      invitedProviderAddress: null,
      proposals: [proposal],
      v2State: { ...f.view.workOrder.v2State, submissionHash: zeroHash },
    });
    const expectedSubmissionHash = bountySubmissionHash(signedPayload);
    const write =
      action === "commit"
        ? { action: "commit-submission" as const, proposalId, expectedSubmissionHash }
        : { action: "withdraw-submission" as const };
    f.prepared.operation.plan.data = encodeFunctionData(
      action === "commit"
        ? {
            abi: bountyEscrowV2Abi,
            functionName: "commitSubmission",
            args: [expectedSubmissionHash],
          }
        : { abi: bountyEscrowV2Abi, functionName: "withdrawSubmission" },
    );
    const context = {
      client: f.options.client,
      chain: {
        ...missingTasksChain,
        available: true,
        executeV2: f.execute,
        signingAddress: account.address,
      },
      pending: f.pending,
      randomUUID: () => V2_WRITE_OPERATION,
      baseUrl: "https://tasks.example",
      signInHint: "Sign in.",
      sleep: f.sleep,
    };
    const run = () =>
      action === "commit"
        ? commitBountyEntryTask(context, f.input)
        : withdrawBountyCommitmentTask(context, f.input);
    return { ...f, context, run, proposal, write, step };
  }

  it.each(["commit", "withdraw"] as const)(
    "prepares, journals and confirms a bounty %s while Tasks is unavailable",
    async (action) => {
      const f = await entryFixture(action);
      f.client.deployment.mockResolvedValue({
        ...(await f.client.deployment()),
        configured: false,
      });
      await expect(f.run()).resolves.toMatchObject({
        ok: true,
        money: { gross: { baseUnits: "0" } },
        operation: { step: f.step, state: "confirmed" },
      });
      expect(f.client.prepareV2).toHaveBeenCalledExactlyOnceWith(
        V2_WRITE_ORDER,
        f.write,
        expect.objectContaining({ idempotencyKey: V2_WRITE_OPERATION }),
      );
      expect(f.sign).toHaveBeenCalledTimes(1);
      const tx = f.rpc.sendRawTransaction.mock.calls[0]![0].serializedTransaction;
      expect(parseTransaction(tx)).toMatchObject({
        to: state.escrow,
        data: f.prepared.operation.plan.data,
      });
      expect(await f.pending.get(V2_WRITE_OPERATION, f.step)).toMatchObject({ raw: tx });
      expect(f.client.operationV2.mock.calls.map(([, mode, body]) => [mode, body])).toEqual([
        ["recover", { step: f.step }],
        ["transaction", { step: f.step, transactionHash: keccak256(tx) }],
        ["reconcile", { step: f.step, transactionHash: keccak256(tx) }],
      ]);
      if (action === "withdraw")
        expect(f.rpc.readContract).toHaveBeenCalledWith(
          expect.objectContaining({
            functionName: "submissionCommitment",
            address: state.escrow,
            args: [account.address.toLowerCase()],
          }),
        );
    },
  );

  it("allowlists SDK withdrawal inputs before preparing or signing", async () => {
    const f = await entryFixture("withdraw");
    const reused: TaskV2ExecutionInput = {
      ...f.input,
      consent: { action: "split-consent", i: 0, toWorker: "1000000" },
      beforeSigning: vi.fn().mockRejectedValue(new Error("Unexpected signing callback")),
    };
    f.client.signV2.mockRejectedValue(new Error("Unexpected consent preparation"));
    await expect(withdrawBountyCommitmentTask(f.context, reused)).resolves.toMatchObject({
      ok: true,
      operation: { step: f.step, state: "confirmed" },
    });
    expect(f.client.signV2).not.toHaveBeenCalled();
    expect(reused.beforeSigning).not.toHaveBeenCalled();
    expect(f.client.prepareV2).toHaveBeenCalledWith(V2_WRITE_ORDER, f.write, expect.anything());
    expect(f.typedSign).not.toHaveBeenCalled();
  });

  it("prepares withdrawals independently for two wallets sharing one order journal", async () => {
    const first = await entryFixture("withdraw");
    vi.mocked(prepareTransactionRequest).mockRejectedValueOnce(new Error("RPC timed out"));
    await expect(first.run()).rejects.toMatchObject({ code: "chain_error" });
    const second = await entryFixture("withdraw");
    const signer = privateKeyToAccount(`0x${"78".repeat(32)}`);
    const operationId = V2_WRITE_ORDER;
    second.prepared.operation.id = operationId;
    second.prepared.operation.plan.operationId = operationId;
    second.prepared.operation.expectedActor = signer.address.toLowerCase() as Hex;
    second.prepared.operation.plan.from = signer.address.toLowerCase() as Hex;
    const context = {
      ...second.context,
      pending: first.pending,
      randomUUID: () => operationId,
      chain: {
        ...second.context.chain,
        signingAddress: signer.address,
        executeV2: createTaskV2Executor({
          ...second.options,
          account: signer,
          pending: first.pending,
        }),
      },
    };
    await expect(withdrawBountyCommitmentTask(context, second.input)).resolves.toMatchObject({
      ok: true,
      operation: { id: operationId, step: second.step, state: "confirmed" },
    });
    expect(second.client.prepareV2).toHaveBeenCalledOnce();
    await expect(first.run()).resolves.toMatchObject({
      ok: true,
      operation: { id: V2_WRITE_OPERATION, state: "confirmed" },
    });
    expect(first.client.prepareV2).toHaveBeenCalledOnce();
  });

  it.each([
    ["recover", "context"],
    ["abandon", "context"],
    // An SDK caller may hand the journal only to createTasksChain.
    ["recover", "chain"],
    ["abandon", "chain"],
    // Another session abandoned it; a local recover only reads the terminal state.
    ["abandoned elsewhere", "context"],
  ] as const)(
    "clears the matching withdrawal preparation after terminal %s with the journal on the %s",
    async (mode, journal) => {
      const f = await entryFixture("withdraw");
      f.context.randomUUID = vi
        .fn()
        .mockReturnValueOnce(V2_WRITE_OPERATION)
        .mockReturnValue(V2_WRITE_ORDER);
      if (mode !== "abandon")
        f.rpc.waitForTransactionReceipt.mockRejectedValueOnce(new Error("Receipt timed out"));
      else vi.mocked(prepareTransactionRequest).mockRejectedValueOnce(new Error("RPC timed out"));
      await expect(f.run()).rejects.toMatchObject({ code: "chain_error" });
      f.client.operationV2.mockResolvedValueOnce(
        mode === "recover"
          ? {
              ...f.prepared,
              recovered: true,
              scanComplete: true,
              operation: {
                ...f.prepared.operation,
                state: "confirmed",
                transactionHash: v2WriteConfirmed.operation.transactionHash,
              },
            }
          : mode === "abandoned elsewhere"
            ? {
                ...f.prepared,
                recovered: true,
                scanComplete: true,
                operation: { ...f.prepared.operation, state: "abandoned" },
              }
            : { orderId: V2_WRITE_ORDER, outcome: "abandoned", operation: null },
      );
      const recovery = {
        id: V2_WRITE_ORDER,
        operationId: V2_WRITE_OPERATION,
        step: f.step,
        abandon: mode === "abandon",
      };
      await recoverTaskV2(
        journal === "context"
          ? f.context
          : { ...f.context, pending: undefined, chain: createTasksChain(f.options) },
        recovery,
      );
      const nextOperation = V2_WRITE_ORDER;
      f.prepared.operation.id = nextOperation;
      f.prepared.operation.plan.operationId = nextOperation;
      // The fixture's next chain read returns an active commitment again.
      await expect(f.run()).resolves.toMatchObject({
        ok: true,
        operation: { id: nextOperation, step: f.step, state: "confirmed" },
      });
      expect(f.client.prepareV2.mock.calls.map(([, , record]) => record.idempotencyKey)).toEqual([
        V2_WRITE_OPERATION,
        V2_WRITE_ORDER,
      ]);
      expect(f.sign).toHaveBeenCalledTimes(mode === "abandon" ? 1 : 2);
    },
  );

  it.each(["commit", "withdraw"] as const)(
    "refuses a %s clearly when an entrant's view hides the location behind the frozen hash",
    async (action) => {
      const f = await entryFixture(action);
      f.view.workOrder.clientAddress = WORKER;
      const projectedView = f.view as unknown as GetOrderResponse;
      const privateView = structuredClone(projectedView);
      Object.assign(privateView.workOrder.terms!, { location: { lat: 52.37, lng: 4.89 } });
      const frozenHash = acceptedV2TermsHash(privateView, PIN, 604800n);
      expect(frozenHash).not.toBe(bountyTermsHashes[1]);
      const read = f.rpc.readContract.getMockImplementation()!;
      f.rpc.readContract.mockImplementation(async (call) => {
        if (call.functionName === "terms.poster") return WORKER;
        if (call.functionName === "terms.termsHash") return frozenHash;
        if (call.functionName === "predictBountyEscrow") {
          return call.args?.[2] === keccak256(toHex(V2_WRITE_ORDER)) &&
            (call.args[0] as { termsHash: Hex }).termsHash === frozenHash
            ? state.escrow
            : zeroAddress;
        }
        return read(call);
      });
      // The client cannot reproduce the escrow's terms hash from this view, so it signs
      // nothing and says why instead of trusting the clone's own hash.
      await expect(f.run()).rejects.toMatchObject({
        code: "bounty_terms_hidden",
        message: expect.stringContaining("Nothing was signed"),
      });
      expect(f.sign).not.toHaveBeenCalled();
    },
  );

  it("selects only a pending entry, as stored-entry withdrawal does", async () => {
    const f = await entryFixture("commit");
    const view = f.view as unknown as GetOrderResponse;
    const proposals = (view.workOrder as { proposals: { id: string; state: string }[] }).proposals;
    const rejectedId = "33333333-3333-4333-8333-333333333333";
    proposals.unshift({ ...proposals[0]!, id: rejectedId, state: "rejected" });
    await expect(signedBountyEntry(view, V2_WRITE_ORDER, account.address)).resolves.toMatchObject({
      proposalId,
    });
    await expect(
      signedBountyEntry(view, V2_WRITE_ORDER, account.address, rejectedId),
    ).rejects.toThrow("not an active submission");
  });

  it("recomputes the commitment from a fresh view right before signing", async () => {
    const f = await entryFixture("commit");
    // Reads: the task, the executor's order view, then any later read. The entrant withdraws
    // the stored entry after the executor's view, for example while hosted recovery scans.
    let reads = 0;
    f.client.getOrder.mockImplementation(async () => {
      const view = structuredClone(f.view);
      if (++reads >= 3)
        (view.workOrder as unknown as { proposals: { state: string }[] }).proposals[0]!.state =
          "withdrawn";
      return view;
    });
    await expect(f.run()).rejects.toThrow("not an active submission");
    expect(f.sign).not.toHaveBeenCalled();
  });

  it("refuses a bounty entry write on a journal that cannot clear it, before preparing", async () => {
    const f = await entryFixture("withdraw");
    const journal = { ...f.pending, completeBountyEntryPreparation: undefined };
    await expect(
      createTaskV2Executor({ ...f.options, pending: journal })({
        ...f.input,
        write: { action: "withdraw-submission" },
      }),
    ).rejects.toThrow("cannot clear finished bounty entry steps");
    expect(f.client.prepareV2).not.toHaveBeenCalled();
  });

  it("refuses a commit action that lacks the locally computed entry hash", () => {
    // Without it the plan guard has nothing to bind the calldata to.
    expect(taskV2ActionSchema.safeParse({ action: "commit-submission", proposalId }).success).toBe(
      false,
    );
  });

  it("rejects a hosted plan carrying a different entry hash", async () => {
    const f = await entryFixture("commit");
    f.prepared.operation.plan.data = encodeFunctionData({
      abi: bountyEscrowV2Abi,
      functionName: "commitSubmission",
      args: [`0x${"23".repeat(32)}`],
    });
    await expect(f.run()).rejects.toMatchObject({
      code: "v2_plan_mismatch",
      message: expect.stringContaining("arguments"),
    });
    expect(f.sign).not.toHaveBeenCalled();
  });

  it("recomputes the hash even when the lower-level executor receives a matching caller and plan hash", async () => {
    const f = await entryFixture("commit");
    const expectedSubmissionHash = `0x${"23".repeat(32)}` as const;
    f.prepared.operation.plan.data = encodeFunctionData({
      abi: bountyEscrowV2Abi,
      functionName: "commitSubmission",
      args: [expectedSubmissionHash],
    });
    await expect(
      executeTaskV2(f.context, {
        ...f.input,
        write: { action: "commit-submission", proposalId, expectedSubmissionHash },
      }),
    ).rejects.toMatchObject({
      code: "v2_plan_mismatch",
      message: expect.stringContaining("locally verified signed bounty entry"),
    });
    expect(f.sign).not.toHaveBeenCalled();
  });

  it.each(["commit", "withdraw"] as const)(
    "reuses the signed %s bytes after a broadcast timeout",
    async (action) => {
      const f = await entryFixture(action);
      f.rpc.sendRawTransaction.mockRejectedValueOnce(new Error("Broadcast timed out"));
      await expect(f.run()).rejects.toMatchObject({
        code: "chain_error",
        details: { operation: { step: f.step, state: "submitted" } },
      });
      const serializedTransaction =
        f.rpc.sendRawTransaction.mock.calls[0]![0].serializedTransaction;
      expect(await f.pending.get(V2_WRITE_OPERATION, f.step)).toMatchObject({
        raw: serializedTransaction,
      });
      await expect(f.run()).resolves.toMatchObject({
        ok: true,
        operation: { step: f.step, state: "confirmed" },
      });
      expect(f.rpc.sendRawTransaction).toHaveBeenNthCalledWith(2, { serializedTransaction });
      expect(f.client.prepareV2).toHaveBeenCalledTimes(1);
      expect(f.sign).toHaveBeenCalledTimes(1);
    },
  );

  it("rejects a substituted stored payload even when the hosted hash and entry metadata agree", async () => {
    const f = await entryFixture("commit");
    f.proposal.signedPayload.proof[0]!.value = "https://example.test/substituted";
    await expect(f.run()).rejects.toMatchObject({
      code: "v2_plan_mismatch",
      message: expect.stringContaining("signature"),
    });
    expect(f.client.prepareV2).not.toHaveBeenCalled();
    expect(f.sign).not.toHaveBeenCalled();
  });

  it("refuses to commit another wallet's proposal ID", async () => {
    const f = await entryFixture("commit");
    Object.assign(f.proposal, { providerAddress: WORKER });
    await expect(
      commitBountyEntryTask(f.context, { ...f.input, proposalId }),
    ).rejects.toMatchObject({
      code: "invalid_input",
      message: expect.stringContaining("acting wallet"),
    });
    expect(f.client.prepareV2).not.toHaveBeenCalled();
  });

  it.each(["commit", "withdraw"] as const)(
    "rejects a %s plan aimed at the wrong escrow",
    async (action) => {
      const f = await entryFixture(action);
      f.prepared.operation.plan.to = WORKER;
      await expect(f.run()).rejects.toMatchObject({
        code: "v2_plan_mismatch",
        message: expect.stringContaining("destination"),
      });
      expect(f.sign).not.toHaveBeenCalled();
    },
  );

  it.each(["commit", "withdraw"] as const)("rejects a %s for a non-bounty", async (action) => {
    const f = await entryFixture(action, false);
    await expect(f.run()).rejects.toMatchObject({
      code: "v2_plan_mismatch",
      message: expect.stringContaining("bounty"),
    });
    expect(f.sign).not.toHaveBeenCalled();
  });

  it("rejects withdrawal when the trusted chain reports no active commitment", async () => {
    const f = await entryFixture("withdraw");
    const original = f.rpc.readContract.getMockImplementation()!;
    f.rpc.readContract.mockImplementation(async (call) =>
      call.functionName === "submissionCommitment" ? [zeroHash, 0n, false] : original(call),
    );
    await expect(f.run()).rejects.toMatchObject({
      code: "v2_plan_mismatch",
      message: expect.stringContaining("no active"),
    });
    expect(f.sign).not.toHaveBeenCalled();
  });

  it("rejects a hosted withdrawal selector with trailing calldata", async () => {
    const f = await entryFixture("withdraw");
    f.prepared.operation.plan.data = `${f.prepared.operation.plan.data}${"00".repeat(32)}`;
    await expect(f.run()).rejects.toMatchObject({ code: "v2_plan_mismatch" });
    expect(f.sign).not.toHaveBeenCalled();
  });

  it("reports a hosted no-commitment response without signing or keeping a stale preparation", async () => {
    const f = await entryFixture("withdraw");
    f.client.prepareV2.mockResolvedValueOnce({
      kind: "withdrawal-complete",
      orderId: V2_WRITE_ORDER,
      noCommitment: true,
    });
    await expect(f.run()).rejects.toMatchObject({ code: "submission_missing" });
    expect(f.sign).not.toHaveBeenCalled();
    await expect(f.run()).resolves.toMatchObject({ ok: true });
    expect(f.client.prepareV2).toHaveBeenCalledTimes(2);
  });

  it.each(["commit", "withdraw"] as const)(
    "recovers and abandons the hosted %s step through the client transport",
    async (action) => {
      const f = await entryFixture(action);
      const fetch = vi.fn(async (resource: RequestInfo | URL, init?: RequestInit) =>
        new Request(resource, init).url.endsWith("/recover")
          ? Response.json({
              ...asHosted({
                ...f.prepared,
                operation: {
                  ...f.prepared.operation,
                  state: "confirmed",
                  transactionHash: v2WriteConfirmed.operation.transactionHash,
                },
              }),
              recovered: true,
              scanComplete: true,
            })
          : Response.json({ orderId: V2_WRITE_ORDER, outcome: "abandoned", operation: null }),
      );
      const wire = createTasksClient({ baseUrl: f.context.baseUrl, fetch });
      const context = {
        ...f.context,
        client: { ...f.context.client, operationV2: wire.operationV2 },
      };
      const input = { id: V2_WRITE_ORDER, operationId: V2_WRITE_OPERATION, step: f.step };
      await expect(recoverTaskV2(context, input)).resolves.toMatchObject({
        recovered: true,
        operation: { step: f.step, state: "confirmed" },
      });
      await expect(recoverTaskV2(context, { ...input, abandon: true })).resolves.toMatchObject({
        outcome: "abandoned",
        operation: null,
      });
      for (const [index, mode] of ["recover", "abandon"].entries()) {
        const req = new Request(...fetch.mock.calls[index]!);
        expect(req.url).toBe(
          `${f.context.baseUrl}/v1/work-operations/${V2_WRITE_OPERATION}/${mode}`,
        );
        expect(await req.json()).toMatchObject({ step: f.step });
      }
      expect(f.sign).not.toHaveBeenCalled();
    },
  );
});

describe("repair3: accepted bounty windows and aggregate funding", () => {
  it.each([1, 3] as const)(
    "matches the hosted frozen aggregate-budget hash for %i winners",
    async (winners) => {
      const f = await bountyFixture(winners, "v2-fund");
      expect(
        acceptedV2TermsHash(
          f.view as unknown as import("./types.js").GetOrderResponse,
          PIN,
          604800n,
        ),
      ).toBe(bountyTermsHashes[winners]);
    },
  );
  it.each([1, 3] as const)(
    "funds a registered bounty with %i winners and a per-award market budget",
    async (winners) => {
      const f = await bountyFixture(winners, "v2-fund");
      expect(await f.execute({ ...f.input, write: { action: "fund" } })).toMatchObject({
        ok: true,
        money: { gross: { baseUnits: String(winners * 20000000) } },
      });
      expect(f.sign).toHaveBeenCalledTimes(1);
    },
  );
  it.each([1, 3] as const)(
    "awards a registered bounty with %i winners and a per-award market budget",
    async (winners) => {
      const f = await bountyFixture(winners, "v2-award-bounty");
      const addresses = [WORKER, RESOLVER, USDC].slice(0, winners);
      f.prepared.operation.plan.to = state.escrow;
      f.prepared.operation.plan.data = encodeFunctionData({
        abi: bountyEscrowV2Abi,
        functionName: "awardBounty",
        args: [addresses, addresses.map(() => `0x${"5e".repeat(32)}` as const)],
      });
      expect(
        await f.execute({ ...f.input, write: { action: "award-bounty", winners: addresses } }),
      ).toMatchObject({ ok: true, money: { gross: { baseUnits: String(winners * 20000000) } } });
      expect(f.sign).toHaveBeenCalledTimes(1);
    },
  );
  it.each([1, 3] as const)(
    "fresh funding for %i winners preserves the accepted one-day choice window over the seven-day pin",
    async (winners) => {
      const f = await bountyFixture(winners, "v2-approve-usdc");
      const fresh = freshFunding(f, f.createData);
      expect(await f.execute({ ...f.input, write: { action: "fund" } })).toMatchObject({
        ok: true,
      });
      const prediction = f.rpc.readContract.mock.calls.find(
        ([call]) => call.functionName === "predictBountyEscrow",
      )![0];
      expect(prediction.args).toEqual(f.args);
      expect(fresh.registrations[0]).toBe(false);
      expect(fresh.registered()).toBe(true);
      expect(f.sign).toHaveBeenCalledTimes(3);
    },
  );
  it.each(["offerTtl", "reviewWindow", "choiceWindow"] as const)(
    "refuses a registered bounty whose %s conflicts with accepted windows",
    async (field) => {
      const f = await bountyFixture(1, "v2-award-bounty");
      const original = f.rpc.readContract.getMockImplementation()!;
      f.rpc.readContract.mockImplementation(async (call) =>
        call.functionName === `terms.${field}`
          ? field === "reviewWindow"
            ? 86400n
            : 604800n
          : original(call),
      );
      f.prepared.operation.plan.to = state.escrow;
      f.prepared.operation.plan.data = encodeFunctionData({
        abi: bountyEscrowV2Abi,
        functionName: "awardBounty",
        args: [[WORKER], [`0x${"5e".repeat(32)}`]],
      });
      await expect(
        f.execute({ ...f.input, write: { action: "award-bounty", winners: [WORKER] } }),
      ).rejects.toMatchObject({ code: "v2_plan_mismatch" });
      expect(f.sign).not.toHaveBeenCalled();
    },
  );
  it("refuses a seven-day creation plan when the accepted bounty choice window is one day", async () => {
    const f = await bountyFixture(1, "v2-create-escrow");
    f.prepared.operation.plan.to = FACTORY;
    f.prepared.operation.plan.data = encodeFunctionData({
      abi: escrowFactoryV2Abi,
      functionName: "createEscrow",
      args: [{ ...f.args[0], choiceWindow: 604800n }, f.args[1], f.args[2]],
    });
    await expect(f.execute({ ...f.input, write: { action: "fund" } })).rejects.toMatchObject({
      code: "v2_plan_mismatch",
    });
    expect(f.sign).not.toHaveBeenCalled();
  });
});

describe("durable locally accepted V2 target", () => {
  it.each([false, true])(
    "persists %s split consent before failed confirmation and survives restart",
    async (split) => {
      const f = await consentFixture(split);
      f.client.confirmV2Signature.mockRejectedValueOnce(new Error("confirmation unavailable"));
      await expect(f.execute({ ...f.input, write: undefined, consent: f.consent })).rejects.toThrow(
        "The prepared V2 step did not complete",
      );
      expect(f.typedSign).toHaveBeenCalledOnce();
      const restarted = createPendingTransactions(f.home);
      expect(await restarted.v2Target!(f.input.id)).toEqual({
        chainId: 84532,
        escrow: state.escrow.toLowerCase(),
        termsHash: f.typedData.message.termsHash,
      });
      f.prepared.operation.step = f.prepared.operation.plan.step = "v2-bump-consent-nonce";
      f.prepared.operation.plan.data = encodeFunctionData({
        abi: escrowV2Abi,
        functionName: "bumpConsentNonce",
        args: [7n],
      });
      const result = await createTaskV2Executor({ ...f.options, pending: restarted })({
        ...f.input,
        write: { action: "bump-consent-nonce", newNonce: "7" },
      });
      expect(result.ok).toBe(true);
      expect(f.sign).toHaveBeenCalledOnce();
    },
  );

  it("refuses revocation without local acceptance", async () => {
    const f = await fixture();
    await expect(
      f.execute({ ...f.input, write: { action: "bump-consent-nonce", newNonce: "7" } }),
    ).rejects.toThrow("locally accepted consent target binding");
    expect(f.sign).not.toHaveBeenCalled();
    expect(f.typedSign).not.toHaveBeenCalled();
  });

  it("refuses a consent on another chain after local acceptance", async () => {
    const f = await consentFixture();
    await f.execute({ ...f.input, write: undefined, consent: f.consent });
    f.typedSign.mockClear();
    f.typedData.domain.chainId = 8453;
    await expect(
      createTaskV2Executor({ ...f.options, pending: createPendingTransactions(f.home) })({
        ...f.input,
        write: undefined,
        consent: f.consent,
      }),
    ).rejects.toMatchObject({
      code: "v2_plan_mismatch",
      message: "The V2 chain differs from the locally accepted target binding.",
    });
    expect(f.typedSign).not.toHaveBeenCalled();
    expect(f.rpc.sendRawTransaction).not.toHaveBeenCalled();
  });

  it("refuses consent if its local binding cannot be saved", async () => {
    const f = await consentFixture();
    vi.spyOn(f.pending, "bindV2Target").mockRejectedValueOnce(new Error("disk full"));
    await expect(f.execute({ ...f.input, write: undefined, consent: f.consent })).rejects.toThrow(
      "The prepared V2 step did not complete",
    );
    expect(f.typedSign).not.toHaveBeenCalled();
    expect(f.client.confirmV2Signature).not.toHaveBeenCalled();
  });

  it.each([
    "bump-consent-nonce",
    "close-rejected",
    "prune-reviewer",
    "prune-reviewers",
    "split",
    "award-consent",
    "split-consent",
  ] as const)(
    "refuses consistent genuine clone and hosted terms substitution for %s after consent",
    async (verb) => {
      const f = await consentFixture(verb === "split" || verb === "split-consent");
      await f.execute({ ...f.input, write: undefined, consent: f.consent });
      f.sign.mockClear();
      f.typedSign.mockClear();
      const clone = `0x${"ab".repeat(20)}` as Hex;
      f.view.workOrder.v2State.escrow = clone;
      f.view.workOrder.terms.milestones[0]!.acceptance = "Changed accepted deliverable";
      const original = f.rpc.readContract.getMockImplementation()!;
      f.rpc.readContract.mockImplementation(async (call) =>
        call.functionName === "predictEscrow"
          ? clone
          : call.functionName === "terms.worker"
            ? account.address
            : original(call),
      );
      // The pinned factory recognizes the substituted clone and predicts it using
      // the changed terms. Its on-chain terms hash agrees with the hosted metadata.
      const termsHash = acceptedV2TermsHash(
        f.view as unknown as import("./types.js").GetOrderResponse,
        PIN,
        604800n,
      );
      expect(await f.rpc.readContract({ functionName: "isEscrow", args: [clone] })).toBe(true);
      expect(await f.rpc.readContract({ functionName: "terms.termsHash", address: clone })).toBe(
        termsHash,
      );
      const consent =
        verb === "award-consent"
          ? { action: verb }
          : verb === "split-consent"
            ? { action: verb, i: 0, toWorker: "1" }
            : undefined;
      if (consent) {
        const fresh = await consentFixture(verb === "split-consent");
        const intent = await fresh.client.signV2();
        intent.typedData.domain.verifyingContract = clone;
        intent.typedData.message.escrow = clone;
        intent.typedData.message.termsHash = termsHash;
        f.client.signV2.mockResolvedValue(intent);
      } else if (verb !== "award-consent" && verb !== "split-consent") {
        const write: TaskV2Action =
          verb === "bump-consent-nonce"
            ? { action: verb, newNonce: "7" }
            : verb === "close-rejected"
              ? { action: verb, i: 0 }
              : verb === "split"
                ? { action: verb, i: 0, toWorker: "1" }
                : verb === "prune-reviewer"
                  ? { action: verb, reviewer: WORKER }
                  : { action: "prune-reviewers", reviewers: [WORKER] };
        const functionName = {
          "bump-consent-nonce": "bumpConsentNonce",
          "close-rejected": "closeRejected",
          split: "resolveWithSplit",
          "prune-reviewer": "pruneReviewer",
          "prune-reviewers": "pruneReviewers",
        }[verb];
        const args =
          verb === "bump-consent-nonce"
            ? [7n]
            : verb === "close-rejected"
              ? [0]
              : verb === "split"
                ? [0, 1n, "0x"]
                : verb === "prune-reviewer"
                  ? [WORKER]
                  : [[WORKER]];
        const prune = verb.startsWith("prune-");
        f.prepared.operation.step = f.prepared.operation.plan.step = `v2-${verb}`;
        f.prepared.operation.plan.to = prune ? USDC : clone;
        f.prepared.operation.plan.data = encodeFunctionData({
          abi: (prune ? reviewerRegistryV2Abi : escrowV2Abi) as Abi,
          functionName,
          args,
        });
        f.input.write = write;
      }
      const execute = createTaskV2Executor({
        ...f.options,
        pending: createPendingTransactions(f.home),
      });
      await expect(
        execute({ ...f.input, ...(consent ? { write: undefined, consent } : {}) }),
      ).rejects.toMatchObject({
        code: "v2_plan_mismatch",
        message: expect.stringContaining("locally accepted target binding"),
      });
      expect(f.sign).not.toHaveBeenCalled();
      expect(f.typedSign).not.toHaveBeenCalled();
      expect(f.rpc.sendRawTransaction).not.toHaveBeenCalled();
    },
  );
});

describe("awardable funding deadlines", () => {
  it.each(["creation", "funding"] as const)(
    "refuses a twenty-minute milestone before %s",
    async (stage) => {
      const f = await fixture("v2-fund");
      const deadline = NOW_SECONDS + 1200n;
      f.view.workOrder.terms.milestones[0]!.deadlineAt = new Date(
        Number(deadline) * 1000,
      ).toISOString();
      const args = creationArgs(f.view);
      const updated = [args[0], [{ ...args[1][0], deadline }], args[2]] as const;
      if (stage === "creation")
        freshFunding(
          f,
          encodeFunctionData({
            abi: escrowFactoryV2Abi,
            functionName: "createEscrow",
            args: updated,
          }),
        );
      const read = f.rpc.readContract.getMockImplementation()!;
      f.rpc.readContract.mockImplementation(async (call) =>
        call.functionName === "milestone"
          ? { ...((await read(call)) as object), deadline }
          : read(call),
      );
      await expect(f.execute({ ...f.input, write: { action: "fund" } })).rejects.toThrow(
        /MIN_WORK_TIME.*3600.*chain clock/u,
      );
      expect(f.sign).not.toHaveBeenCalled();
      expect(f.typedSign).not.toHaveBeenCalled();
      expect(f.rpc.sendRawTransaction).not.toHaveBeenCalled();
      await expect(readFile(f.input.ledgerPath)).rejects.toMatchObject({ code: "ENOENT" });
      expect(f.rpc.readContract.mock.calls).toContainEqual([
        expect.objectContaining({
          functionName: "MIN_WORK_TIME",
          address: stage === "creation" ? IMPLEMENTATION : state.escrow,
        }),
      ]);
    },
  );

  it("uses the deployed minimum, checks every milestone and rereads the chain clock", async () => {
    const f = await fixture("v2-fund");
    f.view.workOrder.v2State.milestones = ["80000000", "20000000"].map((amountBaseUnits) => ({
      amountBaseUnits,
      status: "pending",
      dispute: undefined,
    }));
    f.view.workOrder.terms.milestones = [7200n, 5400n].map((seconds, i) => ({
      index: i + 1,
      amountBaseUnits: i ? "20000000" : "80000000",
      acceptance: "Work",
      deadlineAt: new Date(Number(NOW_SECONDS + seconds) * 1000).toISOString(),
    }));
    const read = f.rpc.readContract.getMockImplementation()!;
    f.rpc.readContract.mockImplementation(async (call) =>
      call.functionName === "MIN_WORK_TIME"
        ? 5400n
        : call.functionName === "milestone"
          ? {
              ...((await read(call)) as object),
              deadline: NOW_SECONDS + (Number(call.args![0]) ? 5400n : 7200n),
            }
          : read(call),
    );
    f.rpc.getBlock.mockResolvedValue({ timestamp: NOW_SECONDS + 1n });
    await expect(f.execute({ ...f.input, write: { action: "fund" } })).rejects.toThrow(
      /MIN_WORK_TIME.*5400/u,
    );
    expect(f.sign).not.toHaveBeenCalled();
  });
});

it("rechecks deadline headroom after approval before signing a redeemable funding authorization", async () => {
  const f = await fixture("v2-fund");
  const deadline = NOW_SECONDS + 3601n;
  f.view.workOrder.terms.milestones[0]!.deadlineAt = new Date(
    Number(deadline) * 1000,
  ).toISOString();
  const read = f.rpc.readContract.getMockImplementation()!;
  f.rpc.readContract.mockImplementation(async (call) =>
    call.functionName === "milestone"
      ? { ...((await read(call)) as object), deadline }
      : read(call),
  );
  f.client.prepareV2.mockResolvedValue({
    kind: "eip712",
    signer: account.address,
    operationId: `sig_${V2_WRITE_OPERATION}`,
    escrow: state.escrow,
    typedData: {
      domain: { name: "USD Coin", version: "2", chainId: 84532, verifyingContract: USDC },
      primaryType: "ReceiveWithAuthorization",
      types: {
        ReceiveWithAuthorization: [
          { name: "from", type: "address" },
          { name: "to", type: "address" },
          { name: "value", type: "uint256" },
          { name: "validAfter", type: "uint256" },
          { name: "validBefore", type: "uint256" },
          { name: "nonce", type: "bytes32" },
        ],
      },
      message: {
        from: account.address,
        to: state.escrow,
        value: "100000000",
        validAfter: "0",
        validBefore: (NOW_SECONDS + 300n).toString(),
        nonce: `0x${"12".repeat(32)}`,
      },
    },
  });
  const ask = vi.fn(async () => {
    f.rpc.getBlock.mockResolvedValue({ timestamp: NOW_SECONDS + 2n });
    return true;
  });
  await expect(
    f.execute({
      ...f.input,
      write: { action: "fund" },
      policy: { ...f.input.policy, approveAboveUsd: 1 },
      approval: { ask },
    }),
  ).rejects.toThrow(/MIN_WORK_TIME.*chain clock/u);
  expect(ask).toHaveBeenCalledOnce();
  expect(f.sign).not.toHaveBeenCalled();
  expect(f.typedSign).not.toHaveBeenCalled();
  expect(f.client.confirmV2Signature).not.toHaveBeenCalled();
  expect(f.rpc.sendRawTransaction).not.toHaveBeenCalled();
  await expect(readFile(f.input.ledgerPath)).rejects.toMatchObject({ code: "ENOENT" });
});

/**
 * Base mainnet (chain 8453) with the built-in pin and no local override. Every other test in
 * this file runs on chain 84532 with `configured: true`, which is how 0.16.0 shipped an executor
 * that refused every signed step against production.
 */
const BASE = TRUSTED_TASKS_V2_DEPLOYMENTS[8453]!;
/** The production body of GET /api/tasks/readiness on 2026-11-25, byte for byte. */
const READINESS_UNAVAILABLE =
  '{"configured":false,"chainId":8453,"network":"eip155:8453","networkLabel":"Base","feeBp":null,"explorerUrl":null,"capabilities":{"erc3009Funding":false,"vapiVerify":false},"eip3009Domain":null}';
/** A V2-only deployment in the existing `configured: true` response shape. */
const READINESS_V2_ONLY = JSON.stringify({
  configured: true,
  chainId: 8453,
  network: "eip155:8453",
  networkLabel: "Base",
  feeBp: 0,
  explorerUrl: "https://basescan.org",
  escrowContract: BASE.escrowFactoryV2.toLowerCase(),
  feeRouter: `0x${"0f".repeat(20)}`,
  usdc: BASE.usdc.toLowerCase(),
  capabilities: { erc3009Funding: true, vapiVerify: false },
  eip3009Domain: {
    name: "USD Coin",
    version: "2",
    chainId: 8453,
    verifyingContract: BASE.usdc.toLowerCase(),
  },
  maxEscrowAmountBaseUnits: "5000000000",
  defaults: { workDurationSeconds: 604800 },
  verifyReviewPriceBaseUnits: null,
});
const BASE_USDC = BASE.usdc.toLowerCase() as `0x${string}`;
const FUND_VERB = `v2:${canonicalJson({ action: "fund" })}`;
/** Moves a fixture to chain 8453: the built-in pin, a 0% fee, and readiness through the real schema. */
function onBase(f: Awaited<ReturnType<typeof fixture>>, readiness: string) {
  f.options.trustedV2Deployments = {};
  f.rpc.getChainId.mockResolvedValue(8453);
  f.prepared.operation.plan.chainId = 8453;
  f.prepared.operation.plan.network = "eip155:8453";
  f.view.workOrder.market.budget.network = "eip155:8453";
  f.view.workOrder.v2State.feeBp = 0;
  const read = f.rpc.readContract.getMockImplementation()!;
  f.rpc.readContract.mockImplementation(async (call) => {
    const pool = f.view.workOrder.terms.shape === "pool";
    switch (call.functionName) {
      case "paymentToken":
      case "USDC":
        return BASE.usdc;
      case "FACTORY":
        return pool ? BASE.bountyPoolFactoryV1 : BASE.escrowFactoryV2;
      case "DISPUTE_RESOLVER":
        return BASE.disputeResolverV3;
      case "terms.offerTtl":
        return 604800n;
      case "terms.feeBp":
      case "feeBp":
        return 0;
      case "terms.termsHash":
      case "termsHash":
        return acceptedV2TermsHash(
          f.view as unknown as import("./types.js").GetOrderResponse,
          BASE,
          pool ? 0n : 604800n,
        );
      case "owed":
        return 5_000_000n;
      default:
        return read(call);
    }
  });
  // The body goes through the client's own response schema, as it does in production.
  const served = createTasksClient({
    baseUrl: "https://api.example",
    fetch: async () => new Response(readiness, { headers: { "content-type": "application/json" } }),
  });
  f.client.deployment.mockImplementation((() => served.deployment()) as never);
  return f;
}
function nothingLeftTheMachine(f: Awaited<ReturnType<typeof fixture>>) {
  expect(f.typedSign).not.toHaveBeenCalled();
  expect(f.sign).not.toHaveBeenCalled();
  expect(f.client.confirmV2Signature).not.toHaveBeenCalled();
  expect(f.rpc.sendRawTransaction).not.toHaveBeenCalled();
}
const noLedger = (f: Awaited<ReturnType<typeof fixture>>) =>
  expect(readFile(f.input.ledgerPath)).rejects.toMatchObject({ code: "ENOENT" });
/** The hosted answer to a signed funding authorization: fundWithAuthorization on the clone. */
function authorizedFunding(
  f: Awaited<ReturnType<typeof fixture>>,
  chainId = 84532,
  usdc?: `0x${string}`,
) {
  const intent = fundingIntent(chainId, usdc);
  serveAuthorizedFunding(f, intent);
  return intent;
}

function serveAuthorizedFunding(
  f: Awaited<ReturnType<typeof fixture>>,
  intent: ReturnType<typeof fundingIntent>,
) {
  f.client.prepareV2.mockResolvedValue(intent);
  f.client.confirmV2Signature.mockImplementation(
    async (_id: string, _op: string, signature: `0x${string}`) => {
      f.prepared.operation.plan.data = encodeFunctionData({
        abi: escrowV2Abi,
        functionName: "fundWithAuthorization",
        args: [
          account.address,
          BigInt(intent.typedData.message.validAfter),
          BigInt(intent.typedData.message.validBefore),
          intent.typedData.message.nonce as `0x${string}`,
          signature,
        ],
      });
      return f.prepared;
    },
  );
}

describe("a new clone funded by one authorization (hosted ERC-3009 funding)", () => {
  // vAPI prepares the first funding of a new order as one ReceiveWithAuthorization to the
  // clone's predicted address; the clone is created only after the signature is confirmed.
  function newClone(f: Awaited<ReturnType<typeof fixture>>) {
    let registered = false;
    const original = f.rpc.readContract.getMockImplementation()!;
    f.rpc.readContract.mockImplementation(async (call) => {
      if (call.functionName === "isEscrow") return registered;
      if (!registered && call.address?.toLowerCase() === state.escrow.toLowerCase())
        throw new Error("Cannot read the escrow before creation");
      return original(call);
    });
    f.rpc.waitForTransactionReceipt.mockImplementation(async () => {
      registered = true;
      return { status: "success" };
    });
    return { registered: () => registered };
  }
  it("predicts the clone from accepted terms, signs once, then creates and funds it", async () => {
    const f = await fixture("v2-fund");
    const intent = authorizedFunding(f);
    const clone = newClone(f);
    f.client.confirmV2Signature.mockImplementation(
      async (_id: string, _op: string, signature: `0x${string}`) => {
        f.prepared.operation.plan.to = FACTORY.toLowerCase() as Hex;
        f.prepared.operation.plan.data = encodeFunctionData({
          abi: escrowFactoryV2Abi,
          functionName: "createAndFundWithAuthorization",
          args: [
            ...creationArgs(),
            account.address,
            BigInt(intent.typedData.message.validAfter),
            BigInt(intent.typedData.message.validBefore),
            intent.typedData.message.nonce as `0x${string}`,
            signature,
          ],
        });
        return f.prepared;
      },
    );
    expect(await f.execute({ ...f.input, write: { action: "fund" } })).toMatchObject({
      ok: true,
      operation: { step: "v2-fund", state: "confirmed" },
    });
    expect(f.typedSign).toHaveBeenCalledTimes(1);
    expect(f.sign).toHaveBeenCalledTimes(1);
    expect(f.sign.mock.calls[0]![0]).toMatchObject({ to: FACTORY.toLowerCase() });
    expect(clone.registered()).toBe(true);
  });
  it.each([undefined, POOL_CUTOFF])("reserves pool spend once with cutoff %s", async (cutoff) => {
    const f = await fixture("v2-fund");
    f.input.caps = { ...f.input.caps, perDayAtomic: "100000000" };
    const terms = {
      shape: "pool",
      ...(cutoff ? { claimsCloseAt: cutoff } : {}),
      pool: {
        rewardPerClaimBaseUnits: "20000000",
        budgetBaseUnits: "100000000",
        gate: "open",
        verifier: "poster",
        openCheck: "vapi-id",
      },
    };
    const termsHash = frozenPoolHash(f.view.workOrder, terms);
    Object.assign(f.view.workOrder, {
      terms,
      market: { ...f.view.workOrder.market, deadlineAt: DEADLINE },
      v2State: undefined,
    });
    const intent = authorizedFunding(f);
    let registered = false;
    const original = f.rpc.readContract.getMockImplementation()!;
    f.rpc.readContract.mockImplementation(async (call) => {
      if (call.functionName === "termsHash") return termsHash;
      if (call.functionName === "isPool") return registered;
      if (!registered && call.address?.toLowerCase() === state.escrow.toLowerCase())
        throw new Error("Cannot read the pool before creation");
      if (call.functionName === "rewardPerClaim") return 20000000n;
      if (call.functionName === "deadline") return BigInt(Date.parse(DEADLINE) / 1000);
      if (call.functionName === "gate") return 1;
      if (call.functionName === "verifier") return account.address;
      if (call.functionName === "budget") return 100000000n;
      return original(call);
    });
    f.rpc.waitForTransactionReceipt.mockImplementation(async () => {
      registered = true;
      return { status: "success" };
    });
    const create = encodeFunctionData({
      abi: bountyPoolFactoryV1Abi,
      functionName: "createPool",
      args: [
        account.address,
        20000000n,
        100000000n,
        BigInt(Date.parse(DEADLINE) / 1000),
        termsHash,
        1,
        account.address,
        keccak256(toHex(V2_WRITE_ORDER)),
      ],
    });
    let current = f.prepared;
    const step = (name: "v2-create-pool" | "v2-fund", to: string, data: Hex) =>
      (current = {
        ...current,
        operation: {
          ...current.operation,
          step: name,
          plan: { ...current.operation.plan, step: name, to: to.toLowerCase() as Hex, data },
        },
      });
    f.client.confirmV2Signature.mockImplementation(
      async (_id: string, _op: string, signature: `0x${string}`) => {
        step("v2-create-pool", POOL_FACTORY, create);
        // vAPI returns the create step now and the authorized funding as the following step.
        fundData = encodeFunctionData({
          abi: bountyPoolV1Abi,
          functionName: "fundWithAuthorization",
          args: [
            account.address,
            BigInt(intent.typedData.message.validAfter),
            BigInt(intent.typedData.message.validBefore),
            intent.typedData.message.nonce as `0x${string}`,
            signature,
          ],
        });
        return current;
      },
    );
    let fundData: Hex = "0x";
    f.client.operationV2.mockImplementation(async (_id, mode, body) => {
      if (mode === "recover") return { ...current, recovered: false, scanComplete: true };
      if (mode === "reconcile" && current.operation.step === "v2-create-pool")
        return step("v2-fund", state.escrow, fundData);
      return {
        ...current,
        operation: {
          ...current.operation,
          state: mode === "transaction" ? "submitted" : "confirmed",
          transactionHash: (body as { transactionHash?: string }).transactionHash,
        },
      };
    });
    const fundingInput = { ...f.input, write: { action: "fund" as const } };
    expect(
      await f.execute({
        ...fundingInput,
        caps: { ...f.input.caps, perDayAtomic: "99999999" },
      }),
    ).toMatchObject({ ok: false, reason: "policy.perDay" });
    expect(f.typedSign).not.toHaveBeenCalled();
    expect(f.sign).not.toHaveBeenCalled();
    await noLedger(f);

    expect(await f.execute(fundingInput)).toMatchObject({
      ok: true,
      operation: { step: "v2-fund", state: "confirmed" },
    });
    expect(f.typedSign).toHaveBeenCalledTimes(1);
    const [creation, funding] = f.sign.mock.calls.map(([tx]) => tx);
    expect(f.sign).toHaveBeenCalledTimes(2);
    expect(creation).toMatchObject({ to: POOL_FACTORY.toLowerCase() });
    expect(funding).toMatchObject({ to: state.escrow });
    expect(
      (await readSpendLedger(f.input.ledgerPath, f.options.now!(), f.input.wallet)).spentAtomic,
    ).toBe("100000000");
  });
  it("refuses to sign when the pinned factory predicts another clone for the accepted terms", async () => {
    const f = await fixture("v2-fund");
    authorizedFunding(f);
    newClone(f);
    const original = f.rpc.readContract.getMockImplementation()!;
    f.rpc.readContract.mockImplementation(async (call) =>
      call.functionName === "predictEscrow" ? WORKER : original(call),
    );
    await expect(f.execute({ ...f.input, write: { action: "fund" } })).rejects.toThrow(
      /prediction/u,
    );
    expect(f.typedSign).not.toHaveBeenCalled();
    expect(f.sign).not.toHaveBeenCalled();
  });
});

describe("Base mainnet: today's production readiness (configured: false)", () => {
  it("parses the exact production body as unavailable on chain 8453", async () => {
    const f = onBase(await fixture("v2-fund"), READINESS_UNAVAILABLE);
    expect(await f.client.deployment()).toMatchObject({ configured: false, chainId: 8453 });
  });
  it("refuses fund in plain words before the authorization is signed, sent or counted", async () => {
    const f = onBase(await fixture("v2-fund"), READINESS_UNAVAILABLE);
    const intent = authorizedFunding(f, 8453, BASE_USDC);
    // `task post --fund` hands the executor the intent the API returned at posting.
    await expect(
      f.execute({ ...f.input, write: { action: "fund" }, prepared: intent }),
    ).rejects.toMatchObject({
      code: "tasks_unavailable",
      message:
        "vAPI reports Tasks as unavailable on Base right now. Nothing was signed and no money moved. Try again later.",
    });
    nothingLeftTheMachine(f);
    expect(f.rpc.readContract).not.toHaveBeenCalled();
    await noLedger(f);
    // The supplied intent is kept, so a later `task fund` resumes it instead of preparing again.
    expect((await f.pending.preparation(V2_WRITE_ORDER, FUND_VERB))?.preparedV2).toMatchObject({
      kind: "eip712",
    });
  });
  it("does not ask the API to prepare a funding it will not sign", async () => {
    const f = onBase(await fixture("v2-fund"), READINESS_UNAVAILABLE);
    await expect(f.execute({ ...f.input, write: { action: "fund" } })).rejects.toMatchObject({
      code: "tasks_unavailable",
    });
    expect(f.client.prepareV2).not.toHaveBeenCalled();
    nothingLeftTheMachine(f);
    await noLedger(f);
    // The SDK entry point stops at the same place, before the vault is opened.
    const executeV2 = vi.fn();
    await expect(
      executeTaskV2(
        {
          client: f.client as unknown as TasksClient,
          chain: { ...missingTasksChain, executeV2 },
          pending: f.pending,
          baseUrl: "https://api.example",
          randomUUID: () => V2_WRITE_OPERATION,
          signInHint: "test",
        },
        { ...f.input, write: { action: "fund" } },
      ),
    ).rejects.toMatchObject({ code: "tasks_unavailable" });
    expect(f.client.prepareV2).not.toHaveBeenCalled();
    expect(executeV2).not.toHaveBeenCalled();
  });
  it("refuses a worker bond approval the same way", async () => {
    const f = onBase(await fixture("v2-approve-usdc"), READINESS_UNAVAILABLE);
    await expect(
      f.execute({ ...f.input, write: { action: "approve-bond" } }),
    ).rejects.toMatchObject({ code: "tasks_unavailable" });
    expect(f.client.prepareV2).not.toHaveBeenCalled();
    nothingLeftTheMachine(f);
  });
  it("refuses an award and the worker's consent to it: hiring is new work", async () => {
    const f = onBase(await fixture("v2-award"), READINESS_UNAVAILABLE);
    const refusal = {
      code: "tasks_unavailable",
      message:
        "vAPI reports Tasks as unavailable on Base right now. Nothing was signed and no money moved. Try again later.",
    };
    const award = { ...f.input, write: { action: "award", worker: WORKER } as const };
    const consent = { ...f.input, write: undefined, consent: { action: "award-consent" } as const };
    await expect(f.execute(award)).rejects.toMatchObject(refusal);
    await expect(f.execute(consent)).rejects.toMatchObject(refusal);
    // The SDK entry point stops both before the API prepares anything or the vault opens.
    const executeV2 = vi.fn();
    const context = {
      client: f.client as unknown as TasksClient,
      chain: { ...missingTasksChain, executeV2 },
      pending: f.pending,
      baseUrl: "https://api.example",
      randomUUID: () => V2_WRITE_OPERATION,
      signInHint: "test",
    };
    await expect(executeTaskV2(context, award)).rejects.toMatchObject(refusal);
    await expect(executeTaskV2(context, consent)).rejects.toMatchObject(refusal);
    expect(executeV2).not.toHaveBeenCalled();
    expect(f.client.prepareV2).not.toHaveBeenCalled();
    expect(f.client.signV2).not.toHaveBeenCalled();
    nothingLeftTheMachine(f);
    expect(f.rpc.readContract).not.toHaveBeenCalled();
    // An unreadable status holds hiring back as well.
    f.client.deployment.mockRejectedValue(new TasksClientError("network", "offline"));
    await expect(f.execute(award)).rejects.toMatchObject({
      code: "tasks_unavailable",
      message: expect.stringContaining("vAPI's Tasks status could not be read."),
    });
    await expect(f.execute(consent)).rejects.toMatchObject({ code: "tasks_unavailable" });
    expect(f.client.prepareV2).not.toHaveBeenCalled();
    expect(f.client.signV2).not.toHaveBeenCalled();
  });
  it.each([
    ["approve", { action: "approve", i: 0 }, "approveMilestone", [0]],
    ["finalize", { action: "finalize", i: 0 }, "finalizeMilestone", [0]],
    ["cancel-offer", { action: "cancel-offer" }, "cancelOffer", []],
    [
      "raise-dispute",
      { action: "raise-dispute", i: 0, evidence: "Proof text" },
      "raiseDispute",
      [0, HASH_EVIDENCE("Proof text")],
    ],
    ["claim-owed", { action: "claim-owed" }, "claimOwed", [account.address]],
  ] as const)(
    "still signs %s: money already in an escrow is never held back by a hosted flag",
    async (name, write, functionName, args) => {
      const step = `v2-${name}` as TaskV2OperationResponse["operation"]["step"];
      const f = onBase(await fixture(), READINESS_UNAVAILABLE);
      f.prepared.operation.step = step;
      f.prepared.operation.plan.step = step;
      f.prepared.operation.plan.data = encodeFunctionData({
        abi: escrowV2Abi,
        functionName,
        args,
      } as never);
      expect(await f.execute({ ...f.input, write: write as TaskV2Action })).toMatchObject({
        ok: true,
        operation: { state: "confirmed", step, plan: null },
      });
      expect(f.sign).toHaveBeenCalledTimes(1);
      expect(f.sign.mock.calls[0]![0]).toMatchObject({ chainId: 8453, to: state.escrow });
      // The built-in pin was used: no override notice, and the pinned factory vouched for the clone.
      expect(f.notice).not.toHaveBeenCalled();
      expect(f.rpc.readContract).toHaveBeenCalledWith(
        expect.objectContaining({ address: BASE.escrowFactoryV2, functionName: "isEscrow" }),
      );
    },
  );
  it("keeps exits open when the readiness document cannot be read", async () => {
    const f = onBase(await fixture(), READINESS_UNAVAILABLE);
    f.client.deployment.mockRejectedValue(new TasksClientError("invalid_response", "bad body"));
    expect(await f.execute(f.input)).toMatchObject({ ok: true });
    expect(f.sign.mock.calls[0]![0]).toMatchObject({ chainId: 8453, to: state.escrow });
  });
  it("keeps funding closed when the readiness document cannot be read", async () => {
    const f = onBase(await fixture("v2-fund"), READINESS_UNAVAILABLE);
    f.client.deployment.mockRejectedValue(new TasksClientError("network", "offline"));
    await expect(f.execute({ ...f.input, write: { action: "fund" } })).rejects.toMatchObject({
      code: "tasks_unavailable",
      message: expect.stringContaining("vAPI's Tasks status could not be read."),
    });
    expect(f.client.prepareV2).not.toHaveBeenCalled();
    nothingLeftTheMachine(f);
    await noLedger(f);
  });
});

describe("Base mainnet: a V2-only configured: true readiness body", () => {
  it("parses in the existing response schema", async () => {
    const f = onBase(await fixture("v2-fund"), READINESS_V2_ONLY);
    expect(await f.client.deployment()).toMatchObject({
      configured: true,
      chainId: 8453,
      escrowContract: BASE.escrowFactoryV2.toLowerCase(),
      usdc: BASE.usdc.toLowerCase(),
    });
  });
  it("funds a registered escrow with one authorization and one transaction", async () => {
    const f = onBase(await fixture("v2-fund"), READINESS_V2_ONLY);
    const intent = authorizedFunding(f, 8453, BASE_USDC);
    expect(await f.execute({ ...f.input, write: { action: "fund" } })).toMatchObject({
      ok: true,
      operation: { state: "confirmed", step: "v2-fund", plan: null },
      money: { gross: { usd: "100.00" }, fee: { usd: "0.00" }, net: { usd: "100.00" } },
    });
    expect(f.typedSign).toHaveBeenCalledWith(intent.typedData);
    expect(f.sign).toHaveBeenCalledTimes(1);
    expect(f.sign.mock.calls[0]![0]).toMatchObject({ chainId: 8453, to: state.escrow });
    expect(f.notice).not.toHaveBeenCalled();
    expect(
      (await readSpendLedger(f.input.ledgerPath, new Date("2026-10-26T12:00:00Z"), f.input.wallet))
        .spentAtomic,
    ).toBe("100000000");
  });
  it("creates the clone on the pinned factory, approves pinned USDC and funds it", async () => {
    const f = onBase(await fixture("v2-approve-usdc"), READINESS_V2_ONLY);
    const args = creationArgs(f.view, BASE, 0);
    const fresh = freshFunding(
      f,
      encodeFunctionData({ abi: escrowFactoryV2Abi, functionName: "createEscrow", args }),
      BASE,
    );
    expect(await f.execute({ ...f.input, write: { action: "fund" } })).toMatchObject({
      ok: true,
      operation: { step: "v2-fund", state: "confirmed", plan: null },
    });
    expect(fresh.registered()).toBe(true);
    const [creation, approval, funding] = f.sign.mock.calls.map(([tx]) => tx);
    expect(f.sign).toHaveBeenCalledTimes(3);
    expect(creation).toMatchObject({ chainId: 8453, to: BASE.escrowFactoryV2.toLowerCase() });
    expect(approval).toMatchObject({ chainId: 8453, to: BASE.usdc.toLowerCase() });
    expect(funding).toMatchObject({ chainId: 8453, to: state.escrow });
    expect(f.typedSign).not.toHaveBeenCalled();
    expect(f.notice).not.toHaveBeenCalled();
    expect(
      (await readSpendLedger(f.input.ledgerPath, new Date("2026-10-26T12:00:00Z"), f.input.wallet))
        .spentAtomic,
    ).toBe("100000000");
  });
  it("refuses a step prepared for another chain before anything is signed", async () => {
    // A local override exists for 84532, so only the hosted chain ID stands in the way.
    const f = await fixture("v2-fund");
    const served = createTasksClient({
      baseUrl: "https://api.example",
      fetch: async () => Response.json(JSON.parse(READINESS_V2_ONLY)),
    });
    f.client.deployment.mockImplementation((() => served.deployment()) as never);
    const intent = authorizedFunding(f);
    await expect(
      f.execute({ ...f.input, write: { action: "fund" }, prepared: intent }),
    ).rejects.toThrow(
      "The prepared step is for Base Sepolia, but vAPI serves Tasks on Base. Nothing was signed.",
    );
    nothingLeftTheMachine(f);
    await noLedger(f);
  });
});

describe("refusals that need no signature come before any signature", () => {
  it("refuses a funding the wallet cannot pay before signing or reserving", async () => {
    const f = await fixture("v2-fund");
    const intent = authorizedFunding(f);
    const read = f.rpc.readContract.getMockImplementation()!;
    f.rpc.readContract.mockImplementation(async (call) =>
      call.functionName === "balanceOf" ? 99_999_999n : read(call),
    );
    const ask = vi.fn(async () => true);
    const execution = f.execute({
      ...f.input,
      write: { action: "fund" },
      prepared: intent,
      policy: { ...f.input.policy, approveAboveUsd: 1 },
      approval: { ask },
    });
    await expect(execution).rejects.toMatchObject({
      code: "insufficient_usdc",
      message:
        "This step pays $100.00 USDC, but the wallet holds $99.999999 on Base Sepolia. Nothing was signed and no money moved.",
    });
    expect(
      taskPostFundingRecovery(await execution.catch((error: unknown) => error), f.input.id),
    ).toEqual({
      funding: { state: "not_started" },
      next: { command: `vapi task fund ${f.input.id}` },
    });
    expect(f.rpc.readContract).toHaveBeenCalledWith(
      expect.objectContaining({
        address: USDC,
        functionName: "balanceOf",
        args: [account.address],
      }),
    );
    expect(ask).not.toHaveBeenCalled();
    nothingLeftTheMachine(f);
    await noLedger(f);
  });
  it("refuses a funding above the factory's live limit before signing or reserving", async () => {
    const f = await fixture("v2-fund");
    const intent = authorizedFunding(f);
    const read = f.rpc.readContract.getMockImplementation()!;
    f.rpc.readContract.mockImplementation(async (call) =>
      call.functionName === "maxEscrowAmount" ? 99_999_999n : read(call),
    );
    await expect(
      f.execute({ ...f.input, write: { action: "fund" }, prepared: intent }),
    ).rejects.toMatchObject({
      code: "invalid_input",
      message:
        "The total of $100.00 USDC is above the live limit of $99.999999 USDC per task on Base Sepolia. Nothing was signed and no money moved.",
    });
    expect(f.rpc.readContract).toHaveBeenCalledWith(
      expect.objectContaining({ address: getAddress(FACTORY), functionName: "maxEscrowAmount" }),
    );
    nothingLeftTheMachine(f);
    await noLedger(f);
  });
  it("refuses a funding from a wallet without gas before signing or reserving", async () => {
    const f = await fixture("v2-fund");
    const intent = authorizedFunding(f);
    Object.assign(f.rpc, { getBalance: vi.fn(async () => 0n) });
    const execution = f.execute({ ...f.input, write: { action: "fund" }, prepared: intent });
    await expect(execution).rejects.toMatchObject({
      code: "insufficient_gas",
      message:
        "The wallet holds no ETH on Base Sepolia to pay for the transaction. Nothing was signed and no money moved.",
    });
    expect(
      taskPostFundingRecovery(await execution.catch((error: unknown) => error), f.input.id),
    ).toEqual({
      funding: { state: "not_started" },
      next: { command: `vapi task fund ${f.input.id}` },
    });
    nothingLeftTheMachine(f);
    await noLedger(f);
  });
  it("treats a hosted insufficient-gas error after sending a funding signature as unknown", async () => {
    const f = await fixture("v2-fund");
    const intent = authorizedFunding(f);
    f.client.confirmV2Signature.mockImplementation(async () => {
      expect(f.typedSign).toHaveBeenCalledExactlyOnceWith(intent.typedData);
      throw new TasksClientError("http", "Gas unavailable", 409, "insufficient_gas");
    });
    const execution = f.execute({ ...f.input, write: { action: "fund" }, prepared: intent });
    await expect(execution).rejects.toMatchObject({ code: "insufficient_gas" });
    expect(f.client.confirmV2Signature).toHaveBeenCalledOnce();
    expect(
      taskPostFundingRecovery(await execution.catch((error: unknown) => error), f.input.id),
    ).toEqual({ funding: { state: "unknown" }, next: { command: `vapi task show ${f.input.id}` } });
  });
  it("leaves the decision to the chain when the balance cannot be read", async () => {
    const f = await fixture("v2-fund");
    authorizedFunding(f);
    const read = f.rpc.readContract.getMockImplementation()!;
    f.rpc.readContract.mockImplementation(async (call) => {
      if (call.functionName === "balanceOf") throw new Error("rate limited");
      return read(call);
    });
    expect(await f.execute({ ...f.input, write: { action: "fund" } })).toMatchObject({ ok: true });
  });
  it("does not count a step the node refuses to estimate against the daily cap", async () => {
    const f = await fixture("v2-fund");
    vi.mocked(prepareTransactionRequest).mockRejectedValueOnce(new Error("execution reverted"));
    await expect(f.execute({ ...f.input, write: { action: "fund" } })).rejects.toMatchObject({
      code: "chain_error",
    });
    expect(f.sign).not.toHaveBeenCalled();
    expect(f.rpc.sendRawTransaction).not.toHaveBeenCalled();
    await noLedger(f);
    // The same step still reserves once, right before its signature.
    expect(await f.execute({ ...f.input, write: { action: "fund" } })).toMatchObject({ ok: true });
    expect(f.sign).toHaveBeenCalledTimes(1);
    expect(
      (await readSpendLedger(f.input.ledgerPath, new Date("2026-10-26T12:00:00Z"), f.input.wallet))
        .spentAtomic,
    ).toBe("100000000");
  });
  it("files a dispute when vAPI reports Tasks as unavailable: its deadline does not wait", async () => {
    const f = await fixture("v2-raise-dispute");
    f.client.deployment.mockResolvedValue({
      configured: false,
      chainId: 84532,
      network: "eip155:84532",
    } as never);
    expect(
      await f.execute({
        ...f.input,
        write: { action: "raise-dispute", i: 0, evidence: "Proof text" },
      }),
    ).toMatchObject({ ok: true, money: { gross: { usd: "20.00" } } });
  });
});

describe("a rerun of an operation that already signed something", () => {
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  const STILL_STANDS =
    "This step was not signed. Anything this operation signed earlier stands. Try again later.";
  const spent = async (f: Fixture) =>
    (await readSpendLedger(f.input.ledgerPath, new Date("2026-10-26T12:00:00Z"), f.input.wallet))
      .spentAtomic;
  const serve = (f: Fixture, readiness: string) => {
    const served = createTasksClient({
      baseUrl: "https://api.example",
      fetch: async () =>
        new Response(readiness, { headers: { "content-type": "application/json" } }),
    });
    f.client.deployment.mockImplementation((() => served.deployment()) as never);
  };
  const walletHolds = (f: Fixture, balance: bigint) => {
    const read = f.rpc.readContract.getMockImplementation()!;
    f.rpc.readContract.mockImplementation(async (call) =>
      call.functionName === "balanceOf" ? balance : read(call),
    );
  };
  /** First run: the transaction is broadcast, then the API call that records it fails. */
  async function sentThenDropped(f: Fixture, write: TaskV2Action, paid: string) {
    const normal = f.client.operationV2.getMockImplementation()!;
    f.client.operationV2.mockImplementation(async (id, mode, body) => {
      if (mode === "transaction") throw new Error("socket hang up");
      return normal(id, mode, body);
    });
    await expect(f.execute({ ...f.input, write })).rejects.toMatchObject({
      code: "chain_error",
      message: "The prepared V2 step did not complete. Resume the saved operation.",
    });
    expect(f.sign).toHaveBeenCalledTimes(1);
    expect(f.rpc.sendRawTransaction).toHaveBeenCalledTimes(1);
    expect(await spent(f)).toBe(paid);
    f.client.operationV2.mockImplementation(normal);
  }
  /** The API has seen the transaction on chain and holds the operation as confirmed. */
  const minedAndKnown = (f: Fixture) =>
    f.client.operationV2.mockImplementation(async (_id, mode) => ({
      ...f.prepared,
      ...(mode === "recover" ? { recovered: true, scanComplete: true } : {}),
      operation: {
        ...f.prepared.operation,
        state: "confirmed",
        transactionHash: `0x${"aa".repeat(32)}`,
      },
    }));

  it("reconciles a mined funding although the wallet no longer holds the amount", async () => {
    const f = onBase(await fixture("v2-fund"), READINESS_V2_ONLY);
    await sentThenDropped(f, { action: "fund" }, "100000000");
    // The funding mined: the 100 USDC are in the escrow, and the wallet is at zero.
    minedAndKnown(f);
    walletHolds(f, 0n);
    expect(await f.execute({ ...f.input, write: { action: "fund" } })).toMatchObject({
      ok: true,
      operation: { state: "confirmed", step: "v2-fund" },
    });
    expect(f.sign).toHaveBeenCalledTimes(1);
    expect(f.rpc.sendRawTransaction).toHaveBeenCalledTimes(1);
    // Counted once, and the finished operation leaves no journal behind.
    expect(await spent(f)).toBe("100000000");
    expect(await f.pending.preparation(V2_WRITE_ORDER, FUND_VERB)).toBeUndefined();
  });
  it("does not count a reconciled funding against the cap of a later day", async () => {
    const f = onBase(await fixture("v2-fund"), READINESS_V2_ONLY);
    await sentThenDropped(f, { action: "fund" }, "100000000");
    minedAndKnown(f);
    const nextDay = new Date("2026-10-27T12:00:00Z");
    const later = createTaskV2Executor({ ...f.options, now: () => nextDay });
    expect(await later({ ...f.input, write: { action: "fund" } })).toMatchObject({ ok: true });
    expect(f.sign).toHaveBeenCalledTimes(1);
    expect((await readSpendLedger(f.input.ledgerPath, nextDay, f.input.wallet)).spentAtomic).toBe(
      "0",
    );
    expect(await spent(f)).toBe("100000000");
  });
  it("reconciles a sent funding although vAPI now reports Tasks as unavailable", async () => {
    const f = onBase(await fixture("v2-fund"), READINESS_V2_ONLY);
    await sentThenDropped(f, { action: "fund" }, "100000000");
    serve(f, READINESS_UNAVAILABLE);
    walletHolds(f, 0n);
    expect(await f.execute({ ...f.input, write: { action: "fund" } })).toMatchObject({
      ok: true,
      operation: { state: "confirmed", step: "v2-fund" },
    });
    // The saved transaction is sent again unchanged; nothing new is signed or counted.
    expect(f.sign).toHaveBeenCalledTimes(1);
    const [first, again] = f.rpc.sendRawTransaction.mock.calls.map(([sent]) => sent);
    expect(f.rpc.sendRawTransaction).toHaveBeenCalledTimes(2);
    expect(again).toEqual(first);
    expect(await spent(f)).toBe("100000000");
  });
  it("reconciles a sent funding when the readiness document cannot be read", async () => {
    const f = onBase(await fixture("v2-fund"), READINESS_V2_ONLY);
    await sentThenDropped(f, { action: "fund" }, "100000000");
    minedAndKnown(f);
    f.client.deployment.mockRejectedValue(new TasksClientError("network", "offline"));
    expect(await f.execute({ ...f.input, write: { action: "fund" } })).toMatchObject({ ok: true });
    expect(f.sign).toHaveBeenCalledTimes(1);
    expect(await spent(f)).toBe("100000000");
  });
  it("reconciles a sent dispute fee although the wallet no longer holds it", async () => {
    const f = await fixture("v2-raise-dispute");
    const write = { action: "raise-dispute", i: 0, evidence: "Proof text" } as const;
    await sentThenDropped(f, write, "20000000");
    minedAndKnown(f);
    walletHolds(f, 0n);
    Object.assign(f.rpc, { getBalance: vi.fn(async () => 0n) });
    expect(await f.execute({ ...f.input, write })).toMatchObject({
      ok: true,
      operation: { state: "confirmed", step: "v2-raise-dispute" },
    });
    expect(f.sign).toHaveBeenCalledTimes(1);
    expect(f.rpc.sendRawTransaction).toHaveBeenCalledTimes(1);
    expect(await spent(f)).toBe("20000000");
  });
  it("never says nothing was signed after a funding authorization was signed", async () => {
    const f = onBase(await fixture("v2-fund"), READINESS_V2_ONLY);
    authorizedFunding(f, 8453, BASE_USDC);
    // The authorization is signed and counted; its upload is never answered.
    f.client.confirmV2Signature.mockRejectedValueOnce(new Error("socket hang up"));
    await expect(f.execute({ ...f.input, write: { action: "fund" } })).rejects.toMatchObject({
      code: "chain_error",
    });
    expect(f.typedSign).toHaveBeenCalledTimes(1);
    expect(await spent(f)).toBe("100000000");
    // A transaction that was never signed still waits for Tasks to be available, in true words.
    serve(f, READINESS_UNAVAILABLE);
    const refused = await f.execute({ ...f.input, write: { action: "fund" } }).catch((e) => e);
    expect(refused).toMatchObject({
      code: "tasks_unavailable",
      message: `vAPI reports Tasks as unavailable on Base right now. ${STILL_STANDS}`,
    });
    // The rerun holds its signature, so it went on to the transaction step: same bytes again.
    expect(f.typedSign).toHaveBeenCalledTimes(2);
    expect(f.client.confirmV2Signature).toHaveBeenCalledTimes(2);
    expect(f.client.confirmV2Signature.mock.calls[1]![2]).toBe(
      f.client.confirmV2Signature.mock.calls[0]![2],
    );
    expect(f.sign).not.toHaveBeenCalled();
    expect(f.rpc.sendRawTransaction).not.toHaveBeenCalled();
    // The wallet's balance is not asked about either: the authorization may already be redeemed.
    serve(f, READINESS_V2_ONLY);
    walletHolds(f, 0n);
    expect(await f.execute({ ...f.input, write: { action: "fund" } })).toMatchObject({ ok: true });
    expect(f.sign).toHaveBeenCalledTimes(1);
    expect(await spent(f)).toBe("100000000");
  });
  const fund = (f: Fixture) => ({ ...f.input, write: { action: "fund" } as const });
  const nodeHoldsItAsMined = (f: Fixture) =>
    Object.assign(f.rpc, { getTransactionReceipt: vi.fn(async () => ({ status: "success" })) });
  /** Two hours on: the chain clock and the local clock are past the authorization window. */
  const twoHoursLater = (f: Fixture) => {
    f.rpc.getBlock.mockResolvedValue({
      timestamp: NOW_SECONDS + 7200n,
      number: 123n,
      hash: zeroHash,
    });
    return createTaskV2Executor({ ...f.options, now: () => new Date("2026-10-26T14:00:00Z") });
  };
  const journalKey = async (f: Fixture) =>
    (await f.pending.preparation(V2_WRITE_ORDER, FUND_VERB))?.idempotencyKey;
  const renewedIntent = (
    first: ReturnType<typeof fundingIntent>,
    timestamp = NOW_SECONDS + 7200n,
  ) => ({
    ...first,
    operationId: `${first.operationId}_renewed`,
    typedData: {
      ...first.typedData,
      message: {
        ...first.typedData.message,
        validAfter: (timestamp - 1n).toString(),
        validBefore: (timestamp + 300n).toString(),
        nonce: `0x${"34".repeat(32)}`,
      },
    },
  });

  async function signedFunding(hosted: boolean, numericExpiry = false, signed = true) {
    const f = onBase(await fixture("v2-fund"), READINESS_V2_ONLY);
    f.input.policy = { maxPerTaskUsd: 100, approveAboveUsd: 100 };
    f.input.caps = { perCallAtomic: "1", perDayAtomic: "100000000" };
    const first = authorizedFunding(f, 8453, BASE_USDC);
    if (numericExpiry)
      Object.assign(first.typedData.message, {
        validBefore: Number(first.typedData.message.validBefore),
      });
    if (signed) f.client.confirmV2Signature.mockRejectedValueOnce(new Error("socket hang up"));
    else f.typedSign.mockRejectedValueOnce(new Error("vault closed"));
    await expect(f.execute(fund(f))).rejects.toMatchObject({ code: "chain_error" });
    if (hosted) {
      // The hosted operation ID was already journaled before the funding step.
      await f.pending.bindPreparationOperation(V2_WRITE_ORDER, FUND_VERB, V2_WRITE_OPERATION);
    }
    const journal = await f.pending.preparation(V2_WRITE_ORDER, FUND_VERB);
    expect(journal).toMatchObject({ preparedV2: taskV2PreparedSchema.parse(first) });
    expect(journal?.signed).toBe(signed ? true : undefined);
    expect(await f.pending.get(V2_WRITE_OPERATION, "v2-fund")).toBeUndefined();
    expect(await spent(f)).toBe("100000000");
    f.typedSign.mockClear();
    f.client.confirmV2Signature.mockClear();
    f.rpc.getBlock.mockClear();
    f.rpc.readContract.mockClear();
    return { f, first, journal: journal! };
  }

  const earlierPoolStep = (f: Fixture) => ({
    ...f.prepared,
    operation: { ...f.prepared.operation, step: "v2-create-pool" as const, plan: null },
  });
  const abandonedFunding = { orderId: V2_WRITE_ORDER, operation: null, outcome: "abandoned" };
  const authorizationExpired = () =>
    new TasksClientError("http", "Funding authorization expired", 409, "authorization_expired");
  const replayFunding = (
    f: Fixture,
    idempotencyKey: string,
    current: () => TaskV2OperationResponse,
  ) => {
    const prepare = f.client.prepareV2.getMockImplementation()!;
    f.client.prepareV2.mockImplementation((...args) =>
      args[2].idempotencyKey === idempotencyKey ? Promise.resolve(current()) : prepare(...args),
    );
  };
  const hostedCalls = (f: Fixture) =>
    f.client.operationV2.mock.calls.map(([, mode, body]) => [mode, body]);

  it.each([
    [401, "token_expired", "token_expired", "fund needs sign-in. Run vapi login."],
    [403, undefined, "http", "vAPI refused fund without giving a reason (HTTP 403)."],
  ] as const)(
    "keeps the signed recovery warning after HTTP %i",
    async (status, serverCode, code, reason) => {
      const { f, journal } = await signedFunding(true);
      expect(journal.signed).toBe(true);
      replayFunding(f, journal.idempotencyKey, () => f.prepared);
      f.client.operationV2.mockRejectedValueOnce(
        new TasksClientError("http", "Authentication failed", status, serverCode),
      );
      await expect(
        twoHoursLater(f)({ ...fund(f), signInHint: "Run vapi login." }),
      ).rejects.toMatchObject({
        code,
        message: `Could not confirm the earlier funding authorization expired unused. Nothing new was signed. Try again later. ${reason}`,
      });
      expect(f.typedSign).not.toHaveBeenCalled();
    },
  );

  it("keeps the hosted 403 refusal during expired funding recovery", async () => {
    const { f, journal } = await signedFunding(true);
    replayFunding(f, journal.idempotencyKey, () => f.prepared);
    const code = "not_allowed";
    const message = "This wallet cannot recover this operation.";
    f.client.operationV2.mockRejectedValueOnce(new TasksClientError("http", message, 403, code));

    await expect(twoHoursLater(f)(fund(f))).rejects.toMatchObject({ code, message });
    expect(f.typedSign).not.toHaveBeenCalled();
  });

  it("renews after a saved, mined pool creation when the hosted funding step is prepared", async () => {
    const { f, first, journal } = await signedFunding(true);
    const next = renewedIntent(first);
    serveAuthorizedFunding(f, next);
    replayFunding(f, journal.idempotencyKey, () => f.prepared);
    // Earlier transaction bytes are journaled separately under the same hosted operation.
    const raw = await account.signTransaction({
      to: BASE.bountyPoolFactoryV1,
      chainId: 8453,
      nonce: 0,
      gas: 100000n,
      gasPrice: 1n,
    });
    await f.pending.put(V2_WRITE_OPERATION, "v2-create-pool", {
      raw,
      txHash: keccak256(raw),
      signer: account.address,
      chainId: 8453,
      nonce: 0,
      createdAt: "2026-10-26T12:00:00Z",
    });
    f.sign.mockClear();
    nodeHoldsItAsMined(f);
    f.rpc.getTransactionCount.mockResolvedValue(1);
    f.client.operationV2.mockResolvedValueOnce(abandonedFunding);

    await expect(twoHoursLater(f)(fund(f))).resolves.toMatchObject({ ok: true });
    expect(hostedCalls(f)[0]).toEqual([
      "abandon",
      { step: "v2-fund", proof: "expired-authorization" },
    ]);
    expect(f.typedSign).toHaveBeenCalledExactlyOnceWith(next.typedData);
    expect(f.sign).toHaveBeenCalledTimes(1);
    expect(await f.pending.get(V2_WRITE_OPERATION, "v2-create-pool")).toBeUndefined();
    expect(await spent(f)).toBe("100000000");
  });

  it("recovers a saved, mined funding transaction without attempting abandonment", async () => {
    const f = onBase(await fixture("v2-fund"), READINESS_V2_ONLY);
    authorizedFunding(f, 8453, BASE_USDC);
    await sentThenDropped(f, { action: "fund" }, "100000000");
    const saved = await f.pending.get(V2_WRITE_OPERATION, "v2-fund");
    expect(saved).toBeDefined();
    nodeHoldsItAsMined(f);
    minedAndKnown(f);
    f.typedSign.mockClear();
    f.sign.mockClear();
    f.client.confirmV2Signature.mockClear();
    f.rpc.sendRawTransaction.mockClear();
    f.client.operationV2.mockClear();

    await expect(twoHoursLater(f)(fund(f))).resolves.toMatchObject({ ok: true });
    expect(hostedCalls(f)).toEqual([["recover", { step: "v2-fund" }]]);
    expect(f.client.prepareV2).toHaveBeenCalledTimes(1);
    expect(await f.pending.get(V2_WRITE_OPERATION, "v2-fund")).toEqual(saved);
    nothingLeftTheMachine(f);
    expect(await spent(f)).toBe("100000000");
  });

  it("abandons an unsent hosted pool creation at its current step", async () => {
    const { f, first, journal } = await signedFunding(true);
    const next = renewedIntent(first);
    serveAuthorizedFunding(f, next);
    replayFunding(f, journal.idempotencyKey, () => earlierPoolStep(f));
    f.client.operationV2
      .mockRejectedValueOnce(authorizationExpired())
      .mockResolvedValueOnce(abandonedFunding);

    await expect(twoHoursLater(f)(fund(f))).resolves.toMatchObject({ ok: true });
    expect(hostedCalls(f).slice(0, 2)).toEqual([
      ["recover", { step: "v2-create-pool" }],
      ["abandon", { step: "v2-create-pool", proof: "expired-authorization" }],
    ]);
    expect(f.typedSign).toHaveBeenCalledExactlyOnceWith(next.typedData);
  });

  it("reconciles a submitted pool creation before abandoning the new current step", async () => {
    const { f, first, journal } = await signedFunding(true);
    const next = renewedIntent(first);
    serveAuthorizedFunding(f, next);
    const transactionHash: Hex = `0x${"bc".repeat(32)}`;
    const earlier = earlierPoolStep(f);
    const submitted: TaskV2OperationResponse = {
      ...earlier,
      operation: { ...earlier.operation, state: "submitted", transactionHash },
    };
    let current = submitted;
    replayFunding(f, journal.idempotencyKey, () => current);
    f.client.operationV2
      .mockImplementationOnce(async () => {
        // The journal saves the newly prepared fund step before validating its expired plan.
        current = f.prepared;
        throw authorizationExpired();
      })
      .mockResolvedValueOnce(abandonedFunding);

    await expect(twoHoursLater(f)(fund(f))).resolves.toMatchObject({ ok: true });
    expect(hostedCalls(f).slice(0, 2)).toEqual([
      ["reconcile", { step: "v2-create-pool", transactionHash }],
      ["abandon", { step: "v2-fund", proof: "expired-authorization" }],
    ]);
    expect(f.typedSign).toHaveBeenCalledExactlyOnceWith(next.typedData);
  });

  it("renews signed funding after hosted abandonment, with a new key and one reservation", async () => {
    const { f, first, journal } = await signedFunding(true);
    const next = renewedIntent(first);
    serveAuthorizedFunding(f, next);
    replayFunding(f, journal.idempotencyKey, () => f.prepared);
    f.client.operationV2.mockResolvedValueOnce(abandonedFunding);

    await expect(
      executeTaskV2(
        {
          client: f.options.client,
          chain: { ...missingTasksChain, executeV2: twoHoursLater(f) },
          pending: f.pending,
          baseUrl: "https://api.example",
          randomUUID: () => V2_WRITE_OPERATION,
          signInHint: "test",
        },
        fund(f),
      ),
    ).resolves.toMatchObject({
      ok: true,
      operation: { state: "confirmed", step: "v2-fund" },
    });
    expect(f.client.operationV2).toHaveBeenNthCalledWith(
      1,
      V2_WRITE_OPERATION,
      "abandon",
      { step: "v2-fund", proof: "expired-authorization" },
      expect.objectContaining({ idempotencyKey: expect.any(String) }),
    );
    expect(f.client.prepareV2).toHaveBeenCalledTimes(3);
    expect(f.client.prepareV2).toHaveBeenNthCalledWith(
      2,
      V2_WRITE_ORDER,
      { action: "fund" },
      { idempotencyKey: journal.idempotencyKey },
    );
    expect(f.client.prepareV2).toHaveBeenLastCalledWith(
      V2_WRITE_ORDER,
      { action: "fund" },
      expect.objectContaining({
        idempotencyKey: expect.not.stringMatching(journal!.idempotencyKey),
      }),
    );
    expect(f.typedSign).toHaveBeenCalledExactlyOnceWith(next.typedData);
    expect(
      f.rpc.readContract.mock.calls.some(([call]) => call.functionName === "authorizationState"),
    ).toBe(false);
    expect(await spent(f)).toBe("100000000");
  });

  it.each(["submitted", "prepared"] as const)(
    "finishes recovered funding from a %s step without signing or releasing its reservation",
    async (operationState) => {
      const { f, journal } = await signedFunding(true);
      replayFunding(f, journal.idempotencyKey, () => f.prepared);
      const transactionHash = `0x${"aa".repeat(32)}`;
      // The order view can lag the operation journal.
      f.client.getOrder.mockResolvedValueOnce({
        ...f.view,
        workOrder: { ...f.view.workOrder, v2State: undefined },
      } as never);
      f.client.operationV2
        .mockResolvedValueOnce({
          orderId: V2_WRITE_ORDER,
          operation: {
            ...f.prepared.operation,
            state: operationState,
            plan: null,
            transactionHash: operationState === "submitted" ? transactionHash : null,
          },
          outcome: "recovered",
        })
        .mockResolvedValueOnce({
          orderId: V2_WRITE_ORDER,
          operation: { ...f.prepared.operation, state: "confirmed", transactionHash },
        });
      walletHolds(f, 0n);
      await expect(
        twoHoursLater(f)({
          ...fund(f),
          policy: { maxPerTaskUsd: 0, approveAboveUsd: 0 },
        }),
      ).resolves.toMatchObject({ ok: true, operation: { state: "confirmed", step: "v2-fund" } });
      expect(f.client.operationV2.mock.calls.map(([, mode]) => mode)).toEqual([
        "abandon",
        operationState === "submitted" ? "reconcile" : "recover",
      ]);
      expect(f.client.prepareV2).toHaveBeenCalledTimes(2);
      nothingLeftTheMachine(f);
      expect(await journalKey(f)).toBeUndefined();
      expect(await spent(f)).toBe("100000000");
    },
  );

  it.each(["scanning", "authorization_still_live", "transaction_pending", "wrong order"] as const)(
    "keeps signed funding when hosted abandonment returns %s",
    async (outcome) => {
      const { f, journal } = await signedFunding(true);
      replayFunding(f, journal.idempotencyKey, () => f.prepared);
      if (outcome === "scanning") {
        f.client.operationV2.mockResolvedValue({
          orderId: V2_WRITE_ORDER,
          operation: { ...f.prepared.operation, plan: null },
          outcome,
        });
      } else if (outcome === "wrong order") {
        f.client.operationV2.mockResolvedValueOnce({
          orderId: V2_WRITE_OPERATION,
          operation: null,
          outcome: "abandoned",
        });
      } else {
        f.client.operationV2.mockRejectedValueOnce(
          new TasksClientError("http", outcome, 409, outcome),
        );
      }

      await expect(twoHoursLater(f)(fund(f))).rejects.toMatchObject({
        message: expect.stringContaining("Nothing new was signed. Try again later."),
      });
      expect(f.client.operationV2).toHaveBeenCalledTimes(outcome === "scanning" ? 256 : 1);
      if (outcome === "scanning") expect(f.sleep).toHaveBeenCalledWith(1000);
      expect(f.client.prepareV2).toHaveBeenCalledTimes(2);
      expect(await f.pending.preparation(V2_WRITE_ORDER, FUND_VERB)).toEqual(journal);
      nothingLeftTheMachine(f);
      expect(await spent(f)).toBe("100000000");
    },
  );

  it("waits for the hosted scan to finish before preparing fresh funding", async () => {
    const { f, first, journal } = await signedFunding(true);
    const next = renewedIntent(first);
    serveAuthorizedFunding(f, next);
    replayFunding(f, journal.idempotencyKey, () => f.prepared);
    f.client.operationV2
      .mockResolvedValueOnce({
        orderId: V2_WRITE_ORDER,
        operation: { ...f.prepared.operation, plan: null },
        outcome: "scanning",
      })
      .mockImplementationOnce(async () => {
        expect(f.sleep).toHaveBeenCalledExactlyOnceWith(1000);
        nothingLeftTheMachine(f);
        expect(await journalKey(f)).toBe(journal.idempotencyKey);
        return abandonedFunding;
      });

    await expect(twoHoursLater(f)(fund(f))).resolves.toMatchObject({ ok: true });
    expect(hostedCalls(f).slice(0, 2)).toEqual([
      ["abandon", { step: "v2-fund", proof: "expired-authorization" }],
      ["abandon", { step: "v2-fund", proof: "expired-authorization" }],
    ]);
    expect(f.typedSign).toHaveBeenCalledExactlyOnceWith(next.typedData);
  });

  const authorizationState = (f: Fixture, used: boolean | Error) => {
    const read = f.rpc.readContract.getMockImplementation()!;
    f.rpc.readContract.mockImplementation(async (call) => {
      if (call.functionName !== "authorizationState") return read(call);
      if (used instanceof Error) throw used;
      return used;
    });
  };

  it("renews signed funding without a hosted operation after USDC proves it expired unused", async () => {
    const { f, first } = await signedFunding(false);
    const next = renewedIntent(first);
    serveAuthorizedFunding(f, next);
    authorizationState(f, false);

    await expect(twoHoursLater(f)(fund(f))).resolves.toMatchObject({ ok: true });
    expect(f.rpc.readContract).toHaveBeenCalledWith(
      expect.objectContaining({
        address: BASE_USDC,
        functionName: "authorizationState",
        args: [first.typedData.message.from, first.typedData.message.nonce],
        blockNumber: 122n,
      }),
    );
    expect(f.client.operationV2.mock.calls.some(([, mode]) => mode === "abandon")).toBe(false);
    expect(f.client.prepareV2).toHaveBeenCalledTimes(2);
    expect(f.typedSign).toHaveBeenCalledExactlyOnceWith(next.typedData);
    expect(await spent(f)).toBe("100000000");
  });

  it("releases an unused funding reservation from its original UTC day", async () => {
    const { f, first } = await signedFunding(false, true);
    const tomorrow = new Date("2026-10-27T12:00:00Z");
    const timestamp = BigInt(tomorrow.getTime() / 1000);
    const next = renewedIntent(first, timestamp);
    serveAuthorizedFunding(f, next);
    authorizationState(f, false);
    f.rpc.getBlock.mockResolvedValue({ timestamp, number: 122n, hash: zeroHash });

    const rerun = createTaskV2Executor({ ...f.options, now: () => tomorrow });
    await expect(rerun(fund(f))).resolves.toMatchObject({ ok: true });
    expect(await spent(f)).toBe("0");
    expect((await readSpendLedger(f.input.ledgerPath, tomorrow, f.input.wallet)).spentAtomic).toBe(
      "100000000",
    );
    expect(f.typedSign).toHaveBeenCalledExactlyOnceWith(next.typedData);
  });

  it.each(["used", "still live", "at expiry", "reorg", "RPC error"] as const)(
    "keeps signed funding without a hosted operation when USDC proof is %s",
    async (outcome) => {
      const { f, first, journal } = await signedFunding(false);
      const rerun = twoHoursLater(f);
      const expiry = BigInt(first.typedData.message.validBefore);
      if (outcome === "still live" || outcome === "at expiry")
        f.rpc.getBlock.mockResolvedValueOnce({
          timestamp: outcome === "at expiry" ? expiry : expiry - 1n,
          number: 122n,
          hash: zeroHash,
        });
      if (outcome === "reorg")
        f.rpc.getBlock
          .mockResolvedValueOnce({ timestamp: expiry + 1n, number: 122n, hash: zeroHash })
          .mockResolvedValueOnce({
            timestamp: expiry + 1n,
            number: 122n,
            hash: `0x${"ab".repeat(32)}`,
          });
      authorizationState(f, outcome === "RPC error" ? new Error("offline") : outcome === "used");

      await expect(rerun(fund(f))).rejects.toMatchObject({
        message: expect.stringContaining("Nothing new was signed. Try again later."),
      });
      expect(f.client.operationV2).not.toHaveBeenCalled();
      expect(f.client.prepareV2).toHaveBeenCalledTimes(1);
      if (outcome === "reorg")
        expect(f.rpc.getBlock.mock.calls).toEqual([
          [{ blockNumber: 122n }],
          [{ blockNumber: 122n }],
        ]);
      expect(await f.pending.preparation(V2_WRITE_ORDER, FUND_VERB)).toEqual(journal);
      nothingLeftTheMachine(f);
      expect(await spent(f)).toBe("100000000");
    },
  );

  it("proves expiry and renews after a crash between reserving spend and marking the signature", async () => {
    const { f, first } = await signedFunding(false, false, false);
    const next = renewedIntent(first);
    serveAuthorizedFunding(f, next);
    authorizationState(f, false);

    await expect(twoHoursLater(f)(fund(f))).resolves.toMatchObject({ ok: true });
    expect(f.rpc.readContract).toHaveBeenCalledWith(
      expect.objectContaining({ functionName: "authorizationState", blockNumber: 122n }),
    );
    expect(f.typedSign).toHaveBeenCalledExactlyOnceWith(next.typedData);
    expect(await spent(f)).toBe("100000000");
  });

  it("releases an expired legacy funding reservation without a task key", async () => {
    const f = onBase(await fixture("v2-fund"), READINESS_V2_ONLY);
    f.input.policy = { maxPerTaskUsd: 100, approveAboveUsd: 100 };
    f.input.caps = { perCallAtomic: "1", perDayAtomic: "100000000" };
    const first = fundingIntent(8453, BASE_USDC);
    await f.pending.putPreparation(V2_WRITE_ORDER, FUND_VERB, {
      idempotencyKey: V2_WRITE_OPERATION,
      inputs: { action: "fund" },
      preparedV2: first,
    });
    await reserveSpend(100000000n, f.input.caps, {
      kind: "escrow-funding",
      ledgerPath: f.input.ledgerPath,
      wallet: f.input.wallet,
      reservationId: V2_WRITE_OPERATION,
      now: f.options.now!(),
      maxPerTaskAtomic: 100000000n,
    });
    const next = renewedIntent(first);
    serveAuthorizedFunding(f, next);
    authorizationState(f, false);

    await expect(twoHoursLater(f)(fund(f))).resolves.toMatchObject({ ok: true });
    expect(f.rpc.readContract).toHaveBeenCalledWith(
      expect.objectContaining({ functionName: "authorizationState", blockNumber: 122n }),
    );
    expect(f.typedSign).toHaveBeenCalledExactlyOnceWith(next.typedData);
    expect(await spent(f)).toBe("100000000");
  });

  it("reuses a signed funding authorization within its window", async () => {
    const { f, first } = await signedFunding(true);
    await expect(f.execute(fund(f))).resolves.toMatchObject({ ok: true });
    expect(f.client.operationV2.mock.calls.some(([, mode]) => mode === "abandon")).toBe(false);
    expect(f.client.prepareV2).toHaveBeenCalledTimes(1);
    expect(f.typedSign).toHaveBeenCalledExactlyOnceWith(first.typedData);
    expect(await spent(f)).toBe("100000000");
  });

  it("does not sign a reserved funding authorization for the first time while Tasks is unavailable", async () => {
    const f = onBase(await fixture("v2-fund"), READINESS_V2_ONLY);
    authorizedFunding(f, 8453, BASE_USDC);
    // The spend is reserved, then the vault fails: no signature exists.
    f.typedSign.mockRejectedValueOnce(new Error("vault closed"));
    await expect(f.execute(fund(f))).rejects.toMatchObject({ code: "chain_error" });
    expect(await spent(f)).toBe("100000000");
    serve(f, READINESS_UNAVAILABLE);
    await expect(f.execute(fund(f))).rejects.toMatchObject({
      code: "tasks_unavailable",
      message:
        "vAPI reports Tasks as unavailable on Base right now. No new signature was made. An authorization signed earlier stays valid until it expires. Try again later.",
    });
    f.client.deployment.mockRejectedValue(new TasksClientError("network", "offline"));
    await expect(f.execute(fund(f))).rejects.toMatchObject({
      code: "tasks_unavailable",
      message: expect.stringContaining("No new signature was made."),
    });
    // Only the failed attempt reached the vault, and nothing was uploaded or sent.
    expect(f.typedSign).toHaveBeenCalledTimes(1);
    expect(f.client.confirmV2Signature).not.toHaveBeenCalled();
    expect(f.sign).not.toHaveBeenCalled();
    serve(f, READINESS_V2_ONLY);
    expect(await f.execute(fund(f))).toMatchObject({ ok: true });
    expect(f.typedSign).toHaveBeenCalledTimes(2);
    expect(await spent(f)).toBe("100000000");
  });
  it("sends the saved transaction of a signed authorization although Tasks is now unavailable", async () => {
    const f = onBase(await fixture("v2-fund"), READINESS_V2_ONLY);
    authorizedFunding(f, 8453, BASE_USDC);
    await sentThenDropped(f, { action: "fund" }, "100000000");
    serve(f, READINESS_UNAVAILABLE);
    expect(await f.execute(fund(f))).toMatchObject({
      ok: true,
      operation: { state: "confirmed", step: "v2-fund" },
    });
    expect(f.sign).toHaveBeenCalledTimes(1);
    expect(await spent(f)).toBe("100000000");
  });
  it("finishes a mined funding on a later day without asking the cap, approval or the deadline", async () => {
    const f = onBase(await fixture("v2-fund"), READINESS_V2_ONLY);
    f.input.caps = { perCallAtomic: "1", perDayAtomic: "150000000" };
    await sentThenDropped(f, { action: "fund" }, "100000000");
    nodeHoldsItAsMined(f);
    // Half an hour before the deadline, on a day whose cap has 50 USDC left, with stricter
    // limits than on the first run. The API still holds the step as prepared.
    const later = new Date(Date.parse(DEADLINE) - 1_800_000);
    f.rpc.getBlock.mockResolvedValue({ timestamp: BigInt(later.getTime() / 1000) });
    await reserveSpend(100_000_000n, f.input.caps, {
      kind: "escrow-funding",
      taskKey: "33333333-3333-4333-8333-333333333333",
      maxPerTaskAtomic: 200_000_000n,
      wallet: f.input.wallet,
      ledgerPath: f.input.ledgerPath,
      now: later,
      reservationId: "44444444-4444-4444-8444-444444444444",
    });
    const rerun = createTaskV2Executor({ ...f.options, now: () => later });
    expect(
      await rerun({ ...fund(f), policy: { maxPerTaskUsd: 50, approveAboveUsd: 0 } }),
    ).toMatchObject({ ok: true, operation: { state: "confirmed", step: "v2-fund" } });
    // Reported, not signed or sent again.
    expect(f.sign).toHaveBeenCalledTimes(1);
    expect(f.rpc.sendRawTransaction).toHaveBeenCalledTimes(1);
    const reported = f.client.operationV2.mock.calls.filter(([, mode]) => mode === "transaction");
    expect(reported).toHaveLength(2);
    expect(reported.at(-1)![2].transactionHash).toBe(
      keccak256(f.rpc.sendRawTransaction.mock.calls[0]![0].serializedTransaction),
    );
    // Counted once, on the day it was reserved; the later day holds only the other task.
    expect(await spent(f)).toBe("100000000");
    expect((await readSpendLedger(f.input.ledgerPath, later, f.input.wallet)).spentAtomic).toBe(
      "100000000",
    );
    const rows = JSON.parse(await readFile(f.input.ledgerPath, "utf8")) as {
      rows: { date: string; reservations?: { taskKey?: string }[] }[];
    };
    expect(
      rows.rows.map((row) => [row.date, row.reservations?.map((entry) => entry.taskKey)]),
    ).toEqual([
      ["2026-10-26", [V2_WRITE_ORDER]],
      ["2026-10-28", ["33333333-3333-4333-8333-333333333333"]],
    ]);
  });
  it("finishes a mined authorized funding after its authorization window, without signing again", async () => {
    const f = onBase(await fixture("v2-fund"), READINESS_V2_ONLY);
    authorizedFunding(f, 8453, BASE_USDC);
    await sentThenDropped(f, { action: "fund" }, "100000000");
    const key = await journalKey(f);
    const rerun = twoHoursLater(f);
    // The node does not know the transaction: the saved authorization is kept, not replaced,
    // and the expired window is named.
    await expect(rerun(fund(f))).rejects.toMatchObject({
      code: "v2_plan_mismatch",
      message: expect.stringContaining("bounded time window"),
    });
    expect(await journalKey(f)).toBe(key);
    expect(f.client.prepareV2).toHaveBeenCalledTimes(1);
    expect(f.typedSign).toHaveBeenCalledTimes(1);
    expect(f.client.operationV2.mock.calls.some(([, mode]) => mode === "abandon")).toBe(false);
    // The node holds it as mined: the rerun reports it and finishes.
    nodeHoldsItAsMined(f);
    expect(await rerun(fund(f))).toMatchObject({
      ok: true,
      operation: { state: "confirmed", step: "v2-fund" },
    });
    expect(f.typedSign).toHaveBeenCalledTimes(1);
    expect(f.client.confirmV2Signature).toHaveBeenCalledTimes(1);
    expect(f.sign).toHaveBeenCalledTimes(1);
    expect(f.rpc.sendRawTransaction).toHaveBeenCalledTimes(1);
    expect(await spent(f)).toBe("100000000");
  });
  it("signs nothing new for a mined funding, whatever step vAPI asks for", async () => {
    const f = onBase(await fixture("v2-fund"), READINESS_V2_ONLY);
    authorizedFunding(f, 8453, BASE_USDC);
    await sentThenDropped(f, { action: "fund" }, "100000000");
    nodeHoldsItAsMined(f);
    // The API answers with an approval that would pass every plan check.
    const approval = {
      ...f.prepared.operation,
      step: "v2-approve-usdc" as const,
      plan: {
        ...f.prepared.operation.plan,
        step: "v2-approve-usdc" as const,
        to: BASE_USDC,
        data: encodeFunctionData({
          abi: parseAbi(["function approve(address,uint256) returns (bool)"]),
          functionName: "approve",
          args: [state.escrow, 100_000_000n],
        }),
      },
    };
    f.client.operationV2.mockImplementation(async () => ({
      ...f.prepared,
      operation: approval,
      recovered: false,
      scanComplete: true,
    }));
    await expect(
      f.execute({ ...fund(f), policy: { maxPerTaskUsd: 50, approveAboveUsd: 0 } }),
    ).rejects.toMatchObject({
      code: "invalid_response",
      message:
        "vAPI asks for an earlier step although the last step of this operation is mined. Nothing was signed.",
    });
    expect(f.sign).toHaveBeenCalledTimes(1);
    expect(f.typedSign).toHaveBeenCalledTimes(1);
    expect(f.rpc.sendRawTransaction).toHaveBeenCalledTimes(1);
  });
  it("prepares a new authorization when the saved one ran out before anything was signed", async () => {
    const f = onBase(await fixture("v2-fund"), READINESS_V2_ONLY);
    const first = authorizedFunding(f, 8453, BASE_USDC);
    walletHolds(f, 0n);
    await expect(f.execute(fund(f))).rejects.toMatchObject({ code: "insufficient_usdc" });
    const key = await journalKey(f);
    // Inside the window the saved authorization is used again.
    await expect(f.execute(fund(f))).rejects.toMatchObject({ code: "insufficient_usdc" });
    expect(f.client.prepareV2).toHaveBeenCalledTimes(1);
    expect(await journalKey(f)).toBe(key);
    // Two hours later the wallet is topped up. vAPI hands out a new authorization.
    walletHolds(f, 1_000_000_000n);
    const second = renewedIntent(first);
    serveAuthorizedFunding(f, second);
    expect(await twoHoursLater(f)(fund(f))).toMatchObject({ ok: true });
    expect(f.client.prepareV2).toHaveBeenCalledTimes(2);
    const keys = (
      f.client.prepareV2.mock.calls as unknown as [string, unknown, { idempotencyKey: string }][]
    ).map((call) => call[2].idempotencyKey);
    expect(keys[0]).toBe(key);
    expect(keys[1]).not.toBe(key);
    expect(f.typedSign).toHaveBeenCalledTimes(1);
    expect(f.typedSign).toHaveBeenCalledWith(second.typedData);
    expect(await spent(f)).toBe("100000000");
  });
  it("holds the unsigned steps of a started create, approve and fund sequence", async () => {
    const f = onBase(await fixture("v2-approve-usdc"), READINESS_V2_ONLY);
    freshFunding(
      f,
      encodeFunctionData({
        abi: escrowFactoryV2Abi,
        functionName: "createEscrow",
        args: creationArgs(f.view, BASE, 0),
      }),
      BASE,
    );
    // The clone is created; the node then refuses to estimate the approval.
    const estimate = vi.mocked(prepareTransactionRequest);
    estimate
      .mockImplementationOnce(estimate.getMockImplementation()!)
      .mockRejectedValueOnce(new Error("execution reverted"));
    await expect(f.execute({ ...f.input, write: { action: "fund" } })).rejects.toMatchObject({
      code: "chain_error",
    });
    expect(f.sign).toHaveBeenCalledTimes(1);
    serve(f, READINESS_UNAVAILABLE);
    await expect(f.execute({ ...f.input, write: { action: "fund" } })).rejects.toMatchObject({
      code: "tasks_unavailable",
      message: `vAPI reports Tasks as unavailable on Base right now. ${STILL_STANDS}`,
    });
    expect(f.sign).toHaveBeenCalledTimes(1);
    expect(f.rpc.sendRawTransaction).toHaveBeenCalledTimes(1);
    serve(f, READINESS_V2_ONLY);
    expect(await f.execute({ ...f.input, write: { action: "fund" } })).toMatchObject({
      ok: true,
      operation: { step: "v2-fund", state: "confirmed" },
    });
    expect(f.sign).toHaveBeenCalledTimes(3);
    expect(await spent(f)).toBe("100000000");
  });
  it("takes a saved signed transaction alone as proof that the operation started", async () => {
    const f = onBase(await fixture("v2-fund"), READINESS_V2_ONLY);
    await sentThenDropped(f, { action: "fund" }, "100000000");
    // The spend ledger is lost; the signed transaction is still saved next to the journal.
    await rm(f.input.ledgerPath);
    serve(f, READINESS_UNAVAILABLE);
    walletHolds(f, 0n);
    expect(await f.execute({ ...f.input, write: { action: "fund" } })).toMatchObject({ ok: true });
    expect(f.sign).toHaveBeenCalledTimes(1);
    expect(await spent(f)).toBe("100000000");
  });
  it("still refuses a first run that only kept its preparation", async () => {
    const f = onBase(await fixture("v2-fund"), READINESS_UNAVAILABLE);
    const intent = authorizedFunding(f, 8453, BASE_USDC);
    const run = () => f.execute({ ...f.input, write: { action: "fund" }, prepared: intent });
    await expect(run()).rejects.toMatchObject({ code: "tasks_unavailable" });
    // The journal and the intent are saved, but nothing was signed: the rerun is a first run.
    await expect(run()).rejects.toMatchObject({
      code: "tasks_unavailable",
      message:
        "vAPI reports Tasks as unavailable on Base right now. Nothing was signed and no money moved. Try again later.",
    });
    nothingLeftTheMachine(f);
    await noLedger(f);
  });
});
