# SDK

The bundled client and lower-level packages are covered here; see [README.md](../README.md).

## SDK

### `createVapiClient`

The bundled client gives you one API for wallet status, Call, Tasks, Router, Stake,
local agents and documentation.

```bash
npm i vapi-network
```

The wallet-backed methods below need a local wallet: run `vapi setup`
first. For a local wallet without prompts, run `vapi setup --yes --no-link --json`.
Search, inspect and pay work on that unlinked wallet. The Router methods need a
linked wallet and stop with `not_linked` until you run `vapi login`.
With no `account`, the client uses your default account. Pass `{ account: "researcher" }`
only for an agent account you created, as in the
[agents guide](./experimental/agents.md). The `docs` namespace further down needs
no wallet.

```ts
import { createVapiClient } from "vapi-network";

const vapi = await createVapiClient();

// Works without a link. Search also returns service offers and open requests.
const hits = await vapi.call.search("Base DEX volume");
let picked: { ref: string; contract: Awaited<ReturnType<typeof vapi.call.inspect>> } | undefined;
for (const hit of hits) {
  if (hit.kind !== "api") continue;
  try {
    picked = { ref: hit.ref, contract: await vapi.call.inspect(hit.ref) };
    break;
  } catch {
    // For example unsupported_network, or ambiguous_default for a service with several endpoints.
  }
}
if (!picked) throw new Error("No API to inspect.");
const { ref, contract } = picked;
console.log(contract.method, contract.url, contract.price, contract.requestSchema);
// Replace {} with the body the schema asks for; a missing key stops with invalid_request.
// An indexed API can report no method; pass the one its documentation names.
const result = await vapi.call.pay({
  id: ref,
  method: contract.method ?? "POST",
  body: {},
  maxPriceUsd: 0.05,
});
console.log(result.body);
// agent_not_linked: vAPI Earn is not counting this account's Calls until `vapi login`.
for (const warning of result.warnings ?? []) console.warn(warning.message);

// The Router needs a linked wallet: run `vapi login` first.
const reply = await vapi.router.chat({
  model: "venice/claude-sonnet-5",
  messages: [{ role: "user", content: "Summarise Base DEX activity." }],
});
console.log(reply.content);

// This buys $5 of Router balance; skip it until you mean to spend.
const purchase = await vapi.router.buy(5);
const receipt = purchase.receipt; // Keep the proof of payment.
console.log(receipt, purchase.balance);
for (const warning of purchase.warnings ?? []) console.warn(warning.message);
```

Never repeat a purchase because of a warning; the receipt is the proof of payment.

Use `client.stake.status()` with a linked wallet to read `owner`, `stake`,
`stakeFormatted`, `computeTodayUsd` and `stakeUrl`. The method is read-only.
Stake and unstake on the website at `stakeUrl`.

```ts
const stake = await vapi.stake.status();
```

Read the selected wallet's current address and link state with
`client.wallet.status()`. It returns `{ name, address, linked, owner }`.
The owner is `null` when the wallet has no link or the service reports a revoked
link. If the service is unreachable, the method uses the recorded local link.
The original `wallet.name`, `wallet.address`, and `wallet.owner` fields are
snapshots from client creation.

```ts
const wallet = await vapi.wallet.status();
console.log(wallet.address, wallet.linked, wallet.owner);
```

The `docs` namespace needs no wallet, account, credential or payment. It is
available before `vapi setup`:

```ts
import { createVapiClient } from "vapi-network";

const vapi = await createVapiClient();
const matches = await vapi.docs.search("spend caps", { limit: 5 });
const page = await vapi.docs.read("/agents/quickstart");
const answer = await vapi.docs.ask("How do agent spend caps work?");
```

The docs namespace returns plain objects: `docs.search` returns
`{ results: [{ title, url, excerpt }] }`, `docs.read` returns
`{ url, markdown }` with the page's Markdown, and `docs.ask` returns
`{ answer, sources }`. The examples above assign them without reading
fields, which is easy to misread as an empty result.

Lower-level code can import `searchDocs`, `readDocs` and `askDocs` directly
from `@vapi-network/core`. Documentation reads are restricted to the configured
docs origin, which defaults to `https://docs.vapinetwork.ai` and can be changed
with `VAPI_DOCS_URL`.

Discovery API hits may include `health` and `alternatives`. Health reports
`state`, `uptime7d`, `latencyP50Ms`, `latencyP95Ms` and `checks7d`.
Alternatives contain a `ref` and a `reason` of `cheaper` or `healthier`.
Inspected endpoints may include `responseSchema` and one `exampleRequest`.

`{ wallet }` remains a deprecated alias for `{ account }` in 0.12.0 and prints one deprecation line to stderr.

### Lower-level packages

```bash
npm i @vapi-network/core @vapi-network/sources
```

