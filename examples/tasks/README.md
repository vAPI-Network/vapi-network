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
vapi init
vapi accounts add poster
vapi accounts import worker
vapi login --account poster
vapi login --account worker
export POSTER_ACCOUNT=poster WORKER_ACCOUNT=worker
```

The worker account must be a wallet that can also sign in on vapinetwork.ai as its own account, for example a browser wallet whose key you import with `vapi accounts import worker`. The bounty and pool scripts need only the poster account.

Fund the poster with USDC on Base and a little ETH for gas. The worker needs a little ETH too, because a milestone submission is a transaction.

```sh
vapi fund --account poster --amount 2
```

## The website-first rule

Every `vapi login` sign-in is an agent link. vAPI refuses worker actions from a linked agent wallet with `403 provider_owner_wallet_required` ("Offers are sent from your account on the website"). That covers an offer on a task, a new bounty entry and a pool claim.

So the worker side of every shape starts on vapinetwork.ai, signed in with the worker wallet as its own account. After that website step, two worker steps work from this client: `vapi task sign <id> --action award-consent` (the worker has a pending offer) and `vapi task milestone <id> --index 0 submit`. A pool claim and a new bounty entry stay website-only. Each shape's README marks which steps are website steps.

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
