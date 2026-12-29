import {
  bountyPoolFactoryV1Abi,
  bountyPoolV1Abi,
  escrowFactoryV2Abi,
  escrowV2Abi,
} from "./v2-abi.js";
import { assertWithinTaskV2Limit } from "./v2-limits.js";
import {
  acceptedV2WorkerBond,
  isV2FundingAuthorizationExpiredUnused,
  isV2ResolverAction,
  v2Read,
  verifyV2Target,
  verifyV2Plan,
  verifyV2TypedData,
  verifyUnmatchedSettlement,
  v2GuardFailure,
} from "./v2-plan-guard.js";
import { randomUUID } from "node:crypto";
import {
  isAddressEqual,
  keccak256,
  parseAbi,
  parseTransaction,
  recoverTransactionAddress,
  type Address,
  type TransactionSerializable,
  type TransactionSerialized,
} from "viem";
import { prepareTransactionRequest } from "viem/actions";
import { POOL_HUMAN_CHECK } from "./pending-transactions.js";
import { z } from "zod";
import type { SpendCaps } from "../config.js";
import {
  escrowFundingDayRemainingAtomic,
  hasTaskFundingReservation,
  releaseTaskFundingReservation,
  reserveSpend,
  SpendCapError,
  taskReservedAtomic,
} from "../pay/spend-policy.js";
import type { WalletName } from "../wallet/wallet-name.js";
import type { TaskFundingApproval } from "./actions.js";
import type { TasksChainOptions, TasksV2ReadOptions } from "./chain-options.js";
import { isCodedTasksRefusal, TasksClientError, type TasksClient } from "./client.js";
import {
  TaskOperationError,
  taskRequest,
  taskSignInRefusal,
  taskV2Refusal,
  type TaskOperationContext,
} from "./operation-support.js";
import { formatBaseUnitsUsd, taskMoney, taskPolicyAtomic, type TaskMoney } from "./money.js";
import {
  taskV2AbandonSchema,
  taskV2ActionSchema,
  taskV2ConsentSchema,
  taskV2OperationResponseSchema,
  taskV2PreparedSchema,
  taskV2IntentSchema,
  taskV2ConsentResponseSchema,
  taskV2WithdrawalCompleteSchema,
  type TaskV2Action,
  type TaskV2Consent,
  type TaskV2OperationResponse,
  type TaskV2Prepared,
} from "./v2-write.js";
import { canonicalJson } from "./canonical-json.js";
import { signedBountyEntry } from "./bounty-submission-hash.js";
import { readTasksReadiness, requireTasksAvailable, taskNetworkName } from "./availability.js";
import { releaseTaskShare } from "./share.js";
import {
  isTaskV2SecretAction,
  publicTaskV2Operation,
  publicTaskV2Progress,
  publicTaskV2Recovery,
  taskV2RecoveryHostedError,
  taskV2VoteHostedError,
} from "./v2-public.js";

export type TaskV2ExecutionInput = {
  id: string;
  write?: TaskV2Action;
  consent?: TaskV2Consent;
  prepared?: TaskV2Prepared;
  preparationKey?: string;
  signInHint?: string;
  expectedGrossBaseUnits?: bigint;
  /** null means the post omitted the cutoff; undefined means no post cutoff to verify. */
  expectedClaimsCloseAt?: string | null;
  /** Only post-and-fund supplies this. Existing pools use their own accepted terms. */
  expectedRequireHuman?: boolean;
  policy: { maxPerTaskUsd: number; approveAboveUsd: number };
  caps: SpendCaps;
  wallet: WalletName;
  ledgerPath: string;
  approval?: TaskFundingApproval;
  onMoney?: (money: TaskMoney & { escrow: string }) => void | Promise<void>;
  /**
   * Runs right before each transaction is signed or a saved one is reused; a throw stops the
   * step with nothing signed. A vote commit uses it to recheck its sealed dispute round.
   */
  beforeSigning?: () => Promise<void>;
};
const uint = z.string().regex(/^\d+$/u);
const stateSchema = z.object({
  escrow: z.string(),
  feeBp: z.number().int().min(0).max(2000),
  totalBaseUnits: uint,
  paidBaseUnits: uint,
  refundedBaseUnits: uint,
  milestones: z.array(
    z.object({ amountBaseUnits: uint, status: z.string(), dispute: z.unknown().optional() }),
  ),
});
/**
 * Headroom on the node's gas estimate for every V2 write, in percent (e2e finding F4: jury and
 * snapshot steps whose cost depends on state read at execution ran out of gas at the bare
 * estimate). Unused gas is not charged.
 */
export const TASK_V2_GAS_BUFFER_PERCENT = 25n;
export function bufferedV2Gas(estimate: bigint) {
  return (estimate * (100n + TASK_V2_GAS_BUFFER_PERCENT) + 99n) / 100n;
}
const fail = (message: string): never => {
  throw new TaskOperationError("invalid_response", message);
};
const balanceAbi = parseAbi(["function balanceOf(address account) view returns (uint256)"]);
/** Steps whose USDC leaves this wallet within the same sequence, so the balance must cover it. */
const PAID_NOW_ACTIONS: readonly string[] = ["fund", "raise-dispute", "counter-evidence"];
/** Steps that reserve their spend in the ledger right before their first signature. */
const RESERVING_ACTIONS: readonly string[] = [...PAID_NOW_ACTIONS, "approve-bond"];
const FUNDING_STEPS: readonly string[] = [
  "v2-create-escrow",
  "v2-create-pool",
  "v2-approve-usdc",
  "v2-fund",
];

const expiredFundingPending = (code = "operation_pending", signIn?: string) =>
  new TaskOperationError(
    code,
    `Could not confirm the earlier funding authorization expired unused. Nothing new was signed. Try again later.${signIn ? ` ${signIn}` : ""}`,
  );

