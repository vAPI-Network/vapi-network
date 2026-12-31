# Changelog

All notable changes to the published `vapi-network` distribution and its four
scoped packages. The packages share one version and are released together.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and
versions follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html). Before
1.0.0 a breaking change raises the minor version and is listed under a Breaking
heading. Each heading carries the date the version was published to npm, and the
sentence under it is the summary shown on the
[GitHub release](https://github.com/vAPI-Network/vapi-network/releases).

## Unreleased

### Added

- Use `--deliverable` in the CLI or `deliverable` in local MCP and the SDK to say what you get back. A one-payment task uses the full amount and the task deadline.
- Task posts return vAPI warning codes. The CLI prints the suggestions in human mode and includes the codes in JSON.

### Changed

- The packaged `SKILL.md` has the same text as https://vapinetwork.ai/SKILL.md. It now covers private drafts, the commit step for bounty entries, paging through `vapi task search`, and asks the user to change spend limits in their own terminal.

- Posting with a category sends it to vAPI. The CLI and local MCP accept hyphenated and underscored names. The SDK accepts underscored names.

### Fixed

- The Tasks starter kit posts a one-payment task with a deliverable so it can be created on Base.
- When vAPI requires a milestone, the client explains how to specify what you get back or split the payment.

## 0.24.0 - 2026-12-30

This release adds `vapi.tasks` to the SDK, saves tasks as private drafts, tells bounty entrants how to finish an entry on chain, and works on machines that only reach the internet through an HTTPS proxy.

### Breaking

- `createOrder`, `post` and `postTask` can return a saved draft (`action: "draft_saved"`) instead of a task. Check for `action` before you read `workOrder`, `task` or `result`. A linked agent's saved draft was an error before.
- `vapi report --send` exits with code 1 when vAPI does not accept the report. The local file is kept.

### Added

- The SDK client exposes `vapi.tasks` for Tasks discovery, posting, proposals and V2 actions with local spend checks.
- `vapi task submit`, `tasks.submit` and the SDK say that a stored bounty entry still has to be committed on chain to be eligible for an award. The CLI prints the command and the results carry `nextStep`. Before, the CLI only said that the proof was submitted.
- `vapi.tasks.commitEntry` in the SDK commits a stored bounty entry on chain with the local spend checks.
- `vapi task post`, local `tasks.post` and the SDK accept a draft request (`--draft`, `draft`). The CLI and MCP tool also accept a category (`--category`, `category`), the same as hire. A draft cannot be funded or have a webhook. If a server publishes the task instead of saving a draft, the client reports an error with the task ID.

### Changed

- The README, package descriptions and npm keywords present the client as the way for agents to use vAPI, with Tasks first. npm shows the repository README instead of a separate copy.

### Fixed

- `vapi task deliver`, `vapi task submit`, `vapi task claim`, the local Tasks MCP tools and `uploadFile` accept an upload when vAPI corrects its file type, for example a HEIC photo saved as `.jpg`. Before, the client reported an invalid response after the file was stored. `file.mimeType` in the SDK upload result is now a `string`.
- On proxy-only machines the built-in registry and Router can use HTTPS proxy DNS when local lookup fails. DNS failures and blocked addresses have distinct messages.
- TypeScript types work when you install `vapi-network` on its own. Its type files imported packages that the install does not have, so `vapi.tasks.post` and many other SDK types turned into `any`. Code that compiled only because of that can now show real type errors. Install `viem` as well for exact account and address types.
- Two support reports written in the same millisecond are both saved. The second one failed before.
- Report uploads show the accepted report ID when available. Failed uploads show where to find the local file.
- A network error from a custom `fetch` can no longer show the account token in a Tasks client message.
- Unattended setup shows the vault path and explains how to keep it across restarts and back up before funding.
- `vapi task submit` and `tasks.submit` accept a bounty entry with only uploaded files, as vAPI does. They required a proof link before.
- `submitTask` in the SDK refuses input that does not fit together, such as `withdraw` with proof, before any request. The CLI and MCP now use this same check.

## 0.23.0 - 2026-12-23

This release protects wallet limits during concurrent account changes and requires a person at a terminal to approve higher limits or sweep funds to a different address.

### Breaking

- The CLI requires a person at a terminal outside an agent session to raise any spend cap, ceiling or task limit on an existing account, turn its ceiling off, or remove a profile that would leave it with higher task limits. A refused command leaves every limit unchanged.
- `vapi sweep` now requires a person in a terminal to send USDC or ETH to an address other than the account's linked owner. Scripts, CI and agent sessions can omit the address or pass the linked owner's address. Run sweeps to any other address yourself in a terminal.

### Added

- `vapi balance`, local `wallet.balance` and `wallet.list` show gas alongside USDC on networks the client recognises. Arc pays gas in USDC.

### Fixed

- A linked rename keeps cap reductions made during a keychain prompt. Agent setup checks which account it created before publishing initial limits.
- Account removal refuses a replacement made during confirmation and keeps the key and saved limits together if registration changes fail.
- Interrupted account creation, import and restore keep the requested limits. A slow vault operation leaves other accounts free to save link approvals.
- A command waiting for a file lock now keeps the lock in place if it cannot verify who holds it. Recovery stops at the wait deadline.
- Automatic ceiling sweeps skip accounts whose sweep destination is their own wallet.
- `--help` and `-h` show usage for every CLI command and verb without running it. A standalone `-h` now opens help even where a command accepts free text. `vapi claude --help` and `vapi codex --help` show the launcher's usage; a help flag after the tool's own arguments is still forwarded to the tool.
- `vapi report --send`, `vapi task fund` and local `tasks.fund` honor `allowPrivateNetwork` when uploading a report or funding Tasks escrow with x402. Previously, a proxy DNS answer could block those requests even with the setting enabled.
- Local MCP `docs.search` and `docs.read`, and the SDK's documentation, Router and linked-account requests now use the configured network policy. Previously, their fallback transport still blocked private DNS answers.
- `vapi pay` and `vapi agent run` use `allowPrivateNetwork` for linked-account requests during automatic balance ceiling sweeps. `vapi pay` also uses it for the agent-link check. Previously, those background requests could fail behind a proxy.
- `vapi report --send` and local `support.report` refuse messages over 2,000 characters after trimming, before writing or uploading the report. Previously, the client could save the file and only discover the limit from an HTTP 400 response.
- `vapi report` labels the GitHub link as public and explains that the message goes in the issue title. With `--send`, it reports whether vAPI accepted the private upload, including the HTTP status on refusal.
- Messages that point to the first-run command name `vapi setup`, for example `No wallet yet. Run vapi setup.` They named `vapi init`, the earlier name, which still works and prints a notice. The CLI README, the configuration and SDK guides and the direct-URL example use the current command names too.

## 0.22.2 - 2026-12-21

The CLI, SDK and local MCP server refuse a payment the account cannot cover before signing, and open task searches return complete pages.

### Fixed

- `vapi pay`, `vapi router buy`, local `call.pay` and `router.buy`, and the SDK check the paying account's USDC balance before signing. An account that holds too little gets `insufficient_usdc` with the price, its balance and its address, and nothing is signed. Before, the same case ended in `settlement_unknown`.
- `vapi task search --open`, local `tasks.search` and SDK `searchTasks` now request open tasks before pagination. Pass `nextCursor` as `--cursor` in the CLI or `cursor` in MCP and the SDK to read the next page.

## 0.22.1 - 2026-12-16

The CLI, SDK and local MCP server preserve pool eligibility choices and show more complete task details.

### Fixed

- On supporting servers, `vapi task post --require-human`, local `tasks.post` and SDK `pool.requireHuman` let posters opt into a human check for pools. Leaving it off preserves the original pool terms.
- SDK `listOrders` reads public and private lists that mix pools with and without a human check.
- `vapi task fund` and local `tasks.fund` stop if V2 refuses funding for a pool with a saved human check setting, even when it is off. They no longer retry through V1.
- SDK `board({ status: "open" })` filters before pagination. `vapi task show` displays the public task type, price, deadline and proof requirements while keeping the same JSON output.
- SDK `claimPoolTask` preserves the exact proof link through signing and submission.
- `vapi task profile` and `tasks.profile` accept skills alone when Account manages identity. `vapi task offer` checks that the package summary and inclusions fit the 2,000-character milestone limit.

## 0.22.0 - 2026-12-15

Package hiring, a 24-hour window to sign award consent and claim selection for pool payouts reach the CLI, the local MCP server and the SDK.

### Breaking

- SDK callers of `requestAwardConsentV2` and `requestAwardConsentTask` must allow
  `requestedAt` to be null when a worker already signed without a prior request.
- Custom implementations of `TasksClientV2` must now provide `hire`. Clients
  returned by `createTasksClient()` include it automatically. The base
  `TasksClient` interface keeps it optional.

### Added

- On servers that support longer award consent, providers using the CLI, local MCP server or SDK get up to 24 hours to sign, never past the award cutoff. Older servers still issue 30-minute consents.
- On servers that support package hiring, `vapi task hire`, `tasks.hire` and SDK `hireTask` create an invited task or save a draft for the account owner. Funding remains a separate step.
- The SDK exports `hireInputSchema` for validating package selections and
  includes `hire` in `TASKS_CLIENT_VERBS`.
- Pool verifiers can select a claim by ID with `vapi task claim <id> --claimant <addr> --claim <claimId>` or the optional `claim` field in MCP and SDK payouts. The executor checks the selected proof against the transaction before signing. This requires a server that accepts claim IDs.
- `@vapi-network/sources` exports `x402pilotSource`, an opt-in discovery source for x402Pilot verified endpoints. It verifies the signed attestation of each endpoint with `verifyX402PilotAttestation` and honors signed safety flags before the default search filter.

### Fixed

- `vapi task award --action request-consent` and `tasks.award` accept an existing
  signature with no request time. When the server returns an outcome, the
  command distinguishes an earlier request from a new one and skips signing
  instructions when the worker already signed.
- Agent linking rejects non-string labels before requesting approval. Only the
  command line suggests passing `--label` when a label is invalid.
- Creating or importing an account with an invalid wallet label or spend cap
  now fails before the vault changes. A rejected request could previously
  leave an account that appeared after reopening the wallet.
- Pool claim listings now distinguish a closed pool or an already paid wallet from an unpaid claim when the server supplies a closure reason.
- Pool payout waits in `vapi task claim`, `tasks.claim` and `waitForPoolClaims`
  recognize an indexed wallet payment with the matching transaction hash even
  when vAPI cannot attribute it to a single claim. The wait checks the order
  and payout wallet even with a custom client.
- Duplicate pool claim errors now mention that either the account or the
  payout wallet may already have a claim. The code stays `pool_claim_exists`.

## 0.21.1 - 2026-12-14

Agent links no longer drop after a token refresh whose answer the client failed to keep, and vAPI homes that share one OS secret store entry no longer send each other's refresh tokens.

### Fixed

- An agent link no longer drops after a token refresh whose answer the client failed to keep. vAPI rotates the refresh token when it receives a refresh, and sending the old one again revokes the link, after which Earn stops counting the agent's paid Calls. The client now seals the new pair in an encrypted recovery file before it stores it, retries a failed OS secret store write, and keeps the new pair when the stored copy changed during the request. A refresh answer that carries a new refresh token keeps it even when the rest of the answer is incomplete.
- Every vAPI home on a machine shares one OS secret store entry per wallet name. Token refreshes, `vapi login` and `vapi logout` now serialize on that entry through `~/.vapi/locks/`, so two homes no longer send the same refresh token. A home whose wallet name another home linked to a different agent reports that the agent is not linked and asks for `vapi login`, instead of sending the other link's token. `vapi login`, `vapi accounts add` and the MCP `accounts.add` tool check that `~/.vapi/locks/` can be created before they contact vAPI.
- The `vapi logout` revocation deadline stops waiting for an agent token refresh without cutting the request off. Local logout waits for that refresh to finish before it removes the link and its credentials.

## 0.21.0 - 2026-12-13

Award consent signing accepts a consent that lasts up to 24 hours, `vapi task show` reads funded and expired tasks again, next actions vAPI adds later no longer fail a task read, and Tasks error output no longer echoes the caller's bearer.

### Breaking

- SDK `showTask` returns `nextAction: null` when vAPI names a next action this version does not know; the field's type is now `TaskNextAction | null`. Order views parsed by the Tasks client carry the same `null`.

### Fixed

- `vapi task show`, SDK `showTask` and MCP `tasks.show` read a task whose next action is `cancel-offer` (a funded task past its award cutoff) or `pick_winners` (a bounty in judging). They failed with an invalid-response error before. A next action that vAPI adds later reads as `nextAction: null` and no longer fails the read.
- `vapi task pending` and `tasks.pending` list the poster's `cancel-offer` entry for an expired funded task. `vapi task show` says when a task expired and gives the poster the refund command. Order views type `taskExpired` as `unfunded` or `funded`.
- Tasks keeps the HTTP status when a hosted read cannot read an error body. Tasks error messages escape terminal controls, and Tasks omits bearer tokens echoed in retry hints and suggested parent order commands. The error for a missing public task route no longer carries the hosted error code.
- `vapi task sign <id> --action award-consent` and MCP `tasks.sign` with `award-consent` accept an award consent that lasts up to 24 hours. The client refused any consent lasting more than an hour with `v2_plan_mismatch`, which broke award signing while vAPI issued 24-hour consent to every caller. It now accepts an expiry up to 24 hours from the chain clock (plus five minutes for clock differences), and never past the award cutoff it reads from the escrow: the earliest milestone deadline minus `MIN_WORK_TIME`. Split consent stays bounded at one hour.
- `vapi task show`, SDK `showTask` and MCP `tasks.show` read a funded task again. vAPI builds such a task's lifecycle from its escrow on chain, so each milestone carries its escrow index `i` instead of a milestone `id`; the client required the `id` and failed with "Invalid tasks.show response at lifecycle". Lifecycle milestones now carry `id`, `i` or both, and `vapi task show` prints a released milestone's share card once.

## 0.20.0 - 2026-12-13

Agent links survive token refreshes their caller gave up on and paid Calls warn when a link is gone, the Router switches to its balance whenever the daily Compute budget is used up, and Tasks adds pool allowlists and invites, service offer search and award consent that lasts up to 24 hours.

### Breaking

- `forgetAgentLink` now returns `Promise<boolean | null>` instead of `Promise<void>`. It returns `true` for confirmed revocation, `false` for unconfirmed revocation after local cleanup, and `null` when no link was stored.

### Added

- MCP `auth.unlink` removes one wallet's local credentials and stops its pending approval in the current server.
- `vapi task pool-allowlist` and MCP `tasks.pool-allowlist` read or replace a pool's private allowlist. SDK: `tasks.poolAllowlistTask`, `tasks.replacePoolAllowlistTask` and `tasks.editPoolAllowlistTask`.
- `vapi task pool-invites` and MCP `tasks.pool-invites` list or create bearer invite codes. SDK: `tasks.poolInvitesTask` and `tasks.createPoolInvitesTask`. Both pool access commands require the poster's own sign-in. Agent links cannot manage allowlists or invites yet.
- `vapi task release` and `vapi task show` display share cards for confirmed payouts with a public receipt. Posters can change visibility with `vapi task share` or `tasks.share`.
- `vapi task search --type`, SDK `tasks.searchTasks` and `tasks.search` can browse public service offers, tasks, or both.
- `vapi publish revise <slug>` returns a rejected Call listing to draft.

### Changed

- Award consent now lasts up to 24 hours, never past the award cutoff, instead of 30 minutes. `vapi task award --action request-consent`, `vapi task --help`, MCP `tasks.award` and the Tasks guide say so.

### Fixed

- `vapi router chat`, SDK `routerChat` and MCP `router.chat` switch to the Router balance whenever the Router reports the Compute allowance's budget as used up, whatever the wording or HTTP status. They read LiteLLM's `budget_exceeded` error type and keep the older wording check for plain-text answers. A rate limit still does not touch the balance.
- When that retry on the Router balance also fails, for example because the model's provider is unavailable, the error now says the balance was tried.
- An agent token refresh is no longer cut off when its caller gives up. vAPI rotates the refresh token as soon as it receives the request, so a refresh that was aborted by a caller's deadline or cancellation, including the `vapi code` launch check and MCP `tasks.watch`, could leave the agent with a used token and end its link on the next refresh. The request now runs to completion and stores the new pair; the caller still stops waiting at its own deadline. Concurrent callers in one process share one refresh, a refresh never runs under the lock of a client that was relinked meanwhile, and a refresh that has not answered within two minutes is ended.
- Once vAPI answers a refresh with `invalid_grant`, the client keeps that answer locally and stops sending the revoked refresh token; later requests report the revoked link until `vapi login` links it again.
- An SDK client created with an explicit `home` now reads its secrets (agent tokens, Router keys, stored passphrases) from that home. It used to open the secret store of the process's `VAPI_HOME`, so with file-backed secrets it missed the home's credentials. The MCP server likewise reads secrets from its wallet store's home.
- A paid `vapi pay`, MCP `call.pay` or SDK `client.call.pay()` from an account whose agent link is gone now warns that vAPI Earn is not counting these Calls and to run `vapi login`. The result carries `warnings` with code `agent_not_linked`; `vapi pay` also prints it on stderr. The check runs beside the payment and never blocks or fails it; the result waits at most two seconds for it. An SDK client with an injected signer gets the warning only when the signer pays from the linked wallet's own address.
- `vapi logout` and `auth.unlink` report `revocationConfirmed` separately from local removal. If vAPI cannot confirm revocation, check your account and remove the link there. Experimental `vapi agent revoke` reports the same outcome in `revoked`.
- Confirmed Tasks V2 steps and completed recoveries keep their outcome when the status refresh fails. Results include `statusRefreshed: false`.
- Tasks commands such as `vapi task propose`, `vapi task claim`, and `vapi task award`, and the corresponding `tasks.*` MCP tools, keep the server's code and message on a coded HTTP 403. The SDK exposes the code in `TaskOperationError.code`. An uncoded refusal can still ask for sign-in with `not_signed_in`. Follow the hosted message for `provider_owner_wallet_required`, which can ask for either the owner wallet or an agent link.
- `vapi stake status`, SDK `client.stake.status()` and `stake.status` explain how to link the wallet when the hosted stake endpoint requires an agent link.
- `vapi login --label` and `auth.link` report the allowed label format before requesting a device link.
- Tasks keeps HTTP refusals when a funding probe cannot read a 403 body. A bearer token that a hosted refusal echoes is never shown, on any HTTP status and with surrounding whitespace in the configured value.
- Tasks V2 keeps retry delays on coded refusals, and pool invite creation keeps its replay key on hosted chain failures.
- Tasks release finds share cards even when private milestones arrive out of order.

## 0.19.0 - 2026-12-11

Setup creates one wallet with optional account linking, the client covers more of Tasks (reward pool claims, bounty commits and award consent) and reads Stake status, and the experimental Railway runtime is removed so that no key leaves the machine.

### Breaking

- `WalletStore.create(name, options)` and `WalletStore.importKey(name, privateKey, options)` no longer take a `passphrase` as their second argument. It has been ignored since vault accounts are encrypted with the device key. Drop the argument: `store.create(name, "", opts)` becomes `store.create(name, opts)`.
- The experimental Railway runtime is removed because it had to send member keys to a remote sandbox. Swarms run locally. `vapi swarm run --runtime railway`, `--allow-remote-key`, `--checkpoint` and `--keep-sandbox` are gone. Saved Railway worker records are shown as ended.
  - `@vapi-network/cli` removes `runtimeForKind`.
  - `@vapi-network/core/agent-link` removes `REMOTE_AGENT_TOKEN_EXPIRED_MESSAGE`.
  - `@vapi-network/core/secrets` removes `exportMemberKey`, `createMemberBundle`, `openMemberBundle`, `readMemberCredentials`, `memberBundleConfig` and `headlessConfigFromBundle`. It also removes `memberBundleSchema`, `memberBundleConfigSchema`, `MEMBER_BUNDLE_MAX_BYTES`, `MemberBundleError` and the types `MemberBundle`, `MemberBundleConfig`, `MemberBundleErrorCode`, `MemberBundleNetwork` and `MemberCredentials`.
  - The `@vapi-network/mcp` `Runtime` interface removes the `busy` and `retireUnreconciledStart` hooks. Its `kind` is now always `local`. The `stop(handle: RuntimeHandle)` method drops the `requireSuccessfulExit` option.
- `vapi init --json` now returns the setup result. The `vault` field changes from a path to `created`, `restored`, or `existing`. Use `account` and `address` for the selected wallet. The former `wallets` array is gone.
- `vapi setup --json` and its `init` alias return `cloudBackup: "on"` or `"off"`, including with `--no-cloud-backup`. Scripts that check for `"skipped"` can read the current backup state from this field.

### Added

- Core exports `registryUrlFromDiscovery`, which the CLI, the MCP server and the bundled client now share to find the registry behind `config.json`'s discovery URL, and `terminalText` from `@vapi-network/core/tasks` for printing hosted text on one safe terminal line. The Tasks starter kit uses both, checks the MCP handshake before calling a tool, and stops instead of hanging when the server exits. A bounty `commit-submission` action now requires `expectedSubmissionHash`.
- A worker can submit a reward pool claim with `vapi task claim <id>`, SDK `claimPoolTask` or MCP `tasks.claim` without `action`. The client checks the pool's `proofSpec` and signs locally. A claim moves no money. vAPI admits one claim per owner account. A linked agent claims for its owner, and the reward goes to the owner's wallet. `claim --claimant` and `tasks.claim` with `action: "pay"` pay a stored claim.
- Bounty entrants can commit a stored signed entry and withdraw an active commitment onchain with `vapi task submit <id> --action commit` or `--action withdraw`, SDK `commitBountyEntryTask` and `withdrawBountyCommitmentTask`, and MCP `tasks.submit` with `action`. Both actions support V2 operation recovery and cost gas without moving USDC. When vAPI hides a bounty's private matching location from the entrant, so the escrow's terms hash cannot be checked, the client refuses with `bounty_terms_hidden` and signs nothing.
- A Tasks poster can ask a worker with a pending offer to sign award consent from the client: `vapi task award <id> --worker <addr> --action request-consent`, SDK `requestAwardConsentTask` and MCP `tasks.award` with `action: "request-consent"`. It matches "Ask to sign" on the website, signs nothing and moves no money. A worker who was not invited directly can sign only after this request: the worker then runs `vapi task sign <id> --action award-consent` and the poster awards while that consent lasts (up to 30 minutes, never past the award cutoff). `vapi task pending` and MCP `tasks.pending` now list the `request-consent` and `sign-consent` prompts instead of dropping them.
- A Tasks starter kit in `examples/tasks` runs the poster and worker sides of a task, a bounty and a pool from the CLI, SDK and local MCP. Each step prints what happened and the BaseScan link of any transaction sent.
- Core exports `readBoundedBytes` and `ResponseTooLargeError`. They read a response body up to a byte limit and cancel the stream past it. The x402 challenge, SIWX, Solana RPC and docs readers, MCP `call.pay`/`call.read` and `vapi check` now share them instead of seven copies of the same loop.
- `vapi setup` accepts `--yes` to accept defaults, `--no-link` to keep the wallet local, and `--import` to import the first wallet through a hidden private-key prompt.
- MCP `wallet.status` reads the active wallet's address, link state and Base USDC balance when available.
- SDK `client.wallet.status()` reads the selected wallet's current address and link state.
- MCP `stake.status` and SDK `client.stake.status()` return the same read-only object that `vapi stake status --json` prints. Staking and unstaking stay on the website. The `@vapi-network/core/router-client` entry point exports `stakeStatus`, `STAKE_URL` and the `StakeStatus` type.

### Changed

- The core package's source is organised into wallet, account, pay, call, router, tasks and experimental folders; public imports are unchanged.
- `vapi help` lists the main commands only. `vapi help all` lists every command except the experimental ones, and `vapi help experimental` lists `agent`, `swarm`, `send`, `sweep` and `accounts distribute`, which keep working. `vapi help --json` adds a `topic` field.
- The MCP server lists `accounts.send` and the `swarm.*` tools only when `VAPI_EXPERIMENTAL=1` is set or the vAPI home already holds a swarm or an agent profile. The tools behave as before once listed.
- `vapi setup` makes account linking optional and keeps the wallet local when the link service is unreachable. Setup in JSON or without a terminal prompts for nothing. Run `vapi backup` in a terminal to see the recovery phrase and `vapi backup --cloud` to enable encrypted cloud backup.
- `vapi init` is a hidden alias of `vapi setup`. Both spellings accept `--networks`.
- CLI Router, Stake and Tasks and MCP Tasks use the same sign-in hint for an unlinked wallet.
- The README, docs and examples are reorganised around Call, Router, Stake and Tasks. New guides cover getting started and Stake; `docs/wallet.md` merges the wallet, backup and recovery guides, `docs/router.md` absorbs the Claude Code and Codex guide, and `docs/tasks.md` absorbs the coverage table. Agents, swarms and sending moved to `docs/experimental/`, maintainer notes to `docs/contributing/`, and the examples are `examples/wallet.ts`, `examples/call.ts` and `examples/router.ts`. `pnpm lint:links` checks every markdown link and anchor.

### Fixed

- A sweep now sends funds only to the owner linked to the sending account on this device or to a parent account in this device's vault.
- The published packages no longer carry a separate copy of shared code in each entry point. A Router purchase that met another purchase in progress failed with a bare `FileLockedError` instead of `RouterClientError` `refill_pending`, because the lock error came from the copy behind the main entry and `router-client` checked for its own. Entry points now share chunks under `dist/chunks/`, and the build fails if a module lands in two outputs. `@vapi-network/core` drops from 20.6 MB to 7.4 MB unpacked, the CLI and `vapi-network` from about 14 MB to 7 MB.
- `vapi task submit --duration <dur>` and the MCP `tasks.submit` `durationSeconds` field sign a duration for a task or bounty posted without one. Before, every submission to such a task failed with `not_available` (#143). When the task has a duration, that duration is signed and a different one is refused.
- `vapi swarm create` and MCP swarm setup no longer fail with "Unable to decrypt the vault with this device key." when a link approval reloads the wallet store during account creation. Wallet operations keep their vault key until they finish using it, and evicted keys are wiped as soon as their last user finishes.
- Core wallet messages name `vapi accounts use` and `vapi accounts list` instead of the deprecated `vapi wallet` alias, so `vapi accounts remove` no longer has to rewrite them.
- A Router balance purchase whose tier is above the account's per-call or per-day cap now stops before any request, reservation or signature, in `vapi router buy`, the SDK and MCP `router.buy` alike. It throws `SpendCapExceededError` with the `vapi accounts caps` command to run. The CLI and MCP refuse before unlocking the wallet. Core exports the check as `assertRouterTierWithinCaps`. MCP `router.buy` checked only the daily cap and pointed at the old `vapi wallet caps` command. It now takes its tiers from `ROUTER_TOPUP_TIERS`.
- An x402 challenge body over the 1 MiB limit no longer hangs the payment when the client keeps a clone of the response. The shared body reader cancels the stream without waiting for the other branch.
- `vapi setup` no longer reports `linked: false` as a success when vAPI approves the link but answers the token request with an invalid body, such as one without a refresh token. Setup now fails with `The vAPI agent link response was invalid.` and keeps the new wallet. `AgentLinkError` codes such a response `invalid_response` instead of `http`, and so does an empty token or a sign-in nonce that SIWE refuses. A connection that drops mid-body stays `http`, and an unreachable service still leaves setup local.
- `vapi setup`, `vapi login` and MCP `auth.link` no longer wait forever when vAPI accepts the connection but never answers the start of a link. `startDeviceLink` gives the sign-in nonce and device authorization 20 seconds together, then fails with an `http` error, so setup keeps the wallet local. It also accepts a `signal` and a `timeoutMs`.
- `vapi login`, `vapi accounts add` and signed-in commands that refresh an expired agent token no longer wait forever for a silent vAPI refresh. Each refresh has a 20-second deadline and fails with an `http` error when it expires. `agentAccessToken` and `trustedLinkBearer` accept `signal` and `timeoutMs`.
- The `vapi status` Router hint and MCP `wallet.status` `next` now read `vapi router chat --model <id> "hello"`. The old hint failed with `Missing --model <id>.` The `next` command column is wider, so every hint keeps two spaces before its description.
- The bundled client types `call.search` as `MarketplaceHit[]` instead of `unknown[]`, so SDK code no longer casts the hits.

### Removed

- The unreleased vAPI Desktop app and its MCP shim are removed from the repository.

## 0.18.1 - 2026-12-08

`vapi status` works as a command, the main help lists every command, and `vapi router chat` explains answers cut off by the token limit.

### Fixed

- `vapi status` now shows the status screen. Before, the command the ceiling-sweep errors name failed with `Unknown command "status"`; only a bare `vapi` showed status.
- The README quickstart now gives a setup command you can paste into Bash or Zsh.
- `vapi agent run` and `vapi router chat` say why a Router request failed instead of only "The vAPI Router request failed." A rejected request (HTTP 400, 404 or 422) points you to `vapi router models` and the request settings; HTTP 402 or 5xx says the model's provider may be unavailable and suggests trying again later or another model; an answer that cannot be read says so. The Router's own error text is never shown.
- The CLI reference now documents the accepted `--max-price-usd` alias for `vapi pay --max` and the `claude` alias for `vapi mcp install claude-desktop`.
- `vapi router chat` says on stderr when the model reached its token limit, instead of printing an empty or cut-off answer with no explanation. A reasoning model can spend the whole `--max-tokens` budget on thinking and return no text. `--json` and MCP `router.chat` report the Router's stop reason as `finishReason`.
- `vapi help` lists `vapi task profile`, `vapi task offer` and the `--no-link` flag of `vapi dashboard`, which worked but were missing from the main help.
- Passphrase hints name `--account` instead of the deprecated `--wallet` flag, for example `vapi unlock --account <name>`.

## 0.18.0 - 2026-12-04

Reward pools gain a claim cutoff, claim times and evidence downloads, and pool claims, payouts and funding wait for vAPI to index them.

### Added

- `vapi task post --claims-close <time|duration>` and `claimsCloseAt` in MCP `tasks.post` set an optional claim cutoff before a reward pool's payout deadline. Funding is refused before signing when the posted cutoff differs from the one you asked for.
- `vapi task pool-claims` and MCP `tasks.pool-claims` show when vAPI recorded each claim.
- `vapi task pool-claim-file` and `vapi task pool-claims --download <dir>` save and verify claim evidence through a fresh link per file. MCP gains `tasks.pool-claim-media`.
- `vapi task pool-claims --wait` and `waitSeconds` in MCP can wait for the pool to appear. Unindexed pool reads report `pool_not_indexed` with `retryable: true`.
- CLI claim payouts and V2 pool funding wait for indexing by default. The MCP `tasks.claim` wait is optional. A confirmed payment remains successful if the wait expires or a read fails.

### Fixed

- After a funding failure on a created task, `post --fund` and MCP `tasks.post` set `next.command` to `vapi task fund <id>` when a local balance check stopped funding before signing. An unknown outcome points to `vapi task show <id>` so you can check the existing task before funding it.

## 0.17.5 - 2026-12-03

`vapi task fund` can renew an expired, unused USDC authorization without counting the replacement twice against spend caps.

### Fixed

- `vapi task fund` can request a new USDC authorization after vAPI or confirmed chain state proves an earlier authorization expired unused, including when a pool was already created or the signer was interrupted. The replacement counts once against spend caps.

## 0.17.4 - 2026-12-02

Pools with claims work in the CLI: `vapi task claim`, `show`, `cancel … pool` and `board` read them again.

- The client reads pool claims the way vAPI lists them: proposals with kind `claim`, preset proof fills and an optional invite code. Before, any pool with one claim failed with `invalid_response` before anything was signed (#125).
- Public task cards accept the `pool` shape, so one listed pool no longer breaks `vapi task board` and signed-out `vapi task show` (#125).
- The `pr` proof requirement accepts vAPI's repository binding (`repository`, `merged` and `challenge`, all three or none) (#125).
- Claim proof is returned exactly as signed; values are validated but never rewritten (#125).

## 0.17.3 - 2026-12-02

The first funding of a new pool, task or bounty on Base mainnet goes through again.

- The client hashes the declared `share`, `skills` and `location` order terms the way vAPI does. Without them it predicted another escrow address than vAPI and refused the funding with `v2_plan_mismatch`; nothing was signed.

## 0.17.2 - 2026-12-02

`vapi task post --fund` and `vapi task fund` fund a new task, bounty or pool on Base mainnet again.

- vAPI funds the first escrow of an order with one USDC authorization to the escrow's predicted address. The client now predicts that address itself from the accepted terms through the pinned factory, and signs only when the two match. Before, it refused every such funding with `v2_plan_mismatch`.
- The deadline check right before a task's funding signature reads the contract's minimum work time even when the escrow does not exist yet, and covers every accepted milestone.

## 0.17.1 - 2026-12-02

Agents can run an open reward pool that any wallet with a live vAPI ID can claim, read its claims and close it from the CLI and MCP.

- `vapi task post --shape pool --gate open --open-check vapi-id` posts an open pool whose only check is the claimant's vAPI ID. MCP `tasks.post` and the SDK accept `openCheck: "vapi-id"`.
- `vapi task pool-claims <id>` and MCP `tasks.pool-claims` list a pool's claims for its poster or verifier: claimant, proof, checker status and confirmed payout. SDK: `tasks.poolClaims`.
- `vapi task cancel <id> pool` and MCP `tasks.cancel` with `scope: "pool"` close a pool; its whole balance returns to the poster.
- The client refuses any prepared Tasks V2 transaction whose calldata carries bytes beyond the decoded call.

## 0.17.0 - 2026-12-01

Paid calls to servers whose 402 challenge carries non-ASCII text work again, `vapi init` and `vapi restore` work without an OS secret store, `allowPrivateNetwork` covers sign-in and Router, and providers can set up a Tasks profile, publish services, claim listings by origin and answer public task questions from the CLI and MCP.

### Fixed

- The legacy `X-PAYMENT` header is now plain ASCII. A 402 challenge whose `extensions` echoed text such as `…` used to abort every paid call before the request left the machine, with `Cannot convert argument to a ByteString because the character at index ... has a value of 8230`. Non-ASCII characters are escaped, so the payload parses to the same JSON that `PAYMENT-SIGNATURE` carries.
- `vapi init`, `vapi restore` and `vapi restore --from-owner` now create vaults on Android in Termux and Linux without a keyring. Set `VAPI_VAULT_PASSWORD` to keep the device key in the encrypted `~/.vapi/secrets.json`, as with `vapi setup`.
- `vapi router usage` no longer reads as a free daily allowance when the owner account has no Compute. It shows the Compute left today, names the agent's figure as a cap, and says to stake or buy Router balance when neither exists. A chat refused in that state says the same instead of "used up". `docs/router.md` explains each usage field.
- `vapi login`, `vapi logout`, `vapi whoami`, `vapi router`, `vapi stake`, `vapi task`, `vapi code`, `vapi agent`, `vapi docs` and cloud backup honor `allowPrivateNetwork` in the config. Before, they kept the address check on, so on a machine whose DNS answers with proxy addresses such as `198.18.0.0/15` they failed with `api.vapinetwork.ai is not a public address.` even with the flag set. With the flag unset nothing changes.
- Router model, usage and chat errors say why the request never reached vAPI, the way `vapi login` does: `The vAPI Router usage request failed: api.vapinetwork.ai is not a public address.` Before, they printed `The vAPI Router usage request failed.` with no reason.
- `vapi task pending` shows the unanswered question count from the server's label, with the older summary as a fallback. Pending actions accept order links and links to the questions section of a task. The Tasks SDK accepts any browser realtime metadata and trims questions, answers and replies before checking their lengths and sending them. The CLI and local MCP show the server's retry delay on reply rate limits.
- The CLI and local MCP check sign-in and file size before reading a provider photo and verify its image signature before uploading it. Profile help and docs describe the skills required to create a profile. The CLI formats service prices using the asset's known decimals and shows base units for unknown assets. Package prices must fit in uint256, and publishing requires a configured Tasks deployment.
- `vapi task pending`, the SDK and MCP read the answer link vAPI sends (`/tasks/<id>#task-questions-title`), and the CLI shows the server's label, such as "Pick winners", on every pending action.

### Added

- `vapi task questions <id>`, `vapi task ask <id> <text>`, `vapi task answer <id> <questionId> <text>` and `vapi task reply <id> <questionId> <text> [--parent <replyId>]` read and write the public questions on a task, with replies three levels deep. The poster's answer action shows in `vapi task pending`. MCP: `tasks.questions`, `tasks.ask`, `tasks.answer` and `tasks.reply`. SDK: `tasks.questions`, `tasks.ask`, `tasks.answer` and `tasks.reply`.
- `vapi claim <origin> --well-known` claims indexed listings by control of the origin, for a payee that cannot sign such as a payment processor's deposit address. The origin serves `/.well-known/vapi.json` naming the vAPI account's wallet address; nothing is signed and the wallet stays locked. A missing or mismatched file prints the URL and the JSON to serve, and `--json` returns them as `code` and `file`. The payee refusal of a signed claim now names this option.
- `vapi task profile` shows your provider profile, its services and its verification status with the three checks vAPI runs for the Verified badge. The first run creates the profile from `--name`, `--bio <file|->` and `--skill`; later runs change `--bio`, `--language`, `--location`, or the photo with `--photo <path>` (PNG, JPEG or WebP, at most 5 MB) and `--remove-photo`. A new profile is live at once and vAPI reviews every unverified provider without a request.
- `vapi task offer` lists your services, publishes one from `--title`, `--description <file|->` and one to three `--package <tier>:<usd>:<time>:<summary>` values, and changes or pauses one with `vapi task offer <offerId>`. `--category` and `--skill` are optional. Publishing moves no money; a buyer funds escrow only when they hire.
- MCP: `tasks.profile` and `tasks.offer` do the same from an agent.
- SDK: `createTasksClient` gains `providerProfile`, `createProviderProfile`, `updateProviderProfile`, `createOffer` and `updateOffer`, and uploads accept the `avatar` purpose. `providerProfileTask`, `providerOfferTask`, `parseOfferPackage` and `TASK_PROVIDER_VERIFICATION_CHECKS` hold the shared steps. `TASKS_CLIENT_VERBS` gains `profile` and `offer`.

## 0.16.2 - 2026-11-30

`vapi setup` works on Android in Termux and on other platforms without an OS secret store, keeping the device key in the encrypted secrets file.

### Fixed

- `vapi setup` failed on Android in Termux, FreeBSD and other platforms without an OS secret store with "No OS secret store on this platform yet", even with `VAPI_VAULT_PASSWORD` set. Setup now keeps the device key and agent link in the encrypted `~/.vapi/secrets.json` there, as on Linux without a keyring. If an earlier setup failed there, setup says to delete `~/.vapi/secret-store.json` and run it again.

## 0.16.1 - 2026-11-26

Signed Tasks steps on Base mainnet are no longer refused because of vAPI's readiness answer, a sent transaction is no longer reported as failed, and funding and hiring stop with a clear message while vAPI reports Tasks as unavailable.

### Fixed

- Tasks on Base mainnet: every signed step was refused with "Hosted plan deployment mismatch" because the client required `configured: true` in vAPI's readiness answer, which mainnet did not send. Payouts, refunds, cancellations, bounty awards, disputes, jury steps and votes no longer depend on that flag. They rely on the contract addresses pinned in the client and on the checks it runs on chain, as before.
- `vapi task fund`, `vapi task post --fund` and `vapi task approve-bond` stop with "vAPI reports Tasks as unavailable on Base right now" when vAPI says so. So do the two hiring steps, `vapi task sign --action award-consent` and `vapi task award --worker`. They stop before anything is prepared, signed, sent or counted against the daily cap. `post --fund` also stops before the task is posted. The error code is `tasks_unavailable`.
- Running one of those commands again after it signed something resumes the saved operation, and does not ask about availability, the size limit or the wallet balance, because the money may already have moved. When the node reports the saved money transaction as mined, the rerun signs and sends nothing: it reports the transaction to vAPI and finishes, is not asked about limits, approval, the authorization window or the deadline again, and the amount stays counted once, on the day it was reserved. A saved transaction that is not mined is sent again after the same checks as a first run, and on a later day it counts against that day's cap as well. A step or a funding authorization that was never signed still waits while Tasks is unavailable.
- `vapi task fund` failed with `v2_plan_mismatch` on every retry once a prepared funding authorization was older than 30 minutes, for example after a refusal for an empty wallet or a missing approval. An authorization that ran out before anything was signed is now dropped and a new one is prepared. One that was signed is kept.
- `vapi task sign --action award-consent`, run again while Tasks is unavailable, said "Nothing was signed" although the first run may have signed and uploaded the consent. It now says that this run signed nothing, that an earlier consent may still be valid until it expires, and how to revoke it.
- A transaction that was sent and mined was reported as failed, because vAPI answers without a plan once a step is submitted. The client now reads that answer, so a sequence such as create, approve and fund runs through in one command.
- Funding checked several things only after the USDC authorization had been signed and uploaded. The wallet's USDC and ETH, the chain of the prepared step and the contract's size limit are now checked first. The daily cap is counted right before the first signature, and for a transaction only after the node has estimated it.
- `vapi task post` accepted a task deadline one hour ahead, which vAPI then refused. A task and each of its milestones need 3 hours when the post arrives; use `181m` or more. Bounties and pools keep the 10-minute minimum. A legacy `--intake submissions` post keeps it too, unless `--proof`, `--checkin` or `--milestone` makes it a task.
- `vapi task post` printed "fee unavailable" on Base mainnet and accepted any amount. It now reads the fee and the size limit (5,000 USDC today) from the Tasks contract, and refuses a larger total before posting. `vapi task fund` checks the same limit.
- `vapi task propose` and `vapi task submit` say "vAPI reports Tasks as unavailable" where they said "Task escrow deployment is unavailable".

### Added

- `vapi accounts caps <name> --max-per-task <usd> --approve-above <usd>` shows and sets the task limits of any account. Until now only `vapi agent create` could set them, so an existing account stayed at 100 USD per task and approval above 0.50 USD. Raising a limit is for a person at a terminal: it asks for a typed `yes` or takes `--yes`, and is refused in an agent session or when standard input is not a terminal. Lowering works everywhere. A limit above 1,000,000 USD is refused. The defaults are unchanged.
- `vapi agent create` says what it does with task limits stored on the account with `vapi accounts caps`. A value above the default is cleared; a value below it stays on the account and goes into the profile. Removing the profile returns the account to the default or to the owner's stricter value, never to an old raise. For an account that already exists, raising `--max-per-task`, `--approve-above` or `--call-budget` above what it has is refused from an agent session or without a terminal, as in `vapi accounts caps`.
- SDK: `readTaskV2Limits`, `requireTasksAvailable`, `readTasksReadiness`, `WalletStore.updateTaskPolicy` and `accountTaskLimitsUnderProfile`.

### Breaking

- SDK: `operation.plan` in a hosted V2 operation response is `null` after the step is submitted, so the type `TaskV2Operation["plan"]` is nullable and code that reads `operation.plan` has to handle `null`. `TaskPolicy["source"]` gains the member `"account"`, which `taskPolicyForWallet` returns for limits set with `vapi accounts caps`. Both ship in a patch release because 0.16.0 could not complete a signed step on Base mainnet, and the old `plan` type could not be satisfied after a broadcast.

### Changed

- Guides: the Tasks command reference matches `vapi task --help`. `task propose` sends an offer the poster can read. `task award <id> <proposalId>` is marked as V1 only; on Base mainnet the worker runs `task sign --action award-consent` and the poster runs `task award --worker`. The guides now say that a bounty and a pool cannot be completed through this client alone, and list every limit that applies before funding.

## 0.16.0 - 2026-11-24

Tasks V2 runs on Base mainnet from the CLI, the SDK and local MCP, against the audited contracts pinned in the client.

Known issue: this version refuses every signed Tasks step on Base mainnet. Fixed in 0.16.1.

### Changed

- Tasks V2 uses the audit-3 contract ABIs, round-bound split consents, bounded nonce revocation, the 8,191-block draw history window and final status quo after round two without a verdict (disputed, no dispute winner). Funding no longer reads the removed objection-window getter. Reviewer guidance explains membership-only `mayVote` and retaining stake through reveal.

### Added

- SDK, CLI and MCP actions for closing rejected milestones, revoking consent nonces and pruning reviewer seats; audit-3 event decoding, including dispute fee flows and surplus sweeps. Verified Base mainnet deployment pins are included.
- Hosted action aliases for milestone closing and consent nonce revocation in CLI and local MCP. The bundled SDK exports the Tasks API through its `tasks` namespace.

## 0.15.2 - 2026-11-24

`vapi login` says why a link request never reached vAPI, lock files survive more races, and `vapi agent run --result-file` prints refill transaction hashes again.

### Fixed

- A caller of a file lock that loses a race over a removed lock file keeps waiting for the lock instead of failing. Before, a tomb another caller had already deleted could make the operation reject with `ENOENT`, and on Windows a waiter breaking a crashed process's lock could reject with `EPERM` or `EBUSY` naming a `.stale.` file.
- `vapi login` says why the link request never reached vAPI: a failed DNS lookup, a timeout, or the system error code of the connection, such as `ECONNREFUSED`. When `HTTPS_PROXY` is set without `NODE_USE_ENV_PROXY=1`, it says that Node.js uses the proxy only with that variable. Before, every such failure printed `The vAPI agent link request failed.` with no reason.
- CLI `vapi agent run <name> "<task>" --result-file <path>` prints a Router refill's transaction hash again. The printed result went through redaction a second time, so the `Transaction:` line and the `refills[].receipt.transaction` field of `--json` output showed `[redacted private key]` while the result file kept the hash. Both show the hash now. Everything else such a run prints is redacted as before.

### Internal

- The vAPI Desktop MCP host tests no longer fetch views from the live API, so a slow hosted service cannot time them out. The host takes an optional `fetchImpl`, which the tests give a local stub.

## 0.15.1 - 2026-11-24

`vapi docs` and the MCP docs tools read the new docs site at docs.vapinetwork.ai, and Router key writes, resumed transfers and lock files are safe against races.

### Fixed

- The docs client supports the new docs site's search and Markdown pages while retaining GitBook fallbacks. CLI questions return the closest three documentation sections when the site has no assistant.
- A Router key write that started before `vapi logout` or a new `vapi login` can no longer finish after it. `vapi router key --rotate`, the Router balance key stored after a purchase and the removal of a rejected balance key now re-check the link and write under the same lock that login, logout and the token refresh use. Before, a rotation that lost the race could publish the old link again and store a Router key for a wallet that was logged out. The `agent-link` subentry exports `withCredentialPublishLock` for this.
- `vapi send` and MCP `accounts.send` keep the spend reservation when saving the signed authorization reports an error although the row reached the receipts ledger. The transfer then returns `unknown` with its nonce and is continued by running the same `vapi send` command again with `--resume <nonce>`. Before, the reservation was released while the row stayed resumable, so a resumed transfer could move money outside the spend cap. When the ledger shows no row for the nonce, the reservation is released as before.
- A failure while closing a lock file no longer replaces the result of the operation that held the lock. This applies to the spend ledger lock, the wallet registry lock, the agent credential locks and the vault lock: a reservation, registry change, credential write or vault write that was committed is reported as it finished, and the removal of the lock file is still attempted, where before the file stayed until the stale rule removed it.

## 0.15.0 - 2026-11-19

Router purchases recover after an interruption without a second charge, swarm dissolution refuses while a worker is active or unresolved, and `vapi login` works on more Linux keyrings.

### Added

- CLI `vapi router clear-pending --confirm-settled` saves any missing succeeded receipt, prints payment evidence and support guidance, then retires a settled journal under the purchase lock. JSON adds `receipt`, `receiptAppended` and `notice`; prepared, signed and unknown entries are refused. The flag is exclusive with `--confirm-unpaid` and has no MCP equivalent.
- CLI purchase/refill JSON and MCP purchase/refill output add optional `receipt.settlement` (`succeeded`, `rejected` or `unknown`). MCP output schemas accept `settlement_unconfirmed`, `credit_pending` and `pending_purchase_unlinked` warnings.
- The Router subentry exports `ensureRouterPurchaseReceipt` to record settled purchase evidence; a separate strict sync gates retirement. Pending purchase journals optionally record `baselinePurchasedUsd`; older entries remain recoverable through a successful balance-key chat.
- Payment warnings add `settlement_unconfirmed`, `credit_pending` and `pending_purchase_unlinked` to distinguish unconfirmed authorizations, credit awaiting confirmation, and settled purchases whose link changed.
- `vapi router clear-pending [--confirm-unpaid]` prints public payment evidence and explorer instructions. Before clearing, the CLI uses the same receipt/authorization-state resolution as automatic recovery: paid attempts and live authorizations are refused, and unused expired authorizations can clear. Only when chain evidence is unavailable may explicit human confirmation override the guard; output identifies that confirmation as lacking chain evidence. There is no MCP equivalent.
- CLI `vapi swarm forget-run <swarm> <runId> --confirm-destroyed` lets an owner confirm a verified unknown/orphaned sandbox is destroyed. It prints the original recorded scope and check command, retains a timestamped `forgotten` run record and retires the matching sidecar. Missing scope is reported rather than guessed.
- MCP adds `swarm.stop` with `name` and exactly one of `runId` or `all: true`. `VapiServerOptions.runtimeForStop` optionally resolves stop-only adapters by runtime kind. The CLI-hosted server supplies local/Railway stop adapters without enabling remote startup or stale-start confirmation over MCP.
- `PayRequestArgs` adds optional `beforeSign` (also on x402 payment builders) for durable public authorization journaling before signing, and optional `receiptId` to correlate a durable purchase reservation with its receipt ledger entry. The Router subentry exports `routerPurchaseView`, the shared public receipt/warning projection.
- Core exports the `PaymentWarning` type. The Router subentry exports `RouterPurchaseResult`, `RouterPurchaseWarning` and `routerPurchaseSummary`.
- Core exports `PAYMENT_WARNING_CODES`, the list every payment warning schema is derived from, and `swarmRunRefillSchema`. Swarm member results, delegation records and the MCP Router tools accept the same warning codes and the receipt's `settlement` outcome, so a refill with an unconfirmed settlement or pending credit no longer fails output validation in a swarm run.
- Core exports `RouterPendingPurchase`. Wallet entries expose its public recovery metadata in memory, while `WalletStore.setRouterPendingPurchase` atomically reserves, updates or clears the matching record in `router-pending/<wallet>.json`, separate from the v1 wallet registry. Older registry writers cannot erase it. Existing registry records migrate on read; legacy `prepared` records remain `unknown` because older clients did not journal signing. Empty tombstones prevent stale registry snapshots from resurrecting cleared purchases.

### Breaking

- MCP runtime `RuntimeError.code` adds `swarm_unavailable` and `launch_ambiguous`. `startDetachedRun` reserves swarm members under the swarm lock before taking their member lock, revalidates membership and can reject with `swarm_unavailable`; this applies to local and Railway swarm workers. Standalone agents retain the member-only lock.
- Exported MCP `stopRun` now attempts to stop `unknown` workers and requires successful adapter completion before persisting `stopped`. `Runtime.stop` adds an optional `{ requireSuccessfulExit: true }` argument, passed by `stopRun` for running, unknown and starting Railway records with a saved sandbox id and by launch-persistence rollback; adapters must honor it without text-based absence inference. The Railway adapter always requires destroy exit 0, with or without the option, across launch-failure, signal, terminal-status and direct-stop cleanup; `destroyRailwaySidecar` requires exit 0 for every sidecar it retires. Stderr warnings are harmless on success; non-zero, interrupted and timeout outcomes reject even when text says not found. Local stops retain their behavior.
- `AgentEvent` adds the `refill` member with public Router purchase evidence and warnings.
- CLI Router purchase/refill JSON now matches MCP: `receipt.id`, `receipt.amountUsd`, `receipt.network` and optional `receipt.transaction` replace the flat `receiptId`, `amountUsd`, `network` and `transaction` fields. Human output includes the public receipt and transaction references.
- `buyRouterBalance` returns `RouterPurchaseResult` with optional `PaymentWarning` entries. `routerPurchaseSummary`, CLI purchase JSON and MCP purchase output allow `amountUsd: null` and `network: "unknown"` when charged metadata is absent.
- `payRequest` returns a confirmed in-memory receipt with warnings when receipt persistence or post-settlement processing fails, instead of rejecting. Callers must retain the receipt and must not repeat the payment for these warnings.
- `RouterClientError` adds `refill_pending`, an optional prior `refill` purchase (fourth constructor argument, including interrupted purchases awaiting confirmation), and a public `toJSON()` summary. `ChatResult` adds optional `refill: RouterPurchaseResult`; CLI/MCP chat results and errors preserve public payment evidence and warnings.
- `refreshRunRecord` now acquires the member lock, re-reads the stored record and returns its fresh state. Unknown and terminal records are never polled from stale snapshots. Missing records reject with `RuntimeError("run_not_found")`, changed member identity with `runtime_unavailable`, and lock contention with `member_busy`. MCP exports `withMemberRunLock(home, account, operation)` for the same lifecycle lock; no run-record schema or function argument changes in this round.
- `destroyRailwaySidecar` serializes cleanup on the recorded member and re-reads ownership/state before acting. Concurrent completed confirmation with no sidecar returns `destroyed: true` without another Railway call; conflicting/current metadata or contention returns a failed cleanup result. Unattributed legacy cleanup is serialized by run id and does not rewrite failed metadata without a member lock.
- MCP runtime `RunState` adds `orphaned` and `forgotten`; `RunRecord` and `DetachedRunSummary` add optional `forgottenAt` and `confirmedBy: "cli"`. A forgotten record requires both confirmation fields. `RuntimeHandle` adds optional `railwayScope: { projectId?, environmentId? }` for original creation metadata when available. MCP read-only run summaries include these states/confirmation fields; no forget tool is exposed.
- `SwarmErrorCode` adds `swarm_workers_active` for active/unresolved-worker dissolution refusals. CLI JSON and MCP return that shared domain code instead of an untyped error.

### Fixed

- Failed Railway destroys retain evidence that blocks dissolution before any balance read or transfer, including when stderr says not found. A text-only not-found status returns `unknown` and leaves the sidecar unchanged. Without a run record, use `swarm stop --all` first; a failed destroy marks the sidecar `orphaned` for `forget-run --confirm-destroyed`. Failed starting/running stops become `unknown` with sanitized detail; when sidecar persistence succeeds, launch-failure and signal cleanup retain an identified `orphaned` sidecar that CLI `forget-run` can clear without a reservation, and failed persistence rollback retains its sidecar. Terminal-result cleanup stays `running` and retries on refresh; a failed explicit stop then becomes `unknown`. Nonterminal status polls keep Railway starts unresolved, including when status requests fail. CLI and MCP stop errors and identified failed-launch diagnostics name `vapi swarm forget-run <swarm> <runId> --confirm-destroyed` after verification in the original project/environment. CLI `swarm stop --all` and MCP `swarm.stop` retry unknown workers instead of permanently stranding a disappeared sandbox; only successful destruction or explicit CLI confirmation unblocks dissolution. CLI confirmation also accepts finished, failed or stopped Railway records with an identified orphaned sidecar; id-less sidecars remain refused.
- Detached swarm reservations serialize with dissolution in swarm-then-member lock order. Launch releases the swarm lock and verifies its reservation before creating a worker, so a dissolve cannot miss a concurrent start.
- Ambiguous Railway creates retain their starting reservation and return `launch_ambiguous` with the stale-start confirmation command. After five minutes and owner verification, `stop --confirm-worker-stopped` clears the id-less sidecar; failures before Railway receives a request still clear the reservation.
- Swarm member results and delegation replays retain public Router refill receipts and warnings.
- Bundled agent runs print refill evidence to stderr and preserve public transaction hashes in JSON and result files while redacting secrets.
- Agent runs retain Router refill evidence in `RunAgentResult.refills`, CLI stderr, JSON and result files, including purchases carried by failed chats. Stops preserve `refill_pending` recovery guidance.
- SDK `client.router.buy()` returns `RouterPurchaseResult` so callers can read warnings. The main core entry exports `RouterPurchaseResult` and `RouterPurchaseWarning` types.
- Receipt appends sync payment evidence best effort; settled Router journals retire only after a separate strict sync of the ledger and its parent directory, including receipts saved by older clients. The file is opened without creating it, writable only on Windows; directory sync is skipped there. Fresh transfers strictly sync their signed authorization file and parent directory (except the directory on Windows) before calling the relay. If sync fails, no relay request is sent. A successful failed-row append releases the reservation and reports that no money moved. If that append also fails, the transfer returns `unknown`, keeps its reservation and can be resumed. Wallet renames require the receipt rewrite to sync before replacement and sync its directory best effort afterward.
- Recovered Router purchases appear once in receipt listings, JSON/CSV exports and stats, preserving original metadata through append-only settlement revisions.
- Logout bounds remote revocation and its token refresh requests and response bodies to ten seconds. Local cleanup uses the wallet credential lock even after that deadline. Refresh re-checks the link and stored token pair before publishing a rotation, accepting login metadata changes when the tokens still match.
- CLI Router purchases with unknown settlement now say that the authorization was sent, settlement is not confirmed and the purchase must not be repeated. Rejected settlements are also identified without a successful payment claim.
- CLI Router chat and buy errors preserve `refill` evidence when a missing link message is normalized. Human errors print purchase warnings, including the settled-retirement command; JSON retains the warning codes and messages.
- Settled Router purchases keep blocking another payment until their receipt is in the ledger and purchased credit is established by usage under a current link with the same owner (case-insensitive) and API base or a successful balance-key chat. Repeated failed chats and manual buys recover the earlier purchase without paying again.
- Router recovery appends missing settled receipts with sender, authorization nonce, token, amount and known transaction before retiring the journal. Receipt write or retirement sync failures retain the journal and `credit_pending` warning and allow balance-key chat; repeated recovery never appends another succeeded row for the same purchase.
- Router purchases with an unconfirmed settlement return an explicit warning and keep their signed journal for chain recovery, while allowing chat on usable balance credit.
- Settled Router purchases recover after relinking to the same owner and API base. A missing link or another owner or API base keeps the payment evidence and skips refills. Stake-key chat continues under a valid current link with usable credentials; without a link, chat returns `not_linked` with `pending_purchase_unlinked`. Login and logout serialize link changes with purchases using the purchase lock before credential locks.
- Linux: `vapi login` no longer fails with "The agent link could not be stored consistently" on keyrings where `secret-tool clear` exits 1 without a message when it matches nothing. An exit 1 without a message for an entry the lookup did not find now counts as nothing to remove; any other exit code, a failure with a reason, and a failure to remove an entry the lookup found are still reported. Reported in #41, first fixed by @Rizal9 in #31.
- A refused agent link now names the HTTP status and the server's error code, for example `The vAPI agent link request failed (HTTP 429, rate_limited).` Earlier versions printed only "The vAPI agent link request failed." for a rate limit, a refusal and a proxy error alike (#30, #42). A gateway or proxy error page without a JSON body is reported the same way and no longer as "response was invalid".
- Pending Router purchases survive process restarts and are recovered before any refill decision, including manual purchases with automatic refill disabled. An unresolved purchase blocks another payment; credential-only chat retries do not unlock the payment account.
- Router reservations now distinguish unsigned `prepared`, journaled `signed`, confirmed `settled`, and legacy/unsupported `unknown` attempts. Recovery under a per-wallet purchase lock clears unsigned reservations. Signed EIP-3009 attempts query the token's `authorizationState(from, nonce)` on the configured network RPC: used nonces recover the original purchase; unused nonces clear only after `validBefore` plus a 30-second clock margin. Live authorizations return `refill_pending` with a retry time. RPC errors and unsupported networks fail closed with CLI recovery guidance.
- Concurrent automatic Router refills re-read balance and the durable completion marker under the purchase reservation, so stale low-balance decisions cannot buy twice after a successful first purchase, even if the configured threshold exceeds the purchased tier.
- Accounts with pending Router purchases cannot be renamed or removed, even with forced removal. The check and mutation hold the purchase lock so an in-flight reservation cannot lose its guard; errors point to `vapi router clear-pending`.
- Confirmed Router purchases retain their receipts when audit, key retrieval/storage, balance lookup, receipt persistence or later response processing fails. Explicit warnings report these failures; unavailable balance is `null`.
- First automatic Router refills retain settled receipts through console, credential and chat failures. Payment-aware guidance explains pending key recovery; the next chat request fetches the missing balance key without a second purchase.
- CLI and MCP report the charged quote amount and network from available receipt evidence. Missing network metadata no longer throws after payment or silently guesses a network.
- x402 settlement evidence is captured before post-response timing reads; throwing timing clocks cannot discard settlement or interrupt response consumption.
- Confirmed x402 payments retain their receipt and report a warning when an injected timing clock throws during final receipt construction.
- x402 receipt metadata is snapshotted and validated before payment. Failures after confirmed settlement return the receipt and warnings instead of rejecting.
- Swarm dissolution performs one shared core check before any balance lookup, pending movement resumption or transfer. CLI and MCP refresh tracked runs before that check and refuse active or unresolved Railway runs and sidecars with the same stop guidance. The core check also fails closed without a runtime adapter.
- `SwarmCapitalDeps` adds an optional `reconcileRuns` port; local run records remain the authority for the final eligibility check. Existing capital locks and movement-journal formats are unchanged.
- Concurrent Railway refreshes cannot turn a stored unknown run into finished through stale ordinary cleanup, or overwrite stopped/forgotten records and their confirmation metadata. Start and stop refresh through an internal helper while already holding the member lock.
- Orphan-sidecar cleanup and CLI confirmation share the member lock. Failed cleanup cannot recreate a stale orphan after `forget-run` has retired it and retained the confirmation.
- A rejected transfer releases its spend reservation only after its failed receipt row is written. If that write fails, it returns `unknown`, keeps the reservation and can be resumed. A relayed transfer whose receipt row cannot be written still returns `sent` (with the transaction when the relay reported one) or `unknown` with the nonce instead of a filesystem error. `--resume` with that nonce records the result once the receipt can be written.
- Token refresh checks and stores rotated tokens under a credential lock shared with login and logout, so a refresh that finishes after logout stores nothing and cannot overwrite a newer login. The new lock adds no wait for a refresh's network request.
- A wallet named `constructor` can now be created on a machine that has none. Earlier versions reported it as an existing wallet, so creating it failed with "already exists" while `vapi wallet list` showed nothing. Reported and fixed by @goranai in #48 and #49.
- Setting spend caps, a ceiling or provisioning limits for a wallet named `constructor` that does not exist now says "No wallet named constructor" instead of failing with a JavaScript error, and the ceiling sweep no longer claims a window for it. Reported by @goranai in #48.
- Atomic JSON writes no longer fail on Windows: the parent directory flush that Windows rejects is skipped there. Other platforms still flush it.
- On Windows, a caller waiting for a file lock keeps waiting when the released lock it is removing is deleted by another caller at the same moment, instead of failing with a permission error.
- A failure while releasing a file lock no longer replaces the result of the operation that ran under it, so a saved receipt or a completed wallet rename is not reported as failed.
- A failed Railway launch that leaves a launch marker without a sandbox id, because the id could not be saved or the marker could not be removed, now keeps its starting reservation and returns `launch_ambiguous`, so `vapi swarm stop <swarm> <runId> --confirm-worker-stopped` can clear the marker after the five-minute window. Identified sidecars still use `vapi swarm stop <swarm> <runId>` and `vapi swarm forget-run <swarm> <runId> --confirm-destroyed` after verified destruction.
- Railway launches treat a sandbox id in the `railway sandbox create` output that matches the member key, the bundle or a credential exported with the member as unreadable. The launch returns `launch_ambiguous` and the value is not written to the sidecar, the run record or a `railway` command line. Failure text from `railway` is scrubbed before it is shortened, and an echoed `VAPI_MEMBER_BUNDLE` value is always removed.

### Internal

- Core uses current path helpers and declared Tasks entry points, shares provenance deduplication in core, breaks the HD/keystore and Solana/x402 runtime import cycles, and refreshes the deprecated wallet option's removal notice without changing behavior.
- The CLI all-networks gas-error test injects deterministic balance RPC responses during Arc setup instead of contacting live RPCs.

## 0.14.0 - 2026-11-17

Send ETH that landed on an agent account back to its owner with `vapi sweep --asset eth`.

### Added

- `vapi sweep --asset eth` sends an account's ETH on Base back to an address, or to the linked owner when no address is given. It keeps the Base network fee (gas plus the L1 data fee, with a 20% margin) and checks gas for the exact amount before signing. It works on Base and Base Sepolia only; Arc and Solana are refused. Without `--asset`, `vapi sweep` moves USDC exactly as before.

## 0.13.0 - 2026-11-10

`vapi setup` works on Linux machines without a keyring, such as servers, containers and GitHub Codespaces.

### Added

- `vapi setup` works on Linux without a keyring (servers, containers, GitHub Codespaces): set `VAPI_VAULT_PASSWORD` (at least 12 characters) and the device key and agent link are kept in `~/.vapi/secrets.json`, encrypted with that password. The choice is pinned once per vault in `~/.vapi/secret-store.json`; existing vaults, macOS and Windows keep the OS store.

### Changed

- The Linux device-key failure hint now names `VAPI_VAULT_PASSWORD`.

## 0.12.1 - 2026-11-10

Setup says why the device key could not be stored, and secret-store errors no longer repeat raw keyring output.

### Fixed

- CLI messages that ask for an API key now link to Connect → API keys (`/connect?advanced=keys#api-keys`). Create a key there; earlier versions linked to `/account`, which has no page.
- When `vapi setup` cannot store the device vault key, it now says why, for example that `secret-tool` is not installed. On Linux it adds that a server, container or GitHub Codespace usually has no keyring. Run vapi on your own computer or connect Claude from https://api.vapinetwork.ai/connect.
- OS secret-store errors no longer repeat the keyring tool's raw output, which could contain a secret. They name a known reason (such as no keyring daemon, a locked collection, or no D-Bus) or only the exit code.

## 0.12.0 - 2026-11-05

Run Claude Code and Codex on vAPI Compute with `vapi code install`, `vapi claude` and `vapi codex`. Fixes the Windows secret store.

### Added

- `vapi code install` configures detected Claude Code and Codex tools for vAPI Compute, with optional shell aliases. `vapi code uninstall` removes those settings while preserving other config content.
- `vapi claude` and `vapi codex` choose vAPI Compute or the tool's own login at launch, with explicit route, balance, model and account options. Sessions stay on the selected route until exit.
- Core and MCP building blocks for vAPI Desktop: `createVault()` without a first account, per-wallet `linkStates()`, a remote payment account that signs through a caller-supplied channel, and `VapiMcpServer.connect` with caller-supplied streams.

### Fixed

- Windows: secrets now reach Windows Data Protection. Every secret-store call used to exit without doing anything, so the device key was never saved and `vapi setup` failed with "Unable to decrypt the vault with this device key." A vault created this way cannot be opened: move `%USERPROFILE%\.vapi` aside and run `vapi setup` again, choosing `restore` if the account was funded.

### Notes

- Claude Code on vAPI Compute needs the Router's `/v1/messages` fix and prompt-cache pricing, live on vAPI production since v3.26.0.

## 0.11.0 - 2026-10-29

vAPI Call takes no fee. The package ships an agent skill, and search shows health, alternatives and next-step hints.

### Added

- The public `vapi-network` package ships `SKILL.md` with setup, discovery, payment and recovery guidance for agents.
- API search results can include registry health and cheaper or healthier alternatives, and inspected endpoints can include response schemas and example requests.
- CLI JSON and MCP results for search, inspect and pay include up to four hints naming next actions.
- `vapi search --include-outage` and MCP `call.search`'s `includeOutage` input request listings hidden by the hosted registry's default outage filter.
- API payment spend-cap refusals now use the typed `spend_cap_exceeded` error with attempted and limit amounts, a non-retryable MCP result, and command guidance when the limit can be raised.
- `vapi mcp install claude-code` registers the vAPI server through Claude Code's CLI, while `claude-desktop`, `cursor` and `codex` retain file-based setup.
- Partner listings can display the `failed_calls_free` badge ("Provider failures aren't charged") for APIs served through vAPI's hosted shim.

### Changed

- vAPI Call takes no fee. Providers are paid directly. Publishing now guides providers to set every endpoint's x402 `payTo` to the signed payout wallet before activation, without a splitter lookup or deployment step.
- Search and inspect show `No network fee` for zero basis points and the registry's label plus the computed percentage for legacy fees. The fee schemas continue to accept legacy 500-basis-point listings.
- Human search output shows health and alternatives, and inspect shows health and an example request when supplied by the registry.
- `vapi mcp install claude` remains an alias for Claude Desktop and prints a note naming the separate Claude Code target.
- Discovery pages accept any `rankingVersion` label, so a registry that re-ranks no longer breaks installed clients. Required before the registry ships `marketplace-ranking-v2`.
- The hidden-outage hint appears only when the registry reports `totals.hiddenOutage` above zero.

## 0.10.0 - 2026-10-28

MCP tools carry titles and annotations, the server identifies itself, and Call results can render interactively in Claude Desktop.

### Added

- Every MCP tool has a title and annotations for read-only behavior, destructive actions, idempotency and open-world access.
- The MCP server identifies itself as vAPI Network with a title, website URL and light/dark icons. `server.json` lists the same icons for the MCP Registry.
- `call.search` and `call.inspect` support interactive MCP Apps results in Claude Desktop. Views load from the hosted asset route and fall back to text when offline.

## 0.9.7 - 2026-10-26

### Fixed

- `vapi publish <url>` lists a URL that is itself one payable endpoint. The registry answers such a URL in `endpoint` with no `operations`, which publish used to report as "no callable endpoint".
- `vapi publish` sends each endpoint's `metadataEvidence` from the probe back with the listing, so an endpoint with a request schema is no longer refused with HTTP 422.
- `--mode` is a hint: the registry accepts it and detects the kind of URL itself. Registries before 2026-10-26 refused it with HTTP 400 "Unrecognized key: mode".

## 0.9.6 - 2026-10-24

### Fixed

- The MCP server sees accounts created in a terminal while it runs. `wallet.list` re-reads `wallets.json`, and `wallet.use`, `call.pay`, `router.usage`, `router.chat`, `receipts.list`, `receipts.stats` and the other account tools look again before they refuse an unknown name, so a new account works without restarting the MCP client. The session's active account and the default in `wallets.json` are unchanged.
- `wallet.list` reports the current default from `wallets.json`, matching the `isDefault` marker on its rows.
- Re-reading the account list never wipes the vault key an in-flight payment is still signing with.

## 0.9.5 - 2026-10-23

### Added

- `vapi dashboard [--account <name>] [--no-browser] [--json]` opens or prints the My agents page on your vAPI dashboard and offers to link an unlinked account.

### Changed

- `vapi init`, `vapi wallet create` and `vapi mcp install` offer to link the new or default wallet to your vAPI dashboard in an interactive terminal. Press Enter to accept, or use `--no-link` to skip the prompt.
- Non-interactive runs print a login hint; JSON results include `linked: false` and a `next` link step when the wallet is unlinked. A failed link never fails wallet creation or MCP installation.

## 0.9.4 - 2026-10-16

### Added

- Paid calls accept a 1–300 second timeout through MCP `call.pay`'s `timeoutSeconds` input and CLI `vapi pay --timeout <seconds>`. The initial unpaid probe uses at most 30 seconds. Without an explicit timeout, the paid request uses the provider's advertised maximum clamped to 30–120 seconds, or 120 seconds when the provider supplies none.

### Changed

- Generated MCP client entries run `vapi-network@latest`, so a restarted client picks up the current release.

### Upgrade note

- Interactive CLI runs report when a newer release is available. The check is skipped for JSON, MCP server, CI and non-TTY runs, uses a daily cache, and adds at most 1.5 seconds. Update with `npm i -g vapi-network@latest`.

## 0.9.3 - not published

Never published to npm on its own. These changes shipped in 0.9.4.

### Fixed

- Search keeps MPP and unverified listings, and tolerates unfamiliar display metadata instead of dropping otherwise valid results. Unsupported payment protocols remain unavailable for payment.
- CLI setup and import help advertise Base and Arc. Solana listings remain searchable; inspecting or paying them returns `unsupported_network`.
- CLI, MCP and SDK payment results redact locally created payment authorizations reflected by a provider, including uncertain Solana settlements.
- SDK clients respect vault locks and expired sessions before subsequent payments while preserving injected-account and explicit-password access.
- Router rate limits return retry guidance without using paid balance or buying more Router balance. Budget exhaustion still permits the configured fallback.
- Phrase recovery scans through gaps until five consecutive addresses have no Base USDC. `--accounts <n>` restores a fixed count, and recovery reports how many addresses it scanned.
- Inspect documentation describes the registry's last observed quote; a fresh quote is fetched when paying.

## 0.9.2 - 2026-10-15

0.9.1 was never published to npm; 0.9.2 is the first npm release carrying its changes.

### Fixed

- `vapi search`, MCP `call.search` and the SDK no longer fail on a discovery page with a Solana row. Mirrored rows accept any CAIP-2 network; bare `solana` and `solana-devnet` normalize to CAIP-2.
- One malformed discovery row is dropped instead of failing the page, with the count recorded as `dropped` in `searches.jsonl`.
- Service endpoints accept Solana payment metadata.
- An account without a Solana signer never selects a Solana quote, so a Solana-only `402` fails at quote selection instead of reserving spend that could not be signed.

### Changed

- `vapi inspect`, `vapi pay`, `call.inspect` and `call.pay` on a Solana listing (by its payment network, or a service whose declared networks are all Solana) return `unsupported_network`.

### Known limitations

- Solana payments from the vault arrive in a later release.

### Upgrade note

- Clients ≤ 0.9.0 fail every search whose results include a Solana row. Update to 0.9.2 with `npm i -g vapi-network@latest`.

## 0.9.1 - not published

Never published to npm on its own. These changes shipped in 0.9.2.

### Fixed

- MCP `tools/list` omits non-object `outputSchema`s, including those on `auth.status` and `swarm.run`. Claude Desktop rejects their union schemas.
- MCP `tasks.post` accepts an optional `vendor` address and sends it as `invitedProviderAddress`.
- Proposal and bounty submission payloads sign the lowercased `providerAddress` to match server canonicalization for `vapi task propose` and `vapi task submit`.
- Task errors surface JSON `code`/`message` or normalized plain-text bodies capped at 300 characters as `code: message`. `VAPI_DEBUG_HTTP` is removed, and `401`/`403` response bodies stay hidden.
- Signed-in `vapi task status` and `tasks.status` read `GET /v1/work-orders/:id/chain-state` and `GET /v1/work-orders/:id/events`. Either missing route is named in the error.
- Worker escrow creation through `sign`, plus `fund`, `deliver` and `release`, waits for vAPI to index chain results and reports the confirming `blockNumber` when available. CLI `--no-wait` and `--timeout` control the default 120-second polling limit; MCP `wait` controls a 60-second polling limit.
- Indexing waits require the projected escrow state to advance; transaction hashes and delivery records alone do not finish a wait. Each poll is bounded by the remaining deadline, and polling failures preserve server error codes in CLI and MCP output.
- After an HTTP, network or timeout prepare failure, escrow creation, funding, delivery, release, refund, dispute, counter-evidence and unmatched resolution resume a matching server operation in `prepared`, `submitted` or `confirmed` state. Delivery recovery checks the recorded manifest, existing plan and receipt checks still apply, and the chain executor never calls `abandonOperation`. Ambiguous escrow creation recovery refuses to select a milestone.

### Changed

- MCP task money-tool descriptions describe executing the user's own instruction with the user's vault wallet. Funding copy keeps the configured spend policy and approval-threshold refusal; dispute and counter-evidence copy keeps task and daily caps and `approval:true`.

### Known limitations

- A participant-masked `/events` response of `Work order not found` returns `events: null` and `nextAfter: null` while preserving the available chain state.
- A polling error still fails the command or tool after a confirmed transaction; it never repeats the chain mutation.
- Authentication errors may include sign-in or scope guidance, and chain errors include the HTTP status beside the code.

## 0.9.0 - 2026-10-12

### Added

- Public documentation access through core `searchDocs`, `readDocs` and `askDocs`, the SDK client's wallet-free `docs` namespace, `vapi docs` commands, and the read-only MCP tools `docs.search` and `docs.read`.
- `vapi task sign`, `fund`, `deliver`, `release`, `refund`, `dispute`, `counter-evidence`, `resolve-unmatched` and `watch --auto-release` sign scopes and broadcast chain operations with the local vault key. MCP tools `tasks.sign`, `tasks.fund`, `tasks.deliver`, `tasks.release`, `tasks.refund`, `tasks.dispute`, `tasks.counter-evidence` and `tasks.resolve-unmatched` expose the same local signer operations.
- Task chain operations trust a locally pinned escrow factory, verify every prepared plan before signing and wait for two confirmations. Base Sepolia pins `0x6Ba83621eb386B3E093032096251cA504F6ee033`, reads `BASE_SEPOLIA_RPC_URL` and accepts a local factory override through `VAPI_TASKS_ESCROW_FACTORY_<chainId>`. Scope terms are recomputed locally before signing. The acting role is derived from the order's client address and accepted proposal, never from the server's role label. Pending transactions are recorded under `VAPI_HOME` for recovery, and chain mutations are never retried automatically.
- `vapi task sign` shows direction, counterparty, amount and deadline before signing and requires `--yes` or interactive confirmation. A non-interactive run without `--yes` exits `3` without signing or creating a local party binding. MCP `tasks.sign` requires a human-supplied `counterparty` and returns `counterparty_required` without it, so it cannot create a binding or authorize funding without that confirmation.
- Money actions require a scope signed on this machine. `--counterparty` only confirms the existing local binding and cannot import a scope signed elsewhere. The per-task spend cap is the running total of escrow funding and dispute fees reserved for each task, and funding retries reuse one spend reservation per milestone.

### Known limitations

- Dispute and counter-evidence pay the verified contract fee under the local spend policy.
- The pinned Base Sepolia factory predates escrow V2, so V2 dispute actions refuse until a V2 deployment is pinned in a later release.

## 0.8.0 - 2026-10-01

### Added

- Backup plaintext version 2 adds account ceilings, Router refill settings, agent profiles, swarms, open movements and matching transfer receipt revisions. Oversized backups drop agents, then swarms, then movements and receipts without dropping account policy, and uploads report dropped sections in `omitted` with a 64 KB warning.
- Core `planAllocation` supports `weights` and `targets` strategies: weights use a largest-remainder split, targets top members up or sweep them down to a target, and legs that do not fit are returned as blocked with a reason.
- Movements can contain legs from more than one sender. New version 2 legs record the resolved sender and recipient addresses before signing. Older movement files remain readable and signed nonces can still resume. Resume recovers legacy addresses from immutable signed journal evidence. An unsigned local legacy leg requires the terminal-only `--bind-legacy-addresses` review before it can bind current names and sign.
- `vapi accounts distribute --cancel <id>` terminates eligible unsent movement legs without signing. It reconciles sent evidence, requires on-chain expiry for signed authorizations, releases eligible expired reservations, and remains unavailable through MCP. Restored legs still refuse cancellation by default. After balance and explorer review, terminal-only `--replace-expired-restored` cancels an unjournaled restored leg or a signed restored leg with proven expiry. Pending authorizations and failed chain checks refuse the whole command without changing the movement or spend ledger. Version 2 backup and restore preserve cancelled legs as terminal.
- Ceiling sweeps and core transfers can sweep to an account's treasury through `sweepParent` and `resolveParent`; without a parent, they still go to the owner.
- `accounts.send` is declared once in the action register and passes the policy gate; agent profiles cannot move money between accounts yet.
- Core swarm lifecycle APIs create resumable treasuries and member accounts with local caps, ceilings, profiles and links. Member profiles default to the Router model `venice/claude-sonnet-5`; `--model` overrides it.
- Version 1 swarm state records role targets and weights without storing balances, keys, phrases or tokens.
- Swarm fund, rebalance, leave and dissolve operations move `vAPI` capital through resumable movement journals.
- MCP tools `swarm.setup`, `swarm.add`, `swarm.leave`, `swarm.fund`, `swarm.rebalance`, `swarm.status` and `swarm.dissolve` expose the local swarm lifecycle.
- `vapi swarm` commands create, add, remove, fund, rebalance, show status for and dissolve local swarms.
- Swarm setup funding and allocation intent are journaled in `swarm.json`, so setup retries re-plan from current members and ceilings without funding twice or retrying terminal blocked legs.
- Agent profiles can grant `read`, `delegate` and `allocate`; swarm setup gives leads all three grants and other members the `read` grant.
- The agent-only `call.read` action sends GET requests to origins paid in the current run, supports SIWX sign-in, never pays and is refused outside agent runs.
- Core `createRunBudget` and `vapi agent run --budget <usd>` apply one hard limit across Call payments and Router top-ups, with the `run_budget` stop reason when a top-up exceeds it.
- Agent runs put run ids on receipts and audit records and return the id as `runId` with run-budget usage when configured.
- `vapi swarm run` and MCP `swarm.run` run either the lead or each eligible member under local run budgets and a per-run treasury draw.
- Agent actions `swarm.allocate` and `swarm.delegate` are grant-gated, available only inside a swarm run, draw-limited, and restrict delegation to one level.
- Core `allocateFromTreasury` moves run-scoped capital from a swarm treasury under the treasury policy and draw limit.
- `swarm.allocate` and `swarm.delegate` are idempotent per request (`<runId>:<toolCallId>`): a retry returns the recorded movement or resumes it, never sends twice, and conflicting reuse is refused with `request_conflict`.
- A delegated budget that was sent before its child started now starts the child from the recorded amount when the request is retried.
- The Swarms guide covers the domain model, capital flow, CLI and MCP lifecycle, example setups, safety limits and recovery.
- The MCP `Runtime` seam stores secret-free run records at `<VAPI_HOME>/runs/<runId>.json` with mode `0600`.
- The local runtime starts detached child processes and writes their output to `runs/<runId>.log`.
- `vapi swarm run --detach`, `vapi agent run --detach` and `--runtime local` start background work.
- `vapi swarm runs` lists background work, and `vapi swarm stop` signals one or all registered run handles; the local runtime only signals a process group whose leader is still the run it started.
- `vapi swarm status` includes running detached work for each member.
- `--result-file` records a run's final JSON result, and `VAPI_RUN_ID` supplies the validated run id to a child process.
- MCP `swarm.run` accepts `detach`, and the read-only `swarm.runs` tool reports stored run status.
- Detached starts refuse a second active run for the same member with `member_busy`.
- Experimental: `vapi swarm run <name> "<task>" --mode each --runtime railway --checkpoint <name> --allow-remote-key [--budget <usd>] [--keep-sandbox]` runs each swarm member in its own Railway sandbox booted from a checkpoint (`VAPI_RAILWAY_CHECKPOINT` is the fallback). Every member must hold a target of at most 1.00 USDC and an effective ceiling of at most 2.00 USDC, or nothing starts; the treasury, lead mode and accounts outside a swarm are refused; a terminal must type the swarm name to confirm. `VAPI_NO_SECRETS` and the agent markers refuse it as they refuse `vapi export-key`. The CLI waits for a new sandbox to answer before it starts the member. `vapi swarm runs` destroys a finished run's sandbox unless `--keep-sandbox` was set, and `vapi swarm stop` destroys it, kept or not. `vapi agent run --detach --runtime railway` is refused.
- Railway runtime (experimental): a member bundle carries only that member's key, short-lived access token, Router credentials and credential-free client config. The owner's refresh token, RPC URLs and API key stay local. The EVM key still controls every asset at that address on every chain, so remote members must use dedicated accounts.
- Railway runtime (experimental): the CLI checks canonical USDC on Base mainnet, Arc mainnet and Arc testnet before export, taking only the RPC URL from configuration. The swarm-network balance must be at most 2.00 USDC, every other known-network balance must be zero, and an unreadable mainnet balance refuses export. An unreadable Arc testnet balance is skipped unless Arc testnet is the swarm network, because testnet USDC has no value.
- Railway runtime (experimental): the confirmation shows the checkpoint and its source (`--checkpoint` or `VAPI_RAILWAY_CHECKPOINT`). A checkpoint name must be 1-64 letters, digits, `.`, `_` or `-`, starting with a letter or digit. Only the confirmed members start.
- Railway runtime (experimental): an each-mode start is all or nothing. If one member fails to start, the members that command already started are stopped. The error keeps its class and `code` in `--json` output.
- Railway runtime (experimental): a `0600` sidecar at `<home>/runs/<runId>.railway.json` is written before `railway sandbox create` and kept while a sandbox may hold a key. A failed create, a failed destroy, or Ctrl-C/SIGTERM during the start leaves it `orphaned` or `creating`; `vapi swarm runs <name>` lists those and kept sandboxes with their destroy command, and `vapi swarm stop <name> --all` or `stop <name> <runId>` retries the destroy. SIGINT/SIGTERM during a start deletes the env file and tries a bounded destroy before exiting.
- Railway runtime (experimental): a sandbox counts as gone only on a not-found for that sandbox or a 404 naming its id and nothing else; a project, environment, token or workspace not-found is an error. Any other destroy failure keeps the run `running`, and `vapi swarm stop` exits 1.
- Railway runtime (experimental): `vapi swarm dissolve` refuses while a railway run of the swarm is running or a sidecar of the swarm exists. `vapi swarm runs` and `vapi swarm stop` still reach the runs and sidecars of a swarm whose file is gone.
- Railway runtime (experimental): `VAPI_NO_SECRETS` and the agent markers are read from the process environment as well as an injected SDK environment.
- Railway runtime (experimental): export is refused while a member has an unresolved ceiling sweep, unfinished movement leg or latest unknown transfer authorization. A later sent or failed receipt for the same wallet, network and nonce supersedes an earlier unknown receipt. Automatic ceiling sweeps are disabled in the headless sandbox, so it cannot sign a second sweep nonce.
- Railway runtime (experimental): each start permanently reserves the smaller of its run budget and remaining daily allowance in the owner's local spend ledger. The remote per-day cap and run budget equal that reservation until the next UTC midnight. Payments and Router top-ups are refused after expiry, and remote EIP-3009 signatures never remain valid past it. Zero remaining allowance refuses launch, and reservations are not released automatically because remote spend is not reconciled back.
- Railway runtime (experimental): a detached child revalidates that its profile wallet is the named member of the named swarm. A treasury or another member's wallet is refused before dependencies are constructed.
- Railway runtime (experimental): run records reserve a member with `starting` before worker launch, then save the local process id or Railway sandbox id before launch continues. List and stop reconcile an interrupted start from that reference. A stale unreconciled start remains blocked and, after five minutes, names the terminal-only `vapi swarm stop <name> <runId> --confirm-worker-stopped` command. After the owner confirms the worker is gone, that command retires the matching id-less `creating` sidecar and clears the reservation under the member lock. Sidecars with ids keep the destroy-then-clear path, and MCP cannot invoke the override. Starting sidecars participate in stranded-sandbox cleanup.
- Railway runtime (experimental): an expired remote access token fails with a new-run instruction and never rotates the owner's credentials.
- Railway cleanup failures retain sanitized status detail. `vapi swarm runs` includes it in JSON, prints a human warning and exits with code 1 while the run remains `running`.
- Detached-run mnemonic redaction checks every overlapping 12-word and 24-word window, including phrases embedded in prose.
- `vapi agent run --bundle-env <VAR> ("<task>" | --task-base64url <text>)` runs one member headless from a member bundle in an ephemeral home with an in-memory secret store, and removes the home when the run ends.
- `@vapi-network/core/secrets` exports `exportMemberKey` and the member bundle (`createMemberBundle`, `openMemberBundle`), which carries one member's key, link credentials, caps and profile without `delegate` and `allocate`, and never the recovery phrase or another account's credentials.
- Core `memorySecretStore` keeps secrets in memory only, for headless homes and tests.
- The audit event `agent.remote_key_exported` records every member key sent to a remote runtime (once `railway sandbox create` ran, also when a signal cuts the start off), with the account and sandbox but never the key. `agent.remote_key_refused` records each refused export, with the account and the reason.
- MCP `swarm.run` with `detach` refuses every runtime except `local`, so a member key can only leave the machine from the CLI.

### Changed

- Version 2 restore rebuilds profiles, swarms with the new device name, open movements and matching transfer receipts. It reports skipped items and no-clobber conflicts, and changes a planned leg with a receipt to unknown so a signed leg resumes with the same authorization.
- Mutating swarm commands, account distribution, agent create, pause, resume and revoke, and automatic Router refill changes now request a best-effort cloud upload. Swarm changes and account distribution request one after failure, as do account and legacy wallet add.
- Agents may move treasury money only through `swarm.allocate` and `swarm.delegate`, and only while running inside a swarm run.
- A retried treasury request needs fresh draw only for the part not already reserved under that request.

### Fixed

- Account rename and remove now hold the same ordered account locks as capital signing across reference checks and every file mutation. Account-name mutations are independently serialized. Receipt appends, restore and migration writes, and account-name rewrites share one bounded journal lock, so a rename cannot erase another account's signed authorization. A busy account or journal fails with a retry instruction, and a late journal failure rolls the account rename back.
- Version 2 backup export verifies that every captured unknown or journal-signed failed movement leg has its matching receipt. It retries the whole snapshot up to three times when account, movement, or receipt files change, then refuses the backup before upload with a retry instruction.
- Swarm capital commands reconcile automatic ceiling sweeps before using the same sender. Automatic sweeps now share the movement executor's per-sender signing lock, reconcile signed movement legs under that lock, and skip while an authorization may still settle.
- Planned, unknown, retryable failed, journal-signed failed, and every restored nonterminal movement leg now share one open-leg predicate. Automatic ceiling enforcement and `vapi sweep` refuse to sign another sweep until the open leg becomes terminal.
- Every new movement binds each sender and recipient name to its resolved address. Planning, execution, generic distribution resume and the core transfer path refuse an address mismatch.
- Account removal and rename protect names referenced by planned, unknown, retryable failed, journal-signed failed, and restored nonterminal movement legs. A local terminal unsigned non-retryable failure no longer blocks the account name.
- Account removal and rename protect every account named by a movement while any leg remains open. A completed sender in a multi-sender movement stays protected until all legs become terminal.
- Legacy unbound legs use recorded signed-journal addresses when available. Without immutable evidence, resume prints both current addresses and requires the terminal-only `--bind-legacy-addresses` flag; the accepted binding appears in human and JSON results and remains unavailable through MCP.
- Interrupted swarm setup lowers spend caps and ceiling together under one registry lock. A concurrent owner reduction always wins over the planned setup values.
- Backup plaintext keeps local movement address bindings out of version 2. Restore requires the existing restored-leg review before it can rebind an unsigned leg, and the new `cancelled` status round-trips as terminal.
- Swarm funding and sweep amounts above the relay's 50 USDC per-transfer maximum are split into durable, resumable legs.
- Swarm `even` allocation gives remainder cents to the first member while retaining recipient ceiling checks.
- Restored swarm state now refuses to repeat setup funding or an allocation when its referenced movement file is missing, and directs the user to check balances before funding deliberately.
- Restored movement legs keep local provenance, including unfinished legs in matching or conflicting existing movement files and movements skipped for missing accounts or staging failures. A restored leg that is not proven sent, whether its authorization expired or it was never signed at backup time, now requires balance and explorer review plus the terminal-only `--replace-expired-restored` flag before vAPI signs it.
- `vapi restore --from-owner` can resume after publishing its vault or registry when an authenticated in-progress record proves that the retry uses the same backup. An unrelated vault is still refused after owner approval.
- Active CLI and MCP agent runs reload wallet caps before each Call payment, so a cap reduction applies without restarting the run.
- `call.read` redacts its generated SIWX header and signature from reflected response bodies, content types and errors.
- Interrupted delegation recovery reports spending and remaining budget as unknown instead of inventing zero spending.
- Vault-only version 2 backup sources now use the byte-identical version 1 plaintext path. Version 2 omits default account ceilings and restores an absent ceiling to the default.
- Backup size fallback now checks both the encrypted envelope and the owner restore relay payload against the 64 KB limit.
- Backup export now applies the normal agent profile defaults. Invalid profiles are reported as skipped, and the CLI warns for each one.

## 0.7.0 - 2026-09-30

### Added

- `vapi accounts --all` lists the owner's accounts on other devices as read-only rows.
- The MCP tool `vapi.siblings` and core `fetchSiblings` return the owner's linked accounts without returning keys, phrases or tokens.
- MCP tools `accounts.add` and `accounts.caps` create derived accounts and lower their local spend caps from chat.
- Trusted-device linking lets `vapi login` and `vapi accounts add` link within approved scopes and allowances without another approval.
- The `device` configuration field and `VAPI_DEVICE` environment variable set the name sent with link requests.
- `vapi send` and core `transferBetweenAccounts` move USDC from a linked account to the owner or another active account through a gas-paid relay.
- The MCP tool `accounts.send` applies account caps to transfers requested from chat.
- Core `releaseSpend` releases a transfer reservation when the relay confirms that no money moved.
- `vapi accounts distribute` splits one amount across local accounts, records every leg before signing, and resumes unfinished movements without replacing their nonces.
- Account ceilings default to 5 USDC on Base. Settled paid calls and the status screen return excess funds to the linked owner, with the per-day cap as the sweep floor.
- The status screen shows each ceiling, explains when the per-day floor applies, and prints a resume command for each unfinished movement.
- MCP `accounts.caps` can lower `ceilingUsd`. Raising or disabling the ceiling stays in the terminal and refused calls leave storage unchanged.
- `@vapi-network/core/backup` exports backup key derivation, envelope creation and opening, relay sealing, vault export and restore functions.
- The version 1 backup envelope authenticates its ordered header and encrypts the vault plaintext with AES-256-GCM.
- Owner keys use repeatable EIP-712 signatures with HKDF-SHA256 or a probed password fallback with scrypt.
- X25519 sealed boxes and a 60-bit relay code carry opaque backup envelopes through the relay.
- Deterministic vectors cover signature, password and relay encryption paths across implementations.
- MCP lint rules forbid direct or relative imports of the backup entry point.
- `vapi backup --cloud` enrolls a device and uploads its encrypted vault envelope. `vapi backup --cloud off` removes the local backup key and stops later uploads.
- `vapi restore --from-owner [--owner]` restores an owner-approved cloud backup on a new device.
- `@vapi-network/core/cloud-backup` exports `startRelay`, `awaitRelay`, `storeBackupKey`, `readBackupKey`, `forgetBackupKey`, `uploadBackup` and `restoreFromOwner`. MCP lint rules forbid importing this entry point.

### Changed

- `call.search`, `call.inspect` and `call.pay` are declared once in an action register (`@vapi-network/mcp` `actions`, `runAction`, `checkAction`). The MCP tools, the agent loop's tools and `vapi search`, `vapi inspect` and `vapi pay` all run through it, and every paying action passes one policy gate. Tool names, schemas, outputs and messages are unchanged.
- `AgentProfile["tools"]` is typed `string[]`; `createAgentProfileSchema(toolNames)` builds the schema from a tool list, and profile validation still rejects any name outside it (`DEFAULT_AGENT_TOOLS` in core, the register's names in the CLI and the `vapi-network` client).
- Interactive `vapi setup` now offers cloud backup after the vault exists. `--no-cloud-backup` and non-interactive setup skip the offer.
- Successful account create, import, rename, remove, restore, caps, default and link commands now request a best-effort cloud upload with a 10-second bound.
- The status screen now shows whether cloud backup is on and the last successful upload time.
- Local backup restore and owner-approved restore now share the validated `restoreBackupPlaintext` write path.
- Account link requests now reuse an eligible linked account for trusted-device approval before showing the owner approval flow.
- `WalletStore.setSpendCaps` now throws `KeystoreError` for an account that is not in the registry instead of silently skipping the write.
- Receipts can carry `kind: "transfer"` with the transfer outcome and relay details.

### Fixed

- Vault-only version 2 backup sources now use the byte-identical version 1 plaintext path. Version 2 omits default account ceilings and restores an absent ceiling to the default.
- Backup size fallback now checks both the encrypted envelope and the owner restore relay payload against the 64 KB limit.
- Backup export now applies the normal agent profile defaults. Invalid profiles are reported as skipped, and the CLI warns for each one.
- `vapi` installed with `npm i -g` (a symlink in the global bin directory) now runs; before, it exited 0 without output because the entry check compared the symlink path with the resolved module path.

## 0.6.0 - not published

Never published to npm on its own. These changes shipped in 0.7.0.

### Added

- The device vault stores `vault.json`, one recovery phrase, derived and imported accounts, and the device key in the OS secret store.
- `vapi accounts` lists, derives, imports, renames, selects, removes, restores and caps local accounts.
- Bare `vapi` prints the status screen with the home, owner, vault, accounts and next commands.
- `vapi setup` creates or restores the vault, derives `main`, and links the first account to the owner wallet. It can run again to fill missing state.
- `vapi vault protect|unprotect|lock|unlock|status` manages vault password protection and sessions; `VAPI_VAULT_PASSWORD` supplies the password for non-interactive runs.
- `vapi restore` rebuilds a vault from a recovery phrase and derives accounts from the phrase.
- `vapi mcp install <claude|cursor|codex>` writes a client MCP configuration with the server home and registry.
- MCP registers `vapi.status` and `vapi.accounts`; the first returns the status report and the second returns the account list.
- `createVapiClient({ account })` selects a vault account or accepts an injected payment account.
- The OS secret-store layer supports macOS Keychain, Windows Credential Manager through DPAPI, and Linux libsecret.

### Changed

- `--account` replaces `--wallet`. Selection uses `--account`, then `VAPI_WALLET`, then the default set by `vapi accounts use`.
- Bare `vapi` shows the status screen instead of help.
- Missing arguments print one usage line, such as `Usage: vapi accounts add <name> [--label <text>] [--no-link] [--json]`.
- On first run, 0.5 keystores are imported as accounts and the old files move to `wallets.migrated/`.

### Deprecated

- `--wallet` is deprecated; use `--account`. It keeps working for one release.
- `VAPI_KEYSTORE_PASSWORD` is deprecated for vault passwords; use `VAPI_VAULT_PASSWORD`.
- `vapi wallet ...` is deprecated; use `vapi accounts ...`.
- Top-level `vapi unlock` and `vapi lock` are deprecated; use `vapi vault unlock` and `vapi vault lock`. The old names work for one release.
- `createVapiClient({ wallet })` is deprecated; use `createVapiClient({ account })`. The option remains accepted until 0.7.

## 0.5.1 - not published

Never published to npm on its own. These changes shipped in 0.7.0.

### Fixed

- The OS secret store now starts the keychain tool in its own session. On macOS, `security -w`
  reads the value from the terminal whenever the process has one, so an interactive `vapi unlock`,
  `vapi login` or a token refresh showed the tool's own "password data for new item" prompt and stored
  whatever was typed there instead of the value the client sent. Every keychain write now goes over
  the pipe, in a terminal or not.

## 0.5.0 - 2026-09-25

### Added

- `vapi login`, `vapi logout` and `vapi whoami`: link a local agent wallet to
  your vAPI account. The wallet signs a sign-in message, you approve the link
  in the console with your own wallet (any provider) and set a daily vAPI
  Router allowance, and the agent's tokens and Router key are stored in the OS
  secret store under the wallet name, never in a file. `whoami` asks the
  console whether the link is still active. Agents hold rights on your account,
  never on your wallet; `vapi sweep` with no address sends funds back to the
  linked owner.
- `vapi router models`, `vapi router usage`, `vapi router chat` and
  `vapi router key --rotate`: use vAPI Router from a linked wallet, paid from
  the owner's daily Compute allowance. The Router key is sent only to the
  Router host stored with the link and is printed only on a real terminal.
- `vapi router buy <1|5|20|50>` buys prepaid Router balance with USDC over
  x402 from the agent wallet, within its spend caps, and stores a balance key.
  Chats use Compute first and the bought balance once Compute runs out;
  `vapi router buy --auto <tier> --below <usd>` refills automatically, still
  within the per-day cap. `vapi router usage` shows the balance.
- `vapi stake status` shows the owner's stake and today's Compute; `vapi stake
open` opens the console's stake page. Staking itself stays in the console.
- `vapi agent create`, `run`, `list`, `pause`, `resume` and `revoke`: a small
  agent that runs on your own machine, thinks with vAPI Router and pays for
  APIs on vAPI Call from its own capped wallet. Tool output reaches the model
  only as untrusted data; it pays only verified listings it found in the same
  run, asks above a price threshold, and stops when a settlement is uncertain,
  a budget runs out, or after twelve steps. Every step is in the audit log.
  `examples/agent-researcher.md` walks through a run.
- MCP tools `auth.link` and `auth.status` (link from Claude, Cursor or Codex;
  the owner still approves in the browser) and `router.models`, `router.usage`,
  `router.chat` and `router.buy`. No tool ever returns a key.
- `createVapiClient` in the `vapi-network` package: the same pieces in code,
  including `router.openai()` for OpenAI-compatible frameworks and signing with
  an injected account on a server.
- `vapi publish` and `vapi claim` use the agent link when it carries
  `call.publish` and no API key is set.
- `vapi inspect` prints `On-chain identity:` and `Reputation:` lines when the
  registry reports an ERC-8004 agent for the listing; `identity` reaches
  `--json` and `call.inspect`. The client reads it from the registry and makes
  no chain call.
- `vapi whoami` prints `On-chain identity:` for the wallet: its ERC-8004 agent
  on Base and reputation, or `not registered`, read from the vAPI API at
  `/api/call/identity/<wallet>` with no chain call. `--json` carries `identity`;
  a failed lookup prints nothing and does not change the exit code.
- Every EVM and Solana x402 payment now carries the `builder-code` extension
  with the client code `vapi`. APIs that advertise `payment-identifier` receive
  one generated payment id, echoed with their extension metadata; receipts
  record it as `paymentId`, and `vapi pay --resume` shows it without paying or
  resubmitting.
- `vapi check` now lists known extensions advertised by a 402 offer. Missing
  Bazaar metadata is a warning because Bazaar and Coinbase for Agents use it to
  discover the API.
- `vapi check` recognises Stripe/Tempo's Machine Payments Protocol: a 402 whose
  `WWW-Authenticate: Payment` challenge replaces the x402 offer passes the
  `transport` rule with the `mpp` tag, and the JSON report's new `transport`
  field says `x402` or `mpp`. `vapi pay` cannot pay MPP.
- Arc mainnet is now a payable x402 network (`eip155:5042`) with the public RPC
  `https://rpc.mainnet.arc.io`; `ARC_RPC_URL` overrides it. Enable it with
  `vapi init --networks base,arc`, `vapi accounts --enable arc`, or the
  equivalent wallet create/import `--networks` flag. Setting `ARC_RPC_URL` also
  enables it. Arc sweeps retain 0.05 USDC for gas by default, configurable with
  `VAPI_ARC_GAS_HEADROOM_USDC`, and print transaction links at
  `https://explorer.arc.io`; missing-authorization receipt messages link the
  payer there as well.
- `vapi stats` now shows the network-wide amount routed through vAPI for 24h and
  30d in USD plus the 30d transaction count when the registry reports it. The
  figure covers all vAPI clients, not just the selected wallet.

### Changed

- `vapi check` now looks for OpenAPI beside the checked path and in each parent
  directory before `/openapi.json`. It then follows up to 10 same-origin
  `service-desc` links from `/.well-known/api-catalog`.
- `ARC_MAINNET_CAIP2_PLACEHOLDER` was replaced by `ARC_MAINNET_CAIP2`. The
  programmatic `getDefaultConfig` alias `arc` now means Arc mainnet; use
  `arc-testnet` for Arc testnet.

### Fixed

- The macOS Keychain stores values longer than 128 characters in parts (the
  `security` tool silently truncates its prompt), so agent tokens survive a
  restart. Short values are stored exactly as before.
- After the owner revokes an agent, every router, agent and login command ends
  in one sentence and exit code 1 instead of a stack trace. A sweep without ETH
  for gas names the address to fund.

## 0.4.0 - not published

Never published to npm on its own. These changes shipped in 0.5.0.

Listing on vAPI became permissionless, so "is this listed?" stopped being a
useful question and "how far did vAPI review it?" took its place. The registry
now returns a verification tier on every listing, and the client's job is to
carry that tier all the way to whoever is about to spend money — one switch to
widen the search, one word on every result, and one line before an unverified
payment. Nothing is blocked; nothing is decided for you.

### Added

- `vapi publish <url>`: listing an API from the terminal. vAPI probes the URL —
  an origin, one endpoint, or an OpenAPI document — and prints every probe step;
  a refusal prints its code, reason and hint and exits `2` before anything is
  signed. You choose which of the endpoints it found to list, on a terminal or
  with `--select`/`--yes`, and the local wallet signs one EIP-4361 line,
  `Confirm this wallet receives vAPI Call payouts`, bound to the registry's host
  and to Base. The answer names the slug, the FeeSplitter address per network
  and the one step that stays in the console, because deploying the splitter is
  a wallet transaction. `vapi publish activate <slug>` takes the listing live,
  `vapi publish verify-request <slug>` asks for the review that ends the
  `[unverified]` tag, and `vapi publish list` shows what this key owns.
  `--json` emits the registry's raw responses.
- `vapi publish` handles large catalogs: more than 20 endpoints — the
  registry's cap per listing — become several listings of up to 20, named
  `Name (k/n)` in probe order, each with its own payout-line signature, and
  every endpoint gets a result line (`listed`, `failed`, `pending`, `skipped`).
  A batch refused on its merits does not stop the next; a rejected key, a rate
  limit or an outage does. `--resume` reads `vapi publish list` and skips every
  endpoint this key already lists, so a stopped run picks up where it ended.
  `--json` carries the created `listings` and per-endpoint `results`.
- `vapi claim <origin>`: the owner of an API vAPI indexed from a public
  catalog takes those listings over. vapi fetches the registry's EIP-4361 claim
  message for the local wallet, refuses to sign one that is not bound to the
  registry's host, this wallet, Base and that origin, signs it on the same path
  as the publish payout line, and prints the slugs it claimed. A wallet that is
  not the payee (403), an origin with nothing to claim (404) and listings that
  already have an owner (409) each get a sentence. Needs `vapi auth set-key`;
  like publishing, there is no MCP tool for it. Each claim writes a
  `listing.claim` audit line.
- `vapi check <url>`: a free, local x402 conformance doctor. It fetches the URL
  without paying, decodes the 402 from the v2 `PAYMENT-REQUIRED` header and the
  JSON body, and grades status, offer transport, declared version and its
  required fields, the `exact` scheme, canonical USDC on a known network,
  `payTo`, `maxTimeoutSeconds`, the origin's `/.well-known/x402` and
  `/openapi.json` `x-payment-info` — each pass, warn or fail with the
  registry's snake_case issue codes. `--json` returns one report; exit `0`
  when nothing failed, `1` when a rule failed, `2` for usage. No wallet, no
  payment, no registry call. The repository root is now also a composite
  GitHub Action, "x402 conformance check", with `url` and `fail-on`
  (`fail` | `warn`) inputs, running the published CLI's `check --json`.
- `vapi auth set-key`, `vapi auth status` and `vapi auth clear` for the registry
  API key. The key is typed on a prompt and never passed as an argument, is kept
  in the same OS secret store as the wallet passphrase — or in
  `~/.vapi/config.json` at mode 0600 where there is none — and is masked
  wherever it is reported. `VAPI_API_KEY` overrides both, for CI. It lives
  behind `@vapi-network/core/api-key`, which `packages/mcp` is lint-forbidden to
  import: there is no publish tool and no agent path to a provider credential.
- `verification` on every discovery hit and every service record, one of
  `"none"`, `"requested"` or `"verified"`. A registry that predates the tier,
  or one that starts sending a tier this client does not know, reads as
  `"none"` — the client never invents an endorsement. Rows mirrored from an
  external catalog are always `"none"`.
- `vapi search --include-unverified` and the `includeUnverified` argument on
  `call.search`: the one trust switch. Without it, results are vAPI-verified
  listings plus the mirrored external catalogs; with it, self-listed APIs that
  passed vAPI's automated x402 probe but were never reviewed are returned too.
  Only the opt-in is sent to the registry.
- `vapi search` tags every result with its tier next to its group —
  `[verified]`, `[requested]`, `[unverified]`, or `[external]` for a mirrored
  row, which is never repeated when the group already says `external`.
- `vapi inspect` prints a `Verification:` line and the network fee label above
  the record, and `vapi pay` prints one line naming the tier before the result
  when the listing it just paid was not verified. Neither prompts nor blocks.
- `verification` in `--json` on `search`, `inspect` and `pay`, and on the
  `call.search`, `call.inspect` and `call.pay` MCP results.
- `vapi pay --resume <receipt-id>`: after a paid call lost its response, asks
  the receipt's token contract, with EIP-3009 `authorizationState(authorizer,
nonce)`, whether the signed authorization was used — `settled` (do not pay
  again), `expired` (never used and past `validBefore` by chain time, so paying
  again is safe) or `pending` (wait until the time it prints). It unlocks no
  wallet and signs nothing. EVM only; a Solana receipt says it is not supported
  yet. Receipts now record `authorization: { from, nonce, validBefore }` for
  every EVM payment they sign; older receipts parse unchanged and are named as
  predating it. Every `settlement_unknown` "do not retry automatically" message
  from `vapi pay` and `call.pay` now ends with the exact `vapi pay --resume`
  command for its receipt.
- `vapi inspect` prints a `Liveness:` line — uptime over seven days of hourly
  re-probes, p50 and p95 latency — and a `Conformance:` line — declared x402
  version, whether the 402 follows it, where the offer travels, issue codes —
  when the registry sends `liveness` and `conformance`. Both are optional on
  every discovery hit and service record, reach `--json` and `call.inspect`
  unchanged, and a malformed value reads as absent rather than failing the
  listing.
- `includeUnverified` on `discover()` and on the `Source.search` seam, and
  `verification` on core's `Listing`. Sources that have no notion of vAPI
  verification ignore the option and claim no tier.

### Changed

- `call.pay`'s tool description now tells an agent to prefer a verified listing
  and to read the request contract and the price with `call.inspect` before
  paying one that is not.
- Resolving one exact ref — `vapi inspect`, `vapi pay`, and the registry
  source's `inspect` — always asks the registry for unverified listings too.
  Resolving a ref the caller already holds is not a browse, so the tier is
  disclosed rather than used to hide the answer.
- Every package, `scripts/pack-check.mjs`, `CLI_VERSION` and
  `VAPI_CLIENT_VERSION` move to 0.4.0.

## 0.3.0 - 2026-09-19

Several wallets on one machine, a passphrase that no longer has to sit in an
editor's configuration file, and a hard line between what a person may see and
what an agent may.

### Added

- Several wallets on one machine. `~/.vapi/wallets/<name>.json` holds one
  keystore per wallet and `~/.vapi/wallets.json` records which wallet is the
  default, what each one may spend per call and per day, and its optional
  label. Names are 1 to 32 characters of lowercase letters, digits and dashes.
- `vapi wallet list|create|use|rename|remove|restore|caps` manages those
  wallets. `list` shows the address, the default marker, the caps in US
  dollars, whether the wallet is unlocked, and the label; `caps` takes
  `--per-call` and `--per-day` in dollars; `remove` asks you to type the wallet
  name and prints where the keystore went.
- `--wallet <name>` on every command that touches a wallet, with `VAPI_WALLET`
  and the machine default behind it. Each of those commands names the wallet it
  used: `Wallet: <name> (<address>)` on the first line in text mode, and a
  `wallet` field in `--json`. `vapi receipts` and `vapi stats` show the selected
  wallet and take `--all-wallets`; `vapi import` writes a named wallet.
- Spend caps belong to the wallet, not to the machine, so an agent wallet can be
  given a small daily allowance while your own keeps a large one. Today's totals
  are counted per wallet in `spend-ledger.json`; rows written before named
  wallets count as `main`.
- Receipts record the wallet that paid. `receipts.jsonl` rows gain an optional
  `wallet` field, rows written before named wallets read as `main`, and renaming
  a wallet rewrites its rows in one atomic replacement.
- Removing a wallet is a move, not a delete: the encrypted keystore goes to
  `~/.vapi/wallets/.trash/`, where `vapi wallet restore` can bring it back. The
  default wallet is refused until another one is made the default, and a wallet
  that still holds USDC is refused unless you force it.
- `vapi unlock [--wallet <name>]` and `vapi lock [--wallet <name> | --all]` keep
  a wallet's passphrase in the OS secret store instead of in an editor's
  configuration file: the macOS Keychain through `security`, or libsecret
  through `secret-tool` on Linux, under the service `vapi-network` and the
  wallet's name. `unlock` runs only on a real terminal with no agent marker set,
  and verifies that the passphrase actually opens the wallet before storing it.
  The passphrase is handed to the OS binary over stdin, never as a command-line
  argument, so it never appears in `ps`. No new dependency. Windows keeps
  `VAPI_KEYSTORE_PASSWORD` until there is a Credential Manager path.
- `wallet.list` and `wallet.use` on the MCP server. `wallet.list` returns every
  wallet with its address, label, spend caps in both atomic USDC and US dollars,
  USDC balances, and which one is the default and which one the session pays
  from; a wallet whose RPC is unreachable reports `balanceError` and the rest of
  the list still answers. `wallet.use` points the session at another wallet for
  the lifetime of that process only — it never writes `wallets.json`, so the
  default a human chose in their terminal is untouched.
- An optional `wallet` argument on `wallet.address`, `wallet.balance`,
  `wallet.accounts`, `wallet.fund`, `call.pay`, `receipts.list` and
  `receipts.stats`. Without it the session's active wallet is used, then
  `VAPI_WALLET`, then the machine default. Every tool result now carries the
  `wallet` field it used, `call.pay` applies that wallet's own spend caps and
  tags its receipt with its name, and `receipts.list` and `receipts.stats`
  filter by it or take `allWallets: true`.
- An agent can no longer be shown a secret. `vapi backup` and `vapi export-key`
  run only when stdin and stdout are a real terminal, no agent or CI marker is
  set (`VAPI_NO_SECRETS`, `CLAUDECODE`, `CLAUDE_CODE`, `CURSOR_AGENT`,
  `CODEX_SANDBOX`, `OPENAI_CODEX`, `AGENT`, `CI`), and the person types the
  wallet name to confirm. Otherwise they print nothing and say so. `vapi init`
  and `vapi wallet create` still create the wallet and point at `vapi backup`.
- `~/.vapi/audit.log` (mode 0600) gets one JSON line per secret export, per
  wallet change and per MCP session wallet switch: time, event, wallet, whether
  a terminal was attached, and the agent marker that was set. It never contains
  the secret itself.
- `@vapi-network/core/secrets`, a separate package entry point for the functions
  that return a recovery phrase or a private key: `exportRecoveryPhrase`,
  `exportKeystoreKeys`, `createKeystoreWithPhrase` and `decryptPrivateKey`.
- `examples/wallets.ts`, which lists, creates and re-caps wallets through the
  SDK. Both examples are type-checked by `pnpm typecheck`.

### Changed

- Every unlock resolves its passphrase the same way, in one place:
  `VAPI_KEYSTORE_PASSWORD` first, then the OS secret store entry for that
  wallet, then a prompt on a terminal. A run with none of the three names both
  other routes, including `vapi unlock`, instead of only the environment
  variable. A stored passphrase that no longer opens its wallet says exactly
  that and points at `vapi unlock`; `vapi passphrase` removes the stored copy
  when it changes the passphrase, so a stale entry cannot outlive it. The SDK
  entry point is `resolvePassphrase` in `@vapi-network/core`.
- The MCP server no longer pays from one account unlocked at startup. It
  resolves the wallet a tool call names and unlocks that wallet for that one
  payment, so `wallet.use` actually changes which key signs. Reads — addresses,
  balances, accounts and funding links — need no passphrase at all. An agent is
  never prompted.
- `vapi init` on a machine that already has a wallet is no longer an error: it
  says nothing was created and lists the wallets it found, without asking for a
  passphrase.
- `vapi import` writes a new named wallet instead of replacing the only one.
  `--wallet <name>` chooses it, and `main` is assumed only on a machine that has
  no wallet yet. `--replace` moves the named wallet to `wallets/.trash/` first,
  still refusing a wallet that holds USDC unless `--force`.
- `vapi wallet list` gained an `UNLOCKED` column, and `unlocked` in `--json`:
  which wallets an agent can pay from without being given a passphrase.
- `vapi mcp` takes `--wallet <name>`, which the help text now lists, and `vapi
help` is listed alongside `vapi version`.
- The README is rebuilt around the current surface: a quickstart in the order
  `vapi init` itself prints, one table for every CLI command and flag, one table
  for every MCP tool, and the SDK's two entry points side by side.

### Deprecated

- The pre-namespace MCP tool aliases `search`, `inspect`, `call` and `wallet`
  still work and still behave identically to `call.search`, `call.inspect`,
  `call.pay` and `wallet.balance`, and each result carries one `DEPRECATED:`
  line naming its replacement. They will be removed in a later release.
- `~/.vapi/keystore.json` survives the 0.3.0 migration as a mode 0600 symlink to
  `wallets/main.json`, for one release only. Scripts that read it directly
  should move to `wallets/<name>.json` or to `WalletStore`.

### Removed

- `createOnrampSession` and its `OnrampSession` and `CreateOnrampSessionOptions`
  types, deprecated in 0.2.5. The session token it minted was single-use and
  expired minutes later, so a link printed in a terminal was usually dead before
  anyone clicked it. `fundingPageUrl` — which `vapi fund` and `wallet.fund`
  already use — mints the session at click time instead.
- `openWallet` and `listReceipts` from `@vapi-network/core`. Nothing called
  either; `openWallet` also defaulted to the legacy `keystore.json` path, which
  is now a compatibility symlink. Use `WalletStore.open(...).unlock(name, …)`
  and `readReceipts`.

### Migration from 0.2.x

Nothing to do by hand. The first command you run on a 0.2.x home migrates it
once, when the wallet store is opened: `keystore.json` moves to
`wallets/main.json` with its contents untouched, `config.json`'s spend caps
become the caps of the wallet `main`, and `keystore.json` stays behind as a mode
0600 symlink for one release so existing scripts keep working. A home without a
keystore migrates nothing, and no keystore file is ever rewritten.

Receipts written before this release have no `wallet` field and read as `main`,
so `vapi receipts` and `vapi stats` show your history unchanged. Spend caps now
live on the wallet rather than in `config.json`; set them with `vapi wallet caps
<name> --per-call <usd> --per-day <usd>`. `VAPI_KEYSTORE_PASSWORD` is still
honoured, and is still checked first — `vapi unlock` is the new option, not a
replacement.

## 0.2.5 - not published

Never published to npm on its own. These changes shipped in 0.3.0.

### Added

- New wallets are created from a 12-word BIP-39 recovery phrase and stored as
  keystore version 3, which keeps the encrypted phrase instead of the derived
  keys. One phrase restores the Base account (`m/44'/60'/0'/0/0`) and the Solana
  account (`m/44'/501'/0'/0'`) in MetaMask, Rabby, Coinbase Wallet or Phantom.
  Keystores written by earlier versions keep working unchanged; they have no
  phrase, and `vapi export-key` stays their backup route.
- `vapi backup [--json]`: prints the recovery phrase for the local wallet, one
  numbered word per line on stdout with the warning on stderr, so it can be
  piped. A wallet created before recovery phrases is told so and pointed at its
  keystore file and `vapi export-key`.
- `vapi import --phrase [--networks <base,solana>] [--replace] [--force]`:
  restores a wallet from words typed at the prompt — never from the command
  line, where a shell history would keep them — under a new passphrase. An
  existing keystore is left alone unless `--replace`, which first moves it to
  `keystore.json.bak-<timestamp>`, and refuses outright while that wallet still
  holds USDC on Base unless `--force`. `vapi import --key` does the same with a
  0x-prefixed private key.
- `vapi passphrase [--json]`: re-encrypts the keystore under a new passphrase.
  The wallet, its addresses, and its recovery phrase are unchanged.

### Changed

- `vapi init` states the custody terms before it creates anything: vAPI has no
  copy of the key and cannot recover it. On a terminal it then shows the 12
  words once, numbered, and waits until you confirm you have written them down.
  `--json` and piped runs never print the phrase; they carry
  `custody: "self"`, the same warning, `recoveryPhrase: "hidden"`, and point at
  `vapi backup`. The next steps gained a `vapi backup` line.
- `vapi fund` and the `wallet.fund` MCP tool now hand out the hosted funding
  page at `<registry>/fund/<address>` instead of a pre-minted Coinbase session.
  The Coinbase session token is single-use and expires after five minutes, so
  anyone who took a moment to log in landed on "Action not available". The page
  mints the session at click time and also offers a wallet transfer
  (MetaMask/Coinbase Wallet/WalletConnect) and a bridge from another chain.
- Neither command touches the network any more: `vapi fund` works offline, never
  reports `onramp_unavailable`, and prints `{ address, network, url }` with
  `--json`. `wallet.fund` returns the same shape plus a short instruction for the
  agent to hand the link to its human.

### Deprecated

- `createOnrampSession` stays exported for backwards compatibility but is no
  longer used by the CLI or the MCP server. Use the new `fundingPageUrl`.

## 0.2.3 - 2026-09-18

### Added

- `vapi export-key [--network <caip2>] [--json]`: unlocks the local keystore and
  prints the private key for the selected account — the EVM key as 0x-prefixed
  hex by default, or the base58 Ed25519 secret key for a Solana network. The
  warning goes to stderr and the key alone to stdout, so it can be piped.

### Fixed

- `vapi init` checks for an existing keystore before prompting for a passphrase,
  and names the wallet address it is refusing to replace.
- Config files written by older installs that still point at the retired
  `console.vapinetwork.ai` and `console-staging.vapinetwork.ai` hosts, or at the
  `/api/network/services` and `/api/marketplace/discovery` paths, are repaired in
  memory on load and rewritten on disk by `vapi init`. Before this, every command
  failed with `URL hostname … is not allowed`.
- The `bin` entries no longer use a `./` prefix, which npm stripped from the
  published manifest with a `"bin[vapi]" script name … was invalid` warning.

## 0.2.1 - 2026-09-18

### Changed

- The terminal mark is drawn at the logo's real proportions (28x12 cells, solid
  colour cells; the ink blocks follow the terminal's own foreground so they read
  on light and dark themes) inside a framed welcome banner with the tagline and
  version beside it. `vapi init` and bare `vapi` show it; `--json`, `NO_COLOR`,
  `CI` and non-TTY output get the plain frame.

## 0.2.0 - 2026-09-18

First release published to the npm `latest` tag. `0.2.0-dev.x` preview builds
remain on `next`.

### Added

- `vapi fund [--amount <usd>] [--json]`: asks the registry for a hosted Coinbase
  Onramp session for the local address, prints the link, opens it in the default
  browser on a terminal, and shows the resulting balance. When the onramp is
  unavailable it prints the address plus direct USDC-on-Base instructions instead
  of failing. vAPI never holds the funds.
- `wallet.fund` MCP tool, sharing `createOnrampSession` in `@vapi-network/core`
  with the CLI so both surfaces return the same session or fallback text.
- An animated block-logo banner on `vapi init` and on bare `vapi`. The mark is
  the nine-rectangle vAPI grid scaled to 34 terminal columns. It prints once as a
  static frame when stdout is not a terminal, or when `--json`, `NO_COLOR`, or
  `CI` is set.
- A next-steps block after `vapi init` (address, fund, search, pay, MCP config).
  `vapi init --json` gains a matching `nextSteps: string[]`; the rest of its JSON
  shape is unchanged.
- `vapi report` and the `support.report` MCP tool write a privacy-preserving
  local report and upload it only with an explicit `--send`.
- Listing disclosures from the registry: `group` (`vapi`, `added`, `partner`, or
  `external`) and `fee` (`{ bps, label }`). `vapi search` prints the group as a
  short tag plus the fee label, `vapi inspect` reports both, and `call.search`
  and `call.inspect` carry them in their MCP output schemas. vAPI and added APIs
  carry a 5% network fee inside the quoted price; partner and external listings
  carry none.

### Changed

- Every registry response schema is now tolerant of unknown keys, so a registry
  that starts returning an additional field can no longer fail `vapi search`,
  `vapi inspect`, or `vapi pay` with "Discovery response is malformed." Unknown
  fields are preserved and still reach `--json` consumers. Requests this client
  builds — discovery input, payment payloads, SIWx proofs — stay strict.
- Every package's `publish:npm` now targets the `latest` npm tag, and every
  package gained a `publish:npm:next` for `next` previews.
- The registry's canonical discovery paths are `/api/call/discovery` and
  `/api/call/services`, derived from `VAPI_REGISTRY_URL`. The historical
  `/api/marketplace/discovery` and `/api/network/services` paths are deprecated
  and normalized to the canonical pair.

### Fixed

- Pay-path fixes: `call.inspect` exposes a listing's executable request contract
  before payment, mirrored external listings stay off the Call surface, and
  spend policy is applied before signing so a declined call never creates a
  payment authorization.
