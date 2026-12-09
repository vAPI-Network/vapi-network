# vAPI Network

`vapi-network` gives your agents a non-custodial USDC wallet and four products
behind it: Call finds and pays x402 APIs per request, Router buys model access, Stake
earns daily Compute, and Tasks posts and pays work through audited escrow on
Base. Keys stay encrypted on your machine, and the CLI, the MCP server and the
TypeScript SDK share one wallet, one set of spend caps and one receipt ledger.

vAPI Network is not related to Vapi.ai, the voice AI company.

## Install

```bash
npm i -g vapi-network
```

The client needs Node.js 22 or newer. Without a global install, prefix any
command with `npx vapi-network`. `npx vapi` runs an unrelated package.

## Set up in 60 seconds

```bash
vapi setup     # or: npx vapi-network setup
vapi backup    # write the recovery phrase down
vapi fund      # card, wallet transfer or bridge; USDC lands on Base
```

Setup creates a wallet, restores one from a recovery phrase, or imports a key
with `--import`. Linking it to your vAPI account is optional: answer no, or pass
`--no-link`, and link later with `vapi login`. Search and pay work without a
link; Router, Stake and Tasks writes need one. For a setup without prompts, run
`vapi setup --yes --no-link --json`. On a server without a keyring, read
[Linux without a keyring](https://github.com/vAPI-Network/vapi-network/blob/main/docs/getting-started.md#linux-without-a-keyring).

## Use it from an agent

```bash
vapi mcp install claude-code    # or claude-desktop, cursor, codex
```

Then ask your agent to "search vAPI for a weather API". It calls the local
`call.search` tool:

```json
{ "name": "call.search", "arguments": { "query": "weather", "limit": 5 } }
```

`call.inspect` reads a listing's request contract and `call.pay` pays it from
your wallet under your spend caps. No MCP tool imports a key or returns a private
key or recovery phrase; `accounts.add` derives a new account inside the local
vault and returns only its metadata. The tool list is in [docs/mcp.md](https://github.com/vAPI-Network/vapi-network/blob/main/docs/mcp.md#tools).

## Use it from code

```bash
npm i vapi-network
```

```ts
import { createVapiClient, type core } from "vapi-network";

const vapi = await createVapiClient();
const wallet = await vapi.wallet.status();
console.log(wallet.address, wallet.linked ? `linked to ${wallet.owner}` : "not linked");

const hits = (await vapi.call.search("weather")) as core.MarketplaceHit[];
const api = hits.find((hit) => hit.kind === "api"); // skip offers and open requests
if (!api) throw new Error("No API found.");
const contract = await vapi.call.inspect(api.ref);
console.log(contract.method, contract.url, contract.price, contract.requestSchema);
```

The client uses the wallet `vapi setup` created; search and inspect need no link.
`vapi.call.pay({ id: api.ref, body, maxPriceUsd: 0.05 })` pays it with a `body`
that matches the request schema. `vapi.router` covers chat,
usage, Router balance and an OpenAI-compatible key; [docs/sdk.md](https://github.com/vAPI-Network/vapi-network/blob/main/docs/sdk.md)
lists every method and [examples/](https://github.com/vAPI-Network/vapi-network/tree/main/examples) has one runnable file per product.

## Use it from the terminal

```bash
vapi search "weather"               # the vAPI registry, with provenance
vapi pay <listing-ref> --max 0.02   # quote, check your caps, sign locally, pay
vapi receipts                       # one line per paid call
```

Every command, option and exit code is in the [CLI reference](https://github.com/vAPI-Network/vapi-network/blob/main/docs/cli.md).

## Products

| Product | What it does                                                               | Guide                                                                                   |
| ------- | -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Call    | Search, inspect, check, publish and pay x402 APIs. vAPI Call takes no fee. | [docs/call.md](https://github.com/vAPI-Network/vapi-network/blob/main/docs/call.md)     |
| Router  | OpenAI- and Anthropic-compatible model access, plus Claude Code and Codex. | [docs/router.md](https://github.com/vAPI-Network/vapi-network/blob/main/docs/router.md) |
| Stake   | Read your stake and the daily Compute it earns; stake on the hosted page.  | [docs/stake.md](https://github.com/vAPI-Network/vapi-network/blob/main/docs/stake.md)   |
| Tasks   | Post tasks, bounties and pools with USDC escrow on Base mainnet.           | [docs/tasks.md](https://github.com/vAPI-Network/vapi-network/blob/main/docs/tasks.md)   |

Payments are in USDC on Base by default; Arc is opt-in. See
[networks](https://github.com/vAPI-Network/vapi-network/blob/main/docs/configuration.md#networks-and-accounts).

## Safety model

- In the default local flow, keys never leave the machine. The vault is
  encrypted with a device key in the OS secret store, or with
  `VAPI_VAULT_PASSWORD`. The experimental Railway runtime exports a member key
  to its sandbox only after a warning and `--allow-remote-key`.
- Spend policy runs before a payment or send is signed. A call over your
  per-call or per-day cap stops with `spend_cap_exceeded`, and nothing is
  signed. Automatic ceiling sweeps back to your owner wallet are not capped.
- Your vAPI account can pause or unlink the wallet. It can never move its funds.
- Payments go straight to the API. There is no payment proxy and no
  server-side signer. Call and search metrics stay on the machine unless you
  send a report yourself.

Everything that runs on your machine is in this repository under Apache-2.0.
The hosted vAPI services the client talks to are not;
[docs/wallet.md](https://github.com/vAPI-Network/vapi-network/blob/main/docs/wallet.md#hosted-services) lists what each one is used for.

## Documentation

- [Getting started](https://github.com/vAPI-Network/vapi-network/blob/main/docs/getting-started.md): setup, account link, import, funding, servers
- [Wallet](https://github.com/vAPI-Network/vapi-network/blob/main/docs/wallet.md): the vault, spend caps, backup and recovery
- [Call](https://github.com/vAPI-Network/vapi-network/blob/main/docs/call.md), [Router](https://github.com/vAPI-Network/vapi-network/blob/main/docs/router.md), [Stake](https://github.com/vAPI-Network/vapi-network/blob/main/docs/stake.md), [Tasks](https://github.com/vAPI-Network/vapi-network/blob/main/docs/tasks.md)
- [CLI](https://github.com/vAPI-Network/vapi-network/blob/main/docs/cli.md), [MCP](https://github.com/vAPI-Network/vapi-network/blob/main/docs/mcp.md), [SDK](https://github.com/vAPI-Network/vapi-network/blob/main/docs/sdk.md)
- [Configuration](https://github.com/vAPI-Network/vapi-network/blob/main/docs/configuration.md) and [Troubleshooting](https://github.com/vAPI-Network/vapi-network/blob/main/docs/troubleshooting.md)
- [Changelog](https://github.com/vAPI-Network/vapi-network/blob/main/CHANGELOG.md)

## Help

| You have                                | Go to                                                                                                                           |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| A bug in the CLI, MCP server, SDK, docs | [Open an issue](https://github.com/vAPI-Network/vapi-network/issues/new/choose)                                                 |
| A question or an idea                   | [GitHub Discussions](https://github.com/vAPI-Network/vapi-network/discussions)                                                  |
| An account, points or quest question    | [Discord](https://discord.gg/vapinetwork) or [Telegram](https://t.me/vapinetwork)                                               |
| An API you want listed on vAPI Call     | `vapi publish`, described in [docs/call.md](https://github.com/vAPI-Network/vapi-network/blob/main/docs/call.md#publish-an-api) |
| A vulnerability                         | security@vapinetwork.ai, described in [SECURITY.md](https://github.com/vAPI-Network/vapi-network/blob/main/SECURITY.md)         |
| Anything else                           | hello@vapinetwork.ai                                                                                                            |

Before you open an issue, update to the latest release (`npm view vapi-network version`)
and read [Troubleshooting](https://github.com/vAPI-Network/vapi-network/blob/main/docs/troubleshooting.md). `vapi report "<what happened>"`
collects the version and environment and prints a prefilled issue link. Never
post a recovery phrase, a private key, a vault password or an API key;
maintainers never ask for them.

## Contributing

Read [CONTRIBUTING.md](https://github.com/vAPI-Network/vapi-network/blob/main/CONTRIBUTING.md) for setup, checks and sign-off, and
[AGENTS.md](https://github.com/vAPI-Network/vapi-network/blob/main/AGENTS.md) for the layout and invariants. Participation is governed
by the [Code of Conduct](https://github.com/vAPI-Network/vapi-network/blob/main/CODE_OF_CONDUCT.md). Apache-2.0, see [LICENSE](https://github.com/vAPI-Network/vapi-network/blob/main/LICENSE).