/** Returns the recovered operation, or clears the way for fresh funding after proof of expiry. */
async function recoverExpiredFundingAuthorization(
  options: TasksV2ReadOptions,
  input: {
    orderId: string;
    intent: z.infer<typeof taskV2IntentSchema>;
    operationId: string | undefined;
    idempotencyKey: string;
    signInHint: string;
  },
  sleep: (ms: number) => Promise<void>,
): Promise<TaskV2OperationResponse | undefined> {
  const { orderId, intent, operationId, idempotencyKey } = input;
  if (!isAddressEqual(intent.signer, options.account.address)) throw expiredFundingPending();
  try {
    if (operationId === undefined) {
      if (await isV2FundingAuthorizationExpiredUnused(options, intent)) return;
    } else {
      const { client, account } = options;
      const validate = (value: unknown) => {
        const result = taskV2OperationResponseSchema.parse(value);
        const op = result.operation;
        if (
          result.orderId !== orderId ||
          op.id !== operationId ||
          !isAddressEqual(op.expectedActor, account.address) ||
          !FUNDING_STEPS.includes(op.step) ||
          (op.state === "confirmed" && op.step !== "v2-fund")
        )
          throw expiredFundingPending();
        return result;
      };
      // Replaying the original prepare key returns the hosted operation's current metadata
      // without revalidating its expired plan.
      const readCurrent = async () =>
        validate(await client.prepareV2!(orderId, { action: "fund" }, { idempotencyKey }));
      let result = await readCurrent();
      let scannedStep: string | undefined;
      for (let poll = 0; poll < 256; poll++) {
        const { step, state, transactionHash } = result.operation;
        if (state === "confirmed") return result;
        const mode =
          state === "submitted"
            ? "reconcile"
            : state === "prepared" && step !== "v2-fund" && scannedStep !== step
              ? "recover"
              : "abandon";
        if (mode === "recover") scannedStep = step;
        try {
          const response = await client.operationV2!(
            operationId,
            mode,
            mode === "abandon"
              ? { step, proof: "expired-authorization" }
              : { step, ...(transactionHash ? { transactionHash } : {}) },
            { idempotencyKey: randomUUID() },
          );
          if (mode === "abandon") {
            const abandonment = taskV2AbandonSchema.parse(response);
            if (abandonment.orderId !== orderId) throw expiredFundingPending();
            if (abandonment.outcome === "abandoned") return;
            result = validate(abandonment);
            if (abandonment.outcome === "recovered" && step === "v2-fund") return result;
            if (abandonment.outcome === "scanning") await sleep(1000);
          } else {
            result = validate(response);
            if (mode === "reconcile" && result.operation.state === "submitted") await sleep(1000);
          }
        } catch (error) {
          if (!(error instanceof TasksClientError) || error.serverCode !== "authorization_expired")
            throw error;
          // A receipt can advance the journal before the server rejects the next plan.
          result = await readCurrent();
          if (
            mode !== "recover" &&
            result.operation.step === step &&
            result.operation.state === state
          )
            throw error;
        }
      }
    }
  } catch (error) {
    if (isCodedTasksRefusal(error)) throw error;
    throw expiredFundingPending(
      error instanceof TasksClientError ? (error.serverCode ?? error.code) : undefined,
      error instanceof TasksClientError
        ? taskSignInRefusal("fund", error, input.signInHint)?.message
        : undefined,
    );
  }
  throw expiredFundingPending();
}

/** The API chooses V2, never a local calldata builder. Old adapters keep the V1 path. */
export async function taskUsesV2(
  context: Pick<TaskOperationContext, "client"> &
    Partial<Pick<TaskOperationContext, "signInHint" | "pending">>,
  id: string,
  verb = "read task",
) {
  const postedPool = verb === "fund" && (await context.pending?.preparation(id, POOL_HUMAN_CHECK));
  if (!context.client.prepareV2 && postedPool)
    return v2GuardFailure("A posted pool requires V2 funding.");
  if (!context.client.prepareV2) return false;
  try {
    const { workOrder } = await context.client.getOrder(id);
    if (
      postedPool &&
      (workOrder.terms?.shape !== "pool" ||
        (workOrder.terms.pool?.requireHuman === true) !== postedPool.inputs)
    )
      return v2GuardFailure("The order's human check differs from the posted pool terms.");
    const v2 =
      workOrder.terms !== undefined &&
      (workOrder.v2State != null ||
        (workOrder.version === "work-order-view-v1" && workOrder.milestones.length === 0));
    if (postedPool && !v2) return v2GuardFailure("A posted pool requires V2 funding.");
    return v2;
  } catch (error) {
    if (!(error instanceof TasksClientError) || (error.status !== 401 && error.status !== 403))
      throw error;
    throw (
      taskSignInRefusal(verb, error, context.signInHint ?? "Sign in with the acting wallet.") ??
      taskV2Refusal(error)
    );
  }
}
type BountyEntryWriteInput = Pick<
  TaskV2ExecutionInput,
  "id" | "policy" | "caps" | "wallet" | "ledgerPath" | "onMoney"
>;
type BountyEntryWrite = Extract<
  TaskV2Action,
  { action: "commit-submission" | "withdraw-submission" }
>;

function executeBountyEntryWrite(
  context: TaskOperationContext,
  { id, policy, caps, wallet, ledgerPath, onMoney }: BountyEntryWriteInput,
  write: BountyEntryWrite,
) {
  return executeTaskV2(context, {
    id,
    policy,
    caps,
    wallet,
    ledgerPath,
    ...(onMoney === undefined ? {} : { onMoney }),
    write,
  });
}

export async function commitBountyEntryTask(
  context: TaskOperationContext,
  {
    address,
    proposalId,
    ...input
  }: BountyEntryWriteInput & {
    address?: Address;
    proposalId?: string;
  },
) {
  const entrant =
    address ?? context.chain.signingAddress ?? (await context.chain.getSigningAddress?.());
  if (!entrant)
    throw new TaskOperationError(
      "chain_unavailable",
      "An acting wallet is required to commit a bounty entry.",
    );
  const view = await taskRequest(
    "submit",
    "getOrder",
    () => context.client.getOrder(input.id),
    context,
  );
  const entry = await signedBountyEntry(view, input.id, entrant, proposalId);
  return executeBountyEntryWrite(context, input, { action: "commit-submission", ...entry });
}

export function withdrawBountyCommitmentTask(
  context: TaskOperationContext,
  input: BountyEntryWriteInput,
) {
  return executeBountyEntryWrite(context, input, { action: "withdraw-submission" });
}

async function checkV2WithdrawalPreparation(
  prepared: TaskV2Prepared,
  action: TaskV2Action | TaskV2Consent,
  orderId: string,
  complete: () => Promise<void>,
) {
  const withdrawal = taskV2WithdrawalCompleteSchema.safeParse(prepared);
  if (!withdrawal.success) return;
  if (action.action !== "withdraw-submission" || withdrawal.data.orderId !== orderId)
    fail("Hosted withdrawal response does not match the requested task or action.");
  await complete();
  throw new TaskOperationError(
    "submission_missing",
    "vAPI found no active on-chain commitment to withdraw.",
  );
}

