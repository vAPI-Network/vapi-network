import type { VapiConfig } from "../config.js";
import type { VapiPaymentAccount } from "../wallet/keystore.js";
import { readUsdcBalance } from "../wallet/usdc-balance.js";
import { createPublicFetch, withDeadlineSignal } from "./net-guard.js";
import { configuredNetworkFor, formatUsdc, getNetworkDefinition } from "./networks.js";
import { isSvmPaymentRequirements, X402Error, type X402Quote } from "./x402.js";

const BALANCE_READ_TIMEOUT_MS = 2_000;

/**
 * Refuses a payment the paying account cannot cover, before anything is signed.
 * A failed balance read says nothing about the balance, so the payment goes on.
 */
export async function assertPayerFunds(args: {
  account: VapiPaymentAccount;
  quote: X402Quote;
  config: VapiConfig;
  signal: AbortSignal;
  wallet?: string;
  fetchImpl?: typeof fetch;
}): Promise<void> {
  const network = args.quote.accepted.network;
  const configured = configuredNetworkFor(args.config.networks, network);
  const address = isSvmPaymentRequirements(args.quote.accepted)
    ? args.account.solana?.address
    : args.account.address;
  if (configured === undefined || address === undefined) return;
  args.signal.throwIfAborted();
  const allowPrivateNetwork = args.config.allowPrivateNetwork ?? false;
  const deadline = new AbortController();
  const stop = () => deadline.abort();
  args.signal.addEventListener("abort", stop, { once: true });
  // A plain timer keeps the process alive; AbortSignal.timeout does not.
  const timer = setTimeout(stop, BALANCE_READ_TIMEOUT_MS);
  let balance: bigint | undefined;
  try {
    balance = await Promise.race([
      readUsdcBalance({
        network,
        configured,
        address,
        allowPrivateNetwork,
        fetchImpl: withDeadlineSignal(
          args.fetchImpl ?? createPublicFetch({ allowPrivateNetwork }),
          deadline.signal,
        ),
      }).catch(() => undefined),
      // A custom fetch may ignore its signal, so the deadline also ends the wait here.
      new Promise<undefined>((resolve) => {
        deadline.signal.addEventListener("abort", () => resolve(undefined), { once: true });
      }),
    ]);
  } finally {
    clearTimeout(timer);
    args.signal.removeEventListener("abort", stop);
  }
  args.signal.throwIfAborted();
  if (balance === undefined || balance >= args.quote.amountAtomic) return;
  throw new X402Error(
    "insufficient_usdc",
    `This payment needs $${formatUsdc(args.quote.amountAtomic)} USDC, but ${args.wallet ? `account ${args.wallet}` : "the wallet"} (${address}) holds $${formatUsdc(balance)} on ${getNetworkDefinition(network).name}. Nothing was signed and no money moved. Add USDC to that address, then try again.`,
  );
}
