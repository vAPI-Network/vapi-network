import { readdirSync } from "node:fs";

import { getVapiPaths, isMissingFile, swarmsDirectory } from "@vapi-network/core";

export type ExperimentalEnabledOptions = {
  env: NodeJS.ProcessEnv;
  home: string;
};

/**
 * Whether the MCP server lists agent, swarm and send tools. Reads directory
 * names only, so it needs no passphrase; a read error counts as enabled
 * because hiding the tools from an existing swarm user would strand them.
 */
export function experimentalEnabled({ env, home }: ExperimentalEnabledOptions): boolean {
  if (env.VAPI_EXPERIMENTAL === "1") return true;
  try {
    for (const directory of [swarmsDirectory(home), getVapiPaths(home).agentsDir]) {
      if (jsonFiles(directory).length > 0) return true;
    }
    return false;
  } catch {
    return true;
  }
}

function jsonFiles(directory: string): string[] {
  try {
    return readdirSync(directory).filter((name) => name.endsWith(".json"));
  } catch (error) {
    if (isMissingFile(error)) return [];
    throw error;
  }
}