export async function executeTaskV2(context: TaskOperationContext, input: TaskV2ExecutionInput) {
  if (!context.chain.executeV2)
    throw new TaskOperationError(
      "chain_unavailable",
      "The local wallet cannot execute prepared V2 steps.",
    );
  try {
    // Entry writes prepare and execute under the same journal lock. The executor
    // owns the acting address and status recovery can retire the preparation.
    if (
      !input.consent &&
      (input.write?.action === "commit-submission" || input.write?.action === "withdraw-submission")
    )
      return await context.chain.executeV2({
        ...input,
        signInHint: context.signInHint,
        preparationKey: input.preparationKey ?? context.randomUUID(),
      });
    // Ask the hosted API before opening the vault, so disabled writes and stable
    // preparation errors retain their original behavior without a local signature.
    let prepared = input.prepared;
    if (!prepared && context.client.prepareV2 && context.client.signV2) {
      const action = input.consent
        ? taskV2ConsentSchema.parse(input.consent)
        : taskV2ActionSchema.parse(input.write);
      const verb = `v2:${canonicalJson(action)}`;
      const prepare = async () => {
        let journal = await context.pending?.preparation(input.id, verb);
        if (!journal) {
          journal = {
            idempotencyKey: input.preparationKey ?? context.randomUUID(),
            inputs: action,
          };
          await context.pending?.putPreparation(input.id, verb, journal);
        }
        const saved = journal.preparedV2;
        if (saved) return saved;
        // A step that starts new work stops here when vAPI reports Tasks as unavailable:
        // before the API prepares anything and before the vault opens.
        requireTasksAvailable(action.action, await readTasksReadiness(context.client));
        const result = await (input.consent
          ? context.client.signV2!(input.id, input.consent, journal)
          : context.client.prepareV2!(input.id, input.write!, journal));
        await context.pending?.bindPreparedV2?.(input.id, verb, result);
        return result;
      };
      prepared = context.pending
        ? await context.pending.withFundingLock(input.id, prepare)
        : await prepare();
    }
    return await context.chain.executeV2({
      ...input,
      signInHint: context.signInHint,
      ...(prepared ? { prepared } : {}),
    });
  } catch (error) {
    if (error instanceof TasksClientError) {
      if (input.write && isTaskV2SecretAction(input.write)) throw taskV2VoteHostedError(error);
      const verb = input.write?.action ?? input.consent?.action ?? "Tasks";
      throw (
        (isCodedTasksRefusal(error)
          ? taskSignInRefusal(verb, error, context.signInHint)
          : undefined) ?? taskV2Refusal(error)
      );
    }
    throw error;
  }
}

/**
 * Read status after confirmation and preparation cleanup. A failed status read must leave
 * the completed outcome intact. The marker indicates unavailable status without hosted details.
 */
async function refreshCompletedTask(getOrder: TasksClient["getOrder"], orderId: string) {
  try {
    const view = await getOrder(orderId);
    if (view.workOrder.id === orderId) return { view, ...publicTaskV2Progress(view) };
  } catch {
    // Hosted errors can contain ballot data.
  }
  return { view: undefined, lifecycle: null, nextAction: null, statusRefreshed: false as const };
}

type TasksV2ExecutorOptions = TasksV2ReadOptions &
  (
    | { account: TasksChainOptions["account"]; resolveV2Signer?: never }
    | { resolveV2Signer: () => Promise<TasksChainOptions["account"]> }
  );

