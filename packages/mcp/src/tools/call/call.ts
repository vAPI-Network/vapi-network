import { randomUUID } from "node:crypto";

import {
  readBoundedBytes,
  discardBody,
  MARKETPLACE_EXECUTION_METHODS,
  VAPI_CLIENT_VERSION,
  appendReceipt,
  areSamePaymentNetwork,
  assertPublicUrl,
  completeX402Payment,
  createPublicFetch,
  isDiscoveryCatalogError,
  formatUsdc,
  explorerTransactionUrl,
  getVapiPaths,
  isNetworkConfigured,
  isSolanaAddress,
  isSolanaNetwork,
  isSupportedPaymentNetwork,
  marketplaceExecutionMethodSchema,
  marketplaceHitSchema,
  type ListingVerification,
  type LookupFn,
  type MarketplaceExecutionMethod,
  type MarketplaceHit,
  type PaymentWarning,
  type Receipt,
  type RunBudget,
  type RunRef,
  type CeilingSweepHook,
  type SpendCaps,
  type VapiPaymentAccount,
  type VapiConfig,
  type WalletName,
  SpendCapExceededError,
  X402Error,
  X402PaymentError,
} from "@vapi-network/core";

import { classifySettlement } from "../../x402.js";
import { buildSIWxProof, parseSIWxResponse } from "../../siwx.js";
import { findMarketplaceApiByRef, resolveServiceListing } from "./search.js";

export type CallToolInput = {
  id?: string;
  url?: string;
  method?: string;
  endpoint?: string;
  body?: unknown;
  maxPriceUsd?: number | string;
  network?: string;
  expectedPayTo?: string;
  contentType?: string;
  timeoutSeconds?: number;
};

export type PossibleSettlement = {
  network: string;
  asset: string;
  amountAtomic: string;
  payTo: string;
  payer: string;
  paymentId?: string;
  authorizationNonce?: string;
  authorizationExpiresAt?: string;
  receipt: unknown | null;
};

export type PaymentRejection = {
  httpStatus: number;
  receipt: unknown;
};

export type ConfirmedSettlement = {
  httpStatus: number;
  receipt: unknown;
};

export class VapiCallError extends Error {
  readonly name = "VapiCallError";
  readonly paymentRejection?: PaymentRejection;
  readonly confirmedSettlement?: ConfirmedSettlement;

  constructor(
    public readonly code:
      | "insufficient_usdc"
      | "invalid_request"
      | "unsupported_network"
      | "unsupported_payment"
      | "payment_rejected"
      | "receipt_write_failed"
      | "response_unreadable"
      | "settlement_unknown",
    message: string,
    public readonly possibleSettlement?: PossibleSettlement,
    options?: ErrorOptions & {
      paymentRejection?: PaymentRejection;
      confirmedSettlement?: ConfirmedSettlement;
    },
  ) {
    super(message, options);
    this.paymentRejection = options?.paymentRejection;
    this.confirmedSettlement = options?.confirmedSettlement;
  }
}

const SOLANA_PAYMENTS_UNSUPPORTED_MESSAGE =
  "Solana payments are not supported in this version of vAPI yet; they arrive in a later release.";

function isSolanaCaip2(network: string): boolean {
  return network.startsWith("solana:");
}

/**
 * The Solana network a listing pays on: its endpoint's payment network, or —
 * when the endpoint carries none, as for mirrored rows resolved through the
 * services API — the service's declared networks when every one is Solana.
 */
export function listingPaymentNetwork(
  endpointNetwork: string | undefined,
  serviceNetworks: readonly string[] | undefined,
): string | undefined {
  if (endpointNetwork !== undefined) return endpointNetwork;
  return serviceNetworks?.length && serviceNetworks.every(isSolanaCaip2)
    ? serviceNetworks[0]
    : undefined;
}

/** Refuse listing payments before any request, reservation, or signing. */
export function assertSupportedListingNetwork(network: string | undefined): void {
  if (network !== undefined && isSolanaCaip2(network)) {
    throw new VapiCallError(
      "unsupported_network",
      `${SOLANA_PAYMENTS_UNSUPPORTED_MESSAGE} This listing pays on ${network}.`,
    );
  }
}

/** A selector cannot make a service payable when all its endpoints use Solana. */
export function assertSupportedListingResolution(error: unknown): void {
  if (
    isDiscoveryCatalogError(error) &&
    error.code === "ambiguous_default" &&
    error.paymentNetworks?.length &&
    error.paymentNetworks.every(isSolanaCaip2)
  ) {
    assertSupportedListingNetwork(error.paymentNetworks[0]);
  }
}

/**
 * An account without a Solana signer (every vault account in this version)
 * cannot pay a Solana quote, so quote selection must never pick one: picking it
 * would reserve spend before the signer check refuses it.
 */
function payableConfig(config: VapiConfig, account: CallServiceArgs["account"]): VapiConfig {
  if (account.solana !== undefined) return config;
  const networks = Object.fromEntries(
    Object.entries(config.networks).filter(([network]) => !isSolanaCaip2(network)),
  );
  return { ...config, networks };
}

const MAX_RESPONSE_BYTES = 1_048_576;
const BODY_HEADER_NAMES = [
  "content-encoding",
  "content-language",
  "content-length",
  "content-location",
  "content-type",
] as const;

