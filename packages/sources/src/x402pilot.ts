import type { Listing, Source, SourceSearchOptions } from "@vapi-network/core";

import {
  appendPath,
  asHttpResource,
  asRecord,
  asString,
  asStringArray,
  type GuardedSourceOptions,
  queryMatches,
  sourceFetch,
} from "./common.js";

export const DEFAULT_X402PILOT_BASE_URL = "https://apix402data.com";

const BASE_MAINNET_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const POLYGON_MAINNET_USDC = "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359";
const ARBITRUM_MAINNET_USDC = "0xaf88d065e77c8cC2239327C5EDb3A432268e5831";
const SOLANA_MAINNET_USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

const USDC_BY_NETWORK: Readonly<Record<string, string>> = {
  "eip155:8453": BASE_MAINNET_USDC,
  "eip155:137": POLYGON_MAINNET_USDC,
  "eip155:42161": ARBITRUM_MAINNET_USDC,
  "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp": SOLANA_MAINNET_USDC,
};

export type X402PilotSourceOptions = GuardedSourceOptions &
  Readonly<{
    /** Base origin of the x402Pilot discovery engine (default: `https://apix402data.com`). */
    baseUrl?: string;
    /** Network filter passed to discovery (`all`, `eip155:8453`, `solana`, etc.). */
    network?: string;
    /** Maximum verified providers returned per search (default: `25`). */
    limit?: number;
    /** Maximum acceptable USD quote passed to `/api/discover/verify-handshake` in `inspect()` (default: `10`). */
    maxBudgetUsd?: number;
  }>;

export function x402pilotSource(options: X402PilotSourceOptions = {}): Source {
  const baseUrl = options.baseUrl ?? DEFAULT_X402PILOT_BASE_URL;
  const discoverEndpoint = appendPath(baseUrl, "api/free/discover");
  const capabilitiesEndpoint = appendPath(baseUrl, "p");
  const marketReportEndpoint = appendPath(baseUrl, "api/discover/market-report");
  const verifyHandshakeEndpoint = appendPath(baseUrl, "api/discover/verify-handshake");
  const fetchImpl = sourceFetch(options);
  const networkFilter = options.network ?? "all";
  const limit = options.limit ?? 25;
  const maxBudgetUsd = options.maxBudgetUsd ?? 10;

  async function searchViaFreeDiscover(
    query: string | undefined,
    searchOptions?: SourceSearchOptions,
  ): Promise<Listing[] | null> {
    const response = await fetchImpl(discoverEndpoint, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        q: query?.trim() ? query.trim() : "x402",
        network: networkFilter,
        limit,
      }),
    });

    if (response.status === 429 || response.status === 402 || response.status === 503) {
      return null;
    }
    if (!response.ok) {
      throw new Error(
        `x402Pilot discovery returned HTTP ${response.status} ${response.statusText}.`,
      );
    }

    const body = asRecord(await response.json());
    const rawProviders = collectDiscoverProviders(body);
    return filterAndDedupeListings(
      rawProviders.flatMap((item) => {
        const listing = mapX402PilotProvider(item, discoverEndpoint.href, searchOptions);
        return listing === undefined ? [] : [listing];
      }),
    );
  }

  async function searchViaGatewayCatalog(
    query: string | undefined,
    searchOptions?: SourceSearchOptions,
  ): Promise<Listing[] | null> {
    const url = new URL(capabilitiesEndpoint.href);
    url.searchParams.set("format", "json");
    if (query?.trim()) {
      url.searchParams.set("q", query.trim());
    }

    const response = await fetchImpl(url, {
      method: "GET",
      headers: { accept: "application/json" },
    });
    if (!response.ok) {
      return null;
    }

    const body = asRecord(await response.json());
    const capabilities = Array.isArray(body?.capabilities) ? body.capabilities : [];
    const mapped = capabilities.flatMap((cap) => {
      const record = asRecord(cap);
      if (record === undefined) return [];
      const normalized = {
        ...record,
        url: asString(record.canonical_url) ?? asString(record.gateway_url),
        method: asString(record.method) ?? "POST",
        health_status: "verified_alive",
        safety_status: "verified_safe",
        verified_alive: true,
      };
      const listing = mapX402PilotProvider(normalized, url.href, searchOptions);
      return listing === undefined ? [] : [listing];
    });

    return filterAndDedupeListings(
      mapped.filter((listing) =>
        queryMatches(
          query,
          listing.resource.url,
          listing.name,
          listing.description,
          listing.metadata,
        ),
      ),
    ).slice(0, limit);
  }

  async function searchViaMarketReport(
    query: string | undefined,
    searchOptions?: SourceSearchOptions,
  ): Promise<Listing[]> {
    const response = await fetchImpl(marketReportEndpoint, {
      method: "GET",
      headers: { accept: "application/json" },
    });
    if (!response.ok) {
      throw new Error(
        `x402Pilot fallback discovery returned HTTP ${response.status} ${response.statusText}.`,
      );
    }

    const body = asRecord(await response.json());
    const candidates = [
      ...(Array.isArray(body?.top_endpoints) ? body.top_endpoints : []),
      ...(Array.isArray(body?.featured_endpoints) ? body.featured_endpoints : []),
      ...(Array.isArray(body?.providers) ? body.providers : []),
    ];

    return filterAndDedupeListings(
      candidates
        .flatMap((item) => {
          const listing = mapX402PilotProvider(item, marketReportEndpoint.href, searchOptions);
          return listing === undefined ? [] : [listing];
        })
        .filter((listing) =>
          queryMatches(
            query,
            listing.resource.url,
            listing.name,
            listing.description,
            listing.metadata,
          ),
        ),
    ).slice(0, limit);
  }

  return {
    id: "x402pilot",

    async search(query?: string, searchOptions?: SourceSearchOptions): Promise<Listing[]> {
      const primary = await searchViaFreeDiscover(query, searchOptions);
      if (primary !== null) {
        return primary;
      }

      const gatewayFallback = await searchViaGatewayCatalog(query, searchOptions);
      if (gatewayFallback !== null) {
        return gatewayFallback;
      }

      return searchViaMarketReport(query, searchOptions);
    },

    async inspect(ref: string): Promise<Listing | null> {
      const target = asHttpResource(ref);
      if (target === undefined) {
        return null;
      }

      const url = new URL(verifyHandshakeEndpoint.href);
      url.searchParams.set("url", target.url);
      url.searchParams.set("max_budget_usd", String(maxBudgetUsd));

      const response = await fetchImpl(url, {
        method: "GET",
        headers: { accept: "application/json" },
      });

      if (response.status === 404 || response.status === 400 || response.status === 422) {
        return null;
      }
      if (!response.ok) {
        throw new Error(
          `x402Pilot handshake verification returned HTTP ${response.status} ${response.statusText}.`,
        );
      }

      const body = asRecord(await response.json());
      return mapX402PilotHandshake(body, url.href) ?? null;
    },
  };
}

