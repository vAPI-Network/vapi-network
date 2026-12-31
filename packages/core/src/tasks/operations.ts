export {
  PENDING_SERVER_ROUTES,
  TASK_LIMITS,
  TASK_WATCH_STATES,
  TaskInputError,
  TaskOperationError,
  cachedMoneyClient,
  fundingRefusalReason,
  isMissingTaskEntity,
  nextTaskEvents,
  orderReceipts,
  parseTaskDuration,
  poolClaimTerms,
  proposalTerms,
  publicNotFoundFetch,
  readTaskFile,
  resolveTaskBearer,
  taskEventState,
  taskEventLine,
  taskMoneySnapshot,
  taskPolicyForWallet,
  taskRequest,
  requireTaskMethod,
  taskStateMatches,
  validTaskBrief,
} from "./operation-support.js";
export type {
  MoneySnapshot,
  PoolClaimTerms,
  ProposalTerms,
  TaskOperationContext,
  TaskPolicy,
  TaskRoute,
  TaskUnlock,
} from "./operation-support.js";

import type { SavedDraft } from "./hire.js";
import { checkPostedPool, poolPostForWire, viewNextAction } from "./v2.js";
import { isAddressEqual, type Address } from "viem";
import { z } from "zod";

import {
  disputeTask,
  counterEvidenceTask,
  resolveUnmatchedTask,
  fundTask,
  prepareDelivery,
  refundTask,
  releaseTask,
  signScope,
  type SignScopeActionResult,
  type FundTaskOutcome,
  type TaskDeliveryFile,
  type TaskFundingApproval,
} from "./actions.js";
import { requireTasksAvailable, taskNetworkName, tasksUnavailableError } from "./availability.js";
import { assertWithinTaskV2Limit, type TaskV2Shape } from "./v2-limits.js";
import { canonicalJson } from "./canonical-json.js";
import { TasksChainUnavailableError, type TasksChain } from "./chain-port.js";
import { TasksClientError, type TasksClient } from "./client.js";
import { POOL_HUMAN_CHECK, type PendingTransactions } from "./pending-transactions.js";
import { redactTaskV2Ballots, taskReadWithoutBallots } from "./v2-public.js";
import { parseFeeBp, taskMoney, type TaskMoney } from "./money.js";
import {
  proposalDurationSeconds,
  TASK_LIMITS,
  TaskDurationConflictError,
  TaskInputError,
  TaskOperationError,
  cachedMoneyClient,
  fundingRefusalReason,
  isMissingTaskEntity,
  orderReceipts,
  poolClaimTerms,
  proposalTerms,
  taskMoneySnapshot,
  taskRequest,
  requireTaskMethod,
  validTaskBrief,
  type MoneySnapshot,
  type TaskOperationContext,
  type TaskPolicy,
  type TaskUnlock,
} from "./operation-support.js";
import type {
  AnswerTaskInput,
  AskTaskInput,
  BoardQuery,
  CreateOrderInput,
  CreateOrderResponse,
  GetOrderResponse,
  PoolClaimProof,
  ProposeResponse,
  ReplyTaskInput,
  SubmissionProof,
  SubmitResponse,
  UploadFileInput,
} from "./types.js";
import {
  legacyProofSchema,
  poolClaimSigningPayloadSchema,
  poolInviteCodeSchema,
  submissionProofSchema,
  submitInputSchema,
} from "./types.js";
import { matchesPoolProofSpec, taskV2ProofSchema } from "./v2-write.js";
import type { SpendCaps } from "../config.js";
import type { WalletName } from "../wallet/wallet-name.js";
export async function searchTasks(
  context: TaskOperationContext,
  input: Pick<BoardQuery, "type" | "tab" | "limit" | "cursor"> & { open?: boolean; min?: bigint },
) {
  const board = await taskRequest(
    "search",
    "board",
    () =>
      context.client.board({
        ...(input.open ? { status: "open" } : {}),
        ...(input.type === undefined ? {} : { type: input.type }),
        ...(input.tab ? { tab: input.tab } : {}),
        ...(input.limit === undefined ? {} : { limit: input.limit }),
        ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
      }),
    context,
  );
  const accepts = (task: (typeof board.cards)[number]) =>
    (!input.open || task.state === "open") &&
    (input.min === undefined || (task.amount !== null && BigInt(task.amount.gross) >= input.min));
  return {
    ...board,
    cards: board.cards.filter(accepts),
    pinned: board.pinned && accepts(board.pinned) ? board.pinned : null,
  };
}

