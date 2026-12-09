import { createInterface } from "node:readline/promises";

import {
  formatUsdc,
  getNetworkDefinition,
  getVapiPaths,
  loadConfig,
  resolveRegistryUrl,
  spendCapsForWallet,
  swarmParentResolver,
  sweepAboveCeiling,
  usdToAtomic,
  type AgentProfile,
  type RunBudget,
} from "@vapi-network/core";
import { routerChat } from "@vapi-network/core/router-client";
import {
  createAgentRunDeps,
  type AgentEvent,
  type RunAgentDeps,
  type RunAgentResult,
} from "@vapi-network/mcp";

import { UsageError } from "../../args.js";
import { commandFetch, type CliDependencies, type CliIo } from "../../cli-context.js";
import { getSecretStore, targetWallet, unlockTarget } from "../../wallet-session.js";
import { redactDetachedRunValue } from "./run-redaction.js";

const SETTLEMENT_HASH = /^0x[0-9a-fA-F]{64}$/u;

/** Redact all strings, then restore only public EVM settlement references. */
export function redactAgentRunResult(
  executed: RunAgentResult,
  environment: NodeJS.ProcessEnv,
): RunAgentResult {
  const result = redactDetachedRunValue(executed, environment);
  for (const [index, refill] of (executed.refills ?? []).entries()) {
    const transaction = refill.receipt.transaction;
    const redacted = result.refills?.[index];
    if (redacted !== undefined && transaction !== undefined && SETTLEMENT_HASH.test(transaction)) {
      redacted.receipt.transaction = transaction;
    }
  }
  return result;
}

/**
 * Prints each refill's receipt, transaction and warnings. When `io` redacts its lines, pass the
 * plain output as `settlementHashIo`: a transaction that is a settlement hash is printed there.
 */
export function printAgentRefills(
  result: RunAgentResult,
  io: CliIo,
  settlementHashIo: CliIo = io,
): void {
  for (const refill of result.refills ?? []) {
    io.stderr(`Receipt: ${refill.receipt.id}`);
    const transaction = refill.receipt.transaction;
    if (transaction !== undefined) {
      const output = SETTLEMENT_HASH.test(transaction) ? settlementHashIo : io;
      output.stderr(`Transaction: ${transaction}`);
    }
    for (const warning of refill.warnings ?? []) io.stderr(warning.message);
  }
}

export async function buildAgentRunDeps(input: {
  profile: AgentProfile;
  runId: string;
  budget?: RunBudget;
  allowanceExpiresAt?: Date;
  runMeta?: { swarm?: string; member?: string; parentRunId?: string };
  approvals: "tty" | "decline";
  onEvent?: (event: AgentEvent) => void;
  json: boolean;
  io: CliIo;
  dependencies: CliDependencies;
}): Promise<RunAgentDeps> {
  const { profile, runId, budget, runMeta, approvals, json, io, dependencies } = input;
  const paths = getVapiPaths();
  const target = await targetWallet(explicitWallet(profile.wallet), dependencies);
  const { account } = await unlockTarget(target, dependencies);
  const config = await loadConfig(paths.config, process.env, { notice: io.stderr });
  const spendCaps = await spendCapsForWallet(target.store, target.name);
  const tty = dependencies.interactive ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const searchQueries: string[] = [];
  const listingNames = new Map<string, string>();
  const chatRequest = dependencies.router?.routerChat ?? routerChat;
  const chat = async (request: Parameters<typeof routerChat>[1]) => {
    const result = await chatRequest(
      {
        ...routerDependencies(target, dependencies, config),
        refill: {
          account,
          config,
          caps: async () => {
            await target.store.reload();
            return await spendCapsForWallet(target.store, target.name);
          },
          paths: { ledgerPath: paths.ledger, receiptsPath: paths.receipts },
          run: { id: runId, ...(runMeta ?? {}) },
          ...(budget === undefined ? {} : { runBudget: budget }),
          ...(dependencies.now === undefined ? {} : { now: dependencies.now }),
          ...(input.allowanceExpiresAt === undefined
            ? {}
            : { allowanceExpiresAt: input.allowanceExpiresAt }),
        },
      },
      request,
    );
    for (const call of result.toolCalls) {
      if (call.name !== "call_search") continue;
      const query = searchQuery(call.arguments);
      if (query !== undefined) searchQueries.push(query);
    }
    return result;
  };
  const approve: RunAgentDeps["approve"] = async ({ ref, priceUsd, reason }) => {
    if (approvals === "decline" || !tty) return false;
    const answer = await visibleLine(
      `Pay ${usd(priceUsd)} to ${ref}? ${reason} [y/N] `,
      dependencies,
    );
    return answer === "y" || answer === "yes";
  };
  const eventOutput = json ? io.stderr : io.stdout;
  const onEvent =
    input.onEvent ??
    ((event: AgentEvent): void => {
      const message = formatEvent(event, searchQueries, listingNames);
      if (message !== undefined) eventOutput(message);
    });
  const makeDeps = dependencies.agent?.createAgentRunDeps ?? createAgentRunDeps;
  const runDependencies = makeDeps({
    profile,
    config,
    home: paths.directory,
    account,
    wallet: target.name,
    spendCaps,
    currentSpendCaps: async () => {
      await target.store.reload();
      return await spendCapsForWallet(target.store, target.name);
    },
    chat,
    approve,
    onEvent,
    tty,
    runId,
    ...(budget === undefined ? {} : { budget }),
    ...(dependencies.now === undefined ? {} : { now: dependencies.now }),
    ...(input.allowanceExpiresAt === undefined
      ? {}
      : { allowanceExpiresAt: input.allowanceExpiresAt }),
    ...(runMeta === undefined ? {} : { runMeta }),
    ...(dependencies.fetchImpl === undefined ? {} : { fetchImpl: dependencies.fetchImpl }),
    ledgerPath: paths.ledger,
    receiptsPath: paths.receipts,
    ceilingSweep: {
      account: target.name,
      auditHome: target.store.home,
      run: async (signal) =>
        await (dependencies.ceiling?.sweepAboveCeiling ?? sweepAboveCeiling)({
          store: target.store,
          secrets: getSecretStore(dependencies),
          apiBase:
            target.entry.link?.apiBase ?? resolveRegistryUrl(dependencies.env ?? process.env),
          account: target.name,
          config,
          signal,
          resolveParent: swarmParentResolver(target.store.home),
          ...(dependencies.fetchImpl === undefined ? {} : { fetchImpl: dependencies.fetchImpl }),
          ...(dependencies.ceiling?.balanceReader === undefined
            ? {}
            : { balanceReader: dependencies.ceiling.balanceReader }),
          ...(dependencies.ceiling?.fetchSiblingsImpl === undefined
            ? {}
            : { fetchSiblingsImpl: dependencies.ceiling.fetchSiblingsImpl }),
          ...(dependencies.ceiling?.transfer === undefined
            ? {}
            : { transfer: dependencies.ceiling.transfer }),
          unlock: async () => account,
          ...(dependencies.ceiling?.timeoutMs === undefined
            ? {}
            : { timeoutMs: dependencies.ceiling.timeoutMs }),
        }),
    },
  });
  const search = runDependencies.search;
  runDependencies.search = async (query) => {
    const rows = await search(query);
    for (const row of rows) listingNames.set(row.ref, row.name);
    return rows;
  };
  return runDependencies;
}

