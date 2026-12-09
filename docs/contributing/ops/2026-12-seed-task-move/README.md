# Seed task move, 7 December 2026

On 7 December 2026 vAPI moved its 59 open seed tasks from the `vapi-seed` account to the official
`vapi_network` account. Every task kept its title, brief, amount, deadline and proof rules.
Every pending offer moved with its task, and providers had nothing to do.

|                | Before                                       | After                                        |
| -------------- | -------------------------------------------- | -------------------------------------------- |
| Poster account | `vapi-seed`                                  | `vapi_network`                               |
| Poster wallet  | `0xf13b2b0b746466b1b839e3bb707cc9353b78fca9` | `0xf6997435ca8dd50d9e9e794320ec87379dceb09c` |
| Tasks          | 59                                           | 59                                           |
| Escrowed USDC  | 905.00                                       | 905.00                                       |

## What happened per task

1. A copy of the task was created on `vapi_network` with the same terms.
2. The old task was cancelled. Its escrow refunded the full amount to the `vapi-seed` wallet.
3. The refunds went on to the `vapi_network` wallet.
4. The new task was funded from the `vapi_network` wallet into a new escrow.
5. The pending offers and the public questions and answers moved to the new task. The old task page
   now points to the new one.

No task changed hands, and no USDC left vAPI's own two wallets. The one bounty that was still open
on `vapi-seed` stays there until its winners are paid.

## The record

`ledger.json` lists every task with its old and new task id, the old escrow and its refund
transaction, the new escrow and its funding transaction, and the amount in USDC base units
(6 decimals). It holds no provider data.

`verify.mjs` checks every row against Base mainnet, read-only. It needs Node 22 or later and no
packages:

```sh
node docs/contributing/ops/2026-12-seed-task-move/verify.mjs
```

For each task it confirms the following:

- The funding transaction succeeded and the new escrow emitted `Funded` for the amount, paid by the
  `vapi_network` wallet.
- The refund transaction succeeded and moved the amount in USDC from the old escrow to the
  `vapi-seed` wallet.
- The old escrow holds 0 USDC today.

The last lines count how many new escrows still hold their full amount. That number goes down as
tasks are completed and paid. Pass another RPC URL as the first argument to check against a
different node.
