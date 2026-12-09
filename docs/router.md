# Router

Router is live on production. It provides hosted inference at `router.vapinetwork.ai`, with OpenAI-compatible requests and an Anthropic-compatible `/v1/messages` endpoint with prompt-cache pricing. Staking vAPI earns a daily Router allowance called Compute; [Stake](./stake.md) covers the stake commands.

| Command                                       | Options                                                                 | What it does                                                                  |
| --------------------------------------------- | ----------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `vapi router models`                          | `--account <name>`                                                      | Lists the vAPI Router model ids                                               |
| `vapi router usage`                           | `--account <name>`                                                      | Shows the agent's Compute allowance and Router balance                        |
| `vapi router chat --model <id> "<prompt>"`    | `--system <text>`, `--max-tokens <n>`, `--account <name>`               | Sends one chat request through vAPI Router                                    |
| `vapi router key`                             | `--rotate`, `--account <name>`                                          | Prints a gated Router key or rotates it without printing it                   |
| `vapi router clear-pending`                   | `--confirm-unpaid` or `--confirm-settled`, `--account <name>`, `--json` | Checks unpaid evidence or retires a settled purchase after saving its receipt |
| `vapi router buy <1\|5\|20\|50>`              | `--account <name>`, `--json`                                            | Buys vAPI Router balance with USDC from your wallet                           |
| `vapi router buy --auto <tier> --below <usd>` | `--account <name>`, or use `--auto off`                                 | Sets or clears automatic vAPI Router balance refill                           |

`await vapi.router.openai()` returns the vAPI Router base URL and key for an
OpenAI-compatible framework. Use this in your own code. Do not pass it into a
model prompt.

Bought vAPI Router balance never expires and is used after the daily Compute
allowance runs out. Your wallet's client spend caps apply to every purchase,
including automatic refill.

## Reading `vapi router usage`

Compute belongs to the owner account and comes from its staked vAPI, counted at 00:00 UTC.
An account with no stake has no Compute, and a linked agent cannot spend any.

| JSON field                  | Meaning                                                                |
| --------------------------- | ---------------------------------------------------------------------- |
| `compute.ownerLimitUsd`     | The owner account's Compute today. `0` means no stake was counted      |
| `compute.ownerSpentUsd`     | Compute all of the owner's agents used today                           |
| `compute.allowanceUsd`      | Cap on this agent's share of the owner's Compute. It grants no Compute |
| `compute.spentTodayUsd`     | Compute this agent used today                                          |
| `compute.remainingTodayUsd` | The smaller of the agent's cap left and the owner's Compute left       |
| `compute.resetsAt`          | Next 00:00 UTC snapshot                                                |
| `balance`                   | Bought Router balance, or `null` when none was bought                  |

`allowanceUsd: 1` with `ownerLimitUsd: 0` therefore gives `remainingTodayUsd: 0`. Stake vAPI
on the owner account with `vapi stake open`, or buy Router balance with `vapi router buy 1`.

## Empty or cut-off answers

`--max-tokens` caps everything the model generates, including the hidden thinking of a reasoning model.
When the limit is reached, `vapi router chat` prints what the model wrote and explains on stderr that the answer was cut short; the answer can be empty.
`--json` carries the Router's stop reason as `finishReason`, where `length` means the limit was reached. Retry with a larger `--max-tokens`.

## Purchase recovery

A payment authorization can be sent before settlement is confirmed. The CLI reports this state without claiming payment succeeded.
Purchase and chat-refill JSON include optional `receipt.settlement`, with `succeeded`, `rejected` or `unknown` as its value.
An unconfirmed authorization carries `settlement_unconfirmed`; do not repeat the purchase.
A rejected settlement is identified as rejected and never described as paid.
The signed journal remains available so the next Router request can check the chain.

A settled purchase can take time to appear in Router usage. The `credit_pending` warning identifies the purchase guarding your wallet.
While it remains pending, chat retries use the balance key and manual buys recover the earlier purchase without another payment.
Normal retirement requires a succeeded receipt in the local ledger and proof that the purchased credit is usable.
Usage proves credit when purchased balance reaches the recorded baseline plus the purchased tier under a current link with the same owner (case-insensitive) and API base.
A successful balance-key chat also proves credit. Older entries without a baseline require a successful balance-key chat.
`ensureRouterPurchaseReceipt` records the receipt; appends sync best effort. Retirement separately requires a strict sync of the ledger file and its parent directory. The file is opened without creating it, with write access only on Windows. Directory sync is skipped on Windows.
Receipt write or retirement sync failures retain the journal and allow balance-key chat to continue; `credit_pending` remains until retirement succeeds.

Relinking to the same owner and API base lets recovery fetch the balance key under the current link.
After relinking, usage reaching the recorded baseline plus the purchased tier or a successful balance-key chat proves credit for retirement.
A missing link or another owner or API base leaves the purchase pending and disables another purchase for that wallet.
Stake-key chat can continue under a valid current link with usable credentials, including another owner or API base; `pending_purchase_unlinked` names the payment and the retirement command.
With no link, chat returns `not_linked` and the error still carries `pending_purchase_unlinked`.
Login and logout wait for the purchase lock before changing the link. Logout bounds best-effort remote revocation, including its token refresh requests and response bodies, to ten seconds.
The deadline does not interrupt local waits for the wallet credential lock. Refresh checks that a link and its original token pair are still stored before writing rotated tokens; a shared credential publication lock makes that re-check and write exclusive with login and logout, and that lock adds no wait for a refresh's network request.

