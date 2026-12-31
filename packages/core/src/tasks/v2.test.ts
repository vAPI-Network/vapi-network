import { describe, expect, it } from "vitest";
import { prepareTaskPost, parseTaskMilestone, parseTaskProof } from "./post-options.js";
import { agentProfileSchema } from "../wallet/agent-profiles.js";
import { taskEventLine, taskEventState } from "./operation-support.js";
import { v2Events } from "./fixtures/tasks-v2.js";
const now = new Date("2026-10-08T12:00:00.000Z");

describe("Tasks v2 post terms", () => {
  const simple = { amountUsd: "1.234567", deadline: "24h", deliverable: "  A public report  " };

  it("builds one milestone for the full amount at the exact task deadline", () => {
    const result = prepareTaskPost(simple, now);
    expect(result).toMatchObject({
      amount: 1_234_567n,
      escrowAmount: 1_234_567n,
      deadlineAt: "2026-10-09T12:00:00.000Z",
    });
    expect(result.orderFields).toEqual({
      shape: "task",
      milestones: [
        {
          index: 1,
          amountBaseUnits: "1234567",
          acceptance: "A public report",
          deadlineAt: result.deadlineAt,
        },
      ],
    });
    expect(result.terms).toEqual(result.orderFields);
  });

  it.each([
    [{ deliverable: "   " }, "Give deliverable text that says what you get back."],
    [{ deliverable: "a".repeat(2001) }, "Deliverable text must be 2,000 characters or fewer."],
    [
      { milestones: [parseTaskMilestone("1.234567|A public report|24h", 1, now)] },
      "Use deliverable for a task with one payment, or milestones for several. Not both.",
    ],
    [{ shape: "pool", rewardPerClaim: "1" }, "A pool cannot use deliverable."],
    [{ deadline: "2h" }, "Task deadlines must be at least 3 hours from now"],
  ] satisfies [Partial<Parameters<typeof prepareTaskPost>[0]>, string][])(
    "refuses invalid deliverable terms with %s",
    (options, message) => {
      expect(() => prepareTaskPost({ ...simple, ...options }, now)).toThrow(message);
    },
  );

  it("sends bounty deliverable outside the terms and keeps the legacy submissions wire shape", () => {
    const bounty = prepareTaskPost({ ...simple, shape: "bounty", deadline: "10m" }, now);
    expect(bounty.orderFields).toEqual({ ...bounty.terms, deliverable: "A public report" });
    expect(bounty.terms).not.toHaveProperty("deliverable");
    expect(bounty.terms).not.toHaveProperty("milestones");
    const legacy = prepareTaskPost({ ...simple, intake: "submissions", deadline: "10m" }, now);
    expect(legacy.orderFields).toEqual({ deliverable: "A public report" });
    const proofTask = prepareTaskPost(
      { ...simple, intake: "submissions", proofSpec: [{ preset: "text" }] },
      now,
    );
    expect(proofTask.orderFields).toMatchObject({ shape: "task", milestones: [{ index: 1 }] });
    expect(proofTask.orderFields).not.toHaveProperty("deliverable");
  });
  it("keeps exact milestone amounts and accepts ISO and relative deadlines", () => {
    const milestones = [
      parseTaskMilestone("0.000001|First|3d", 1, now),
      parseTaskMilestone("1.234567|Second|2026-10-15T12:00:00Z", 2, now),
    ];
    const result = prepareTaskPost({ milestones, deadline: "7d" }, now);
    expect(result.amount).toBe(1_234_568n);
    expect(result.terms.milestones).toEqual(milestones);
    expect(milestones[0]!.deadlineAt).toBe("2026-10-11T12:00:00.000Z");
  });
  it("requires the API's three-hour lead for a task and for each of its milestones", () => {
    expect(() =>
      prepareTaskPost(
        {
          deadline: "3d",
          milestones: [
            parseTaskMilestone("1|First|3d", 1, now),
            parseTaskMilestone("1|Second|20m", 2, now),
          ],
        },
        now,
      ),
    ).toThrow("Milestone deadlines must be at least 3 hours from now");
    // The API measures from when the post arrives (MIN_WORK_TIME 1 h + award margin 1 h +
    // funding lead 1 h), so the bare three hours are refused too.
    for (const deadline of ["20m", "2h", "3h", "180m"])
      expect(() => prepareTaskPost({ deadline, amountUsd: "1" }, now), deadline).toThrow(
        "Task deadlines must be at least 3 hours from now when vAPI receives the post, so the task can still be funded and awarded. Use 181m or more.",
      );
    expect(prepareTaskPost({ deadline: "181m", amountUsd: "1" }, now).deadlineAt).toBe(
      new Date(now.getTime() + 181 * 60_000).toISOString(),
    );
    expect(() =>
      prepareTaskPost(
        { deadline: "3d", milestones: [parseTaskMilestone("1|First|2h", 1, now)] },
        now,
      ),
    ).toThrow("Milestone deadlines must be at least 3 hours from now");
    // Bounties, pools and legacy submissions posts keep the ten-minute floor.
    expect(
      prepareTaskPost({ shape: "bounty", deadline: "10m", rewardPerWinner: "1" }, now).terms.shape,
    ).toBe("bounty");
    expect(
      prepareTaskPost({ deadline: "10m", amountUsd: "1", intake: "submissions" }, now).amount,
    ).toBe(1_000_000n);
    // The exception ends where the callers start sending shape terms: the API reads those as a
    // task and asks for the three hours, so the client refuses them before the request.
    const legacy = { deadline: "30m", amountUsd: "1", intake: "submissions" as const };
    for (const withTerms of [
      { proofSpec: [{ preset: "text" as const }] },
      { checkin: "24h" as const },
      { milestones: [parseTaskMilestone("1|First|30m", 1, now)] },
    ])
      expect(
        () => prepareTaskPost({ ...legacy, ...withTerms }, now),
        JSON.stringify(withTerms),
      ).toThrow("deadlines must be at least 3 hours from now when vAPI receives the post");
    expect(() => prepareTaskPost({ ...legacy, shape: "task" }, now)).toThrow(
      "Task deadlines must be at least 3 hours from now",
    );
    expect(
      prepareTaskPost({ ...legacy, deadline: "181m", proofSpec: [{ preset: "text" }] }, now).terms
        .shape,
    ).toBe("task");
  });
  it("uses per-winner market budgets and total escrow amounts", () => {
    const result = prepareTaskPost(
      {
        shape: "bounty",
        deadline: "3d",
        winners: 3,
        rewardPerWinner: "0.000001",
        choiceWindowSeconds: 60,
      },
      now,
    );
    expect(result.amount).toBe(1n);
    expect(result.escrowAmount).toBe(3n);
    expect(result.terms.bounty).toEqual({
      winners: 3,
      rewardPerWinnerBaseUnits: "1",
      deadlineAt: "2026-10-11T12:00:00.000Z",
      choiceWindowSeconds: 60,
    });
  });
  it("defaults pool gate and verifier, and accepts explicit open checks", () => {
    expect(
      prepareTaskPost({ shape: "pool", deadline: "3d", rewardPerClaim: "2", budget: "10" }, now)
        .terms.pool,
    ).toEqual({
      rewardPerClaimBaseUnits: "2000000",
      budgetBaseUnits: "10000000",
      gate: "proven",
      verifier: "poster",
    });
    expect(
      prepareTaskPost(
        {
          shape: "pool",
          deadline: "3d",
          rewardPerClaim: "2",
          budget: "10",
          gate: "open",
          openCheck: "invite",
          verifier: "vapi",
        },
        now,
      ).terms.pool,
    ).toMatchObject({ gate: "open", openCheck: "invite", verifier: "vapi" });
  });
  it("sends a human check only for an explicit pool opt-in", () => {
    const pool = { rewardPerClaimBaseUnits: "1", budgetBaseUnits: "2" };
    const input = { shape: "pool", deadline: "1h", pool } as const;
    expect(prepareTaskPost(input, now).terms.pool).not.toHaveProperty("requireHuman");
    expect(prepareTaskPost({ ...input, requireHuman: false }, now).terms.pool).not.toHaveProperty(
      "requireHuman",
    );
    expect(
      prepareTaskPost({ ...input, pool: { ...pool, requireHuman: true } }, now).terms.pool
        ?.requireHuman,
    ).toBe(true);
    expect(() =>
      prepareTaskPost(
        { ...input, requireHuman: false, pool: { ...pool, requireHuman: true } },
        now,
      ),
    ).toThrow(/Conflicting/);
    expect(() =>
      prepareTaskPost({ amountUsd: "1", deadline: "4h", requireHuman: true }, now),
    ).toThrow(/shape pool/);
  });
  it("accepts the live vAPI ID open check from flags and from pool terms", () => {
    const expected = {
      rewardPerClaimBaseUnits: "10000",
      budgetBaseUnits: "20000",
      gate: "open",
      verifier: "poster",
      openCheck: "vapi-id",
    } as const;
    expect(
      prepareTaskPost(
        {
          shape: "pool",
          deadline: "1h",
          rewardPerClaim: "0.01",
          budget: "0.02",
          gate: "open",
          openCheck: "vapi-id",
        },
        now,
      ).terms.pool,
    ).toEqual(expected);
    expect(
      prepareTaskPost({ shape: "pool", deadline: "1h", pool: expected }, now).terms.pool,
    ).toEqual(expected);
  });
  it.each([
    { amountUsd: "1", milestones: [parseTaskMilestone("2|Done|3d", 1, now)] },
    {
      milestones: Array.from({ length: 6 }, (_, i) => parseTaskMilestone("1|Done|3d", i + 1, now)),
    },
    { shape: "bounty" as const, rewardPerWinner: "1", winners: 51 },
    { shape: "pool" as const, rewardPerClaim: "2", budget: "1" },
    { shape: "pool" as const, rewardPerClaim: "1", budget: "2", gate: "open" as const },
    { amountUsd: "1", rewardPerWinner: "1" },
  ])("rejects incompatible or inconsistent terms %#", (input) => {
    expect(() => prepareTaskPost({ ...input, deadline: "3d" }, now)).toThrow();
  });
  it.each(["link", "file", "x-post:vAPI: Tasks", "onchain-tx", "pr:approved", "text", "media"])(
    "parses proof shorthand %s",
    (text) => {
      expect(parseTaskProof(text).preset).toBe(text.split(":")[0]);
    },
  );
  it.each(["unknown", "file:hello", "text:hello", "link:"])("refuses invalid proof %s", (text) =>
    expect(() => parseTaskProof(text)).toThrow(),
  );
  it("already stores both task policy fields on the vault's agent profile", () => {
    const profile = agentProfileSchema.parse({
      version: 1,
      name: "agent",
      wallet: "main",
      model: "test",
      instructions: "",
      createdAt: now.toISOString(),
      maxPerTaskUsd: 42,
      autoReleaseBelowUsd: 0,
    });
    expect(profile).toMatchObject({ maxPerTaskUsd: 42, autoReleaseBelowUsd: 0 });
  });
  it("recognizes all recorded deck alerts without rewriting their payloads", () => {
    for (const event of v2Events) expect(taskEventState(event)).toBe(event.type.split(".")[1]);
    expect(taskEventLine({ sequence: 4, ...v2Events[3] })).toBe(
      "4: deadline passed, 3 submissions, pick winners",
    );
  });
});
