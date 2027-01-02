import { describe, expect, it } from "vitest";

import { fundingPageUrl, registryUrlFromDiscovery, resolveRegistryUrl } from "./onramp.js";

const ADDRESS = "0x1111111111111111111111111111111111111111";

describe("fundingPageUrl", () => {
  it("points at the hosted funding page for one address", () => {
    expect(fundingPageUrl("https://registry.example", ADDRESS)).toBe(
      `https://registry.example/fund/${ADDRESS}`,
    );
  });

  it("keeps a mount prefix and drops a trailing slash, query and fragment", () => {
    expect(fundingPageUrl("https://registry.example/base/?a=1#top", ADDRESS)).toBe(
      `https://registry.example/base/fund/${ADDRESS}`,
    );
  });

  it("prefills the requested amount", () => {
    expect(fundingPageUrl("https://registry.example", ADDRESS, { amount: 25 })).toBe(
      `https://registry.example/fund/${ADDRESS}?amount=25`,
    );
  });

  it("rejects anything that is not an EVM address", () => {
    expect(() => fundingPageUrl("https://registry.example", "not-an-address")).toThrow(
      "0x-prefixed EVM address",
    );
    expect(() => fundingPageUrl("https://registry.example", `${ADDRESS}00`)).toThrow(
      "0x-prefixed EVM address",
    );
  });

  it("rejects a non-positive amount", () => {
    expect(() => fundingPageUrl("https://registry.example", ADDRESS, { amount: 0 })).toThrow(
      "greater than zero",
    );
  });

  it("rejects an unusable registry URL", () => {
    expect(() => fundingPageUrl("registry.example", ADDRESS)).toThrow();
  });
});

describe("resolveRegistryUrl", () => {
  it("prefers VAPI_REGISTRY_URL over the shipped default", () => {
    expect(resolveRegistryUrl({ VAPI_REGISTRY_URL: " https://staging.example " })).toBe(
      "https://staging.example",
    );
    expect(resolveRegistryUrl({})).toBe("https://api.vapinetwork.ai");
  });
});

describe("registryUrlFromDiscovery", () => {
  it("takes the registry from a configured discovery endpoint", () => {
    expect(registryUrlFromDiscovery("https://registry.example/api/call/discovery/?q=1#x", {})).toBe(
      "https://registry.example/",
    );
    expect(registryUrlFromDiscovery("https://example.org/vapi/api/call/discovery", {})).toBe(
      "https://example.org/vapi",
    );
    expect(
      registryUrlFromDiscovery("https://registry.example/api/marketplace/discovery/?q=1#x", {}),
    ).toBe("https://registry.example/");
    expect(registryUrlFromDiscovery("https://example.org/vapi/api/marketplace/discovery", {})).toBe(
      "https://example.org/vapi",
    );
  });

  it("falls back to the environment or the default for anything else", () => {
    const env = { VAPI_REGISTRY_URL: "https://override.example" };
    expect(registryUrlFromDiscovery("https://example.org/other", env)).toBe(
      "https://override.example",
    );
    expect(registryUrlFromDiscovery("not a url", {})).toBe(resolveRegistryUrl({}));
  });
});
