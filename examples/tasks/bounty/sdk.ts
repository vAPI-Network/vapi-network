/**
 * The bounty shape through the SDK: everyone may enter, the poster picks the winners.
 *
 * Run `pnpm build` once, then from the repository root:
 *   node --experimental-strip-types examples/tasks/bounty/sdk.ts <step> [arguments]
 *
 * POSTER_ACCOUNT and ENTRANT_ACCOUNT name the local wallets. ENTRANT_ACCOUNT defaults to WORKER_ACCOUNT.
 */
import {
  commitBountyEntryTask,
  parseTaskDuration,
  proposalDurationSeconds,
  submissionProofSchema,
  submitTask,
  taskV2ActionSchema,
} from "@vapi-network/core/tasks";

import { account, arg, openTasks, postAndFund, report } from "../context.ts";

const USAGE = `Steps, in order:
  post                    poster   posts and funds the bounty (WINNERS x REWARD, default 2 x 0.5 USDC)
  enter <id> <proof-url> [duration]
                          entrant  submits proof for an entry (duration: when the bounty sets none)
  commit <id>             entrant  commits the stored entry onchain before the deadline
  entries <id>            poster   lists the entries vAPI recorded
  award <id> <a,b>        poster   after the deadline: pays every winner in one transaction
  expire <id>             poster   after deadline + choice window with no winner: returns the money`;

const step = process.argv[2];

switch (step) {
  case "post": {
    const poster = await openTasks(account("POSTER_ACCOUNT"), { sign: true });
    await postAndFund(poster, {
      title: process.env.TITLE ?? "Starter kit bounty",
      brief:
        process.env.BRIEF ??
        "Post a public link that says hello from the vAPI starter kit. The best two entries win.",
      terms: {
        shape: "bounty",
        deliverable:
          process.env.DELIVERABLE ??
          "A public link to a page that says hello from the vAPI starter kit.",
        winners: Number(process.env.WINNERS ?? "2"),
        rewardPerWinner: process.env.REWARD ?? "0.5",
        choiceWindowSeconds: Number(process.env.CHOICE_WINDOW ?? "86400"),
        deadline: process.env.DEADLINE ?? "1d",
      },
    });
    break;
  }
  case "enter": {
    const id = arg(3, "bounty id", USAGE);
    const proof = submissionProofSchema.parse({ kind: "url", value: arg(4, "proof URL", USAGE) });
    const duration = process.argv[5];
    const durationSeconds =
      duration === undefined
        ? undefined
        : proposalDurationSeconds(parseTaskDuration(duration, new Date()));
    if (duration !== undefined && durationSeconds === undefined) {
      console.log("The duration must be between 10 minutes and 90 days, for example 1h or 2d.");
      process.exitCode = 1;
      break;
    }
    const entrant = await openTasks(account("ENTRANT_ACCOUNT", "WORKER_ACCOUNT"));
    await submitTask(entrant.context, {
      id,
      proof: [proof],
      files: [],
      ...(durationSeconds === undefined ? {} : { durationSeconds }),
      unlock: entrant.unlock,
    });
    console.log(`Submitted an entry on bounty ${id}.`);
    break;
  }
  case "commit": {
    const id = arg(3, "bounty id", USAGE);
    const entrant = await openTasks(account("ENTRANT_ACCOUNT", "WORKER_ACCOUNT"), { sign: true });
    const result = await commitBountyEntryTask(entrant.context, {
      id,
      ...(await entrant.executionOptions()),
    });
    await report(entrant, `Committed the entry on bounty ${id}.`, result);
    break;
  }
  case "entries": {
    const id = arg(3, "bounty id", USAGE);
    const poster = await openTasks(account("POSTER_ACCOUNT"));
    const { workOrder } = await poster.client.getOrder(id);
    const entries = workOrder.version === "work-order-view-v1" ? workOrder.proposals : [];
    for (const entry of entries) console.log(`${entry.providerAddress} · ${entry.state}`);
    if (entries.length === 0) console.log("No entries yet.");
    break;
  }
  case "award": {
    const id = arg(3, "bounty id", USAGE);
    const winners = arg(4, "comma-separated winner addresses", USAGE).split(",");
    const poster = await openTasks(account("POSTER_ACCOUNT"), { sign: true });
    const result = await poster.execute({
      id,
      write: taskV2ActionSchema.parse({ action: "award-bounty", winners }),
    });
    await report(
      poster,
      `Paid ${winners.length} winner(s) of ${id}; unused rewards went back.`,
      result,
    );
    break;
  }
  case "expire": {
    const id = arg(3, "bounty id", USAGE);
    const poster = await openTasks(account("POSTER_ACCOUNT"), { sign: true });
    const result = await poster.execute({ id, write: { action: "expire" } });
    await report(poster, `Expired ${id}; the money went back to the poster.`, result);
    break;
  }
  default:
    console.log(USAGE);
    process.exitCode = step === undefined || step === "--help" ? 0 : 1;
}
