import {
  MARKETPLACE_EXECUTION_METHODS,
  checkReceiptSettlement,
  createPublicFetch,
  drainCeilingSweeps,
  formatListingFee,
  getVapiPaths,
  isMirroredHit,
  readReceipts,
  receiptWallet,
  spendCapsForWallet,
  swarmParentResolver,
  sweepAboveCeiling,
  type ListingConformance,
  type ListingHealth,
  type ListingLiveness,
  type ListingVerification,
  type MarketplaceDiscoveryPage,
  type VapiConfig,
} from "@vapi-network/core";
import { agentLinkWarning } from "@vapi-network/core/agent-link";
import {
  callInspect,
  callPay,
  callSearch,
  createCallPort,
  runAction,
  type ActionContext,
  type CallPort,
  type CallToolInput,
  type InspectToolInput,
  type MarketplaceSearchInput,
} from "@vapi-network/mcp";

import {
  RESUME_OPTION,
  UsageError,
  WALLET_OPTION,
  aliasedOption,
  isHttpUrl,
  optionalBoundedInteger,
  optionalPositiveInteger,
  parseArguments,
  parseJson,
  requiredPositional,
} from "../../args.js";
import { output, readConfig, type CliDependencies, type CliIo } from "../../cli-context.js";
import { registryBaseUrl } from "../../registry.js";
import {
  getSecretStore,
  outputForWallet,
  targetWallet,
  unlockTarget,
} from "../../wallet-session.js";
import { formatIdentityLines } from "../login/index.js";
import { checkX402, formatCheckReport } from "./check.js";

/** The one trust switch `vapi search` exposes; see `searchCommand`. */
const INCLUDE_UNVERIFIED_OPTION = "--include-unverified";
const INCLUDE_OUTAGE_OPTION = "--include-outage";

export async function searchCommand(
  argv: string[],
  json: boolean,
  io: CliIo,
  dependencies: CliDependencies,
): Promise<void> {
  const parsed = parseArguments(argv, {
    valueOptions: new Set(["--kind", "--network", "--limit", "--cursor"]),
    booleanOptions: new Set([INCLUDE_UNVERIFIED_OPTION, INCLUDE_OUTAGE_OPTION]),
    repeatableOptions: new Set(["--kind"]),
    maximumPositionals: 1,
  });
  const limit = optionalPositiveInteger(parsed.one("--limit"), "--limit");
  const config = await readConfig(getVapiPaths().config, io);
  const input: MarketplaceSearchInput = {
    ...(parsed.positionals[0] ? { query: parsed.positionals[0] } : {}),
    ...(parsed.many("--kind").length > 0
      ? { kinds: parsed.many("--kind") as Array<"api" | "service_offer" | "open_request"> }
      : {}),
    ...(parsed.one("--network") ? { network: parsed.one("--network") } : {}),
    ...(limit === undefined ? {} : { limit }),
    ...(parsed.one("--cursor") ? { cursor: parsed.one("--cursor") } : {}),
    // Only the opt-in travels: `false` is the registry default.
    ...(parsed.has(INCLUDE_UNVERIFIED_OPTION) ? { includeUnverified: true } : {}),
    ...(parsed.has(INCLUDE_OUTAGE_OPTION) ? { includeOutage: true } : {}),
  };
  const call = createCallPort({
    config,
    fetchImpl: dependencies.fetchImpl,
    searchesPath: getVapiPaths().searches,
    notice: io.stderr,
    resolvePayment: unavailableCliPayment,
  });
  const page = await runAction(
    callSearch,
    actionInputOrFallback(callSearch, input, {}),
    cliActionContext(config, pinSearchInput(call, input), dependencies),
  );
  output(io, json, page, formatSearch(page));
}

