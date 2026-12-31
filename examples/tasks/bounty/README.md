# Bounty: everyone works, the poster picks

The poster posts and funds a bounty, entrants submit and commit their entries before the deadline, and the poster pays the winners in one transaction. Read the [kit README](../README.md) first for accounts and funding.

## Steps

| #   | Side     | Where       | Step                                 | CLI (`./cli.sh`)         | Cost                          |
| --- | -------- | ----------- | ------------------------------------ | ------------------------ | ----------------------------- |
| 1   | Poster   | Client      | Post and fund the bounty             | `post`                   | 2 x 0.5 = 1 USDC escrow + gas |
| 2   | Entrants | CLI/SDK/MCP | Submit proof for an entry            | `enter <id> <proof-url>` | Nothing                       |
| 3   | Entrants | CLI/SDK/MCP | Commit the entry onchain             | `commit <id>`            | Gas                           |
| 4   | Poster   | Client      | List the entries vAPI recorded       | `entries <id>`           | Nothing                       |
| 5   | Poster   | Client      | After the deadline, pay every winner | `award <id> <a,b>`       | Gas; unused rewards come back |
| 6   | Poster   | Client      | No winner: return the money          | `expire <id>`            | Gas                           |

Run either step 5 or step 6. The CLI and SDK use `ENTRANT_ACCOUNT` for `enter` and `commit`, defaulting to `WORKER_ACCOUNT`. When vAPI reports no duration for the bounty, `enter` needs one for the signed entry terms: add it as a third argument, for example `enter <id> <proof-url> 1h`. The SDK script takes the same step names. See [the MCP calls](./mcp.md).

```sh
export POSTER_ACCOUNT=poster ENTRANT_ACCOUNT=worker
APPROVE=1 ./cli.sh post
./cli.sh enter <id> https://example.com/entry
./cli.sh commit <id>
./cli.sh entries <id>
./cli.sh award <id> 0xWinnerOne,0xWinnerTwo
```

```sh
node --experimental-strip-types examples/tasks/bounty/sdk.ts post
node --experimental-strip-types examples/tasks/bounty/sdk.ts enter <id> https://example.com/entry
node --experimental-strip-types examples/tasks/bounty/sdk.ts commit <id>
node --experimental-strip-types examples/tasks/bounty/sdk.ts award <id> 0xWinnerOne,0xWinnerTwo
```

Set `DELIVERABLE` in the CLI or SDK example to change what you get back. Each entry should meet that description.

## Timing

- The bounty deadline must be at least 10 minutes ahead. The default is `DEADLINE=1d`.
- Entrants must commit while the bounty is open and at least 10 minutes remain. The poster picks winners after the deadline and within the choice window, `CHOICE_WINDOW` seconds (default 86400, one day).
- To withdraw a commitment before the deadline, run `vapi task submit <id> --action withdraw --account "${ENTRANT_ACCOUNT:-$WORKER_ACCOUNT}"`. Once it confirms, use `vapi task submit <id> --withdraw` with the same account to withdraw the stored entry too.
- A funded bounty cannot be cancelled early. When nobody was picked, `expire` after the deadline plus the choice window returns the money.

## What can go wrong

| Error                            | Meaning                                                                  | What to do                                                    |
| -------------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------- |
| `provider_owner_wallet_required` | The action requires the owner wallet or an agent link.                   | Follow the hosted message.                                    |
| `tasks_unavailable`              | vAPI reports Tasks as unavailable. Funding stops before signing.         | Try again later. Award and expire do not depend on this flag. |
| `policy.perDay`                  | The poster's daily cap is used up (exit 2).                              | `vapi accounts caps poster --per-day <usd>`                   |
| Approval needed                  | The funding is above the approval threshold (exit 3).                    | Rerun with `APPROVE=1`.                                       |
| Award refused                    | A winner has no entry committed onchain, or the deadline has not passed. | Pick winners from committed entries after the deadline.       |

If `post` creates the bounty but funding fails, follow the `Next:` line. Never post the bounty again.
