# Stake

Staking vAPI on your owner account earns Compute, a daily Router allowance in US dollars. The client reads the stake and opens the staking page. Staking and unstaking happen on that page with your owner wallet, so the client signs nothing and moves no tokens.

| Command             | Options                            | What it does                                                    |
| ------------------- | ---------------------------------- | --------------------------------------------------------------- |
| `vapi stake status` | `--account <name>`, `--json`       | Shows the linked owner's stake and Compute today                |
| `vapi stake open`   | `--account <name>`, `--no-browser` | Prints the staking page and opens it for a person at a terminal |

## Read your stake

`vapi stake status` needs a linked wallet. It asks vAPI for the stake of the owner the wallet is linked to.

```sh
vapi stake status
vapi stake status --json
```

The human output names the owner address, the stake in vAPI and the Compute counted for today, then the staking page. This is its shape:

```text
Owner <owner address>  Stake <stake> vAPI  Compute today $<usd>
Stake or unstake at https://api.vapinetwork.ai/stake
```

| JSON field        | Meaning                                                     |
| ----------------- | ----------------------------------------------------------- |
| `owner`           | The owner wallet the selected wallet is linked to           |
| `stake`           | Staked vAPI in base units (18 decimals), as a string        |
| `stakeFormatted`  | The same stake in vAPI                                      |
| `computeTodayUsd` | The owner's Compute for today in US dollars                 |
| `stakeUrl`        | The staking page, always `https://api.vapinetwork.ai/stake` |

A wallet without a link stops with `Not linked to a vAPI account. Run vapi login.` and exit code `1`. With `--json` the error is `{ "error": "Not linked to a vAPI account. Run vapi login.", "exitCode": 1 }`.

## Open the staking page

```sh
vapi stake open
vapi stake open --no-browser
```

`vapi stake open` prints `https://api.vapinetwork.ai/stake`, or `{ "url": … }` with `--json`. It opens the page in your browser only on an interactive terminal. It never opens a browser with `--no-browser` or when it detects an agent session, so an agent hands the link to its human.

## Stake and Compute

Compute belongs to the owner account and comes from its staked vAPI, counted at 00:00 UTC. An account with no stake has no Compute, and a linked agent cannot spend any. Each linked wallet spends Compute up to the allowance the owner set for it, then Router uses bought Router balance. [Reading `vapi router usage`](./router.md#reading-vapi-router-usage) explains each field.

MCP `stake.status` returns the same object as `vapi stake status --json`. The `router.usage` tool still shows stake alongside Router usage. Staking and unstaking happen on the website.
The SDK method `client.stake.status()` returns the same object as `vapi stake status --json`.

Stake also counts for Tasks reviewers. A vAPI Guardian needs 10,000 vAPI staked and a vAPI ID; [Tasks](./tasks.md#tasks-v2-on-base-mainnet) lists the other requirements.
