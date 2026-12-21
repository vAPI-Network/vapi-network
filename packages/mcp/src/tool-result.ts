import { TaskOperationError } from "@vapi-network/core/tasks";
import { z } from "zod";
import { DocsError, SpendCapExceededError } from "@vapi-network/core";
import { RouterClientError } from "@vapi-network/core/router-client";

import { VapiCallError } from "./tools/call/call.js";

export async function asStructuredToolResult<T extends object>(
  operation: () => Promise<T>,
  onError: (error: unknown) => ReturnType<typeof toolError> = toolError,
) {
  try {
    const value = await operation();
    return {
      structuredContent: value as Record<string, unknown>,
      content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
    };
  } catch (error) {
    return onError(error);
  }
}

export function toolError(error: unknown) {
  if (error instanceof TaskOperationError) return tasksErrorResult(error);

  if (error instanceof RouterClientError && error.refill !== undefined) {
    const payload = error.toJSON();
    return {
      isError: true as const,
      structuredContent: payload,
      content: [{ type: "text" as const, text: JSON.stringify(payload) }],
    };
  }

  const spendCapError = serializeSpendCapError(error);
  const text =
    spendCapError !== undefined
      ? JSON.stringify(spendCapError, null, 2)
      : error instanceof VapiCallError
        ? JSON.stringify(
            {
              error: error.message,
              code: error.code,
              ...(error.possibleSettlement
                ? {
                    possibleSettlement: Object.fromEntries(
                      Object.entries(error.possibleSettlement).filter(
                        ([key]) => key !== "authorizationTransaction",
                      ),
                    ),
                  }
                : {}),
              ...(error.paymentRejection ? { paymentRejection: error.paymentRejection } : {}),
              ...(error.confirmedSettlement
                ? { confirmedSettlement: error.confirmedSettlement }
                : {}),
            },
            null,
            2,
          )
        : error instanceof DocsError || isInsufficientUsdc(error)
          ? JSON.stringify({ error: error.message, code: error.code }, null, 2)
          : error instanceof Error
            ? error.message
            : String(error);
  return {
    isError: true as const,
    content: [{ type: "text" as const, text }],
  };
}

/** Core's X402Error, matched by code because each published package bundles its own core. */
function isInsufficientUsdc(error: unknown): error is Error & { code: "insufficient_usdc" } {
  return error instanceof Error && Reflect.get(error, "code") === "insufficient_usdc";
}

function serializeSpendCapError(error: unknown): Record<string, unknown> | undefined {
  // Each published package bundles its own core, so a spend-cap error raised by
  // a separately installed @vapi-network/core is not an instance of this copy.
  const record = asRecord(error);
  if (
    !(error instanceof SpendCapExceededError) &&
    (record === undefined || record.code !== "spend_cap_exceeded")
  ) {
    return undefined;
  }
  const value = error as SpendCapExceededError;
  if (typeof value.amountUsd !== "string" || typeof value.limitUsd !== "string") return undefined;
  if (
    value.cap !== "per_call" &&
    value.cap !== "per_day" &&
    value.cap !== "max_price" &&
    value.cap !== "max_amount" &&
    value.cap !== "run_budget"
  ) {
    return undefined;
  }
  const message = typeof value.message === "string" ? value.message : "A spend cap was exceeded.";
  return {
    error: message,
    code: "spend_cap_exceeded",
    cap: value.cap,
    amountUsd: value.amountUsd,
    limitUsd: value.limitUsd,
    ...(typeof value.spentUsd === "string" ? { spentUsd: value.spentUsd } : {}),
    ...(typeof value.wallet === "string" ? { wallet: value.wallet } : {}),
    command: typeof value.command === "string" ? value.command : null,
    retryable: false,
  };
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function tasksErrorCode(error: unknown) {
  return error instanceof z.ZodError
    ? "invalid_input"
    : error instanceof Error && "code" in error && typeof error.code === "string"
      ? error.code
      : "task_error";
}

export function tasksErrorResult(error: unknown, extra: Record<string, unknown> = {}) {
  const code = tasksErrorCode(error);
  const value = {
    code,
    message: error instanceof Error ? error.message : String(error),
    ...(error instanceof TaskOperationError ? error.details : {}),
    ...(error instanceof TaskOperationError && error.manifestHash
      ? { manifestHash: error.manifestHash }
      : {}),
    ...extra,
    ...(code === "pool_not_indexed" ? { retryable: true } : {}),
  };
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
  };
}
