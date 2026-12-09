import {
  BASE_MAINNET_CAIP2,
  DEFAULT_WALLET_NAME,
  STATUS_TIMEOUT_MS,
  buildStatus,
  createPublicFetch,
  formatUsdAmount,
  readUsdcBalance,
  type AgentLink,
  type SecretStore,
  type StatusDeps,
  type StatusReport,
  type VapiConfig,
  type WalletName,
  type WalletStore,
} from "@vapi-network/core";
import {
  AgentLinkError,
  agentFetch,
  agentSecretAccounts,
  withAgentCredentialLock,
} from "@vapi-network/core/agent-link";
import { routerUsage } from "@vapi-network/core/router-client";
import { z } from "zod";

const NO_STORE_MESSAGE =
  "No wallet store is available on this machine, so there is no status to read. Run vapi setup.";

const statusAccountSchema = z.object({
  name: z.string(),
  default: z.boolean(),
  address: z.string(),
  usdc: z.string().optional(),
  routerTodayUsd: z.string().optional(),
  routerAllowanceUsd: z.string().optional(),
  caps: z.object({
    perCallUsd: z.string(),
    perDayUsd: z.string(),
    ceilingUsd: z.string(),
    ceilingFloorUsd: z.string().optional(),
  }),
  link: z.enum(["active", "paused", "revoked", "not_linked", "unknown"]),
});

const statusReportSchema = z.object({
  version: z.string(),
  home: z.string(),
  registry: z.string(),
  owner: z
    .object({
      address: z.string(),
      linked: z.boolean(),
      console: z.string(),
    })
    .optional(),
  vault: z.object({
    exists: z.boolean(),
    unlocked: z.boolean(),
    store: z.string(),
    protected: z.boolean(),
  }),
  accounts: z.array(statusAccountSchema),
  unfinishedMovements: z.array(
    z.object({
      id: z.string(),
      from: z.string(),
      network: z.string(),
      createdAt: z.string(),
      pendingLegs: z.number().int().nonnegative(),
      unknownLegs: z.number().int().nonnegative(),
    }),
  ),
  next: z.array(z.string()),
});

export const vapiStatusTool = {
  description:
    "The vAPI status screen as JSON: home, registry, owner link, vault state, every account with balances, Router usage, caps and link status, and suggested next commands. Read-only; the same object `vapi --json` prints.",
  inputSchema: {},
  outputSchema: statusReportSchema,
};

export const vapiAccountsTool = {
  description:
    "List the accounts in the vault with address, USDC balance, Router usage, caps and link status. Read-only.",
  inputSchema: {},
  outputSchema: z.object({ accounts: z.array(statusAccountSchema) }),
};

export const walletStatusTool = {
  description: "Show the active wallet's address, account link and Base USDC balance. Read-only.",
  inputSchema: {},
  outputSchema: z.object({
    name: z.string(),
    address: z.string(),
    linked: z.boolean(),
    owner: z.string().nullable(),
    balanceUsdc: z.string().optional(),
  }),
};

export type StatusCoreOverrides = {
  usdcBalance?: StatusDeps["chain"]["usdcBalance"] | undefined;
  routerUsage?: StatusDeps["agents"]["routerUsage"] | undefined;
  linkStatus?: StatusDeps["agents"]["linkStatus"] | undefined;
  timeoutMs?: number | undefined;
  now?: (() => Date) | undefined;
};

export type StatusToolsOptions = StatusCoreOverrides & {
  version: string;
  home: string;
  registry: string;
  wallets?: WalletStore | undefined;
  secrets: SecretStore;
  env?: NodeJS.ProcessEnv | undefined;
  fetchImpl: typeof fetch;
  config: VapiConfig;
  routerClientUsage?: typeof routerUsage | undefined;
};

export type WalletLinkStatus = {
  name: string;
  address: `0x${string}`;
  linked: boolean;
  owner: `0x${string}` | null;
};

type WalletStatus = WalletLinkStatus & { balanceUsdc?: string };

type WalletStatusOptions = Pick<
  StatusToolsOptions,
  "config" | "secrets" | "env" | "now" | "linkStatus" | "usdcBalance" | "timeoutMs"
> & {
  wallets?: WalletStore | undefined;
  wallet?: WalletName | undefined;
  address?: `0x${string}` | undefined;
  includeBalance?: boolean;
  fetchImpl?: typeof fetch;
};