export function mapX402PilotProvider(
  value: unknown,
  sourceUrl: string,
  searchOptions?: SourceSearchOptions,
): Listing | undefined {
  const item = asRecord(value);
  const resource = asHttpResource(item?.url ?? item?.canonical_url ?? item?.resource);
  if (item === undefined || resource === undefined) return undefined;

  const safetyStatus = asString(item.safety_status);
  if (safetyStatus !== undefined && isUnsafeStatus(safetyStatus)) {
    return undefined;
  }

  const healthStatus = asString(item.health_status);
  const verifiedAlive = typeof item.verified_alive === "boolean" ? item.verified_alive : undefined;
  const isOutage =
    verifiedAlive === false ||
    (healthStatus !== undefined && isOutageStatus(healthStatus));
  if (isOutage && searchOptions?.includeOutage !== true) {
    return undefined;
  }

  const qualityVerified =
    typeof item.quality_verified === "boolean" ? item.quality_verified : undefined;
  if (qualityVerified === false && searchOptions?.includeUnverified === false) {
    return undefined;
  }

  const title = asString(item.title) ?? asString(item.name) ?? hostname(resource.url);
  const description = asString(item.description) ?? resource.description;
  const methods = asStringArray(item.methods);
  const method = (asString(item.method) ?? methods?.[0])?.toUpperCase();
  const networks = asStringArray(item.networks) ?? [];
  const primaryNetwork = networks[0] ?? asString(item.network);
  const priceUsd = asFiniteNumber(item.price_usd);
  const atomicPrice = priceUsd !== undefined ? usdToAtomicUsdc(priceUsd) : asString(item.price);

  const qualityGrade = asString(item.quality_grade);
  const qualityScore = asFiniteNumber(item.quality_score);
  const measuredMs = asFiniteNumber(item.measured_ms);
  const uptimePct = asFiniteNumber(item.uptime_pct);
  const capabilityId = asString(item.capability_id);
  const capabilityGroup = asString(item.capability_group);
  const tags = buildTags(capabilityGroup, capabilityId, qualityGrade);

  const payToMap = asRecord(item.pay_to);
  const facilitatorsMap = asRecord(item.facilitators);
  const accepts = buildAccepts(networks, atomicPrice, payToMap);

  const health: Record<string, unknown> = {
    status: healthStatus ?? (verifiedAlive === true ? "verified_alive" : "unknown"),
    ...(safetyStatus === undefined ? {} : { safetyStatus }),
    ...(verifiedAlive === undefined ? {} : { verifiedAlive }),
    ...(measuredMs === undefined ? {} : { measuredMs }),
    ...(uptimePct === undefined ? {} : { uptimePct }),
  };

  const metadata: Record<string, unknown> = {
    engine: "x402Pilot",
    ...(priceUsd === undefined ? {} : { priceUsd }),
    ...(networks.length === 0 ? {} : { networks }),
    ...(qualityGrade === undefined ? {} : { qualityGrade }),
    ...(qualityScore === undefined ? {} : { qualityScore }),
    ...(qualityVerified === undefined ? {} : { qualityVerified }),
    ...(capabilityId === undefined ? {} : { capabilityId }),
    ...(capabilityGroup === undefined ? {} : { capabilityGroup }),
    ...(tags === undefined ? {} : { tags }),
    health,
    ...(payToMap === undefined ? {} : { payTo: payToMap }),
    ...(facilitatorsMap === undefined ? {} : { facilitators: facilitatorsMap }),
    ...(asRecord(item.quality_checks) === undefined
      ? {}
      : { qualityChecks: item.quality_checks }),
    ...(asRecord(item.purchase_protection) === undefined
      ? {}
      : { purchaseProtection: item.purchase_protection }),
    ...(asRecord(item.example_body) !== undefined
      ? { exampleBody: item.example_body }
      : asRecord(item.example_params) !== undefined
        ? { exampleBody: item.example_params }
        : {}),
    ...(asString(item.gateway_url) === undefined ? {} : { gatewayUrl: asString(item.gateway_url) }),
  };

  return {
    resource: {
      ...resource,
      mimeType: resource.mimeType ?? "application/json",
      ...(description === undefined || resource.description !== undefined ? {} : { description }),
      ...(title === undefined ? {} : { serviceName: title }),
      ...(tags === undefined ? {} : { tags }),
    },
    ...(title === undefined ? {} : { name: title }),
    ...(description === undefined ? {} : { description }),
    ...(method === undefined ? {} : { method }),
    ...(primaryNetwork === undefined ? {} : { network: primaryNetwork }),
    ...(atomicPrice === undefined ? {} : { price: atomicPrice }),
    ...(accepts.length === 0 ? {} : { accepts }),
    metadata,
    provenance: [{ source: "x402pilot", sourceUrl, ref: resource.url }],
  };
}

