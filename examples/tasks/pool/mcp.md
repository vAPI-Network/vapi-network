# Pool through local MCP

These are the local MCP tool calls for the [pool steps](./README.md), run with `mcp-call.ts` from the repository root. Replace `poster` and `claimant` with your wallet names and `<id>` with the pool ID.

On Base mainnet vAPI refuses new pools with `shape_unavailable` for now. The calls after the post work on a pool funded earlier.

## Poster posts and funds

Local MCP cannot grant approval. Funding 1 USDC is above the default 0.50 USD threshold, so raise it in your own terminal first with `vapi accounts caps poster --approve-above 1 --yes`.

```sh
node --experimental-strip-types examples/tasks/mcp-call.ts tasks.post \
  '{"wallet":"poster","title":"Starter kit pool","brief":"Post a public link that says hello from the vAPI starter kit and claim the reward.","shape":"pool","rewardPerClaim":"0.25","budget":"1","gate":"open","verifier":"poster","openCheck":"vapi-id","deadline":"2d","fund":true}'
```

## Claimants submit proof

vAPI checks the pool gate against the owner account and admits one claim per owner account and per payout wallet per pool. It refuses a second claim from the same owner, even through a different agent link. The reward goes to the owner's wallet.

```sh
node --experimental-strip-types examples/tasks/mcp-call.ts tasks.claim \
  '{"id":"<id>","wallet":"claimant","proof":[{"preset":"link","value":"https://example.com/result"}]}'
```

A pool with the `invite` check also needs `"inviteCode":"<code>"`.

## Poster reads the claims

```sh
node --experimental-strip-types examples/tasks/mcp-call.ts tasks.pool-claims '{"id":"<id>","wallet":"poster"}'
```

## Poster pays one claim

Use the claimant address returned by the previous call. Skip any row with a confirmed payout or a closure. If the closure code is `claimant_paid`, the wallet already received its reward.

```sh
node --experimental-strip-types examples/tasks/mcp-call.ts tasks.claim \
  '{"id":"<id>","wallet":"poster","action":"pay","claimant":"0xClaimant"}'
```

## Poster closes the pool

The unused budget goes back to the poster.

```sh
node --experimental-strip-types examples/tasks/mcp-call.ts tasks.cancel \
  '{"id":"<id>","wallet":"poster","scope":"pool"}'
```
