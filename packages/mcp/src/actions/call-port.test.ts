import { getDefaultConfig, type VapiPaymentAccount } from "@vapi-network/core";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { CallToolResult } from "../tools/call/call.js";

vi.mock("../tools/call/call.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../tools/call/call.js")>()),
  callService: vi.fn(),
}));

const { callService } = await import("../tools/call/call.js");
const { callToolResultSchema, createCallPort, payWithLinkCheck } = await import("./call.js");

const NOT_LINKED =
  "This agent is no longer linked to your vAPI account; Earn is not counting these Calls. Run `vapi login` to relink.";

const paid: CallToolResult = {
  status: 200,
  body: { ok: true },
  payment: {
    network: "eip155:8453",
    amountAtomic: "1000",
    amountUsd: "0.001",
    asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    payTo: "0x2222222222222222222222222222222222222222",
    settlement: null,
    proof: null,
  },
};

function port(linkCheck?: () => Promise<string | undefined>) {
  return createCallPort({
    config: getDefaultConfig(),
    resolvePayment: async () => ({
      account: {} as VapiPaymentAccount,
      wallet: "main",
      ledgerPath: "/unused/ledger",
      receiptsPath: "/unused/receipts",
      ...(linkCheck === undefined ? {} : { linkCheck }),
    }),
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.mocked(callService).mockReset();
});

describe("paid Calls from an agent that is no longer linked", () => {
  it("warn on the result, checked alongside the payment", async () => {
    let checkStartedBeforePayment = false;
    let checked = false;
    vi.mocked(callService).mockImplementation(async () => {
      checkStartedBeforePayment = checked;
      return paid;
    });

    const result = await port(async () => {
      checked = true;
      return NOT_LINKED;
    }).pay({ url: "https://service.example/paid" });

    expect(checkStartedBeforePayment).toBe(true);
    expect(result.warnings).toEqual([{ code: "agent_not_linked", message: NOT_LINKED }]);
    expect(callToolResultSchema.parse({ ...result, hints: [] }).warnings).toEqual(result.warnings);
  });

  it("do not wait long for a slow check: the payment result comes back without a warning", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.mocked(callService).mockResolvedValue(paid);

    const pending = port(() => new Promise<string | undefined>(() => undefined)).pay({
      url: "https://service.example/paid",
    });
    await vi.advanceTimersByTimeAsync(2_000);
    const result = await pending;

    expect(result).toMatchObject({ status: 200, payment: paid.payment });
    expect(result).not.toHaveProperty("warnings");
  });

  it("say nothing on a Call that did not pay or while the agent is linked", async () => {
    vi.mocked(callService).mockResolvedValue({ ...paid, status: 402, payment: null });
    await expect(
      port(async () => NOT_LINKED).pay({ url: "https://service.example/paid" }),
    ).resolves.not.toHaveProperty("warnings");

    vi.mocked(callService).mockResolvedValue(paid);
    await expect(
      port(async () => undefined).pay({ url: "https://service.example/paid" }),
    ).resolves.not.toHaveProperty("warnings");
  });

  it("never turn a failed check into a failed payment", async () => {
    vi.mocked(callService).mockResolvedValue(paid);
    await expect(
      port(async () => {
        throw new Error("secret store unavailable");
      }).pay({ url: "https://service.example/paid" }),
    ).resolves.toMatchObject({ status: 200 });
  });

  it("still pay when the check throws before it returns a promise", async () => {
    vi.mocked(callService).mockResolvedValue(paid);
    const result = await payWithLinkCheck(
      async () => await callService({} as Parameters<typeof callService>[0]),
      () => {
        throw new Error("secret store unavailable");
      },
    );
    expect(result).toMatchObject({ status: 200 });
    expect(callService).toHaveBeenCalledOnce();
  });
});
