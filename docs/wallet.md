# Wallet

The client keeps one wallet per machine. In the default local flow its keys exist only encrypted on this machine. Spend caps are checked before a payment or send is signed, and your vAPI account can pause or unlink the wallet but can never move its funds. [Getting started](./getting-started.md) covers setup, the account link and funding.

## The picture

The Owner is the human wallet that signs in to the console. The device vault holds one recovery phrase and the account your agents and tools use. The account has its own USDC balance, Router allowance and caps.

```text
Owner wallet (your own, signs in to the console)            0xA1b2…9f0e
  │ links, sets allowance, can pause or unlink
  ▼
Device vault  ~/.vapi/vault.json   one 12-word phrase, unlocked by the OS keychain
  └─ Account main        0xB2c3…8e1d   USDC 0.98   Router today $0.01 of $1.00   caps $0.05/call $1/day   ceiling 5 USDC
```

The Owner controls the link and the allowance. The account controls its own caps. The Router spends against the allowance and the caps.

The vault can hold more than one account. Extra accounts, agents, swarms, distribution and sweeps are [experimental](./experimental/agents.md); `vapi help experimental` lists their commands.

## Vocabulary

These words have the same meaning in the CLI, console, MCP tool names, SDK, and docs.

| Word      | Meaning                                                                                                                 |
| --------- | ----------------------------------------------------------------------------------------------------------------------- |
| Owner     | Your own wallet. Signs in to the console, approves links, sets allowances, holds Router balance and stake.              |
| Vault     | The encrypted file on one device that holds the phrase and the accounts. One per device.                                |
| Account   | An agent wallet inside the vault. Derived from the phrase, or imported. Has a name, an address, USDC, caps, and a link. |
| Allowance | The Router budget per day the owner grants one account.                                                                 |
| Caps      | The per-call and per-day spend limits, plus the Base USDC ceiling that returns excess funds to the owner.               |
| Balance   | USDC held by an account (Call), or Router balance held by the owner (Router).                                           |

## The vault file

