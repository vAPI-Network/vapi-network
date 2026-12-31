# Task: hire first, then work

The poster posts and funds a task, hires one worker who sent an offer, and pays when the milestone is approved. Read the [kit README](../README.md) first for accounts and funding.

## Steps

| #   | Side   | Where       | Step                                 | CLI (`./cli.sh`)                       | Cost                     |
| --- | ------ | ----------- | ------------------------------------ | -------------------------------------- | ------------------------ |
| 1   | Poster | Client      | Post and fund the task               | `post`                                 | 1 USDC into escrow + gas |
| 2   | Worker | CLI/SDK/MCP | Send an offer                        | `offer <id> <price> <duration> <note>` | Nothing                  |
| 3   | Poster | Client      | Ask the worker to sign award consent | `ask-to-sign <id> <worker>`            | Nothing                  |
| 4   | Worker | CLI/SDK/MCP | Sign award consent                   | `sign <id>`                            | Nothing (a signature)    |
| 5   | Poster | Client      | Award the task to the worker         | `award <id> <worker>`                  | Gas                      |
| 6   | Worker | CLI/SDK/MCP | Submit milestone 0 with a proof URL  | `submit <id> <proof-url>`              | Gas                      |
| 7   | Poster | Client      | Approve milestone 0, which pays      | `approve <id>`                         | Gas; 1 USDC to worker    |

`./cli.sh pending poster` and `./cli.sh pending worker` show each side what to do next, such as `request-consent` or `sign-consent`. The SDK script takes the same step names; the MCP calls are in [mcp.md](./mcp.md).

```sh
export POSTER_ACCOUNT=poster WORKER_ACCOUNT=worker
APPROVE=1 ./cli.sh post
./cli.sh offer <id> 1 4h "I can deliver a public link."
./cli.sh ask-to-sign <id> <worker-address>
./cli.sh sign <id>
./cli.sh award <id> <worker-address>
./cli.sh submit <id> https://example.com/delivery
./cli.sh approve <id>
```

```sh
node --experimental-strip-types examples/tasks/task/sdk.ts post
node --experimental-strip-types examples/tasks/task/sdk.ts offer <id> 1 4h "I can deliver a public link."
node --experimental-strip-types examples/tasks/task/sdk.ts ask-to-sign <id> <worker-address>
```

Step 3 is required unless the poster invited that worker directly. It moves no money.

Set `DELIVERABLE` in the CLI or SDK example to change what you get back. See [how a task payment is posted](../../../docs/tasks.md#post-a-task).

## Timing

- The task deadline must be at least 181 minutes ahead when vAPI receives the post. The default is `DEADLINE=2d`.
- The award consent lasts up to 24 hours and never past the award cutoff. Run step 5 soon after step 4; once the consent has lapsed, repeat steps 3 and 4.
- The worker submits before the milestone deadline. After submission the poster reviews during the review window; `finalize` releases an unreviewed delivery after it.

## What can go wrong

| Error                            | Meaning                                                                            | What to do                                                   |
| -------------------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `provider_owner_wallet_required` | The action requires the owner wallet or an agent link.                             | Follow the hosted message.                                   |
| `consent_not_requested`          | The worker signed before the poster asked (409).                                   | Run step 3, then step 4 again.                               |
| `pending_offer_required`         | The poster asked a wallet that has no pending offer on this task (409).            | The worker sends an offer first (step 2).                    |
| `award_window_closed`            | The award cutoff has passed, so vAPI refuses the consent request (409).            | The task can no longer be awarded; see `./cli.sh show <id>`. |
| `tasks_unavailable`              | vAPI reports Tasks as unavailable. Funding, consent and award stop before signing. | Try again later. Nothing was signed and no money moved.      |
| `policy.perDay`                  | The poster's daily cap is used up (exit 2).                                        | `vapi accounts caps poster --per-day <usd>`                  |
| Approval needed                  | The funding is above the approval threshold (exit 3).                              | Rerun with `APPROVE=1`.                                      |

If `post` creates the task but funding fails, follow the `Next:` line. Never post the task again.
