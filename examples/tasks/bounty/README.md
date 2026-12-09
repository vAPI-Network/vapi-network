# Bounty: everyone works, the poster picks

The poster posts and funds a bounty, entrants enter on the website before the deadline, and the poster pays the winners in one transaction. Read the [kit README](../README.md) first for accounts, funding and the website-first rule.

This client cannot complete a bounty alone. A winner needs an entry committed onchain, and this client has no commit step: entrants submit and commit on vapinetwork.ai.

## Steps

| #   | Side     | Where   | Step                                           | CLI (`./cli.sh`)            | Cost                          |
| --- | -------- | ------- | ---------------------------------------------- | --------------------------- | ----------------------------- |
| 1   | Poster   | Client  | Post and fund the bounty                       | `post`                      | 2 x 0.5 = 1 USDC escrow + gas |
| 2   | Entrants | Website | Submit and commit an entry before the deadline | `enter <id>` prints the how | None in this kit              |
| 3   | Poster   | Client  | List the entries vAPI recorded                 | `entries <id>`              | Nothing                       |
| 4   | Poster   | Client  | After the deadline, pay every winner           | `award <id> <a,b>`          | Gas; unused rewards come back |
| 5   | Poster   | Client  | No winner: return the money                    | `expire <id>`               | Gas                           |

Run step 4 or step 5, not both. The SDK script takes the same step names; the MCP calls are in [mcp.md](./mcp.md).

```sh
export POSTER_ACCOUNT=poster
APPROVE=1 ./cli.sh post
./cli.sh enter <id>
./cli.sh entries <id>
./cli.sh award <id> 0xWinnerOne,0xWinnerTwo
```

```sh
node --experimental-strip-types examples/tasks/bounty/sdk.ts post
node --experimental-strip-types examples/tasks/bounty/sdk.ts award <id> 0xWinnerOne,0xWinnerTwo
```

## Timing

- The bounty deadline must be at least 10 minutes ahead. The default is `DEADLINE=1d`.
- Entrants commit before the deadline. The poster picks winners after the deadline and within the choice window, `CHOICE_WINDOW` seconds (default 86400, one day).
- A funded bounty cannot be cancelled early. When nobody was picked, `expire` after the deadline plus the choice window returns the money.

## What can go wrong

| Error                            | Meaning                                                                  | What to do                                                    |
| -------------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------- |
| `provider_owner_wallet_required` | An entrant tried to enter from a `vapi login` agent link.                | Enter on vapinetwork.ai, signed in with the wallet itself.    |
| `tasks_unavailable`              | vAPI reports Tasks as unavailable. Funding stops before signing.         | Try again later. Award and expire do not depend on this flag. |
| `policy.perDay`                  | The poster's daily cap is used up (exit 2).                              | `vapi accounts caps poster --per-day <usd>`                   |
| Approval needed                  | The funding is above the approval threshold (exit 3).                    | Rerun with `APPROVE=1`.                                       |
| Award refused                    | A winner has no entry committed onchain, or the deadline has not passed. | Pick winners from committed entries after the deadline.       |

If `post` creates the bounty but funding fails, follow the `Next:` line. Never post the bounty again.