export async function inspectCommand(
  argv: string[],
  json: boolean,
  io: CliIo,
  dependencies: CliDependencies,
): Promise<void> {
  const parsed = parseArguments(argv, {
    valueOptions: new Set(["--endpoint"]),
    maximumPositionals: 1,
  });
  const id = requiredPositional(
    parsed.positionals[0],
    "<id>",
    "Usage: vapi inspect <id> [--endpoint <name>]",
  );
  const config = await readConfig(getVapiPaths().config, io);
  const input: InspectToolInput = {
    id,
    ...(parsed.one("--endpoint") ? { endpoint: parsed.one("--endpoint") } : {}),
  };
  const call = createCallPort({
    config,
    fetchImpl: dependencies.fetchImpl,
    resolvePayment: unavailableCliPayment,
  });
  const result = await runAction(
    callInspect,
    actionInputOrFallback(callInspect, input, { id }),
    cliActionContext(config, pinInspectInput(call, input), dependencies),
  );
  output(io, json, result, formatInspect(result));
}

const PAY_USAGE =
  "Usage: vapi pay <id-or-url> [--method <method>] [--endpoint <name>] [--body <json>] [--content-type <type>] [--network <caip2>] [--expected-pay-to <address>] [--max <amount>] [--timeout <seconds>] [--account <name>] [--json]";