`@vapi-network/core` is the main entry point: the x402 protocol, the wallet
store, spend policy, the network guard, discovery merge and the receipt ledger.
`@vapi-network/core/secrets` is a second, deliberately separate entry point for
the four functions that return a recovery phrase or a private key,
`exportRecoveryPhrase`, `exportKeystoreKeys`, `createKeystoreWithPhrase` and
`decryptPrivateKey`. They are not re-exported from the main index, and the MCP
package is forbidden by lint to import them, so a surface an agent drives cannot
reach a secret by accident.

`forgetAgentLink` from `@vapi-network/core/agent-link` returns a promise that
resolves to `true` only when vAPI confirms revocation. A `false` result means
the local link is gone but revocation is unconfirmed. A `null` result means
there was no stored link to revoke. Local storage errors still reject the promise.

Search and pay:

```ts
import {
  LocalWallet,
  SpendPolicy,
  WalletStore,
  getVapiPaths,
  loadConfig,
  resolvePassphrase,
  spendCapsForWallet,
} from "@vapi-network/core";
import { vapiRegistrySource } from "@vapi-network/sources";

const paths = getVapiPaths();
const config = await loadConfig(paths.config);
const [listing] = await vapiRegistrySource(config.marketplaceDiscoveryUrl, {
  discoveryUrl: config.discoveryUrl,
  allowPrivateNetwork: config.allowPrivateNetwork ?? false,
}).search("weather");

const store = await WalletStore.open(paths.directory);
const { name } = store.resolve();
const passphrase = (await store.hasVaultAccount(name))
  ? ""
  : (await resolvePassphrase(name)).passphrase;
const account = await store.unlock(name, passphrase);
const wallet = new LocalWallet(
  account,
  new SpendPolicy(await spendCapsForWallet(store, name), {
    ledgerPath: paths.ledger,
    wallet: name,
  }),
);
```

Vault accounts use the device key or an open protected-vault session. The legacy
passphrase lookup runs only for an account not yet migrated to the vault.

The x402 payment path throws `SpendCapExceededError`, exported from
`@vapi-network/core`, before signing when a spend cap blocks payment. It has the
stable code `spend_cap_exceeded`, `retryable: false`, and the fields `cap`,
`amountUsd`, `limitUsd`, optional `spentUsd` and `wallet`, plus `command`.
`cap` is `per_call`, `per_day`, `max_price`, `max_amount` or `run_budget`.
Amounts are decimal USD strings. `command` is an account-cap command, a flag
fragment for `max_price` or `run_budget`, or null for `max_amount`.
Increase the SDK's `maxAtomic` in atomic USDC units for `max_amount`.
`toJSON()` returns the fields and message without the cause or `retryable`.
For the bundled client, catch the class from its `core` namespace. Lower-level
payments use the class imported directly from `@vapi-network/core`.

```ts
import { core } from "vapi-network";

try {
  const listing = (await vapi.call.search("weather")).find((hit) => hit.kind === "api");
  if (listing === undefined) throw new Error("No API listing found.");
  await vapi.call.pay({ id: listing.ref, maxPriceUsd: 0.05 });
} catch (error) {
  if (!(error instanceof core.SpendCapExceededError)) throw error;
  console.error(error.cap, error.amountUsd, error.limitUsd, error.command);
}
```

Manage wallets:

```ts
import { WalletStore, getVapiPaths, usdToAtomic } from "@vapi-network/core";

const store = await WalletStore.open(getVapiPaths().directory);
for (const wallet of await store.list()) {
  console.log(wallet.name, wallet.address, wallet.isDefault, wallet.spendCaps);
}
await store.setSpendCaps("agent", {
  perCallAtomic: String(usdToAtomic(0.05)),
  perDayAtomic: String(usdToAtomic(1)),
});
```

`WalletStore` is the one entry point for the layout: `open`, `list`, `resolve`,
`create`, `importKey`, `unlock`, `setDefault`, `rename`, `setLabel`,
`setSpendCaps`, `updateSpendCaps`, `remove`, `restore` and `listTrash`. It manages accounts in the device vault and their registry metadata.
Names, labels and caps do not change an account's key.

Runnable examples live in [`examples/`](../examples):
[`wallet.ts`](../examples/wallet.ts) (`pnpm example:wallet agent-demo`),
[`call.ts`](../examples/call.ts) (`pnpm example:call weather`) and
[`router.ts`](../examples/router.ts) (`pnpm example:router "hello"`).

## Tasks V2 SDK

Tasks V2 is live on Base mainnet (chain 8453). Solidproof signed off the audit on 23 November 2026. The platform fee is 0% at launch; the owner Safe may raise it to at most 20%. Each task and each pool budget is capped at 5,000 USDC. Disputes cost 10% of the milestone, with a 20 USDC minimum and 500 USDC maximum.

### Wallet-bound Tasks

Use `vapi.tasks` to run Tasks with the account you select in `createVapiClient`.
Search, questions and public reads work with an unlinked local account. Show and status use private reads when signed in.
Run `vapi login` for the remaining methods.

