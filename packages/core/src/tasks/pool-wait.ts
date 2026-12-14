import {
  requireTaskMethod,
  TaskOperationError,
  taskRequest,
  type TaskOperationContext,
} from "./operation-support.js";
import type { PoolClaimsResponse } from "./types.js";
import { pollTaskIndex } from "./wait.js";

type PoolReadContext = Pick<TaskOperationContext, "client" | "signInHint">;
type PoolWaitOptions = {
  orderId: string;
  timeoutMs?: number;
  sleep?: ((ms: number) => Promise<void>) | undefined;
  now?: () => Date;
};

function readPoolClaims(ctx: PoolReadContext, id: string, signal?: AbortSignal) {
  return taskRequest(
    "pool-claims",
    "poolClaims",
    () => {
      const read = requireTaskMethod(ctx.client, "poolClaims");
      return signal ? read(id, { signal }) : read(id);
    },
    ctx,
  );
}

function isPoolNotIndexed(
  error: unknown,
): error is TaskOperationError & { code: "pool_not_indexed" } {
  return error instanceof TaskOperationError && error.code === "pool_not_indexed";
}

function poolWaitErrorCode(cause: unknown): string {
  try {
    const code = (cause as { code?: unknown } | null | undefined)?.code;
    if (typeof code === "string") return code;
  } catch {
    // The rejection may expose a code getter that itself fails.
  }
  return "wait_failed";
}

function hasIndexedPayout(
  response: PoolClaimsResponse,
  orderId: string,
  claimant: string,
  hash: string | undefined,
): boolean {
  if (response.workOrderId.toLowerCase() !== orderId.toLowerCase()) return false;
  if (
    response.claims.some(
      ({ claimant: wallet, confirmedPayout }) =>
        wallet.toLowerCase() === claimant &&
        confirmedPayout !== null &&
        confirmedPayout.worker.toLowerCase() === claimant &&
        (hash === undefined || confirmedPayout.txHash.toLowerCase() === hash),
    )
  )
    return true;

  // A payment can be indexed even when identical proofs prevent attribution to a claim.
  // Never infer a transaction from a closure reason or the wallet alone.
  if (!hash || !/^0x[0-9a-f]{64}$/.test(hash) || !/^0x[0-9a-f]{40}$/.test(claimant)) return false;
  return (
    Array.isArray(response.payments) &&
    response.payments.some(
      (payment: unknown) =>
        typeof payment === "object" &&
        payment !== null &&
        "worker" in payment &&
        typeof payment.worker === "string" &&
        "txHash" in payment &&
        typeof payment.txHash === "string" &&
        payment.worker.toLowerCase() === claimant &&
        payment.txHash.toLowerCase() === hash,
    )
  );
}

/** Wait for the pool or a confirmed payout, with polling failures reported in the result. */
export async function waitForPoolClaims(
  ctx: PoolReadContext,
  input: PoolWaitOptions & { payout?: { claimant: string; transactionHash?: string | null } },
) {
  let started: number | undefined;
  function now() {
    const date = input.now ? input.now() : new Date();
    const time = date.getTime();
    if (!Number.isFinite(time))
      throw new RangeError("The pool wait clock must return a valid date.");
    started ??= time;
    return date;
  }

  try {
    const claimant = input.payout?.claimant.toLowerCase();
    const hash = input.payout?.transactionHash?.toLowerCase();
    let notIndexedDetails: TaskOperationError["details"];
    const {
      reached,
      value,
      elapsedMs: waitedMs,
    } = await pollTaskIndex(
      { ...input, now },
      "pool",
      async (signal) => {
        try {
          const response = await readPoolClaims(ctx, input.orderId, signal);
          notIndexedDetails = undefined;
          return { response };
        } catch (cause) {
          if (!isPoolNotIndexed(cause)) return { cause };
          notIndexedDetails = cause.details;
          return undefined;
        }
      },
      (read) =>
        read !== undefined &&
        ("cause" in read ||
          claimant === undefined ||
          hasIndexedPayout(read.response, input.orderId, claimant, hash)),
    );
    if (reached && value) {
      if ("cause" in value) {
        const { cause } = value;
        return {
          wait: { reached: false, waitedMs, error: { code: poolWaitErrorCode(cause) } },
          cause,
        };
      }
      return { wait: { reached: true, waitedMs }, value: value.response };
    }
    return { wait: { reached: false, waitedMs }, notIndexedDetails };
  } catch (cause) {
    let waitedMs = 0;
    if (started !== undefined) {
      try {
        waitedMs = Math.max(0, now().getTime() - started);
      } catch {
        // A failed clock cannot supply elapsed time.
      }
    }
    return { wait: { reached: false, waitedMs, error: { code: poolWaitErrorCode(cause) } }, cause };
  }
}

/** A read command can fail on timeout because it has no confirmed write to report. */
export async function poolClaimsTask(
  ctx: PoolReadContext,
  input: PoolWaitOptions & { retryWith: string },
) {
  function notIndexed(details: TaskOperationError["details"], waitedMs?: number) {
    const timing = waitedMs === undefined ? "" : `Waited ${waitedMs / 1000}s. `;
    return new TaskOperationError(
      "pool_not_indexed",
      `${timing}vAPI has not indexed this pool yet. This is normal for a few minutes after funding. Nothing was paid or changed. Run the command again, or ${input.retryWith}.`,
      undefined,
      details,
    );
  }
  if (input.timeoutMs === undefined) {
    try {
      return await readPoolClaims(ctx, input.orderId);
    } catch (error) {
      throw isPoolNotIndexed(error) ? notIndexed(error.details) : error;
    }
  }

  const result = await waitForPoolClaims(ctx, input);
  if ("cause" in result) throw result.cause;
  if (!result.value) throw notIndexed(result.notIndexedDetails, result.wait.waitedMs);
  return { ...result.value, wait: result.wait };
}
