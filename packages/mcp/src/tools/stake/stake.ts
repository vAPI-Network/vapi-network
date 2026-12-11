import { walletNameSchema, type SecretStore, type WalletStore } from "@vapi-network/core";
import {
  STAKE_URL,
  stakeStatus,
  type RouterClientDeps,
  type StakeStatus,
  type ownerStake,
} from "@vapi-network/core/router-client";
import { z } from "zod";

import type { ToolResult } from "../../tool-registrar.js";
import type { WalletSession } from "../../wallet-session.js";

export const stakeStatusTool = {
  description: `Show the linked owner's stake and today's Compute. This tool is read-only. Staking and unstaking happen on the website at ${STAKE_URL}.`,
  inputSchema: {
    wallet: walletNameSchema
      .optional()
      .describe(
        "Wallet name. Without it: the session's active wallet, then VAPI_WALLET, then the machine default.",
      ),
  },
  outputSchema: z.object({
    owner: z.string(),
    stake: z.string().describe("Stake in base units with 18 decimals."),
    stakeFormatted: z.string().describe("The same stake amount in vAPI."),
    computeTodayUsd: z.number(),
    stakeUrl: z.string(),
  }) satisfies z.ZodType<StakeStatus>,
};

export function createStakeTools(options: {
  session: WalletSession;
  secrets: SecretStore;
  wallets?: WalletStore | undefined;
  fetchImpl: typeof fetch;
  ownerStake?: typeof ownerStake | undefined;
}): { status(input: { wallet?: string }): Promise<ToolResult> } {
  return {
    async status(input) {
      await options.session.resolveLatest(input.wallet);
      if (options.wallets === undefined) {
        throw new Error("No wallet store is available, so no linked wallet can be selected.");
      }
      const deps: RouterClientDeps = {
        secrets: options.secrets,
        wallets: options.wallets,
        wallet: options.session.resolve(input.wallet).name,
        fetchImpl: options.fetchImpl,
      };
      const status = await stakeStatus(deps, options.ownerStake);
      return {
        structuredContent: status,
        content: [{ type: "text", text: JSON.stringify(status, null, 2) }],
      };
    },
  };
}