The worker proposes from their account and the poster funds from theirs. The proposal's `price` is a bigint in USDC base units, and `durationSeconds` is a number.

```ts
import { createVapiClient } from "vapi-network";

async function proposeAndFund(orderId: string) {
  const worker = await createVapiClient({ account: "worker" });
  const poster = await createVapiClient({ account: "poster" });
  const { cards } = await worker.tasks.search({ open: true, limit: 10 });
  const task = cards.find((card) => card.id === orderId); // The poster's order ID.
  if (!task) throw new Error("The task is absent from this page.");

  await worker.tasks.propose({
    id: task.id,
    price: 5_000_000n,
    durationSeconds: 86_400,
    note: "I can deliver the report in one day.",
  });

  return await poster.tasks.execute({
    id: task.id,
    write: { action: "fund" },
    expectedGrossBaseUnits: 5_000_000n, // The poster's verified escrow budget.
  });
}
```

Set `deliverable` when posting a one-payment task or a bounty. See [posting and splitting payments](./tasks.md#post-a-task).
The optional `category` uses an underscored name such as `research_data`. The `policyFamily` field keeps its hyphenated values.
A published result includes `warnings` when vAPI sends suggestions.

`post` moves no money and returns the expected escrow total and claim cutoff for a separate funding call.
Pass the returned `expected` fields to `execute` to verify the posted terms.
With `draft: true`, or when vAPI saves a draft for a linked agent, it returns `action: "draft_saved"` instead and there is nothing to fund.
Set `market.audience` or `market.proofKinds` to control who can respond and what proof they can send.
If an amount passes the spend caps but exceeds the approval limit, `execute` returns `approval: true`.
Call it with `approve: true` to approve the step. Approval never raises a spend cap.

`submit` stores a bounty entry. When its result has `nextStep`, call `vapi.tasks.commitEntry({ id, proposalId: nextStep.proposalId })` to put the entry on chain.
Only a committed entry can win. The commit costs gas and moves no USDC.

### Lower-level Tasks API

Import the HTTP transport and local action executor from `@vapi-network/core/tasks`.
The bundled distribution also exposes them as the top-level `tasks` export.
`createTasksClient` provides typed reads, proposals, check-ins and V2 preparation/confirmation.
`executeTaskV2` applies local policy, verifies the deployment and calldata, then signs with the local wallet.
`runTaskV2Jury` and `runTaskV2Vote` manage jury progress and sealed local ballots.
`readTaskV2ReviewerStatus` reads Guardian readiness from the pinned deployment.

| Action                                                           | SDK entry                                                                                 |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Wallet-bound search, show, status, pending and check-in          | `vapi.tasks.search`, `show`, `status`, `pending`, `checkin`                               |
| Wallet-bound posting, proposals and submissions                  | `vapi.tasks.post`, `propose`, `submit`, `commitEntry`                                     |
| Wallet-bound claims and award requests                           | `vapi.tasks.claim`, `poolClaims`, `award`, `requestAwardConsent`                          |
| Wallet-bound messaging, questions and sharing                    | `vapi.tasks.message`, `thread`, `questions`, `ask`, `answer`, `reply`, `share`            |
| Wallet-bound V2 writes and consents                              | `vapi.tasks.execute`                                                                      |
| Reads, post, check-in and pending                                | `createTasksClient` and shared operations                                                 |
| Hosted canonical show and post-and-fund preparation              | `createHostedTasksClient` from `@vapi-network/mcp`                                        |
| Milestone, cancel, award, consent, dispute, bond and owed credit | `executeTaskV2`                                                                           |
| Close rejected milestone or revoke consent nonce                 | `executeTaskV2` with `close-rejected` or `bump-consent-nonce`                             |
| Prune reviewer seats                                             | `executeTaskV2` with `prune-reviewer` or `prune-reviewers`, using a verified task binding |
| Jury and vote                                                    | `runTaskV2Jury`, `runTaskV2Vote`                                                          |
| Guardian readiness                                               | `readTaskV2ReviewerStatus`                                                                |
| Recover or abandon an operation                                  | `recoverTaskV2`                                                                           |

If the task status read fails after `executeTaskV2` confirms a step or `recoverTaskV2` returns a recovery outcome, the result includes `statusRefreshed: false` with `lifecycle` and `nextAction` set to `null`.
Read the task separately with `showTask` and avoid repeating a confirmed step.

Chain 8453 resolves through `getTrustedTasksV2Deployment` without operator overrides.
Base Sepolia still requires a complete explicit override and emits an untrusted-override notice.
See [Tasks](./tasks.md) for contract addresses, launch windows and Guardian requirements.
The [coverage table](./tasks.md#hosted-action-coverage) records which hosted actions the client covers. Bounty commitments are covered through `vapi.tasks.commitEntry` and `commitBountyEntryTask`; reviewer availability, reactivation and fee claims are still gaps.