type ResolvedCallEndpoint = {
  name?: string;
  url: string;
  method: string;
  /** The tier of the listing behind this endpoint; absent for a raw URL call. */
  verification?: ListingVerification;
  registered: boolean;
  resolvedListing: boolean;
  requiresExplicitMethod?: boolean;
  requestContentType?: string;
  requestSchema?: unknown;
  payment?: {
    network: string;
    payTo?: string;
  };
  /** The service's declared networks, for a registered listing. */
  serviceNetworks?: readonly string[];
};

export type CallToolResult = {
  status: number;
  body: unknown;
  /** The final resource URL after guarded redirects, present when a payment settled. */
  resourceUrl?: string;
  /**
   * How far the paid listing got through vAPI review. Absent when there was no
   * listing to disclose — a call made against an explicit URL.
   */
  verification?: ListingVerification;
  outcome?: "signed_in";
  payment: null | {
    network: string;
    amountAtomic: string;
    amountUsd: string;
    asset: string;
    payTo: string;
    settlement: unknown | null;
    proof: string | null;
  };
  expectedRequest?: {
    contentType?: string;
    schema?: unknown;
  };
  /** Set by the call port, never by the Call itself: agent_not_linked when the payer's link is gone. */
  warnings?: PaymentWarning[];
};

export type CallServiceArgs = {
  input: CallToolInput;
  marketplaceHit?: MarketplaceHit;
  account: VapiPaymentAccount;
  config: VapiConfig;
  fetchImpl?: typeof fetch;
  lookup?: LookupFn;
  ledgerPath?: string;
  receiptsPath?: string;
  /** The wallet that pays, so its ledger row and its receipts stay its own. */
  wallet?: WalletName;
  /** The caps of that wallet. Without it, the machine-wide config caps apply. */
  spendCaps?: SpendCaps;
  now?: Date;
  allowanceExpiresAt?: Date;
  nowMs?: () => number;
  timeoutMs?: number;
  runBudget?: RunBudget;
  run?: RunRef;
  /** Best-effort account ceiling enforcement after decisive settlement. */
  ceilingSweep?: CeilingSweepHook | false;
};

type CallExecution = {
  result: CallToolResult;
  resourceUrl: string;
  method: string;
};

type CallTrace = {
  /** The id of the one receipt this call writes, known before any message names it. */
  readonly receiptId: string;
  readonly startedAt: Date;
  readonly startedMs: number;
  readonly nowMs: () => number;
  readonly phases: NonNullable<Receipt["phases"]> & {
    discoverMs?: number;
    quoteMs?: number;
    signMs?: number;
    requestMs?: number;
    settleMs?: number;
  };
  source: string;
  listingName?: string;
  providerHost?: string;
  resourceUrl?: string;
  method?: string;
  quote?: NonNullable<Receipt["quote"]>;
  payer?: string;
  paymentId?: string;
  authorization?: NonNullable<Receipt["authorization"]>;
  settlement?: NonNullable<Receipt["settlement"]>;
  status?: number;
  capsApplied: boolean;
  identityNetwork?: string;
  retry: number;
};

export async function callService(args: CallServiceArgs): Promise<CallToolResult> {
  validateTimeoutSeconds(args.input.timeoutSeconds);
  const trace = createCallTrace(args);
  let execution: CallExecution;
  try {
    execution = await executeCallService(args, trace);
  } catch (error) {
    // Receipt errors must never hide the primary call/settlement error.
    if (!(
      error instanceof VapiCallError &&
      (error.code === "unsupported_network" || error.code === "unsupported_payment")
    )) {
      await recordCallError(args, error, trace).catch(() => undefined);
    }
    throw error;
  }
  try {
    await recordCallReceipt(args, execution, trace);
  } catch (error) {
    const settlement = execution.result.payment?.settlement;
    const confirmedSettlement =
      classifySettlement(settlement) === "succeeded"
        ? { httpStatus: execution.result.status, receipt: settlement }
        : undefined;
    throw new VapiCallError(
      "receipt_write_failed",
      "The API call completed, but its local receipt could not be written. Do not retry automatically.",
      undefined,
      {
        cause: error,
        ...(confirmedSettlement ? { confirmedSettlement } : {}),
      },
    );
  }
  return execution.result;
}

