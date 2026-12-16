import { encodeFunctionData, keccak256, toBytes, type Hex, type PublicClient } from "viem";
import type { PrivateKeyAccount } from "viem/accounts";
import { vi } from "vitest";

import { canonicalJson } from "../canonical-json.js";
import { createTasksClient, type TasksClient } from "../client.js";
import { createPendingTransactions } from "../pending-transactions.js";
import type { CreateOrderResponse } from "../types.js";
import { bountyPoolV1Abi } from "../v2-abi.js";
import { createTaskV2Executor } from "../v2-execution.js";
import { getTrustedTasksV2Deployment } from "../v2-trust.js";
import type { TaskV2OperationResponse } from "../v2-write.js";
import { v2PoolVapiIdTerms } from "./tasks-v2.js";
import { v2WritePrepared } from "./tasks-v2-writes.js";

const escrow = `0x${"22".repeat(20)}` as const;
const budget = 500_000n;
const reward = 100_000n;
const feeBp = 500;

export const fundingFallbackCases = [
  ["v1_order", true],
  ["v1_order", false],
  ["v2_writes_disabled", true],
  ["v2_writes_disabled", false],
  ["v1_order", undefined],
  ["v2_writes_disabled", undefined],
] as const;

export function refusedFunding(code: string) {
  const fetch = vi.fn(async () =>
    Response.json({ code, error: { code } }, { status: code === "v1_order" ? 409 : 404 }),
  );
  const { prepareV2 } = createTasksClient({ baseUrl: "https://tasks.example", fetch });
  return { fetch, prepareV2 };
}

export const postedCutoffCases = [
  ["changed", "24h", "2026-10-08T13:00:00.000Z"],
  ["dropped", "24h", undefined],
  ["added", undefined, "2026-10-09T12:00:00.000Z"],
  ["matching", "24h", "2026-10-09T12:00:00.000Z"],
] as const;

export function poolPostFunding(
  account: PrivateKeyAccount,
  orderId: string,
  claimsCloseAt?: string,
  requireHuman = false,
) {
  const pin = getTrustedTasksV2Deployment(8453);
  const title = "Record a proof";
  const description = "Submit a working proof.";
  const deadlineAt = "2026-10-10T12:00:00.000Z";
  const terms = {
    ...v2PoolVapiIdTerms,
    ...(claimsCloseAt === undefined ? {} : { claimsCloseAt }),
    pool: {
      ...v2PoolVapiIdTerms.pool,
      ...(requireHuman ? { requireHuman: true } : {}),
      budgetBaseUnits: String(budget),
      rewardPerClaimBaseUnits: String(reward),
    },
  };
  const view = {
    workOrder: {
      version: "work-order-view-v1",
      id: orderId,
      title,
      description,
      clientAddress: account.address,
      terms,
      market: { budget: { network: "eip155:8453", amountBaseUnits: String(budget) }, deadlineAt },
      milestones: [],
      v2State: {
        escrow,
        feeBp,
        totalBaseUnits: String(budget),
        paidBaseUnits: "0",
        refundedBaseUnits: "0",
        milestones: [],
      },
    },
  } as unknown as CreateOrderResponse;
  const from = account.address.toLowerCase() as Hex;
  const prepared = {
    orderId,
    kind: "transaction",
    operation: {
      ...v2WritePrepared.operation,
      expectedActor: from,
      step: "v2-fund",
      plan: {
        ...v2WritePrepared.operation.plan,
        step: "v2-fund",
        chainId: 8453,
        network: "eip155:8453",
        from,
        to: escrow,
        data: encodeFunctionData({ abi: bountyPoolV1Abi, functionName: "fund" }),
      },
    },
  } as const;
  const client = {
    deployment: vi.fn<TasksClient["deployment"]>(async () => ({
      configured: true,
      chainId: 8453,
      network: "eip155:8453",
      feeBp,
      explorerUrl: "https://basescan.org",
      escrowContract: pin.escrowFactoryV2,
      feeRouter: escrow,
      usdc: pin.usdc,
      capabilities: { erc3009Funding: false, vapiVerify: false },
      eip3009Domain: null,
      maxEscrowAmountBaseUnits: "500000000",
      defaults: { workDurationSeconds: 172800 },
      verifyReviewPriceBaseUnits: null,
    })),
    post: vi.fn<NonNullable<TasksClient["post"]>>(async () => ({ task: view, funding: prepared })),
    getOrder: vi.fn(async () => view),
    prepareV2: vi.fn(),
    signV2: vi.fn(),
    confirmV2Signature: vi.fn(),
    operationV2: vi.fn<NonNullable<TasksClient["operationV2"]>>(async (_id, mode, body) => {
      if (mode === "recover") return { ...prepared, recovered: false, scanComplete: true };
      const submitted: TaskV2OperationResponse = {
        orderId,
        operation: {
          ...prepared.operation,
          state: mode === "transaction" ? "submitted" : "confirmed",
          transactionHash: body.transactionHash as Hex,
          plan: null,
        },
      };
      return submitted;
    }),
  };
  const reads: Record<string, unknown> = {
    paymentToken: pin.usdc,
    isPool: true,
    FACTORY: pin.bountyPoolFactoryV1,
    USDC: pin.usdc,
    poster: from,
    verifier: from,
    budget,
    feeBp,
    rewardPerClaim: reward,
    deadline: BigInt(Date.parse(deadlineAt) / 1000),
    gate: 1,
    termsHash: keccak256(
      toBytes(
        canonicalJson({
          version: "work-pool-terms-v2",
          title,
          description,
          terms,
        }),
      ),
    ),
    predictPool: escrow,
    maxPoolBudget: 500_000_000n,
    balanceOf: budget,
  };
  const sign = vi.spyOn(account, "signTransaction");
  const signTyped = vi.spyOn(account, "signTypedData");
  const send = vi.fn(async ({ serializedTransaction }: { serializedTransaction: Hex }) =>
    keccak256(serializedTransaction),
  );
  const rpc = {
    getChainId: async () => 8453,
    readContract: async ({ functionName }: { functionName: string }) => {
      if (!(functionName in reads)) throw new Error(`Unexpected RPC read ${functionName}`);
      return reads[functionName];
    },
    getBalance: async () => 1n,
    getTransactionCount: async () => 0,
    getBlock: async () => ({}),
    getGasPrice: async () => 1n,
    estimateGas: async () => 100_000n,
    sendRawTransaction: send,
    waitForTransactionReceipt: async () => ({ status: "success" }),
  };
  const rpcFor = () => rpc as unknown as PublicClient;
  function executor(home: string, now: () => Date) {
    return createTaskV2Executor({
      account,
      client: client as unknown as TasksClient,
      pending: createPendingTransactions(home),
      rpcFor,
      now,
    });
  }
  return { client, executor, rpcFor, sign, signTyped, send };
}
