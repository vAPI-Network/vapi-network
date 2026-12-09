import { AGENT_LINK_REVOKED_MESSAGE } from "@vapi-network/core/agent-link";
import { RouterClientError } from "@vapi-network/core/router-client";

import type { CliIo } from "./cli-context.js";
import type { WalletTarget } from "./wallet-session.js";

export const NOT_LINKED_MESSAGE = "Not linked to a vAPI account. Run vapi login.";

export async function requireWalletLink(target: WalletTarget): Promise<void> {
  await target.store.refreshRegistry();
  if (target.store.entry(target.name)?.link === undefined) throw new Error(NOT_LINKED_MESSAGE);
}

export async function withRouterError<T>(
  operation: () => Promise<T>,
  options?: { output?: { json: boolean; io: CliIo }; preserveRefill?: boolean },
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof RouterClientError) {
      const output = options?.output;
      if (output !== undefined && !output.json) {
        for (const warning of error.refill?.warnings ?? []) output.io.stderr(warning.message);
      }
      if (error.code === "not_linked") {
        const message =
          error.message === AGENT_LINK_REVOKED_MESSAGE
            ? AGENT_LINK_REVOKED_MESSAGE
            : NOT_LINKED_MESSAGE;
        if (error.refill !== undefined && options?.preserveRefill !== false) {
          throw new RouterClientError(error.code, message, error.status, error.refill);
        }
        throw new Error(message);
      }
    }
    throw error;
  }
}
