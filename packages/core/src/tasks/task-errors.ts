import { safeTaskRetryAfter } from "./retry-after.js";

/** Local diagnostics may cross the CLI/MCP boundary. RPC/server errors never retain their original cause. */
export class TasksValidationError extends Error {}

export class TaskOperationError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly manifestHash?: `0x${string}`,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "TaskOperationError";
  }
}

export class TaskInputError extends TaskOperationError {
  constructor(message: string) {
    super("invalid_input", message);
    this.name = "TaskInputError";
  }
}

/** A malformed 409 can hide a saved hire draft. Invites only treat malformed 2xx responses this way. */
export function taskWriteError(
  error: Error & { code: string; status?: number; serverCode?: string; retryAfter?: string },
  retry: { idempotencyKey: string } | { idempotencyKey: string; id: string; count: number },
) {
  const batch = "count" in retry ? retry : undefined;
  const status = error.status ?? 0;
  const ambiguous =
    error.code === "network" ||
    error.code === "timeout" ||
    (status >= 500 && (!batch || status < 600)) ||
    (error.code === "invalid_response" && (!batch || (status >= 200 && status < 300)));
  if (!ambiguous) return error;

  const { idempotencyKey } = retry;
  const details = batch ? { idempotencyKey, retryArgs: batch } : { idempotencyKey };
  const retryAfter = safeTaskRetryAfter(error.retryAfter);
  return new TaskOperationError(
    error.serverCode ?? (error.code === "http" ? `http_${status}` : error.code),
    batch
      ? `Invite codes may or may not have been created. Retry with the same count (${batch.count}) and idempotency key (${idempotencyKey}) to recover the batch if it was created.`
      : `Could not confirm the hire. Retry with the same package, brief, options and idempotency key ${idempotencyKey}.`,
    undefined,
    retryAfter === undefined ? details : { ...details, retryAfter },
  );
}
