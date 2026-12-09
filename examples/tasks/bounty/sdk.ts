/**
 * The bounty shape through the SDK: everyone may enter, the poster picks the winners.
 *
 * Run `pnpm build` once, then from the repository root:
 *   node --experimental-strip-types examples/tasks/bounty/sdk.ts <step> [arguments]
 *
 * Entering is a website step: entrants submit and commit their entry on vapinetwork.ai
 * before the deadline. This client has no commit step; see README.md.
 * POSTER_ACCOUNT names the poster's local wallet.
 */
import { taskV2ActionSchema } from "@vapi-network/core/tasks";

import { account, arg, openTasks, postAndFund, report } from "../context.ts";

const USAGE = `Steps, in order:
  post                     poster    posts and funds the bounty (WINNERS x REWARD, default 2 x 0.5 USDC)
  (website)                entrants  submit and commit an entry on vapinetwork.ai before the deadline
  entries <id>             poster    lists the entries vAPI recorded
  award <id> <a,b>         poster    after the deadline: pays every winner in one transaction
  expire <id>              poster    after deadline + choice window with no winner: returns the money`;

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
        winners: Number(process.env.WINNERS ?? "2"),
        rewardPerWinner: process.env.REWARD ?? "0.5",
        choiceWindowSeconds: Number(process.env.CHOICE_WINDOW ?? "86400"),
        deadline: process.env.DEADLINE ?? "1d",
      },
    });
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