type PostTaskInput = {
  category?: CreateOrderInput["policyFamily"];
  draft?: boolean;
  order: CreateOrderInput;
  amount: bigint;
  intake?: "proposals" | "submissions";
  maxAwards?: number;
  deadlineAt: string;
  webhook?: string;
  onFeeUnavailable?: () => void;
  fund?: boolean;
};
type PostedTask = {
  result: CreateOrderResponse & { webhook?: Awaited<ReturnType<TasksClient["configureWebhook"]>> };
  warnings?: CreateOrderResponse["warnings"];
  money: TaskMoney;
  feeUnavailable: boolean;
  unsupportedFields: string[];
  postingMovesMoney: false;
  fundingIdempotencyKey?: string;
  funding?: { error?: string; kind?: "eip712" | "transaction"; [key: string]: unknown };
};
export async function postTask(
  context: TaskOperationContext,
  input: PostTaskInput,
): Promise<PostedTask | (SavedDraft & { webhookConfigured?: false })> {
  if ((input.draft || input.order.draft) && input.fund)
    throw new TaskInputError("A draft cannot be funded.");
  if ((input.draft || input.order.draft) && input.webhook !== undefined)
    throw new TaskInputError(
      "A draft cannot have a webhook. Configure the webhook after you publish the task.",
    );
  const order = poolPostForWire({
    ...input.order,
    ...(input.category === undefined ? {} : { policyFamily: input.category }),
    ...(input.draft ? { draft: true } : {}),
  });
  let deployment: Awaited<ReturnType<TasksClient["deployment"]>>;
  try {
    deployment = await context.client.deployment();
  } catch {
    input.onFeeUnavailable?.();
    throw new TaskOperationError(
      "deployment_unavailable",
      "The Tasks deployment is unavailable, so the market network cannot be selected.",
    );
  }
  // Funding is the step that puts money into Tasks, so a post that asks for it stops here,
  // before the order exists, when vAPI reports Tasks as unavailable.
  if (input.fund)
    requireTasksAvailable("fund", deployment, "Nothing was posted or signed and no money moved.");
  // The fee and the size limit come from the pinned factory where this machine can read it;
  // the hosted fee is the fallback. `amount` is per winner for a bounty.
  const declared = input.order as { shape?: TaskV2Shape; bounty?: { winners?: number } };
  const shape = declared.shape ?? (input.intake === "submissions" ? "bounty" : "task");
  const total =
    input.amount *
    BigInt(shape === "bounty" ? (declared.bounty?.winners ?? input.maxAwards ?? 1) : 1);
  const limits =
    typeof deployment.chainId === "number"
      ? await context.limitsV2?.(deployment.chainId, shape).catch(() => undefined)
      : undefined;
  if (limits) assertWithinTaskV2Limit(total, limits, "Nothing was posted and no money moved.");
  const feeBp = limits?.feeBp ?? parseFeeBp(deployment);
  const feeUnavailable = feeBp === null;
  if (feeUnavailable) input.onFeeUnavailable?.();
  const money = taskMoney(input.amount, feeBp);
  const postingKey = context.randomUUID();
  const response = await taskRequest(
    "post",
    input.fund ? "post" : "createOrder",
    () =>
      (input.fund ? requireTaskMethod(context.client, "post") : context.client.createOrder)(
        {
          ...(input.fund ? { fund: true } : {}),
          ...order,
          market: {
            intake: input.intake ?? "proposals",
            maxAwards: input.maxAwards ?? 1,
            audience: "anyone",
            proofKinds: input.intake === "submissions" ? ["url", "file"] : [],
            budget: {
              network: deployment.network,
              asset: "USDC",
              amountBaseUnits: input.amount.toString(),
            },
            deadlineAt: input.deadlineAt,
            ...order.market,
          },
        },
        { idempotencyKey: postingKey },
      ),
    context,
  );
  // A linked agent can get a draft it did not ask for. A draft has no webhook endpoint.
  if (!("workOrder" in response) && !("task" in response))
    return input.webhook === undefined ? response : { ...response, webhookConfigured: false };
  const result =
    "task" in response ? (response.task as CreateOrderResponse) : (response as CreateOrderResponse);
  if (order.draft)
    throw new TaskOperationError(
      "invalid_response",
      "The server published task " +
        result.workOrder.id +
        " instead of saving a private draft. Review it before retrying.",
    );
  checkPostedPool(order, result);
  if (order.shape === "pool" && order.pool && context.pending)
    await context.pending.putPreparation(result.workOrder.id, POOL_HUMAN_CHECK, {
      idempotencyKey: postingKey,
      inputs: order.pool.requireHuman === true,
    });
  let funding =
    "funding" in response
      ? (response.funding as {
          error?: string;
          kind?: "eip712" | "transaction";
          [key: string]: unknown;
        })
      : undefined;
  if (input.fund && !funding?.error && !funding?.kind)
    funding = { error: "funding_intent_unavailable" };
  let webhook: Awaited<ReturnType<TasksClient["configureWebhook"]>> | undefined;
  if (input.webhook !== undefined) {
    try {
      webhook = await taskRequest(
        "post",
        "configureWebhook",
        () => context.client.configureWebhook(result.workOrder.id, { url: input.webhook! }),
        context,
      );
    } catch (error) {
      if (error instanceof TaskOperationError) {
        throw new TaskOperationError(
          error.code,
          `Task ${result.workOrder.id} was created, but its webhook was not configured: ${error.message}`,
          error.manifestHash,
        );
      }
      throw error;
    }
  }
  const { warnings, ...published } = result;
  const returnedWarnings = warnings?.length ? { warnings } : {};
  return {
    result: { ...published, ...returnedWarnings, ...(webhook === undefined ? {} : { webhook }) },
    ...returnedWarnings,
    money,
    feeUnavailable,
    unsupportedFields: [],
    postingMovesMoney: false,
    ...(funding === undefined ? {} : { funding, fundingIdempotencyKey: postingKey }),
  };
}
export async function proposeTask(
  context: TaskOperationContext,
  input: { id: string; price: bigint; durationSeconds: number; note: string; unlock: TaskUnlock },
): Promise<ProposeResponse> {
  const { workOrder } = await taskRequest(
    "propose",
    "getOrder",
    () => context.client.getOrder(input.id),
    context,
  );
  if (workOrder.id !== input.id)
    throw new TaskOperationError("invalid_response", "The response belongs to a different task.");
  const deployment = await taskRequest(
    "propose",
    "deployment",
    () => context.client.deployment(),
    context,
  );
  if (!deployment.configured)
    throw tasksUnavailableError(
      deployment.chainId,
      "No proposal was signed or sent.",
      "not_available",
    );
  const account = await input.unlock();
  const terms = {
    title: workOrder.title,
    description:
      input.note.length >= TASK_LIMITS.briefMin
        ? input.note
        : `${workOrder.description}\n\n${input.note}`,
    amount: input.price,
    durationSeconds: input.durationSeconds,
  };
  const payload = proposalTerms(input.id, account.address, deployment, terms);
  if (!validTaskBrief(terms.title, terms.description))
    throw new TaskInputError("The proposal terms do not fit the current task contract.");
  const signature = await account.signMessage(canonicalJson(payload));
  return await taskRequest(
    "propose",
    "propose",
    () =>
      context.client.propose(
        input.id,
        { signedPayload: payload, signature },
        { idempotencyKey: context.randomUUID() },
      ),
    { ...context, claimsCloseAt: workOrder.terms?.claimsCloseAt },
  );
}
const SUBMIT_FIELDS = {
  proof: "proof",
  files: "files",
  withdraw: "withdraw",
  proposalId: "proposalId",
  durationSeconds: "durationSeconds",
};

