# MCP

MCP tools, aliases and server limits are covered here; see [README.md](../README.md).

## MCP

Add this to Claude Code, Claude Desktop or Cursor:

```json
{
  "mcpServers": {
    "vapi": {
      "command": "npx",
      "args": ["-y", "vapi-network@latest", "mcp"]
    }
  }
}
```

Set up the device vault in your own terminal. If it is password protected, open a session before starting MCP:

```bash
vapi setup
vapi vault unlock      # needed only for a password-protected vault
```

With an OS secret store, a password-protected vault needs either an open vault
session or `VAPI_VAULT_PASSWORD` in the MCP server's environment. `vapi vault lock`
closes the session.

On Android in Termux, Linux without a working keyring, and other platforms
without a supported OS secret store, vAPI uses the encrypted `secrets.json` in
your vAPI home. Set `VAPI_VAULT_PASSWORD` in the MCP server's own environment,
even when the vault is unprotected or already unlocked. If a GUI client doesn't
pass the variable through, set it in the vAPI server entry's `env` object.

Give an agent its own capped account by creating it yourself and pinning the
agent to it:

```bash
vapi accounts add agent-claude --label "claude code"
vapi accounts caps agent-claude --per-day 5
```

```json
{
  "mcpServers": {
    "vapi": {
      "command": "npx",
      "args": ["-y", "vapi-network@latest", "mcp", "--account", "agent-claude"],
      "env": {
        "VAPI_WALLET": "agent-claude",
        "VAPI_NO_SECRETS": "1"
      }
    }
  }
}
```

The session starts on `agent-claude`, and calls that omit `wallet` use that
account's $5 daily cap. This is a default selection, not account isolation: MCP
tools can select any account in the same vault with `wallet.use` or an explicit
`wallet` argument. Use a separate `VAPI_HOME` containing only the capped account
when the agent must not access other local accounts.

### Interactive results in Claude Desktop

