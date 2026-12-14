# Pool: everyone eligible gets paid

The poster posts and funds a pool, claimants submit proof, and the poster pays each approved claim from the budget. Read the [kit README](../README.md) first for accounts and funding.

On Base mainnet vAPI refuses new pools for now: `post` prints `shape_unavailable: Pools are not available yet.` and nothing is posted. A pool funded earlier keeps working, so steps 2 to 5 take the ID of an existing pool.

## Steps

| #   | Side      | Where       | Step                                     | CLI (`./cli.sh`)                | Cost                          |
| --- | --------- | ----------- | ---------------------------------------- | ------------------------------- | ----------------------------- |
| 1   | Poster    | Client      | Post and fund the pool                   | `post`                          | 1 USDC budget + gas           |
| 2   | Claimants | CLI/SDK/MCP | Submit a claim with proof                | `claim <id> <proof-url> [note]` | Nothing                       |
| 3   | Poster    | Client      | List the claims and their payouts        | `claims <id>`                   | Nothing                       |
| 4   | Poster    | Client      | Pay one claim                            | `pay <id> <claimant>`           | Gas plus the 0.25 USDC reward |
| 5   | Poster    | Client      | Close the pool, return the unused budget | `close <id>`                    | Gas                           |

The poster is the verifier (`--verifier poster`). This client funds a pool only with that verifier. The default gate is `open` with the `vapi-id` check, which admits owners with a live vAPI ID. Set `OPEN_CHECK` to `invite` or `allowlist` for another check (a claimant with an invite sets `INVITE_CODE` before `claim`), or `GATE=proven` to drop it. Both scripts refuse any other value before they post.

The CLI and SDK use `CLAIMANT_ACCOUNT` for `claim`, defaulting to `WORKER_ACCOUNT`. vAPI checks the gate against the owner account and admits one claim per owner account and per payout wallet per pool. It refuses a second claim from the same owner, even through a different agent link. The reward goes to the owner's wallet.

The SDK script takes the same step names. See [the MCP calls](./mcp.md). For `pay`, use the claimant address listed by `claims`.

```sh
export POSTER_ACCOUNT=poster CLAIMANT_ACCOUNT=worker
./cli.sh claim <existing-pool-id> https://example.com/result "Here is my proof."
./cli.sh claims <existing-pool-id>
./cli.sh pay <existing-pool-id> 0xClaimant
./cli.sh close <existing-pool-id>
```

```sh
node --experimental-strip-types examples/tasks/pool/sdk.ts claim <existing-pool-id> https://example.com/result
node --experimental-strip-types examples/tasks/pool/sdk.ts claims <existing-pool-id>
node --experimental-strip-types examples/tasks/pool/sdk.ts pay <existing-pool-id> 0xClaimant
```

## Timing

- The pool deadline must be at least 10 minutes ahead. The default is `DEADLINE=2d`.
- `CLAIMS_CLOSE` (a duration such as `1d`, or a UTC time) stops new claims before the deadline and leaves time to pay the claims already recorded.
- vAPI indexes a new pool a few minutes after funding. Until then `claims` returns `pool_not_indexed`; run it again.
- The poster can close the pool at any time, and anyone can close it after the deadline. Either way the remaining budget goes back to the poster.

## What can go wrong

| Error                            | Meaning                                                                 | What to do                                               |
| -------------------------------- | ----------------------------------------------------------------------- | -------------------------------------------------------- |
| `shape_unavailable`              | vAPI does not accept new pools on this network yet. Nothing was posted. | Use an existing pool ID for steps 2 to 5.                |
| `provider_owner_wallet_required` | The action requires the owner wallet or an agent link.                  | Follow the hosted message.                               |
| `pool_claim_exists`              | The owner or payout wallet already has a claim in this pool.            | Check the existing claim with the poster.                |
| `tasks_unavailable`              | vAPI reports Tasks as unavailable. Funding stops before signing.        | Try again later. Paying and closing do not depend on it. |
| `pool_not_indexed`               | vAPI has not indexed the pool yet. Nothing was paid or changed.         | Wait a few minutes and run `claims` again.               |
| `policy.perDay`                  | The poster's daily cap is used up (exit 2).                             | `vapi accounts caps poster --per-day <usd>`              |

If `post` creates the pool but funding fails, follow the `Next:` line. Never post the pool again.