/**
 * Which submit inputs fit together. `submitTask` applies this itself; the CLI and
 * MCP call it first with the names their caller typed, so a bad combination is
 * refused before a file is read or a wallet is opened.
 */
export function checkSubmitInput(
  input: {
    proof?: readonly unknown[] | undefined;
    files?: readonly unknown[] | undefined;
    withdraw?: boolean | undefined;
    proposalId?: string | undefined;
    durationSeconds?: number | string | undefined;
  },
  names: typeof SUBMIT_FIELDS = SUBMIT_FIELDS,
): void {
  const evidence = Boolean(input.proof?.length || input.files?.length);
  if (!input.withdraw) {
    if (input.proposalId)
      throw new TaskInputError(`${names.proposalId} requires ${names.withdraw}.`);
    if (!evidence) throw new TaskInputError(`submit needs ${names.proof} or ${names.files}.`);
    return;
  }
  if (evidence)
    throw new TaskInputError(
      `${names.withdraw} cannot be combined with ${names.proof} or ${names.files}.`,
    );
  if (input.durationSeconds !== undefined)
    throw new TaskInputError(`${names.durationSeconds} cannot be combined with ${names.withdraw}.`);
}

export type BountyEntryNextStep = { action: "commit"; proposalId: string; message: string };
type SubmitResult = SubmitResponse & { nextStep?: BountyEntryNextStep };

/** vAPI stores the entry; only the entrant's own on-chain commitment makes it eligible. */
function bountyEntryNextStep(proposalId: string, deadlineAt: string | null): BountyEntryNextStep {
  const deadline = new Date(deadlineAt ?? Number.NaN);
  const at = Number.isNaN(deadline.getTime()) ? "" : ` (${deadline.toISOString()})`;
  return {
    action: "commit",
    proposalId,
    message: `The entry is stored but not on chain yet. Commit it at least 10 minutes before the deadline${at} to be eligible for an award. This costs gas and moves no USDC.`,
  };
}

/** The response schema keeps unknown fields, so drop a `nextStep` that the server sent. */
function submitResult(response: SubmitResponse, nextStep?: BountyEntryNextStep): SubmitResult {
  const result: SubmitResult = { ...response };
  delete result.nextStep;
  return nextStep ? { ...result, nextStep } : result;
}

