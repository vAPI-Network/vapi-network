/**
 * Ask a model through vAPI Router with this machine's wallet: read today's
 * Compute and bought balance, then send one chat request.
 *
 * Run it with `pnpm example:router -- "hello"`. It uses the wallet
 * `vapi setup` created (`VAPI_WALLET` or the machine default), which must be
 * linked with `vapi login`. Pass a model id as the second argument; without
 * one it takes the first id `vapi router models` lists. The Router key stays
 * inside this process.
 */
import { createVapiClient } from "vapi-network";

const prompt = process.argv[2] ?? "Say hello in one short sentence.";

const vapi = await createVapiClient();
console.error(`Wallet: ${vapi.wallet.name} (${vapi.wallet.address})`);

const usage = await vapi.router.usage();
const balance = usage.balance === null ? "none" : `$${usage.balance.remainingUsd.toFixed(2)}`;
console.error(
  `Compute left today: $${usage.compute.remainingTodayUsd.toFixed(2)}, bought balance: ${balance}`,
);

const model = process.argv[3] ?? (await vapi.router.models())[0]?.id;
if (model === undefined) throw new Error("vAPI Router lists no models.");

const reply = await vapi.router.chat({
  model,
  messages: [{ role: "user", content: prompt }],
  max_tokens: 400,
});
// A configured automatic refill (`vapi router buy --auto`) can buy balance
// during a chat; its receipt is the proof of payment.
if (reply.refill) console.error("Router balance refilled:", reply.refill.receipt);
if (reply.finishReason === "length") console.error("The token limit cut the answer short.");
console.log(reply.content ?? "");