Inspect a pending purchase without clearing it:

```sh
vapi router clear-pending --account <name>
```

To retire a journal entry already marked settled, use explicit confirmation:

```sh
vapi router clear-pending --confirm-settled --account <name>
```

The command saves any missing succeeded receipt and prints the receipt id, transaction, amount and network before clearing.
It separately requires syncing the ledger file and, except on Windows, its parent directory before clearing; if a required sync fails, the journal stays pending.
Keep this evidence and contact support if the Router balance does not appear.
Retirement removes the guard against another purchase; check the earlier purchase before buying again.
The flag refuses prepared, signed and unknown entries, even if chain recovery might later prove settlement.
Retry chat to check the chain before deciding how to clear those entries.

Use unpaid confirmation only after verifying that the payment cannot settle:

```sh
vapi router clear-pending --confirm-unpaid --account <name>
```

This path checks receipt and nonce evidence, refuses paid attempts and live authorizations, and permits expired unused authorizations.
When chain evidence is unavailable, the flag records your explicit unpaid confirmation.
The two confirmation flags cannot be combined. MCP has no tool for retiring pending payment state.

With `--confirm-settled --json`, output follows the clear as one object.
It retains `wallet`, `pending` and `cleared`, and adds `receipt`, `receiptAppended` and `notice`.
The receipt contains `id`, `amountUsd`, `network` and an optional `transaction`; unavailable amounts remain `null`.
A second run finds no pending purchase and appends no additional receipt.

## Claude Code and Codex

Run Claude Code or Codex on your vAPI Compute allowance.

These commands are available since 0.12.0.

Set up a vAPI account with [Getting started](./getting-started.md). Install Claude Code or Codex and make its executable available on PATH. Configure
vAPI for the tools it finds:

```bash
vapi code install
```

The installer reuses your account link and Router key, or starts login and creates
a key when needed. The key stays in the existing OS secret store. Codex gets a
`vapi` model provider and profile in `~/.codex/config.toml`, or
`$CODEX_HOME/config.toml` when `CODEX_HOME` is set. Claude Code needs no config file
change. Missing tools are reported and skipped; if neither exists, nothing is
written.

Interactive terminals ask once before adding shell aliases. To accept without a prompt:

```bash
vapi code install --yes
```

Aliases cover only tools found on PATH. The installer replaces its marked block
in `~/.zshrc` or `~/.bashrc`; Windows skips aliases. Open a new terminal after
adding them. To keep your shell configuration as it is:

```bash
vapi code install --no-alias
```

Start either tool in your project directory:

```bash
vapi claude
vapi codex
```

At launch, vAPI chooses the Router when at least $0.50 of today's Compute remains.
Otherwise, or when the Router cannot be reached, it starts your own Claude
subscription or Codex/ChatGPT login. You must already be signed in to that tool.
The choice happens at launch. There is no local proxy or automatic mid-session
switch.

Claude Code defaults to `venice/claude-sonnet-5-5`. The installer sets Codex's
profile model to `venice/openai-gpt-61-sol`. At launch, Codex uses that profile's
configured model unless `--model` overrides it. Without the profile, the launcher
supplies equivalent options for the child process and writes no config file.

| Flag            | Behavior                                                                                                            |
| --------------- | ------------------------------------------------------------------------------------------------------------------- |
| `--own`         | Uses the tool's own login with your existing environment, without checking the Router.                              |
| `--vapi`        | Forces the Router route, even below $0.50. Missing credentials fail the launch; unavailable usage omits the amount. |
| `--use-balance` | Counts purchased Router balance for launch selection; uses it for the session when Compute is below $0.50.          |
| `--model`       | Selects a model. Claude accepts `sonnet`, `opus`, `haiku` or a Router model id; Codex takes the model id unchanged. |
| `--account`     | Selects the vAPI account whose Router credentials and allowance to use.                                             |

```bash
vapi claude --own
vapi codex --vapi
vapi claude --use-balance --model opus
vapi codex --model venice/openai-gpt-61-sol --account main
```

Other arguments keep their order. A literal `--` ends launcher option parsing and
passes everything after it to the tool. The interactive launchers reject
`--json`; install and uninstall support it. If you supply Claude Code's
`--settings`, vAPI passes yours through and warns that its model settings were
not added.

When Compute runs out mid-session, the Router returns HTTP 429 with
`budget_exceeded`. Exit Claude Code:

```text
/exit
```

Then resume the conversation through the launch check:

```bash
vapi claude --continue
```

For Codex, quit the session:

```text
/quit
```

Then resume its last conversation:

```bash
vapi codex resume --last
```

The launchers change model endpoint and selection. Project files, `CLAUDE.md`,
skills and MCP servers stay as configured. Claude requests on vAPI Compute go
through Venice. Claude rows on Venice are anonymized, not private.

Remove the installed provider, profile and marked alias blocks:

```bash
vapi code uninstall
```

Uninstall preserves other config content, including MCP entries. It retains
your account link and Router key.
