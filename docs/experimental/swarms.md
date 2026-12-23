# Swarms

A swarm groups local agent accounts around one treasury and one capital policy. Each member keeps its own key, balance, caps, profile, and owner link.

## The building blocks

These names have the same meaning in the CLI, MCP tools, movement files, and swarm state.

| Term     | Meaning                                                                                                  |
| -------- | -------------------------------------------------------------------------------------------------------- |
| Owner    | The human wallet that approves links and receives the final treasury sweep.                              |
| Account  | One local vault key with its own USDC balance, owner link, spend caps, and ceiling.                      |
| Agent    | An account with a local profile that names its model, instructions, tools, and run limits.               |
| Swarm    | A named group of member accounts on one device, with one treasury and one capital policy.                |
| Treasury | A linked account that holds swarm capital. It has no agent profile and never runs an agent loop.         |
| Role     | A member label such as `lead`, `helper`, or `trader`, with a weight, target, and ceiling.                |
| Movement | A planned set of transfer legs with one reason and one recorded nonce per leg.                           |
| Journal  | Local movement files, receipts, and audit entries that record why money moved. The chain holds balances. |

One account belongs to at most one local swarm. A member key must be present on the same device as its swarm. Accounts on other devices can receive transfers but cannot become members.

## Capital flow

Capital enters the treasury before it reaches members. Members spend their own balances on Call and Router. Ceiling sweeps return excess funds to the account's parent.

```text
Owner ── fund ──▶ Treasury ── allocate / rebalance / delegate ──▶ Members ── spend ──▶ Call and Router
  ▲                    ▲                                                │
  └── sweep above ceiling                                              └── sweep above ceiling
       Treasury to Owner                                                    Member to Treasury
```

Rebalance, allocate and delegate move capital between the treasury and members. A member sweep goes to its treasury, while a treasury sweep goes to the owner.

## Commands and MCP tools

The CLI and MCP tools operate on the same local swarm files and accounts. Setup and capital commands are safe to rerun because they resume recorded work.

Member profiles use the Router model `venice/claude-sonnet-5` unless `--model <id>` names another model from `vapi router models`.

| CLI command                                                                                                                                                                                                                                                                              | MCP tool          | What it does                                                                               |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- | ------------------------------------------------------------------------------------------ |
| `vapi swarm create <name> [--agents <n>\|--roles <a,b,c>] [--fund <usd> --from <account>] [--strategy <targets\|even\|weights>] [--targets <role=usd,...>] [--caps <perCall>/<perDay>] [--treasury-caps <perCall>/<perDay>] [--network <base\|arc>] [--model <id>] [--no-wait] [--json]` | `swarm.setup`     | Creates or resumes the treasury, members, caps, profiles, links, and optional funding.     |
| `vapi swarm add <name> <role> [--json]`                                                                                                                                                                                                                                                  | `swarm.add`       | Adds or resumes one member with the named role.                                            |
| `vapi swarm remove <name> <member> [--json]`                                                                                                                                                                                                                                             | `swarm.leave`     | Sweeps one member to the treasury before removing its membership.                          |
| `vapi swarm fund <name> <usd> [--from <account>] [--json]`                                                                                                                                                                                                                               | `swarm.fund`      | Funds the treasury from a linked account, or returns owner funding instructions.           |
| `vapi swarm rebalance <name> [--targets <role=usd,...>] [--json]`                                                                                                                                                                                                                        | `swarm.rebalance` | Moves funds between the treasury and members under the selected targets and local caps.    |
| `vapi swarm status <name> [--json]`                                                                                                                                                                                                                                                      | `swarm.status`    | Shows balances, links, allocation history, and unfinished movements without moving funds.  |
| `vapi swarm dissolve <name> [--json]`                                                                                                                                                                                                                                                    | `swarm.dissolve`  | Sweeps members to the treasury and the treasury to the owner, then removes the swarm file. |

Removing a member keeps its local account, key, and profile. Dissolving a swarm also keeps every account and profile. A later deposit to a dissolved treasury stays in that retained account.

An account name and its recorded address identify one swarm account. Every new movement leg also records its resolved sender and recipient addresses before signing. Planning, execution and `vapi accounts distribute --resume` refuse a name that now resolves to another address. Restore the recorded account at that name before retrying.

`vapi accounts remove` refuses every account named by a swarm or unfinished movement. This includes a sender whose leg is sent while another leg remains open. Retryable failures and failed legs with signed authorizations remain open. Non-restored terminal unsigned failures and cancelled legs do not. Restored legs stay open until sent or cancelled. Rename protects the same names. Dissolve the swarm, resume the movement, or cancel its terminal legs before changing an account name.

Capital commands reconcile a sender's unfinished automatic ceiling sweep before planning or resuming another leg. Automatic sweeps perform the reciprocal check under the same sender lock. They reconcile signed movement legs when possible and skip with `unfinished_movement` while an authorization may still settle. The standalone `vapi sweep` command uses the same sender lock and refuses until the movement resumes or is safely cancelled.

