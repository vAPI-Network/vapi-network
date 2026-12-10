# Tasks starter kit

This kit runs the full Tasks cycle for each shape on Base mainnet: a task, a bounty and a pool. Every step exists three ways: a CLI script, an SDK script and local MCP calls. Each step prints one line about what happened and the BaseScan link of any transaction it sent.

The kit is thin on purpose. It calls the public `vapi task` CLI, the SDK in `@vapi-network/core/tasks` and the local MCP server, and adds no package code. The Tasks flows are expected to change, so expect these scripts to change with them.

| Shape               | Who gets paid                         | Folder                  |
| ------------------- | ------------------------------------- | ----------------------- |
| [Task](./task/)     | One worker the poster hires first     | `examples/tasks/task`   |
| [Bounty](./bounty/) | The winners the poster picks          | `examples/tasks/bounty` |
| [Pool](./pool/)     | Every eligible claimant, fixed reward | `examples/tasks/pool`   |

## Before you start

You need Node.js 22, the `vapi` command and `jq`. The CLI scripts use `jq` for their one-line summaries and print the raw JSON without it.

Create the vault, then two accounts: a poster and a worker.

```sh
vapi setup --no-link
vapi accounts add poster
vapi accounts add worker
vapi login --account poster
vapi login --account worker
export POSTER_ACCOUNT=poster WORKER_ACCOUNT=worker
```

You can use `vapi accounts import worker` to bring an existing key instead. Bounty entrants and pool claimants can use the worker account or set `ENTRANT_ACCOUNT` or `CLAIMANT_ACCOUNT` to another signed-in local account.

Fund the poster with USDC on Base and a little ETH for gas. Workers need ETH for milestone submissions, and bounty entrants need it to commit their entries.

```sh
vapi fund --account poster --amount 2
```

## Worker accounts

Every `vapi login` sign-in creates an agent link that acts for its owner's vAPI account. The worker side of all three shapes runs from this client.

vAPI checks pool claims against the owner account and admits one claim per owner account per pool. The reward goes to the owner's wallet.

An older vAPI server refuses these worker steps from an agent link with `provider_owner_wallet_required` (for an offer or a bounty entry this client currently reports it as `not_signed_in`), so do that step on vapinetwork.ai with the owner wallet.

## Cost and limits

| Shape  | Default amount                     | Moves money at                          |
| ------ | ---------------------------------- | --------------------------------------- |
| Task   | 1 USDC                             | `post` (funding) and `approve` (payout) |
| Bounty | 2 winners x 0.5 USDC = 1 USDC      | `post` (funding) and `award` (payout)   |
| Pool   | 0.25 USDC per claim, 1 USDC budget | `post` (funding) and `pay` (payout)     |

The platform fee is 0% at launch. Every transaction also costs a little ETH for gas on Base.

Two local limits apply before anything is signed. A new account has a per-day cap of 1 USD, so a second funding on the same day is refused with `policy.perDay`. Funding above 0.50 USD needs a person's approval: the CLI scripts pass `--yes` only when you set `APPROVE=1`, and the SDK scripts grant it only with `APPROVE=1`. Local MCP cannot grant approval, so raise the threshold in your own terminal first.

```sh
vapi accounts caps poster --per-day 2
vapi accounts caps poster --approve-above 1 --yes
```

## Run a shape

Each CLI script lists its steps in order with the side and where the step runs.

```sh
examples/tasks/task/cli.sh --help
```

The SDK scripts need a built workspace. Run them from the repository root.

```sh
pnpm install
pnpm build
node --experimental-strip-types examples/tasks/task/sdk.ts --help
```

`context.ts` builds the Tasks context for one named wallet from public exports: config, wallet store, sign-in bearer, hosted client, chain signer, pending transactions, task policy and spend caps. The SDK scripts post and then fund in two calls, which is what `vapi task post --fund` does in one.

`mcp-call.ts` starts the local MCP server (`vapi mcp`), sends one tool call and prints the result. Set `VAPI_MCP` to run another command, for example `npx -y vapi-network@latest mcp`.

```sh
node --experimental-strip-types examples/tasks/mcp-call.ts tasks.pending '{"wallet":"poster"}'
```

## Where to read more

The [Tasks guide](../../docs/tasks.md) covers launch rules, limits and recovery. The [coverage table](../../docs/tasks.md#hosted-action-coverage) lists what this client completes alone. The [MCP reference](../../docs/mcp.md) lists every tool input.
