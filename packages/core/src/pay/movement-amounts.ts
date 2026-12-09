export const RELAY_MAX_PER_TRANSFER_ATOMIC = 50_000_000n;

export class AllocationError extends Error {
  constructor(
    readonly code: "invalid_amount" | "invalid_recipients" | "amount_too_small" | "invalid_weights",
    message: string,
  ) {
    super(message);
    this.name = "AllocationError";
  }
}

export function parseUsdCents(value: string | number): bigint {
  const raw = String(value);
  if (!/^\d+(?:\.\d{1,2})?$/.test(raw)) {
    throw new AllocationError("invalid_amount", "Enter a positive USDC amount in whole cents.");
  }
  const [whole = "0", fraction = ""] = raw.split(".");
  const cents = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0") || "0");
  if (cents <= 0n) {
    throw new AllocationError("invalid_amount", "Enter a positive USDC amount in whole cents.");
  }
  return cents;
}

export function formatUsdCents(cents: bigint): string {
  if (cents < 0n) throw new Error("USDC cents cannot be negative.");
  return `${cents / 100n}.${(cents % 100n).toString().padStart(2, "0")}`;
}
