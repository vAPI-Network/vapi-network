import {
  ONRAMP_FALLBACK_INSTRUCTIONS,
  ONRAMP_NETWORK,
  SweepGasError,
  explorerTransactionUrl,
  formatUsdc,
  fundingPageUrl,
  getArcGasHeadroomAtomic,
  getNetworkDefinition,
  getVapiPaths,
  isNetworkConfigured,
  listUnfinishedMovements,
  resolveRegistryUrl,
  supportsNativeEthSweep,
  sweepBack,
  sweepNativeEth,
  usesUsdcGas,
  withAccountMovementLock,
} from "@vapi-network/core";
import { getWallet } from "@vapi-network/mcp";
import { formatEther } from "viem";

import { UsageError, WALLET_OPTION, optionalUsdAmount, parseArguments } from "../../args.js";
import { readConfig, type CliDependencies, type CliIo } from "../../cli-context.js";
import { openInBrowser } from "../../platform.js";
import { outputForWallet, targetWallet, unlockTarget } from "../../wallet-session.js";

/**
 * Hand out the hosted funding page. No registry call: the page itself mints the
 * card session when the human clicks, so this works offline and the link never
 * expires in a scrollback.
 */
export async function fundCommand(
  argv: string[],
  json: boolean,
  io: CliIo,
  dependencies: CliDependencies,
): Promise<void> {
  const parsed = parseArguments(argv, {
    valueOptions: new Set(["--amount", WALLET_OPTION]),
    maximumPositionals: 0,
  });
  const amount = optionalUsdAmount(parsed.one("--amount"), "--amount");
  const target = await targetWallet(parsed, dependencies);
  const { account } = await unlockTarget(target, dependencies);
  const url = fundingPageUrl(
    resolveRegistryUrl(),
    account.address,
    amount === undefined ? {} : { amount },
  );
  const opened = Boolean(process.stdout.isTTY) && openInBrowser(url);
  const result = { address: account.address, network: ONRAMP_NETWORK, url };
  outputForWallet(io, json, target, result, formatFund(result.address, url, opened));
}

export async function balanceCommand(
  argv: string[],
  json: boolean,
  io: CliIo,
  dependencies: CliDependencies,
): Promise<void> {
  const parsed = parseArguments(argv, {
    valueOptions: new Set([WALLET_OPTION]),
    maximumPositionals: 0,
  });
  const paths = getVapiPaths();
  const config = await readConfig(paths.config, io);
  const target = await targetWallet(parsed, dependencies);
  const { account } = await unlockTarget(target, dependencies);
  const wallet = await getWallet(account, config, dependencies);
  outputForWallet(io, json, target, wallet, formatWallet(wallet));
}

