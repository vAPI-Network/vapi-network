import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { ESLint } from "eslint";

import { CORE_REEXPORT_BARRELS } from "../eslint.config.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const eslint = new ESLint({ cwd: root });

async function ruleIds(filePath, code) {
  const [result] = await eslint.lintText(code, { filePath });
  return result.messages.map((message) => message.ruleId);
}

const EXPERIMENTAL_IMPORT = 'import { listSwarms } from "../experimental/swarm.js";\n';

const restricted = [
  ["packages/core/src/pay/x.ts", EXPERIMENTAL_IMPORT, "no-restricted-imports"],
  ["packages/core/src/wallet/x.ts", EXPERIMENTAL_IMPORT, "no-restricted-imports"],
  ["packages/core/src/account/x.ts", EXPERIMENTAL_IMPORT, "no-restricted-imports"],
  ["packages/core/src/call/x.ts", EXPERIMENTAL_IMPORT, "no-restricted-imports"],
  ["packages/core/src/router/x.ts", EXPERIMENTAL_IMPORT, "no-restricted-imports"],
  ["packages/core/src/tasks/x.ts", EXPERIMENTAL_IMPORT, "no-restricted-imports"],
  ["packages/core/src/tasks/fixtures/x.ts", EXPERIMENTAL_IMPORT, "no-restricted-imports"],
  [
    "packages/core/src/x.ts",
    'import { agentGuard } from "./experimental/agent-guard.js";\n',
    "no-restricted-imports",
  ],
  [
    "packages/core/src/pay/x.ts",
    'import { swarmParentResolver } from "../../core/src/experimental/swarm.js";\n',
    "no-restricted-imports",
  ],
  [
    "packages/core/src/pay/x.ts",
    'export * from "../experimental/swarm.js";\n',
    "no-restricted-imports",
  ],
  [
    "packages/core/src/pay/x.ts",
    'export const load = () => import("../experimental/swarm.js");\n',
    "no-restricted-syntax",
  ],
  [
    "packages/core/src/pay/x.ts",
    "export const load = () => import(`../experimental/swarm.js`);\n",
    "no-restricted-syntax",
  ],
  [
    "packages/core/src/pay/x.ts",
    "export const load = (name) => import(`../experimental/${name}.js`);\n",
    "no-restricted-syntax",
  ],
  ["packages/cli/src/commands/task/x.ts", EXPERIMENTAL_IMPORT, "no-restricted-imports"],
  [
    "packages/cli/src/commands/wallet/x.ts",
    'import type { AgentEvent } from "../experimental/index.js";\n',
    "no-restricted-imports",
  ],
  [
    "packages/cli/src/commands/status/x.ts",
    'export const load = () => import("../experimental/swarm.js");\n',
    "no-restricted-syntax",
  ],
  [
    "packages/cli/src/cli-context.ts",
    'import type { AgentEvent } from "./commands/experimental/agent.js";\n',
    "no-restricted-imports",
  ],
  [
    "packages/cli/src/cli-context.ts",
    'export type X = typeof import("./commands/experimental/agent.js").agentCommand;\n',
    "no-restricted-syntax",
  ],
  [
    "packages/core/src/pay/x.ts",
    'export type X = import("../experimental/swarm.js").SwarmFile;\n',
    "no-restricted-syntax",
  ],
  [
    "packages/cli/src/registry.ts",
    'export * from "./commands/experimental/index.js";\n',
    "no-restricted-imports",
  ],
  [
    "packages/mcp/src/tools/x.ts",
    'import { exportVaultPhrase } from "@vapi-network/core/secrets";\n',
    "no-restricted-imports",
  ],
  [
    "packages/mcp/src/tools/call/x.ts",
    'import { experimentalActions } from "../experimental/index.js";\n',
    "no-restricted-imports",
  ],
  [
    "packages/mcp/src/actions/x.ts",
    'import type { SwarmPort } from "../tools/experimental/context.js";\n',
    "no-restricted-imports",
  ],
  [
    "packages/mcp/src/tools/wallet/x.ts",
    'export const load = () => import("../experimental/register.js");\n',
    "no-restricted-syntax",
  ],
  [
    "packages/mcp/src/tools/call/x.ts",
    'import { readApiKey } from "@vapi-network/core/api-key";\n',
    "no-restricted-imports",
  ],
  [
    "packages/mcp/src/tools/call/x.ts",
    'import { exportVaultPhrase } from "../../../../core/src/wallet/secrets.js";\n',
    "no-restricted-imports",
  ],
  [
    "packages/mcp/src/tools/experimental/x.ts",
    'import { exportVaultPhrase } from "@vapi-network/core/secrets";\n',
    "no-restricted-imports",
  ],
  [
    "packages/mcp/src/tools/experimental/x.ts",
    'import { createBackup } from "@vapi-network/core/backup";\n',
    "no-restricted-imports",
  ],
  [
    "packages/mcp/src/server.ts",
    'import { exportVaultPhrase } from "@vapi-network/core/secrets";\n',
    "no-restricted-imports",
  ],
  [
    "packages/mcp/src/index.ts",
    'import { readApiKey } from "@vapi-network/core/api-key";\n',
    "no-restricted-imports",
  ],
  [
    "packages/mcp/src/tools/call/x.test.ts",
    'import { exportVaultPhrase } from "@vapi-network/core/secrets";\n',
    "no-restricted-imports",
  ],
];

