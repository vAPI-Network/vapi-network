import {
  getCanonicalX402Usdc,
  SOLANA_DEVNET_CAIP2,
  SOLANA_MAINNET_CAIP2,
  SOLANA_MAINNET_USDC,
  X402_SOLANA_MAINNET_CAIP2,
  type Listing,
  type Source,
  type SourceSearchOptions,
} from "@vapi-network/core";

import {
  appendPath,
  asHttpResource,
  asRecord,
  asString,
  asStringArray,
  type Fetch,
  type GuardedSourceOptions,
  queryMatches,
  sourceFetch,
} from "./common.js";

export const DEFAULT_X402PILOT_BASE_URL = "https://apix402data.com";

export type X402PilotAttestationVerification = Readonly<{
  verified: boolean;
  kid?: string;
  reason?: string;
  claims?: Readonly<Record<string, unknown>>;
}>;

export type X402PilotSourceOptions = GuardedSourceOptions &
  Readonly<{
    /** Base origin of the x402Pilot discovery service (default: `https://apix402data.com`). */
    baseUrl?: string;
    /** Optional CAIP-2 network filter passed to discovery (`all`, `eip155:8453`, etc.). */
    network?: string;
    /** Maximum listings returned per search (default: `25`). */
    limit?: number;
    /** Maximum USD quote passed to `/api/discover/verify-handshake` in `inspect()` (default: `10`). */
    maxBudgetUsd?: number;
    /** Optional clock override for deterministic attestation expiry checks. */
    now?: () => Date;
  }>;

type JwksKeyCache = Map<string, CryptoKey>;

export function x402pilotSource(options: X402PilotSourceOptions = {}): Source {
  const baseUrl = options.baseUrl ?? DEFAULT_X402PILOT_BASE_URL;
  const discoverEndpoint = appendPath(baseUrl, "api/free/discover");
  const capabilitiesEndpoint = appendPath(baseUrl, "p");
  const marketReportEndpoint = appendPath(baseUrl, "api/discover/market-report");
  const verifyHandshakeEndpoint = appendPath(baseUrl, "api/discover/verify-handshake");
  const jwksEndpoint = appendPath(baseUrl, ".well-known/x402pilot-jwks.json");
  const fetchImpl = sourceFetch(options);
  const networkFilter = options.network ?? "all";
  const limit = options.limit ?? 25;
  const maxBudgetUsd = options.maxBudgetUsd ?? 10;
  const nowFn = options.now ?? (() => new Date());

  let cachedJwksPromise: Promise<JwksKeyCache | null> | null = null;

  function loadJwks(): Promise<JwksKeyCache | null> {
    if (cachedJwksPromise === null) {
      cachedJwksPromise = fetchJwksKeys(jwksEndpoint, fetchImpl).then((cache) => {
        if (cache === null) {
          cachedJwksPromise = null;
        }
        return cache;
      });
    }
    return cachedJwksPromise;
  }

  async function verifyItemAttestation(
    record: Record<string, unknown> | undefined,
    resourceUrl: string,
  ): Promise<X402PilotAttestationVerification | undefined> {
    const rawAttestation = extractRawAttestation(record);
    if (rawAttestation === undefined) {
      return undefined;
    }
    const keys = await loadJwks();
    return verifyX402PilotAttestation(rawAttestation, resourceUrl, keys, nowFn());
  }

  async function mapProvidersWithVerification(
    rawItems: readonly unknown[],
    sourceUrl: string,
    searchOptions?: SourceSearchOptions,
  ): Promise<Listing[]> {
    const mapped = await Promise.all(
      rawItems.map(async (rawItem) => {
        const record = asRecord(rawItem);
        const resource = asHttpResource(record?.url ?? record?.canonical_url ?? record?.resource);
        if (record === undefined || resource === undefined) {
          return undefined;
        }
        const attestation = await verifyItemAttestation(record, resource.url);
        return mapX402PilotProvider(record, sourceUrl, searchOptions, attestation);
      }),
    );
    return filterAndDedupeListings(
      mapped.flatMap((listing) => (listing === undefined ? [] : [listing])),
    );
  }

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
    return mapProvidersWithVerification(rawProviders, discoverEndpoint.href, searchOptions);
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
    const normalizedItems = capabilities.flatMap((cap) => {
      const record = asRecord(cap);
      if (record === undefined) return [];
      return [
        {
          ...record,
          url: asString(record.canonical_url) ?? asString(record.gateway_url),
          method: asString(record.method) ?? "GET",
          health_status: asString(record.health_status) ?? "verified_alive",
          safety_status: asString(record.safety_status) ?? "verified_safe",
          verified_alive: typeof record.verified_alive === "boolean" ? record.verified_alive : true,
        },
      ];
    });

    const mapped = await mapProvidersWithVerification(normalizedItems, url.href, searchOptions);
    return mapped
      .filter((listing) =>
        queryMatches(
          query,
          listing.resource.url,
          listing.name,
          listing.description,
          listing.metadata,
        ),
      )
      .slice(0, limit);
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

    const mapped = await mapProvidersWithVerification(
      candidates,
      marketReportEndpoint.href,
      searchOptions,
    );
    return mapped
      .filter((listing) =>
        queryMatches(
          query,
          listing.resource.url,
          listing.name,
          listing.description,
          listing.metadata,
        ),
      )
      .slice(0, limit);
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
      const resource = asHttpResource(body?.url);
      const attestation =
        body !== undefined && resource !== undefined
          ? await verifyItemAttestation(body, resource.url)
          : undefined;
      return mapX402PilotHandshake(body, url.href, attestation) ?? null;
    },
  };
}