export async function sweepCommand(
  argv: string[],
  json: boolean,
  io: CliIo,
  dependencies: CliDependencies,
): Promise<void> {
  const parsed = parseArguments(argv, {
    valueOptions: new Set(["--asset", "--network", WALLET_OPTION]),
    maximumPositionals: 1,
  });
  const asset = parsed.one("--asset") ?? "usdc";
  if (asset !== "usdc" && asset !== "eth") {
    throw new UsageError(
      "Usage: vapi sweep [<address>] [--asset usdc|eth] [--network <caip2>]\n--asset must be usdc or eth.",
    );
  }
  const requestedNetwork = parsed.one("--network");
  const target = await targetWallet(parsed, dependencies);
  const explicitDestination = parsed.positionals[0];
  const ownerDestination = explicitDestination === undefined ? target.entry.link?.owner : undefined;
  const destination = explicitDestination ?? ownerDestination;
  if (destination === undefined) {
    throw new UsageError(
      `Usage: vapi sweep [<address>] [--network <caip2>]\nNo address was provided and wallet ${target.name} is not linked. Run vapi login first.`,
    );
  }
  const paths = getVapiPaths();
  const config = await readConfig(paths.config, io);
  if (requestedNetwork && !isNetworkConfigured(config.networks, requestedNetwork)) {
    throw new Error(`Network ${requestedNetwork} is not configured.`);
  }
  await withAccountMovementLock(target.store.home, target.name, undefined, async () => {
    await target.store.reload();
    const [unfinished] = await listUnfinishedMovements({
      home: target.store.home,
      from: target.name,
    });
    if (unfinished !== undefined) {
      throw new Error(
        `Account ${target.name} has unfinished movement ${unfinished.id}. Resume it with vapi accounts distribute --resume ${unfinished.id} before sweeping.`,
      );
    }
    if (target.store.ceilingSweepPending(target.name) !== undefined) {
      throw new Error(
        `Account ${target.name} has an unresolved automatic ceiling sweep. Run vapi status to reconcile it before sweeping.`,
      );
    }
    const { account } = await unlockTarget(target, dependencies);
    const results: Array<
      | { network: string; status: "swept"; amountAtomic: string; transaction: string }
      | { network: string; status: "error"; error: string }
    > = [];
    const errors: unknown[] = [];
    const gasErrors: SweepGasError[] = [];
    const networks = requestedNetwork
      ? [requestedNetwork]
      : Object.keys(config.networks).filter(
          (network) => asset === "usdc" || supportsNativeEthSweep(network),
        );
    for (const network of networks) {
      try {
        const sweep =
          asset === "eth"
            ? (dependencies.sweepNativeEth ?? sweepNativeEth)
            : (dependencies.sweepBack ?? sweepBack);
        const result = await sweep({
          account,
          config,
          network,
          destination,
          ...(dependencies.fetchImpl ? { fetchImpl: dependencies.fetchImpl } : {}),
        });
        results.push({ ...result, status: "swept" });
      } catch (error) {
        if (requestedNetwork) throw error;
        errors.push(error);
        if (error instanceof SweepGasError) gasErrors.push(error);
        results.push({
          network,
          status: "error",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (!results.some((result) => result.status === "swept")) {
      if (asset === "eth") {
        if (errors.length) throw errors[0];
        throw new Error("No configured network had a sweepable ETH balance.");
      }
      if (gasErrors[0]) throw gasErrors[0];
      throw new Error("No configured network had a sweepable USDC balance.");
    }
    outputForWallet(
      io,
      json,
      target,
      {
        results: asset === "eth" ? results.map((result) => ({ ...result, asset: "eth" })) : results,
      },
      asset === "eth"
        ? formatEthSweepResults(results, destination)
        : formatSweepResults(results, ownerDestination),
    );
  });
}

function formatWallet(wallet: Awaited<ReturnType<typeof getWallet>>): string {
  return [`Address: ${wallet.address}`, ...formatBalanceLines(wallet)].join("\n");
}

function formatBalanceLines(wallet: Awaited<ReturnType<typeof getWallet>>): string[] {
  return wallet.balances.map((entry) => {
    const network = `${entry.name} (${entry.network})`;
    if (entry.error) return `${network}: unavailable — ${entry.error}`;
    const usdc = `${entry.usdc} USDC (${entry.usdcAtomic} atomic)`;
    if (entry.gasSymbol === null) return `${network}: ${usdc}`;
    const gas = usesUsdcGas(entry.network)
      ? `gas paid in ${entry.gasSymbol}`
      : entry.gas === null
        ? `${entry.gasSymbol} balance could not be read`
        : `${entry.gas} ${entry.gasSymbol} (${entry.gasAtomic} atomic)`;
    return `${network}: ${usdc}, ${gas}`;
  });
}

function formatFund(address: string, url: string, opened: boolean): string {
  return [
    `Address: ${address}`,
    `Fund: ${url}`,
    ...(opened ? ["Opened in your default browser."] : []),
    "The page takes a card via Coinbase (needs a Coinbase account; US guest checkout), a transfer from MetaMask/Coinbase Wallet/WalletConnect, or a bridge from another chain. vAPI never holds your funds.",
    ONRAMP_FALLBACK_INSTRUCTIONS,
  ].join("\n");
}

function formatEthSweepResults(
  results: Parameters<typeof formatSweepResults>[0],
  destination: string,
): string {
  return results
    .map((result) => {
      const name = getNetworkDefinition(result.network).name;
      if (result.status === "error") return `${name}: ${result.error}`;
      const [whole, fraction] = formatEther(BigInt(result.amountAtomic)).split(".");
      const decimals = fraction?.slice(0, 8).replace(/0+$/, "");
      const amount = decimals ? `${whole}.${decimals}` : whole;
      const url = explorerTransactionUrl(result.network, result.transaction);
      return `${name}: sent ${amount} ETH to ${destination} in ${result.transaction}${url ? ` (${url})` : ""}`;
    })
    .join("\n");
}

function formatSweepResults(
  results: Array<
    | { network: string; status: "swept"; amountAtomic: string; transaction: string }
    | { network: string; status: "error"; error: string }
  >,
  ownerDestination?: string,
): string {
  return results
    .map((result) => {
      const name = getNetworkDefinition(result.network).name;
      if (result.status === "error") return `${name}: ${result.error}`;
      const retained = usesUsdcGas(result.network)
        ? ` (retained ${formatUsdc(getArcGasHeadroomAtomic())} USDC for gas)`
        : "";
      const explorerUrl = explorerTransactionUrl(result.network, result.transaction);
      const transaction = explorerUrl
        ? `${result.transaction} (${explorerUrl})`
        : result.transaction;
      const destination =
        ownerDestination === undefined ? "" : ` to your owner wallet ${ownerDestination}`;
      return `${name}: swept ${formatUsdc(BigInt(result.amountAtomic))} USDC${destination} in ${transaction}${retained}`;
    })
    .join("\n");
}