for (const [filePath, code, ruleId] of restricted) {
  test(`${filePath} reports ${ruleId} for ${code.trim()}`, async () => {
    assert.ok((await ruleIds(filePath, code)).includes(ruleId));
  });
}

const allowed = [
  ["packages/core/src/experimental/x.ts", EXPERIMENTAL_IMPORT],
  ["packages/core/src/experimental/x.ts", 'import { listSwarms } from "./swarm.js";\n'],
  ["packages/core/src/pay/x.test.ts", EXPERIMENTAL_IMPORT],
  ["packages/core/src/pay/x.ts", 'import { flag } from "./experimental-flags.js";\n'],
  ["packages/cli/src/cli.ts", 'import { swarmCommand } from "./commands/experimental/index.js";\n'],
  [
    "packages/cli/src/index.ts",
    'export { resolveRuntime } from "./commands/experimental/index.js";\n',
  ],
  ["packages/cli/src/commands/experimental/x.ts", 'import { listSwarms } from "./swarm.js";\n'],
  [
    "packages/cli/src/commands/experimental/x.ts",
    'import { taskCommand } from "../task/index.js";\n',
  ],
  ["packages/cli/src/commands/task/x.test.ts", EXPERIMENTAL_IMPORT],
  [
    "packages/mcp/src/server.ts",
    'import { registerExperimentalTools } from "./tools/experimental/index.js";\n',
  ],
  ["packages/mcp/src/index.ts", 'export { findAction } from "./tools/experimental/index.js";\n'],
  [
    "packages/mcp/src/tools/experimental/x.ts",
    'import { actions } from "../../actions/register.js";\n',
  ],
  [
    "packages/mcp/src/tools/call/x.test.ts",
    'import { swarmActions } from "../experimental/swarm.js";\n',
  ],
];

for (const [filePath, code] of allowed) {
  test(`${filePath} may contain ${code.trim()}`, async () => {
    const ids = await ruleIds(filePath, code);
    assert.ok(!ids.includes("no-restricted-imports"), ids.join(", "));
    assert.ok(!ids.includes("no-restricted-syntax"), ids.join(", "));
  });
}

const EXPORT_FROM =
  /export\s+(?:type\s+)?(?:\*(?:\s+as\s+\w+)?|\{[^}]*\})\s+from\s+["'][^"']+["'];?/g;

for (const barrel of CORE_REEXPORT_BARRELS) {
  test(`${barrel} reaches experimental/ only through export-from`, async () => {
    const rest = (await readFile(new URL(`../${barrel}`, import.meta.url), "utf8")).replace(
      EXPORT_FROM,
      "",
    );
    const ids = await ruleIds("packages/core/src/pay/barrel-probe.ts", rest);
    assert.ok(!ids.includes("no-restricted-imports"), ids.join(", "));
    assert.ok(!ids.includes("no-restricted-syntax"), ids.join(", "));
  });
}
