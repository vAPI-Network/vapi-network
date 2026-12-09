/**
 * The pool shape through the SDK: every eligible claimant is paid a fixed reward.
 *
 * Run `pnpm build` once, then from the repository root:
 *   node --experimental-strip-types examples/tasks/pool/sdk.ts <step> [arguments]
 *
 * On Base mainnet vAPI refuses new pools with `shape_unavailable` for now; a pool funded
 * earlier keeps working, so `claims`, `pay` and `close` take an existing pool id.
 * Claiming is a website step on vapinetwork.ai; see README.md.
 * POSTER_ACCOUNT names the poster's local wallet, which is also the pool's verifier.
 */
import { POOL_OPEN_CHECKS, poolClaimsTask, taskV2ActionSchema } from "@vapi-network/core/tasks";

import { account, arg, openTasks, postAndFund, report } from "../context.ts";

const USAGE = `Steps, in order:
  post                     poster     posts and funds the pool (REWARD per claim, BUDGET; default 0.25 and 1 USDC)
  (website)                claimants  claim with proof on vapinetwork.ai
  claims <id>              poster     lists the claims and their payouts
  pay <id> <claimant>      poster     pays one claim
  close <id>               poster     closes the pool and returns the unused budget`;

const step = process.argv[2];

switch (step) {
  case "post": {
    // Check GATE and OPEN_CHECK before anything is posted: a typo must not fall back to a
    // wider gate than the poster asked for.
    const gate = process.env.GATE || "open";
    if (gate !== "open" && gate !== "proven")
      throw new Error(`GATE must be open or proven, not ${gate}.`);
    const openCheck = process.env.OPEN_CHECK || (gate === "open" ? "vapi-id" : undefined);
    if (openCheck !== undefined && gate !== "open") throw new Error("OPEN_CHECK needs GATE=open.");
    if (openCheck !== undefined && !(POOL_OPEN_CHECKS as readonly string[]).includes(openCheck))
      throw new Error(
        `OPEN_CHECK must be one of ${POOL_OPEN_CHECKS.join(", ")}, not ${openCheck}.`,
      );
    const poster = await openTasks(account("POSTER_ACCOUNT"), { sign: true });
    await postAndFund(poster, {
      title: process.env.TITLE ?? "Starter kit pool",
      brief:
        process.env.BRIEF ??
        "Post a public link that says hello from the vAPI starter kit and claim the reward.",
      terms: {
        shape: "pool",
        rewardPerClaim: process.env.REWARD ?? "0.25",
        budget: process.env.BUDGET ?? "1",
        gate,
        verifier: "poster",
        ...(openCheck ? { openCheck: openCheck as (typeof POOL_OPEN_CHECKS)[number] } : {}),
        deadline: process.env.DEADLINE ?? "2d",
        ...(process.env.CLAIMS_CLOSE ? { claimsCloseAt: process.env.CLAIMS_CLOSE } : {}),
      },
    });
    break;
  }
  case "claims": {
    const id = arg(3, "pool id", USAGE);
    const poster = await openTasks(account("POSTER_ACCOUNT"));
    const { claims } = await poolClaimsTask(poster.context, {
      orderId: id,
      retryWith: "wait a few minutes",
    });
    for (const claim of claims) {
      const paid = claim.confirmedPayout ? await poster.txLink(claim.confirmedPayout.txHash) : null;
      console.log(
        `${claim.claimant} · checker ${claim.checker.status} · ${paid ? `paid ${paid}` : "not paid"}`,
      );
    }
    if (claims.length === 0) console.log("No claims yet.");
    break;
  }
  case "pay": {
    const id = arg(3, "pool id", USAGE);
    const claimant = arg(4, "claimant address", USAGE);
    const poster = await openTasks(account("POSTER_ACCOUNT"), { sign: true });
    const result = await poster.execute({
      id,
      write: taskV2ActionSchema.parse({ action: "pay-claim", claimant }),
    });
    await report(poster, `Paid the claim of ${claimant} on ${id}.`, result);
    break;
  }
  case "close": {
    const id = arg(3, "pool id", USAGE);
    const poster = await openTasks(account("POSTER_ACCOUNT"), { sign: true });
    const result = await poster.execute({ id, write: { action: "close" } });
    await report(poster, `Closed ${id}; the unused budget went back to the poster.`, result);
    break;
  }
  default:
    console.log(USAGE);
    process.exitCode = step === undefined || step === "--help" ? 0 : 1;
}