export async function verifyX402PilotAttestation(
  rawAttestation: unknown,
  expectedResourceUrl: string,
  jwksKeys: ReadonlyMap<string, CryptoKey> | null,
  now: Date = new Date(),
): Promise<X402PilotAttestationVerification> {
  const attestation = asRecord(rawAttestation);
  if (attestation === undefined) {
    return { verified: false, reason: "malformed_attestation" };
  }

  const kid = asString(attestation.kid);
  const alg = asString(attestation.alg);
  const payloadB64u = asString(attestation.payload_b64u);
  const sigB64u = asString(attestation.sig_b64u);

  if (alg !== "EdDSA" || payloadB64u === undefined || sigB64u === undefined) {
    return {
      verified: false,
      ...(kid === undefined ? {} : { kid }),
      reason: "unsupported_or_missing_signature_fields",
    };
  }

  if (jwksKeys === null || jwksKeys.size === 0) {
    return {
      verified: false,
      ...(kid === undefined ? {} : { kid }),
      reason: "jwks_unavailable",
    };
  }

  const key = kid !== undefined ? jwksKeys.get(kid) : undefined;
  if (key === undefined) {
    return {
      verified: false,
      ...(kid === undefined ? {} : { kid }),
      reason: "unknown_kid",
    };
  }

  const payloadBytes = decodeBase64Url(payloadB64u);
  const sigBytes = decodeBase64Url(sigB64u);
  if (payloadBytes === undefined || sigBytes === undefined || sigBytes.byteLength !== 64) {
    return {
      verified: false,
      ...(kid === undefined ? {} : { kid }),
      reason: "invalid_base64url_encoding",
    };
  }

  let signatureValid: boolean;
  try {
    signatureValid = await globalThis.crypto.subtle.verify("Ed25519", key, sigBytes, payloadBytes);
  } catch {
    signatureValid = false;
  }

  if (!signatureValid) {
    return {
      verified: false,
      ...(kid === undefined ? {} : { kid }),
      reason: "invalid_signature",
    };
  }

  let claims: Record<string, unknown> | undefined;
  try {
    claims = asRecord(JSON.parse(new TextDecoder().decode(payloadBytes)));
  } catch {
    claims = undefined;
  }

  if (claims === undefined) {
    return {
      verified: false,
      ...(kid === undefined ? {} : { kid }),
      reason: "invalid_claims_json",
    };
  }

  const subject = asString(claims.sub);
  if (subject !== expectedResourceUrl) {
    return {
      verified: false,
      ...(kid === undefined ? {} : { kid }),
      reason: "subject_mismatch",
      claims,
    };
  }

  const nowSeconds = Math.floor(now.getTime() / 1000);
  const exp = asFiniteNumber(claims.exp);
  const iat = asFiniteNumber(claims.iat);
  if (exp !== undefined && exp <= nowSeconds) {
    return {
      verified: false,
      ...(kid === undefined ? {} : { kid }),
      reason: "attestation_expired",
      claims,
    };
  }
  if (iat !== undefined && iat > nowSeconds + 60) {
    return {
      verified: false,
      ...(kid === undefined ? {} : { kid }),
      reason: "attestation_not_yet_valid",
      claims,
    };
  }

  return {
    verified: true,
    ...(kid === undefined ? {} : { kid }),
    claims,
  };
}