async function executeCallService(args: CallServiceArgs, trace: CallTrace): Promise<CallExecution> {
  const { input, account, config } = args;
  if ((!input.id && !input.url) || (input.id && input.url)) {
    throw new Error("call requires exactly one of id or url.");
  }
  if (input.endpoint && !input.id) {
    throw new Error("call endpoint can only be used together with a marketplace API id.");
  }
  const requestedMethod =
    input.method === undefined ? undefined : normalizeCallMethod(input.method);
  if (input.method !== undefined && !requestedMethod) {
    throw new Error(`call method must be one of ${MARKETPLACE_EXECUTION_METHODS.join(", ")}.`);
  }
  const fetchImpl =
    args.fetchImpl ??
    createPublicFetch({
      allowPrivateNetwork: config.allowPrivateNetwork ?? false,
      lookup: args.lookup,
    });
  const marketplaceHit =
    args.marketplaceHit === undefined ? undefined : marketplaceHitSchema.parse(args.marketplaceHit);
  let endpoint: ResolvedCallEndpoint | null = null;
  if (input.id) {
    const discoverStarted = trace.nowMs();
    try {
      endpoint = await resolveCallEndpoint(
        input.id,
        input.endpoint,
        marketplaceHit,
        config,
        fetchImpl,
      );
    } catch (error) {
      assertSupportedListingResolution(error);
      throw error;
    } finally {
      trace.phases.discoverMs = elapsed(trace, discoverStarted);
    }
  }
  assertSupportedListingNetwork(
    listingPaymentNetwork(endpoint?.payment?.network, endpoint?.serviceNetworks),
  );
  const requestedNetwork = normalizeRequiredNetwork(input.network);
  const listingNetwork = endpoint?.payment?.network;
  if (
    requestedNetwork &&
    listingNetwork &&
    !areSamePaymentNetwork(requestedNetwork, listingNetwork)
  ) {
    throw new Error(
      `The registered endpoint requires ${listingNetwork}; the requested network was ${requestedNetwork}.`,
    );
  }
  const requiredNetwork = validateRequiredNetwork(
    listingNetwork ?? requestedNetwork,
    config.networks,
  );
  const inputExpectedPayTo = validateExpectedPayTo(
    input.expectedPayTo,
    listingNetwork ?? requestedNetwork,
  );
  if (
    endpoint?.payment?.payTo &&
    inputExpectedPayTo &&
    endpoint.payment.payTo.toLowerCase() !== inputExpectedPayTo.toLowerCase()
  ) {
    throw new Error("The requested expected payee conflicts with the registered payout wallet.");
  }
  const expectedPayTo = endpoint?.payment?.payTo ?? inputExpectedPayTo;
  if (endpoint?.requiresExplicitMethod && !requestedMethod) {
    throw new Error(
      "Direct external-catalog APIs without a published method require an explicit method.",
    );
  }
  if (input.id && endpoint?.registered && requestedMethod && requestedMethod !== endpoint.method) {
    throw new Error(
      `The registered endpoint method is ${endpoint.method}; a conflicting method override is not allowed.`,
    );
  }
  const method = (
    endpoint?.registered ? endpoint.method : (requestedMethod ?? endpoint?.method ?? "POST")
  ).toUpperCase();
  trace.method = method;
  assertRequiredRequestKeys(endpoint, method, input.body);
  const endpointUrl = input.url ?? endpoint?.url;
  if (!endpointUrl) {
    throw new Error(`Resolved service endpoint ${JSON.stringify(input.id)} is missing a URL.`);
  }
  const url = new URL(endpointUrl);
  trace.resourceUrl = url.href;
  trace.providerHost = url.hostname;
  trace.listingName = endpoint?.name ?? marketplaceHit?.card.title ?? trace.listingName;
  assertSecureCallUrl(url, config.allowPrivateNetwork ?? false);
  await assertPublicUrl(url, {
    allowPrivateNetwork: config.allowPrivateNetwork ?? false,
    lookup: args.lookup,
    timeoutMs: Math.min(args.timeoutMs ?? 30_000, 5_000),
  });
  const headers = new Headers({ accept: "application/json" });
  const requestBody = serializeRequestBody(input.body, headers, method, url, input.contentType);
  const createRequest = (requestHeaders: Headers) =>
    new Request(url, {
      method,
      headers: requestHeaders,
      body: method === "GET" || method === "HEAD" ? undefined : requestBody,
    });
  const request = createRequest(headers);
  const probeTimeoutMs =
    input.timeoutSeconds === undefined
      ? (args.timeoutMs ?? 30_000)
      : Math.min(input.timeoutSeconds, 30) * 1_000;
  let requestTimeoutMs = probeTimeoutMs;

  const fetchWithGuardedRedirects = async (
    candidateRequest: Request,
    followRedirects = true,
  ): Promise<{
    response: Response;
    request: Request;
    finish: () => void;
    waitFor<T>(operation: Promise<T>, response: Response): Promise<T>;
  }> => {
    let currentRequest = candidateRequest;
    let followedRedirects = 0;

    while (true) {
      const attempt = await fetchAttempt(
        fetchImpl,
        new Request(currentRequest.clone(), { redirect: "manual" }),
        requestTimeoutMs,
      );
      const response = attempt.response;
      if (!isRedirectStatus(response.status)) {
        return { ...attempt, request: currentRequest };
      }
      if (!followRedirects) {
        return { ...attempt, request: currentRequest };
      }

      const location = response.headers.get("location");
      if (!location) {
        return { ...attempt, request: currentRequest };
      }
      discardBody(response);
      attempt.finish();
      if (followedRedirects >= 5) {
        throw new Error("call exceeded the maximum of 5 HTTP redirect hops.");
      }

      const redirectUrl = new URL(location, currentRequest.url);
      assertSecureCallUrl(redirectUrl, config.allowPrivateNetwork ?? false);
      await assertPublicUrl(redirectUrl, {
        allowPrivateNetwork: config.allowPrivateNetwork ?? false,
        lookup: args.lookup,
        timeoutMs: Math.min(args.timeoutMs ?? 30_000, 5_000),
      });

      const rewritesToGet =
        ((response.status === 301 || response.status === 302) &&
          currentRequest.method === "POST") ||
        (response.status === 303 &&
          currentRequest.method !== "GET" &&
          currentRequest.method !== "HEAD");
      const redirectMethod = rewritesToGet ? "GET" : currentRequest.method;
      const redirectHeaders = new Headers(currentRequest.headers);
      if (rewritesToGet) {
        for (const name of BODY_HEADER_NAMES) {
          redirectHeaders.delete(name);
        }
      }
      const redirectBody =
        rewritesToGet || currentRequest.body === null
          ? undefined
          : await currentRequest.clone().arrayBuffer();
      currentRequest = new Request(redirectUrl, {
        method: redirectMethod,
        headers: redirectHeaders,
        body: redirectBody,
      });
      followedRedirects += 1;
    }
  };

  const initialStarted = trace.nowMs();
  let initial: Awaited<ReturnType<typeof fetchWithGuardedRedirects>>;
  try {
    initial = await fetchWithGuardedRedirects(request.clone());
  } catch (error) {
    trace.phases.requestMs = elapsed(trace, initialStarted);
    throw error;
  }
  const initialResponse = initial.response;
  if (initialResponse.status !== 402) {
    try {
      const execution = {
        resourceUrl: initial.request.url,
        method: initial.request.method,
        result: {
          status: initialResponse.status,
          body: await initial.waitFor(readResponseBody(initialResponse), initialResponse),
          payment: null,
          ...verificationFor(endpoint),
          ...expectedRequestFor(endpoint, initialResponse.status),
        },
      };
      trace.resourceUrl = execution.resourceUrl;
      trace.method = execution.method;
      trace.status = execution.result.status;
      return execution;
    } finally {
      trace.phases.requestMs = elapsed(trace, initialStarted);
      initial.finish();
    }
  }

  let challengeAttempt = initial;
  let signInChallenge: Awaited<ReturnType<typeof parseSIWxResponse>>;
  try {
    signInChallenge = await initial.waitFor(
      parseSIWxResponse(
        initialResponse.clone(),
        config.networks,
        initial.request.url,
        requiredNetwork,
      ),
      initialResponse,
    );
  } catch (error) {
    discardBody(initialResponse);
    initial.finish();
    throw error;
  }
  if (signInChallenge) {
    if (new URL(initial.request.url).protocol !== "https:") {
      discardBody(initialResponse);
      initial.finish();
      throw new Error("vAPI will only send a signed SIWX proof to an HTTPS endpoint.");
    }
    const signStarted = trace.nowMs();
    let proof: Awaited<ReturnType<typeof buildSIWxProof>>;
    try {
      proof = await buildSIWxProof({
        signer: account,
        challenge: signInChallenge,
        responseUrl: initial.request.url,
      });
      trace.payer = account.address;
      trace.identityNetwork = signInChallenge.chain.chainId;
      trace.retry = 1;
    } finally {
      trace.phases.signMs = elapsed(trace, signStarted);
      discardBody(initialResponse);
      initial.finish();
    }

    const signedHeaders = new Headers(initial.request.headers);
    for (const [name, value] of Object.entries(proof.headers)) signedHeaders.set(name, value);
    const signedBody =
      initial.request.method === "GET" || initial.request.method === "HEAD"
        ? undefined
        : await initial.request.clone().arrayBuffer();
    const signedRequest = new Request(initial.request.url, {
      method: initial.request.method,
      headers: signedHeaders,
      body: signedBody,
    });
    const signedStarted = trace.nowMs();
    challengeAttempt = await fetchWithGuardedRedirects(signedRequest, false);
    const signedResponse = challengeAttempt.response;
    if (signedResponse.status !== 402) {
      try {
        const execution = {
          resourceUrl: challengeAttempt.request.url,
          method: challengeAttempt.request.method,
          result: {
            status: signedResponse.status,
            body: await challengeAttempt.waitFor(readResponseBody(signedResponse), signedResponse),
            payment: null,
            ...(signedResponse.ok ? { outcome: "signed_in" as const } : {}),
            ...verificationFor(endpoint),
            ...expectedRequestFor(endpoint, signedResponse.status),
          },
        };
        trace.resourceUrl = execution.resourceUrl;
        trace.method = execution.method;
        trace.status = execution.result.status;
        return execution;
      } finally {
        trace.phases.requestMs = elapsed(trace, signedStarted);
        challengeAttempt.finish();
      }
    }
  }

  let paidAttempt: Awaited<ReturnType<typeof fetchWithGuardedRedirects>> | undefined;
  let completed: Awaited<ReturnType<typeof completeX402Payment<unknown>>>;
  try {
    completed = await completeX402Payment({
      challenge: challengeAttempt,
      account,
      caps: args.spendCaps ?? config.spendCaps,
      config: payableConfig(config, account),
      send: async (paidRequest, quote) => {
        requestTimeoutMs = paidRequestTimeoutMs(
          input.timeoutSeconds,
          args.timeoutMs,
          quote.accepted.maxTimeoutSeconds,
        );
        paidAttempt = await fetchWithGuardedRedirects(paidRequest, false);
        return paidAttempt;
      },
      consumeResponse: async (response) => {
        if (!paidAttempt) throw new Error("The paid request did not produce a response attempt.");
        return await paidAttempt.waitFor(readResponseBody(response), response);
      },
      fetchImpl,
      ledgerPath: args.ledgerPath ?? getVapiPaths().ledger,
      wallet: args.wallet,
      maxPriceUsd: input.maxPriceUsd,
      requiredNetwork,
      expectedPayTo,
      now: args.now,
      ...(args.allowanceExpiresAt === undefined
        ? {}
        : { allowanceExpiresAt: args.allowanceExpiresAt }),
      nowMs: trace.nowMs,
      quoteStartedMs: initialStarted,
      trace,
      ...(args.runBudget === undefined ? {} : { runBudget: args.runBudget }),
      ...(args.ceilingSweep === undefined ? {} : { ceilingSweep: args.ceilingSweep }),
    });
  } catch (error) {
    throw mapX402PaymentError(error, args.receiptsPath === undefined ? undefined : trace.receiptId);
  }

  const execution = {
    resourceUrl: completed.request.url,
    method: completed.request.method,
    result: {
      status: completed.response.status,
      body: completed.body,
      resourceUrl: completed.request.url,
      payment: {
        network: completed.quote.accepted.network,
        amountAtomic: completed.quote.amountAtomic.toString(),
        amountUsd: formatUsdc(completed.quote.amountAtomic),
        asset: completed.quote.accepted.asset,
        payTo: completed.quote.accepted.payTo,
        settlement: settlementWithExplorer(completed.settlement, completed.quote.accepted.network),
        proof: completed.paymentProof,
      },
      ...verificationFor(endpoint),
      ...expectedRequestFor(endpoint, completed.response.status),
    },
  };
  trace.resourceUrl = execution.resourceUrl;
  trace.method = execution.method;
  return execution;
}

