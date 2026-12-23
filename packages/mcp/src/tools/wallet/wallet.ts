import {
  createNetworkPublicClient,
  createPublicFetch,
  formatUsdc,
  getRegisteredNetworkDefinition,
  isSolanaNetwork,
  NETWORK_RPC_TIMEOUT_MS,
  readSolanaGasBalance,
  readUsdcBalance,
  withDeadlineSignal,
  type LookupFn,
  type NetworkDefinition,
  type VapiPaymentAccount,
  type VapiConfig,
} from "@vapi-network/core";
import { formatUnits, getAddress, type Address } from "viem";

export type WalletBalance = {
  network: string;
  name: string;
  usdcAtomic: string | null;
  usdc: string | null;
  gasSymbol: NetworkDefinition["gasToken"] | null;
  gasAtomic: string | null;
  gas: string | null;
  error?: string;
};

/**
 * What a balance read needs to know about a wallet: its addresses, never its
 * keys. A `VapiPaymentAccount` satisfies this, and so does the summary the
 * wallet store reads out of a keystore without its passphrase — which is why
 * `wallet.balance` can name another wallet without unlocking anything.
 */
export type WalletAddresses = {
  address: Address;
  solana?: { address: string } | undefined;
};

export async function getWallet(
  account: Address | WalletAddresses | VapiPaymentAccount,
  config: VapiConfig,
  options: { fetchImpl?: typeof fetch; lookup?: LookupFn } = {},
): Promise<{ address: Address; balances: WalletBalance[] }> {
  const evmAddress = typeof account === "string" ? account : account.address;
  const balances = await Promise.all(
    Object.entries(config.networks).map(async ([network, configured]) => {
      const definition = getRegisteredNetworkDefinition(network);
      const row = {
        network,
        name: definition?.name ?? network,
        gasSymbol: definition?.gasToken ?? null,
      };
      const gasDeadline = new AbortController();
      let gasTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        const balanceAddress = isSolanaNetwork(network)
          ? typeof account === "string"
            ? undefined
            : account.solana?.address
          : evmAddress;
        if (!balanceAddress) {
          throw new Error(
            "Solana is not enabled in this keystore. Run vapi accounts --enable solana first.",
          );
        }
        const query = {
          network,
          configured,
          address: balanceAddress,
          allowPrivateNetwork: config.allowPrivateNetwork,
          ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
          ...(options.lookup ? { lookup: options.lookup } : {}),
        };
        const [amount, gas] = await Promise.all([
          readUsdcBalance(query),
          definition === undefined || definition.gasToken === "USDC"
            ? null
            : Promise.race([
                // Bound the entire read even if the transport retries or fetch ignores abort.
                new Promise<null>((resolve) => {
                  gasTimer = setTimeout(() => {
                    resolve(null);
                    gasDeadline.abort();
                  }, NETWORK_RPC_TIMEOUT_MS);
                }),
                readGasBalance(query, gasDeadline.signal).catch(() => null),
              ]),
        ]);
        return {
          ...row,
          usdcAtomic: amount.toString(),
          usdc: formatUsdc(amount),
          gasAtomic: gas?.toString() ?? null,
          gas:
            gas === null || definition === undefined
              ? null
              : formatUnits(gas, definition.gasTokenDecimals),
        } satisfies WalletBalance;
      } catch (error) {
        return {
          ...row,
          usdcAtomic: null,
          usdc: null,
          gasAtomic: null,
          gas: null,
          error: error instanceof Error ? error.message : String(error),
        } satisfies WalletBalance;
      } finally {
        clearTimeout(gasTimer);
        gasDeadline.abort();
      }
    }),
  );
  return { address: evmAddress, balances };
}

async function readGasBalance(
  query: Parameters<typeof readUsdcBalance>[0],
  deadline: AbortSignal,
): Promise<bigint> {
  const networkOptions = {
    allowPrivateNetwork: query.allowPrivateNetwork ?? false,
    ...(query.lookup ? { lookup: query.lookup } : {}),
  };
  if (isSolanaNetwork(query.network)) {
    return await readSolanaGasBalance({
      ...query,
      fetchImpl: withDeadlineSignal(query.fetchImpl ?? createPublicFetch(networkOptions), deadline),
    });
  }
  const client = createNetworkPublicClient(query.network, query.configured, {
    ...networkOptions,
    ...(query.fetchImpl ? { fetch: query.fetchImpl } : {}),
  });
  // Pass the deadline to the transport so it cancels retry backoff as well as requests.
  const balance = await client.request(
    { method: "eth_getBalance", params: [getAddress(query.address), "latest"] },
    { signal: deadline },
  );
  if (typeof balance !== "string" || !/^0x[0-9a-fA-F]+$/u.test(balance)) {
    throw new Error("Expected a hex quantity from eth_getBalance.");
  }
  return BigInt(balance);
}
