/**
 * Minimal direct-URL x402 v2 example using the vapi-network TypeScript SDK.
 *
 * Demonstrates calling external Base Mainnet (eip155:8453) x402 endpoints
 * directly by URL with a per-call maxPriceUsd cap — no API key or signup.
 *
 * Prerequisites:
 *   vapi setup                  # initialize local non-custodial wallet
 *   vapi balance                # confirm USDC balance on Base (>= $0.05)
 *
 * Run:
 *   pnpm build && node --experimental-strip-types examples/pay-direct-url.ts
 *   pnpm build && node --experimental-strip-types examples/pay-direct-url.ts domain stripe.com
 *   pnpm build && node --experimental-strip-types examples/pay-direct-url.ts sec AAPL
 *   pnpm build && node --experimental-strip-types examples/pay-direct-url.ts dossier stripe.com
 */

import { createVapiClient } from "vapi-network";

type Mode = "domain" | "sec" | "dossier";

const BASE_URL = "https://x402apis.dev";
const mode = (process.argv[2] as Mode | undefined) ?? "domain";
const target = process.argv[3] ?? (mode === "sec" ? "AAPL" : "stripe.com");
const account = process.env.VAPI_ACCOUNT;

async function main(): Promise<void> {
  const vapi = await createVapiClient(account ? { account } : undefined);

  if (mode === "domain") {
    // $0.01 USDC on Base — live DNS/MX/SPF/DMARC, RDAP age, HTTPS & 0-100 trust score
    const url = `${BASE_URL}/v1/domain-trust?domain=${encodeURIComponent(target)}`;
    const result = await vapi.call.pay({
      url,
      method: "GET",
      network: "base",
      maxPriceUsd: 0.02,
    });
    console.log(
      JSON.stringify(
        { mode, url, status: result.status, payment: result.payment, body: result.body },
        null,
        2,
      ),
    );
    return;
  }

  if (mode === "sec") {
    // $0.02 USDC on Base — live SEC EDGAR CIK, 10-K/10-Q/8-K filings & headline XBRL
    const url = `${BASE_URL}/v1/sec-snapshot?ticker=${encodeURIComponent(target)}`;
    const result = await vapi.call.pay({
      url,
      method: "GET",
      network: "base",
      maxPriceUsd: 0.03,
    });
    console.log(
      JSON.stringify(
        { mode, url, status: result.status, payment: result.payment, body: result.body },
        null,
        2,
      ),
    );
    return;
  }

  if (mode === "dossier") {
    // $0.025 USDC on Base — unified domain trust + SEC + site signals JSON
    const url = `${BASE_URL}/v1/company-dossier`;
    const ticker = process.argv[4];
    const payload = ticker ? { domain: target, ticker } : { domain: target };
    const result = await vapi.call.pay({
      url,
      method: "POST",
      body: JSON.stringify(payload),
      contentType: "application/json",
      network: "base",
      maxPriceUsd: 0.03,
    });
    console.log(
      JSON.stringify(
        { mode, url, status: result.status, payment: result.payment, body: result.body },
        null,
        2,
      ),
    );
    return;
  }

  throw new Error(`Unsupported mode "${mode}". Use: domain | sec | dossier`);
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