async function recordCallReceipt(
  args: CallServiceArgs,
  execution: CallExecution,
  trace: CallTrace,
): Promise<void> {
  if (!args.receiptsPath) return;
  const payment = execution.result.payment;
  const evidence = trace.settlement?.evidence;
  const transaction = trace.settlement?.transaction;
  const explorerUrl =
    transaction && payment ? explorerTransactionUrl(payment.network, transaction) : undefined;
  const settlementOutcome = payment
    ? (trace.settlement?.outcome ?? classifySettlement(payment.settlement))
    : undefined;
  const identityAsset = trace.identityNetwork
    ? args.config.networks[trace.identityNetwork]?.usdc
    : undefined;
  const receipt: Receipt = {
    id: trace.receiptId,
    timestamp: trace.startedAt.toISOString(),
    resourceUrl: execution.resourceUrl,
    method: execution.method,
    ...(args.run === undefined ? {} : { run: args.run }),
    ...receiptContext(args, trace, execution.resourceUrl),
    ...(payment
      ? {
          quote: {
            network: payment.network,
            asset: payment.asset,
            amountAtomic: payment.amountAtomic,
            payTo: payment.payTo,
          },
          payer: trace.payer ?? args.account.address,
          ...(trace.paymentId ? { paymentId: trace.paymentId } : {}),
          ...(trace.authorization ? { authorization: trace.authorization } : {}),
          settlement: {
            outcome: classifySettlement(evidence),
            ...(transaction ? { transaction } : {}),
            ...(explorerUrl ? { explorerUrl } : {}),
            ...(evidence === undefined ? {} : { evidence }),
          },
        }
      : execution.result.outcome === "signed_in" && trace.identityNetwork
        ? {
            quote: {
              network: trace.identityNetwork,
              ...(identityAsset ? { asset: identityAsset } : {}),
              amountAtomic: "0",
            },
            payer: args.account.address,
          }
        : {}),
    latencyMs: elapsed(trace, trace.startedMs),
    status: execution.result.status,
    outcome:
      execution.result.outcome === "signed_in"
        ? "signed_in"
        : payment
          ? settlementOutcome === "succeeded"
            ? "paid"
            : "settlement_unknown"
          : execution.result.status >= 400
            ? "failed_request"
            : "paid",
  };
  await appendReceipt(receipt, args.receiptsPath, walletTag(args));
}