function routerDependencies(
  target: Awaited<ReturnType<typeof targetWallet>>,
  dependencies: CliDependencies,
  config: Awaited<ReturnType<typeof loadConfig>>,
) {
  return {
    secrets: getSecretStore(dependencies),
    wallets: target.store,
    wallet: target.name,
    fetchImpl: commandFetch(dependencies, config),
  };
}

function formatEvent(
  event: AgentEvent,
  searchQueries: string[],
  listingNames: ReadonlyMap<string, string>,
): string | undefined {
  if (event.type === "tool" && event.name === "call_search") {
    const query = searchQueries.shift();
    return query === undefined ? "→ search" : `→ search ${JSON.stringify(query)}`;
  }
  if (event.type === "paid") {
    let network = event.network;
    try {
      network = getNetworkDefinition(event.network).name;
    } catch {
      // Unknown networks remain identifiable by their CAIP-2 id.
    }
    return `✓ paid ${usd(event.amountUsd)} on ${network} to ${listingNames.get(event.ref) ?? event.ref}`;
  }
  if (event.type === "declined") return `✗ declined ${event.ref}: ${event.reason}`;
  return undefined;
}

function searchQuery(argumentsJson: string): string | undefined {
  try {
    const value = JSON.parse(argumentsJson) as { query?: unknown };
    return typeof value.query === "string" ? value.query : undefined;
  } catch {
    return undefined;
  }
}

export async function visibleLine(prompt: string, dependencies: CliDependencies): Promise<string> {
  if (dependencies.prompts?.line)
    return (await dependencies.prompts.line(prompt)).trim().toLowerCase();
  const reader = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return (await reader.question(prompt)).trim().toLowerCase();
  } finally {
    reader.close();
  }
}

export function explicitWallet(name: string): { one(option: string): string | undefined } {
  return { one: (option) => (option === "--wallet" ? name : undefined) };
}

export function usdOption(
  value: string,
  option: string,
  toleratePerDaySuffix = false,
): { text: string; number: number; atomic: string } {
  const text = toleratePerDaySuffix ? value.replace(/\/day$/u, "") : value;
  if (text.length === 0 || (!toleratePerDaySuffix && value.endsWith("/day"))) {
    throw new UsageError(`${option} must be a US dollar amount such as 0.25 or 10.`);
  }
  try {
    const atomic = usdToAtomic(text).toString();
    if (BigInt(atomic) < 0n) throw new Error("negative");
    const number = Number(atomic) / 1_000_000;
    if (!Number.isSafeInteger(Number(atomic))) throw new Error("too large");
    return { text, number, atomic };
  } catch {
    throw new UsageError(`${option} must be a US dollar amount such as 0.25 or 10.`);
  }
}

export function positiveUsdOption(
  value: string,
  option: string,
): { text: string; number: number; atomic: string } {
  try {
    const parsed = usdOption(value, option);
    if (BigInt(parsed.atomic) <= 0n) throw new Error("not positive");
    return parsed;
  } catch {
    throw new UsageError(
      `${option} must be a positive US dollar amount with at most 6 decimals, such as 0.25 or 10.`,
    );
  }
}

/** Exact USDC amount: $0.005 stays $0.005 instead of rounding to $0.01. */
export function usd(value: number, minimumDecimals = 0): string {
  const [whole, fraction = ""] = formatUsdc(BigInt(Math.round(value * 1_000_000))).split(".");
  const decimals = fraction.padEnd(minimumDecimals, "0");
  return `$${whole}${decimals === "" ? "" : `.${decimals}`}`;
}
