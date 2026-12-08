import { afterEach, describe, expect, it, vi } from "vitest";
import { getAddress } from "viem";

import { createTasksClient, TasksClientError, type TasksClient } from "./client.js";
import { v2PoolClaims, V2_TASK_ID } from "./fixtures/tasks-v2.js";
import { poolClaimsTask, waitForPoolClaims } from "./index.js";

const claims = { workOrderId: V2_TASK_ID, claims: [] };
const notIndexed = () => new TasksClientError("http", "Conflict", 409, "pool_not_indexed");

function fixture() {
  let time = 0;
  const poolClaims = vi.fn<NonNullable<TasksClient["poolClaims"]>>();
  const client = createTasksClient({
    baseUrl: "https://tasks.example",
    fetch: async () => {
      throw new Error("Unexpected request.");
    },
  });
  const context = { client: { ...client, poolClaims }, signInHint: "Sign in." };
  const options = {
    orderId: V2_TASK_ID,
    now: () => new Date(time),
    sleep: vi.fn(async (ms: number) => {
      time += ms;
    }),
  };
  return { poolClaims, context, options };
}

afterEach(() => vi.useRealTimers());

describe("waitForPoolClaims", () => {
  it("polls for the default 120 seconds with a three-second interval", async () => {
    const f = fixture();
    f.poolClaims.mockRejectedValue(notIndexed());
    const result = await waitForPoolClaims(f.context, f.options);
    expect(result.wait).toEqual({ reached: false, waitedMs: 120000 });
    expect(f.poolClaims).toHaveBeenCalledTimes(40);
    expect(f.options.sleep.mock.calls).toEqual(Array.from({ length: 40 }, () => [3000]));
  });

  it("returns the claims from the first indexed read", async () => {
    const f = fixture();
    f.poolClaims.mockRejectedValueOnce(notIndexed()).mockResolvedValueOnce(claims);
    const result = await waitForPoolClaims(f.context, f.options);
    expect(result).toMatchObject({ value: claims, wait: { reached: true, waitedMs: 3000 } });
    expect(f.poolClaims).toHaveBeenCalledTimes(2);
  });

  it("allows a successful first read with a 30-day timeout", async () => {
    const f = fixture();
    f.poolClaims.mockImplementation(async (_id, options) => {
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
      options?.signal?.throwIfAborted();
      return claims;
    });
    const result = await waitForPoolClaims(f.context, {
      ...f.options,
      timeoutMs: 30 * 24 * 60 * 60 * 1000,
    });
    expect(result.wait).toEqual({ reached: true, waitedMs: 0 });
    expect(f.poolClaims).toHaveBeenCalledOnce();
  });

  it("stops a permanent read failure without sleeping", async () => {
    const f = fixture();
    f.poolClaims.mockRejectedValue(
      new TasksClientError("http", "Unavailable", 422, "claims_unavailable"),
    );
    const result = await waitForPoolClaims(f.context, f.options);
    expect(result.wait).toEqual({
      reached: false,
      waitedMs: 0,
      error: { code: "claims_unavailable" },
    });
    expect(result.cause).toMatchObject({ code: "claims_unavailable", message: "Unavailable" });
    expect(f.options.sleep).not.toHaveBeenCalled();
  });

  it("reports a coded sleep failure after an unindexed pool read", async () => {
    const f = fixture();
    const cause = { code: "sleep_interrupted" };
    f.poolClaims.mockRejectedValue(notIndexed());
    const advance = f.options.sleep.getMockImplementation()!;
    f.options.sleep.mockImplementation(async (ms) => {
      await advance(ms);
      throw cause;
    });
    const result = await waitForPoolClaims(f.context, f.options);
    expect(result.wait).toEqual({
      reached: false,
      waitedMs: 3000,
      error: { code: "sleep_interrupted" },
    });
    expect(result.cause).toBe(cause);
    expect(f.poolClaims).toHaveBeenCalledOnce();
  });

  it("reports zero elapsed time if the clock fails before polling", async () => {
    const f = fixture();
    const cause = new Error("Clock unavailable.");
    const result = await waitForPoolClaims(f.context, {
      ...f.options,
      now: () => {
        throw cause;
      },
    });
    expect(result.wait).toEqual({ reached: false, waitedMs: 0, error: { code: "wait_failed" } });
    expect(result.cause).toBe(cause);
    expect(f.poolClaims).not.toHaveBeenCalled();
  });

  it("throws the original polling failure for a pool claims read", async () => {
    const f = fixture();
    const cause = new Error("Sleep interrupted.");
    f.poolClaims.mockRejectedValue(notIndexed());
    f.options.sleep.mockRejectedValue(cause);
    await expect(
      poolClaimsTask(f.context, { ...f.options, timeoutMs: 4000, retryWith: "add --wait" }),
    ).rejects.toBe(cause);
  });

  it("aborts an in-flight read at the deadline and does not poll after it", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(0));
    const f = fixture();
    let signal: AbortSignal | undefined;
    f.poolClaims.mockImplementation(async (_id, options) => {
      signal = options!.signal!;
      return await new Promise((_, reject) => {
        signal!.addEventListener("abort", () => reject(signal!.reason), { once: true });
      });
    });
    const waiting = waitForPoolClaims(f.context, {
      ...f.options,
      timeoutMs: 1000,
      now: () => new Date(),
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect((await waiting).wait).toEqual({ reached: false, waitedMs: 1000 });
    expect(signal?.aborted).toBe(true);
    expect(f.poolClaims).toHaveBeenCalledOnce();
    expect(f.options.sleep).not.toHaveBeenCalled();
  });

  it("matches the claimant and case-insensitive transaction hash on its confirmed payout", async () => {
    const f = fixture();
    const source = v2PoolClaims.claims[0];
    const paid = { ...source, proof: [...source.proof], media: [...source.media] };
    f.poolClaims
      .mockRejectedValueOnce(notIndexed())
      .mockResolvedValueOnce({
        ...claims,
        claims: [{ ...paid, claimant: v2PoolClaims.claims[1].claimant }],
      })
      .mockResolvedValueOnce({
        ...claims,
        claims: [{ ...paid, confirmedPayout: { ...paid.confirmedPayout, txHash: "0xdead" } }],
      })
      .mockResolvedValueOnce({
        ...claims,
        claims: [
          {
            ...paid,
            confirmedPayout: {
              ...paid.confirmedPayout,
              txHash: paid.confirmedPayout.txHash.toUpperCase(),
            },
          },
        ],
      });
    const result = await waitForPoolClaims(f.context, {
      ...f.options,
      payout: { claimant: paid.claimant, transactionHash: paid.confirmedPayout.txHash },
    });
    expect(result.wait).toEqual({ reached: true, waitedMs: 9000 });
    expect(f.poolClaims).toHaveBeenCalledTimes(4);
  });

  it("matches a checksummed claimant against the lowercase claim address", async () => {
    const f = fixture();
    const lowercaseClaimant = "0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed";
    const claimant = getAddress(lowercaseClaimant);
    const paid = v2PoolClaims.claims[0];
    expect(claimant).toMatch(/[a-f]/u);
    expect(claimant).toMatch(/[A-F]/u);
    f.poolClaims.mockResolvedValue({
      ...claims,
      claims: [
        {
          ...paid,
          claimant: lowercaseClaimant,
          proof: [...paid.proof],
          media: [...paid.media],
        },
      ],
    });
    const result = await waitForPoolClaims(f.context, { ...f.options, payout: { claimant } });
    expect(result.wait).toEqual({ reached: true, waitedMs: 0 });
    expect(f.poolClaims).toHaveBeenCalledOnce();
  });
});
