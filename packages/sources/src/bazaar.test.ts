import { readFile } from "node:fs/promises";

import { describe, expect, it, vi } from "vitest";

import { bazaarSource } from "./bazaar.js";

async function fixture(): Promise<unknown> {
  return JSON.parse(
    await readFile(new URL("./__fixtures__/bazaar-v2.json", import.meta.url), "utf8"),
  );
}

const lastEntry = "https://two.example/second";

// A 21-entry catalogue served 20 per page. `ignoreOffset` mimics a server that
// always returns the first page, and a null `total` one that does not report it.
function twoPageCatalog({
  ignoreOffset = false,
  total = 21,
}: { ignoreOffset?: boolean; total?: number | null } = {}) {
  const offsets: number[] = [];
  const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (input) => {
    const requested = Number(new URL(String(input)).searchParams.get("offset") ?? 0);
    offsets.push(requested);
    const offset = ignoreOffset ? 0 : requested;
    const urls =
      offset === 0
        ? Array.from({ length: 20 }, (_, i) => `https://one.example/entry/${i}`)
        : offset === 20
          ? [lastEntry]
          : [];
    return Response.json({
      items: urls.map((resource) => ({ resource, type: "http", x402Version: 2, accepts: [] })),
      pagination: { offset, limit: 20, total },
    });
  });
  return { fetchImpl, offsets };
}

describe("Bazaar source", () => {
  it("maps the public v2 fixture and tolerates absent optional fields", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(Response.json(await fixture()));

    const source = bazaarSource("https://facilitator.example/platform/v2/x402", {
      fetch: fetchImpl,
    });
    const listings = await source.search();

    expect(listings).toHaveLength(2);
    expect(listings[0]).toMatchObject({
      resource: {
        url: "https://weather.example/forecast",
        description: "Real-time weather forecast data.",
      },
      name: "Weather API",
      description: "Real-time weather forecast data.",
      method: "POST",
      network: "eip155:8453",
      price: "1000",
      metadata: {
        category: "data",
        provider: "Example Labs",
        tags: ["weather", "data"],
      },
      provenance: [
        {
          source: "bazaar",
          sourceUrl: "https://facilitator.example/platform/v2/x402/discovery/resources",
          ref: "https://weather.example/forecast",
        },
      ],
    });
    expect(listings[0]?.accepts).toHaveLength(1);
    expect(listings[1]).toMatchObject({
      resource: {
        url: "https://minimal.example/data",
        mimeType: "application/json",
      },
      name: "minimal.example",
      accepts: [],
    });
    expect(new URL(fetchImpl.mock.calls[0]![0] as URL).pathname).toBe(
      "/platform/v2/x402/discovery/resources",
    );
  });

  it("filters locally and inspects by resource URL", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => Response.json(await fixture()));
    const source = bazaarSource("https://facilitator.example/discovery/resources", {
      fetch: fetchImpl,
    });

    await expect(source.search("weather")).resolves.toHaveLength(1);
    await expect(source.inspect("https://minimal.example/data")).resolves.toMatchObject({
      resource: { url: "https://minimal.example/data" },
    });
    await expect(source.inspect("missing")).resolves.toBeNull();
  });

  it("reports facilitator errors", async () => {
    const source = bazaarSource("https://facilitator.example", {
      fetch: vi
        .fn<typeof fetch>()
        .mockResolvedValue(new Response(null, { status: 503, statusText: "Unavailable" })),
    });

    await expect(source.search()).rejects.toThrow(
      "x402 Bazaar discovery returned HTTP 503 Unavailable.",
    );
  });

  it("guards the default outbound transport", async () => {
    const source = bazaarSource("https://facilitator.example", {
      lookup: async () => ["127.0.0.1"],
    });

    await expect(source.search()).rejects.toThrow("allowPrivateNetwork true");
  });

  it("reads only the first page by default", async () => {
    const { fetchImpl, offsets } = twoPageCatalog();
    const source = bazaarSource("https://facilitator.example", { fetch: fetchImpl });

    await expect(source.search("second")).resolves.toEqual([]);
    await expect(source.inspect(lastEntry)).resolves.toBeNull();
    expect(offsets).toEqual([0, 0]);
  });

  it("follows pagination up to maxPages", async () => {
    const { fetchImpl, offsets } = twoPageCatalog();
    const source = bazaarSource("https://facilitator.example", { fetch: fetchImpl, maxPages: 2 });

    await expect(source.search("second")).resolves.toMatchObject([
      { resource: { url: lastEntry } },
    ]);
    await expect(source.inspect(lastEntry)).resolves.toMatchObject({
      resource: { url: lastEntry },
    });
    expect(offsets).toEqual([0, 20, 0, 20]);
    expect(new URL(fetchImpl.mock.calls[1]![0] as URL).searchParams.get("limit")).toBe("20");
  });

  it("stops inspecting at the first page with a match", async () => {
    const { fetchImpl, offsets } = twoPageCatalog();
    const source = bazaarSource("https://facilitator.example", { fetch: fetchImpl, maxPages: 2 });

    await expect(source.inspect("https://one.example/entry/3")).resolves.toMatchObject({
      resource: { url: "https://one.example/entry/3" },
    });
    expect(offsets).toEqual([0]);
  });

  it("stops when the server does not advance the offset", async () => {
    const { fetchImpl, offsets } = twoPageCatalog({ ignoreOffset: true });
    const source = bazaarSource("https://facilitator.example", { fetch: fetchImpl, maxPages: 5 });

    await expect(source.search()).resolves.toHaveLength(20);
    expect(offsets).toEqual([0, 20]);
  });

  it("stops at the total, or at an empty page when there is no total", async () => {
    const withTotal = twoPageCatalog();
    const withoutTotal = twoPageCatalog({ total: null });
    for (const { fetchImpl } of [withTotal, withoutTotal]) {
      const source = bazaarSource("https://facilitator.example", { fetch: fetchImpl, maxPages: 5 });
      await expect(source.search()).resolves.toHaveLength(21);
    }

    expect(withTotal.offsets).toEqual([0, 20]);
    expect(withoutTotal.offsets).toEqual([0, 20, 21]);
  });

  it("pages from the caller's offset and keeps the other query parameters", async () => {
    const requests: string[] = [];
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = new URL(String(input));
      requests.push(url.search);
      const offset = Number(url.searchParams.get("offset"));
      return Response.json({
        items: [0, 1].map((i) => ({ resource: `https://one.example/entry/${offset + i}` })),
        // This server caps the page size below the requested limit.
        pagination: { offset, limit: 2, total: 100 },
      });
    });
    const source = bazaarSource(
      "https://facilitator.example/discovery/resources?type=http&offset=40&limit=10",
      { fetch: fetchImpl, maxPages: 3 },
    );

    await source.search();
    expect(requests).toEqual([
      "?type=http&offset=40&limit=10",
      "?type=http&offset=42&limit=10",
      "?type=http&offset=44&limit=10",
    ]);
  });

  it("rejects a maxPages that is not a positive integer", () => {
    for (const maxPages of [0, -1, 1.5, Number.NaN]) {
      expect(() => bazaarSource("https://facilitator.example", { maxPages })).toThrow(
        "maxPages must be a positive integer",
      );
    }
  });
});
