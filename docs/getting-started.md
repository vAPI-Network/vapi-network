# Getting started

This guide takes a machine from nothing to a funded wallet that the CLI, the MCP server and the SDK share. The client needs Node.js 22 or newer.

## Install

```bash
npm i -g vapi-network
vapi --version
```

Without a global install, prefix any command with `npx vapi-network`, for example `npx vapi-network setup`. `npx vapi` runs an unrelated npm package that owns the bare `vapi` name.

Interactive CLI runs check for a newer release at most once a day and cache the result in `~/.vapi/update-check.json`. JSON, MCP server, CI and non-TTY runs skip the check. Set `VAPI_NO_UPDATE_CHECK=1` to disable it.

## Set up a wallet

`vapi setup` asks at most two questions. The first picks the wallet, and the second asks whether to link it to your vAPI account.

```bash
vapi setup
```

Choose to create a new wallet, the default, or to restore one from a recovery phrase. Pass `--import` to import a private key instead. Secrets are typed at a hidden prompt and never passed as arguments. Back up an imported key separately, because it is not part of a recovery phrase.

```bash
vapi setup --import
```

Setup ends with the wallet address, the link state, `vapi fund` and three example commands. It prints no secret, so back the wallet up yourself in a terminal before you fund it. vAPI cannot recover it.

A created or restored wallet comes from a recovery phrase. Run `vapi backup` and write the phrase down.

```bash
vapi backup
```

A wallet from `vapi setup --import` is not part of a recovery phrase, and `vapi backup` refuses it. Setup names it `main`. Print its private key and store it offline.

```bash
vapi export-key --account main
```

[Wallet](./wallet.md) covers backup, cloud backup, restore and spend caps.

## Link your vAPI account

Linking is optional. Answer yes at the second question and setup opens the device link in your browser. Approve it there, and the wallet is linked to your vAPI account. Answer no, or pass `--no-link`, to keep a working local wallet.

```bash
vapi login
```

`vapi login` links later, for example when the platform was unreachable during setup. Search and pay work without a link. Router, Stake and Tasks write commands need one and stop with `Not linked to a vAPI account. Run vapi login.`

## Set up without prompts

Setup asks nothing in JSON mode, without a terminal, or when it detects an agent. It links in those cases only when you pass `--yes` without `--no-link`.

```bash
vapi setup --yes --no-link --json
```

An agent can set itself up from the agent skill. Tell it to "Read https://vapinetwork.ai/SKILL.md and follow it to set up vAPI." The same file ships in the package as [SKILL.md](../packages/vapi-network/SKILL.md).

## Fund the wallet

```bash
vapi fund                 # open the funding page for your address
vapi fund --amount 25     # prefill a US dollar amount
vapi fund --json          # { address, network, url }
```

`vapi fund` prints `<registry>/fund/<your-address>` and opens it in your browser on a terminal. The page takes a card through Coinbase, a transfer from MetaMask, Coinbase Wallet or WalletConnect, or a bridge from another chain. Every route delivers USDC on Base to your local address; vAPI never holds the funds. [Configuration](./configuration.md#funding) describes the page and the MCP `wallet.fund` tool.

## Linux without a keyring

On Linux without a working keyring (servers, containers, GitHub Codespaces), set
`VAPI_VAULT_PASSWORD` before `vapi setup`; the device key and agent link are then
kept in `~/.vapi/secrets.json`, encrypted with that password. The choice is made once
per vault.

```bash
read -rs -p 'Vault password (at least 12 characters): ' VAPI_VAULT_PASSWORD
export VAPI_VAULT_PASSWORD
vapi setup
```

In GitHub Codespaces, add `VAPI_VAULT_PASSWORD` as a Codespaces secret with at least
12 characters before running setup.

The same applies on platforms without an OS secret store, such as Android in Termux
or FreeBSD. Releases up to 0.16.1 picked the missing OS store there and failed with
"No OS secret store on this platform yet". If that setup never finished, delete
`~/.vapi/secret-store.json` before running setup again.

## Check the result

A bare `vapi`, or `vapi status`, shows the shortened owner address and its link state, then each account with its address, balance and spend limits.

```bash
vapi status
```

Next, connect an agent with [MCP](./mcp.md), call the client from [TypeScript](./sdk.md), or read the guides for [Call](./call.md), [Router](./router.md), [Stake](./stake.md) and [Tasks](./tasks.md).
