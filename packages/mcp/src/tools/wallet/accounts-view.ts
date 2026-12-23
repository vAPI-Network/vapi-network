import {
  ONRAMP_NETWORK,
  formatUsdc,
  fundingPageUrl,
  listAccounts,
  resolveRegistryUrl,
  walletNameSchema,
  type SpendCaps,
  type VapiConfig,
} from "@vapi-network/core";
import { z } from "zod";

import { walletArgument } from "../../actions/call.js";
import { asStructuredToolResult } from "../../tool-result.js";
import type { ToolResult } from "../../tool-registrar.js";
import type { SessionWalletInfo, WalletSession } from "../../wallet-session.js";
import { getWallet, type WalletBalance } from "./wallet.js";

const balanceSchema = z.object({
  network: z.string(),
  name: z.string(),
  usdcAtomic: z.string().nullable(),
  usdc: z.string().nullable(),
  gasSymbol: z.string().nullable(),
  gasAtomic: z.string().nullable(),
  gas: z.string().nullable(),
  error: z.string().optional(),
});

const walletToolResultSchema = z.object({
  wallet: z.string(),
  address: z.string(),
  balances: z.array(balanceSchema),
});

const walletListToolResultSchema = z.object({
  wallet: z.string().nullable(),
  default: z.string().nullable(),
  wallets: z.array(
    z.object({
      name: z.string(),
      address: z.string().optional(),
      solanaAddress: z.string().optional(),
      label: z.string().optional(),
      isDefault: z.boolean(),
      isActive: z.boolean(),
      spendCaps: z.object({
        perCallAtomic: z.string(),
        perDayAtomic: z.string(),
        perCallUsd: z.string(),
        perDayUsd: z.string(),
      }),
      balances: z.array(balanceSchema),
      balanceError: z.string().optional(),
    }),
  ),
});

const walletUseToolResultSchema = z.object({
  wallet: z.string(),
  active: z.string(),
  address: z.string().optional(),
  previous: z.string().nullable(),
  scope: z.literal("session"),
});

const fundingToolResultSchema = z.object({
  wallet: z.string(),
  address: z.string(),
  network: z.string(),
  url: z.url(),
  instructions: z.string(),
});

/** What an agent should do with the funding link: only a human can finish the payment. */
const FUNDING_PAGE_INSTRUCTIONS =
  "Give this link to your human; only they can complete the payment. USDC lands on Base at the address above, usually within a few minutes.";

const accountInfoSchema = z.object({
  caip2: z.string(),
  name: z.string(),
  address: z.string(),
  usdcBalance: z.object({ atomic: z.string(), formatted: z.string() }).nullable(),
  gasTokenBalance: z
    .object({ symbol: z.string(), atomic: z.string(), formatted: z.string() })
    .nullable()
    .optional(),
  depositUrl: z.string().optional(),
  depositInstructions: z.string().optional(),
  error: z.string().optional(),
});

export const walletAddressTool = {
  description: "Show the address of a local non-custodial account.",
  inputSchema: { ...walletArgument },
  outputSchema: z.object({ wallet: z.string(), address: z.string() }),
};

export const walletBalanceTool = {
  description: "Show a local account's address and USDC and gas balances on configured networks.",
  inputSchema: { ...walletArgument },
  outputSchema: walletToolResultSchema,
};

export const walletAccountsTool = {
  description:
    "List configured network accounts, USDC and gas balances, and local deposit instructions for one local account.",
  inputSchema: { ...walletArgument },
  outputSchema: z.object({ wallet: z.string(), accounts: z.array(accountInfoSchema) }),
};

export const walletListTool = {
  description:
    "List every account on this machine with its address, spend caps, USDC and gas balances, and say which one this session pays from. Read-only and never needs a passphrase or an unlocked vault.",
  inputSchema: {},
  outputSchema: walletListToolResultSchema,
};

export const walletUseTool = {
  description:
    "Point this MCP session at another account for the rest of the process. Session-only: it never writes wallets.json and never changes the default your human set, so their terminal keeps using their own account. Renaming, removing, backing up and restoring accounts stay with a human at the CLI.",
  inputSchema: {
    name: walletNameSchema.describe("Name of an existing account, as shown by wallet.list."),
  },
  outputSchema: walletUseToolResultSchema,
};

export const walletFundTool = {
  description:
    "Return the hosted funding page for a local account so you can hand the link to your human. The page takes a card via Coinbase (needs a Coinbase account; US guest checkout), a transfer from MetaMask/Coinbase Wallet/WalletConnect, or a bridge from another chain. No network call, no expiring link, and vAPI never holds the funds.",
  inputSchema: {
    ...walletArgument,
    amountUsd: z
      .number()
      .positive()
      .max(100_000)
      .optional()
      .describe("Fiat amount in USD to prefill on the funding page."),
  },
  outputSchema: fundingToolResultSchema,
};

type WalletInput = { wallet?: string | undefined };

/**
 * The read-only and session-only wallet tools. None of them signs, moves money
 * or writes wallets.json; `wallet.use` only moves this MCP session.
 */
