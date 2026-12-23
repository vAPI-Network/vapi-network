import {
  ARC_MAINNET_CAIP2,
  BASE_MAINNET_CAIP2,
  SOLANA_MAINNET_CAIP2,
  getDefaultConfig,
} from "@vapi-network/core";
import { afterEach, describe, expect, it, vi } from "vitest";

import { walletBalanceTool } from "./accounts-view.js";
import { getWallet } from "./wallet.js";

const address = "0x1111111111111111111111111111111111111111";
const solanaAddress = "11111111111111111111111111111111";
const baseRow = {
  network: BASE_MAINNET_CAIP2,
  name: "Base mainnet",
  usdcAtomic: "2500000",
  usdc: "2.5",
  gasSymbol: "ETH",
};

function rpc(
  options: {
    gas?: "fail" | "hang" | "throttle";
    gasResult?: string | number;
    usdcFails?: boolean;
    usdcGate?: Promise<void>;
  } = {},
) {
  const methods: string[] = [];
  const fetchImpl = vi.fn<typeof fetch>(async (_input, init) => {
    const { id, method } = JSON.parse(String(init?.body)) as { id: number; method: string };
    methods.push(method);
    const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
    const fail = () =>
      Response.json({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: "RPC method unavailable" },
      });
    switch (method) {
      case "eth_call":
        await options.usdcGate;
        return options.usdcFails ? fail() : reply(`0x${2_500_000n.toString(16).padStart(64, "0")}`);
      case "eth_getBalance":
        if (options.gas === "hang") return await new Promise<Response>(() => {});
        if (options.gas === "throttle") {
          return new Response("Rate limited", {
            status: 429,
            headers: { "Retry-After": "600" },
          });
        }
        return options.gas === "fail" ? fail() : reply(options.gasResult ?? "0x3782dace9d90000");
      case "getTokenAccountsByOwner":
        return reply({ value: [] });
      case "getBalance":
        return reply({ value: 1_250_000_000 });
      default:
        throw new Error(`Unexpected RPC method: ${method}`);
    }
  });
  return { fetchImpl, methods };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("getWallet gas balances", () => {
  it("adds the Base gas amount without changing the existing USDC fields", async () => {
    const f = rpc();
    expect(await getWallet(address, getDefaultConfig({}), f)).toEqual({
      address,
      balances: [{ ...baseRow, gasAtomic: "250000000000000000", gas: "0.25" }],
    });
    expect(f.methods.sort()).toEqual(["eth_call", "eth_getBalance"]);
  });

  it("keeps the USDC amount when the gas RPC fails", async () => {
    const f = rpc({ gas: "fail" });
    expect((await getWallet(address, getDefaultConfig({}), f)).balances).toEqual([
      { ...baseRow, gasAtomic: null, gas: null },
    ]);
    expect(f.methods.sort()).toEqual(["eth_call", "eth_getBalance"]);
  });

  it("reads a zero-padded gas result as its value", async () => {
    const f = rpc({ gasResult: "0x00" });
    expect((await getWallet(address, getDefaultConfig({}), f)).balances).toEqual([
      { ...baseRow, gasAtomic: "0", gas: "0" },
    ]);
  });

  it.each(["", "12", 12, "0x"])(
    "treats a malformed gas result %j as unreadable",
    async (gasResult) => {
      const f = rpc({ gasResult });
      expect((await getWallet(address, getDefaultConfig({}), f)).balances).toEqual([
        { ...baseRow, gasAtomic: null, gas: null },
      ]);
    },
  );

  it("reports unknown gas for an unregistered EVM network without a native read", async () => {
    const f = rpc();
    const network = "eip155:137";
    const config = getDefaultConfig({});
    config.networks = { [network]: config.networks[BASE_MAINNET_CAIP2]! };
    const wallet = await getWallet(address, config, f);
    expect.soft(f.methods).toEqual(["eth_call"]);
    expect(wallet.balances).toEqual([
      { ...baseRow, network, name: network, gasSymbol: null, gasAtomic: null, gas: null },
    ]);
    expect(walletBalanceTool.outputSchema.safeParse({ wallet: "main", ...wallet }).success).toBe(
      true,
    );
  });

  it("starts both reads together and bounds a gas RPC that ignores abort", async () => {
    vi.useFakeTimers();
    let releaseUsdc!: () => void;
    const usdcGate = new Promise<void>((resolve) => {
      releaseUsdc = resolve;
    });
    const f = rpc({ gas: "hang", usdcGate });
    const pending = getWallet(address, getDefaultConfig({}), f);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.methods.sort()).toEqual(["eth_call", "eth_getBalance"]);
    const done = vi.fn();
    void pending.then(done);
    await vi.advanceTimersByTimeAsync(1_000);
    releaseUsdc();
    await vi.advanceTimersByTimeAsync(9_000);
    expect(done).toHaveBeenCalledWith({
      address,
      balances: [{ ...baseRow, gasAtomic: null, gas: null }],
    });
  });

  it("cancels the gas RPC retry timer at the read deadline", async () => {
    vi.useFakeTimers();
    const f = rpc({ gas: "throttle" });
    const pending = getWallet(address, getDefaultConfig({}), f);
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await pending).balances).toEqual([{ ...baseRow, gasAtomic: null, gas: null }]);
    expect(f.methods.sort()).toEqual(["eth_call", "eth_getBalance"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("preserves the USDC error row and clears the gas amount when USDC fails", async () => {
    const f = rpc({ usdcFails: true });
    const wallet = await getWallet(address, getDefaultConfig({}), f);
    expect(wallet.balances).toEqual([
      {
        ...baseRow,
        usdcAtomic: null,
        usdc: null,
        gasAtomic: null,
        gas: null,
        error: expect.stringContaining("RPC method unavailable"),
      },
    ]);
  });

  it("identifies Arc gas as USDC and issues no native balance request", async () => {
    const f = rpc();
    const config = getDefaultConfig({}, { networks: ["arc"] });
    expect((await getWallet(address, config, f)).balances).toEqual([
      {
        ...baseRow,
        network: ARC_MAINNET_CAIP2,
        name: "Arc mainnet",
        gasSymbol: "USDC",
        gasAtomic: null,
        gas: null,
      },
    ]);
    expect(f.methods).toEqual(["eth_call"]);
  });

  it("reads a Solana address in lamports and formats SOL", async () => {
    const f = rpc();
    const config = getDefaultConfig({}, { networks: ["solana"] });
    expect(
      (await getWallet({ address, solana: { address: solanaAddress } }, config, f)).balances,
    ).toEqual([
      {
        network: SOLANA_MAINNET_CAIP2,
        name: "Solana mainnet",
        usdcAtomic: "0",
        usdc: "0",
        gasSymbol: "SOL",
        gasAtomic: "1250000000",
        gas: "1.25",
      },
    ]);
    expect(f.methods.sort()).toEqual(["getBalance", "getTokenAccountsByOwner"]);
  });
});