export function mapX402PilotHandshake(
  value: unknown,
  sourceUrl: string,
): Listing | undefined {
  const body = asRecord(value);
  const resource = asHttpResource(body?.url);
  if (body === undefined || resource === undefined) return undefined;

  if (body.error !== undefined) {
    return undefined;
  }

  const safeToPay = typeof body.safe_to_pay === "boolean" ? body.safe_to_pay : undefined;
  const validUsdcRail =
    typeof body.valid_usdc_rail === "boolean" ? body.valid_usdc_rail : undefined;
  const livePriceUsd =
    asFiniteNumber(body.live_price_usd) ??
    asFiniteNumber(asRecord(body.purchase_protection)?.pinned_max_price_usd);

  // If the remote URL is neither a valid x402 USDC endpoint nor quotes a live 402 price, treat as unknown.
  if (safeToPay === false && validUsdcRail === false && livePriceUsd === undefined) {
    return undefined;
  }

  const protection = asRecord(body.purchase_protection);
  const networks = asStringArray(protection?.pinned_networks) ?? asStringArray(body.networks) ?? [];
  const primaryNetwork = networks[0] ?? asString(body.network);
  const payToMap = asRecord(protection?.pinned_pay_to) ?? asRecord(body.pay_to);
  const atomicPrice = livePriceUsd !== undefined ? usdToAtomicUsdc(livePriceUsd) : undefined;
  const accepts = buildAccepts(networks, atomicPrice, payToMap);

  const capabilityId = asString(body.capability_id);
  const qualityGrade = asString(body.quality_grade);
  const qualityScore = asFiniteNumber(body.quality_score);
  const qualityVerified =
    typeof body.quality_verified === "boolean" ? body.quality_verified : undefined;
  const safetyStatus = asString(body.safety_status);
  const settlementGuarantee = asString(body.settlement_guarantee);
  const withinBudget =
    typeof body.within_budget === "boolean" ? body.within_budget : undefined;
  const payToMatches =
    typeof body.pay_to_matches === "boolean" ? body.pay_to_matches : undefined;
  const qualityChecks = asRecord(body.quality_checks);

  const name =
    asString(body.title) ??
    (capabilityId !== undefined ? `x402Pilot (${capabilityId})` : hostname(resource.url));
  const description =
    asString(body.description) ??
    (qualityGrade !== undefined && livePriceUsd !== undefined
      ? `x402Pilot handshake-verified endpoint (Grade ${qualityGrade}, $${livePriceUsd} USDC)`
      : undefined);
  const tags = buildTags(undefined, capabilityId, qualityGrade);

  const health: Record<string, unknown> = {
    status: safeToPay === true ? "verified_alive" : "degraded_or_blocked",
    ...(safetyStatus === undefined ? {} : { safetyStatus }),
    ...(safeToPay === undefined ? {} : { safeToPay }),
    ...(validUsdcRail === undefined ? {} : { validUsdcRail }),
    ...(payToMatches === undefined ? {} : { payToMatches }),
    ...(withinBudget === undefined ? {} : { withinBudget }),
  };

  const metadata: Record<string, unknown> = {
    engine: "x402Pilot",
    ...(livePriceUsd === undefined ? {} : { priceUsd: livePriceUsd }),
    ...(networks.length === 0 ? {} : { networks }),
    ...(capabilityId === undefined ? {} : { capabilityId }),
    ...(qualityGrade === undefined ? {} : { qualityGrade }),
    ...(qualityScore === undefined ? {} : { qualityScore }),
    ...(qualityVerified === undefined ? {} : { qualityVerified }),
    ...(settlementGuarantee === undefined ? {} : { settlementGuarantee }),
    ...(tags === undefined ? {} : { tags }),
    health,
    ...(payToMap === undefined ? {} : { payTo: payToMap }),
    ...(qualityChecks === undefined ? {} : { qualityChecks }),
    ...(protection === undefined ? {} : { purchaseProtection: protection }),
  };

  return {
    resource: {
      ...resource,
      mimeType: "application/json",
      ...(description === undefined ? {} : { description }),
      ...(name === undefined ? {} : { serviceName: name }),
      ...(tags === undefined ? {} : { tags }),
    },
    ...(name === undefined ? {} : { name }),
    ...(description === undefined ? {} : { description }),
    ...(primaryNetwork === undefined ? {} : { network: primaryNetwork }),
    ...(atomicPrice === undefined ? {} : { price: atomicPrice }),
    ...(accepts.length === 0 ? {} : { accepts }),
    metadata,
    provenance: [{ source: "x402pilot", sourceUrl, ref: resource.url }],
  };
}