The file is `vault.json` under the vAPI home, which defaults to `~/.vapi`. It holds one recovery phrase per device in encrypted form. Derived accounts use BIP-39 and the MetaMask derivation path `m/44'/60'/0'/0/{index}`; imported accounts sit next to them and keep encrypted private keys. The device key lives in the OS secret store: macOS Keychain, Windows Data Protection (DPAPI), or Linux libsecret. On Linux without a working keyring (servers, containers, GitHub Codespaces) and on platforms without an OS secret store, such as Android in Termux, set `VAPI_VAULT_PASSWORD` before `vapi setup`; [Linux without a keyring](./getting-started.md#linux-without-a-keyring) shows how.

## Servers and CI: `vapi vault protect`

This command adds password protection to the device vault. A protected vault stays locked until the following command succeeds, and the open session lasts eight hours.

```sh
vapi vault protect
vapi vault unlock
vapi vault status
vapi vault lock
vapi vault unprotect
```

The command usage is:

```text
Usage: vapi vault protect|unprotect|lock|unlock|status [--json]
```

After protection, the CLI prints:

```text
The vault is now password protected and locked. Run vapi vault unlock to use it for 8 hours.
```

The other lifecycle messages are:

```text
Vault open on this device for 8 hours. Lock it early with vapi vault lock.
Locked the vault.
The vault has no open session to lock.
The vault is no longer password protected.
```

For a non-terminal process, set `VAPI_VAULT_PASSWORD` before the command.

```sh
VAPI_VAULT_PASSWORD="$VAULT_PASSWORD" vapi vault unlock
```

`VAPI_KEYSTORE_PASSWORD` remains an alias for one release. The CLI prints this deprecation notice when it uses that variable for a vault password.

```text
VAPI_KEYSTORE_PASSWORD is deprecated for vault passwords; use VAPI_VAULT_PASSWORD instead.
```

## Three layers against loss

Losing a device should cost as little as possible. Three layers cover it, cheapest first.

| Layer                        | What it protects                                                                                                                                                                                            | Where                                     |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| Small balances               | Each account defaults to a 5 USDC ceiling on Base, with best-effort sweeps to the owner or swarm treasury. Manual CLI sweeps to another address require a person in a terminal.                             | [Spend caps](#spend-caps)                 |
| One phrase                   | One 12-word recovery phrase rebuilds every derived account in the vault. `vapi backup` prints it and `vapi restore` reads it.                                                                               | [Backup and restore](#backup-and-restore) |
| Owner-encrypted cloud backup | The device encrypts the vault with a key derived from an owner-wallet signature or recovery password and stores the ciphertext with vAPI. A new device restores it after the owner approves in the browser. | [Cloud backup](#cloud-backup)             |

Imported keys are not in the phrase. The cloud backup carries them, or back them up separately.

## Backup and restore

The encrypted console backup uses the versioned [backup envelope format](./contributing/backup-envelope.md).

Run the backup command on a real terminal. It prints the recovery phrase only after the terminal checks and the account-name confirmation. It refuses a non-terminal run with this message:

```sh
vapi backup
```

```text
vapi backup prints your recovery phrase and only works in a terminal.
```

Restore reads the phrase, rebuilds the vault, and checks Base USDC balances from index 0 until it finds five unused addresses in a row. It restores through the last funded address, without keeping the trailing empty gap, and always restores the first account. The result reports how many addresses it scanned. Setup offers the same restore choice when no vault exists.

```sh
vapi restore
vapi setup
```

If balance history is unavailable or you know exactly how many derived accounts to recover, use `vapi restore --accounts <n>` or `vapi setup --accounts <n>`. The explicit count restores the first `n` accounts without querying balances; it accepts 1 through 10,000.

This wallet is yours. vAPI stores at most an encrypted backup opened with the key derived from your owner-wallet signature or recovery password. vAPI cannot recover that key. If you lose this machine, your recovery phrase, and the owner-encrypted backup, the funds are gone.

## Cloud backup

Cloud backup stores one encrypted vault envelope for each device name. The owner approves every new device before that device receives a backup key.

### What is stored

Plaintext version 2 contains the recovery phrase, next derivation index, and derived and imported accounts. It includes imported account keys, labels, spend caps, ceilings, automatic Router refill settings, the default account, configured networks, and the source protection flag.

The same plaintext can include agent profiles, swarm state, unfinished movements, and transfer receipts for those movement legs. The [backup envelope format](./contributing/backup-envelope.md) defines the exact fields, exclusions, and size priority.

The writer snapshots movement files before the receipt journal. It verifies every unknown or journal-signed failed leg against the captured receipts. Each match uses the captured account name and nonce. File changes retry the whole snapshot up to three times. Continued changes stop the backup before upload and ask you to retry.

| Item               | Location                                                                     | Contents                                                            |
| ------------------ | ---------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| Encrypted envelope | Private server bucket, at `<profileId>/<device>.json`                        | One AES-256-GCM envelope per owner profile and device name          |
| Backup key record  | OS secret store service `vapi-network`, account `vapi.backup.<device>.key`   | Owner, device, KDF parameters, 32-byte salt, and 32-byte backup key |
| Upload state       | OS secret store service `vapi-network`, account `vapi.backup.<device>.state` | Last successful upload time and envelope byte count                 |

The default server bucket is `agent-vault-backups`. A configured server can use another private bucket. The cloud-backup module writes neither local record to a vAPI file.

Account links, bearer tokens, refresh tokens, Router keys, and device codes are not in the backup. Each restored account must link again on the new device.

### Who can open a backup

The owner's browser derives the backup key from a repeatable wallet signature with HKDF-SHA256. It uses a recovery password with scrypt when the wallet cannot produce a repeatable signature. Only a holder of the resulting 32-byte key can open the envelope.

The browser seals that key to the device's fresh X25519 public key. The relay and storage endpoints receive public keys, sealed payloads, and encrypted envelopes. They never receive the owner key, recovery phrase, backup key, vault key, or password in plaintext.

### Turn on cloud backup

An existing vault and a linked account are required. Start enrollment directly with:

```sh
vapi backup --cloud
```

Interactive setup also offers cloud backup after the vault and first account exist. The prompt defaults to yes. Skip the offer with:

```sh
vapi setup --no-cloud-backup
```

Non-interactive setup skips the offer. No envelope is uploaded before the owner consents.

Enrollment prints a relay code and opens the console's `/agents` page when the environment permits browser access. On that page, open **Device recovery → Restore to a new device**; the dialog shows the pending device and its purpose, and that is where you enter the code and approve the device. The CLI opens the sealed response, stores the key, uploads the first envelope, and reports its time and size.

Backups use the device name as their server key. Enrollment warns when another device linked to the owner uses the same name because a later upload would replace that copy. Set `VAPI_DEVICE` for one run:

```sh
VAPI_DEVICE=research-laptop vapi backup --cloud
```

For a persistent name, set the `device` field in `~/.vapi/config.json`:

```json
{
  "device": "research-laptop"
}
```

The encrypted envelope may contain at most 65,536 bytes. The writer drops optional sections in the order described in the envelope guide when the full plaintext does not fit.

The CLI reports the dropped section names in `omitted`. It also writes `Cloud backup left out <sections>: they do not fit the 64 KB backup limit.` to standard error.

### Automatic uploads

After enrollment, these successful command forms request a new envelope:

```sh
vapi accounts add <name>
vapi accounts import <name>
vapi accounts rename <old> <new>
vapi accounts use <name>
vapi accounts remove <name>
vapi accounts restore <name>
vapi accounts caps <name>
vapi accounts distribute <amount> --from <account>
vapi accounts distribute --resume <id>

# Older names of the account commands, still accepted
vapi wallet create <name>
vapi wallet add <name>
vapi wallet import <name>
vapi wallet rename <old> <new>
vapi wallet use <name>
vapi wallet remove <name>
vapi wallet restore <name>
vapi wallet caps <name>

vapi agent create <name>
vapi agent pause <name>
vapi agent resume <name>
vapi agent revoke <name>

vapi swarm create <name>
vapi swarm add <name> <role>
vapi swarm remove <name> <member>
vapi swarm fund <name> <usd>
vapi swarm rebalance <name>
vapi swarm dissolve <name>

vapi router buy --auto <1|5|20|50> --below <usd>
vapi router buy --auto off

vapi setup
vapi import
vapi login
vapi restore
```

Some commands can write resumable state before they report a failure. The CLI also requests an upload after failed swarm mutations, `accounts add`, `accounts distribute`, and `wallet add`.

The hook runs after the command prints its own result. It stops waiting after 10 seconds. A skipped or failed upload prints a dim diagnostic and never changes the command's exit code.

### Restore on a new device

Start owner restore on a device without a completed vault. The same command can finish an interrupted owner restore when its authenticated in-progress record matches the approved backup.

```sh
vapi restore --from-owner
```

The CLI prints a relay code for the console's `/agents` page. The owner selects a source backup there and approves the new device. The terminal shows the payload's owner address and asks for confirmation before it writes the vault.

Pass the expected owner to verify it before the confirmation step:

```sh
vapi restore --from-owner --owner <0x…>
```

A non-interactive restore requires `--owner`. An owner mismatch, device mismatch, expired code, invalid payload, or unrelated existing vault stops the restore without storing the key.

If restore stops after publishing the vault, run the same restore again. A private, authenticated in-progress record lets that retry finish the registry, profiles, swarms, movements, and receipts. The retry is accepted only for the same backup; a different backup still stops with `vault_exists`.

A protected source vault stays protected. The new device asks for a new vault password because backup plaintext does not contain the old password.

Restore rebuilds derived and imported accounts, labels, spend caps, ceilings, Router refill settings, the default account, and configured networks. It also rebuilds included agent profiles, swarms, open movements, and their transfer receipts. Backup plaintext omits the local sender and recipient address bindings added to movement files, so the version 2 plaintext shape stays unchanged.

Every restored swarm receives the new device name from the approved relay payload. The source device name is not kept.

Profiles and swarms that refer to missing accounts are skipped. A swarm is also skipped when a stored member or treasury address differs from its restored account. A movement is skipped when one of its sending accounts is missing.

A transfer receipt is skipped when its account is absent, no backed-up movement leg matches its account and nonce, or staging fails. A skipped movement can still contribute a receipt for a sender whose account was restored. Any agent, swarm, movement, or receipt write failure is reported as skipped.

Restore preserves every revision of a transfer receipt journal and makes the receipt file private (`0600`) before appending to an existing ledger. If a signed receipt cannot be written, the matching movement leg remains `unknown`; it never returns to the signing path.

Restore never replaces a different existing profile, swarm, movement, or receipt with the same identity. It reports that existing path as a conflict. Byte-identical files and receipts count as restored.

Restore marks matching unfinished local legs for every movement named by the authenticated backup before publishing the vault. It applies this mark even when a missing sender or staging failure skips the movement. Resume cannot replace an expired authorization until you inspect the balance and explorer history and pass the terminal-only override.

The human result lists restored profiles and swarms, unfinished movements, skipped items, and conflicts. The JSON result returns the same values as `agents`, `swarms`, `movements`, `skipped`, and `conflicts`.

The new device stores its backup key during restore. Link every restored account before Router access, relayed transfers or later backup uploads can resume:

```sh
vapi login --account <name>
```

Call payments use the local key and do not need a link.

A restored vault can carry unfinished distributions. [Open movements after restore](./experimental/sending.md#open-movements-after-restore) explains how to finish or cancel them.

### Turn off cloud backup

Remove the device's backup key and upload-state record with:

```sh
vapi backup --cloud off
```

This stops later uploads from the device. The encrypted server copy remains until the owner deletes it from the console's `/agents` page.

### Check backup status

Run the status screen with:

```sh
vapi
```

The status line is `Cloud backup: off` when the device has no stored key. When active, it starts with `Cloud backup: on` and includes either `no upload yet` or the last successful upload time.

## Spend caps

API payments stopped by per-call or daily caps return `spend_cap_exceeded`
before signing. The error names the attempted amount, current limit and the
terminal command that raises the cap. A daily limit must cover today's spend
plus the attempted amount:

```sh
vapi accounts caps <name> --per-call <usd>
vapi accounts caps <name> --per-day <usd>
```

Tasks add two limits per account. `--max-per-task` caps the funding plus dispute fees of one task and defaults to 100 USD. `--approve-above` is the amount above which a person has to approve a funding or a fee, and defaults to 0.50 USD. Task funding also counts toward the per-day cap; the per-call cap does not apply to it.

```sh
vapi accounts caps <name>
vapi accounts caps <name> --max-per-task <usd> --approve-above <usd> --yes
```

The first command prints the current values and where they come from. Raising the per-call cap, per-day cap, configured ceiling, per-task limit or approval threshold of an existing account requires a person with a terminal on standard input and no agent session marker. Turning the ceiling off and removing an agent profile that would leave the account with higher task limits follow the same rule. The CLI reports why it refused and gives the command to run in a terminal.

A task-limit raise through `vapi accounts caps` asks you to type `yes` or pass `--yes`. The spend caps and ceiling need no separate confirmation. The terminal rule applies with `--yes` and `--json`. Lowering a limit, setting a ceiling that was off, or passing the current value works from any session. An account created by `vapi agent create` can receive its initial limits from any session.

Every option of one command is checked before anything is stored, so a command with one invalid option changes nothing, and every stored change is written to `audit.log`. A limit above 1,000,000 USD is refused. A `--max-per-task` above the live size limit of the Tasks contract on Base (5,000 USDC today) is stored, with a note that it has no effect above that limit; the note is skipped when the limit cannot be read.

An account keeps a small working balance. After a settled paid call and whenever the status screen opens, the client attempts an automatic ceiling sweep to the linked owner, or to the treasury for a swarm member. When the sweep would return funds to the account's own wallet, the client skips it. Excess below 0.10 USDC is not swept. The per-day spend cap is the floor, so a 5 USDC ceiling with an 8 USDC daily cap sweeps down to 8 USDC.

The ceiling is 5 USDC for new and existing accounts unless the terminal sets another value. `--ceiling off` disables automatic sweeps.

A manual CLI sweep can move more than the per-call or per-day spend cap. Scripts, CI and agent sessions can sweep USDC or ETH to the linked owner with `vapi sweep` or by supplying the owner's address. Any other destination needs a person in a terminal. If the account is unlinked, run `vapi sweep <address>` yourself in a terminal.

Automatic ceiling enforcement and `vapi sweep` refuse to sign while an open movement leg from that account may still settle. Resume the movement first. If it cannot resume, wait for any signed authorization to expire and cancel it from the terminal.

Sent ETH by mistake? The wallet keeps the ETH you sent on Base. Send it back minus the Base network fee; a tiny amount may stay behind.

```sh
vapi sweep --asset eth
```

## Accounts

The `vapi accounts` family lists accounts, derives new accounts, imports keys, changes names, selects the default, removes accounts, restores removed accounts, and sets caps. Imported keys are not in the recovery phrase, so back up an imported key separately.

If a command stops while adding, importing or restoring an account, run `vapi accounts list` again. After an abrupt stop, the account may stay busy for up to two minutes. If it is missing, wait that long and try again. The client checks the key against the saved account settings in `wallets/.pending/` and finishes registration with the original limits. The record contains no keys or recovery phrase. Keep it until registration finishes. If the record is damaged, other accounts remain available. Restore the record from a trusted copy before retrying that account.

When you remove an account, the client checks that its address and creation time still match the account you confirmed. If removal stops partway through, run `vapi accounts list` to finish recovery. The client keeps the encrypted key and saved settings together in `wallets/.trash/` after removal. Use `vapi accounts restore <name>` to bring the account back. If you replace the default account with `vapi import --replace` and the import fails after removal, check the new default with `vapi accounts list` before spending.

A trusted device is one the owner approved by selecting the trust checkbox on the consent page and setting an allowance. On that device, `vapi login`, `vapi accounts add`, and the MCP tool `accounts.add` link a new account without another approval when the request stays within the trusted scopes and allowance. Any other device receives the link code and waits for the owner to approve it.

MCP uses `accounts.add` to create an account and `accounts.caps` to lower spend caps and the ceiling. Raising them or turning the ceiling off requires a person at a terminal outside an agent session.

```sh
vapi accounts
vapi accounts list
vapi accounts --all
vapi accounts add <name> [--label <text>] [--no-link]
vapi accounts import <name> [--keystore <path> | --key-file <path>] [--label <text>]
vapi accounts rename <old> <new>
vapi accounts use <name>
vapi accounts remove <name> [--force]
vapi accounts restore <name>
vapi accounts caps <name> [--per-call <usd>] [--per-day <usd>] [--ceiling <usd|off>] [--max-per-task <usd>] [--approve-above <usd>] [--yes]
```

Rename and remove wait for active capital work on every affected account name. If that work stays busy, the command changes nothing and tells you which rename or remove command to retry.

A rename that would leave the account with higher task limits also requires a person at a terminal outside an agent session.

Add, import, restore, and rename also serialize changes to each affected account name. If another account change stays busy, the command tells you what to retry.

Receipt appends and account-name rewrites share one short local journal lock. If another command holds it for too long, vAPI reports that the receipt journal is busy and tells you to retry. A transfer never contacts the relay when its signed authorization cannot first be saved to the journal.

The `--all` flag shows every account of the same owner, including accounts on other devices. Rows from other devices are read-only, and no command acts on them. The default account's link supplies the agent bearer, or the first linked local account does when the default is not linked. If no local account is linked, the command prints the local accounts and tells you to run `vapi login`. The request sends only the agent bearer; keys and phrases stay on the machine. With `--all --json`, the object contains `accounts` and `siblings`, plus `siblingsError` when the remote read fails.

Wallet commands accept this selector:

```text
--account <name>
```

Selection falls back to `VAPI_WALLET`, then the default set by the following command.

```sh
vapi accounts use <name>
```

`--wallet <name>` remains supported for one release. When used, the CLI prints:

```text
--wallet is now --account; --wallet keeps working for one release.
```

## Move USDC to your owner wallet

`vapi send` moves USDC from a linked wallet back to your owner wallet. The wallet signs on this machine, vAPI relays the transfer and pays the gas, and the wallet's per-call and per-day caps apply. It is listed by `vapi help experimental`.

```sh
vapi send 2 --from main --to owner
```

The account signs one EIP-3009 `transferWithAuthorization`. It names one exact recipient and amount, and expires after 10 minutes. The key stays on this machine, and the relay receives only the authorization and its signature.

[Sending between accounts](./experimental/sending.md) covers other recipients, Arc, distribution, unknown transfers and the MCP tool.

## Hosted services

Everything that runs on your machine is in this repository under the Apache-2.0 license: the wallet and its spend caps, x402 signing, the receipt ledger, catalogue search, the CLI, the MCP server and the SDK. The client also talks to hosted vAPI services, whose source is not in this repository. None of them receives a key or a recovery phrase.

| Hosted service | The client uses it to                                                         |
| -------------- | ----------------------------------------------------------------------------- |
| vAPI Call      | search the vAPI registry, and publish or claim a listing                      |
| Owner link     | link your local wallet to your vAPI account with `vapi setup` or `vapi login` |
| vAPI Router    | buy and use model access, and read your balance and stake status              |
| Transfer relay | submit a transfer you signed between your own accounts, and pay its gas       |
| Cloud backup   | keep an encrypted vault copy that only the owner can restore                  |
| Funding page   | take a card, wallet or bridge deposit and deliver USDC on Base                |
| Tasks          | audited task posting and USDC escrow on Base mainnet                          |

A payment to an x402 API does not pass through these services. The client signs it and sends it to the API's own endpoint. `vapi search`, the MCP `call.search` tool and the SDK's `call.search` query the vAPI registry, which also mirrors some external listings. `VAPI_REGISTRY_URL` points the client at another registry. Your own code can read Coinbase Bazaar or a local JSON file with the adapters in `@vapi-network/sources`. Search can list Solana APIs, but Call refuses to pay them with `unsupported_network`. Every payment identifies this client as `vapi` through x402 `builder-code`; when an API advertises `payment-identifier`, the generated id is kept on that receipt.

## Migration from 0.5

On first opening a 0.5 home, the store checks `wallets/<name>.json` files and imports readable keystores as imported accounts with their old names. It moves each migrated file to `wallets.migrated/<name>.json`, keeps a compatibility link at the old path for one release, and records the move in `audit.log`.

If the old passphrase is already available through `VAPI_KEYSTORE_PASSWORD` or the OS secret store, migration needs no input. Otherwise, the command that opens that account asks for `Passphrase for <name>:` once. The old passphrase is not part of the new vault phrase.

## The status screen

A bare `vapi` prints the status screen. With no vault, it prints only the setup line. With a vault, it shows the home directory, Owner, vault state, one line per account, balances, Router usage, caps, ceilings, and the next commands. It runs each local account's ceiling sweep as best effort. It also prints one resume command for every unfinished distribution.

```sh
vapi
```

This screen comes from a vault restored from the BIP-39 test phrase into an empty home, so the account holds nothing and is not linked yet:

```text
vAPI 0.22.0        home /tmp/vapi-docs-home        registry api.vapinetwork.ai

Owner      not linked   console: https://api.vapinetwork.ai/agents
Vault      unlocked on this device (macOS Keychain)   backup: vapi backup

Accounts
  account-1 *  0xf39F…2266   0.00 USDC    Router today —   caps $0.10 / $1.00 per day   ceiling 5 USDC   not linked

Next
  vapi setup                             link account-1 to your owner wallet
  vapi pay <ref> --max 0.02              pay an API from account-1
  vapi router chat --model <id> "hello"  talk to a model on account-1's allowance
  vapi accounts add <name>               add an account
```

Choose whether to link the account when setup asks. List the model ids for the `vapi router chat` hint with `vapi router models`.

## Agents and secrets / audit log

Agents and MCP do not receive a recovery phrase, private key, or vault password. Secret exports require a real terminal and are refused when an agent marker is set. Set the following variable to refuse secret exports for the process.

```sh
VAPI_NO_SECRETS=1
```

The local audit log is `~/.vapi/audit.log`, or the same path under `VAPI_HOME`. It is append-only and records events such as vault protection, restore, migration, backup display, account import, removal, rename, default changes, caps changes, and secret-export refusals. Audit entries record names, addresses, terminal state, and safe details, never phrases, private keys, or passwords.