export function createAccountsViewTools(options: {
  session: WalletSession;
  config: VapiConfig;
  fetchImpl: typeof fetch;
}): {
  address(input: WalletInput): Promise<ToolResult>;
  balance(input: WalletInput): Promise<ToolResult>;
  accounts(input: WalletInput): Promise<ToolResult>;
  list(): Promise<ToolResult>;
  use(input: { name: string }): Promise<ToolResult>;
  fund(input: WalletInput & { amountUsd?: number | undefined }): Promise<ToolResult>;
} {
  const { session, config, fetchImpl } = options;
  return {
    address: async (input) =>
      asStructuredToolResult(async () => {
        const { wallet, address } = await session.addressesFor(input.wallet);
        return { wallet: wallet.name, address };
      }),
    balance: async (input) =>
      asStructuredToolResult(async () => {
        const { wallet, ...addresses } = await session.addressesFor(input.wallet);
        return { wallet: wallet.name, ...(await getWallet(addresses, config, { fetchImpl })) };
      }),
    accounts: async (input) =>
      asStructuredToolResult(async () => {
        const { wallet, address, solana } = await session.addressesFor(input.wallet);
        return {
          wallet: wallet.name,
          accounts: await listAccounts({
            address,
            ...(solana ? { solanaAddress: solana.address } : {}),
            config,
            fetchImpl,
          }),
        };
      }),
    list: async () =>
      asStructuredToolResult(async () => {
        // list() re-reads wallets.json, so read the default after it.
        const accounts = await session.list();
        return {
          wallet: session.activeName ?? null,
          default: session.store?.defaultName ?? session.activeName ?? null,
          wallets: await Promise.all(
            accounts.map((info) => describeWallet(info, config, fetchImpl)),
          ),
        };
      }),
    use: async (input) =>
      asStructuredToolResult(async () => {
        const used = await session.use(input.name);
        return { wallet: used.active, scope: "session" as const, ...used };
      }),
    fund: async (input) =>
      asStructuredToolResult(async () => {
        const { wallet, address } = await session.addressesFor(input.wallet);
        return {
          wallet: wallet.name,
          address,
          network: ONRAMP_NETWORK,
          url: fundingPageUrl(
            resolveRegistryUrl(),
            address,
            input.amountUsd === undefined ? {} : { amount: input.amountUsd },
          ),
          instructions: FUNDING_PAGE_INSTRUCTIONS,
        };
      }),
  };
}

/**
 * One `wallet.list` row: what the registry knows, the caps in both atomic USDC
 * and US dollars, and the balances. A wallet whose RPC call fails reports it in
 * `balanceError` and does not take the rest of the list down with it.
 */
async function describeWallet(
  info: SessionWalletInfo,
  config: VapiConfig,
  fetchImpl: typeof fetch,
): Promise<{
  name: string;
  address?: string;
  solanaAddress?: string;
  label?: string;
  isDefault: boolean;
  isActive: boolean;
  spendCaps: {
    perCallAtomic: string;
    perDayAtomic: string;
    perCallUsd: string;
    perDayUsd: string;
  };
  balances: WalletBalance[];
  balanceError?: string;
}> {
  const caps = info.spendCaps ?? config.spendCaps;
  const row = {
    name: info.name,
    ...(info.address === undefined ? {} : { address: info.address }),
    ...(info.solanaAddress === undefined ? {} : { solanaAddress: info.solanaAddress }),
    ...(info.label === undefined ? {} : { label: info.label }),
    isDefault: info.isDefault,
    isActive: info.isActive,
    spendCaps: capsInBothUnits(caps),
  };
  if (info.address === undefined) {
    return {
      ...row,
      balances: [],
      balanceError: `Account ${info.name} records no address; its legacy keystore is missing or unreadable.`,
    };
  }
  try {
    const wallet = await getWallet(
      {
        address: info.address as `0x${string}`,
        ...(info.solanaAddress ? { solana: { address: info.solanaAddress } } : {}),
      },
      config,
      { fetchImpl },
    );
    // One wallet's unreachable RPC must not take the whole list down, so the
    // failure is reported on its row and the other wallets still answer.
    const failed = wallet.balances.filter((entry) => entry.error !== undefined);
    return {
      ...row,
      balances: wallet.balances,
      ...(failed.length > 0 && failed.length === wallet.balances.length
        ? { balanceError: failed[0]?.error ?? "No balance could be read." }
        : {}),
    };
  } catch (error) {
    return {
      ...row,
      balances: [],
      balanceError: error instanceof Error ? error.message : String(error),
    };
  }
}

function capsInBothUnits(caps: SpendCaps): {
  perCallAtomic: string;
  perDayAtomic: string;
  perCallUsd: string;
  perDayUsd: string;
} {
  return {
    perCallAtomic: caps.perCallAtomic,
    perDayAtomic: caps.perDayAtomic,
    perCallUsd: formatUsdc(BigInt(caps.perCallAtomic)),
    perDayUsd: formatUsdc(BigInt(caps.perDayAtomic)),
  };
}
