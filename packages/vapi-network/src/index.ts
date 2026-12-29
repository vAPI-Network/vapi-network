export * as cli from "@vapi-network/cli";
export * as core from "@vapi-network/core";
export * as tasks from "@vapi-network/core/tasks";
export * as mcp from "@vapi-network/mcp";
export * as sources from "@vapi-network/sources";

export { createVapiClient, type VapiClient, type VapiClientOptions } from "./client.js";
export type { VapiTasks } from "./tasks.js";

export {
  DEFAULT_DISCOVERY_URL,
  DEFAULT_MARKETPLACE_DISCOVERY_URL,
  DEFAULT_REGISTRY_FALLBACKS,
  DEFAULT_REGISTRY_URL,
  getDefaultConfig,
} from "@vapi-network/core";
export { bazaarSource, localFileSource, vapiRegistrySource } from "@vapi-network/sources";