export async function submitTask(
  context: TaskOperationContext,
  input: {
    id: string;
    proof: SubmissionProof[];
    files: UploadFileInput[];
    unlock: TaskUnlock;
    withdraw?: boolean;
    proposalId?: string;
    address?: string;
    durationSeconds?: number;
  },
): Promise<SubmitResult> {
  checkSubmitInput(input);
  if (input.withdraw) {
    let proposalId = input.proposalId;
    if (!proposalId) {
      if (!input.address)
        throw new TaskInputError("The acting wallet address is required to select a submission.");
      const { workOrder } = await taskRequest(
        "submit",
        "getOrder",
        () => context.client.getOrder(input.id),
        context,
      );
      if (workOrder.id !== input.id || workOrder.version !== "work-order-view-v1")
        throw new TaskInputError("A private task view is required to withdraw a submission.");
      const matches = workOrder.proposals.filter(
        (item) =>
          item.providerAddress.toLowerCase() === input.address!.toLowerCase() &&
          item.state === "pending" &&
          item.signedPayload.kind === "submission",
      );
      if (matches.length !== 1)
        throw new TaskInputError(
          "Supply proposalId when a single active submission cannot be selected.",
        );
      proposalId = matches[0]!.id;
    }
    const withdrawn = await taskRequest(
      "submit",
      "submit",
      () =>
        context.client.submit(
          input.id,
          { withdraw: true, proposalId },
          { idempotencyKey: context.randomUUID() },
        ),
      context,
    ).catch((error: unknown) => {
      // The hosted endpoint tests commitment finality under the same lock as the deletion.
      if (error instanceof TaskOperationError && error.code === "submission_withdrawal_pending")
        throw new TaskOperationError(
          error.code,
          `If your bounty commitment is still active, run vapi task submit ${input.id} --action withdraw with the same account. Once the chain withdrawal is confirmed, retry withdrawing the stored entry.`,
          undefined,
          error.details,
        );
      throw error;
    });
    return submitResult(withdrawn);
  }
  // Each upload contributes one fixed-width SHA-256 and its file name to the proof note.
  const projected = [
    ...input.proof,
    ...input.files.map(({ fileName }) => ({
      kind: "file",
      value: "0".repeat(64),
      label: fileName,
    })),
  ];
  if (!legacyProofSchema.safeParse(projected).success)
    throw new TaskInputError(
      "Submission needs 1 to 20 valid proof items within the delivery text limit.",
    );
  const task = await taskRequest(
    "submit",
    "publicTask",
    () => context.client.publicTask(input.id),
    context,
  );
  if (!task) throw new TaskOperationError("not_found", `Task ${input.id} was not found.`);
  if (task.id !== input.id)
    throw new TaskOperationError("invalid_response", "The response belongs to a different task.");
  const usable = (value: number | null | undefined): value is number =>
    typeof value === "number" &&
    proposalDurationSeconds(value * TASK_LIMITS.proposalDurationUnitMs) === value;
  if (input.durationSeconds !== undefined && !usable(input.durationSeconds))
    throw new TaskInputError(
      "durationSeconds must be whole seconds between 10 minutes and 90 days.",
    );
  if (
    usable(task.durationSeconds) &&
    input.durationSeconds !== undefined &&
    input.durationSeconds !== task.durationSeconds
  )
    throw new TaskDurationConflictError(task.durationSeconds);
  const durationSeconds = usable(task.durationSeconds)
    ? task.durationSeconds
    : input.durationSeconds;
  if (!usable(durationSeconds))
    throw new TaskOperationError(
      "not_available",
      "The task has no duration between 10 minutes and 90 days; supply one for the signed submission terms.",
    );
  const deployment = await taskRequest(
    "submit",
    "deployment",
    () => context.client.deployment(),
    context,
  );
  if (!deployment.configured)
    throw tasksUnavailableError(
      deployment.chainId,
      "No entry was signed or sent.",
      "not_available",
    );
  if (task.amount === null) {
    throw new TaskInputError("Task amount is unavailable.");
  }
  let amount: bigint;
  try {
    amount = BigInt(task.amount.gross);
  } catch {
    throw new TaskInputError("Task amount must be valid base units.");
  }
  if (amount === 0n || amount >= 1n << 256n)
    throw new TaskInputError("Task amount must be positive and fit an escrow amount.");
  const account = await input.unlock();
  const signedPayload = proposalTerms(input.id, account.address, deployment, {
    title: task.title,
    description: task.briefFull,
    amount,
    durationSeconds,
  });
  if (!validTaskBrief(task.title, task.briefFull))
    throw new TaskOperationError(
      "invalid_response",
      "The task terms do not fit the current submission contract.",
    );
  const proof = [...input.proof];
  for (const file of input.files) {
    const uploaded = await taskRequest(
      "submit",
      "uploadFile",
      () => context.client.uploadFile(file),
      context,
    );
    const item = submissionProofSchema.safeParse({
      kind: "file",
      value: uploaded.file.sha256.toLowerCase(),
      label: file.fileName,
    });
    if (!item.success)
      throw new TaskOperationError("invalid_response", "The uploaded proof has an invalid sha256.");
    proof.push(item.data);
  }
  const payload = { ...signedPayload, kind: "submission" as const, proof };
  const signature = await account.signMessage(canonicalJson(payload));
  if (!submitInputSchema.safeParse({ signedPayload: payload, signature }).success)
    throw new TaskInputError("The submission terms do not fit the current task contract.");
  const submitted = await taskRequest(
    "submit",
    "submit",
    () =>
      context.client.submit(
        input.id,
        { signedPayload: payload, signature },
        { idempotencyKey: context.randomUUID() },
      ),
    { ...context, claimsCloseAt: task.claimsCloseAt ?? task.terms?.claimsCloseAt },
  );
  return submitResult(
    submitted,
    task.terms?.shape === "bounty"
      ? bountyEntryNextStep(submitted.proposal.id, task.deadlineAt)
      : undefined,
  );
}

const nothingSubmitted = "Nothing was submitted.";

function poolClaimRefusal(error: unknown): unknown {
  if (!(error instanceof TasksClientError)) return error;
  // Older servers return a plain-text 409 for a duplicate.
  if (
    error.status === 409 &&
    (error.serverCode === "proposal_exists" ||
      (error.serverCode === undefined && /\bproposal already exists\b/iu.test(error.message)))
  )
    return new TaskOperationError(
      "pool_claim_exists",
      `This account or payout wallet already has a claim in this pool. ${nothingSubmitted}`,
    );
  return error;
}

/**
 * Submits a claim on a reward pool: a work-proposal-v1 payload of kind "claim", signed locally
 * with EIP-191 personal_sign over its canonical JSON, then posted with the Tasks sign-in. No
 * USDC moves; the pool's verifier pays a stored claim. The order is read first, and a task
 * that is not a pool is refused before anything is uploaded, signed or sent. A `proof`
 * function runs only after that check, so file uploads wait for it.
 */
export async function claimPoolTask(
  context: TaskOperationContext,
  input: {
    id: string;
    proof: PoolClaimProof | (() => Promise<PoolClaimProof>);
    inviteCode?: string;
    unlock: TaskUnlock;
  },
): Promise<SubmitResponse> {
  const inviteCode = input.inviteCode?.trim().toUpperCase();
  if (inviteCode !== undefined && !poolInviteCodeSchema.safeParse(inviteCode).success)
    throw new TaskInputError(
      "The invite code must be the 8-character code from the pool's poster (A-Z and 2-7).",
    );
  const { workOrder } = await taskRequest(
    "claim",
    "getOrder",
    () => context.client.getOrder(input.id),
    context,
  );
  if (workOrder.id !== input.id)
    throw new TaskOperationError("invalid_response", "The response belongs to a different task.");
  const terms = workOrder.terms;
  if (terms?.shape !== "pool")
    throw new TaskOperationError(
      "not_a_pool",
      `Task ${input.id} is not a reward pool, so it takes no claims. Nothing was signed or sent.`,
    );
  const reward = terms.pool?.rewardPerClaimBaseUnits;
  if (reward === undefined || !validTaskBrief(workOrder.title, workOrder.description))
    throw new TaskOperationError(
      "invalid_response",
      "The pool's reward or brief is unavailable, so no claim was signed or sent.",
    );
  const deployment = await taskRequest(
    "claim",
    "deployment",
    () => context.client.deployment(),
    context,
  );
  // The signed terms name the USDC and escrow addresses, which only a configured deployment has.
  if (!deployment.configured)
    throw new TaskOperationError(
      "not_available",
      `vAPI reports no Tasks contracts on ${taskNetworkName(deployment.chainId)} right now, so the claim terms cannot be built. Nothing was signed or sent.`,
    );
  const build = input.proof;
  const proof = taskV2ProofSchema.safeParse(
    typeof build === "function"
      ? await taskRequest("claim", "uploadFile", () => build(), context)
      : build,
  );
  if (!proof.success) throw new TaskInputError("Claim proof must be 1 to 20 valid proof fills.");
  if (terms.proofSpec && !matchesPoolProofSpec(terms.proofSpec, proof.data))
    throw new TaskOperationError(
      "proof_requirements_not_met",
      "Claim proof does not match the pool's requirements. Check the requested proof types and labels. Nothing was signed or submitted.",
    );
  const account = await input.unlock();
  const built = poolClaimSigningPayloadSchema.safeParse(
    poolClaimTerms(input.id, account.address, deployment, {
      title: workOrder.title,
      description: workOrder.description,
      rewardBaseUnits: reward,
      proof: proof.data,
      ...(inviteCode === undefined ? {} : { inviteCode }),
    }),
  );
  if (!built.success)
    throw new TaskInputError("The claim terms do not fit the current pool contract.");
  // vAPI verifies the canonical JSON of its own parse of the payload, so sign and send the
  // parsed payload: parsing it again changes nothing.
  const signedPayload = built.data;
  const signature = await account.signMessage(canonicalJson(signedPayload));
  return await taskRequest(
    "claim",
    "submit",
    async () => {
      try {
        return await context.client.submit(
          input.id,
          { signedPayload, signature },
          { idempotencyKey: context.randomUUID() },
        );
      } catch (error) {
        throw poolClaimRefusal(error);
      }
    },
    { ...context, claimsCloseAt: terms.claimsCloseAt },
  );
}