Scripts, CI and agent sessions can use standalone `vapi sweep` to return funds to the linked owner, with or without the owner's address. A different destination, including a treasury address when it differs from the linked owner's, needs a person in a terminal.

The relay accepts at most 50 USDC per transfer by default. Funding and sweep amounts above that limit become several legs in one durable movement. A retry resumes the unfinished leg and skips every sent leg. Before calling the relay, each fresh transfer appends its signed authorization and strictly syncs the receipt ledger file and parent directory. Directory sync is skipped on Windows. If sync fails, no relay request is sent. A successful failed-row append releases the reservation once and reports that no money moved. If that append also fails, the transfer returns `unknown`, keeps its reservation and can be resumed. Terminal receipt sync remains best effort.

The `even` strategy splits whole cents and gives every remainder cent to the first linked member. Recipient ceilings can reduce a member's executable leg without reallocating that blocked amount.

Setup recovery never raises an account limit. If setup stopped before recording its cap step, one registry update keeps the lower value for each existing cap and ceiling field. An owner reduction made during recovery wins because the comparison occurs under the registry lock. Use `vapi accounts caps` in a terminal when the planned setup needs a higher value.

### Runs

`swarm.run` and `vapi swarm run <name> "<task>" [--mode lead|each]` run either the lead or every member. Lead mode lets the lead delegate, while each mode gives the same task to every member separately.

`swarm.delegate` gives one member a subtask and a hard run budget. Delegation is one level deep, and its budget comes from the treasury in a `delegate` movement.

`swarm.allocate` asks the treasury for member budget and requires the `allocate` grant. `call.read` uses SIWX to GET a result URL from a listing paid during the run. The URL must share that listing's origin, and `call.read` never pays. A response that reflects the generated SIWX header or signature returns those values as `[redacted]`.

### Background runs

Use `--detach` to start local workers and return immediately. Follow their progress with `vapi swarm runs <name>` and stop them with `vapi swarm stop <name> <runId>` or `vapi swarm stop <name> --all`.

Detached swarm starts reserve the worker under the swarm lock and the member lock, then release the swarm lock before launching. The local adapter records its process ID before detaching. If `vapi swarm runs` cannot reconcile a starting reservation after five minutes, it reports the stale start. After verifying the process has stopped, use `vapi swarm stop <name> <runId> --confirm-worker-stopped` to clear the reservation. MCP has no confirmation override.

Saved runs from the removed Railway runtime appear as `ended`. vAPI keeps their files for reference and allows the swarm to dissolve. If a sandbox may still exist, destroy it in its original project.

## Example setups

A team can use one lead and two helpers. Funding during setup moves 5 USDC from `main` into the treasury and then applies the swarm policy.

```sh
vapi swarm create research --roles lead,helper,helper --fund 5 --from main
```

Competing agents use one member account each. The second command gives every trader the same task.

```sh
vapi swarm create traders --roles trader,trader,trader --fund 6 --from main --strategy even
vapi swarm run traders "Compare the same market and report one decision" --mode each
```

An earning member can pass excess revenue to its treasury. The treasury can pass its own excess to the owner.

```sh
vapi swarm create earners --roles earner
vapi accounts caps earners-earner-1 --ceiling 1
vapi accounts caps earners-treasury --ceiling 20
```

The member's excess above 1 USDC sweeps to `earners-treasury`. Treasury funds above 20 USDC sweep to the linked owner.

## What is safe

Swarms are non-custodial. Every runtime keeps keys on this device. Per-call caps, per-day caps, and ceilings limit each account separately. The treasury holds capital without an agent profile or loop.

Each registered action passes one policy gate before it runs. Every movement is written before signing with one nonce and two resolved addresses per leg. A rerun skips sent legs and resumes bound planned or unknown legs without replacing a live nonce. An older planned leg without address bindings fails closed before signing.

## What is not safe

A leaked member key can spend that member's on-chain balance. Revoking its owner link stops relayed transfers and Router access. Revocation cannot stop x402 payments that the leaked key signs itself.

## Recovery

Cloud backup can include profiles, swarms, open movements, and the transfer receipts needed to resume them. Backup plaintext keeps the stable version 2 movement shape and omits local address-binding fields. Restore changes each swarm's device field to the new device name. Each restored account must link again because link tokens are excluded.

If restored swarm state references a setup funding or allocation movement whose local file is missing, vAPI refuses to transfer again. Check the balances with `vapi swarm status <name>`, then add capital deliberately with `vapi swarm fund <name> <usd>` if needed.

See [Cloud backup](../wallet.md#cloud-backup) and [Open movements after restore](./sending.md#open-movements-after-restore) for size limits, skipped items, conflicts, and movement resume rules.

## Ask an AI assistant

Connect the vAPI MCP server before sending this prompt. The assistant can use `swarm.setup` and return each owner approval code. Approve the links before expecting every account to be ready.

```text
Set up a swarm called research with a lead and two helpers, fund it with 5 USDC from main, and show me the link codes to approve.
```