/** The wallet name stamped on every receipt this call writes. */
function walletTag(args: CallServiceArgs): { wallet?: WalletName } {
  return args.wallet === undefined ? {} : { wallet: args.wallet };
}

async function recordCallError(
  args: CallServiceArgs,
  error: unknown,
  trace: CallTrace,
): Promise<void> {
  if (!args.receiptsPath) return;
  const resourceUrl = trace.resourceUrl ?? receiptResourceUrl(args.input, args.marketplaceHit);
  if (!resourceUrl) return;
  const message = error instanceof Error ? error.message : String(error);
  const code =
    error instanceof VapiCallError
      ? error.code
      : typeof error === "object" &&
          error !== null &&
          typeof Reflect.get(error, "code") === "string"
        ? (Reflect.get(error, "code") as string)
        : "call_failed";
  const outcome = errorOutcome(error, code);
  const settlement = errorSettlement(error, trace);
  await appendReceipt(
    {
      id: trace.receiptId,
      timestamp: trace.startedAt.toISOString(),
      resourceUrl,
      ...(args.run === undefined ? {} : { run: args.run }),
      ...(trace.method
        ? { method: trace.method }
        : args.input.method
          ? { method: args.input.method.toUpperCase() }
          : {}),
      ...receiptContext(args, trace, resourceUrl),
      ...(trace.quote ? { quote: trace.quote } : {}),
      ...(trace.payer && outcome !== "declined_policy" ? { payer: trace.payer } : {}),
      ...(trace.paymentId ? { paymentId: trace.paymentId } : {}),
      ...(trace.authorization ? { authorization: trace.authorization } : {}),
      ...(settlement ? { settlement } : {}),
      ...(trace.status === undefined ? {} : { status: trace.status }),
      latencyMs: elapsed(trace, trace.startedMs),
      error: { code, message },
      outcome,
    },
    args.receiptsPath,
    walletTag(args),
  );
}

function createCallTrace(args: CallServiceArgs): CallTrace {
  const nowMs = args.nowMs ?? (() => performance.now());
  const marketplace = args.marketplaceHit;
  return {
    receiptId: randomUUID(),
    startedAt: args.now ?? new Date(),
    startedMs: nowMs(),
    nowMs,
    phases: {},
    source: marketplace || args.input.id ? "vapi" : "direct",
    ...(marketplace?.card.title ? { listingName: marketplace.card.title } : {}),
    capsApplied: false,
    retry: 0,
  };
}

