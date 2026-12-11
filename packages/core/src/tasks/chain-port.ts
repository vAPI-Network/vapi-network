import type { TasksClientError } from "./client.js";
import type { Address } from "viem";
import type { ScopeBinding } from "./scope-bindings.js";
import type { FrozenDeliveryManifest } from "./delivery-manifest.js";
import type { CreateEscrowResponse, GetOrderResponse } from "./types.js";

export type TaskMilestone = Extract<
  GetOrderResponse["workOrder"],
  { version: "work-order-view-v1" }
>["milestones"][number];

export type TasksChainResult = {
  txHash: `0x${string}`;
  operation: CreateEscrowResponse["operation"];
  milestone: Pick<
    TaskMilestone,
    "id" | "workOrderId" | "state" | "escrowState" | "resolution" | "share" | "shareVariants"
  >;
  resumedFromServer?: true;
  blockNumber?: string;
};

export type VerifiedFundingCoordinates = {
  network: string;
  asset: Address;
  payTo: Address;
  amount: string;
  poster: Address;
};
export type FundingAuthorization = {
  coordinates: VerifiedFundingCoordinates;
  nonce: `0x${string}`;
  validBefore: string;
};
export type TasksEscrowOperation = {
  escrowId: string;
  idempotencyKey: string;
  /** Avoid listing private orders when the caller already knows the parent. */
  orderId?: string;
  counterparty?: string;
};

/**
 * The adapter owns local signing, server preparation, exact plan broadcast, transaction
 * recording, receipt waiting, and reconciliation. escrowId is the milestone ID,
 * not the clone address. Use the supplied key to prepare one logical operation.
 * Derive stable keys for subsequent requests from that key, the operation and step.
 * A resolved result contains reconciled state, never a simulated transaction.
 * The adapter validates the active signer against the authenticated party,
 * plan.from, and operation.expectedActor, and checks the frozen funding amount.
 */
export interface TasksChain {
  executeV2?: ReturnType<typeof import("./v2-execution.js").createTaskV2Executor>;
  /** Jury ballot sealing and case reads bound to the same local wallet. */
  juryV2?: import("./v2-jury.js").TaskV2Jury;
  readonly available: boolean;
  readonly signingAddress?: Address;
  /**
   * Drops the saved preparation of a finished bounty commit or withdrawal from the journal
   * this chain signs with, so a later run prepares afresh instead of resuming it.
   */
  completeBountyEntryPreparation?(
    orderId: string,
    step: "v2-commit-submission" | "v2-withdraw-submission",
    operationId: string,
    actor?: Address,
  ): Promise<void>;
  /** Resolve the trusted local wallet identity without signing. */
  getSigningAddress?(): Promise<Address>;
  bindScope?(binding: ScopeBinding): Promise<void>;
  createEscrow(input: {
    orderId: string;
    idempotencyKey: string;
    counterparty?: string;
  }): Promise<TasksChainResult>;
  /** Read-only verification shared with standard x402 funding; never signs or broadcasts. */
  validateFunding?(
    input: TasksEscrowOperation & { grossBaseUnits: bigint },
  ): Promise<VerifiedFundingCoordinates>;
  /** Verify expiry and nonce state at the same trusted chain block. Never infer expiry from the local clock alone. */
  fundingAuthorizationState?(
    input: VerifiedFundingCoordinates & { nonce: `0x${string}`; validBefore: string },
  ): Promise<boolean>;
  /**
   * Sign EIP-3009 ReceiveWithAuthorization locally BEFORE preparing funding.
   * Once the authorization may have left the machine, failures must retain the
   * spend reservation even if no transaction was broadcast. Only a typed error
   * with broadcast:false and authorizationExposed:false permits rollback.
   */
  fund(
    input: TasksEscrowOperation & {
      grossBaseUnits: bigint;
      fundingIntent?: unknown;
      beforeFundingSignature?: (authorization: FundingAuthorization) => Promise<void>;
    },
  ): Promise<TasksChainResult>;
  /** Prepare with manifest file IDs and exact note; verify the server's hash before broadcasting. */
  deliver(
    input: TasksEscrowOperation & { manifest: FrozenDeliveryManifest; note: string },
  ): Promise<TasksChainResult>;
  release(input: TasksEscrowOperation): Promise<TasksChainResult>;
  refund(input: TasksEscrowOperation): Promise<TasksChainResult>;
  disputeFee(input: TasksEscrowOperation): Promise<bigint>;
  dispute(
    input: TasksEscrowOperation & {
      evidenceHash: `0x${string}`;
      feeBaseUnits?: bigint;
      beforeSign?: () => Promise<void>;
    },
  ): Promise<TasksChainResult>;
  counterEvidence(
    input: TasksEscrowOperation & {
      evidenceHash: `0x${string}`;
      feeBaseUnits?: bigint;
      beforeSign?: () => Promise<void>;
    },
  ): Promise<TasksChainResult>;
  resolveUnmatched(input: TasksEscrowOperation): Promise<TasksChainResult>;
  /** EIP-191 personal_sign over canonicalJson(scope.signingPayload), passed as a string. */
  signScopeMessage(message: string): Promise<`0x${string}`>;
}

/** Adapters must mark ambiguous submission and all post-broadcast failures true. */
export class TasksChainError extends Error {
  /** False only when the adapter proves no redeemable funding authorization left the machine. */
  readonly authorizationExposed: boolean;
  readonly transactionHash?: `0x${string}`;
  declare readonly refusal?: TasksClientError;

  constructor(
    message: string,
    readonly broadcast: boolean,
    options?: ErrorOptions & {
      authorizationExposed?: boolean;
      transactionHash?: `0x${string}`;
      refusal?: TasksClientError;
    },
  ) {
    super(message, options);
    this.name = "TasksChainError";
    // Unspecified exposure is uncertain, so funding keeps its reservation.
    this.authorizationExposed = options?.authorizationExposed ?? true;
    this.transactionHash = options?.transactionHash;
    if (options?.refusal) this.refusal = options.refusal;
  }
}

export class TasksChainUnavailableError extends TasksChainError {
  readonly code = "chain_unavailable";

  constructor(readonly manifestHash?: `0x${string}`) {
    super("An acting wallet is required for task chain operations.", false, {
      authorizationExposed: false,
    });
    this.name = "TasksChainUnavailableError";
  }
}

async function unavailable(): Promise<never> {
  throw new TasksChainUnavailableError();
}

export const missingTasksChain: TasksChain = {
  available: false,
  createEscrow: unavailable,
  fund: unavailable,
  deliver: unavailable,
  release: unavailable,
  refund: unavailable,
  dispute: unavailable,
  disputeFee: unavailable,
  counterEvidence: unavailable,
  resolveUnmatched: unavailable,
  signScopeMessage: unavailable,
};
