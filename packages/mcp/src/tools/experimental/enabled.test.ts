import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { getDefaultConfig } from "@vapi-network/core";
import { privateKeyToAccount } from "viem/accounts";
import { afterEach, describe, expect, it } from "vitest";

import { startStdioServer } from "../../server.js";
import { experimentalEnabled } from "./enabled.js";

const PRIVATE_KEY = "0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function home(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "vapi-mcp-experimental-"));
  directories.push(directory);
  return directory;
}

describe("experimentalEnabled", () => {
  it("is off for an empty vAPI home", async () => {
    await expect(experimentalEnabled({ env: {}, home: await home() })).resolves.toBe(false);
  });

  it("is on with VAPI_EXPERIMENTAL=1 and off for any other value", async () => {
    const directory = await home();
    await expect(
      experimentalEnabled({ env: { VAPI_EXPERIMENTAL: "1" }, home: directory }),
    ).resolves.toBe(true);
    await expect(
      experimentalEnabled({ env: { VAPI_EXPERIMENTAL: "true" }, home: directory }),
    ).resolves.toBe(false);
  });

  it("is on when a swarm file exists, and ignores swarm lock files", async () => {
    const directory = await home();
    await mkdir(join(directory, "swarms"));
    await writeFile(join(directory, "swarms", ".team.lock"), "");
    await expect(experimentalEnabled({ env: {}, home: directory })).resolves.toBe(false);

    await writeFile(join(directory, "swarms", "team.json"), "{}");
    await expect(experimentalEnabled({ env: {}, home: directory })).resolves.toBe(true);
  });

  it("is on when an agent profile exists, even one that does not parse", async () => {
    const directory = await home();
    await mkdir(join(directory, "agents"));
    await writeFile(join(directory, "agents", "researcher.json"), "not json");
    await expect(experimentalEnabled({ env: {}, home: directory })).resolves.toBe(true);
  });

  it("is on when the state cannot be read", async () => {
    const directory = await home();
    await writeFile(join(directory, "swarms"), "a file where a directory belongs");
    await expect(experimentalEnabled({ env: {}, home: directory })).resolves.toBe(true);
  });
});

describe("startStdioServer", () => {
  it.each([
    ["an empty home", false, false],
    ["a swarm file", true, true],
  ])("registers the swarm tools for %s: %s", async (_label, withSwarm, expected) => {
    const directory = await home();
    if (withSwarm) {
      await mkdir(join(directory, "swarms"));
      await writeFile(join(directory, "swarms", "team.json"), "{}");
    }
    const server = await startStdioServer({
      account: privateKeyToAccount(PRIVATE_KEY),
      config: getDefaultConfig(),
      env: { VAPI_HOME: directory },
      fetchImpl: () => Promise.reject(new Error("The start test makes no network call.")),
    });
    try {
      const names = (await server.listTools()).tools.map((tool) => tool.name);
      expect(names.includes("swarm.status")).toBe(expected);
      expect(names.includes("accounts.send")).toBe(expected);
      expect(names).toContain("accounts.caps");
    } finally {
      await server.close();
    }
  });

  it("keeps an explicit experimental option over the vAPI home state", async () => {
    const directory = await home();
    await mkdir(join(directory, "swarms"));
    await writeFile(join(directory, "swarms", "team.json"), "{}");
    const server = await startStdioServer({
      account: privateKeyToAccount(PRIVATE_KEY),
      config: getDefaultConfig(),
      env: { VAPI_HOME: directory },
      experimental: false,
      fetchImpl: () => Promise.reject(new Error("The start test makes no network call.")),
    });
    try {
      const names = (await server.listTools()).tools.map((tool) => tool.name);
      expect(names.some((name) => name.startsWith("swarm."))).toBe(false);
    } finally {
      await server.close();
    }
  });
});