export async function payCommand(
  argv: string[],
  json: boolean,
  io: CliIo,
  dependencies: CliDependencies,
): Promise<void> {
  if (argv.includes(RESUME_OPTION)) {
    await payResumeCommand(argv, json, io, dependencies);
    return;
  }
  const parsed = parseArguments(argv, {
    valueOptions: new Set([
      "--method",
      "--endpoint",
      "--body",
      "--content-type",
      "--network",
      "--expected-pay-to",
      "--max",
      "--max-price-usd",
      "--timeout",
      WALLET_OPTION,
    ]),
    maximumPositionals: 1,
  });
  const target = requiredPositional(parsed.positionals[0], "<id-or-url>", PAY_USAGE);
  const timeoutSeconds = optionalBoundedInteger(parsed.one("--timeout"), "--timeout", 1, 300);
  const paths = getVapiPaths();
  const config = await readConfig(paths.config, io);
  const wallet = await targetWallet(parsed, dependencies);
  const spendCaps = await spendCapsForWallet(wallet.store, wallet.name);
  const { account } = await unlockTarget(wallet, dependencies);
  const bodyText = parsed.one("--body");
  const maxPriceUsd = aliasedOption(parsed, "--max", "--max-price-usd");
  const input: CallToolInput = {
    ...(isHttpUrl(target) ? { url: target } : { id: target }),
    ...(parsed.one("--method") ? { method: parsed.one("--method") } : {}),
    ...(parsed.one("--endpoint") ? { endpoint: parsed.one("--endpoint") } : {}),
    ...(bodyText === undefined ? {} : { body: parseJson(bodyText, "--body") }),
    ...(parsed.one("--content-type") ? { contentType: parsed.one("--content-type") } : {}),
    ...(parsed.one("--network") ? { network: parsed.one("--network") } : {}),
    ...(parsed.one("--expected-pay-to") ? { expectedPayTo: parsed.one("--expected-pay-to") } : {}),
    ...(maxPriceUsd ? { maxPriceUsd } : {}),
    ...(timeoutSeconds === undefined ? {} : { timeoutSeconds }),
  };
  const call = createCallPort({
    config,
    fetchImpl: dependencies.fetchImpl,
    resolvePayment: async () => ({
      account,
      wallet: wallet.name,
      spendCaps,
      linkCheck: async () =>
        await agentLinkWarning({
          secrets: getSecretStore(dependencies),
          wallets: wallet.store,
          wallet: wallet.name,
          ...(dependencies.fetchImpl === undefined ? {} : { fetchImpl: dependencies.fetchImpl }),
        }),
      ledgerPath: paths.ledger,
      receiptsPath: paths.receipts,
      fetchImpl:
        dependencies.fetchImpl ??
        createPublicFetch({ allowPrivateNetwork: config.allowPrivateNetwork ?? false }),
      ceilingSweep: {
        account: wallet.name,
        auditHome: wallet.store.home,
        run: async (signal) =>
          await (dependencies.ceiling?.sweepAboveCeiling ?? sweepAboveCeiling)({
            store: wallet.store,
            secrets: getSecretStore(dependencies),
            apiBase: wallet.entry.link?.apiBase ?? registryBaseUrl(config),
            account: wallet.name,
            config,
            signal,
            resolveParent: swarmParentResolver(wallet.store.home),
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
    }),
  });
  const actionInput = actionInputOrFallback(
    callPay,
    input,
    isHttpUrl(target) ? { url: target } : { id: target },
  );
  const { wallet: _resolvedWallet, ...result } = await runAction(
    callPay,
    actionInput,
    cliActionContext(config, pinPayInput(call, input), dependencies),
  );
  void _resolvedWallet;
  const { hints: _hints, ...humanResult } = result;
  void _hints;
  // stderr keeps --json stdout clean; the warning is also in the JSON result.
  for (const warning of result.warnings ?? []) io.stderr(warning.message);
  outputForWallet(
    io,
    json,
    wallet,
    result as unknown as Record<string, unknown>,
    [...verificationNotice(result.verification), JSON.stringify(humanResult, null, 2)].join("\n"),
  );
  await (dependencies.ceiling?.drainCeilingSweeps ?? drainCeilingSweeps)(10_000).catch(
    () => undefined,
  );
}

/**
 * The CLI historically lets the call implementation validate its raw input.
 * Keep that exact error surface while still routing execution and policy
 * through the shared register: runAction parses a harmless fallback when its
 * MCP schema is stricter, while this one-command port forwards the original.
 */
function actionInputOrFallback<I>(
  action: { input: { safeParse(input: unknown): { success: boolean } } },
  input: I,
  fallback: I,
): I {
  return action.input.safeParse(input).success ? input : fallback;
}

function cliActionContext(
  config: VapiConfig,
  call: CallPort,
  dependencies: CliDependencies,
): ActionContext {
  return {
    config,
    ...(dependencies.fetchImpl === undefined ? {} : { fetch: dependencies.fetchImpl }),
    clock: () => new Date(),
    call,
    caller: { surface: "cli" },
  };
}

function pinSearchInput(call: CallPort, input: MarketplaceSearchInput): CallPort {
  return { ...call, search: async () => await call.search(input) };
}

function pinInspectInput(call: CallPort, input: InspectToolInput): CallPort {
  return { ...call, inspect: async () => await call.inspect(input) };
}

function pinPayInput(call: CallPort, input: CallToolInput): CallPort {
  return { ...call, pay: async () => await call.pay(input) };
}

async function unavailableCliPayment(): Promise<never> {
  throw new Error("Payment is unavailable for this CLI action.");
}

const CHECK_USAGE = "Usage: vapi check <url> [--method <method>]";

/**
 * A local x402 conformance doctor for a provider's own API. Returns the exit
 * code itself: a failed rule is a `1` with the whole report, not a thrown error.
 */
export async function checkCommand(
  argv: string[],
  json: boolean,
  io: CliIo,
  dependencies: CliDependencies,
): Promise<number> {
  const parsed = parseArguments(argv, {
    valueOptions: new Set(["--method"]),
    maximumPositionals: 1,
  });
  const url = requiredPositional(parsed.positionals[0], "<url>", CHECK_USAGE);
  if (!isHttpUrl(url)) throw new UsageError(`vapi check takes an http(s) URL. ${CHECK_USAGE}`);
  const method = (parsed.one("--method") ?? "GET").trim().toUpperCase();
  if (!(MARKETPLACE_EXECUTION_METHODS as readonly string[]).includes(method)) {
    throw new UsageError(`--method must be one of ${MARKETPLACE_EXECUTION_METHODS.join(", ")}.`);
  }
  const config = await readConfig(getVapiPaths().config, io);
  const fetchImpl =
    dependencies.fetchImpl ??
    createPublicFetch({ allowPrivateNetwork: config.allowPrivateNetwork ?? false });
  let report: Awaited<ReturnType<typeof checkX402>>;
  try {
    report = await checkX402(new URL(url), { method, fetchImpl });
  } catch (error) {
    throw new Error(
      `Could not reach ${url}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  output(io, json, report, formatCheckReport(report));
  return report.summary.fail > 0 ? 1 : 0;
}

const SETTLEMENT_STATE_WORDS = {
  settled:
    "Settled: the authorization was used on-chain, so the payment went through (or the payer cancelled it, which this client never does). Do not pay again.",
  expired:
    "Expired: the authorization was never used and can no longer settle. Paying again is safe.",
  pending: "Pending: the authorization is unused but can still settle.",
} as const;

/**
 * `vapi pay --resume <receipt-id>`: after a paid call lost its response, asks
 * the chain whether the signed authorization settled before anyone pays again.
 * It reads only — no wallet is unlocked, nothing is signed or paid.
 */
async function payResumeCommand(
  argv: string[],
  json: boolean,
  io: CliIo,
  dependencies: CliDependencies,
): Promise<void> {
  const parsed = parseArguments(argv, {
    valueOptions: new Set([RESUME_OPTION]),
    maximumPositionals: 0,
  });
  const id = parsed.one(RESUME_OPTION)!;
  const paths = getVapiPaths();
  const receipt = (await readReceipts(paths.receipts)).find((candidate) => candidate.id === id);
  if (receipt === undefined) {
    throw new Error(
      `No receipt ${JSON.stringify(id)} in ${paths.receipts}. vapi receipts lists them.`,
    );
  }
  const config = await readConfig(paths.config, io);
  const check = await checkReceiptSettlement(receipt, config, {
    ...(dependencies.fetchImpl ? { fetchImpl: dependencies.fetchImpl } : {}),
  });
  const validBeforeAt = new Date(Number(check.validBefore) * 1_000).toISOString();
  const message =
    check.state === "pending"
      ? `${SETTLEMENT_STATE_WORDS.pending} Wait until ${validBeforeAt}, then run vapi pay --resume ${id} again; paying now could pay twice.`
      : SETTLEMENT_STATE_WORDS[check.state];
  outputForWallet(
    io,
    json,
    { name: receiptWallet(receipt) },
    {
      receipt: id,
      resourceUrl: receipt.resourceUrl,
      ...(receipt.paymentId ? { paymentId: receipt.paymentId } : {}),
      ...check,
      validBeforeAt,
      message,
    },
    [
      `Receipt: ${id} — ${receipt.method ?? "call"} ${receipt.resourceUrl}`,
      ...(receipt.paymentId ? [`Payment id: ${receipt.paymentId}`] : []),
      `Authorization: nonce ${check.nonce} from ${check.authorizer}, USDC ${check.token} on ${check.network}, valid before ${validBeforeAt}`,
      message,
    ].join("\n"),
  );
}

/**
 * The short word for how far a listing got through vAPI review. A mirrored
 * external row is called `external` rather than `unverified`: vAPI reviewed
 * nothing it merely mirrored, and saying "unverified" would read as a verdict
 * on a catalog vAPI never claimed to judge.
 */
export function verificationTag(listing: {
  verification?: ListingVerification;
  external?: boolean;
}): "verified" | "requested" | "unverified" | "external" {
  if (listing.external) return "external";
  if (listing.verification === "verified") return "verified";
  return listing.verification === "requested" ? "requested" : "unverified";
}

/**
 * One block per listing. The group tag is the shortest honest answer to "whose
 * API is this", the verification tag is how far vAPI reviewed it, and the fee
 * label includes the percentage computed from the registry's basis points.
 * A group that already says `external` is not repeated by the verification tag.
 */
function formatSearch(page: MarketplaceDiscoveryPage): string {
  if (page.items.length === 0) return "No listings found.";
  return page.items
    .map((item) => {
      const tags = [
        ...(item.group ? [item.group] : []),
        verificationTag({ verification: item.verification, external: isMirroredHit(item) }),
      ];
      const prefix = [...new Set(tags)].map((tag) => `[${tag}] `).join("");
      const health =
        item.kind === "api" && item.health
          ? `${item.health.state}${
              item.health.latencyP50Ms === null ? "" : ` ${Math.round(item.health.latencyP50Ms)}ms`
            }`
          : "-";
      return [
        `${item.ref}\t${item.kind}\t${health}\t${prefix}${item.card.title}`,
        `  ${item.card.summary}`,
        ...(item.fee ? [`  Fee: ${formatListingFee(item.fee)}`] : []),
        ...(item.kind === "api" && item.alternatives
          ? [
              `  Alternatives: ${item.alternatives
                .map((alternative) => `${alternative.ref} (${alternative.reason})`)
                .join(", ")}`,
            ]
          : []),
      ].join("\n");
    })
    .join("\n");
}

/**
 * `inspect` answers with the whole record, so the disclosures a human decides
 * on — how far vAPI reviewed this listing, what network fee is already inside
 * the price, and how the listing has behaved lately — are said in words above
 * it. Liveness, conformance, and identity are said only when the registry sent them.
 */
function formatInspect(result: Awaited<ReturnType<typeof callInspect.run>>): string {
  const { hints: _hints, ...humanResult } = result;
  void _hints;
  return [
    `Verification: ${verificationTag({
      verification: result.verification,
      external: result.group === "external",
    })}`,
    ...(result.fee ? [`Fee: ${formatListingFee(result.fee)}`] : []),
    ...(result.health ? [formatHealth(result.health)] : []),
    ...(result.exampleRequest ? [`Example request: ${JSON.stringify(result.exampleRequest)}`] : []),
    ...(result.liveness ? [formatLiveness(result.liveness)] : []),
    ...(result.conformance ? [formatConformance(result.conformance)] : []),
    ...(result.identity ? formatIdentityLines(result.identity) : []),
    JSON.stringify(humanResult, null, 2),
  ].join("\n");
}

function formatHealth(health: ListingHealth): string {
  return [
    `Health: ${health.state}`,
    ...(health.uptime7d === null
      ? [`(${health.checks7d} checks)`]
      : [`${(health.uptime7d * 100).toFixed(1)}% up over 7 days (${health.checks7d} checks)`]),
    ...(health.latencyP50Ms === null ? [] : [`p50 ${Math.round(health.latencyP50Ms)} ms`]),
    ...(health.latencyP95Ms === null ? [] : [`p95 ${Math.round(health.latencyP95Ms)} ms`]),
  ].join(" · ");
}

function formatLiveness(liveness: ListingLiveness): string {
  const checks = `${liveness.checks7d} check${liveness.checks7d === 1 ? "" : "s"}`;
  return [
    `Liveness: ${(liveness.uptime7d * 100).toFixed(1)}% up over 7 days (${checks})`,
    ...(liveness.latencyP50Ms === null ? [] : [`p50 ${Math.round(liveness.latencyP50Ms)} ms`]),
    ...(liveness.latencyP95Ms === null ? [] : [`p95 ${Math.round(liveness.latencyP95Ms)} ms`]),
  ].join(" · ");
}

const OFFER_TRANSPORT_WORDS = {
  body: "offer in the JSON body",
  header: "offer in the PAYMENT-REQUIRED header only",
  both: "offer in header and body",
} as const;

function formatConformance(conformance: ListingConformance): string {
  return [
    `Conformance: ${
      conformance.declaredVersion === null
        ? "no x402 version declared"
        : `x402 v${conformance.declaredVersion}`
    }, ${conformance.versionConformant ? "conformant" : "not conformant"}, ${
      OFFER_TRANSPORT_WORDS[conformance.offerTransport]
    }`,
    ...(conformance.issues.length === 0 ? [] : [`issues: ${conformance.issues.join(", ")}`]),
  ].join(" · ");
}

/**
 * One line, above the result, when the listing that was just paid is not
 * vAPI-verified. It never blocks and never prompts: the payment has already
 * happened, and the point is that the next one is an informed choice.
 */
export function verificationNotice(verification: ListingVerification | undefined): string[] {
  if (verification === undefined || verification === "verified") return [];
  const state =
    verification === "requested"
      ? "requested — vAPI review is pending"
      : "unverified — vAPI has not reviewed this listing";
  return [`Verification: ${state}. Check its request contract and its price with vapi inspect.`];
}
