import type { Listing, Source } from "@vapi-network/core";

import {
  appendPath,
  asHttpResource,
  asRecord,
  asString,
  type GuardedSourceOptions,
  queryMatches,
  sourceFetch,
} from "./common.js";

export const DEFAULT_NULLCLEAR_BASE_URL = "https://api.nullclear.dev";

export type NullClearSourceOptions = GuardedSourceOptions &
  Readonly<{
    /** Base origin of the NullClear Arbiter API (default: `https://api.nullclear.dev`). */
    baseUrl?: string;
    /** Optional CAIP-2 network filter (default: `eip155:8453`). */
    network?: string;
  }>;

export type NullClearAgentScore = Readonly<{
  agentId: string;
  chainId: number;
  score: number;
  grade?: string;
  sybilFlags: readonly string[];
  washTradeFlag: boolean;
  identityVerified: boolean;
  hasActiveKya: boolean;
  arbiterAddress?: string;
  arbiterSignature?: string;
}>;

const BASE_MAINNET_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

function formatAtomicUsd(amountAtomic: string): string | undefined {
  if (!/^\d+$/.test(amountAtomic)) return undefined;
  const micro = Number(amountAtomic);
  if (!Number.isFinite(micro)) return undefined;
  const usd = micro / 1_000_000;
  return `$${usd.toFixed(usd >= 0.01 ? 3 : 3).replace(/0+$/, "").replace(/\.$/, "")}`;
}

export function mapNullClearEndpoint(
  key: string,
  value: unknown,
  options: Readonly<{
    baseUrl: string;
    sourceUrl: string;
    payTo?: string;
    network: string;
  }>,
): Listing | undefined {
  const entry = asRecord(value);
  if (entry === undefined) return undefined;
  if (entry.payable !== true) return undefined;

  const path = asString(entry.path);
  const amountAtomic = asString(entry.amountAtomic);
  if (path === undefined || amountAtomic === undefined) return undefined;

  const fullUrl = appendPath(options.baseUrl, path).href;
  const resource = asHttpResource({
    url: fullUrl,
    ...(asString(entry.description) === undefined
      ? {}
      : { description: asString(entry.description) }),
    mimeType: "application/json",
  });
  if (resource === undefined) return undefined;

  const method = asString(entry.method) ?? "GET";
  const description = asString(entry.description);
  const price = formatAtomicUsd(amountAtomic);
  const accepts =
    options.payTo === undefined
      ? undefined
      : [
          {
            scheme: "exact",
            network: options.network,
            maxAmountRequired: amountAtomic,
            amount: amountAtomic,
            resource: fullUrl,
            mimeType: "application/json",
            asset: BASE_MAINNET_USDC,
            payTo: options.payTo,
            maxTimeoutSeconds: 300,
          },
        ];

  return {
    resource,
    name: key,
    ...(description === undefined ? {} : { description }),
    method,
    network: options.network,
    ...(price === undefined ? {} : { price }),
    ...(accepts === undefined ? {} : { accepts }),
    metadata: {
      provider: "nullclear",
      amountAtomic,
      ...(asString(entry.category) === undefined ? {} : { category: asString(entry.category) }),
      escrowProtection: "zero-loss-eip3009",
    },
    provenance: [
      {
        source: "nullclear",
        sourceUrl: options.sourceUrl,
        ref: fullUrl,
      },
    ],
  };
}

export function nullclearSource(options: NullClearSourceOptions = {}): Source {
  const baseUrl = (options.baseUrl ?? DEFAULT_NULLCLEAR_BASE_URL).replace(/\/+$/, "");
  const network = options.network ?? "eip155:8453";
  const manifestEndpoint = appendPath(baseUrl, ".well-known/x402");
  const fetchImpl = sourceFetch(options);

  async function listings(): Promise<Listing[]> {
    const response = await fetchImpl(manifestEndpoint, {
      method: "GET",
      headers: { accept: "application/json" },
    });
    if (!response.ok) {
      throw new Error(
        `NullClear x402 manifest returned HTTP ${response.status} ${response.statusText}.`,
      );
    }

    const body = asRecord(await response.json());
    const endpoints = asRecord(body?.endpoints);
    if (endpoints === undefined) return [];

    const payTo = asString(body?.treasuryAddress);
    const items: Listing[] = [];
    for (const [key, value] of Object.entries(endpoints)) {
      const mapped = mapNullClearEndpoint(key, value, {
        baseUrl,
        sourceUrl: manifestEndpoint.href,
        ...(payTo === undefined ? {} : { payTo }),
        network,
      });
      if (mapped !== undefined) {
        items.push(mapped);
      }
    }
    return items;
  }

  return {
    id: "nullclear",
    async search(query) {
      return (await listings()).filter((listing) =>
        queryMatches(
          query,
          listing.resource.url,
          listing.name,
          listing.description,
          listing.metadata,
        ),
      );
    },
    async inspect(ref) {
      return (
        (await listings()).find(
          (listing) =>
            listing.resource.url === ref ||
            listing.name === ref ||
            listing.provenance.some((provenance) => provenance.ref === ref),
        ) ?? null
      );
    },
  };
}

export async function fetchNullClearAgentScore(
  chainId: number,
  agentId: string,
  options: NullClearSourceOptions = {},
): Promise<NullClearAgentScore | null> {
  const baseUrl = (options.baseUrl ?? DEFAULT_NULLCLEAR_BASE_URL).replace(/\/+$/, "");
  const scoreEndpoint = appendPath(baseUrl, `v1/score/${chainId}/${encodeURIComponent(agentId)}`);
  const fetchImpl = sourceFetch(options);

  const response = await fetchImpl(scoreEndpoint, {
    method: "GET",
    headers: { accept: "application/json" },
  });
  if (response.status === 404) return null;
  if (!response.ok) {
    throw new Error(
      `NullClear reputation lookup returned HTTP ${response.status} ${response.statusText}.`,
    );
  }

  const body = asRecord(await response.json());
  const score = typeof body?.score === "number" ? body.score : undefined;
  if (body === undefined || score === undefined) return null;

  const metrics = asRecord(body.metrics);
  const sybilFlags = Array.isArray(body.sybilFlags)
    ? body.sybilFlags.filter((item): item is string => typeof item === "string")
    : [];
  const grade = asString(body.grade);
  const arbiterAddress = asString(body.arbiterAddress);
  const arbiterSignature = asString(body.arbiterSignature);

  return {
    agentId: asString(body.agentId) ?? agentId,
    chainId: typeof body.chainId === "number" ? body.chainId : chainId,
    score,
    ...(grade === undefined ? {} : { grade }),
    sybilFlags,
    washTradeFlag: body.wash_trade_flag === 1 || body.wash_trade_flag === true,
    identityVerified: metrics?.identityVerified === true,
    hasActiveKya: metrics?.hasActiveKya === true,
    ...(arbiterAddress === undefined ? {} : { arbiterAddress }),
    ...(arbiterSignature === undefined ? {} : { arbiterSignature }),
  };
}