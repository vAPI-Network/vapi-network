#!/usr/bin/env node
// Checks every row of ledger.json against Base mainnet. Read-only: it sends no transactions.
// Usage: node verify.mjs [rpc-url]   (default https://mainnet.base.org)
import { readFileSync } from "node:fs";

const RPC = process.argv[2] ?? process.env.BASE_RPC_URL ?? "https://mainnet.base.org";
const ledger = JSON.parse(readFileSync(new URL("./ledger.json", import.meta.url), "utf8"));

// keccak256("Funded(uint256,address)") and keccak256("Transfer(address,address,uint256)")
const FUNDED = "0x4d43fc3b3939ffa6d3af7a7099a731dae887cf31e7c94a6ef374e677e9a30d25";
const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const BALANCE_OF = "0x70a08231";

let requestId = 0;
async function rpc(method, params) {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(RPC, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++requestId, method, params }),
      });
      const body = await response.json();
      if (body.error) throw new Error(`${method}: ${body.error.message}`);
      return body.result;
    } catch (error) {
      if (attempt >= 5) throw error;
      await new Promise((resolve) => setTimeout(resolve, 400 * attempt));
    }
  }
}

const lower = (value) => value.toLowerCase();
const topicAddress = (topic) => `0x${topic.slice(26)}`;
const usdc = (baseUnits) => (Number(baseUnits) / 1e6).toFixed(2);

async function balanceOf(holder) {
  const data = `${BALANCE_OF}${"0".repeat(24)}${lower(holder).slice(2)}`;
  return BigInt(await rpc("eth_call", [{ to: ledger.usdc, data }, "latest"]));
}

async function checkTask(task) {
  const failures = [];
  const amount = BigInt(task.amountUsdcBaseUnits);

  const funding = await rpc("eth_getTransactionReceipt", [task.fundingTx]);
  const funded = funding?.logs.find(
    (log) => lower(log.address) === lower(task.newEscrow) && log.topics[0] === FUNDED,
  );
  if (funding?.status !== "0x1") failures.push("funding tx missing or reverted");
  else if (!funded) failures.push("no Funded event from the new escrow");
  else {
    if (lower(topicAddress(funded.topics[1])) !== lower(ledger.newPoster.wallet))
      failures.push(`new escrow funded by ${topicAddress(funded.topics[1])}`);
    if (BigInt(funded.data) !== amount) failures.push(`funded ${usdc(BigInt(funded.data))} USDC`);
  }

  const refund = await rpc("eth_getTransactionReceipt", [task.refundTx]);
  const refunded = refund?.logs.find(
    (log) =>
      lower(log.address) === lower(ledger.usdc) &&
      log.topics[0] === TRANSFER &&
      lower(topicAddress(log.topics[1])) === lower(task.oldEscrow) &&
      lower(topicAddress(log.topics[2])) === lower(ledger.oldPoster.wallet),
  );
  if (refund?.status !== "0x1") failures.push("refund tx missing or reverted");
  else if (!refunded) failures.push("no USDC transfer from the old escrow to the old poster");
  else if (BigInt(refunded.data) !== amount)
    failures.push(`refunded ${usdc(BigInt(refunded.data))} USDC`);

  const oldBalance = await balanceOf(task.oldEscrow);
  if (oldBalance !== 0n) failures.push(`old escrow still holds ${usdc(oldBalance)} USDC`);
  const newBalance = await balanceOf(task.newEscrow);

  return { task, failures, newBalance };
}

console.log(`RPC ${RPC}`);
console.log(`${ledger.tasks.length} tasks, ${usdc(ledger.totalUsdcBaseUnits)} USDC`);
console.log(`old poster ${ledger.oldPoster.wallet}, new poster ${ledger.newPoster.wallet}\n`);

let funded = 0n;
let refunded = 0n;
let failed = 0;
let stillHeld = 0;
for (const task of ledger.tasks) {
  const result = await checkTask(task);
  const amount = BigInt(task.amountUsdcBaseUnits);
  if (result.failures.length) {
    failed++;
    console.log(`FAIL ${task.newTaskId}: ${result.failures.join("; ")}`);
  } else {
    funded += amount;
    refunded += amount;
    console.log(`ok   ${task.oldTaskId} -> ${task.newTaskId}  ${usdc(amount).padStart(7)} USDC`);
  }
  if (result.newBalance === amount) stillHeld++;
}

const sum = ledger.tasks.reduce((total, task) => total + BigInt(task.amountUsdcBaseUnits), 0n);
console.log(`\nfunded by the new poster: ${usdc(funded)} USDC`);
console.log(`refunded to the old poster: ${usdc(refunded)} USDC`);
console.log(
  `new escrows that still hold their full amount today: ${stillHeld} of ${ledger.tasks.length}`,
);
console.log(`(a new escrow pays out once its task is done, so this count goes down over time)`);
if (sum !== BigInt(ledger.totalUsdcBaseUnits)) {
  console.log(
    `FAIL ledger total ${usdc(ledger.totalUsdcBaseUnits)} does not match the rows ${usdc(sum)}`,
  );
  failed++;
}
console.log(failed ? `\n${failed} check(s) failed` : `\nall ${ledger.tasks.length} tasks verified`);
process.exit(failed ? 1 : 0);
