// Runs against the built packages: `pnpm build` first.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { WalletStore } from "../packages/core/dist/index.js";
import { buyRouterBalance, RouterClientError } from "../packages/core/dist/router-client.js";

// The CLI and MCP open the wallet store through the main entry and buy Router
// balance through `router-client`. An error class created in one entry must
// still be recognised by code in the other.
test("a held Router purchase lock reads as refill_pending across core entries", async () => {
  const home = await mkdtemp(join(tmpdir(), "vapi-dist-entries-"));
  let release;
  let locked;
  const isLocked = new Promise((resolve) => (locked = resolve));
  const wallets = await WalletStore.open(home);
  const held = wallets.withRouterPurchaseLock("main", async () => {
    locked();
    await new Promise((resolve) => (release = resolve));
  });
  try {
    await isLocked;
    await assert.rejects(buyRouterBalance({ wallets, wallet: "main" }, 5), (error) => {
      assert.ok(error instanceof RouterClientError, `${error?.name}: ${error?.message}`);
      assert.equal(error.code, "refill_pending");
      return true;
    });
  } finally {
    release?.();
    await held;
    await rm(home, { recursive: true });
  }
});
