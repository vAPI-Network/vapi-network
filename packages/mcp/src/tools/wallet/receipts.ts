import {
  STATS_RANGES,
  aggregateStats,
  getVapiPaths,
  readReceipts,
  readSearchEvents,
  type StatsRange,
} from "@vapi-network/core";
import { z } from "zod";

import { walletArgument } from "../../actions/call.js";
import { asStructuredToolResult } from "../../tool-result.js";
import type { ToolResult } from "../../tool-registrar.js";
import type { WalletSession } from "../../wallet-session.js";

const allWalletsArgument = {
  allWallets: z
    .boolean()
    .optional()
    .describe("Read every account's rows instead of one account's."),
};

const latencyPercentilesSchema = z.object({
  p50Ms: z.number().nullable(),
  p95Ms: z.number().nullable(),
});
const outcomeValueSchema = z.object({ count: z.number().int(), rate: z.number() });
const serviceStatsSchema = z.object({
  name: z.string(),
  resourceUrl: z.string(),
  providerHost: z.string().optional(),
  spendUsd: z.string(),
  calls: z.number().int(),
});
const statsToolResultSchema = z.object({
  wallet: z.string().nullable(),
  range: z.enum(STATS_RANGES),
  generatedAt: z.string(),
  totals: z.object({
    spendUsd: z.string(),
    calls: z.number().int(),
    uniqueApis: z.number().int(),
    policyDeclines: z.number().int(),
  }),
  outcomes: z.object({
    paid: outcomeValueSchema,
    signed_in: outcomeValueSchema,
    declined_policy: outcomeValueSchema,
    failed_request: outcomeValueSchema,
    settlement_rejected: outcomeValueSchema,
    settlement_unknown: outcomeValueSchema,
  }),
  latency: z.object({
    total: latencyPercentilesSchema,
    phases: z.object({
      discover: latencyPercentilesSchema,
      quote: latencyPercentilesSchema,
      sign: latencyPercentilesSchema,
      request: latencyPercentilesSchema,
      settle: latencyPercentilesSchema,
    }),
  }),
  topServices: z.object({
    bySpend: z.array(serviceStatsSchema),
    byCalls: z.array(serviceStatsSchema),
  }),
  search: z.object({
    count: z.number().int(),
    zeroResultRate: z.number(),
    sources: z.record(
      z.string(),
      z.object({ count: z.number().int(), p95Ms: z.number().nullable() }),
    ),
  }),
});

export const receiptsListTool = {
  description: "List local append-only x402 call receipts for one account, newest entries last.",
  inputSchema: {
    ...walletArgument,
    ...allWalletsArgument,
    limit: z.number().int().min(0).max(1_000).optional(),
  },
  outputSchema: z.object({ wallet: z.string().nullable(), receipts: z.array(z.unknown()) }),
};

export const receiptsStatsTool = {
  description: "Aggregate local call and search metrics for one account. No data is uploaded.",
  inputSchema: {
    ...walletArgument,
    ...allWalletsArgument,
    range: z.enum(STATS_RANGES).optional(),
  },
  outputSchema: statsToolResultSchema,
};

type LedgerInput = { wallet?: string | undefined; allWallets?: boolean | undefined };

/** Ledger path overrides, read on every call; unset paths fall back to the vAPI home at call time. */
type LedgerPaths = {
  readonly receiptsPath?: string | undefined;
  readonly searchesPath?: string | undefined;
};

/** Read-only views over the local receipt and search ledgers. */
export function createReceiptsTools(options: { session: WalletSession; paths: LedgerPaths }): {
  list(input: LedgerInput & { limit?: number | undefined }): Promise<ToolResult>;
  stats(input: LedgerInput & { range?: StatsRange | undefined }): Promise<ToolResult>;
} {
  const { session, paths: overrides } = options;
  /** The wallet a ledger view is filtered by, or null for every wallet. */
  const ledgerWallet = async (input: LedgerInput): Promise<string | null> =>
    input.allWallets === true ? null : (await session.resolveLatest(input.wallet)).name;

  return {
    list: async (input) =>
      asStructuredToolResult(async () => {
        const wallet = await ledgerWallet(input);
        return {
          wallet,
          receipts: await readReceipts(overrides.receiptsPath ?? getVapiPaths().receipts, {
            ...(input.limit === undefined ? {} : { limit: input.limit }),
            ...(wallet === null ? {} : { wallet }),
          }),
        };
      }),
    stats: async (input) =>
      asStructuredToolResult(async () => {
        const paths = getVapiPaths();
        const wallet = await ledgerWallet(input);
        return {
          wallet,
          ...aggregateStats({
            receipts: await readReceipts(overrides.receiptsPath ?? paths.receipts, {
              ...(wallet === null ? {} : { wallet }),
            }),
            searches: await readSearchEvents(overrides.searchesPath ?? paths.searches),
            range: input.range ?? "24h",
          }),
        };
      }),
  };
}