function receiptContext(args: CallServiceArgs, trace: CallTrace, resourceUrl: string) {
  let providerHost = trace.providerHost;
  if (!providerHost) {
    try {
      providerHost = new URL(resourceUrl).hostname;
    } catch {
      // Receipt validation will report an invalid resource URL separately.
    }
  }
  const maxPriceUsd = args.input.maxPriceUsd;
  return {
    source: trace.source,
    phases: { ...trace.phases },
    listing: {
      ...(trace.listingName ? { name: trace.listingName } : {}),
      ...(providerHost ? { providerHost } : {}),
      source: trace.source,
    },
    retry: trace.retry,
    policy: {
      ...(maxPriceUsd === undefined ? {} : { maxPriceUsd: String(maxPriceUsd) }),
      capsApplied: trace.capsApplied,
    },
    client: { name: "vapi-network" as const, version: VAPI_CLIENT_VERSION },
    ...(args.marketplaceHit
      ? { provenance: [{ source: trace.source, ref: args.marketplaceHit.ref }] }
      : {}),
  };
}

function errorOutcome(error: unknown, code: string): NonNullable<Receipt["outcome"]> {
  if (
    error instanceof SpendCapExceededError ||
    code === "max_price_exceeded" ||
    code.includes("cap_exceeded")
  ) {
    return "declined_policy";
  }
  if (error instanceof VapiCallError) {
    if (error.code === "payment_rejected") return "settlement_rejected";
    if (error.code === "settlement_unknown") return "settlement_unknown";
    if (error.code === "response_unreadable" && error.confirmedSettlement) return "paid";
  }
  return "failed_request";
}

function errorSettlement(
  error: unknown,
  trace: CallTrace,
): NonNullable<Receipt["settlement"]> | undefined {
  if (error instanceof VapiCallError) {
    if (error.paymentRejection) {
      return { outcome: "rejected", evidence: error.paymentRejection.receipt };
    }
    if (error.confirmedSettlement) {
      const evidence = error.confirmedSettlement.receipt;
      const explorerUrl = settlementExplorerUrl(trace.quote?.network, evidence);
      return {
        outcome: "succeeded",
        ...(settlementTransaction(evidence)
          ? { transaction: settlementTransaction(evidence) }
          : {}),
        ...(explorerUrl ? { explorerUrl } : {}),
        evidence,
      };
    }
    if (error.possibleSettlement) {
      const evidence = error.possibleSettlement.receipt;
      const explorerUrl = settlementExplorerUrl(trace.quote?.network, evidence);
      return {
        outcome: "unknown",
        ...(settlementTransaction(evidence)
          ? { transaction: settlementTransaction(evidence) }
          : {}),
        ...(explorerUrl ? { explorerUrl } : {}),
        ...(evidence === null ? {} : { evidence }),
      };
    }
  }
  return trace.settlement;
}

function elapsed(trace: CallTrace, started: number): number {
  return Math.max(0, trace.nowMs() - started);
}

function receiptResourceUrl(
  input: CallToolInput,
  marketplaceHit: MarketplaceHit | undefined,
): string | undefined {
  if (input.url) return input.url;
  if (marketplaceHit?.kind === "api" && marketplaceHit.provenance === "indexed") {
    return marketplaceHit.execution.url;
  }
  return undefined;
}

function settlementTransaction(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const transaction = Reflect.get(value, "transaction");
  return typeof transaction === "string" && transaction ? transaction : undefined;
}

function settlementWithExplorer(value: unknown, network: string): unknown {
  const explorerUrl = settlementExplorerUrl(network, value);
  if (
    explorerUrl === undefined ||
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value)
  ) {
    return value;
  }
  return { ...value, explorerUrl };
}

function settlementExplorerUrl(network: string | undefined, value: unknown): string | undefined {
  const transaction = settlementTransaction(value);
  return network === undefined || transaction === undefined
    ? undefined
    : explorerTransactionUrl(network, transaction);
}

function expectedRequestFor(
  endpoint: ResolvedCallEndpoint | null,
  status: number,
): Pick<CallToolResult, "expectedRequest"> {
  if (status < 400 || !endpoint?.resolvedListing) {
    return {};
  }
  return {
    expectedRequest: {
      ...(endpoint.requestContentType === undefined
        ? {}
        : { contentType: endpoint.requestContentType }),
      ...(endpoint.requestSchema === undefined ? {} : { schema: endpoint.requestSchema }),
    },
  };
}

async function resolveCallEndpoint(
  id: string,
  endpointName: string | undefined,
  marketplaceHit: MarketplaceHit | undefined,
  config: VapiConfig,
  fetchImpl: typeof fetch,
): Promise<ResolvedCallEndpoint> {
  if (!marketplaceHit) {
    try {
      return registeredEndpoint(await resolveServiceListing(id, config, fetchImpl, endpointName));
    } catch (error) {
      if (!isDiscoveryCatalogError(error) || error.code !== "service_not_found") {
        throw error;
      }
      const discovered = await findMarketplaceApiByRef(id, config, fetchImpl);
      if (!discovered) throw error;
      return await resolveCallEndpoint(id, endpointName, discovered, config, fetchImpl);
    }
  }
  if (marketplaceHit.ref !== id) {
    throw new Error("The supplied marketplace result does not match the requested call id.");
  }
  if (marketplaceHit.kind !== "api") {
    throw new Error(
      `vAPI only invokes API marketplace results; ${marketplaceHit.kind} is a web action.`,
    );
  }
  if (marketplaceHit.provenance === "indexed") {
    if (endpointName) {
      throw new Error("Direct external-catalog URLs do not expose named endpoint selectors.");
    }
    const publishedMethod = marketplaceHit.execution.method;
    return {
      url: marketplaceHit.execution.url,
      method: publishedMethod ?? "",
      verification: marketplaceHit.verification,
      registered: publishedMethod !== null,
      resolvedListing: false,
      requiresExplicitMethod: publishedMethod === null,
      payment: { network: marketplaceHit.execution.network },
    };
  }
  return registeredEndpoint(
    await resolveServiceListing(marketplaceHit.ref, config, fetchImpl, endpointName),
    marketplaceHit.verification,
  );
}

