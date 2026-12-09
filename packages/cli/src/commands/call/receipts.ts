import {
  aggregateStats,
  createPublicFetch,
  explorerTransactionUrl,
  filterReceiptsByRange,
  getVapiPaths,
  readReceipts,
  readSearchEvents,
  receiptsToCsv,
} from "@vapi-network/core";

import {
  ACCOUNT_OPTION,
  UsageError,
  WALLET_OPTION,
  optionalNonNegativeInteger,
  parseArguments,
  parseStatsRange,
} from "../../args.js";
import { output, readConfig, type CliDependencies, type CliIo } from "../../cli-context.js";
import { registryBaseUrl } from "../../registry.js";
import {
  openWalletStore,
  outputForWallet,
  selectWallet,
  walletHeader,
  type WalletTarget,
} from "../../wallet-session.js";

const ALL_WALLETS_OPTION = "--all-wallets";

/**
 * The wallet a ledger view is filtered by, or `undefined` for all of them.
 * A home that has no wallet yet — receipts copied in, or a fresh checkout —
 * reads every row rather than failing, but an explicit `--account` still must
 * name a wallet that exists.
 */
async function ledgerWallet(
  parsed: { one(name: string): string | undefined; has(name: string): boolean },
  dependencies: CliDependencies,
): Promise<WalletTarget | undefined> {
  if (parsed.has(ALL_WALLETS_OPTION)) {
    if (parsed.one(WALLET_OPTION) !== undefined) {
      throw new UsageError(`${ACCOUNT_OPTION} and ${ALL_WALLETS_OPTION} cannot be used together.`);
    }
    return undefined;
  }
  const store = await openWalletStore(dependencies);
  if (parsed.one(WALLET_OPTION) === undefined && store.names().length === 0) return undefined;
  return await selectWallet(store, parsed, dependencies);
}

export async function receiptsCommand(
  argv: string[],
  json: boolean,
  io: CliIo,
  dependencies: CliDependencies,
): Promise<void> {
  if (argv[0] === "export") {
    await receiptsExportCommand(argv.slice(1), io, dependencies);
    return;
  }
  const parsed = parseArguments(argv, {
    valueOptions: new Set(["--limit", WALLET_OPTION]),
    booleanOptions: new Set([ALL_WALLETS_OPTION]),
    maximumPositionals: 0,
  });
  const limit = optionalNonNegativeInteger(parsed.one("--limit"), "--limit");
  const target = await ledgerWallet(parsed, dependencies);
  const receipts = await readReceipts(getVapiPaths().receipts, {
    ...(limit === undefined ? {} : { limit }),
    ...(target === undefined ? {} : { wallet: target.name }),
  });
  const human = receipts.length === 0 ? "No receipts." : receipts.map(formatReceipt).join("\n");
  if (target === undefined) {
    output(io, json, receipts, human);
    return;
  }
  if (json) {
    io.stdout(JSON.stringify({ wallet: target.name, receipts }));
    return;
  }
  io.stdout(walletHeader(target));
  io.stdout(human);
}

async function receiptsExportCommand(
  argv: string[],
  io: CliIo,
  dependencies: CliDependencies,
): Promise<void> {
  const parsed = parseArguments(argv, {
    valueOptions: new Set(["--format", "--range", WALLET_OPTION]),
    booleanOptions: new Set([ALL_WALLETS_OPTION]),
    maximumPositionals: 0,
  });
  const format = parsed.one("--format");
  if (format !== "json" && format !== "csv") {
    throw new UsageError("--format must be json or csv.");
  }
  const rangeValue = parsed.one("--range");
  const range = rangeValue === undefined ? undefined : parseStatsRange(rangeValue);
  const target = await ledgerWallet(parsed, dependencies);
  const allReceipts = await readReceipts(getVapiPaths().receipts, {
    ...(target === undefined ? {} : { wallet: target.name }),
  });
  const receipts = range ? filterReceiptsByRange(allReceipts, range) : allReceipts;
  io.stdout(format === "json" ? JSON.stringify(receipts) : receiptsToCsv(receipts));
}

export async function statsCommand(
  argv: string[],
  json: boolean,
  io: CliIo,
  dependencies: CliDependencies,
): Promise<void> {
  const parsed = parseArguments(argv, {
    valueOptions: new Set(["--range", WALLET_OPTION]),
    booleanOptions: new Set([ALL_WALLETS_OPTION]),
    maximumPositionals: 0,
  });
  const range = parseStatsRange(parsed.one("--range") ?? "24h");
  const paths = getVapiPaths();
  const target = await ledgerWallet(parsed, dependencies);
  const stats = aggregateStats({
    receipts: await readReceipts(paths.receipts, {
      ...(target === undefined ? {} : { wallet: target.name }),
    }),
    searches: await readSearchEvents(paths.searches),
    range,
  });
  const network = await fetchNetworkStats(dependencies);
  if (target === undefined) {
    output(io, json, { ...stats, network }, formatStats(stats, network));
    return;
  }
  outputForWallet(io, json, target, { ...stats, network }, formatStats(stats, network));
}

const NETWORK_STATS_REQUEST_TIMEOUT_MS = 3_000;
const DECIMAL_STATS_VALUE = /^\d+(\.\d{1,6})?$/u;

type RoutedThroughVapiStats = {
  usd24h: string;
  usd30d: string;
  txCount: number;
};