/** Exact hosted plans, durable signed bytes, and hosted finality. No ABI encoding occurs here. */
export function createTaskV2Executor(options: TasksV2ExecutorOptions) {
  const { client, account, pending, rpcFor } = options;
  async function resolveSigner() {
    const signer = options.resolveV2Signer ? await options.resolveV2Signer() : options.account;
    if (!isAddressEqual(signer.address, account.address))
      fail("The local signer differs from the verified task wallet.");
    return signer;
  }
  const now = options.now ?? (() => new Date());
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const key = () => ({ idempotencyKey: randomUUID() });
  return async (input: TaskV2ExecutionInput) => {
    if (!client.prepareV2 || !client.signV2 || !client.confirmV2Signature || !client.operationV2)
      fail("V2 transport unavailable.");
    const prepare = client.prepareV2!,
      sign = client.signV2!,
      confirmSignature = client.confirmV2Signature!,
      operationCall = client.operationV2!;
    const action = input.consent
      ? taskV2ConsentSchema.parse(input.consent)
      : taskV2ActionSchema.parse(input.write);
    const signInHint = input.signInHint ?? "Sign in with the acting wallet.";
    const verb =
      action.action === "withdraw-submission"
        ? `v2:${account.address.toLowerCase()}:${canonicalJson(action)}`
        : `v2:${canonicalJson(action)}`;
    const secret = action.action === "reveal-vote";
    // A finished commit or withdrawal must be cleared from this journal, or a later run of
    // the same action would resume it; refuse before anything is prepared.
    if (
      (action.action === "commit-submission" || action.action === "withdraw-submission") &&
      !pending.completeBountyEntryPreparation
    )
      fail("This transaction journal cannot clear finished bounty entry steps.");
    return pending
      .withFundingLock(input.id, async () => {
        let journal = await pending.preparation(input.id, verb);
        if (!journal) {
          journal = { idempotencyKey: input.preparationKey ?? randomUUID(), inputs: action };
          await pending.putPreparation(input.id, verb, journal);
        }
        let expectedRequireHuman = input.expectedRequireHuman;
        if (action.action === "fund") {
          const saved = await pending.preparation(input.id, POOL_HUMAN_CHECK);
          if (saved) {
            if (expectedRequireHuman !== undefined && saved.inputs !== expectedRequireHuman)
              return v2GuardFailure("The human check differs from the posted pool terms.");
            expectedRequireHuman = z.boolean().parse(saved.inputs);
          } else if (expectedRequireHuman !== undefined) {
            await pending.putPreparation(input.id, POOL_HUMAN_CHECK, {
              idempotencyKey: journal.idempotencyKey,
              inputs: expectedRequireHuman,
            });
          }
        }
        if (!pending.bindPreparedV2) fail("Durable V2 preparation storage is unavailable.");
        // Retain the supplied hosted operation/intent before any refusal. A later
        // fund command resumes it instead of preparing a conflicting operation.
        const supplied = input.prepared ?? journal.preparedV2;
        let current = supplied === undefined ? undefined : taskV2PreparedSchema.parse(supplied);
        if (current) {
          await checkV2WithdrawalPreparation(current, action, input.id, () =>
            pending.completePreparation(input.id, verb),
          );
          await pending.bindPreparedV2!(input.id, verb, current);
        }
        // A worker bond is only a USDC approval of the verified clone.
        const finalStep =
          action.action === "approve-bond" ? "v2-approve-usdc" : `v2-${action.action}`;
        const allowedSteps =
          action.action === "fund"
            ? FUNDING_STEPS
            : action.action === "raise-dispute" || action.action === "counter-evidence"
              ? ["v2-approve-usdc", finalStep]
              : [finalStep];
        // A rerun of an operation that already signed something: a signed transaction is saved
        // for one of its steps, or its spend is reserved (the reservation is written right
        // before the first signature, and a signed authorization can be redeemed without this
        // machine). Its money may have moved, so it goes to the recover and reconcile loop
        // below. The refusals that promise "nothing was signed" are for a first run only.
        const reservedForTask = (excludeReservationId?: string) =>
          taskReservedAtomic({
            ledgerPath: input.ledgerPath,
            wallet: input.wallet,
            taskKey: input.id,
            now: now(),
            ...(excludeReservationId === undefined ? {} : { excludeReservationId }),
          });
        const savedOperation = journal.operationId;
        const savedSteps =
          savedOperation === undefined
            ? []
            : await Promise.all(
                allowedSteps.map(async (step) => ({
                  step,
                  entry: await pending.get(savedOperation, step),
                })),
              );
        const savedTransaction = savedSteps.some(({ entry }) => entry !== undefined);
        const fundingReservation = {
          ledgerPath: input.ledgerPath,
          wallet: input.wallet,
          taskKey: input.id,
          reservationId: journal.idempotencyKey,
          now: now(),
        };
        // A typed signature is recorded in the journal the moment it is made.
        const signedBefore = journal.signed === true;
        let started =
          savedTransaction ||
          (RESERVING_ACTIONS.includes(action.action) &&
            (signedBefore ||
              (action.action === "fund"
                ? await hasTaskFundingReservation(fundingReservation)
                : (await reservedForTask()) !== (await reservedForTask(journal.idempotencyKey)))));
        // The transaction of the last step is saved and the node holds it as mined. Such a
        // rerun signs nothing and sends nothing: it reports the transaction and waits for the
        // API. Limits, approval and the funding time checks guard a new signature, so a mined
        // step is not asked about them again, and its amount stays on the day it was reserved.
        const savedFinal = savedSteps.find(({ step }) => step === finalStep)?.entry;
        const mined =
          savedFinal &&
          isAddressEqual(savedFinal.signer, account.address) &&
          (
            await Promise.resolve()
              .then(() =>
                rpcFor(savedFinal.chainId).getTransactionReceipt({ hash: savedFinal.txHash }),
              )
              .catch(() => undefined)
          )?.status === "success"
            ? savedFinal
            : undefined;
        // The local clock can tell us when to check a started intent. Only proof from vAPI or
        // the chain makes it safe to replace one. A saved funding transaction keeps its recovery path.
        let recoveredIntent: z.infer<typeof taskV2IntentSchema> | undefined;
        if (
          action.action === "fund" &&
          !savedFinal &&
          current &&
          "kind" in current &&
          current.kind === "eip712"
        ) {
          const intent = taskV2IntentSchema.parse(current);
          const requiresProof = started || savedOperation !== undefined;
          const end = z
            .object({
              validBefore: requiresProof ? z.union([uint, z.number().int().nonnegative()]) : uint,
            })
            .safeParse(intent.typedData.message);
          if (end.success && BigInt(end.data.validBefore) * 1000n <= BigInt(now().getTime())) {
            const recovered = requiresProof
              ? await recoverExpiredFundingAuthorization(
                  options,
                  {
                    orderId: input.id,
                    intent,
                    operationId: savedOperation,
                    idempotencyKey: journal.idempotencyKey,
                    signInHint,
                  },
                  sleep,
                )
              : undefined;
            if (recovered) {
              recoveredIntent = intent;
              current = recovered;
            } else {
              // Retire this operation's saved steps and reservation before losing their keys.
              if (savedOperation !== undefined)
                for (const { step, entry } of savedSteps)
                  if (entry) await pending.remove(savedOperation, step);
              if (requiresProof) await releaseTaskFundingReservation(fundingReservation);
              await pending.completePreparation(input.id, verb);
              journal = { idempotencyKey: randomUUID(), inputs: action };
              await pending.putPreparation(input.id, verb, journal);
              current = undefined;
              started = false;
            }
          }
        }
        const alreadyExecuted = mined !== undefined || recoveredIntent !== undefined;
        // The readiness document is an availability statement and names the hosted chain; it
        // is never a trust anchor (see availability.ts). Read it before anything is prepared,
        // signed, sent or counted against a cap, and gate only new work on it.
        const readiness = await readTasksReadiness(client);
        // A consent leaves only its preparation on this machine, so a rerun cannot know whether
        // the first run signed and uploaded it. Its refusal does not claim that nothing was signed.
        if (!started)
          requireTasksAvailable(
            action.action,
            readiness,
            input.consent && journal.preparedV2
              ? `This run signed nothing and moved no money. A consent this wallet signed earlier for this task may still be valid until it expires; vapi task bump-consent-nonce ${input.id} --new-nonce <n> revokes it.`
              : undefined,
          );
        if (!current) {
          current = taskV2PreparedSchema.parse(
            await (input.consent
              ? sign(input.id, input.consent, journal)
              : prepare(input.id, input.write!, journal)),
          );
          await checkV2WithdrawalPreparation(current, action, input.id, () =>
            pending.completePreparation(input.id, verb),
          );
          await pending.bindPreparedV2!(input.id, verb, current);
        }
        const view = await client.getOrder(input.id);
        if (view.workOrder.id !== input.id) fail("The money view belongs to another task.");
        const terms = view.workOrder.terms;
        const state = stateSchema.safeParse(view.workOrder.v2State);
        // An operation the API already holds as submitted or confirmed comes back without a
        // plan. Nothing is signed from such a response, so the chain is the one this machine
        // accepted for the task, or the hosted chain ID; the local pin for it decides trust.
        const resumed = taskV2OperationResponseSchema.safeParse(current);
        let resumedChainId: number | undefined;
        if (!recoveredIntent && resumed.success && !resumed.data.operation.plan) {
          resumedChainId = (await pending.v2Target?.(input.id))?.chainId ?? readiness?.chainId;
          if (resumedChainId === undefined)
            fail("The hosted operation carries no plan and its chain cannot be read.");
        }
        const target = await verifyV2Target(
          options,
          recoveredIntent ?? (resumedChainId === undefined ? current : { chainId: resumedChainId }),
          view,
          action,
          undefined,
          alreadyExecuted,
          input.expectedClaimsCloseAt,
          expectedRequireHuman,
        );
        if (mined && mined.chainId !== target.chainId)
          fail("The saved transaction is for another chain than the verified task.");
        // The step must be for the chain vAPI serves Tasks on. Checked here, before any
        // signature; the pinned addresses and on-chain reads above already bound the target.
        if (readiness && target.chainId !== readiness.chainId)
          fail(
            `The prepared step is for ${taskNetworkName(target.chainId)}, but vAPI serves Tasks on ${taskNetworkName(readiness.chainId)}. ${started ? "No new step was signed." : "Nothing was signed."}`,
          );
        if (
          state.success &&
          (BigInt(state.data.totalBaseUnits) !== target.total || state.data.feeBp !== target.feeBp)
        )
          v2GuardFailure("Hosted money snapshot differs from the verified V2 target.");
        let gross = 0n,
          pays = 0n;
        let feeBp: number | null = target.feeBp;
        const marketBudget = z
          .object({ budget: z.object({ amountBaseUnits: uint }) })
          .safeParse(view.workOrder.market);
        const total = state.success
          ? BigInt(state.data.totalBaseUnits)
          : terms?.pool
            ? BigInt(terms.pool.budgetBaseUnits)
            : terms?.bounty
              ? BigInt(terms.bounty.rewardPerWinnerBaseUnits) * BigInt(terms.bounty.winners)
              : (terms?.milestones?.reduce((sum, m) => sum + BigInt(m.amountBaseUnits), 0n) ??
                (marketBudget.success
                  ? BigInt(marketBudget.data.budget.amountBaseUnits)
                  : undefined));
        if (["fund", "award", "award-consent"].includes(action.action)) {
          if (total === undefined) fail("Hosted task total is unavailable.");
          if (total !== target.total)
            v2GuardFailure("Hosted funding total differs from the verified V2 target.");
          gross = target.total;
          if (action.action === "fund") pays = gross;
        } else if (action.action === "award-bounty") {
          if (!terms?.bounty) fail("Hosted bounty terms are unavailable.");
          const reward = target.terms?.rewardPerWinner;
          if (reward === undefined) fail("The verified bounty terms are unavailable.");
          if (reward !== BigInt(terms!.bounty!.rewardPerWinnerBaseUnits))
            v2GuardFailure("Hosted bounty reward differs from its verified on-chain amount.");
          gross = reward! * BigInt(action.winners.length);
        } else if (action.action === "pay-claim") {
          if (!terms?.pool) fail("Hosted pool reward is unavailable.");
          gross = BigInt(
            String(await v2Read(target.rpc, target.escrow, bountyPoolV1Abi, "rewardPerClaim")),
          );
          if (gross !== BigInt(terms!.pool!.rewardPerClaimBaseUnits))
            v2GuardFailure("Hosted pool reward differs from its verified on-chain amount.");
        } else if (action.action === "close") {
          if (!terms?.pool) fail("Hosted pool terms are unavailable.");
          // close() sends the pool's whole USDC balance to the poster; the acting wallet pays nothing.
          gross = BigInt(
            String(
              await target.rpc.readContract({
                address: target.pin.usdc,
                abi: balanceAbi,
                functionName: "balanceOf",
                args: [target.escrow],
              }),
            ),
          );
          feeBp = 0;
        } else if (action.action === "close-rejected") {
          const milestone = target.milestones[action.i];
          if (!milestone) v2GuardFailure("The rejected milestone is unavailable.");
          gross = milestone!.amount;
          feeBp = 0;
        } else if (action.action === "split" || action.action === "split-consent")
          gross = BigInt(action.toWorker);
        else if (action.action === "approve" || action.action === "finalize") {
          const milestone = state.success ? state.data.milestones[action.i] : undefined;
          if (!milestone) fail("Hosted milestone money is unavailable.");
          gross = target.milestones[action.i]!.amount;
        } else if (
          ["refund", "cancel-remainder", "cancel-offer", "expire"].includes(action.action)
        ) {
          if (state.success)
            gross = ["refund", "cancel-remainder"].includes(action.action)
              ? target.milestones
                  .filter((m) => m.status === 0 || (action.action === "refund" && m.status === 1))
                  .reduce((sum, m) => sum + m.amount, 0n)
              : BigInt(state.data.totalBaseUnits) -
                BigInt(state.data.paidBaseUnits) -
                BigInt(state.data.refundedBaseUnits);
          else gross = total ?? 0n;
          feeBp = 0;
        } else if (action.action === "raise-dispute" || action.action === "counter-evidence") {
          // The fee is read from the verified escrow below. A dispute and its answer have an
          // on-chain deadline, so hosted availability never holds them back.
          if (!state.success) fail("Hosted dispute binding is unavailable.");
          pays = gross = await target.rpc.readContract({
            address: target.escrow,
            abi: escrowV2Abi,
            functionName: "disputeFee",
            args: [action.i],
          });
          feeBp = 0;
        } else if (action.action === "resolve-unmatched") {
          if (!state.success)
            v2GuardFailure("Verified dispute settlement state is required before signing.");
          const settlement = await verifyUnmatchedSettlement(
            target,
            action.i,
            state.data!.milestones[action.i]?.dispute,
          );
          gross = settlement.gross;
          feeBp = settlement.toWorker ? target.feeBp : 0;
        } else if (isV2ResolverAction(action)) {
          // Jury and vote steps move no USDC from the acting wallet.
          feeBp = 0;
        } else if (action.action === "approve-bond") {
          // The bond leaves this wallet when the poster awards, so the approval is the spend.
          pays = gross = acceptedV2WorkerBond(target, view);
          feeBp = 0;
        } else if (action.action === "claim-owed") {
          gross = BigInt(
            String(await v2Read(target.rpc, target.escrow, target.abi, "owed", [account.address])),
          );
          if (gross === 0n)
            throw new TaskOperationError(
              "nothing_owed",
              "The verified escrow owes this wallet nothing.",
            );
          feeBp = 0;
        }
        if (gross > 0n && feeBp === null)
          fail("Hosted gross, fee and net are unavailable; refusing to sign.");
        // Running payouts must use their immutable fee snapshot, never today's deployment rate.
        if (
          gross > 0n &&
          !["fund", "cancel-offer", "expire", "approve-bond", "claim-owed", "close"].includes(
            action.action,
          ) &&
          !state.success
        )
          fail("Hosted V2 fee snapshot is unavailable; refusing to sign.");
        if (input.expectedGrossBaseUnits !== undefined && gross !== input.expectedGrossBaseUnits)
          fail("Hosted funding amount differs from the posted budget.");
        const quote = taskMoney(gross, feeBp ?? 0);
        const money = {
          ...quote,
          escrow: target.escrow,
          line: `${quote.line} · escrow ${target.escrow}`,
        };
        const initialOperation = taskV2OperationResponseSchema.safeParse(current);
        let progress = {
          orderId: input.id,
          ...publicTaskV2Progress(view),
          ...(initialOperation.success
            ? { operation: publicTaskV2Operation(initialOperation.data.operation, secret) }
            : {
                operationId: taskV2IntentSchema.parse(current).operationId,
                operationState: "prepared" as const,
              }),
        };
        await input.onMoney?.(money);
        // The factory refuses a total above its live limit. Say so before any signature; a
        // failed read leaves the decision to the API and the contract.
        if (action.action === "fund" && !started) {
          const cap = await v2Read(
            target.rpc,
            target.factory,
            target.pool ? bountyPoolFactoryV1Abi : escrowFactoryV2Abi,
            target.pool ? "maxPoolBudget" : "maxEscrowAmount",
          ).catch(() => undefined);
          if (typeof cap === "bigint" && cap > 0n)
            assertWithinTaskV2Limit(gross, {
              chainId: target.chainId,
              shape: target.pool ? "pool" : target.bounty ? "bounty" : "task",
              feeBp: target.feeBp,
              maxBaseUnits: cap,
            });
        }
        // A step this wallet cannot pay stops before the approval question, the cap
        // reservation and any signature. A failed read leaves the decision to the chain.
        // A started operation may already have paid, so its balance says nothing here.
        if (pays > 0n && PAID_NOW_ACTIONS.includes(action.action) && !started) {
          const balance = await target.rpc
            .readContract({
              address: target.pin.usdc,
              abi: balanceAbi,
              functionName: "balanceOf",
              args: [account.address],
            })
            .catch(() => undefined);
          if (typeof balance === "bigint" && balance < pays)
            throw new TaskOperationError(
              "insufficient_usdc",
              `This step pays $${formatBaseUnitsUsd(pays)} USDC, but the wallet holds $${formatBaseUnitsUsd(balance)} on ${taskNetworkName(target.chainId)}. Nothing was signed and no money moved.`,
              undefined,
              { ...progress, nothingSigned: true },
            );
          // Every paying step ends in a transaction from this wallet, so it needs gas.
          const gas = await Promise.resolve()
            .then(() => target.rpc.getBalance({ address: account.address }))
            .catch(() => undefined);
          if (gas === 0n)
            throw new TaskOperationError(
              "insufficient_gas",
              `The wallet holds no ETH on ${taskNetworkName(target.chainId)} to pay for the transaction. Nothing was signed and no money moved.`,
              undefined,
              { ...progress, nothingSigned: true },
            );
        }
        const reservationKey = journal.idempotencyKey;
        const remaining =
          pays > 0n
            ? await escrowFundingDayRemainingAtomic({
                caps: input.caps,
                ledgerPath: input.ledgerPath,
                wallet: input.wallet,
                now: now(),
                reservationId: reservationKey,
              })
            : 0n;
        const alreadyReserved =
          pays > 0n
            ? await taskReservedAtomic({
                ledgerPath: input.ledgerPath,
                wallet: input.wallet,
                taskKey: input.id,
                now: now(),
                excludeReservationId: reservationKey,
              })
            : 0n;
        if (
          !alreadyExecuted &&
          pays + alreadyReserved > taskPolicyAtomic(input.policy.maxPerTaskUsd)
        )
          return { ok: false as const, reason: "policy.perTask", money, ...progress };
        if (!alreadyExecuted && pays > remaining)
          return { ok: false as const, reason: "policy.perDay", money, ...progress };
        if (!alreadyExecuted && pays > taskPolicyAtomic(input.policy.approveAboveUsd)) {
          if (input.approval && "ask" in input.approval) {
            if (
              !(await input.approval.ask({
                money: taskMoney(pays, 0),
                dayRemainingUsd: Number(formatBaseUnitsUsd(remaining)),
              }))
            )
              return { ok: false as const, declined: true as const, money, ...progress };
          } else if (!input.approval?.granted)
            return { ok: false as const, approval: true as const, money, ...progress };
        }
        let reserved = false;
        const beforeSign = async () => {
          if (reserved || pays === 0n) return;
          await reserveSpend(pays, input.caps, {
            kind:
              action.action === "fund" || action.action === "approve-bond"
                ? "escrow-funding"
                : "dispute-fee",
            taskKey: input.id,
            maxPerTaskAtomic: taskPolicyAtomic(input.policy.maxPerTaskUsd),
            wallet: input.wallet,
            ledgerPath: input.ledgerPath,
            now: now(),
            reservationId: reservationKey,
            reuseExistingEscrowReservation: true,
          });
          // Retain on all ambiguous failures; no authorization or broadcast can roll this back.
          reserved = true;
        };
        // Persist acceptance before any redeemable signature can leave this machine.
        // This survives preparation cleanup, failed confirmation and process restarts.
        const bindTarget = async () => {
          if (!pending.bindV2Target || !pending.v2Target)
            v2GuardFailure("Durable local V2 target binding storage is unavailable.");
          await pending.bindV2Target!(input.id, {
            chainId: target.chainId,
            escrow: target.escrow,
            termsHash: target.termsHash,
          });
        };
        let fundingAuthorization:
          { message: Record<string, unknown>; signature: `0x${string}` } | undefined;
        try {
          // A mined funding needs no authorization again: its operation is read from the API.
          if (mined && "kind" in current)
            current = taskV2OperationResponseSchema.parse(
              await operationCall(savedOperation!, "recover", { step: finalStep }, key()),
            );
          if ("kind" in current && current.kind === "eip712") {
            const intent = taskV2IntentSchema.parse(current);
            const typed = intent.typedData;
            // A resumed operation was not asked about availability above. Its authorization is
            // new money unless this machine already signed it or a transaction that carries it.
            if (started && !savedTransaction && !signedBefore)
              requireTasksAvailable(
                action.action,
                readiness,
                "No new signature was made. An authorization signed earlier stays valid until it expires.",
              );
            await verifyV2TypedData(target, intent, action, account.address, pays);
            await bindTarget();
            const signer = options.resolveV2Signer ? await resolveSigner() : options.account;
            await beforeSign();
            const signature = await signer.signTypedData(typed);
            await pending.markPreparationSigned?.(input.id, verb);
            if (action.action === "fund")
              fundingAuthorization = { message: typed.message, signature };
            const response = await confirmSignature(input.id, intent.operationId, signature, key());
            if (taskV2ConsentResponseSchema.safeParse(response).success) {
              const consentResponse = taskV2ConsentResponseSchema.parse(response);
              if (
                consentResponse.workOrderId !== input.id ||
                !isAddressEqual(consentResponse.signer, account.address)
              )
                fail("Consent confirmation binding mismatch.");
              await pending.completePreparation(input.id, verb);
              return {
                ok: true as const,
                money,
                kind: consentResponse.kind,
                workOrderId: consentResponse.workOrderId,
                consent: consentResponse.consent,
                signer: consentResponse.signer,
                expiry: consentResponse.expiry,
                operationId: intent.operationId,
                operationState: "confirmed" as const,
                ...publicTaskV2Progress(view),
              };
            }
            current = taskV2OperationResponseSchema.parse(response);
          }
          let result = taskV2OperationResponseSchema.parse(current);
          const operationId = result.operation.id;
          const validate = (value: TaskV2OperationResponse) => {
            if (
              value.orderId !== input.id ||
              value.operation.id !== operationId ||
              !isAddressEqual(value.operation.expectedActor, account.address) ||
              !allowedSteps.includes(value.operation.step)
            )
              fail("Hosted operation does not match the requested task, wallet or action.");
          };
          await pending.bindPreparationOperation(input.id, verb, operationId);
          const call = async (
            mode: "transaction" | "reconcile" | "recover",
            step: string,
            transactionHash?: string,
          ) => {
            const response = await operationCall(
              operationId,
              mode,
              { step, ...(transactionHash ? { transactionHash } : {}) },
              key(),
            );
            const parsed = taskV2OperationResponseSchema.parse(response);
            validate(parsed);
            if (allowedSteps.indexOf(parsed.operation.step) < allowedSteps.indexOf(step))
              fail("Hosted sequence moved backwards.");
            return { parsed, complete: !("scanComplete" in response) || response.scanComplete };
          };
          // The last plan the API returned for the step that is waiting to be signed. A
          // recovery scan answers without a plan, so the comparison has to span those answers.
          let waiting: { step: string; plan: string } | undefined;
          for (let poll = 0; poll < 256; poll++) {
            validate(result);
            progress = { ...progress, operation: publicTaskV2Operation(result.operation, secret) };
            const op = result.operation;
            if (op.state !== "prepared" || waiting?.step !== op.step) waiting = undefined;
            if (op.state === "prepared" && op.plan) {
              const shown = canonicalJson(op.plan);
              if (waiting && waiting.plan !== shown) fail("Recovery changed the prepared plan.");
              waiting = { step: op.step, plan: shown };
            }
            if (op.state === "confirmed") {
              if (op.step !== finalStep)
                fail("An approval alone cannot complete the requested action.");
              await pending.completePreparation(input.id, verb);
              const { view: fresh, ...status } = await refreshCompletedTask(
                (id) => client.getOrder(id),
                input.id,
              );
              return {
                ok: true as const,
                money,
                orderId: result.orderId,
                operation: publicTaskV2Operation(result.operation, secret),
                ...status,
                ...(action.action === "approve" || action.action === "finalize"
                  ? releaseTaskShare(result, fresh, input.id, action.i)
                  : {}),
              };
            }
            if (op.state === "abandoned") fail("The hosted operation was abandoned.");
            if (op.state === "submitted") {
              result = (await call("reconcile", op.step, op.transactionHash!)).parsed;
              if (result.operation.state === "submitted") await sleep(1000);
              continue;
            }
            const recovered = await call("recover", op.step);
            if (!recovered.complete) {
              result = recovered.parsed;
              await sleep(1000);
              continue;
            }
            if (
              recovered.parsed.operation.state !== "prepared" ||
              recovered.parsed.operation.step !== op.step
            ) {
              result = recovered.parsed;
              continue;
            }
            // The node already holds the last step's saved transaction as mined: it is reported
            // to the API, and neither signed nor sent again. Such a rerun was not asked about
            // limits or approval, so it never signs or sends anything else either.
            if (mined) {
              if (op.step !== finalStep)
                fail(
                  "vAPI asks for an earlier step although the last step of this operation is mined. Nothing was signed.",
                );
              result = (await call("transaction", op.step, mined.txHash)).parsed;
              if (result.operation.state === "prepared") await sleep(1000);
              continue;
            }
            if (recoveredIntent) throw expiredFundingPending();
            // Only a plan the API has just re-validated is signed.
            const plan = recovered.parsed.operation.plan;
            if (!plan) return fail("The hosted operation is prepared but carries no plan to sign.");
            if (waiting && waiting.plan !== canonicalJson(plan))
              fail("Recovery changed the prepared plan.");
            waiting = undefined;
            const step = { ...op, plan };
            if (plan.chainId !== target.chainId)
              fail("The hosted plan names another chain than the verified task.");
            const refreshed = await verifyV2Target(
              options,
              { orderId: input.id, operation: step },
              view,
              action,
              target.escrow,
            );
            if (!isAddressEqual(refreshed.escrow, target.escrow))
              v2GuardFailure("The continuation changed the verified V2 target.");
            // The stored entry may change while hosted recovery scans: recompute its hash
            // from a fresh view right before signing.
            const entryView =
              action.action === "commit-submission" ? await client.getOrder(input.id) : view;
            // Bind the recovered plan to the selected claim as well as the payee.
            const claims =
              action.action === "pay-claim" && action.claim
                ? await client.poolClaims?.(input.id)
                : undefined;
            try {
              await verifyV2Plan(
                refreshed,
                step,
                action,
                pays,
                fundingAuthorization,
                entryView,
                claims,
              );
            } catch (error) {
              if (error instanceof TaskOperationError) throw error;
              v2GuardFailure("Unknown V2 selector or malformed ABI arguments.");
            }
            const rpc = rpcFor(plan.chainId);
            if ((await rpc.getChainId()) !== plan.chainId) fail("Transaction chain mismatch.");
            await input.beforeSigning?.();
            await bindTarget();
            const saved = await pending.withStepLock(op.id, op.step, () =>
              pending.withSignerLock(plan.chainId, account.address, async () => {
                const existing = await pending.get(op.id, op.step);
                if (existing) {
                  const decoded = parseTransaction(existing.raw);
                  if (
                    keccak256(existing.raw) !== existing.txHash ||
                    decoded.chainId !== plan.chainId ||
                    decoded.to?.toLowerCase() !== plan.to ||
                    decoded.data !== plan.data ||
                    (decoded.value ?? 0n) !== 0n ||
                    !isAddressEqual(
                      await recoverTransactionAddress({
                        serializedTransaction: existing.raw as TransactionSerialized,
                      }),
                      account.address,
                    )
                  )
                    fail("Saved transaction differs from the hosted plan.");
                  await beforeSign();
                  return existing;
                }
                // A resumed sequence was not asked about availability above. A step of it
                // that still needs a new signature waits like a first run would.
                if (started)
                  requireTasksAvailable(
                    action.action,
                    readiness,
                    "This step was not signed. Anything this operation signed earlier stands.",
                  );
                const nonce = Math.max(
                  await rpc.getTransactionCount({ address: account.address, blockTag: "pending" }),
                  await pending.nextNonce(plan.chainId, account.address),
                );
                const request = await prepareTransactionRequest(rpc, {
                  account: options.resolveV2Signer ? account.address : options.account,
                  chain: null,
                  to: plan.to,
                  data: plan.data,
                  value: 0n,
                  chainId: plan.chainId,
                  nonce,
                });
                if (request.gas === undefined) fail("The V2 transaction has no gas estimate.");
                // Reserve only now: a step the node refuses to estimate (it would revert) is
                // never signed, so it must not count against the daily cap either.
                const signer = options.resolveV2Signer ? await resolveSigner() : options.account;
                await beforeSign();
                const raw = await signer.signTransaction({
                  ...request,
                  gas: bufferedV2Gas(request.gas!),
                } as TransactionSerializable);
                const decoded = parseTransaction(raw);
                if (
                  decoded.chainId !== plan.chainId ||
                  decoded.to?.toLowerCase() !== plan.to ||
                  decoded.data !== plan.data ||
                  (decoded.value ?? 0n) !== 0n ||
                  !isAddressEqual(
                    await recoverTransactionAddress({
                      serializedTransaction: raw as TransactionSerialized,
                    }),
                    account.address,
                  )
                )
                  fail("The signed transaction differs from the hosted plan.");
                const entry = {
                  raw,
                  txHash: keccak256(raw),
                  signer: account.address,
                  chainId: plan.chainId,
                  nonce,
                  createdAt: now().toISOString(),
                };
                await pending.put(op.id, op.step, entry);
                return entry;
              }),
            );
            progress = {
              ...progress,
              operation: publicTaskV2Operation(
                { ...op, state: "submitted", transactionHash: saved.txHash },
                secret,
              ),
            };
            const hash = await rpc.sendRawTransaction({ serializedTransaction: saved.raw });
            if (hash !== saved.txHash) fail("RPC returned a different transaction hash.");
            result = (await call("transaction", op.step, hash)).parsed;
            const receipt = await rpc.waitForTransactionReceipt({
              hash,
              confirmations: options.confirmations ?? 2,
            });
            if (receipt.status !== "success")
              throw new TaskOperationError(
                "transaction_reverted",
                `Transaction reverted. Operation ${op.id}, step ${op.step}.`,
              );
            result = (await call("reconcile", op.step, hash)).parsed;
          }
          throw new TaskOperationError(
            "operation_pending",
            `Hosted confirmation is pending for operation ${operationId}. Recover it with vapi task status ${input.id} --operation ${operationId} --step ${result.operation.step}.`,
          );
        } catch (error) {
          if (error instanceof SpendCapError)
            return { ok: false as const, reason: error.code, money, ...progress };
          if (isTaskV2SecretAction(action) && error instanceof TasksClientError)
            throw new TaskOperationError(
              "v2_vote_rejected",
              taskV2VoteHostedError(error).message,
              undefined,
              progress,
            );
          const signIn = isCodedTasksRefusal(error)
            ? taskSignInRefusal(action.action, error, signInHint)
            : undefined;
          if (signIn)
            throw new TaskOperationError(signIn.code, signIn.message, undefined, progress);
          if (error instanceof TasksClientError) throw taskV2Refusal(error, progress);
          const code = error instanceof TaskOperationError ? error.code : "chain_error";
          const message =
            error instanceof TaskOperationError
              ? error.message
              : "The prepared V2 step did not complete. Resume the saved operation.";
          throw new TaskOperationError(code, message, undefined, progress);
        }
      })
      .catch((error: unknown) => {
        // Preparation and verification errors before the signing loop: a hosted error on a
        // vote step never carries its own code or message (it may echo the ballot).
        if (error instanceof TasksClientError) {
          if (isTaskV2SecretAction(action)) throw taskV2VoteHostedError(error);
          if (isCodedTasksRefusal(error))
            throw taskSignInRefusal(action.action, error, signInHint) ?? taskV2Refusal(error);
        }
        throw error;
      });
  };
}

