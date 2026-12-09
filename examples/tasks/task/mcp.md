# Task through local MCP

These are the local MCP tool calls for the [task steps](./README.md), run with `mcp-call.ts` from the repository root. Replace `poster` and `worker` with your wallet names, `<id>` with the task ID and `<worker-address>` with the worker's 0x address.

Local MCP cannot grant approval. Funding 1 USDC is above the default 0.50 USD threshold, so raise it in your own terminal first:

```sh
vapi accounts caps poster --approve-above 1 --yes
```

## Poster posts and funds

```sh
node --experimental-strip-types examples/tasks/mcp-call.ts tasks.post \
  '{"wallet":"poster","title":"Starter kit task","brief":"Reply with a link to a public page that says hello from the vAPI starter kit.","shape":"task","amountUsd":"1","deadline":"2d","fund":true}'
```

## Worker sends an offer on the website

This step has no MCP call. The worker signs in on vapinetwork.ai with the worker wallet as its own account, opens the task and sends an offer. A `vapi login` agent link is refused with `provider_owner_wallet_required`.

## Poster asks the worker to sign

This moves no money.

```sh
node --experimental-strip-types examples/tasks/mcp-call.ts tasks.award \
  '{"id":"<id>","wallet":"poster","worker":"<worker-address>","action":"request-consent"}'
```

## Worker signs award consent

```sh
node --experimental-strip-types examples/tasks/mcp-call.ts tasks.sign \
  '{"id":"<id>","wallet":"worker","action":"award-consent"}'
```

## Poster awards while the consent lasts

```sh
node --experimental-strip-types examples/tasks/mcp-call.ts tasks.award \
  '{"id":"<id>","wallet":"poster","worker":"<worker-address>"}'
```

## Worker submits milestone 0

```sh
node --experimental-strip-types examples/tasks/mcp-call.ts tasks.milestone \
  '{"id":"<id>","wallet":"worker","action":"submit","i":0,"proof":[{"preset":"link","value":"https://example.com/delivery"}]}'
```

## Poster approves milestone 0, which pays the worker

```sh
node --experimental-strip-types examples/tasks/mcp-call.ts tasks.milestone \
  '{"id":"<id>","wallet":"poster","action":"approve","i":0}'
```

## Either side checks what is next

```sh
node --experimental-strip-types examples/tasks/mcp-call.ts tasks.pending '{"wallet":"worker"}'
node --experimental-strip-types examples/tasks/mcp-call.ts tasks.show '{"id":"<id>","wallet":"poster"}'
```
