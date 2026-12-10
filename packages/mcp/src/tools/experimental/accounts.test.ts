import { afterEach, describe, expect, it, vi } from "vitest";

import {
  API_BASE,
  FakeLinkApi,
  TRANSFER_NONCE,
  TRANSFER_TX_HASH,
  servedVault,
  trustMain,
  removeTemporaryHomes,
} from "../wallet/accounts.fixture.js";

afterEach(async () => {
  vi.restoreAllMocks();
  await removeTemporaryHomes();
});

describe("accounts.send", () => {
  it("returns a structured transfer result and always applies send policy", async () => {
    const fake = new FakeLinkApi();
    const fixture = await servedVault(fake, { nonce: TRANSFER_NONCE });
    const recipient = await fixture.store.create("research", "", {
      spendCaps: { perCallAtomic: "100000", perDayAtomic: "1000000" },
    });
    await trustMain(fixture.store, fixture.secrets, API_BASE);
    fake.transferFrom = fixture.account.address;
    fake.transferSibling = { name: "research", address: recipient.account.address };

    const result = await fixture.server.callTool({
      name: "accounts.send",
      arguments: { from: "main", to: "research", amountUsd: "0.05" },
    });

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toEqual({
      status: "sent",
      from: "main",
      to: recipient.account.address,
      toName: "research",
      toKind: "account",
      amountUsd: "0.05",
      amountAtomic: "50000",
      network: "eip155:8453",
      txHash: TRANSFER_TX_HASH,
      nonce: TRANSFER_NONCE,
      replayed: false,
      message: "Sent 0.05 USDC from main to research.",
    });
    expect(fake.relayRequests).toBe(1);
    await fixture.server.close();
  });

  it("returns a coded cap error before opening a signer or calling the relay", async () => {
    const fake = new FakeLinkApi();
    const fixture = await servedVault(fake, { nonce: TRANSFER_NONCE });
    const recipient = await fixture.store.create("research", "");
    await trustMain(fixture.store, fixture.secrets, API_BASE);
    fake.transferFrom = fixture.account.address;
    fake.transferSibling = { name: "research", address: recipient.account.address };
    const unlock = vi.spyOn(fixture.store, "unlock");

    const result = await fixture.server.callTool({
      name: "accounts.send",
      arguments: { from: "main", to: "research", amountUsd: "1" },
    });

    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]!.text)).toEqual({
      code: "per_call_cap_exceeded",
      message: "The amount exceeds the sending account's per-call cap. No money moved.",
    });
    expect(unlock).not.toHaveBeenCalled();
    expect(fake.relayRequests).toBe(0);
    await fixture.server.close();
  });
});
