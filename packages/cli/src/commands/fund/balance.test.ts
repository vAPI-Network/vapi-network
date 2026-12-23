import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  BASE_MAINNET_CAIP2,
  WalletStore,
  getDefaultConfig,
  writeDefaultConfig,
  type SecretStore,
} from "@vapi-network/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runCli } from "../../cli.js";

let home: string;
const entries = new Map<string, string>();
const secretStore: SecretStore = {
  available: true,
  platform: "darwin",
  description: "Test secret store",
  get: async (name) => entries.get(name),
  has: async (name) => entries.has(name),
  set: async (name, value) => {
    entries.set(name, value);
  },
  remove: async (name) => entries.delete(name),
};

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "vapi-cli-balance-"));
  vi.stubEnv("VAPI_HOME", home);
  await writeDefaultConfig(join(home, "config.json"), {});
  const store = await WalletStore.open(home, { secrets: secretStore });
  await store.create("main", {
    phrase:
      "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
  });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  entries.clear();
  await rm(home, { recursive: true, force: true });
});

async function balance({ json = false, gasFails = false, gasResult = "0x3782dace9d90000" } = {}) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const fetchImpl: typeof fetch = async (_input, init) => {
    const { id, method } = JSON.parse(String(init?.body)) as { id: number; method: string };
    if (method === "eth_call") {
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: `0x${2_500_000n.toString(16).padStart(64, "0")}`,
      });
    }
    if (method === "eth_getBalance") {
      return gasFails
        ? Response.json({
            jsonrpc: "2.0",
            id,
            error: { code: -32601, message: "RPC method unavailable" },
          })
        : Response.json({ jsonrpc: "2.0", id, result: gasResult });
    }
    throw new Error(`Unexpected RPC method: ${method}`);
  };
  const code = await runCli(
    ["balance", ...(json ? ["--json"] : [])],
    { stdout: (line) => stdout.push(line), stderr: (line) => stderr.push(line) },
    { env: { VAPI_HOME: home }, interactive: false, fetchImpl, secretStore },
  );
  expect(code).toBe(0);
  expect(stderr).toEqual([]);
  return stdout.join("\n");
}

describe("vapi balance", () => {
  it("prints ETH next to USDC on the Base row", async () => {
    expect(await balance()).toMatch(/Base mainnet \(eip155:8453\): 2\.5 USDC.*0\.25 ETH/u);
  });

  it("reports a failed gas read on the same row as the USDC amount", async () => {
    expect(await balance({ gasFails: true })).toMatch(
      /Base mainnet \(eip155:8453\): 2\.5 USDC.*ETH balance could not be read/u,
    );
  });

  it("reports an empty gas RPC result as unreadable in text", async () => {
    expect(await balance({ gasResult: "" })).toMatch(
      /Base mainnet \(eip155:8453\): 2\.5 USDC.*ETH balance could not be read/u,
    );
  });

  it("omits gas from the text row for an unregistered network", async () => {
    const network = "eip155:137";
    const config = getDefaultConfig({});
    config.networks = { [network]: config.networks[BASE_MAINNET_CAIP2]! };
    await writeFile(join(home, "config.json"), JSON.stringify(config));
    expect((await balance()).split("\n")).toContain(
      `${network} (${network}): 2.5 USDC (2500000 atomic)`,
    );
  });

  it.each([false, true])(
    "returns the USDC and gas fields in JSON (gas fails: %s)",
    async (gasFails) => {
      expect(JSON.parse(await balance({ json: true, gasFails }))).toEqual({
        wallet: "main",
        address: expect.stringMatching(/^0x[0-9a-f]{40}$/iu),
        balances: [
          {
            network: BASE_MAINNET_CAIP2,
            name: "Base mainnet",
            usdcAtomic: "2500000",
            usdc: "2.5",
            gasSymbol: "ETH",
            gasAtomic: gasFails ? null : "250000000000000000",
            gas: gasFails ? null : "0.25",
          },
        ],
      });
    },
  );
});