export async function readWalletStatus(options: WalletStatusOptions): Promise<WalletStatus> {
  const { wallets } = options;
  await wallets?.refreshRegistry();
  if ((wallets?.names().length ?? 0) === 0 && options.address === undefined) {
    throw new Error(NO_STORE_MESSAGE);
  }
  const name = options.wallet ?? wallets?.resolve({ env: options.env }).name ?? DEFAULT_WALLET_NAME;
  const storedAddress = await wallets?.readAddress(name);
  const address = options.address ?? storedAddress;
  if (address === undefined || !/^0x[0-9a-fA-F]{40}$/u.test(address)) {
    throw new Error(`No readable address for wallet ${name}. Run vapi setup.`);
  }
  const link =
    storedAddress?.toLowerCase() === address.toLowerCase() ? wallets?.entry(name)?.link : undefined;
  const fetchImpl =
    options.fetchImpl ??
    createPublicFetch({ allowPrivateNetwork: options.config.allowPrivateNetwork ?? false });
  const readBalance = options.usdcBalance ?? usdcBalanceFor({ ...options, fetchImpl });
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(undefined);
    }, options.timeoutMs ?? STATUS_TIMEOUT_MS);
  });
  try {
    const [linkStatus, balanceUsdc] = await Promise.all([
      wallets === undefined || link === undefined
        ? undefined
        : beforeDeadline(
            () =>
              (options.linkStatus ?? linkStatusFor({ ...options, fetchImpl }, wallets, link))(
                name,
                controller.signal,
              ),
            deadline,
          ),
      !options.includeBalance
        ? undefined
        : beforeDeadline(
            async () => formatUsdAmount(await readBalance(address, controller.signal)),
            deadline,
          ),
    ]);
    let owner: WalletLinkStatus["owner"] = null;
    if (wallets !== undefined && link !== undefined && linkStatus !== "revoked") {
      const registry = await wallets.refreshRegistry();
      const currentLink = registry.wallets[name]?.link;
      if (currentLink !== undefined && sameLink(currentLink, link)) owner = link.owner;
    }
    return {
      name,
      address: address as `0x${string}`,
      linked: owner !== null,
      owner,
      ...(balanceUsdc === undefined ? {} : { balanceUsdc }),
    };
  } finally {
    clearTimeout(timer);
  }
}

function beforeDeadline<T>(
  read: () => Promise<T>,
  deadline: Promise<undefined>,
): Promise<T | undefined> {
  return Promise.race([
    Promise.resolve()
      .then(read)
      .catch(() => undefined),
    deadline,
  ]);
}

type StatusToolResult =
  | {
      structuredContent: Record<string, unknown>;
      content: Array<{ type: "text"; text: string }>;
    }
  | {
      isError: true;
      content: Array<{ type: "text"; text: string }>;
    };

export function createStatusTools(options: StatusToolsOptions): {
  status(input: Record<string, never>): Promise<StatusToolResult>;
  accounts(input: Record<string, never>): Promise<StatusToolResult>;
  walletStatus(wallet?: WalletName, address?: `0x${string}`): Promise<StatusToolResult>;
} {
  const readStatus = async (): Promise<StatusReport | undefined> => {
    if (options.wallets === undefined) return undefined;
    const wallets = options.wallets;
    await wallets.reload();
    const readRouterUsage = options.routerUsage ?? routerUsageFor(options, wallets);
    const readLinkStatus = options.linkStatus ?? linkStatusFor(options, wallets);

    return await buildStatus({
      version: options.version,
      home: options.home,
      registry: options.registry,
      wallets,
      secrets: options.secrets,
      env: options.env,
      chain: {
        usdcBalance: options.usdcBalance ?? usdcBalanceFor(options),
      },
      agents: {
        routerUsage: readRouterUsage,
        linkStatus: readLinkStatus,
      },
      now: options.now ?? (() => new Date()),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    });
  };

  return {
    async status() {
      const report = await readStatus();
      return report === undefined ? noStoreResult() : toolResult(report);
    },
    async accounts() {
      const report = await readStatus();
      return report === undefined ? noStoreResult() : toolResult({ accounts: report.accounts });
    },
    async walletStatus(wallet, address) {
      return toolResult(
        await readWalletStatus({ ...options, wallet, address, includeBalance: true }),
      );
    },
  };
}