function collectDiscoverProviders(body: Record<string, unknown> | undefined): unknown[] {
  if (body === undefined) return [];
  const items: unknown[] = [];
  if (Array.isArray(body.providers)) {
    items.push(...body.providers);
  }
  if (body.recommended_primary !== undefined) {
    items.push(body.recommended_primary);
  }
  if (Array.isArray(body.failover_candidates)) {
    items.push(...body.failover_candidates);
  }
  return items;
}

function filterAndDedupeListings(listings: readonly Listing[]): Listing[] {
  const seen = new Set<string>();
  const out: Listing[] = [];
  for (const listing of listings) {
    const key = listing.resource.url;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(listing);
  }
  return out;
}

function buildAccepts(
  networks: readonly string[],
  atomicAmount: string | undefined,
  payToMap: Record<string, unknown> | undefined,
): Record<string, unknown>[] {
  if (atomicAmount === undefined) return [];
  const entries: Record<string, unknown>[] = [];
  for (const network of networks) {
    const payTo = asString(payToMap?.[network]);
    const asset = USDC_BY_NETWORK[network];
    if (payTo === undefined && asset === undefined) continue;
    entries.push({
      scheme: "exact",
      network,
      amount: atomicAmount,
      ...(asset === undefined ? {} : { asset }),
      ...(payTo === undefined ? {} : { payTo }),
      maxTimeoutSeconds: 300,
    });
  }
  return entries;
}

function buildTags(
  capabilityGroup: string | undefined,
  capabilityId: string | undefined,
  qualityGrade: string | undefined,
): string[] | undefined {
  const tags = [
    ...(capabilityGroup === undefined ? [] : [capabilityGroup]),
    ...(capabilityId === undefined ? [] : [capabilityId]),
    ...(qualityGrade === undefined ? [] : [`grade:${qualityGrade}`]),
  ];
  return tags.length > 0 ? tags : undefined;
}

function usdToAtomicUsdc(priceUsd: number): string {
  return String(Math.max(0, Math.round(priceUsd * 1_000_000)));
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function isOutageStatus(status: string): boolean {
  const normalized = status.toLocaleLowerCase();
  return (
    normalized === "offline" ||
    normalized === "dead" ||
    normalized === "unreachable" ||
    normalized === "down"
  );
}

function isUnsafeStatus(status: string): boolean {
  const normalized = status.toLocaleLowerCase();
  return (
    normalized.includes("bad_actor") ||
    normalized === "blocked" ||
    normalized === "quarantined" ||
    normalized === "malicious"
  );
}

function hostname(resourceUrl: string): string | undefined {
  try {
    return new URL(resourceUrl).hostname || undefined;
  } catch {
    return undefined;
  }
}
