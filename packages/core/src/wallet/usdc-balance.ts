import { getAddress } from "viem";

import type { AgentCashConfig } from "../config.js";
import {
  createNetworkPublicClient,
  getNetworkDefinition,
  isSolanaNetwork,
  usesUsdcGas,
} from "../pay/networks.js";
import type { LookupFn } from "../pay/net-guard.js";
import { readSolanaUsdcBalance } from "./svm.js";

export const ERC20_ABI = [
  {
    type: "function",
    name: "balanceOf",
    stateMutability: "view",
    inputs: [{ name: "account", type: "address" }],
    outputs: [{ name: "balance", type: "uint256" }],
  },
  {
    type: "function",
    name: "transfer",
    stateMutability: "nonpayable",
    inputs: [
      { name: "to", type: "address" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [{ name: "success", type: "bool" }],
  },
] as const;

export async function readUsdcBalance(args: {
  network: string;
  configured: AgentCashConfig["networks"][string];
  address: string;
  allowPrivateNetwork?: boolean;
  fetchImpl?: typeof fetch;
  lookup?: LookupFn;
}): Promise<bigint> {
  if (isSolanaNetwork(args.network)) {
    return await readSolanaUsdcBalance({
      network: args.network,
      configured: args.configured,
      address: args.address,
      allowPrivateNetwork: args.allowPrivateNetwork,
      ...(args.fetchImpl ? { fetchImpl: args.fetchImpl } : {}),
      ...(args.lookup ? { lookup: args.lookup } : {}),
    });
  }
  const client = createNetworkPublicClient(args.network, args.configured, {
    allowPrivateNetwork: args.allowPrivateNetwork,
    ...(args.fetchImpl ? { fetch: args.fetchImpl } : {}),
    ...(args.lookup ? { lookup: args.lookup } : {}),
  });
  return await client.readContract({
    address: getAddress(
      usesUsdcGas(args.network) ? getNetworkDefinition(args.network).usdc : args.configured.usdc,
    ),
    abi: ERC20_ABI,
    functionName: "balanceOf",
    args: [getAddress(args.address)],
  });
}