/**
 * A listing vAPI holds a record for. The tier travels with the endpoint so the
 * interfaces can disclose it on the result without a second round trip.
 */
function registeredEndpoint(
  listing: Awaited<ReturnType<typeof resolveServiceListing>>,
  verification?: ListingVerification,
): ResolvedCallEndpoint {
  const { payment, ...endpoint } = listing.endpoint;
  if (payment && (typeof payment.protocol === "string" || typeof payment.network !== "string")) {
    throw new VapiCallError(
      "unsupported_payment",
      `Payment protocol ${payment.protocol} is not supported. This client pays x402 exact USDC endpoints only.`,
    );
  }
  return {
    ...endpoint,
    ...(payment ? { payment: { network: payment.network, payTo: payment.payTo } } : {}),
    verification: verification ?? listing.service.verification,
    serviceNetworks: listing.service.networks,
    registered: true,
    resolvedListing: true,
  };
}

/**
 * The tier of the listing that was paid, for the result. A call made against an
 * explicit URL has no listing, and so discloses nothing.
 */
function verificationFor(
  endpoint: ResolvedCallEndpoint | null,
): Pick<CallToolResult, "verification"> {
  return endpoint?.verification === undefined ? {} : { verification: endpoint.verification };
}

function assertRequiredRequestKeys(
  endpoint: ResolvedCallEndpoint | null,
  method: string,
  body: unknown,
): void {
  if (!endpoint?.resolvedListing || method === "GET" || method === "HEAD") {
    return;
  }
  const schema = endpoint.requestSchema;
  if (
    !isPlainObject(schema) ||
    schema.type !== "object" ||
    !Array.isArray(schema.required) ||
    schema.required.length === 0 ||
    !schema.required.every((key): key is string => typeof key === "string")
  ) {
    return;
  }
  const missing = isPlainObject(body)
    ? schema.required.filter((key) => !Object.hasOwn(body, key))
    : schema.required;
  if (missing.length === 0) {
    return;
  }
  const contentType = endpoint.requestContentType
    ? ` Expected request content type: ${endpoint.requestContentType}.`
    : "";
  throw new VapiCallError(
    "invalid_request",
    `Call request is missing required keys: ${missing.map((key) => JSON.stringify(key)).join(", ")}. Expected request schema: ${JSON.stringify(schema)}.${contentType}`,
  );
}

function normalizeCallMethod(value: string): MarketplaceExecutionMethod | null {
  const parsed = marketplaceExecutionMethodSchema.safeParse(value.trim().toUpperCase());
  return parsed.success ? parsed.data : null;
}

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

function assertSecureCallUrl(url: URL, allowPrivateNetwork: boolean): void {
  if (url.protocol === "https:") return;
  if (
    url.protocol === "http:" &&
    allowPrivateNetwork &&
    isExplicitLocalDevelopmentHost(url.hostname)
  ) {
    return;
  }
  throw new Error(
    "vAPI calls require HTTPS; HTTP is allowed only for an explicitly enabled localhost development target.",
  );
}

function isExplicitLocalDevelopmentHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return (
    normalized === "localhost" ||
    normalized.endsWith(".localhost") ||
    normalized === "[::1]" ||
    /^127(?:\.\d{1,3}){3}$/.test(normalized)
  );
}

function validateRequiredNetwork(
  network: string | undefined,
  configuredNetworks: VapiConfig["networks"],
): string | undefined {
  const normalized = normalizeRequiredNetwork(network);
  if (normalized === undefined) {
    return undefined;
  }
  if (!isNetworkConfigured(configuredNetworks, normalized)) {
    throw new Error(`Network ${normalized} is not configured with a nonblank RPC URL.`);
  }
  return normalized;
}

function normalizeRequiredNetwork(network: string | undefined): string | undefined {
  if (network === undefined) {
    return undefined;
  }
  const normalized = network.trim();
  if (!isSupportedPaymentNetwork(normalized)) {
    throw new Error(
      `call network must be a supported eip155:<chainId> or Solana identifier; received ${network}.`,
    );
  }
  return normalized;
}

function validateExpectedPayTo(
  value: string | undefined,
  network: string | undefined,
): string | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim();
  if (network && isSolanaNetwork(network)) {
    if (!isSolanaAddress(normalized)) {
      throw new Error("call expectedPayTo must be a Solana base58 address.");
    }
    return normalized;
  }
  if (!/^0x[0-9a-fA-F]{40}$/.test(normalized)) {
    throw new Error("call expectedPayTo must be a 20-byte 0x address.");
  }
  return normalized;
}

