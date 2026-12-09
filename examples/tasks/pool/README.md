# Pool: everyone eligible gets paid

The poster posts and funds a pool, claimants claim with proof on the website, and the poster pays each claim from the budget. Read the [kit README](../README.md) first for accounts, funding and the website-first rule.

On Base mainnet vAPI refuses new pools for now: `post` prints `shape_unavailable: Pools are not available yet.` and nothing is posted. A pool funded earlier keeps working, so steps 3 to 5 take the ID of an existing pool.

## Steps

| #   | Side      | Where   | Step                                     | CLI (`./cli.sh`)            | Cost                           |
| --- | --------- | ------- | ---------------------------------------- | --------------------------- | ------------------------------ |
| 1   | Poster    | Client  | Post and fund the pool                   | `post`                      | 1 USDC budget + gas            |
| 2   | Claimants | Website | Claim with proof on vapinetwork.ai       | `claim <id>` prints the how | None in this kit               |
| 3   | Poster    | Client  | List the claims and their payouts        | `claims <id>`               | Nothing                        |
| 4   | Poster    | Client  | Pay one claim                            | `pay <id> <claimant>`       | Gas; 0.25 USDC to the claimant |
| 5   | Poster    | Client  | Close the pool, return the unused budget | `close <id>`                | Gas                            |

The poster is the verifier (`--verifier poster`); this client funds a pool only with that verifier. The default gate is `open` with the `vapi-id` check, which admits any wallet holding a live vAPI ID. Set `OPEN_CHECK` to `invite` or `allowlist` for another check, or `GATE=proven` to drop it. Both scripts refuse any other value before they post. The SDK script takes the same step names; the MCP calls are in [mcp.md](./mcp.md).

```sh
export POSTER_ACCOUNT=poster
./cli.sh claims <existing-pool-id>
./cli.sh pay <existing-pool-id> 0xClaimant
./cli.sh close <existing-pool-id>
```

```sh
node --experimental-strip-types examples/tasks/pool/sdk.ts claims <existing-pool-id>
```

## Timing

- The pool deadline must be at least 10 minutes ahead. The default is `DEADLINE=2d`.
- `CLAIMS_CLOSE` (a duration such as `1d`, or a UTC time) stops new claims before the deadline and leaves time to pay the claims already recorded.
- vAPI indexes a new pool a few minutes after funding. Until then `claims` returns `pool_not_indexed`; run it again.
- The poster can close the pool at any time, and anyone can close it after the deadline. Either way the remaining budget goes back to the poster.

## What can go wrong

| Error                            | Meaning                                                                 | What to do                                                 |
| -------------------------------- | ----------------------------------------------------------------------- | ---------------------------------------------------------- |
| `shape_unavailable`              | vAPI does not accept new pools on this network yet. Nothing was posted. | Use an existing pool ID for steps 3 to 5.                  |
| `provider_owner_wallet_required` | A claimant tried to claim from a `vapi login` agent link.               | Claim on vapinetwork.ai, signed in with the wallet itself. |
| `tasks_unavailable`              | vAPI reports Tasks as unavailable. Funding stops before signing.        | Try again later. Paying and closing do not depend on it.   |
| `pool_not_indexed`               | vAPI has not indexed the pool yet. Nothing was paid or changed.         | Wait a few minutes and run `claims` again.                 |
| `policy.perDay`                  | The poster's daily cap is used up (exit 2).                             | `vapi accounts caps poster --per-day <usd>`                |

If `post` creates the pool but funding fails, follow the `Next:` line. Never post the pool again.