export function mapX402PilotProvider(
  value: unknown,
  sourceUrl: string,
  searchOptions?: SourceSearchOptions,
  attestation?: X402PilotAttestationVerification,
): Listing | undefined {
  const item = asRecord(value);
  const resource = asHttpResource(item?.url ?? item?.canonical_url ?? item?.resource);
  if (item === undefined || resource === undefined) return undefined;

  const safetyStatus = asString(item.safety_status);
  const healthStatus = asString(item.health_status);
  const verifiedAlive = typeof item.verified_alive === "boolean" ? item.verified_alive : undefined;
  const qualityVerified =
    typeof item.quality_verified === "boolean" ? item.quality_verified : undefined;

  const isOutage =
    verifiedAlive === false || (healthStatus !== undefined && isOutageStatus(healthStatus));
  if (isOutage && searchOptions?.includeOutage !== true) {
    return undefined;
  }

  const signedClaims = attestation?.verified === true ? attestation.claims : undefined;
  const signedSafety = asString(signedClaims?.safety);
  const flagged = [signedSafety, safetyStatus].find(
    (status) => status !== undefined && isUnsafeStatus(status),
  );
  const effectiveSafety = flagged ?? signedSafety ?? safetyStatus;
  const isUnverified =
    qualityVerified === false || flagged !== undefined || attestation?.verified === false;
  if (isUnverified && searchOptions?.includeUnverified !== true) {
    return undefined;
  }

  const title = asString(item.title) ?? asString(item.name) ?? hostname(resource.url);
  const description = asString(item.description) ?? resource.description;
  const methods = asStringArray(item.methods);
  const method = (asString(item.method) ?? methods?.[0])?.toUpperCase();

  const rawNetworks = collectCoreNetworks(asStringArray(item.networks), asString(item.network));
  const primaryNetwork = rawNetworks[0];
  const priceUsd = asFiniteNumber(item.price_usd);
  const atomicPrice = priceUsd !== undefined ? usdToAtomicUsdc(priceUsd) : asString(item.price);

  const qualityGrade = asString(signedClaims?.grade) ?? asString(item.quality_grade);
  const qualityScore = asFiniteNumber(item.quality_score);
  const measuredMs = asFiniteNumber(item.measured_ms);
  const uptimePct = asFiniteNumber(item.uptime_pct);
  const capabilityId = asString(item.capability_id);
  const capabilityGroup = asString(item.capability_group);
  const tags = buildTags(capabilityGroup, capabilityId, qualityGrade);

  const payToMap = filterCoreNetworkRecord(asRecord(item.pay_to));
  const facilitatorsMap = filterCoreNetworkRecord(asRecord(item.facilitators));
  const accepts = buildAccepts(rawNetworks, atomicPrice, payToMap);

  const health: Record<string, unknown> = {
    status: healthStatus ?? (verifiedAlive === true ? "verified_alive" : "unknown"),
    ...(effectiveSafety === undefined ? {} : { safetyStatus: effectiveSafety }),
    ...(verifiedAlive === undefined ? {} : { verifiedAlive }),
    ...(measuredMs === undefined ? {} : { measuredMs }),
    ...(uptimePct === undefined ? {} : { uptimePct }),
  };

  const metadata: Record<string, unknown> = {
    engine: "x402Pilot",
    ...(priceUsd === undefined ? {} : { priceUsd }),
    ...(rawNetworks.length === 0 ? {} : { networks: rawNetworks }),
    ...(qualityGrade === undefined ? {} : { qualityGrade }),
    ...(qualityScore === undefined ? {} : { qualityScore }),
    ...(qualityVerified === undefined ? {} : { qualityVerified }),
    ...(capabilityId === undefined ? {} : { capabilityId }),
    ...(capabilityGroup === undefined ? {} : { capabilityGroup }),
    ...(tags === undefined ? {} : { tags }),
    health,
    ...(attestation === undefined ? {} : { attestation }),
    ...(payToMap === undefined ? {} : { payTo: payToMap }),
    ...(facilitatorsMap === undefined ? {} : { facilitators: facilitatorsMap }),
    ...(asRecord(item.quality_checks) === undefined ? {} : { qualityChecks: item.quality_checks }),
    ...(asRecord(item.purchase_protection) === undefined
      ? {}
      : { purchaseProtection: sanitizePurchaseProtection(asRecord(item.purchase_protection)) }),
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

/**
 * Map a `/api/discover/verify-handshake` response for `inspect()`.
 * Exact lookups intentionally return the listing even when x402Pilot marks it
 * unsafe, unverified, offline, or non-compliant, exposing those signals in `metadata`.
 */
export function mapX402PilotHandshake(
  value: unknown,
  sourceUrl: string,
  attestation?: X402PilotAttestationVerification,
): Listing | undefined {
  const body = asRecord(value);
  const resource = asHttpResource(body?.url);
  if (body === undefined || resource === undefined) return undefined;

  if (asString(body.error) === "not_found") {
    return undefined;
  }

  const safeToPay = typeof body.safe_to_pay === "boolean" ? body.safe_to_pay : undefined;
  const validUsdcRail =
    typeof body.valid_usdc_rail === "boolean" ? body.valid_usdc_rail : undefined;
  const protection = asRecord(body.purchase_protection);
  const livePriceUsd =
    asFiniteNumber(body.live_price_usd) ?? asFiniteNumber(protection?.pinned_max_price_usd);

  const rawNetworks = collectCoreNetworks(
    asStringArray(protection?.pinned_networks) ?? asStringArray(body.networks),
    asString(body.network),
  );
  const primaryNetwork = rawNetworks[0];
  const payToMap = filterCoreNetworkRecord(
    asRecord(protection?.pinned_pay_to) ?? asRecord(body.pay_to),
  );
  const atomicPrice = livePriceUsd !== undefined ? usdToAtomicUsdc(livePriceUsd) : undefined;
  const accepts = buildAccepts(rawNetworks, atomicPrice, payToMap);

  const signedClaims = attestation?.verified === true ? attestation.claims : undefined;
  const capabilityId = asString(body.capability_id);
  const qualityGrade = asString(signedClaims?.grade) ?? asString(body.quality_grade);
  const qualityScore = asFiniteNumber(body.quality_score);
  const qualityVerified =
    typeof body.quality_verified === "boolean" ? body.quality_verified : undefined;
  const safetyStatus = asString(signedClaims?.safety) ?? asString(body.safety_status);
  const settlementGuarantee = asString(body.settlement_guarantee);
  const withinBudget = typeof body.within_budget === "boolean" ? body.within_budget : undefined;
  const payToMatches = typeof body.pay_to_matches === "boolean" ? body.pay_to_matches : undefined;
  const qualityChecks = asRecord(body.quality_checks);
  const probeError = asString(body.error);

  const name =
    asString(body.title) ??
    (capabilityId !== undefined ? `x402Pilot (${capabilityId})` : hostname(resource.url));
  const description =
    asString(body.description) ??
    (qualityGrade !== undefined && livePriceUsd !== undefined
      ? `x402Pilot handshake-inspected endpoint (Grade ${qualityGrade}, $${livePriceUsd} USDC)`
      : undefined);
  const tags = buildTags(undefined, capabilityId, qualityGrade);

  const health: Record<string, unknown> = {
    status: safeToPay === true ? "verified_alive" : "degraded_or_blocked",
    ...(safetyStatus === undefined ? {} : { safetyStatus }),
    ...(safeToPay === undefined ? {} : { safeToPay }),
    ...(validUsdcRail === undefined ? {} : { validUsdcRail }),
    ...(payToMatches === undefined ? {} : { payToMatches }),
    ...(withinBudget === undefined ? {} : { withinBudget }),
    ...(probeError === undefined ? {} : { error: probeError }),
  };

  const metadata: Record<string, unknown> = {
    engine: "x402Pilot",
    ...(livePriceUsd === undefined ? {} : { priceUsd: livePriceUsd }),
    ...(rawNetworks.length === 0 ? {} : { networks: rawNetworks }),
    ...(capabilityId === undefined ? {} : { capabilityId }),
    ...(qualityGrade === undefined ? {} : { qualityGrade }),
    ...(qualityScore === undefined ? {} : { qualityScore }),
    ...(qualityVerified === undefined ? {} : { qualityVerified }),
    ...(settlementGuarantee === undefined ? {} : { settlementGuarantee }),
    ...(tags === undefined ? {} : { tags }),
    health,
    ...(attestation === undefined ? {} : { attestation }),
    ...(payToMap === undefined ? {} : { payTo: payToMap }),
    ...(qualityChecks === undefined ? {} : { qualityChecks }),
    ...(protection === undefined
      ? {}
      : { purchaseProtection: sanitizePurchaseProtection(protection) }),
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

function resolveCoreUsdcAsset(network: string): string | undefined {
  const canonical = getCanonicalX402Usdc(network);
  if (canonical !== undefined) {
    return canonical.usdc;
  }
  if (network === SOLANA_MAINNET_CAIP2 || network === X402_SOLANA_MAINNET_CAIP2) {
    return SOLANA_MAINNET_USDC;
  }
  return undefined;
}

function isCoreListedNetwork(network: string): boolean {
  return resolveCoreUsdcAsset(network) !== undefined || network === SOLANA_DEVNET_CAIP2;
}

function collectCoreNetworks(
  networks: readonly string[] | undefined,
  fallbackNetwork: string | undefined,
): string[] {
  const candidates = [
    ...(networks ?? []),
    ...(fallbackNetwork === undefined ? [] : [fallbackNetwork]),
  ];
  const seen = new Set<string>();
  const supported: string[] = [];
  for (const network of candidates) {
    if (!isCoreListedNetwork(network) || seen.has(network)) continue;
    seen.add(network);
    supported.push(network);
  }
  return supported;
}

function filterCoreNetworkRecord(
  record: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (record === undefined) return undefined;
  const entries = Object.entries(record).filter(([network]) => isCoreListedNetwork(network));
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function sanitizePurchaseProtection(
  protection: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (protection === undefined) return undefined;
  const pinnedNetworks = asStringArray(protection.pinned_networks)?.filter(isCoreListedNetwork);
  const pinnedPayTo = filterCoreNetworkRecord(asRecord(protection.pinned_pay_to));
  return {
    ...protection,
    ...(pinnedNetworks === undefined ? {} : { pinned_networks: pinnedNetworks }),
    ...(pinnedPayTo === undefined ? {} : { pinned_pay_to: pinnedPayTo }),
  };
}

function extractRawAttestation(
  record: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (record === undefined) return undefined;
  return (
    asRecord(record.attestation) ?? asRecord(asRecord(record.purchase_protection)?.attestation)
  );
}

async function fetchJwksKeys(jwksUrl: URL, fetchImpl: Fetch): Promise<JwksKeyCache | null> {
  try {
    const response = await fetchImpl(jwksUrl, {
      method: "GET",
      headers: { accept: "application/json" },
    });
    if (!response.ok) {
      return null;
    }
    const body = asRecord(await response.json());
    const keys = Array.isArray(body?.keys) ? body.keys : [];
    const imported: JwksKeyCache = new Map();
    for (const rawKey of keys) {
      const jwk = asRecord(rawKey);
      const kid = asString(jwk?.kid);
      const kty = asString(jwk?.kty);
      const crv = asString(jwk?.crv);
      const x = asString(jwk?.x);
      if (kid === undefined || kty !== "OKP" || crv !== "Ed25519" || x === undefined) {
        continue;
      }
      try {
        const cryptoKey = await globalThis.crypto.subtle.importKey(
          "jwk",
          { kty: "OKP", crv: "Ed25519", x },
          { name: "Ed25519" },
          false,
          ["verify"],
        );
        imported.set(kid, cryptoKey);
      } catch {
        // Ignore non-importable JWK entries while retaining valid sibling keys.
      }
    }
    return imported;
  } catch {
    return null;
  }
}

function decodeBase64Url(input: string): Uint8Array<ArrayBuffer> | undefined {
  if (!/^[A-Za-z0-9_-]+$/.test(input)) {
    return undefined;
  }
  const normalized = input.replace(/-/g, "+").replace(/_/g, "/");
  const padLength = (4 - (normalized.length % 4)) % 4;
  if (normalized.length % 4 === 1) {
    return undefined;
  }
  const binary = globalThis.atob(normalized + "=".repeat(padLength));
  const out = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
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
    if (!isCoreListedNetwork(network)) continue;
    const payTo = asString(payToMap?.[network]);
    const asset = resolveCoreUsdcAsset(network);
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