function serializeRequestBody(
  body: unknown,
  headers: Headers,
  method: string,
  url: URL,
  rawContentType?: string,
): string | undefined {
  if (body === undefined) {
    return undefined;
  }
  if (method === "GET" || method === "HEAD") {
    if (!isRecord(body)) {
      throw new Error(`${method} call input must be an object so it can be encoded as query data.`);
    }
    for (const [key, value] of Object.entries(body)) {
      if (value !== undefined && value !== null && String(value).length > 0) {
        url.searchParams.set(key, String(value));
      }
    }
    return undefined;
  }
  if (typeof body === "string") {
    if (rawContentType) {
      headers.set("content-type", validateContentType(rawContentType));
    }
    return body;
  }
  const contentType = rawContentType ? validateContentType(rawContentType) : "application/json";
  if (!isJsonContentType(contentType)) {
    throw new Error("Object call bodies require an application/json or +json content type.");
  }
  headers.set("content-type", contentType);
  return JSON.stringify(body);
}

function validateContentType(value: string): string {
  const normalized = value.trim();
  if (!normalized || normalized.length > 200 || /[\r\n]/.test(normalized)) {
    throw new Error("call contentType must be a valid media type of at most 200 characters.");
  }
  return normalized;
}

function isJsonContentType(value: string): boolean {
  const mediaType = value.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return mediaType === "application/json" || mediaType.endsWith("+json");
}

async function readResponseBody(response: Response): Promise<unknown> {
  const length = Number(response.headers.get("content-length") ?? "0");
  if (Number.isFinite(length) && length > MAX_RESPONSE_BYTES) {
    discardBody(response);
    throw new Error(`API response exceeds the ${MAX_RESPONSE_BYTES}-byte display limit.`);
  }
  const bytes = await readBoundedBytes(response, MAX_RESPONSE_BYTES, {
    tooLarge: () => new Error(`API response exceeds the ${MAX_RESPONSE_BYTES}-byte display limit.`),
  });
  if (bytes === null) return null;
  const text = new TextDecoder().decode(bytes);
  if (!text) {
    return null;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

async function fetchAttempt(
  fetchImpl: typeof fetch,
  request: Request,
  timeoutMs: number,
): Promise<{
  response: Response;
  finish: () => void;
  waitFor<T>(operation: Promise<T>, response: Response): Promise<T>;
}> {
  const controller = new AbortController();
  let rejectTimeout: ((error: Error) => void) | null = null;
  const timeoutError = new Error(`API request timed out after ${timeoutMs / 1_000} seconds.`);
  const timedOut = new Promise<never>((_resolve, reject) => {
    rejectTimeout = reject;
  });
  const timeout = setTimeout(() => {
    controller.abort();
    rejectTimeout?.(timeoutError);
  }, timeoutMs);
  let finished = false;
  const finish = () => {
    if (finished) {
      return;
    }
    finished = true;
    clearTimeout(timeout);
  };
  try {
    const response = await Promise.race([
      fetchImpl(new Request(request, { signal: controller.signal })),
      timedOut,
    ]);
    return {
      response,
      finish,
      async waitFor<T>(operation: Promise<T>, operationResponse: Response): Promise<T> {
        try {
          return await Promise.race([operation, timedOut]);
        } catch (error) {
          if (error === timeoutError) {
            discardBody(operationResponse);
          }
          throw error;
        }
      },
    };
  } catch (error) {
    finish();
    throw error;
  }
}

function validateTimeoutSeconds(timeoutSeconds: number | undefined): void {
  if (
    timeoutSeconds !== undefined &&
    (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 300)
  ) {
    throw new Error("call timeoutSeconds must be an integer from 1 to 300 seconds.");
  }
}

function paidRequestTimeoutMs(
  timeoutSeconds: number | undefined,
  internalTimeoutMs: number | undefined,
  offerTimeoutSeconds: number,
): number {
  const usableOfferTimeout =
    Number.isInteger(offerTimeoutSeconds) && offerTimeoutSeconds > 0
      ? offerTimeoutSeconds
      : undefined;
  if (timeoutSeconds !== undefined) {
    return Math.min(timeoutSeconds, usableOfferTimeout ?? timeoutSeconds) * 1_000;
  }
  if (internalTimeoutMs !== undefined) return internalTimeoutMs;
  return usableOfferTimeout === undefined
    ? 120_000
    : Math.min(120_000, Math.max(30_000, usableOfferTimeout * 1_000));
}

/** Maps core payment facts back to the stable MCP error interface. */
function mapX402PaymentError(error: unknown, resumeId: string | undefined): unknown {
  // Policy refusals happen before authorization. Preserve their typed, actionable
  // details and never reinterpret them as a retryable transport failure.
  if (error instanceof SpendCapExceededError) return error;
  if (error instanceof X402Error && error.code === "insufficient_usdc") {
    return new VapiCallError("insufficient_usdc", error.message, undefined, { cause: error.cause });
  }
  if (!(error instanceof X402PaymentError)) return error;
  if (error.code === "payment_rejected") {
    return new VapiCallError("payment_rejected", error.message, undefined, {
      cause: error.cause,
      ...(error.paymentRejection ? { paymentRejection: error.paymentRejection } : {}),
    });
  }
  if (error.code === "response_unreadable") {
    return new VapiCallError("response_unreadable", error.message, undefined, {
      cause: error.cause,
      ...(error.confirmedSettlement ? { confirmedSettlement: error.confirmedSettlement } : {}),
    });
  }
  const resume =
    resumeId !== undefined && error.possibleSettlement?.authorizationNonce
      ? ` Check whether it settled with \`vapi pay --resume ${resumeId}\` before paying again.`
      : "";
  const timeoutDetail =
    error.cause instanceof Error && error.cause.message.startsWith("API request timed out after ")
      ? `${error.cause.message} `
      : "";
  return new VapiCallError(
    "settlement_unknown",
    `${timeoutDetail}${error.message}${resume}`,
    error.possibleSettlement,
    { cause: error.cause },
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}