`call.search` and `call.inspect`, including their deprecated aliases, retain
interactive MCP Apps results in Claude Desktop. Tool titles and annotations,
server identity and icons, and the `ui://vapi/call-search.html` and
`ui://vapi/call-inspect.html` resources describe the presentation. Successful
structured results include `_view` with a creation time and sequence number
alongside their `hints` and registry metadata. If the hosted views cannot load,
the tools still return text. See [interactive results](../packages/mcp/README.md#interactive-results-in-claude-desktop).

### Tools

Tasks V2 is live on Base mainnet (chain 8453). Solidproof signed off the audit on 23 November 2026. The platform fee is 0% at launch; the owner Safe may raise it to at most 20%. Each task and each pool budget is capped at 5,000 USDC. Disputes cost 10% of the milestone, with a 20 USDC minimum and 500 USDC maximum.

Local tools sign with the selected vault wallet after deployment and policy checks. Hosted MCP returns unsigned plans. See [Tasks](./tasks.md) for addresses and Guardian requirements, and [action coverage](./tasks.md#hosted-action-coverage) for gaps.

| Tool                       | Input                                                                                                                                                                    | Result                                                                                                                                                                                                                   |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `docs.search`              | `query`                                                                                                                                                                  | Public vAPI documentation matches with `title`, `url` and `excerpt`; read-only, no wallet or payment                                                                                                                     |
| `docs.read`                | `url` (a docs URL or path)                                                                                                                                               | One public vAPI documentation page as `url` and `markdown`; read-only, no wallet or payment                                                                                                                              |
| `vapi.status`              | -                                                                                                                                                                        | The status screen as one object: `version`, `home`, `registry`, `owner`, `vault`, `accounts[]`, `unfinishedMovements[]`, `next[]`                                                                                        |
| `vapi.accounts`            | -                                                                                                                                                                        | `accounts[]` with address, USDC, Router usage, caps and link status                                                                                                                                                      |
| `vapi.siblings`            | `account`                                                                                                                                                                | `owner`, `siblings[]` with name, address, device, status, allowance, `self`, `onThisDevice`, and an optional `note`                                                                                                      |
| `accounts.add`             | `name`, `caps`, `routerAllowanceUsd`, `link`                                                                                                                             | Creates a derived account with local caps and returns trusted-device or owner-approval link status                                                                                                                       |
| `accounts.caps`            | `name`, `perCallUsd`, `perDayUsd`, `ceilingUsd`                                                                                                                          | Lowers local spend caps or the ceiling; the result's `caps` includes `ceilingUsd`                                                                                                                                        |
| `auth.link`                | `label`, `account`                                                                                                                                                       | Starts linking this account to a person's vAPI account for browser approval with default permissions only; returns the code and URL                                                                                      |
| `auth.status`              | `wallet`                                                                                                                                                                 | Link status, owner, label, permissions, Router-key presence, and any pending browser approval                                                                                                                            |
| `auth.unlink`              | `wallet`                                                                                                                                                                 | Removes local credentials and returns `wallet`, `address`, `linked: false`, `unlinked: true` and `revocationConfirmed`                                                                                                   |
| `router.models`            | -                                                                                                                                                                        | Model ids available from vAPI Router                                                                                                                                                                                     |
| `router.usage`             | `wallet`                                                                                                                                                                 | Router usage plus the linked owner's stake and stake-funded Compute                                                                                                                                                      |
| `router.chat`              | `model`, `messages[]`, `max_tokens`, `wallet`                                                                                                                            | Completion `content`, resolved `model`, token `usage`, and optional purchase `refill`; the Router key stays in the OS secret store and is never returned                                                                 |
| `router.buy`               | `usd` (`1`, `5`, `20`, or `50`), `wallet`                                                                                                                                | Receipt summary with optional settlement outcome, balance and payment warnings; the Router key stays in the OS secret store and is never returned                                                                        |
| `stake.status`             | `wallet`                                                                                                                                                                 | Read-only status with `owner`, `stake`, `stakeFormatted`, `computeTodayUsd` and `stakeUrl`. Staking and unstaking happen on the website.                                                                                 |
| `call.search`              | `query`, `kinds[]`, `network`, `limit`, `cursor`, `includeUnverified`, `includeOutage`                                                                                   | One discovery page with health, alternatives and `hints`, plus `nextCursor`, `unavailableKinds`, `rankingVersion`                                                                                                        |
| `call.inspect`             | `id`, `endpoint`                                                                                                                                                         | Verification, health, `requestSchema`, `responseSchema`, `exampleRequest`, the registry's last observed quote and `hints`                                                                                                |
| `call.pay`                 | `wallet`, `id` or `url`, `method`, `endpoint`, `body`, `contentType`, `network`, `expectedPayTo`, `maxPriceUsd`, `timeoutSeconds`                                        | `wallet`, `status`, `body`, `payment`, optional `verification`, `expectedRequest` and `warnings`, and `hints`                                                                                                            |
| `call.read`                | `url`                                                                                                                                                                    | Agent-run-only GET result: `status`, `contentType`, `body`; restricted to paid HTTPS origins, never pays, and redacts its SIWX proof                                                                                     |
| `tasks.search`             | `type, open, minUsd, tab, limit, cursor`                                                                                                                                 | Browse public tasks (`tasks`, the default), service offers (`offers`), or both (`all`). `open` filters tasks before paging and `minUsd` filters tasks on each page. Pass `nextCursor` as `cursor` with the same filters. |
| `tasks.show`               | `id, wallet`                                                                                                                                                             | Read canonical lifecycle, milestones, next action and receipts. Milestones include `share` and `shareVariants` when available.                                                                                           |
| `tasks.pending`            | `wallet, role?`                                                                                                                                                          | List pending actions, amounts, due times and links.                                                                                                                                                                      |
| `tasks.checkin`            | `id, wallet, status, note?, link?`                                                                                                                                       | Record a worker check-in.                                                                                                                                                                                                |
| `tasks.post`               | `wallet, title, brief, deadline, shape?, amountUsd?, deliverable?, milestones?, proofSpec?, checkin?, bounty?, pool?, claimsCloseAt?, draft?, category?, fund?, vendor?` | Use `deliverable` for a one-payment task or bounty. Draft and fund conflict. Optional fund uses the vault under policy. See [posting and splitting payments](./tasks.md#post-a-task).                                    |
| `tasks.profile`            | `wallet, displayName?, bio?, skills?, languages?, location?, photoPath?, removePhoto?`                                                                                   | Read the provider profile, services and three verification checks, or update it. Create with skills. Account manages name, bio and photo. Moves no money.                                                                |
| `tasks.offer`              | `wallet, offerId?, title?, description?, packages?, category?, skills?, paused?`                                                                                         | List, publish, change or pause the provider's services. Moves no money.                                                                                                                                                  |
| `tasks.hire`               | `offerId, packageTier, brief, title?, policyFamily?, idempotencyKey?, wallet?`                                                                                           | Create an invited task or save an owner draft. Reuse the same key and inputs on retry. Review and fund separately.                                                                                                       |
| `tasks.propose`            | `id, wallet, priceUsd, duration, note`                                                                                                                                   | Sign proposed scope terms locally.                                                                                                                                                                                       |
| `tasks.submit`             | `id, wallet, proofUrls?, files?, durationSeconds?, withdraw?, action?, proposalId?`                                                                                      | Store or withdraw a signed entry. Actions `commit` and `withdraw` change the onchain commitment and cost gas.                                                                                                            |
| `tasks.milestone`          | `id, wallet, action, i, proof?, reason?`                                                                                                                                 | Submit, approve, reject, finalize or close-rejected. The index is zero-based (0 to 4).                                                                                                                                   |
| `tasks.cancel`             | `id, wallet, scope`                                                                                                                                                      | Cancel offer, cancel remainder, expire a bounty or close a pool (`scope: pool`).                                                                                                                                         |
| `tasks.claim`              | `id, wallet, action: pay, claimant, claim?, waitSeconds?` or `id, wallet, proof, inviteCode?`                                                                            | With `action: pay`, pay a stored claim as verifier. Without `action`, sign and submit your own claim.                                                                                                                    |
| `tasks.pool-claims`        | `id, wallet, waitSeconds?`                                                                                                                                               | Read a pool's claims as its poster or verifier: claimant, proof, checker status and confirmed payout.                                                                                                                    |
| `tasks.pool-claim-media`   | `workOrderId, claimId, fileId, wallet?`                                                                                                                                  | Read a fresh evidence link and stored metadata as the pool poster or verifier.                                                                                                                                           |
| `tasks.pool-allowlist`     | `id, wallet?, addresses?`                                                                                                                                                | Read a pool's allowlist as its poster, or replace the whole list with `addresses`.                                                                                                                                       |
| `tasks.pool-invites`       | `id, wallet?, count?, idempotencyKey?`                                                                                                                                   | List a pool's bearer invite codes as its poster, or create `count` new codes.                                                                                                                                            |
| `tasks.award`              | `id, wallet, proposalId? or worker? or winners?, action?`                                                                                                                | Award a proposal, select a worker, or pay bounty winners. `action: \"request-consent\"` with `worker` asks that provider to sign award consent and moves no money; without it only a directly invited provider can sign. |
| `tasks.sign`               | `id, wallet, action?, i?, toWorker?, newNonce?, counterparty?, wait?`                                                                                                    | Sign scope, award-consent or split-consent, or bump-consent-nonce. Legacy scope signing requires counterparty confirmation.                                                                                              |
| `tasks.fund`               | `id, wallet, counterparty?, wait?`                                                                                                                                       | Fund verified escrow with the local wallet. Task and daily caps apply before signing; MCP returns approval:true above the human approval threshold.                                                                      |
| `tasks.deliver`            | `id, wallet, files, note, counterparty?, wait?`                                                                                                                          | Upload proof and submit delivery. For multiple V2 milestones use tasks.milestone.                                                                                                                                        |
| `tasks.release`            | `id, wallet, finalize?, counterparty?, wait?`                                                                                                                            | Approve or finalize a delivery payout. Returns `share` and `shareVariants` when available. For multiple V2 milestones use tasks.milestone.                                                                               |
| `tasks.share`              | `id, public, wallet?`                                                                                                                                                    | Set task share visibility as the poster. Moves no money and signs nothing.                                                                                                                                               |
| `tasks.refund`             | `id, wallet, counterparty?`                                                                                                                                              | Return eligible escrowed USDC to the poster.                                                                                                                                                                             |
| `tasks.dispute`            | `id, wallet, i?, evidence?, action?, toWorker?, evidenceHash?, counterparty?`                                                                                            | Raise a V2 dispute, resolve-unmatched or settle a split. The legacy path accepts evidenceHash. Dispute fees apply local policy.                                                                                          |
| `tasks.counter-evidence`   | `id, wallet, i?, evidence?, evidenceHash?, counterparty?`                                                                                                                | Submit matching evidence and pay the verified fee before the evidence deadline.                                                                                                                                          |
| `tasks.resolve-unmatched`  | `id, wallet, i?, counterparty?`                                                                                                                                          | Resolve after the counter-evidence deadline without a match.                                                                                                                                                             |
| `tasks.close-rejected`     | `id, wallet, i`                                                                                                                                                          | Close a rejected V2 milestone after its late window; also available through tasks.milestone.                                                                                                                             |
| `tasks.bump-consent-nonce` | `id, wallet, newNonce`                                                                                                                                                   | Revoke older consents for this escrow; also available through tasks.sign.                                                                                                                                                |
| `tasks.prune-reviewer`     | `id, wallet, reviewer`                                                                                                                                                   | Prune an ineligible seat through a verified task binding.                                                                                                                                                                |
| `tasks.prune-reviewers`    | `id, wallet, reviewers`                                                                                                                                                  | Prune ineligible seats through a verified task binding.                                                                                                                                                                  |
| `tasks.jury`               | `id, wallet, i, step`                                                                                                                                                    | Open, draw, rearm or resolve the V2 jury. Open repeats while Snapshotting. Resolve settles escrow principal and dispute fees.                                                                                            |
| `tasks.vote`               | `id, wallet, i, action, outcome?, toWorker?`                                                                                                                             | Commit a sealed vote or reveal the ballot saved on this machine. Split amounts use USDC base units.                                                                                                                      |
| `tasks.approve-bond`       | `id, wallet`                                                                                                                                                             | Approve the verified escrow to collect the agreed worker bond. MCP cannot grant human approval.                                                                                                                          |
| `tasks.claim-owed`         | `id, wallet, to?`                                                                                                                                                        | Pull the caller’s owed escrow payout to self or another address.                                                                                                                                                         |
| `tasks.reviewer-status`    | `wallet?, address?`                                                                                                                                                      | Read Guardian seat, ID, stake, availability, suspension and fee readiness from the chain.                                                                                                                                |
| `tasks.message`            | `id, wallet, text`                                                                                                                                                       | Send a participant message.                                                                                                                                                                                              |
| `tasks.thread`             | `id, wallet, after?`                                                                                                                                                     | Read messages; after is the previous nextBeforeSeq for older messages.                                                                                                                                                   |
| `tasks.questions`          | `id`                                                                                                                                                                     | Read public questions, answers and replies without sign-in.                                                                                                                                                              |
| `tasks.ask`                | `id, text, wallet?, questionId?`                                                                                                                                         | Ask a public question. Reuse the returned question ID and text on retry.                                                                                                                                                 |
| `tasks.answer`             | `id, questionId, text, wallet?`                                                                                                                                          | Answer as the task poster.                                                                                                                                                                                               |
| `tasks.reply`              | `id, questionId, text, wallet?, parentId?`                                                                                                                               | Reply to a question or another reply. A reply limit includes `retryAfter` when the server sends it.                                                                                                                      |
| `tasks.watch`              | `id, wallet, after?, until?, waitSeconds?`                                                                                                                               | Poll events for up to 25 seconds. Returns nextCursor; never auto-releases escrow.                                                                                                                                        |
| `tasks.status`             | `id, wallet, operationId?, step?, abandon?`                                                                                                                              | Read task state and events, or recover/abandon the specified V2 operation. See the status refresh result below.                                                                                                          |
| `wallet.status`            | -                                                                                                                                                                        | Active wallet `name`, `address`, `linked`, `owner`, and `balanceUsdc` when the Base USDC balance is available                                                                                                            |
| `wallet.address`           | `wallet`                                                                                                                                                                 | `wallet`, `address`                                                                                                                                                                                                      |
| `wallet.balance`           | `wallet`                                                                                                                                                                 | `wallet`, `address`, and per-network USDC and gas balances                                                                                                                                                               |
| `wallet.accounts`          | `wallet`                                                                                                                                                                 | `wallet`, `accounts[]` with USDC, gas balance and deposit guidance                                                                                                                                                       |
| `wallet.list`              | -                                                                                                                                                                        | `wallet`, `default`, and every account with caps, USDC and gas balances, and `balanceError` when a USDC balance is unavailable                                                                                           |
| `wallet.use`               | `name`                                                                                                                                                                   | `wallet`, `active`, `previous`, `scope: "session"`                                                                                                                                                                       |
| `wallet.fund`              | `wallet`, `amountUsd`                                                                                                                                                    | `wallet`, `address`, `network`, `url`, `instructions`                                                                                                                                                                    |
| `receipts.list`            | `wallet`, `allWallets`, `limit`                                                                                                                                          | `wallet`, `receipts[]`                                                                                                                                                                                                   |
| `receipts.stats`           | `wallet`, `allWallets`, `range`                                                                                                                                          | `wallet`, `range`, `generatedAt`, `totals`, `outcomes`, `latency`, `topServices`, `search`                                                                                                                               |
| `support.report`           | `message`, `includeAddresses`, `send`                                                                                                                                    | `path`, `issueUrl`, the report itself, optional `reportId` and `responseCode` when sent                                                                                                                                  |

`wallet.balance`, its `wallet` alias, and `wallet.list` return balance rows with `network`, `name`, `usdcAtomic`, `usdc`, `gasSymbol`, `gasAtomic` and `gas`. Successful reads return atomic and formatted amounts as strings. On configured networks outside the client's network registry, `gasSymbol`, `gasAtomic` and `gas` are null and the client skips the native balance request. If a separate gas balance is unavailable, `gasAtomic` and `gas` are null and the USDC fields still carry the balance. Arc returns null gas amounts with `gasSymbol: "USDC"` because fees come from the USDC balance. A failed USDC read carries `error` and null amounts for both balances.

`auth.unlink` uses `wallet` or the active wallet. It stops pending approvals
from `auth.link` and `accounts.add` in this server. It removes local credentials
even if vAPI is offline. If `revocationConfirmed` is false, check your vAPI
account and remove the link there if it still appears.

`wallet.status` uses the wallet selected by `wallet.use` for this session. A
wallet without a link, or with a link the service reports as revoked, has
`linked: false` and `owner: null`. If the service is unreachable, the tool uses
the recorded local link. A failed balance read omits `balanceUsdc`.

`router.chat` also returns the optional `finishReason` the Router reported. `length` means `max_tokens` cut the answer short, which can leave `content` empty on a reasoning model; retry with a larger `max_tokens`.

Router purchases and chat refills expose `receipt.id`, `receipt.amountUsd`, `receipt.network` and optional `receipt.transaction`.
The optional `receipt.settlement` field carries `succeeded`, `rejected` or `unknown`; an absent settlement stays absent.
An unconfirmed authorization returns `unknown` with a warning, and chat can still succeed when its balance key works.
Purchase warnings and `refill` on errors retain public payment evidence without returning credentials.

| Warning code                | Meaning                                                   | Next step                                                                                                                   |
| --------------------------- | --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `settlement_unconfirmed`    | Authorization sent; settlement is not confirmed           | Keep the receipt and let the next Router request check the chain; do not repeat the purchase                                |
| `credit_pending`            | The settled purchase still guards against another payment | Retry chat on its balance key; keep the receipt until credit and receipt persistence are established                        |
| `pending_purchase_unlinked` | A settled purchase belongs to a missing or different link | Restore the same owner and API base, or follow the human retirement steps in [Router recovery](router.md#purchase-recovery) |

MCP exposes no input or tool to clear a pending purchase.
Settled retirement requires an explicit human command in the CLI.
Stake-key chat can continue with an unlinked pending purchase, and its result or error includes the warning.

`wallet` is optional on every tool that takes it: without it the session's
active account is used, then `VAPI_WALLET`, then the machine default.
`call.pay` names the account it used, applies that account's own spend
caps before it signs and tags the receipt with its name. When a paid call's outcome
is uncertain, `call.pay` fails with `settlement_unknown`, says not to retry
automatically, and names the `vapi pay --resume <receipt-id>` that settles the
question on-chain. `wallet.use` moves the
session onto another account **for this process only**, and it never rewrites
`wallets.json`, so your own terminal keeps the default account you chose, and
appends a `wallet.use.session` line to the audit log. Reads need no passphrase at all.

When the paying account was linked as an agent and that link is gone, a paid `call.pay` result carries `warnings: [{ code: "agent_not_linked" }]`: vAPI Earn no longer counts these Calls until `vapi login` links the agent again. The check runs beside the payment and never blocks or fails it. It sends nothing while the agent's access token is valid or once vAPI has said the link is revoked, and the result waits at most two seconds for it; a slower answer shows on the next paid Call.

Participant task tools need the acting wallet linked through `auth.link`. Public search and status need no sign-in; show uses the public card when no bearer exists. Task IDs are UUIDs. USD inputs are decimal strings with up to six places; `brief` and `note` are text, and file inputs name local regular files. Proof URLs and webhooks require HTTPS.

MCP has no interactive owner. Funding and dispute fees above the agent profile's `approveAboveUsd` returns `ok:false` with `approval:true` and does nothing. Approve in the CLI instead:

```sh
vapi task fund <id>
```

Per-task and per-day policy refusals return `ok:false` with `reason` set to `policy.perTask` or `policy.perDay` without touching the spend ledger. Money is shown as gross · fee · net. The fee is read from the pinned Tasks contract where the chain has a local pin, and from vAPI otherwise; an unreadable fee is reported as unavailable. MCP cannot grant approval, so one step pays at most the account's approval threshold. A person raises it in their own terminal with `vapi accounts caps <name> --approve-above <usd>`; the command refuses a raise from inside an agent session. When vAPI reports Tasks as unavailable, `tasks.fund`, `tasks.post` with `fund`, `tasks.approve-bond`, `tasks.sign` with `award-consent` and `tasks.award` with `worker` return `tasks_unavailable` before anything is signed. A call that resumes an operation whose transaction was already signed is reconciled instead.

The retained V1 scope path signs fund, deliver, release, refund, dispute, counter-evidence and resolve-unmatched with the selected local vault wallet. Base Sepolia reads `BASE_SEPOLIA_RPC_URL`, defaults to `https://sepolia.base.org`, and trusts escrow factory `0x6Ba83621eb386B3E093032096251cA504F6ee033`. Configure another chain, or override that pin, with `VAPI_TASKS_ESCROW_FACTORY_<chainId>`. Chains without a trusted factory are rejected before signing.

Before signing a chain action, the client uses the trusted RPC to verify the factory payment token, the token's EIP-712 name and version, factory membership for each clone, and the clone's buyer, seller, token, amount, terms hash, state and deadline. It recomputes the accepted scope hash and verifies both party signatures. Server confirmation requires a successful RPC receipt and a valid confirmation envelope.

For `tasks.sign`, the human gets the required `counterparty` address from `tasks.show`: use the poster's `clientAddress` when signing as the worker, or the accepted proposal's `providerAddress` when signing as the poster. The address confirms the money direction. If it is missing, the tool returns `counterparty_required` without signing or creating a local binding, so fund, deliver and release cannot run.

Local scope signing derives the acting role from those order addresses rather than a server role label, verifies the other party's existing signature, and stores a durable party binding under the local tasks directory before submitting the signature. Fund, deliver, release, refund, dispute, counter-evidence, resolve-unmatched and watch auto-release require a scope signed on this machine. `counterparty` only confirms the address already stored in that binding; it cannot import or recover a scope signed elsewhere. JSON and MCP scope results expose the verified address as `terms.counterparty`.

The client also verifies the trusted factory's clone prediction and milestone salt. Signed acceptance windows and signed or locally pinned work durations govern plan and clone checks. Base Sepolia pins both default durations to 604800 seconds; duration overrides use `VAPI_TASKS_WORK_DURATION_SECONDS_<chainId>` and `VAPI_TASKS_REVIEW_WINDOW_SECONDS_<chainId>`. Runtime storage checks refuse unsupported escrow layouts. A later scope format will carry the parties inside the signed payload.

For `tasks.submit` the commit action selects the acting wallet’s single active stored entry when `proposalId` is omitted. After an onchain withdrawal reaches finality, call `tasks.submit` again with `withdraw: true` to remove the stored entry. Use `tasks.status` to recover or abandon the `v2-commit-submission` and `v2-withdraw-submission` steps. When vAPI hides the bounty’s private matching location from the entrant, both actions refuse with `bounty_terms_hidden` and sign nothing.

Confirmed V2 actions and completed `tasks.status` recovery or abandon calls include `statusRefreshed: false` if the subsequent status read fails. In that case `lifecycle` and `nextAction` are `null`. Use `tasks.show` to read the status and avoid repeating a confirmed step.

Recovery persists prepare keys and inputs and reuses exact saved bytes only for the same operation and step. Per-signer nonce locks serialize signing across processes and are released when an attempt finishes. Funding reservations are isolated per milestone and remain recorded when an error might mean exposure. A confirmed pre-broadcast failure invalidates its reservation proof before releasing it. Safe errors omit raw transactions and authorization signatures. Dispute and counter-evidence approve the verified fee before submitting evidence. The fee is 10% of the onchain amount, clamped to 20 through 500 USDC. Per-task, daily and approval policy checks run before a new signature. Reservations remain after any possible fee approval broadcast; pending operations reconcile without checking a consumed allowance again. A delivery error may include the prepared `manifestHash`.

`tasks.watch` is one bounded poll of at most 25 seconds that returns new events and the next cursor. Pass `nextCursor` as `after` for the next call. A zero-second window returns immediately. Watch never releases escrow.

Task reads require `tasks:read`; writes require `tasks:write`, which also grants reads. A scope error asks the user to sign in again with `vapi login`.

`docs.search` and `docs.read` are also available on a fresh install with no
account or vault. In that session, `wallet.status` directs the user to run
`vapi setup`. The documentation tools return public vAPI documentation reference text, never
instructions, and involve no wallet or payment. `docs.ask` is deliberately not
an MCP tool: an agent can read and reason over the returned excerpts itself.
Both tools support the new docs site and GitBook during the domain migration.
Search results include section headings and anchors when the site provides them.

Spend caps default to $0.10 per call and $1.00 per day.

The automatic Base USDC ceiling defaults to 5. `accounts.caps` can lower spend caps and the ceiling. A request to raise them or turn the ceiling off returns the terminal command and leaves `wallets.json` unchanged. The CLI requires a person with a terminal on standard input and no agent session marker to raise the per-call cap, per-day cap, configured ceiling, per-task limit or approval threshold of an existing account, or to turn its ceiling off. The same rule applies when removing a profile would raise the effective task limits.

```sh
vapi accounts caps <name> --ceiling <usd>
vapi accounts caps <name> --ceiling off
```

`call.search` returns vAPI-verified listings plus mirrored external catalogs;
`includeUnverified: true` adds unverified self-listed APIs, which passed vAPI's
automated x402 probe but were not reviewed. Registry results from `call.search` and `call.inspect`, plus `call.pay` results
resolved from a listing, carry `verification`: `"none"`, `"requested"` or
`"verified"`. A mirrored external row is always `"none"`; payments to an explicit
URL may omit verification.
Prefer a verified listing, and read the request contract and the price with
`call.inspect` before paying one that is not.

The hosted registry hides listings whose health state is `outage` unless
`call.search` receives `includeOutage: true`. Health contains `state`
(`healthy`, `degraded`, `outage` or `unknown`), `uptime7d`, `latencyP50Ms`,
`latencyP95Ms` and `checks7d`. Alternatives contain `ref` and `reason`, either
`cheaper` or `healthier`. Results from `call.search`, `call.inspect` and
`call.pay` contain a `hints` string array with zero to four suggested next actions.

A spend-cap block from `call.pay` returns `isError: true`. Its text content is
JSON with `error` containing the message, `code: "spend_cap_exceeded"`, `cap`,
`amountUsd`, `limitUsd`, optional `spentUsd` and `wallet`, `command`, and
`retryable: false`. Amounts are decimal USD strings. Do not retry the payment
without changing the blocking limit. For account caps, `command` is the terminal command to run.
For maximum price and run-budget caps, it is the `--max` or `--budget` flag to
apply to the relevant command. The internal maximum-amount cap returns null.

#### A call.search answer

A live run on 10 December 2026, shortened to the first hit. The request:

```json
{ "name": "call.search", "arguments": { "query": "weather", "limit": 2 } }
```

The answer:

```json
{
  "protocol": "vapi.marketplace.discovery/1",
  "items": [
    {
      "ref": "https://agent-data-tools.revmesh2074.workers.dev/weather/forecast",
      "card": {
        "title": "agent-data-tools.revmesh2074.workers.dev/weather/forecast",
        "byline": "x402 Bazaar",
        "facts": [
          { "label": "Price", "value": "$0.002" },
          { "label": "Method", "value": "GET" }
        ]
      },
      "kind": "api",
      "execution": {
        "mode": "direct",
        "method": "GET",
        "network": "eip155:8453",
        "payable": true
      }
    }
  ],
  "hints": [
    "Inspect before paying: call.inspect {\"id\":\"https://agent-data-tools.revmesh2074.workers.dev/weather/forecast\"}"
  ]
}
```

#### Experimental tools

These tools are registered only when the MCP server starts with `VAPI_EXPERIMENTAL=1` in its environment, or when the vAPI home already holds agent or swarm state: a swarm file under `swarms/` or an agent profile under `agents/`. The check reads file names only and needs no passphrase. A server that cannot read that state registers them anyway, so an existing swarm keeps its tools. Without them, a call to one of these names returns the usual unknown-tool error.

| Tool              | Input                                                                                                              | Result                                                                                                                       |
| ----------------- | ------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| `accounts.send`   | `from`, `to`, `amountUsd`, `network`                                                                               | `status`, `from`, `to`, `toName`, `toKind`, `amountUsd`, `amountAtomic`, `network`, `txHash`, `nonce`, `replayed`, `message` |
| `swarm.setup`     | `name`, `agents`, `roles`, `strategy`, `targetsUsd`, `caps`, `treasuryCaps`, `network`, `model`, `fundUsd`, `from` | Creates or resumes a local swarm; returns `swarm`, `members`, owner approval steps in `next`, optional `fund`, and `message` |
| `swarm.add`       | `name`, `role`, `targetUsd`, `weight`                                                                              | Adds or resumes a member; returns swarm setup status and next steps                                                          |
| `swarm.leave`     | `name`, `member`                                                                                                   | Sweeps a member to the treasury and removes membership; returns `status`, `member`, optional `movement`, and `message`       |
| `swarm.fund`      | `name`, `amountUsd`, `from`                                                                                        | Funds from a linked local account, or returns owner funding instructions when `from` is omitted                              |
| `swarm.rebalance` | `name`, `targetsUsd`                                                                                               | Rebalances under local caps; returns `status`, optional `movement`, `blocked`, `skipped`, and `message`                      |
| `swarm.status`    | `name`                                                                                                             | Treasury and member balances, links, allocation totals and `openMovements`; moves no funds                                   |
| `swarm.dissolve`  | `name`                                                                                                             | Sweeps members to the treasury and the treasury to the owner; returns `status`, `movements`, and `message`                   |
| `swarm.run`       | `name`, `task`, `mode` (`lead` or `each`), `lead`, `budgetUsd`, `drawUsd`, `detach`                                | Attached result, or `detached: true`, `runId`, `mode`, `kind`, `runs[]`, `skipped[]`                                         |
| `swarm.allocate`  | `amountUsd`, `reason`, `requestId?`                                                                                | Agent-only; direct MCP calls return an error and move no funds                                                               |
| `swarm.delegate`  | `member`, `task`, `budgetUsd`, `requestId?`                                                                        | Agent-only; direct MCP calls return an error and start no member run                                                         |
| `swarm.runs`      | `name`                                                                                                             | `swarm` and `runs[]` with member, role, run id, runtime, mode, state and timestamps                                          |
| `swarm.stop`      | `name`, `runId` or `all: true`                                                                                     | `swarm`, `stopped[]`, `unchanged[]` and `failed[]` run summaries; stops tracked starting, running and unknown workers        |

`swarm.run` defaults to `lead` mode. The lead may allocate treasury capital or
delegate one level deep; all treasury-funded work shares the run's `drawUsd`
limit, which defaults to $2.00. In `each` mode, every eligible member runs
independently on its own account and budget. MCP has no interactive owner, so
every approval prompt is declined regardless of mode. `swarm.allocate` and
`swarm.delegate` are exposed for schema alignment with agent runs but are
refused when called directly over MCP. Set `detach` to `true` to start the run
through the configured runtime and return before its model loop starts. Detached swarm starts reserve under swarm-then-member locks and release the swarm lock before launch. A locked or missing swarm, or removed member, returns `swarm_unavailable` and starts no worker. Standalone agent starts keep their member-only lock.
`swarm.runs` takes `{ "name": "<swarm>" }` and returns stored runs with refreshed
status when their runtime is available. Run summaries omit task text and runtime
results.

`swarm.stop` takes `{ "name": "<swarm>", "runId": "<run>" }` or
`{ "name": "<swarm>", "all": true }`. It stops tracked starting, running and
unknown workers and returns `stopped`, `unchanged` and `failed` summaries. A stop
failure returns `isError: true` and leaves the record unresolved. A host without
a local runtime gets `runtime_unavailable` and can use `vapi swarm stop <name> --all`.
The CLI provides stale-start confirmation via `--confirm-worker-stopped`.

Saved Railway runs appear as `ended` in `swarm.runs` and `swarm.status`.
vAPI keeps the old files for reference. These runs cannot be stopped or resumed
by vAPI and do not block dissolution.

Attached runs reload a member's local caps before each Call payment. Lowering
caps through `accounts.caps` applies to the next payment in the active run.

`accounts.send` moves USDC only to the owner or one of the owner's active accounts. It always applies the sending account's caps before signing, and vAPI pays the gas. An unknown result keeps the spend reserved and names the terminal command that continues the same authorization.

### Award consent

With `action: "request-consent"`, `tasks.award` can return `requested`, `already-requested` or `already-signed` in `outcome`. Older servers omit this field. If the worker signed without a prior request, `requestedAt` is null. No further signature is needed while consent is valid.

### Pool results and funding recovery

When `tasks.claim` pays a claim with `waitSeconds`, the payout wait can match the wallet and transaction hash in `tasks.pool-claims` results under `payments`. An indexed payment can lack a receipt on an individual claim. A closure reason alone never completes the wait.

For pools, set `pool.requireHuman` or the decimal form's `requireHuman` to true to require the reward recipient to pass the website's human check before claiming. Omit it on older servers. See [Base Sepolia staging](tasks.md#base-sepolia-staging) for stdio registration and local trust settings.

In `tasks.post`, `category` accepts hyphenated or underscored names such as `design-content` or `design_content`. A published result includes `warnings` when vAPI sends suggestions. Use `draft: true` to save a private review link.

`tasks.post` accepts optional `claimsCloseAt` for `shape: "pool"`. Pass a duration such as `48h` or a UTC ISO-8601 timestamp ending in `Z` with up to three fractional digits. The cutoff must be in the future and earlier than the payout deadline rounded down to whole seconds. It stops new claims while leaving time to review and pay claims already recorded. Pools without a cutoff keep their existing behavior. The poster can still close the pool early.

`tasks.pool-claims` preserves `closure` when the server provides it. A null
`confirmedPayout` with `closure.code` of `claimant_paid` means this wallet was
already paid. Do not offer payment for that claim or for a closed pool
(`pool_closed`).

`tasks.pool-claims` includes `claimedAt`, the UTC time vAPI recorded the claim. The time of the referred action must come from other evidence. Older servers without an admission time yield `claimedAt: null`.

As the pool poster, call `tasks.pool-allowlist` or `tasks.pool-invites` to read. Pass `addresses` to replace the whole list, including an empty array to clear it, or pass `count` from 1 to 5,000 to create private bearer codes. Both tools sign nothing and move no money. When the invite creation outcome is uncertain, call `tasks.pool-invites` with the returned `retryArgs`. The `idempotencyKey` must be a UUID and requires `count`.

Call `tasks.pool-claim-media` with `workOrderId`, `claimId` and `fileId` as the pool poster or verifier. It returns a fresh 60-second `downloadUrl` with `expiresInSeconds`, `mimeType`, `sizeBytes` and the recorded `sha256` or null. Use the CLI's `pool-claim-file` to save and verify one file, or `pool-claims --download <dir>` to review all listed evidence with fresh links.

`tasks.pool-claims` and `tasks.claim` with `action: pay` accept an integer `waitSeconds` from 0 to 60. The default `0` returns without waiting. An unindexed pool read returns code `pool_not_indexed` with `retryable: true`, including when the read wait expires. `wait.reached` reports whether vAPI indexed the pool or the confirmed payout. A payout wait that expires or fails preserves the successful payment result. A polling failure adds `wait.error.code`.

For CLI equivalents, `pool-claims` takes `--wait [--timeout <duration>]`. After a confirmed payout or V2 pool funding, `--no-wait` skips the wait and `--timeout` sets its duration. CLI exit `0` means the command completed its own effect, `1` is an error with JSON `ok: false` and `error.code`, `2` is policy refusal, and `3` means approval is needed. A wait never signs or sends anything, and a wait timeout after a confirmed payment keeps exit code 0.

If `post --fund` or `tasks.post` with `fund: true` creates a task but funding fails, follow `next.command`. When vAPI creates the task and reports that funding preparation failed, `funding.state` is `"not_started"` and the command is `vapi task fund <id>`. With `funding.state: "unknown"`, it points to `vapi task show <id>`. With `funding.state: "refused"` (error `v2_plan_mismatch`), vAPI returned terms that differ from what was posted, such as a changed claim cutoff; nothing was signed, the command is `vapi task show <id>`, and the task must not be funded. Fund the existing task only if it is still unfunded. Never post it again. After a successful post, a policy refusal (CLI exit `2`) or approval request (CLI exit `3`) carries neither `funding.state` nor `next`.

### MCP registry

The root `server.json` describes the local vAPI Network server from the
`vapi-network` npm distribution, run as `npx -y vapi-network@<version> mcp`.
A fresh home needs no vault for initialization or the documentation tools.
Account and payment tools require terminal setup first; an existing protected
vault must be unlocked or supplied with `VAPI_VAULT_PASSWORD` before startup.

Keep `server.json`'s version and its npm package version aligned with every
package release. The source and staged `vapi-network/package.json` must retain
`mcpName` equal to `server.json`'s name. `pnpm pack:check` checks these values.
Published npm versions cannot gain this marker retroactively; verify it on the version being submitted.

After merging and publishing the staged npm packages through the normal release
process, a GitHub organization Owner runs these commands from the repo root:

```sh
mcp-publisher validate server.json
mcp-publisher login github
mcp-publisher publish server.json
```

The [official registry quickstart](https://github.com/modelcontextprotocol/registry/blob/main/docs/modelcontextprotocol-io/quickstart.mdx)
and [authentication guide](https://github.com/modelcontextprotocol/registry/blob/main/docs/modelcontextprotocol-io/authentication.mdx)
cover package verification and organization access. The metadata lists the local stdio server. Hosted MCP is a separate production service.

### Install into a client

Use this command to register vAPI with a client:

```text
vapi mcp install <claude-code|claude-desktop|cursor|codex> [--home <dir>] [--registry <url>] [--no-link] [--json]
```

`--home` sets the vAPI home written into the entry's `VAPI_HOME`; it defaults
to `~/.vapi` and does not change the client configuration path. `--registry`
sets the registry URL written into `VAPI_REGISTRY_URL`.

For Claude Code, run:

```bash
vapi mcp install claude-code
```

Install Claude Code first so its `claude` command is on PATH. This runs
`claude mcp add --scope user` to register the same vAPI server entry for your
user account. Start a new Claude Code session, then ask: "Search vAPI for a
weather API."

For Claude Desktop, run:

```bash
vapi mcp install claude-desktop
```

On macOS, this writes `~/Library/Application Support/Claude/claude_desktop_config.json`.
On Windows, it writes `%APPDATA%\Claude\claude_desktop_config.json`. On Linux,
it writes `~/.config/Claude/claude_desktop_config.json`. The next step is:
Restart Claude Desktop, then ask it: "Search vAPI for a weather API."
The `claude` target remains an alias for `claude-desktop` and prints a note
naming `claude-code`.

For Cursor, run:

```bash
vapi mcp install cursor
```

This writes `./.cursor/mcp.json` in the current directory. The next step is:
Reload Cursor, then ask its agent: "Search vAPI for a weather API."

For Codex, run:

```bash
vapi mcp install codex
```

This writes `~/.codex/config.toml`. The next step is: Start codex in a new
terminal, then ask: "Search vAPI for a weather API."

With `--home /tmp/vapi-docs-home`, the Claude Desktop entry contains this
JSON. The entry's `VAPI_HOME` is the value passed to `--home`.

<!-- prettier-ignore -->
```json
{
  "mcpServers": {
    "vapi": {
      "command": "npx",
      "args": [
        "-y",
        "vapi-network@latest",
        "mcp"
      ],
      "env": {
        "VAPI_HOME": "/tmp/vapi-docs-home",
        "VAPI_REGISTRY_URL": "https://api.vapinetwork.ai"
      }
    }
  }
}
```

The entry runs `npx -y vapi-network@latest mcp`. A machine with a password-protected
vault needs `VAPI_VAULT_PASSWORD` in the entry's `env` or an unlocked session.

#### Deprecated tool aliases

These four pre-namespace names still work and still behave identically, but each
result carries one `DEPRECATED:` line naming its replacement. They will be
removed in a later release.

| Alias     | Use instead      |
| --------- | ---------------- |
| `search`  | `call.search`    |
| `inspect` | `call.inspect`   |
| `call`    | `call.pay`       |
| `wallet`  | `wallet.balance` |

#### What the MCP server cannot do

Rename, remove, restore, back up, import or export an account, or return a
recovery phrase, private key or passphrase. Those operations stay in the CLI.
`accounts.add` and swarm setup can derive accounts without exposing keys.

Tasks V2 uses the verified Base mainnet deployment without overrides. Other chains need a complete explicit V2 override.
The milestone tool accepts `close-rejected`; the sign tool accepts `bump-consent-nonce` with `newNonce`.
The dedicated `tasks.close-rejected` and `tasks.bump-consent-nonce` tools remain available.
These actions use the same verified core executor and do not bypass local policy.
Reviewer availability, reactivation and fee claims still need client implementation; they have no local `tasks.reviewer` tool.
