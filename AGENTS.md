# Repository guide

This repository publishes one user-facing distribution, `vapi-network`, and
four scoped building blocks. Keep the implementation small, testable, and
non-custodial.

## Layout

- `packages/core`: protocol primitives and shared types, one folder per concern
  under `src/`:
  - `wallet/`: device vault, keystore, OS secret store, accounts, backups
  - `account/`: agent link, sign-in (SIWX), registry API key, account add
  - `pay/`: x402 payments, networks, spend policy, network guard, receipts,
    transfers and movements
  - `call/`: discovery merge, searches, Call contracts, listing fees, stats
  - `router/`: Router client
  - `tasks/`: Tasks client, V2 chain and jury SDK
  - `experimental/`: agent profiles and runs, swarms, allocation, sweeps
  - `src/` root: shared infrastructure (config, atomic files, audit log,
    docs, status, support report) and the `index.ts` entry point
- `packages/sources`: discovery-source adapters
- `packages/mcp`: stdio MCP server and tool registration, one folder per
  product under `src/tools/` (`wallet`, `call`, `router`, `tasks`, `docs`,
  `experimental`)
- `packages/cli`: command parsing in `src/cli.ts` and one folder per command
  under `src/commands/`: `setup`, `login`, `status`, `fund`, `call`, `router`,
  `stake`, `task`, `wallet`, `code`, `mcp`, `docs`, `report` and
  `experimental` (agents, swarms, send, sweep)
- `packages/vapi-network`: bundled public distribution and `vapi` binary
- `examples`: one SDK file per product (`wallet.ts`, `call.ts`, `router.ts`),
  the Tasks starter kit in `tasks/`, and `experimental/`; the `.ts` files are
  type-checked by `pnpm typecheck` through `examples/tsconfig.json`
- `docs`: user guides; `docs/experimental/` for experimental features and
  `docs/contributing/` for maintainer notes (releasing, style, cloud
  workspaces, backup format, ops records)
- `scripts`: repository-wide staged publishing, tarball verification, copy lint
  and the markdown link check

Dependencies point inward: `core` has no workspace dependency; `sources`
depends on core; interface packages may depend on core and sources. Do not make
core aware of the CLI, MCP protocol, or a specific registry.

## Commands

Use Node.js 22 and pnpm 10.

```sh
pnpm install
pnpm format:check
pnpm lint
pnpm lint:copy
pnpm lint:links
pnpm typecheck
pnpm test
pnpm build
pnpm pack:check
```

Run the full relevant checks before handing work off. Tests must be deterministic
and must not require a funded wallet or a live network. Prefer injected clocks,
randomness, filesystem roots, and `fetch` implementations.

## Cloud workspaces

Run `bash scripts/cloud-preflight.sh` first; report failed checks and optional unset inputs without mocking credentials.
Cloud `BASH_ENV` loads `scripts/cloud-env.sh` in non-interactive Bash once per process tree to map only `VAPI_NETWORK_<NAME>` to `<NAME>`; plain owned names are ignored. Every interactive cloud terminal must `source scripts/cloud-env.sh` from the workspace root; existing shells also need an explicit source.
See [cloud setup](docs/contributing/cloud-workspaces.md) for checks and optional credentials; never deploy or touch production from cloud.

## Invariants

- The project is non-custodial. Private keys and passphrases never leave the
  machine, including experimental runtimes. No command exports a key to a remote
  sandbox. Never introduce a payment proxy or server-side signer into the default
  flow.
- Apply spend policy before signing. A failed policy check must not mutate spend
  state or create a payment authorization. Ceiling, swarm and movement sweeps
  skip spend caps only because `transferBetweenAccounts` locks a sweep to the
  sending account's locally linked owner or to a sweep parent in the same
  vault, so any change that loosens this lock must restore the caps.
- No telemetry leaves the machine by default. Any future exporter requires an
  explicit user opt-in and must never include secrets.
- The configuration home is `~/.vapi/`, overridable with `VAPI_HOME`. Its stable
  entries are `config.json`, `vault.json`, `wallets.json`, `wallets/<name>.json`,
  `wallets.migrated/`, `wallets/.trash/`, `audit.log`, `receipts.jsonl`,
  `searches.jsonl`, and `spend-ledger.json`; `keystore.json` is retired by the
  0.6 migration.
