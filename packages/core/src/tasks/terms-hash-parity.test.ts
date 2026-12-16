import { describe, expect, it } from "vitest";

import { acceptedV2TermsHash } from "./v2-plan-guard.js";
import { TRUSTED_TASKS_V2_DEPLOYMENTS } from "./v2-trust.js";
import { declaredTermsFields, taskTermsFields, taskTermsSchema } from "./v2.js";
import type { GetOrderResponse } from "./types.js";

const BASE = TRUSTED_TASKS_V2_DEPLOYMENTS[8453]!;

/**
 * A pool posted on Base mainnet on 2026-12-02 (order 0eb0adc1…). vAPI froze its terms with the
 * declared `share` field, and the pinned pool factory predicts vAPI's funding address
 * 0x96d5Bd72E199feE7F9e198694bf08642C9aEe021 only for this terms hash.
 */
const mainnetPool = {
  workOrder: {
    id: "0eb0adc1-5cf8-4b66-aa8d-21e6f0a90488",
    title: "Pilot test: submit a test username",
    description:
      "Pilot test pool (vAPI team). Claim with your vAPI ID and submit a test username as text. Reward 0.01 USDC per claim, one claim per wallet.",
    clientAddress: "0x39733bd6670b1d0ea1ec081f8b2137663bc2d510",
    terms: {
      shape: "pool",
      proofSpec: { items: [{ preset: "text" }], anyOf: false },
      checkin: "none",
      pool: {
        rewardPerClaimBaseUnits: "10000",
        budgetBaseUnits: "20000",
        gate: "open",
        verifier: "poster",
        openCheck: "vapi-id",
      },
      liveness: { nextDueAt: null, stalledAt: null, cadence: "none", canCancelRemainderAt: null },
      share: { public: false },
    },
    market: {
      budget: { network: "eip155:8453", asset: "USDC", amountBaseUnits: "20000" },
      deadlineAt: "2026-12-02T17:45:54.632Z",
    },
  },
} as unknown as GetOrderResponse;

function withTerms(view: GetOrderResponse, terms: Record<string, unknown>): GetOrderResponse {
  return { ...view, workOrder: { ...view.workOrder, terms } } as unknown as GetOrderResponse;
}

const task = {
  workOrder: {
    ...mainnetPool.workOrder,
    terms: {
      shape: "task",
      checkin: "none",
      milestones: [
        {
          index: 1,
          amountBaseUnits: "1000000",
          acceptance: "Deliver the page",
          deadlineAt: "2026-12-09T12:00:00.000Z",
        },
      ],
    },
    market: {
      budget: { network: "eip155:8453", asset: "USDC", amountBaseUnits: "1000000" },
      deadlineAt: "2026-12-09T12:00:00.000Z",
    },
  },
} as unknown as GetOrderResponse;

describe("terms hash parity with vAPI's declared order terms", () => {
  const serverPoolTerms = {
    shape: "pool",
    checkin: "none",
    proofSpec: { items: [{ preset: "link" }, { preset: "text" }], anyOf: true },
    pool: {
      rewardPerClaimBaseUnits: "1000000",
      budgetBaseUnits: "10000000",
      gate: "proven",
      verifier: "vapi",
    },
  };
  const serverPool = {
    workOrder: {
      ...mainnetPool.workOrder,
      title: "Test pool",
      description: "Provide documented proof.",
      market: {
        budget: { network: "eip155:84532", asset: "USDC", amountBaseUnits: "10000000" },
        deadlineAt: "2027-01-01T00:00:00.000Z",
      },
    },
  } as GetOrderResponse;

  it("preserves the published server fixture hash for a pool without a cutoff", () => {
    expect(acceptedV2TermsHash(withTerms(serverPool, serverPoolTerms), BASE, 0n)).toBe(
      "0xbf8f6ae68fb47f210660fb09a8a310f479be3baddfd7f2f4afcea53677cb37f7",
    );
  });

  it("matches the server pool hash unless the human check is explicitly enabled", () => {
    // The legacy digest must survive omission and explicit false.
    const view = {
      workOrder: { ...serverPool.workOrder, title: "A reward pool", description: "Submit proof" },
    };
    const pool = {
      ...serverPoolTerms.pool,
      gate: "open",
      openCheck: "vapi-id",
      verifier: "poster",
    };
    const digest = (extra: object) =>
      acceptedV2TermsHash(
        withTerms(view, {
          ...serverPoolTerms,
          pool: { ...pool, ...extra },
        }),
        BASE,
        0n,
      );
    const legacy = "0x7ac501d2fed8412c5a4d1d0df7d0c4271bd80d35284cf2750674fd73e41168c4";
    expect(digest({})).toBe(legacy);
    expect(digest({ requireHuman: false })).toBe(legacy);
    expect(digest({ requireHuman: true })).not.toBe(legacy);
    expect(() => digest({ requireHuman: "true" })).toThrow();
  });

  it("matches the canonical server fixture with its top-level claim cutoff", () => {
    const claimsCloseAt = "2026-12-31T00:00:00Z";
    const wire = { ...serverPoolTerms, claimsCloseAt };
    expect(acceptedV2TermsHash(withTerms(serverPool, taskTermsSchema.parse(wire)), BASE, 0n)).toBe(
      "0x4b8c7db23893b8f3fd4486dde879543a66c4da4ac169cb18fce772c77ae94960",
    );
  });

  it.each([
    { ...serverPoolTerms, claimsCloseAt: "2026-12-31T00:00:00.1234Z" },
    { ...serverPoolTerms, claimsCloseAt: "2026-12-31T00:00:00+00:00" },
    { shape: "task", claimsCloseAt: "2026-12-31T00:00:00Z" },
    { shape: "bounty", claimsCloseAt: "2026-12-31T00:00:00Z" },
  ])("rejects invalid declared claim cutoff terms %#", (wire) => {
    expect(taskTermsSchema.safeParse(wire).success).toBe(false);
    expect(() => acceptedV2TermsHash(withTerms(serverPool, wire), BASE, 0n)).toThrow();
  });

  it("hashes a mainnet pool exactly as vAPI froze it, including share", () => {
    expect(acceptedV2TermsHash(mainnetPool, BASE, 0n)).toBe(
      "0x37e5666efa834f366bef6bc7910c3a073a590fb938832f88cf76b5b4a9a54f2c",
    );
  });

  it.each([
    ["share", { share: { public: true } }],
    ["skills", { skills: ["design"] }],
    ["location", { location: { lat: 52.37, lng: 4.9 } }],
  ])("binds the declared %s field into a task's terms hash", (_field, extra) => {
    const terms = task.workOrder.terms as Record<string, unknown>;
    expect(acceptedV2TermsHash(withTerms(task, { ...terms, ...extra }), BASE, 604800n)).not.toBe(
      acceptedV2TermsHash(task, BASE, 604800n),
    );
  });

  it("hashes vAPI's declared fields without offering them as post input", () => {
    for (const field of ["share", "skills", "location"]) {
      expect(Object.keys(declaredTermsFields)).toContain(field);
      expect(Object.keys(taskTermsFields)).not.toContain(field);
    }
  });
});
