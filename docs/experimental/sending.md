# Sending between accounts

`vapi send` moves USDC from one linked account to the owner or another active account. The sending account signs on this machine. vAPI relays the transfer and pays the gas, so sending is free.

This page is experimental. `vapi help experimental` lists `vapi send`, `vapi sweep` and `vapi accounts distribute`. Sending to your owner wallet from a single wallet is described in [Wallet](../wallet.md#move-usdc-to-your-owner-wallet).

For a manual CLI sweep, scripts, CI and agent sessions can use `vapi sweep` or give the linked owner's address. A sweep to any other address or from an unlinked account needs a person in a terminal.

## Send from the terminal

Name the amount, sending account, and recipient. Base is the default network. Use `--network arc` to send on Arc.

```sh
vapi send 2 --from research --to writer
vapi send 2 --from research --to owner --network arc
```

The recipient may be `owner`, an active account name, or the address of the owner or an active account. A revoked account and an unrelated address are refused before signing. The sender's per-call and per-day caps apply to every `vapi send` transfer.

## What the account signs

The account signs one EIP-3009 `transferWithAuthorization`. It names one exact recipient and amount, and expires after 10 minutes. The key stays on this machine, and the relay receives only the authorization and its signature.

The core API also accepts `purpose: "sweep"` when the recipient is the owner or the explicitly supplied `sweepParent`, such as a swarm treasury. These sweeps are exempt from the sender's caps. Other recipients are refused for a sweep.

## Distribute from one account

Distribute splits one amount across several local accounts. Name recipients with `--to`, or omit it to select every other linked, active account on this device.

```sh
vapi accounts distribute 10 --from main --to research,writer,reviewer
vapi accounts distribute 10 --from main
```

The split uses whole cents in recipient order. A 10 USDC split over three accounts sends 3.34, 3.33, and 3.33 USDC. The first account receives every remainder cent.

The command checks the sender's balance, largest-leg per-call cap, and remaining per-day cap before signing. It then signs and relays one EIP-3009 authorization per recipient in order. A failed leg does not stop the later legs.

Every distribution is written to `~/.vapi/movements/` before its first signature. An unfinished movement blocks another distribution from the same account. Continue it with the movement id printed by the command.

```sh
vapi accounts distribute --resume mv_0123456789abcdef
```

Resume skips sent legs and reuses the recorded nonce for any authorization that may still settle.

A failed leg remains unfinished when it is retryable or its transfer journal records a signed authorization. Every restored nonterminal leg also remains unfinished, even when its receipt is missing and the failure is not retryable. Automatic ceiling enforcement and `vapi sweep` do not sweep that account until the leg becomes terminal. This prevents an earlier signed sweep and a later sweep from both settling.

Movement files created by 0.7.0 may not contain sender and recipient addresses. Resume binds them from the signed authorization journal when it exists. Otherwise it prints the current address for each account name and signs nothing. Check those addresses, then accept them from a terminal:

```sh
vapi accounts distribute --resume mv_0123456789abcdef --bind-legacy-addresses
```

The result reports the accepted addresses. This flag is unavailable through MCP.

A distribution restored from backup keeps local restored markers that are not part of the backup plaintext. If its recorded authorization expires, or the transfer was not yet signed when the backup was taken, resume refuses to sign because the original device may have paid the transfer with a later nonce. Check the sending address's balance and explorer history named in the error. If the transfer was not paid, replace it deliberately from a terminal:

```sh
vapi accounts distribute --resume mv_0123456789abcdef --replace-expired-restored
```

This flag is unavailable through MCP.

## Cancel a movement that cannot resume

Use the terminal-only cancel command when an address change or another permanent conflict prevents resume:

```sh
vapi accounts distribute --cancel mv_0123456789abcdef
```

Cancel never signs or relays a transfer. It checks every non-sent leg before changing the movement. A journaled sent receipt or settled on-chain nonce becomes `sent` instead of `cancelled`.

An unsigned `planned` or `failed` leg can be cancelled. A signed non-restored leg can be cancelled only after the chain proves its authorization expired. The command refuses the entire movement while a non-restored leg is unknown or may still settle.

Without an override, cancel applies a stricter rule to every restored leg. It marks a restored leg `sent` only when the journal contains a sent receipt or an on-chain check proves its saved nonce settled. Otherwise it refuses the whole movement without changing the movement or spend ledger.

Review the sending account's balance and explorer history before abandoning a restored leg. Then run the terminal-only override:

```sh
vapi accounts distribute --cancel mv_0123456789abcdef --replace-expired-restored
```

The override cancels restored legs without signed journal evidence. A signed restored leg still needs an on-chain check. A settled nonce becomes `sent`, an expired nonce becomes `cancelled`, and a pending nonce or failed check refuses the whole cancellation. The command signs nothing. MCP cannot invoke cancel or set the override.

Cancellation releases the expired authorization's daily-cap reservation. It prints a balance command for each sender. Check those balances before starting another movement. Cancelled legs no longer block distributions, ceiling sweeps, rename, or removal.

## Continue an unknown transfer

An interrupted relay can leave the outcome unknown: a timeout, a lost connection, a `409 in_progress`, or a `503` from the relay, which vAPI answers when it cannot yet tell whether the transfer landed. The spend stays reserved because the authorization may already be in progress. Do not start another transfer for the same intent.

An outcome is also reported as unknown when the relay rejected the transfer but the rejection could not be saved to the receipts ledger. The spend stays reserved. Resume with the same nonce: the transfer is then sent, or its rejection is saved and the reservation is freed. If the ledger still cannot be written, the outcome stays unknown and you can resume again.

The local receipts ledger keeps the signed authorization needed to continue. Run the same command with the nonce printed by the first attempt. `--resume` sends that authorization again without signing another one.

```sh
vapi send 2 --from research --to writer --resume 0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
```

## Send from MCP

The `accounts.send` tool accepts `from`, `to`, `amountUsd`, and an optional `network` of `base` or `arc`. It always applies per-call and per-day caps. An unknown result tells the user to continue with `vapi send --resume` in a terminal.

## Movements and account changes

Without `--to`, distribute selects every other linked, active account on this device. It splits whole cents in account order and puts remainder cents in the first account. The sender's balance, largest-leg per-call cap, and remaining per-day cap are checked before the first signature. Each leg is signed and relayed in order.

A movement file records every leg, nonce, sender address and recipient address before signing. If the process stops, the next distribution refuses to start and prints the exact `vapi accounts distribute --resume <movement-id>` command. Resume reuses each recorded authorization and skips legs already sent. A failed leg remains open when it is retryable or its transfer journal proves that an authorization was signed. Every restored leg remains open until it is `sent` or `cancelled`, including a non-retryable failure without a receipt. Resume refuses when either saved account name now resolves to another address.

Remove refuses every account named by an unfinished movement, including a sender whose own leg is sent. Rename applies the same check to the old and new names. Retryable failures, signed failed legs, and every restored nonterminal leg count as open. A local unsigned non-retryable failure and a cancelled leg are terminal. Dissolve the named swarm, resume the movement, or cancel its terminal legs before reusing an account name.

A local movement from 0.7.0 may lack saved addresses. Resume takes immutable addresses from a matching signed transfer journal. Without that evidence, it prints the current address for each name and signs nothing. After checking both addresses, use `--bind-legacy-addresses` in a terminal to record them and continue. The result reports the addresses that the terminal accepted. MCP cannot set this flag.

A restored transfer that is not proven sent, expired or never signed at backup time, is not signed automatically because the source device may have paid it with a later nonce. The error tells you how to check. After confirming it was not paid, `--replace-expired-restored` permits a deliberate terminal-only replacement; MCP cannot set this flag.

Use `vapi accounts distribute --cancel <movement-id>` when a movement cannot resume and you want to abandon its unsent legs. Cancel signs nothing. It reconciles journaled or on-chain sent legs, cancels unsigned local legs, and cancels signed local legs only after on-chain expiry. An unknown or still-valid authorization refuses the whole command.

A restored leg requires extra review. Check its sender balance and explorer history, then add `--replace-expired-restored` to the cancel command. The override cancels an unjournaled restored leg or a signed restored leg whose nonce is proven expired. A pending nonce or failed chain check refuses the whole cancellation without changing the movement or spend ledger. The result prints the sender balance commands to run before another movement. MCP cannot cancel a movement or set the override.

## Open movements after restore

A restored `planned` leg with a matching transfer receipt becomes `unknown`. If the leg was signed, resume replays that authorization with the same nonce and never signs it again.

A restored `planned` leg without a signed receipt remains `planned`. Resume stops for review before deriving current address bindings or signing.

Every restored leg stays open until it becomes `sent` or `cancelled`. This includes a non-retryable failed leg whose receipt missed the backup snapshot. The open movement blocks another distribution, account rename, account removal, and automatic sweep for its sender.

If a restored authorization expires, or a restored transfer was not yet signed when the backup was taken, resume stops without signing. The error names the sending address and explorer so you can check whether the original device paid the transfer with a later nonce. If it did not, replace the expired authorization deliberately from a terminal:

```sh
vapi accounts distribute --resume <id> --replace-expired-restored
```

The replacement flag is unavailable through MCP. After review, the terminal command derives both current addresses and records them before it signs.

The separate `--bind-legacy-addresses` flag applies only to local pre-0.8 movement files that lack address evidence. It does not replace restored-leg review, and MCP cannot set it.

The CLI prints this line for each restored open movement:

```text
Unfinished movement <id> from <account>: vapi accounts distribute --resume <id>
```

Run the command from that line:

```sh
vapi accounts distribute --resume <id>
```

If the movement cannot resume, inspect every sending account's balance and explorer history before using terminal-only cancellation:

```sh
vapi accounts distribute --cancel <id>
```

Cancel signs nothing. Without an override, it marks a restored leg `sent` only when the journal contains a sent receipt or an on-chain check proves its saved nonce settled. Any other restored leg makes the whole cancellation fail without changing the movement or spend ledger.

After reviewing every sending account's balance and explorer history, you can abandon unproven restored legs from a terminal:

```sh
vapi accounts distribute --cancel <id> --replace-expired-restored
```

The override cancels restored legs without signed journal evidence. A signed restored leg still needs an on-chain check. A settled nonce becomes `sent`, an expired nonce becomes `cancelled`, and a pending nonce or failed check refuses the whole cancellation. Non-restored legs retain their normal checks. A cancelled leg stays terminal through later version 2 backup and restore operations. MCP cannot cancel a movement or set the override.