export async function poolClaimMediaTask(
  context: Pick<TaskOperationContext, "client" | "signInHint">,
  input: { workOrderId: string; claimId: string; fileId: string },
) {
  return taskRequest(
    "pool-claim-media",
    "poolClaimMedia",
    () =>
      requireTaskMethod(context.client, "poolClaimMedia")(
        input.workOrderId,
        input.claimId,
        input.fileId,
      ),
    context,
  );
}
export type PrivateTaskView = GetOrderResponse & {
  receipts: ReturnType<typeof orderReceipts>;
  receiptUrl?: string;
  receiptUrlSource?: "escrow";
  lifecycle: import("./v2.js").TaskLifecycle | null;
  /** `null` when vAPI names a next action this version does not know. */
  nextAction: import("./v2.js").TaskNextAction | null;
};
export type PublicTaskView = {
  task: NonNullable<Awaited<ReturnType<TasksClient["publicTask"]>>>;
  receiptUrl?: string;
  receiptUrlSource?: "server";
  lifecycle: import("./v2.js").TaskLifecycle | null;
  /** `null` when vAPI names a next action this version does not know. */
  nextAction: import("./v2.js").TaskNextAction | null;
};
export function showTask(
  context: TaskOperationContext,
  input: { id: string; signedIn: true },
): Promise<PrivateTaskView>;
export function showTask(
  context: TaskOperationContext,
  input: { id: string; signedIn: false },
): Promise<PublicTaskView>;
export function showTask(
  context: TaskOperationContext,
  input: { id: string; signedIn: boolean },
): Promise<PrivateTaskView | PublicTaskView>;
export async function showTask(
  context: TaskOperationContext,
  input: { id: string; signedIn: boolean },
): Promise<PrivateTaskView | PublicTaskView> {
  if (input.signedIn) {
    const result = await taskRequest(
      "show",
      typeof context.client.show === "function" ? "show" : "getOrder",
      () =>
        taskReadWithoutBallots("show", () =>
          context.client.show ? context.client.show(input.id) : context.client.getOrder(input.id),
        ),
      context,
    );
    if (result.workOrder.id !== input.id)
      throw new TaskOperationError("invalid_response", "The response belongs to a different task.");
    const receipts = orderReceipts(result.workOrder, context.baseUrl);
    return redactTaskV2Ballots({
      ...result,
      lifecycle: result.lifecycle ?? result.workOrder.lifecycle ?? null,
      nextAction: viewNextAction(result),
      receipts,
      ...(receipts[0] ?? {}),
    });
  }
  return publicTaskView(context, input, "show");
}

export async function taskStatus(
  context: TaskOperationContext,
  input: { id: string; signedIn: boolean },
) {
  if (input.signedIn) {
    const chainState = await taskRequest(
      "status",
      "chainState",
      async () => {
        try {
          return await taskReadWithoutBallots("status", () => context.client.chainState(input.id));
        } catch (error) {
          if (error instanceof TasksClientError && error.status === 404) {
            if (isMissingTaskEntity(error.serverCode, error.message))
              throw new TaskOperationError("not_found", error.message);
            throw new TaskOperationError(
              "not_available",
              "GET /v1/work-orders/:id/chain-state is not available on this server.",
            );
          }
          throw error;
        }
      },
      context,
    );
    if (chainState.workOrderId !== input.id)
      throw new TaskOperationError("invalid_response", "The response belongs to a different task.");
    const page = await taskRequest(
      "status",
      "events",
      async () => {
        try {
          return await taskReadWithoutBallots("status", () =>
            context.client.events(input.id, { wait: 0 }),
          );
        } catch (error) {
          if (error instanceof TasksClientError && error.status === 404) {
            if (isMissingTaskEntity(error.serverCode, error.message)) return null;
            throw new TaskOperationError(
              "not_available",
              "GET /v1/work-orders/:id/events is not available on this server.",
            );
          }
          throw error;
        }
      },
      context,
    );
    return redactTaskV2Ballots({
      task: { id: input.id },
      chainState,
      events: page ? [...page.events].sort((a, b) => a.sequence - b.sequence) : null,
      nextAfter: page?.nextAfter ?? null,
    });
  }
  return publicTaskView(context, input, "status");
}