/** Resume bounded hosted scans without assuming a WorkMilestone row exists. */
export async function recoverTaskV2(
  context: TaskOperationContext & { sleep?: (ms: number) => Promise<void> },
  input: { id: string; operationId: string; step: string; abandon?: boolean },
) {
  if (!context.client.operationV2)
    throw new TaskOperationError("unsupported", "V2 operation recovery is unavailable.");
  // Every hosted call here may echo the prepared request (a reveal carries the ballot), and
  // the named step is caller input, so each failure is replaced whatever step was named.
  const hosted = <T>(call: () => Promise<T>) =>
    call().catch((error: unknown): never => {
      throw taskV2RecoveryHostedError(error, input.step);
    });
  for (let poll = 0; poll < 256; poll++) {
    const response = await hosted(() =>
      context.client.operationV2!(
        input.operationId,
        input.abandon ? "abandon" : "recover",
        { step: input.step },
        { idempotencyKey: context.randomUUID() },
      ),
    );
    if (
      response.orderId !== input.id ||
      (response.operation && response.operation.id !== input.operationId)
    )
      fail("Recovery returned another task or operation.");
    if (
      ("outcome" in response && response.outcome !== "scanning") ||
      ("scanComplete" in response &&
        response.scanComplete &&
        response.operation?.state !== "submitted") ||
      response.operation?.state === "confirmed"
    ) {
      const { pending, chain } = context;
      const { step } = input;
      if (
        (step === "v2-commit-submission" || step === "v2-withdraw-submission") &&
        (("outcome" in response && response.outcome === "abandoned") ||
          ((response.operation?.state === "confirmed" ||
            response.operation?.state === "abandoned") &&
            response.operation.step === step))
      ) {
        // The executor journals in the chain's store; an SDK caller may set `pending` only
        // there. Clean that store first, and the context's when no signer is loaded.
        const actor = response.operation?.expectedActor;
        if (chain.completeBountyEntryPreparation)
          await chain.completeBountyEntryPreparation(input.id, step, input.operationId, actor);
        else if (pending?.completeBountyEntryPreparation)
          await pending.withFundingLock(input.id, () =>
            pending.completeBountyEntryPreparation!(input.id, step, input.operationId, actor),
          );
      }
      const { lifecycle, nextAction, statusRefreshed } = await refreshCompletedTask(
        (id) => context.client.getOrder(id),
        input.id,
      );
      return {
        ...publicTaskV2Recovery(response, input.step),
        lifecycle,
        nextAction,
        ...(statusRefreshed === false ? { statusRefreshed } : {}),
      };
    }
    await (
      context.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
    )(1000);
  }
  throw new TaskOperationError(
    "operation_pending",
    `Hosted recovery is pending for operation ${input.operationId}.`,
  );
}
