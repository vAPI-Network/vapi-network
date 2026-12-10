import type { SpendCaps } from "../config.js";
import { SpendCapExceededError } from "../pay/spend-cap-exceeded.js";
import { formatUsdc } from "../pay/networks.js";
import type { RouterTopupTier, WalletName } from "../wallet/wallet-store.js";

/**
 * Refuses a tier the wallet's caps can never allow, before any request,
 * reservation or signature. The spend reservation still enforces today's
 * remaining budget when the purchase is paid. A manual buy runs it after
 * pending-purchase recovery; the CLI and MCP also run it before unlocking a
 * wallet that has no pending purchase, so a locked vault cannot hide the remedy.
 */
export function assertRouterTierWithinCaps(
  tierUsd: RouterTopupTier,
  caps: SpendCaps,
  wallet: WalletName,
): void {
  const amountAtomic = BigInt(tierUsd) * 1_000_000n;
  const perCallAtomic = BigInt(caps.perCallAtomic);
  const perDayAtomic = BigInt(caps.perDayAtomic);
  const amountUsd = String(tierUsd);
  if (amountAtomic > perCallAtomic) {
    throw new SpendCapExceededError({
      cap: "per_call",
      amountUsd,
      limitUsd: formatUsdc(perCallAtomic),
      perDayLimitUsd: formatUsdc(perDayAtomic),
      wallet,
    });
  }
  if (amountAtomic > perDayAtomic) {
    const limitUsd = formatUsdc(perDayAtomic);
    // The daily cap may never sit below the per-call cap, so raise it to cover both.
    const perDayUsd = amountAtomic >= perCallAtomic ? amountUsd : formatUsdc(perCallAtomic);
    const command = `vapi accounts caps ${wallet} --per-day ${perDayUsd}`;
    throw new SpendCapExceededError({
      cap: "per_day",
      amountUsd,
      limitUsd,
      wallet,
      command,
      message: `Blocked by the per-day spend cap of account ${wallet}: the $${amountUsd} Router tier exceeds the daily limit of $${limitUsd}. Nothing was signed. Raise it with: ${command}`,
    });
  }
}
