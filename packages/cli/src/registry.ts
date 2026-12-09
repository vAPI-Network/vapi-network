import { registryUrlFromDiscovery, type VapiConfig } from "@vapi-network/core";
import { API_KEY_ENV } from "@vapi-network/core/api-key";

export function noApiKeyMessage(baseUrl: string): string {
  return [
    "No vAPI API key on this machine.",
    `Create one in the console at ${apiKeyConsoleUrl(baseUrl).href}, then store it with vapi auth set-key.`,
    `In CI, set ${API_KEY_ENV} instead.`,
  ].join("\n");
}

/**
 * The registry behind the configured discovery URLs. `VAPI_REGISTRY_URL` has
 * already moved those by the time the config is loaded, so deriving the base
 * from them follows the env override, a self-hosted registry and a mount
 * prefix alike. A hand-edited discovery URL falls back to the shipped default.
 */
export function registryBaseUrl(config: VapiConfig): string {
  return registryUrlFromDiscovery(config.marketplaceDiscoveryUrl);
}

/** Appends one absolute path to the registry base, keeping any mount prefix. */
export function listingsUrl(baseUrl: string, path: string): URL {
  const url = new URL(baseUrl);
  url.search = "";
  url.hash = "";
  const prefix = url.pathname === "/" ? "" : url.pathname.replace(/\/+$/, "");
  url.pathname = `${prefix}${path}`;
  return url;
}

/** Where a person creates an API key: the Advanced section of the console's Connect page. */
export function apiKeyConsoleUrl(baseUrl: string): URL {
  const url = listingsUrl(baseUrl, "/connect");
  url.search = "advanced=keys";
  url.hash = "api-keys";
  return url;
}
