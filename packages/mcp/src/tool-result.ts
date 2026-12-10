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
        : error instanceof DocsError
          ? JSON.stringify({ error: error.message, code: error.code }, null, 2)
          : error instanceof Error
            ? error.message
            : String(error);
  return {
    isError: true as const,
    content: [{ type: "text" as const, text }],
  };
}

function serializeSpendCapError(error: unknown): Record<string, unknown> | undefined {
  if (!(error instanceof SpendCapExceededError)) return undefined;
  return {
    error: error.message,
    code: error.code,
    cap: error.cap,
    amountUsd: error.amountUsd,
    limitUsd: error.limitUsd,
    ...(error.spentUsd !== undefined ? { spentUsd: error.spentUsd } : {}),
    ...(error.wallet !== undefined ? { wallet: error.wallet } : {}),
    command: error.command,
    retryable: error.retryable,
  };
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
