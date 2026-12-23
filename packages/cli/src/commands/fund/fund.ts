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
import { formatEther, getAddress, isAddress } from "viem";

import {
  ACCOUNT_OPTION,
  UsageError,
  WALLET_OPTION,
  optionalUsdAmount,
  parseArguments,
} from "../../args.js";
import { readConfig, type CliDependencies, type CliIo } from "../../cli-context.js";
import { personAtTerminal } from "../../person-gate.js";
import { openInBrowser } from "../../platform.js";
import {
  openWalletStore,
  outputForWallet,
  targetWallet,
  unlockTarget,
  type WalletTarget,
} from "../../wallet-session.js";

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
  const explicitDestination = parsed.positionals[0];
  const person = explicitDestination === undefined ? undefined : personAtTerminal(dependencies);

  function resolveDestination({ name, entry }: WalletTarget) {
    const linkedOwner = entry.link?.owner;
    const ownerDestination =
      explicitDestination === undefined ||
      (linkedOwner !== undefined &&
        isAddress(linkedOwner, { strict: false }) &&
        isAddress(explicitDestination, { strict: false }) &&
        getAddress(linkedOwner) === getAddress(explicitDestination))
        ? linkedOwner
        : undefined;
    const destination = ownerDestination ?? explicitDestination;
    if (destination === undefined) {
      throw new UsageError(
        `Usage: vapi sweep [<address>] [--network <caip2>]\nNo address was provided and wallet ${name} is not linked. Run vapi login first.`,
      );
    }
    if (ownerDestination === undefined && person?.allowed === false) {
      const retryArgs =
        parsed.one(WALLET_OPTION) === undefined ? [...argv, ACCOUNT_OPTION, name] : argv;
      const command = ["vapi", "sweep", ...retryArgs.map(shellQuote)].join(" ");
      const ownerHint =
        linkedOwner === undefined
          ? ""
          : "\nRun vapi sweep without an address to return the balance to your owner's wallet from any session.";
      throw new UsageError(
        `Sweeping to a destination other than the linked owner is a decision for a person. No money moved. ${person.reason}\nRun it yourself in a terminal: ${command}${ownerHint}`,
      );
    }
    return { destination, ownerDestination };
  }

  // Opening a legacy home can unlock the vault for migration. Defer that work
  // while checking whether the destination is allowed in this session.
  const selected = await targetWallet(
    parsed,
    dependencies,
    undefined,
    person?.allowed === false ? { migrate: false } : undefined,
  );
  resolveDestination(selected);
  const store =
    person?.allowed === false
      ? await openWalletStore(dependencies, selected.store.home)
      : selected.store;
  const paths = getVapiPaths();
  const config = await readConfig(paths.config, io);
  if (requestedNetwork && !isNetworkConfigured(config.networks, requestedNetwork)) {
    throw new Error(`Network ${requestedNetwork} is not configured.`);
  }
  await withAccountMovementLock(store.home, selected.name, undefined, async () => {
    await store.reload();
    const current = store.resolve({ name: selected.name });
    const address = await store.readAddress(current.name);
    if (
      current.entry.createdAt !== selected.entry.createdAt ||
      (selected.address !== undefined && address?.toLowerCase() !== selected.address.toLowerCase())
    ) {
      throw new UsageError(`Account ${selected.name} changed before the sweep. No money moved.`);
    }
    const target = { ...current, store, ...(address === undefined ? {} : { address }) };
    const { destination, ownerDestination } = resolveDestination(target);
    const [unfinished] = await listUnfinishedMovements({
      home: store.home,
      from: target.name,
    });
    if (unfinished !== undefined) {
      throw new Error(
        `Account ${target.name} has unfinished movement ${unfinished.id}. Resume it with vapi accounts distribute --resume ${unfinished.id} before sweeping.`,
      );
    }
    if (store.ceilingSweepPending(target.name) !== undefined) {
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

function shellQuote(value: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/u.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;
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