- Agent credential locks and sealed `agent-pending/` recovery files live in the
  store's lock directory. OS stores share `~/.vapi/locks/` across homes.
  Refresh, login and logout fail before sending requests or changing local state
  if the directory cannot be created. The encrypted file store uses its own directory.
- The registry API key is a secret and lives behind `@vapi-network/core/api-key`,
  its own package entry point, exactly as recovery phrases and private keys live
  behind `@vapi-network/core/secrets`. `packages/mcp` is lint-forbidden to import
  either. It is read from `VAPI_API_KEY`, then the OS secret store, then the
  `apiKey` field of `config.json`; the config schema drops that field so the
  parsed config an MCP session holds can never carry it, and `writeConfigFile`
  preserves it across a rewrite. Publishing to the Call registry is a human act:
  no MCP tool creates, activates or retires a Call registry listing. Tasks
  service offers are outside that rule: they run on the account's own Tasks
  sign-in token, not the registry API key, so MCP tools may publish them.
- Migration from `~/.vapi/agent-cash/` copies files, never deletes the old
  directory, never overwrites new state, and prints a notice.
- Receipts are an append-only JSONL ledger. Spend accounting uses
  `spend-ledger.json`; keep crash-safe writes and concurrent access in mind.
- Discovery de-duplicates on normalized resource URL without discarding
  provenance.
- MCP tools use product namespaces. Deprecated aliases must identify themselves
  with a one-line deprecation notice and may not silently diverge in behavior.
  Every registered tool name is named in `docs/mcp.md`; `tool-docs.test.ts`
  enforces it. `help-alignment.test.ts` keeps the CLI help and its commands
  aligned, and `docs/cli.md` is the command reference.
- Protect every outbound service request with the network guard. Treat redirects
  and resolved IP addresses as new destinations that need validation.
- Published package versions move together. Every `package.json` carries the
  same version, and `EXPECTED_VERSION` in `scripts/pack-check.mjs`,
  `CLI_VERSION` in `packages/cli/src/version.ts` and `VAPI_CLIENT_VERSION` in
  `packages/core/src/support-report.ts` pin it as well; bump them together.
  Every package's `publish:npm` goes to the `latest` npm tag, and
  every package's `publish:npm:next` goes to `next`. Access is always public.
- Every published tarball has zero runtime dependencies. All runtime code is
  bundled with esbuild; builds must fail if non-Node external imports leak into
  `dist`, or if a module is bundled into more than one output (entries share
  chunks, so classes keep one identity across entry points). Staging bundles
  the type declarations of `vapi-network` as well, with `viem` left as an import;
  `pnpm pack:smoke` type-checks them in an empty project.
- Do not commit generated `dist/`, `publish/`, coverage, or tarball artifacts.
- Preserve the Apache-2.0 license and provenance comments on extracted contract
  schemas.

## Package and API work

TypeScript is strict ESM. Use explicit `.js` extensions for relative imports
that survive in emitted JavaScript. Prefer small public surfaces and keep
network, filesystem, and time dependencies injectable where behavior needs a
unit test.

`Source`, `Signer`, `Policy`, `Receipt`, and `Listing` are core contracts.
Source adapters tolerate incomplete third-party data at their boundary and
return normalized listings; callers should not need source-specific branches.

CLI commands support `--json`, including errors, and return documented exit
codes. Machine-readable output goes to stdout; human diagnostics and migration
or deprecation notices go to stderr when they must not corrupt JSON.

## Publishing

`pnpm pack:check` first builds the whole workspace, then
`scripts/prepare-publish.mjs` stages every non-private `packages/*` package into
its own `publish/` directory. npm reads `package.json` before lifecycle hooks,
so maintainers publish only these staged directories. `packages/vapi-network` has no
README of its own: staging copies the root one with its links pointed at GitHub.

Package manifests must list literal top-level paths in `files`; the staging
script intentionally rejects globs. The staged manifest removes scripts and all
dependency sections, and the verifier scans every staged file for `workspace:`
before asking npm for a dry-run tarball report. Never weaken these checks to
make a release pass.

Release publishing is manual and must use `--access public` with an explicit
tag: `publish:npm` sends every package — the `vapi-network` distribution and the
four scoped packages — to `latest`, and `publish:npm:next` puts the same package
on `next` instead. The manual GitHub workflow verifies artifacts and prints
commands; it has no npm authentication and performs no publish.
