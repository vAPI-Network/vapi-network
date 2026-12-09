import js from "@eslint/js";
import { createNodeResolver, importX } from "eslint-plugin-import-x";
import tseslint from "typescript-eslint";

const EXPERIMENTAL_IMPORT_MESSAGE =
  "Product code may not depend on experimental/. Move the shared piece inward, or inject it.";

const EXPERIMENTAL_IMPORT_PATTERNS = [
  { regex: "(^|/)experimental(/|$)", message: EXPERIMENTAL_IMPORT_MESSAGE },
];

const EXPERIMENTAL_DYNAMIC_IMPORT_SYNTAX = [
  {
    selector: "ImportExpression[source.value=/(^|\\/)experimental(\\/|$)/]",
    message: EXPERIMENTAL_IMPORT_MESSAGE,
  },
  {
    selector:
      "ImportExpression > TemplateLiteral.source > TemplateElement[value.raw=/(^|\\/)experimental(\\/|$)/]",
    message: EXPERIMENTAL_IMPORT_MESSAGE,
  },
  {
    selector: "TSImportType[source.value=/(^|\\/)experimental(\\/|$)/]",
    message: EXPERIMENTAL_IMPORT_MESSAGE,
  },
];

const CORE_PRODUCT_FILES = [
  "packages/core/src/*.ts",
  "packages/core/src/{wallet,account,pay,call,router,tasks}/**/*.ts",
];

const CLI_PRODUCT_FILES = ["packages/cli/src/*.ts", "packages/cli/src/commands/**/*.ts"];

// The dispatcher and the public barrel are the CLI's two doors into experimental/.
const CLI_EXPERIMENTAL_DOORS = ["packages/cli/src/cli.ts", "packages/cli/src/index.ts"];

// The MCP server is the surface an agent drives, so it may never reach a
// recovery phrase, a private key, a vault backup, or the registry key a
// provider publishes with. See plan 001, "Safety model". There is no
// publish or backup tool on purpose.
const MCP_SECRET_RESTRICTIONS = {
  paths: [
    {
      name: "@vapi-network/core/secrets",
      message:
        "The MCP server must never import a secret-returning function. Secrets stay in the CLI, in front of a person.",
    },
    {
      name: "@vapi-network/core/api-key",
      message:
        "The MCP server must never reach the registry API key. Publishing is a human act, in the CLI.",
    },
    {
      name: "@vapi-network/core/backup",
      message:
        "The MCP server must never reach a vault backup. Backup and restore are human acts, in the CLI and the console.",
    },
    {
      name: "@vapi-network/core/cloud-backup",
      message:
        "The MCP server must never reach a vault backup. Backup and restore are human acts, in the CLI and the console.",
    },
    {
      name: "@vapi-network/core/router-client",
      importNames: ["routerCredentials", "rotateRouterKey"],
      message: "The Router key never reaches MCP.",
    },
  ],
  patterns: [
    {
      group: ["**/core/src/wallet/secrets", "**/core/src/wallet/secrets.js"],
      message:
        "The MCP server must never import a secret-returning function. Secrets stay in the CLI, in front of a person.",
    },
    {
      group: ["**/core/src/account/api-key", "**/core/src/account/api-key.js"],
      message:
        "The MCP server must never reach the registry API key. Publishing is a human act, in the CLI.",
    },
    {
      group: ["**/core/src/wallet/backup", "**/core/src/wallet/backup.js"],
      message:
        "The MCP server must never reach a vault backup. Backup and restore are human acts, in the CLI and the console.",
    },
    {
      group: ["**/core/src/wallet/cloud-backup", "**/core/src/wallet/cloud-backup.js"],
      message:
        "The MCP server must never reach a vault backup. Backup and restore are human acts, in the CLI and the console.",
    },
  ],
};

const MCP_PRODUCT_FILES = ["packages/mcp/src/**/*.ts"];

// The registrar and the public barrel are the MCP server's two doors into tools/experimental/.
const MCP_EXPERIMENTAL_DOORS = ["packages/mcp/src/server.ts", "packages/mcp/src/index.ts"];

// Pure `export ... from` barrels; scripts/lint-direction.test.mjs fails if one imports experimental/.
export const CORE_REEXPORT_BARRELS = [
  "packages/core/src/index.ts",
  "packages/core/src/tasks/index.ts",
  // The `@vapi-network/core/secrets` entry point: member bundles carry a private key.
  "packages/core/src/wallet/secrets.ts",
];

export default tseslint.config(
  {
    ignores: [
      ".context/**",
      "**/coverage/**",
      "**/dist/**",
      "**/node_modules/**",
      "**/publish/**",
      "_import/**",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.strict,
  {
    files: ["**/*.ts"],
    rules: {
      "no-undef": "off",
      "no-unused-vars": "off",
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" },
      ],
      "@typescript-eslint/no-dynamic-delete": "off",
      "@typescript-eslint/no-non-null-assertion": "off",
      "preserve-caught-error": "off",
    },
  },
  {
    files: ["packages/mcp/**/*.ts"],
    rules: {
      "no-restricted-imports": ["error", MCP_SECRET_RESTRICTIONS],
    },
  },
  {
    // Flat config replaces rule options per file, so this block repeats the secret restrictions.
    files: MCP_PRODUCT_FILES,
    ignores: ["**/*.test.ts", "packages/mcp/src/tools/experimental/**", ...MCP_EXPERIMENTAL_DOORS],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: MCP_SECRET_RESTRICTIONS.paths,
          patterns: [...MCP_SECRET_RESTRICTIONS.patterns, ...EXPERIMENTAL_IMPORT_PATTERNS],
        },
      ],
      "no-restricted-syntax": ["error", ...EXPERIMENTAL_DYNAMIC_IMPORT_SYNTAX],
    },
  },
  {
    files: CORE_PRODUCT_FILES,
    ignores: ["**/*.test.ts", ...CORE_REEXPORT_BARRELS],
    rules: {
      "no-restricted-imports": ["error", { patterns: EXPERIMENTAL_IMPORT_PATTERNS }],
      "no-restricted-syntax": ["error", ...EXPERIMENTAL_DYNAMIC_IMPORT_SYNTAX],
    },
  },
  {
    files: CLI_PRODUCT_FILES,
    ignores: [
      "**/*.test.ts",
      "packages/cli/src/commands/experimental/**",
      ...CLI_EXPERIMENTAL_DOORS,
    ],
    rules: {
      "no-restricted-imports": ["error", { patterns: EXPERIMENTAL_IMPORT_PATTERNS }],
      "no-restricted-syntax": ["error", ...EXPERIMENTAL_DYNAMIC_IMPORT_SYNTAX],
    },
  },
  {
    files: ["packages/*/src/**/*.ts"],
    plugins: { "import-x": importX },
    settings: {
      "import-x/extensions": [".ts"],
      "import-x/parsers": { "@typescript-eslint/parser": [".ts"] },
      "import-x/resolver-next": [createNodeResolver({ extensionAlias: { ".js": [".ts", ".js"] } })],
    },
    rules: {
      "import-x/no-cycle": ["error", { ignoreExternal: true, includeTypes: true }],
    },
  },
  {
    files: ["**/*.mjs"],
    rules: {
      "no-undef": "off",
    },
  },
  {
    files: ["**/*.test.ts"],
    rules: {
      "@typescript-eslint/no-non-null-assertion": "off",
    },
  },
);