type NetworkStats = {
  routedThroughVapi: RoutedThroughVapiStats;
};

async function fetchNetworkStats(dependencies: CliDependencies): Promise<NetworkStats | null> {
  try {
    const paths = getVapiPaths();
    const config = await readConfig(paths.config, { stdout: () => {}, stderr: () => {} });
    const baseUrl = registryBaseUrl(config);
    const url = new URL("api/call/stats", baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`);
    url.searchParams.set("range", "30d");
    const fetchImpl =
      dependencies.fetchImpl ??
      createPublicFetch({ allowPrivateNetwork: config.allowPrivateNetwork ?? false });
    const signal = AbortSignal.timeout(NETWORK_STATS_REQUEST_TIMEOUT_MS);
    const request = (async (): Promise<NetworkStats | null> => {
      const response = await fetchImpl(url, { signal });
      if (!response.ok) return null;
      const body: unknown = await response.json();
      if (body === null || typeof body !== "object" || Array.isArray(body)) return null;
      const routed = (body as { routedThroughVapi?: unknown }).routedThroughVapi;
      if (routed === null || typeof routed !== "object" || Array.isArray(routed)) return null;
      const values = routed as {
        usd24h?: unknown;
        usd30d?: unknown;
        txCount?: unknown;
      };
      if (
        typeof values.usd24h !== "string" ||
        !DECIMAL_STATS_VALUE.test(values.usd24h) ||
        typeof values.usd30d !== "string" ||
        !DECIMAL_STATS_VALUE.test(values.usd30d) ||
        typeof values.txCount !== "number" ||
        !Number.isSafeInteger(values.txCount) ||
        values.txCount < 0
      ) {
        return null;
      }
      return {
        routedThroughVapi: {
          usd24h: values.usd24h,
          usd30d: values.usd30d,
          txCount: values.txCount,
        },
      };
    })();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const timedOut = new Promise<null>((resolve) => {
        timeout = setTimeout(() => resolve(null), NETWORK_STATS_REQUEST_TIMEOUT_MS);
      });
      return await Promise.race([request, timedOut]);
    } finally {
      if (timeout !== undefined) clearTimeout(timeout);
    }
  } catch {
    return null;
  }
}

function formatReceipt(receipt: Awaited<ReturnType<typeof readReceipts>>[number]): string {
  const status =
    receipt.settlement?.outcome ?? (receipt.error ? "error" : (receipt.status ?? "recorded"));
  const explorerUrl =
    receipt.settlement?.explorerUrl ??
    (receipt.quote?.network && receipt.settlement?.transaction
      ? explorerTransactionUrl(receipt.quote.network, receipt.settlement.transaction)
      : undefined);
  return `${receipt.timestamp}\t${status}\t${receipt.method ?? "GET"} ${receipt.resourceUrl}${explorerUrl ? ` (${explorerUrl})` : ""}`;
}

function formatStats(
  stats: ReturnType<typeof aggregateStats>,
  network: NetworkStats | null = null,
): string {
  const lines = [
    `Metrics (${stats.range}, generated ${stats.generatedAt})`,
    "TOTALS\tVALUE",
    `Spend (USD)\t${stats.totals.spendUsd}`,
    `Calls\t${stats.totals.calls}`,
    `Unique APIs\t${stats.totals.uniqueApis}`,
    `Policy declines\t${stats.totals.policyDeclines}`,
    "",
    "OUTCOME\tCOUNT\tRATE",
    ...Object.entries(stats.outcomes).map(
      ([outcome, value]) => `${outcome}\t${value.count}\t${formatRate(value.rate)}`,
    ),
    "",
    "LATENCY\tP50 MS\tP95 MS",
    `total\t${formatLatency(stats.latency.total.p50Ms)}\t${formatLatency(stats.latency.total.p95Ms)}`,
    ...Object.entries(stats.latency.phases).map(
      ([phase, value]) => `${phase}\t${formatLatency(value.p50Ms)}\t${formatLatency(value.p95Ms)}`,
    ),
    "",
    "TOP BY SPEND\tUSD\tCALLS",
    ...stats.topServices.bySpend.map(
      (service) => `${service.name}\t${service.spendUsd}\t${service.calls}`,
    ),
    "",
    "TOP BY CALLS\tCALLS\tUSD",
    ...stats.topServices.byCalls.map(
      (service) => `${service.name}\t${service.calls}\t${service.spendUsd}`,
    ),
    "",
    "SEARCH\tVALUE",
    `Count\t${stats.search.count}`,
    `Zero-result rate\t${formatRate(stats.search.zeroResultRate)}`,
    "SOURCE\tSEARCHES\tP95 MS",
    ...Object.entries(stats.search.sources).map(
      ([source, value]) => `${source}\t${value.count}\t${formatLatency(value.p95Ms)}`,
    ),
    ...(network === null
      ? []
      : [
          "",
          "NETWORK (all vAPI clients)\tVALUE",
          `Routed through vAPI (24h, USD)\t${network.routedThroughVapi.usd24h}`,
          `Routed through vAPI (30d, USD)\t${network.routedThroughVapi.usd30d}`,
          `Routed through vAPI (30d, tx)\t${network.routedThroughVapi.txCount}`,
        ]),
  ];
  return lines.join("\n");
}

function formatRate(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

function formatLatency(value: number | null): string {
  return value === null ? "—" : String(value);
}
