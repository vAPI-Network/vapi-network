# Agents

Agents is live on production. Link accounts and set each agent's daily Router allowance on [My agents](https://api.vapinetwork.ai/agents); agent spend also shows on Usage. The commands below run agents locally; agent hosting is coming. See [README.md](../../README.md).

| Command                          | Options                                                                                                                                                                                                                                            | What it does                                                                                                     |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `vapi agent create <name>`       | `--model <id>`, `--instructions <file>`, `--call-budget <usd>`, `--max-per-call <usd>`, `--router-budget <usd>`, `--approve-above <usd>`, `--max-per-task <usd>`, `--auto-release-below <usd>`, `--include-unverified`, `--max-steps <n>`, `--yes` | Creates a capped local agent wallet, profile and owner link; `--yes` skips task policy prompts                   |
| `vapi agent run <name> "<task>"` | `--budget <usd>`, `--detach`, `--runtime local`, `--result-file <path>`, `--json`                                                                                                                                                                  | Runs the named agent with an optional hard budget across Call and Router top-ups                                 |
| `vapi agent list`                | None                                                                                                                                                                                                                                               | Lists profiles, links and today's Call and Router budgets                                                        |
| `vapi agent show <name>`         | None                                                                                                                                                                                                                                               | Prints the agent's spend policy, caps and tools                                                                  |
| `vapi agent pause <name>`        | None                                                                                                                                                                                                                                               | Stops future runs until the agent is resumed                                                                     |
| `vapi agent resume <name>`       | None                                                                                                                                                                                                                                               | Allows a paused agent to run again                                                                               |
| `vapi agent revoke <name>`       | None                                                                                                                                                                                                                                               | Removes the profile, keeps its wallet and reports whether vAPI confirmed revocation                              |
| `vapi login`                     | `--account <name>`, `--label <name>`, `--publish`, `--no-browser`                                                                                                                                                                                  | Links the local agent wallet to your vAPI account                                                                |
| `vapi logout`                    | `--account <name>`                                                                                                                                                                                                                                 | Removes the wallet's local credentials and reports whether vAPI confirmed revocation                             |
| `vapi whoami`                    | `--account <name>`                                                                                                                                                                                                                                 | Shows the chosen wallet's owner link and permissions, whether the link is live, and its ERC-8004 agent identity. |

## Task policy

`maxPerTaskUsd` (default $100), set with `--max-per-task`, caps the running total of escrow funding and dispute fees reserved for one task. Tasks V2 is live on Base mainnet. Escrow funding also counts against the wallet's per-day cap
(`--call-budget`) and asks for approval above `--approve-above`. The agent profile holds the effective task limits once it exists, and `vapi accounts caps <name>` changes them there. See [Spend caps](../wallet.md#spend-caps).

`autoReleaseBelowUsd` (default $25), set with `--auto-release-below`, lets
`vapi task watch --auto-release` automatically release a delivered task below
that amount. At or above it, the command asks first.

## Task limits on an agent account

An account with an agent profile keeps `--max-per-task` and `--approve-above` in that profile. Any other account keeps them on its entry in `wallets.json`; they are not part of a backup. `vapi agent create` says what it does with the values stored on the account, because the profile holds the limits from then on. A stored value above the default is cleared. A stored value below the default stays on the account, and the profile takes it unless an option names another value. Removing the profile later, for example with `vapi agent revoke`, therefore returns each limit to the default of 100 USD or 0.50 USD, or to the stricter value the owner had set. It never returns to an older, higher value, and it never leaves the account laxer than its owner set it. `vapi swarm` setup does the same for a member account it profiles.

`vapi agent create <name>` follows the raise rule for existing accounts. A raise of `--max-per-call`, `--call-budget`, `--max-per-task` or `--approve-above` requires a person with a terminal on standard input and no agent session marker, including with `--yes` or `--json`. The command names the options and current values when it refuses a raise. An account created by that command can receive its initial limits from any session. The CLI applies the same rule to the ceiling and to `vapi agent revoke` when the account would fall back to a higher task limit. In that case the profile and owner link stay in place until a person runs the command. Local MCP cannot grant approval, so the approval threshold is the most an agent funds through MCP in one step. See the [raise rule](../wallet.md#spend-caps).

If agent setup stops after creating a new account, run `vapi accounts list` and check its address and limits. Retry the same creation command once the policy lock is free and any invalid profiles are repaired. The account keeps its spend and task limits while it waits. A retry checks the address and creation time recorded in `agents/.<name>.creating`, keeps the latest spend caps and requires the current task limits. If someone changed the task limits, use those values on retry. If the account was replaced, the command refuses to attach the profile. Keep the record until you have verified which account to use.

## Run a swarm

`vapi swarm run <name> "<task>"` runs the swarm's lead by default. In lead mode,
the lead can allocate treasury money to itself or delegate work one level deep;
each delegated budget is a hard limit. Known unspent budget stays in the member
wallet. If an interrupted child has no final record, its `spentUsd` is `null`
and both spending and remaining budget are unknown. `--mode each` instead runs
every linked, active member with a profile and automatically declines every
owner-approval question.

Each invocation has a treasury draw limit, set with `--draw` and defaulting to
$2.00. It bounds the sum of allocations and delegated budgets made during that
run; the treasury's per-call and per-day caps and the relay limit still apply.
`--budget` sets each member run's hard Call-and-Router budget. Without it, each
member uses the unspent remainder of its per-day cap.

An active CLI or MCP run reloads the wallet's current caps before each Call
payment. Lowering caps applies to the next payment attempt without restarting
the run.

## Launch a research agent

This is the launch-video flow for a small local research agent. The wallet,
spend policy, Router key and receipts stay on this machine.

Create `researcher.md` first:

```md
Find current, verifiable data. Prefer primary sources, cite every factual
claim, and explain when the available evidence is incomplete.
```

Create the agent with the vAPI Router model you want to use:

```bash
vapi agent create researcher \
  --model <id> \
  --instructions researcher.md
```

Fund its dedicated wallet with $2 of USDC on Base. The command opens the
funding page and prints the address as a fallback:

```bash
vapi fund --account researcher --amount 2
```

Run the research task locally:

```bash
vapi agent run researcher "Summarise today's Base DEX volume with sources"
```

Show the paid calls recorded in the local append-only ledger:

```bash
vapi receipts --account researcher
```

Open the vAPI console and show `researcher` under My agents. The entry is
the owner link for this local wallet, not a hosted agent process.

Pause and resume it without deleting either the profile or wallet:

```bash
vapi agent pause researcher
vapi agent resume researcher
```

To wind it down, pause it, sweep any remaining USDC to your owner address, then
revoke the owner link. Revocation removes the agent profile but keeps the empty
wallet on disk. If `--json` reports `revoked: false`, check your vAPI account
and remove the link there if it still appears.

```bash
vapi agent pause researcher
vapi sweep --account researcher
vapi agent revoke researcher
```

Scripts, CI and agent sessions can sweep to the linked owner. To sweep after revoking the link or to another address, run `vapi sweep <address> --account researcher` yourself in a terminal.