async function publicTaskView(
  context: TaskOperationContext,
  input: { id: string },
  verb: "show" | "status",
) {
  const task = await taskRequest(
    verb,
    "publicTask",
    () => taskReadWithoutBallots(verb, () => context.client.publicTask(input.id)),
    context,
  );
  if (!task) throw new TaskOperationError("not_found", `Task ${input.id} was not found.`);
  if (task.id !== input.id)
    throw new TaskOperationError("invalid_response", "The response belongs to a different task.");
  return redactTaskV2Ballots({
    task,
    lifecycle: task.lifecycle ?? null,
    nextAction: viewNextAction({ nextAction: task.nextAction }),
    ...(task.receiptUrl
      ? { receiptUrl: task.receiptUrl, receiptUrlSource: "server" as const }
      : {}),
  });
}

export async function awardTask(
  context: TaskOperationContext,
  input: { id: string; proposalId: string },
) {
  return await taskRequest(
    "award",
    "acceptProposal",
    () =>
      context.client.acceptProposal(
        input.id,
        { proposalId: input.proposalId },
        { idempotencyKey: context.randomUUID() },
      ),
    context,
  );
}
/**
 * Asks a provider with a pending offer to sign V2 award consent ("Ask to sign").
 * Signs nothing and moves no money: the provider then runs `sign --action award-consent`
 * and the poster awards with `--worker` before `validUntil`.
 */
