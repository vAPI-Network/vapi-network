import { describe, expect, it, vi } from "vitest";

import {
  DEFAULT_NULLCLEAR_BASE_URL,
  fetchNullClearAgentScore,
  mapNullClearEndpoint,
  nullclearSource,
} from "./nullclear.js";

const SAMPLE_MANIFEST = {
  version: 1,
  x402Version: 2,
  treasuryAddress: "0xB586eFcCa41dF27ad3873BEcA54da0c30bf04d5c",
  endpoints: {
    stats: {
      path: "/v1/stats",
      method: "GET",
      description: "Public stats",
    },
    bazaarTokenSecurity: {
      path: "/v1/bazaar/token-security",
      method: "GET",
      payable: true,
      amountAtomic: "5000",
      description: "Solana pump.fun & 7-chain EVM token security audit.",
    },
    bazaarScanBatch: {
      path: "/v1/bazaar/scan-batch",
      method: "POST",
      payable: true,
      amountAtomic: "25000",
      description: "15-token batch pre-flight security firewall.",
    },
  },
};

describe("nullclearSource", () => {
  it("maps payable endpoints and skips non-payable entries", () => {
    expect(
      mapNullClearEndpoint("stats", SAMPLE_MANIFEST.endpoints.stats, {
        baseUrl: DEFAULT_NULLCLEAR_BASE_URL,
        sourceUrl: `${DEFAULT_NULLCLEAR_BASE_URL}/.well-known/x402`,
        payTo: SAMPLE_MANIFEST.treasuryAddress,
        network: "eip155:8453",
      }),
    ).toBeUndefined();

    const mapped = mapNullClearEndpoint(
      "bazaarTokenSecurity",
      SAMPLE_MANIFEST.endpoints.bazaarTokenSecurity,
      {
        baseUrl: DEFAULT_NULLCLEAR_BASE_URL,
        sourceUrl: `${DEFAULT_NULLCLEAR_BASE_URL}/.well-known/x402`,
        payTo: SAMPLE_MANIFEST.treasuryAddress,
        network: "eip155:8453",
      },
    );
    expect(mapped?.resource.url).toBe("https://api.nullclear.dev/v1/bazaar/token-security");
    expect(mapped?.price).toBe("$0.005");
    expect(mapped?.network).toBe("eip155:8453");
    expect(mapped?.accepts).toHaveLength(1);
    expect(mapped?.provenance[0]?.source).toBe("nullclear");
  });

  it("filters search results and inspects by URL or key name", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(SAMPLE_MANIFEST), { status: 200 }));
    const source = nullclearSource({ fetch: fetchMock });

    const all = await source.search();
    expect(all).toHaveLength(2);

    const solana = await source.search("pump.fun");
    expect(solana).toHaveLength(1);
    expect(solana[0]?.name).toBe("bazaarTokenSecurity");

    const inspected = await source.inspect("https://api.nullclear.dev/v1/bazaar/scan-batch");
    expect(inspected?.price).toBe("$0.025");
    expect(inspected?.method).toBe("POST");

    expect(await source.inspect("https://api.nullclear.dev/v1/missing")).toBeNull();
  });

  it("throws when the manifest returns a non-OK status", async () => {
    const fetchMock = vi.fn(async () => new Response("down", { status: 503, statusText: "Unavailable" }));
    const source = nullclearSource({ fetch: fetchMock });
    await expect(source.search()).rejects.toThrow("HTTP 503");
  });

  it("fetches and normalizes ERC-8004 agent reputation scores", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            success: true,
            agentId: "124595",
            chainId: 8453,
            score: 97,
            grade: "A",
            sybilFlags: [],
            wash_trade_flag: 0,
            metrics: { identityVerified: true, hasActiveKya: true },
            arbiterAddress: "0xfd74fF802EA0E735514C070AF04E0D6528deD145",
            arbiterSignature: "0xabc",
          }),
          { status: 200 },
        ),
    );

    const score = await fetchNullClearAgentScore(8453, "124595", { fetch: fetchMock });
    expect(score).toEqual({
      agentId: "124595",
      chainId: 8453,
      score: 97,
      grade: "A",
      sybilFlags: [],
      washTradeFlag: false,
      identityVerified: true,
      hasActiveKya: true,
      arbiterAddress: "0xfd74fF802EA0E735514C070AF04E0D6528deD145",
      arbiterSignature: "0xabc",
    });
  });

  it("returns null on 404 agent score lookup", async () => {
    const fetchMock = vi.fn(async () => new Response("not found", { status: 404 }));
    expect(await fetchNullClearAgentScore(8453, "999999", { fetch: fetchMock })).toBeNull();
  });
});