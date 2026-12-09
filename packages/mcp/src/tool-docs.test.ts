import { readFile } from "node:fs/promises";

import { getDefaultConfig } from "@vapi-network/core";
import { describe, expect, it } from "vitest";
import { type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

import { createVapiServer } from "./server.js";

/**
 * A tool an agent can call but the MCP guide never names is a tool nobody knows
 * how to ask for. Registration is the source of truth; docs/mcp.md follows it.
 */

const PRIVATE_KEY = "0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef" as Hex;

/** The MCP guide, which the repository README links as the tool list. */
const guide = await readFile(new URL("../../../docs/mcp.md", import.meta.url), "utf8");

async function registeredToolNames(experimental: boolean): Promise<string[]> {
  const server = createVapiServer({
    experimental,
    account: privateKeyToAccount(PRIVATE_KEY),
    config: getDefaultConfig(),
    fetchImpl: () => Promise.reject(new Error("The documentation test makes no network call.")),
  });
  const { tools } = await server.listTools();
  await server.close();
  return tools.map((tool) => tool.name);
}

it("documents the MCP server environment requirement for file-backed vaults", () => {
  const setup = guide.split("### ")[0]!;
  expect(setup).toMatch(/Android.*Termux/u);
  expect(setup).toMatch(/Linux without a working keyring/u);
  expect(setup).toMatch(
    /`VAPI_VAULT_PASSWORD` in the MCP server's own environment,\s+even when the vault is unprotected or already unlocked/u,
  );
});

describe("every registered MCP tool is documented", () => {
  it("names each tool in docs/mcp.md", async () => {
    const undocumented = (await registeredToolNames(true)).filter(
      (name) => !guide.includes(`\`${name}\``),
    );

    expect(undocumented).toEqual([]);
  });

  it("lists each deprecated alias under a Deprecated heading", async () => {
    const aliases = (await registeredToolNames(true)).filter((name) => !name.includes("."));
    const deprecated = guide.slice(guide.indexOf("#### Deprecated tool aliases"));

    expect(aliases).not.toEqual([]);
    for (const alias of aliases) expect(deprecated).toContain(`\`${alias}\``);
  });

  it("lists exactly the experimental-only tools under the Experimental tools heading", async () => {
    const product = new Set(await registeredToolNames(false));
    const experimentalOnly = (await registeredToolNames(true)).filter((name) => !product.has(name));
    const heading = "#### Experimental tools\n";
    const start = guide.indexOf(heading);
    expect(start).toBeGreaterThan(-1);
    const body = guide.slice(start + heading.length);
    const end = body.search(/^#{1,4} /mu);
    const section = end === -1 ? body : body.slice(0, end);
    const tableRows = [...section.matchAll(/^\| `([^`]+)`/gmu)].map((match) => match[1]);

    expect(experimentalOnly).not.toEqual([]);
    expect(tableRows.sort()).toEqual(experimentalOnly.sort());
  });
});