export async function requestAwardConsentTask(
  context: TaskOperationContext,
  input: { id: string; provider: string },
) {
  if (!/^0x[0-9a-fA-F]{40}$/u.test(input.provider))
    throw new TaskInputError("The provider must be a 0x wallet address.");
  return await taskRequest(
    "award",
    "requestAwardConsentV2",
    () =>
      requireTaskMethod(context.client, "requestAwardConsentV2")(input.id, input.provider, {
        idempotencyKey: context.randomUUID(),
      }),
    context,
  );
}
export async function messageTask(
  context: TaskOperationContext,
  input: { id: string; body: string },
) {
  return await taskRequest(
    "message",
    "sendMessage",
    () =>
      context.client.sendMessage(
        input.id,
        { body: input.body },
        { idempotencyKey: context.randomUUID() },
      ),
    context,
  );
}
export async function threadTask(
  context: TaskOperationContext,
  input: { id: string; cursor?: number },
) {
  return await taskRequest(
    "thread",
    "listMessages",
    () =>
      context.client.listMessages(
        input.id,
        input.cursor === undefined ? {} : { beforeSeq: input.cursor },
      ),
    context,
  );
}
export async function questionsTask(context: TaskOperationContext, id: string) {
  const response = await taskRequest(
    "questions",
    "questions",
    () => requireTaskMethod(context.client, "questions")(id),
    context,
  );
  const result: { questions: typeof response.questions; [key: string]: unknown } = { ...response };
  delete result.realtime;
  return result;
}
export async function askTask(context: TaskOperationContext, id: string, input: AskTaskInput) {
  const ask = requireTaskMethod(context.client, "ask");
  const questionId = input.questionId ?? context.randomUUID();
  try {
    return await taskRequest(
      "ask",
      "ask",
      () => ask(id, { body: input.body, questionId }),
      context,
    );
  } catch (error) {
    if (error instanceof TaskInputError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw new TaskOperationError(
      error instanceof TaskOperationError ? error.code : "task_error",
      `${message} Question ID: ${questionId}. Reuse it with the same text to retry.`,
      undefined,
      { ...(error instanceof TaskOperationError ? error.details : {}), questionId },
    );
  }
}
export async function answerTask(
  context: TaskOperationContext,
  id: string,
  questionId: string,
  input: AnswerTaskInput,
) {
  return await taskRequest(
    "answer",
    "answer",
    () => requireTaskMethod(context.client, "answer")(id, questionId, input),
    context,
  );
}
export async function replyTask(
  context: TaskOperationContext,
  id: string,
  questionId: string,
  input: ReplyTaskInput,
) {
  return await taskRequest(
    "reply",
    "reply",
    () => requireTaskMethod(context.client, "reply")(id, questionId, input),
    context,
  );
}
export async function signTaskScope(
  context: TaskOperationContext,
  input: {
    id: string;
    counterparty?: string;
    signerAddress?: Address;
    signMessage: (message: string) => Promise<`0x${string}`>;
    bindings?: Parameters<typeof signScope>[0]["bindings"];
    onTerms?: Parameters<typeof signScope>[0]["onTerms"];
  },
): Promise<SignScopeActionResult> {
  const order = await taskRequest(
    "sign",
    "getOrder",
    () => context.client.getOrder(input.id),
    context,
  );
  if (order.workOrder.id !== input.id || order.workOrder.version !== "work-order-view-v1")
    throw new TaskOperationError(
      "invalid_response",
      "A private task order matching the requested ID is required.",
    );
  if (order.workOrder.role === "proposer")
    throw new TaskOperationError("wrong_role", "A proposer cannot sign this task scope.");
  const self = context.chain.signingAddress ?? input.signerAddress;
  if (!self)
    throw new TaskOperationError(
      "wrong_role",
      "A local signing wallet address is required to sign this task scope.",
    );
  const acceptedWorker = order.workOrder.proposals.find(
    (proposal) => proposal.id === order.workOrder.acceptedProposalId,
  )?.providerAddress;
  let role: "poster" | "worker";
  if (isAddressEqual(self, order.workOrder.clientAddress)) role = "poster";
  else if (acceptedWorker && isAddressEqual(self, acceptedWorker)) role = "worker";
  else
    throw new TaskOperationError(
      "wrong_role",
      "This wallet is neither the task poster nor its accepted worker.",
    );
  if (order.workOrder.role !== (role === "poster" ? "client" : "provider"))
    throw new TaskOperationError(
      "wrong_role",
      "The server task role does not match this wallet's locally derived role.",
    );
  return await taskRequest(
    "sign",
    "signScope",
    () =>
      signScope({
        client: context.client,
        chain: context.chain,
        orderId: input.id,
        role,
        signMessage: input.signMessage,
        ...(input.counterparty === undefined ? {} : { counterparty: input.counterparty }),
        ...(input.bindings === undefined ? {} : { bindings: input.bindings }),
        ...(input.onTerms === undefined ? {} : { onTerms: input.onTerms }),
        idempotencyKey: context.randomUUID,
      }),
    context,
  );
}
export async function deliverTaskOperation(
  context: TaskOperationContext,
  input: {
    id: string;
    files: TaskDeliveryFile[];
    counterparty?: string;
    note: string;
    onPrepared?: (manifestHash: `0x${string}`) => void;
  },
) {
  const prepared = await taskRequest(
    "deliver",
    "getOrder",
    () =>
      prepareDelivery({
        client: context.client,
        ...(context.pending ? { pending: context.pending } : {}),
        orderId: input.id,
        files: input.files,
        note: input.note,
      }),
    context,
  );
  const manifestHash = prepared.manifest.manifestHash;
  input.onPrepared?.(manifestHash);
  const result = await taskRequest(
    "deliver",
    "deliverEscrow",
    async () => {
      if (!context.chain.available) throw new TasksChainUnavailableError(manifestHash);
      return await context.chain.deliver({
        ...prepared,
        ...(input.counterparty === undefined ? {} : { counterparty: input.counterparty }),
        idempotencyKey: context.randomUUID(),
      });
    },
    context,
  );
  return { ok: true as const, manifestHash, result };
}
export async function fundTaskOperation(
  context: TaskOperationContext & { pending?: PendingTransactions },
  input: {
    id: string;
    snapshot?: MoneySnapshot;
    policy: TaskPolicy;
    caps: SpendCaps;
    wallet: WalletName;
    ledgerPath: string;
    now: () => Date;
    approval?: TaskFundingApproval;
    idempotencyKey?: () => string;
    beforeChainFund?: () => void;
    fundingIntent?: unknown;
    expectedGrossBaseUnits?: bigint;
    counterparty?: string;
  },
) {
  const snapshot =
    input.snapshot ?? (await taskMoneySnapshot(context.client, input.id, undefined, context));
  if (
    input.expectedGrossBaseUnits !== undefined &&
    BigInt(snapshot.money.gross.baseUnits) !== input.expectedGrossBaseUnits
  )
    throw new TaskOperationError(
      "invalid_response",
      "The returned escrow amount differs from the posted budget.",
    );
  const client = cachedMoneyClient(context.client, snapshot);
  const chain = new Proxy(context.chain, {
    get(target, property) {
      if (property === "fund")
        return async (value: Parameters<TasksChain["fund"]>[0]) => {
          input.beforeChainFund?.();
          return await target.fund(value);
        };
      const item = Reflect.get(target, property, target) as unknown;
      return typeof item === "function" ? item.bind(target) : item;
    },
  });
  let outcome;
  try {
    outcome = await taskRequest(
      "fund",
      "fundEscrow",
      () =>
        fundTask({
          client,
          chain,
          orderId: input.id,
          ...(input.fundingIntent === undefined ? {} : { fundingIntent: input.fundingIntent }),
          ...(input.counterparty === undefined ? {} : { counterparty: input.counterparty }),
          policy: input.policy,
          caps: input.caps,
          wallet: input.wallet,
          ledgerPath: input.ledgerPath,
          now: input.now,
          ...(context.pending === undefined ? {} : { pending: context.pending }),
          ...(input.approval ? { approval: input.approval } : {}),
          idempotencyKey: input.idempotencyKey ?? context.randomUUID,
        }),
      context,
    );
  } catch (error) {
    const reason = fundingRefusalReason(error);
    if (!reason) throw error;
    return {
      ok: false as const,
      reason,
      money: snapshot.money,
      policySource: input.policy.source,
      policyDecision: reason,
    };
  }
  if (outcome.outcome === "refused")
    return {
      ok: false as const,
      reason: outcome.reason,
      money: outcome.money,
      policySource: input.policy.source,
      policyDecision: outcome.reason,
    };
  if (outcome.outcome === "approval_needed")
    return {
      ok: false as const,
      approval: true as const,
      money: outcome.money,
      policySource: input.policy.source,
      policyDecision: "approval" as const,
    };
  if (outcome.outcome === "declined")
    return {
      ok: false as const,
      declined: true as const,
      money: outcome.money,
      policySource: input.policy.source,
      policyDecision: "declined" as const,
    };
  return {
    ok: true as const,
    money: outcome.money,
    policySource: input.policy.source,
    policyDecision: "ok" as const,
    result: outcome.result,
  };
}
export async function releaseTaskOperation(
  context: TaskOperationContext,
  input: { id: string; snapshot?: MoneySnapshot; escrowId?: string; counterparty?: string },
) {
  const snapshot =
    input.snapshot ?? (await taskMoneySnapshot(context.client, input.id, input.escrowId, context));
  return await taskRequest(
    "release",
    "releaseEscrow",
    () =>
      releaseTask({
        client: cachedMoneyClient(context.client, snapshot),
        chain: context.chain,
        orderId: input.id,
        escrowId: snapshot.escrowId,
        ...(input.counterparty === undefined ? {} : { counterparty: input.counterparty }),
        idempotencyKey: context.randomUUID,
      }),
    context,
  );
}
export async function shareTask(
  context: TaskOperationContext,
  input: { id: string; public: boolean },
) {
  return await taskRequest(
    "share",
    "setShare",
    async () => {
      try {
        return await requireTaskMethod(context.client, "setShare")(input.id, {
          public: input.public,
        });
      } catch (error) {
        if (error instanceof TasksClientError) {
          if (error.status === 404)
            throw new TaskOperationError(
              "task_not_found",
              "The task was not found for this wallet. An agent link cannot change a task's share setting yet. Use the owner's own sign-in or the website.",
            );
          if (error.status === 409 && error.serverCode === "share_on_child_order") {
            const parent = z.uuid().safeParse(error.parentOrderId);
            const message = "The share setting lives on the parent order";
            const flag = input.public ? "--public" : "--private";
            throw new TaskOperationError(
              "share_on_child_order",
              parent.success
                ? `${message} ${parent.data}. Run vapi task share ${parent.data} ${flag}.`
                : `${message}.`,
              undefined,
              parent.success ? { parentOrderId: parent.data } : undefined,
            );
          }
        }
        throw error;
      }
    },
    context,
  );
}
export async function refundTaskOperation(
  context: TaskOperationContext,
  input: { id: string; snapshot?: MoneySnapshot; escrowId?: string; counterparty?: string },
) {
  const snapshot =
    input.snapshot ?? (await taskMoneySnapshot(context.client, input.id, input.escrowId, context));
  return await taskRequest(
    "refund",
    "refundEscrow",
    () =>
      refundTask({
        client: cachedMoneyClient(context.client, snapshot),
        chain: context.chain,
        orderId: input.id,
        escrowId: snapshot.escrowId,
        ...(input.counterparty === undefined ? {} : { counterparty: input.counterparty }),
        idempotencyKey: context.randomUUID,
      }),
    context,
  );
}
export type TaskFeeOperationInput = {
  id: string;
  snapshot?: MoneySnapshot;
  escrowId?: string;
  counterparty?: string;
  evidenceHash: string;
  policy: TaskPolicy;
  caps: SpendCaps;
  wallet: WalletName;
  ledgerPath: string;
  now: () => Date;
  approval?: TaskFundingApproval;
  onFee?: (fee: bigint) => void;
};

export function disputeTaskOperation(context: TaskOperationContext, input: TaskFeeOperationInput) {
  return feeTaskOperation("dispute", context, input);
}

export function counterEvidenceTaskOperation(
  context: TaskOperationContext,
  input: TaskFeeOperationInput,
) {
  return feeTaskOperation("counter-evidence", context, input);
}

async function feeTaskOperation(
  verb: "dispute" | "counter-evidence",
  context: TaskOperationContext,
  input: TaskFeeOperationInput,
) {
  const snapshot =
    input.snapshot ?? (await taskMoneySnapshot(context.client, input.id, input.escrowId, context));
  let feeMoney: TaskMoney | undefined;
  const chain = new Proxy(context.chain, {
    get(target, property) {
      if (property === "disputeFee")
        return async (value: Parameters<TasksChain["disputeFee"]>[0]) => {
          const fee = await target.disputeFee(value);
          feeMoney = taskMoney(fee, 0);
          input.onFee?.(fee);
          return fee;
        };
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  let outcome: FundTaskOutcome & { disputeFee: { baseUnits: string; usd: string } };
  try {
    outcome = await taskRequest(
      verb,
      verb === "dispute" ? "disputeEscrow" : "counterEvidenceEscrow",
      () =>
        (verb === "dispute" ? disputeTask : counterEvidenceTask)({
          client: cachedMoneyClient(context.client, snapshot),
          chain,
          orderId: input.id,
          escrowId: snapshot.escrowId,
          ...(input.counterparty === undefined ? {} : { counterparty: input.counterparty }),
          evidenceHash: input.evidenceHash,
          policy: input.policy,
          caps: input.caps,
          wallet: input.wallet,
          ledgerPath: input.ledgerPath,
          now: input.now,
          ...(context.pending === undefined ? {} : { pending: context.pending }),
          ...(input.approval === undefined ? {} : { approval: input.approval }),
          idempotencyKey: context.randomUUID,
        }),
      context,
    );
  } catch (error) {
    const reason = fundingRefusalReason(error);
    if (!reason || !feeMoney) throw error;
    return {
      ok: false as const,
      reason,
      money: feeMoney,
      disputeFee: feeMoney.gross,
      policySource: input.policy.source,
      policyDecision: reason,
    };
  }
  const common = {
    money: outcome.money,
    disputeFee: outcome.disputeFee,
    policySource: input.policy.source,
  };
  if (outcome.outcome === "refused")
    return {
      ...common,
      ok: false as const,
      reason: outcome.reason,
      policyDecision: outcome.reason,
    };
  if (outcome.outcome === "approval_needed")
    return {
      ...common,
      ok: false as const,
      approval: true as const,
      policyDecision: "approval" as const,
    };
  if (outcome.outcome === "declined")
    return {
      ...common,
      ok: false as const,
      declined: true as const,
      policyDecision: "declined" as const,
    };
  return { ...common, ok: true as const, result: outcome.result, policyDecision: "ok" as const };
}

export async function resolveUnmatchedTaskOperation(
  context: TaskOperationContext,
  input: { id: string; snapshot?: MoneySnapshot; escrowId?: string; counterparty?: string },
) {
  const snapshot =
    input.snapshot ?? (await taskMoneySnapshot(context.client, input.id, input.escrowId, context));
  return await taskRequest(
    "resolve-unmatched",
    "resolveUnmatchedEscrow",
    () =>
      resolveUnmatchedTask({
        client: cachedMoneyClient(context.client, snapshot),
        chain: context.chain,
        orderId: input.id,
        escrowId: snapshot.escrowId,
        ...(input.counterparty === undefined ? {} : { counterparty: input.counterparty }),
        idempotencyKey: context.randomUUID,
      }),
    context,
  );
}