function usdcBalanceFor(
  options: Pick<StatusToolsOptions, "config" | "fetchImpl">,
): StatusDeps["chain"]["usdcBalance"] {
  return async (address, signal) => {
    const configured = options.config.networks[BASE_MAINNET_CAIP2];
    if (configured === undefined) throw new Error("Base mainnet is not configured.");
    return await readUsdcBalance({
      network: BASE_MAINNET_CAIP2,
      configured,
      address,
      ...(options.config.allowPrivateNetwork === undefined
        ? {}
        : { allowPrivateNetwork: options.config.allowPrivateNetwork }),
      fetchImpl: withDeadlineSignal(options.fetchImpl, signal),
    });
  };
}

function routerUsageFor(
  options: StatusToolsOptions,
  wallets: WalletStore,
): StatusDeps["agents"]["routerUsage"] {
  const readUsage = options.routerClientUsage ?? routerUsage;
  return async (account, signal) =>
    await readUsage(
      {
        secrets: options.secrets,
        wallets,
        wallet: account,
        fetchImpl: options.fetchImpl,
      },
      signal,
    );
}

function linkStatusFor(
  options: Pick<StatusToolsOptions, "secrets" | "fetchImpl" | "now">,
  wallets: WalletStore,
  expectedLink?: AgentLink,
): StatusDeps["agents"]["linkStatus"] {
  return async (account, signal) => {
    const link = expectedLink ?? wallets.entry(account)?.link;
    if (link === undefined) return "unknown";
    try {
      if (
        !options.secrets.available ||
        !(await options.secrets.has(agentSecretAccounts(account).tokens))
      ) {
        return "unknown";
      }

      return await withAgentCredentialLock(wallets, `wallet:${account}`, async () => {
        await wallets.reload();
        const currentLink = wallets.entry(account)?.link;
        if (signal?.aborted || currentLink === undefined || !sameLink(currentLink, link))
          return "unknown";
        const response = await agentFetch(
          {
            secrets: options.secrets,
            wallets,
            wallet: account,
            fetchImpl: options.fetchImpl,
            ...(options.now === undefined ? {} : { now: () => options.now!().getTime() }),
          },
          `${link.apiBase.replace(/\/+$/u, "")}/api/agents/self`,
          { method: "GET", signal },
        );
        const body = await response
          .clone()
          .json()
          .catch(() => undefined);
        if (response.status === 200) {
          return isPaused(body) ? "paused" : "active";
        }
        if (response.status === 401 || isNotLinked(body)) return "revoked";
        return "unknown";
      });
    } catch (error) {
      return error instanceof AgentLinkError && error.code === "not_linked" ? "revoked" : "unknown";
    }
  };
}

function sameLink(left: AgentLink, right: AgentLink): boolean {
  return (
    left.apiBase === right.apiBase &&
    left.clientId === right.clientId &&
    left.owner === right.owner &&
    left.label === right.label &&
    left.linkedAt === right.linkedAt &&
    left.routerBaseUrl === right.routerBaseUrl &&
    left.scopes.length === right.scopes.length &&
    left.scopes.every((scope, index) => scope === right.scopes[index])
  );
}

function isPaused(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    (("status" in value && value.status === "paused") ||
      ("paused" in value && value.paused === true))
  );
}

function isNotLinked(value: unknown): boolean {
  return (
    typeof value === "object" && value !== null && "error" in value && value.error === "not_linked"
  );
}

function withDeadlineSignal(fetchImpl: typeof fetch, deadline?: AbortSignal): typeof fetch {
  if (deadline === undefined) return fetchImpl;
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const requestSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const signal =
      requestSignal === undefined || requestSignal === deadline
        ? deadline
        : AbortSignal.any([requestSignal, deadline]);
    return await fetchImpl(input, { ...init, signal });
  }) as typeof fetch;
}

function toolResult(
  value: StatusReport | WalletStatus | { accounts: StatusReport["accounts"] },
): StatusToolResult {
  return {
    structuredContent: value,
    content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
  };
}

export function noStoreResult(): StatusToolResult {
  return {
    isError: true,
    content: [{ type: "text", text: NO_STORE_MESSAGE }],
  };
}
