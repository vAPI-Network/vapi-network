# Bounty through local MCP

These are the local MCP tool calls for the [bounty steps](./README.md), run with `mcp-call.ts` from the repository root. Replace `poster` and `entrant` with your wallet names and `<id>` with the bounty ID.

Local MCP cannot grant approval. Funding 1 USDC is above the default 0.50 USD threshold, so raise it in your own terminal first:

```sh
vapi accounts caps poster --approve-above 1 --yes
```

## Poster posts and funds

```sh
node --experimental-strip-types examples/tasks/mcp-call.ts tasks.post \
  '{"wallet":"poster","title":"Starter kit bounty","brief":"Post a public link that says hello from the vAPI starter kit. The best two entries win.","shape":"bounty","deliverable":"A public link to a page that says hello from the vAPI starter kit.","winners":2,"rewardPerWinner":"0.5","choiceWindowSeconds":86400,"deadline":"1d","fund":true}'
```

## Entrants submit proof

```sh
node --experimental-strip-types examples/tasks/mcp-call.ts tasks.submit \
  '{"id":"<id>","wallet":"entrant","proofUrls":["https://example.com/entry"]}'
```

When vAPI reports no duration for the bounty, add `"durationSeconds":3600` (10 minutes to 90 days).

## Entrants commit the entry onchain

Use the same wallet while the bounty is open and at least 10 minutes remain. The commitment costs gas and makes the entry eligible for award.

```sh
node --experimental-strip-types examples/tasks/mcp-call.ts tasks.submit \
  '{"id":"<id>","wallet":"entrant","action":"commit"}'
```

## Poster reads the entries

```sh
node --experimental-strip-types examples/tasks/mcp-call.ts tasks.show '{"id":"<id>","wallet":"poster"}'
```

## Poster pays the winners after the deadline

```sh
node --experimental-strip-types examples/tasks/mcp-call.ts tasks.award \
  '{"id":"<id>","wallet":"poster","winners":["0xWinnerOne","0xWinnerTwo"]}'
```

## Poster returns the money when nobody was picked

Run this after the deadline plus the choice window.

```sh
node --experimental-strip-types examples/tasks/mcp-call.ts tasks.cancel \
  '{"id":"<id>","wallet":"poster","scope":"expire"}'
```
