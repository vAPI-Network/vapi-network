import {
  BASE_MAINNET_CAIP2,
  getCanonicalX402Usdc,
  SOLANA_MAINNET_USDC,
  X402_SOLANA_MAINNET_CAIP2,
} from "@vapi-network/core";
import { describe, expect, it, vi } from "vitest";

import { mapX402PilotProvider, x402pilotSource } from "./x402pilot.js";

const TEST_NOW = new Date("2026-12-12T18:00:00.000Z");
const TEST_NOW_SEC = Math.floor(TEST_NOW.getTime() / 1000);
const TEST_KID = "x402pilot-ed25519-test-v1";

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return globalThis.btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function requestUrl(input: string | URL | Request): URL {
  return new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
}

async function createEd25519TestSigner() {
  const pair = (await globalThis.crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const publicJwk = await globalThis.crypto.subtle.exportKey("jwk", pair.publicKey);

  const jwksDocument = {
    issuer: "https://apix402data.com",
    engine: "x402Pilot",
    keys: [
      {
        kty: "OKP",
        crv: "Ed25519",
        use: "sig",
        alg: "EdDSA",
        kid: TEST_KID,
        x: publicJwk.x,
      },
    ],
  };

  async function signAttestation(claims: Record<string, unknown>) {
    const payloadBytes = new TextEncoder().encode(JSON.stringify(claims));
    const sigBuffer = await globalThis.crypto.subtle.sign("Ed25519", pair.privateKey, payloadBytes);
    return {
      kid: TEST_KID,
      alg: "EdDSA",
      iat: claims.iat,
      exp: claims.exp,
      payload_b64u: toBase64Url(payloadBytes),
      sig_b64u: toBase64Url(new Uint8Array(sigBuffer)),
      jwks_url: "https://apix402data.com/.well-known/x402pilot-jwks.json",
    };
  }

  return { jwksDocument, signAttestation };
}

describe("x402Pilot source", () => {
  it("verifies Ed25519 JWKS attestations, reuses core USDC constants, and omits non-core networks", async () => {
    const { jwksDocument, signAttestation } = await createEd25519TestSigner();
    const endpointUrl = "https://apix402data.com/api/solana/priority-fee";
    const attestation = await signAttestation({
      iss: "https://apix402data.com",
      sub: endpointUrl,
      grade: "A+",
      safety: "verified_safe",
      max_price_usd: 0.001,
      iat: TEST_NOW_SEC - 10,
      exp: TEST_NOW_SEC + 290,
    });

    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockImplementation(async (input: string | URL | Request) => {
        const url = requestUrl(input);
        if (url.pathname === "/.well-known/x402pilot-jwks.json") {
          return Response.json(jwksDocument);
        }
        if (url.pathname === "/api/free/discover") {
          return Response.json({
            providers: [
              {
                url: endpointUrl,
                title: "Solana Priority Fees",
                description: "Pre-warmed Solana priority fees and Jito tip floor.",
                method: "GET",
                price_usd: 0.001,
                networks: [
                  BASE_MAINNET_CAIP2,
                  X402_SOLANA_MAINNET_CAIP2,
                  "eip155:137",
                  "eip155:42161",
                ],
                pay_to: {
                  [BASE_MAINNET_CAIP2]: "0x76E142933e3ca09d3108BFa02facfEc7abD879ff",
                  [X402_SOLANA_MAINNET_CAIP2]: "8MfjctyAXm98LbKbZU4D6xrmv2miby5P2GvSaZcgNjdV",
                  "eip155:137": "0x76E142933e3ca09d3108BFa02facfEc7abD879ff",
                },
                health_status: "verified_alive",
                safety_status: "verified_safe",
                verified_alive: true,
                quality_grade: "A+",
                quality_score: 94.2,
                quality_verified: true,
                purchase_protection: {
                  attestation,
                  pinned_networks: [BASE_MAINNET_CAIP2, X402_SOLANA_MAINNET_CAIP2, "eip155:137"],
                },
              },
            ],
          });
        }
        return new Response(null, { status: 404 });
      });

    const source = x402pilotSource({
      fetch: fetchImpl,
      now: () => TEST_NOW,
    });
    const listings = await source.search("solana");

    expect(listings).toHaveLength(1);
    const first = listings[0];
    expect(first).toMatchObject({
      resource: { url: endpointUrl },
      name: "Solana Priority Fees",
      method: "GET",
      network: BASE_MAINNET_CAIP2,
      price: "1000",
      metadata: {
        qualityGrade: "A+",
        networks: [BASE_MAINNET_CAIP2, X402_SOLANA_MAINNET_CAIP2],
        attestation: {
          verified: true,
          kid: TEST_KID,
        },
      },
    });
    expect(first?.accepts).toEqual([
      {
        scheme: "exact",
        network: BASE_MAINNET_CAIP2,
        amount: "1000",
        asset: getCanonicalX402Usdc(BASE_MAINNET_CAIP2)?.usdc,
        payTo: "0x76E142933e3ca09d3108BFa02facfEc7abD879ff",
        maxTimeoutSeconds: 300,
      },
      {
        scheme: "exact",
        network: X402_SOLANA_MAINNET_CAIP2,
        amount: "1000",
        asset: SOLANA_MAINNET_USDC,
        payTo: "8MfjctyAXm98LbKbZU4D6xrmv2miby5P2GvSaZcgNjdV",
        maxTimeoutSeconds: 300,
      },
    ]);
  });

  it("leaves unsafe, tampered-signature, and outage filtering to caller SourceSearchOptions", async () => {
    const { jwksDocument, signAttestation } = await createEd25519TestSigner();
    const tampered = await signAttestation({
      iss: "https://apix402data.com",
      sub: "https://other.example/wrong-subject",
      grade: "A+",
      safety: "verified_safe",
      iat: TEST_NOW_SEC - 5,
      exp: TEST_NOW_SEC + 295,
    });

    const discoverBody = {
      providers: [
        {
          url: "https://unsafe.example/api",
          title: "Flagged API",
          method: "POST",
          price_usd: 0.01,
          networks: [BASE_MAINNET_CAIP2],
          health_status: "verified_alive",
          safety_status: "quarantined",
          verified_alive: true,
          quality_grade: "F",
          quality_verified: false,
        },
        {
          url: "https://tampered.example/api",
          title: "Mismatched Subject API",
          method: "GET",
          price_usd: 0.002,
          networks: [BASE_MAINNET_CAIP2],
          health_status: "verified_alive",
          safety_status: "verified_safe",
          verified_alive: true,
          quality_grade: "B",
          quality_verified: true,
          purchase_protection: { attestation: tampered },
        },
        {
          url: "https://offline.example/api",
          title: "Offline API",
          method: "GET",
          price_usd: 0.002,
          networks: [BASE_MAINNET_CAIP2],
          health_status: "offline",
          safety_status: "verified_safe",
          verified_alive: false,
          quality_grade: "C",
          quality_verified: true,
        },
      ],
    };

    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockImplementation(async (input: string | URL | Request) => {
        const url = requestUrl(input);
        if (url.pathname === "/.well-known/x402pilot-jwks.json") {
          return Response.json(jwksDocument);
        }
        return Response.json(discoverBody);
      });

    const source = x402pilotSource({ fetch: fetchImpl, now: () => TEST_NOW });

    await expect(source.search("api")).resolves.toHaveLength(0);

    const withUnverified = await source.search("api", { includeUnverified: true });
    expect(withUnverified.map((item) => item.resource.url)).toEqual([
      "https://unsafe.example/api",
      "https://tampered.example/api",
    ]);
    expect(withUnverified[0]?.metadata).toMatchObject({
      qualityGrade: "F",
      health: { safetyStatus: "quarantined" },
    });
    expect(withUnverified[1]?.metadata).toMatchObject({
      attestation: { verified: false, reason: "subject_mismatch" },
    });

    const withOutage = await source.search("api", { includeOutage: true });
    expect(withOutage.map((item) => item.resource.url)).toEqual(["https://offline.example/api"]);
  });

  it.each([
    [undefined, "quarantined"],
    ["verified_safe", "quarantined"],
    ["quarantined", "verified_safe"],
  ])("respects both catalogue (%s) and signed (%s) flags in search", (raw, signed) => {
    const item = { url: "https://service.example", safety_status: raw, quality_verified: true };
    const source = "https://source.example";
    const attestation = { verified: true, claims: { safety: signed } };
    expect(mapX402PilotProvider(item, source, undefined, attestation)).toBeUndefined();
    expect(
      mapX402PilotProvider(item, source, { includeUnverified: true }, attestation),
    ).toMatchObject({ metadata: { health: { safetyStatus: "quarantined" } } });
  });

  it("never hides an exact inspect() reference even when trust, rail, or signature checks fail", async () => {
    const { jwksDocument } = await createEd25519TestSigner();
    const targetUrl = "https://flagged-seller.example/paywall";

    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockImplementation(async (input: string | URL | Request) => {
        const url = requestUrl(input);
        if (url.pathname === "/.well-known/x402pilot-jwks.json") {
          return Response.json(jwksDocument);
        }
        if (url.pathname === "/api/discover/verify-handshake") {
          return Response.json({
            url: targetUrl,
            safe_to_pay: false,
            valid_usdc_rail: false,
            safety_status: "blocked",
            quality_grade: "F",
            quality_score: 12,
            quality_verified: false,
            purchase_protection: {
              attestation: {
                kid: TEST_KID,
                alg: "EdDSA",
                payload_b64u: "e30",
                sig_b64u:
                  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
              },
            },
          });
        }
        return new Response(null, { status: 404 });
      });

    const source = x402pilotSource({ fetch: fetchImpl, now: () => TEST_NOW });
    const inspected = await source.inspect(targetUrl);

    expect(inspected).not.toBeNull();
    expect(inspected).toMatchObject({
      resource: { url: targetUrl },
      metadata: {
        qualityGrade: "F",
        qualityVerified: false,
        health: {
          status: "degraded_or_blocked",
          safetyStatus: "blocked",
          safeToPay: false,
          validUsdcRail: false,
        },
        attestation: {
          verified: false,
          reason: "invalid_signature",
        },
      },
    });
    await expect(source.inspect("not-a-url")).resolves.toBeNull();
  });

  it("falls back when /api/free/discover is rate-limited and guards private-network fetches", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockImplementation(async (input: string | URL | Request) => {
        const url = requestUrl(input);
        if (url.pathname === "/api/free/discover") {
          return new Response(null, { status: 429, statusText: "Too Many Requests" });
        }
        if (url.pathname === "/p") {
          return Response.json({
            capabilities: [
              {
                canonical_url: "https://apix402data.com/api/chain/gas",
                title: "EVM Gas Oracle",
                method: "GET",
                price_usd: 0.002,
                networks: [BASE_MAINNET_CAIP2],
                quality_grade: "A",
              },
            ],
          });
        }
        return new Response(null, { status: 404 });
      });

    const fallbackSource = x402pilotSource({ fetch: fetchImpl });
    const results = await fallbackSource.search("gas");
    expect(results).toHaveLength(1);
    expect(results[0]?.resource.url).toBe("https://apix402data.com/api/chain/gas");

    const guardedSource = x402pilotSource({
      lookup: async () => ["127.0.0.1"],
    });
    await expect(guardedSource.search("gas")).rejects.toThrow("allowPrivateNetwork true");
  });
});
