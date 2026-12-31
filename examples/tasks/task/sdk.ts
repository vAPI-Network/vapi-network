/**
 * The task shape through the SDK: the poster hires one worker, then pays the milestone.
 *
 * Run `pnpm build` once, then from the repository root:
 *   node --experimental-strip-types examples/tasks/task/sdk.ts <step> [arguments]
 *
 * POSTER_ACCOUNT and WORKER_ACCOUNT name the two local wallets.
 */
import {
  TASK_LIMITS,
  parseTaskDuration,
  parseUsdToBaseUnits,
  proposalDurationSeconds,
  proposeTask,
  requestAwardConsentTask,
  taskV2ActionSchema,
  terminalText,
} from "@vapi-network/core/tasks";

import { account, arg, openTasks, postAndFund, report } from "../context.ts";

const USAGE = `Steps, in order:
  post                                  poster  posts and funds the task (AMOUNT, default 1 USDC)
  offer <id> <price> <duration> <note>  worker  sends an offer
  ask-to-sign <id> <worker>             poster  asks the worker to sign award consent; moves no money
  sign <id>                             worker  signs award consent
  award <id> <worker>                   poster  awards the task while the consent lasts
  submit <id> <proof-url>               worker  submits milestone 0
  approve <id>                          poster  approves milestone 0 and pays the worker
  pending <poster|worker>               either  lists what that side has to do next`;

const step = process.argv[2];

switch (step) {
  case "post": {
    const poster = await openTasks(account("POSTER_ACCOUNT"), { sign: true });
    await postAndFund(poster, {
      title: process.env.TITLE ?? "Starter kit task",
      brief:
        process.env.BRIEF ??
        "Reply with a link to a public page that says hello from the vAPI starter kit.",
      terms: {
        deliverable:
          process.env.DELIVERABLE ??
          "A public link to a page that says hello from the vAPI starter kit.",
        amountUsd: process.env.AMOUNT ?? "1",
        // A task deadline must be at least 181 minutes ahead when vAPI receives the post.
        deadline: process.env.DEADLINE ?? "2d",
      },
    });
    break;
  }
  case "offer": {
    const id = arg(3, "task id", USAGE);
    const price = parseUsdToBaseUnits(arg(4, "price in USD", USAGE));
    const duration = arg(5, "duration", USAGE);
    const note = arg(6, "note", USAGE).trim();
    const durationSeconds = proposalDurationSeconds(parseTaskDuration(duration, new Date()));
    if (price === 0n || price >= 1n << 256n)
      throw new Error("Price must be positive and fit an escrow amount.");
    if (durationSeconds === undefined)
      throw new Error("Duration must be whole seconds between 10 minutes and 90 days.");
    if (!note || note.length > TASK_LIMITS.proposalNoteMax)
      throw new Error(`Note must be between 1 and ${TASK_LIMITS.proposalNoteMax} characters.`);
    const worker = await openTasks(account("WORKER_ACCOUNT"));
    await proposeTask(worker.context, { id, price, durationSeconds, note, unlock: worker.unlock });
    console.log(`Sent an offer on task ${id}.`);
    break;
  }
  case "ask-to-sign": {
    const id = arg(3, "task id", USAGE);
    const worker = arg(4, "worker address", USAGE);
    const poster = await openTasks(account("POSTER_ACCOUNT"));
    const result = await requestAwardConsentTask(poster.context, { id, provider: worker });
    let message: string;
    switch (result.outcome) {
      case "already-signed":
        message = `${result.providerAddress} already signed award consent.`;
        break;
      case "already-requested":
        message = `You already asked ${result.providerAddress} to sign award consent.`;
        break;
      case undefined:
      case "requested":
        message = `Asked ${result.providerAddress} to sign award consent.`;
        break;
      default:
        message = `Check award consent for task ${id}.`;
    }
    console.log(`${message} No money moved. The award window closes at ${result.validUntil}.`);
    break;
  }
  case "sign": {
    const id = arg(3, "task id", USAGE);
    const worker = await openTasks(account("WORKER_ACCOUNT"), { sign: true });
    const result = await worker.execute({ id, consent: { action: "award-consent" } });
    await report(worker, `Signed award consent for ${id}. The poster can award now.`, result);
    break;
  }
  case "award": {
    const id = arg(3, "task id", USAGE);
    const address = arg(4, "worker address", USAGE);
    const poster = await openTasks(account("POSTER_ACCOUNT"), { sign: true });
    const result = await poster.execute({
      id,
      write: taskV2ActionSchema.parse({ action: "award", worker: address }),
    });
    await report(poster, `Awarded ${id} to ${address}.`, result);
    break;
  }
  case "submit": {
    const id = arg(3, "task id", USAGE);
    const proof = arg(4, "proof URL", USAGE);
    const worker = await openTasks(account("WORKER_ACCOUNT"), { sign: true });
    const result = await worker.execute({
      id,
      write: { action: "submit", i: 0, proof: [{ preset: "link", value: proof }] },
    });
    await report(worker, `Submitted milestone 0 of ${id}.`, result);
    break;
  }
  case "approve": {
    const id = arg(3, "task id", USAGE);
    const poster = await openTasks(account("POSTER_ACCOUNT"), { sign: true });
    const result = await poster.execute({ id, write: { action: "approve", i: 0 } });
    await report(poster, `Approved milestone 0 of ${id}; the worker is paid.`, result);
    break;
  }
  case "pending": {
    const side = arg(3, "poster or worker", USAGE);
    const session = await openTasks(
      account(side === "worker" ? "WORKER_ACCOUNT" : "POSTER_ACCOUNT"),
    );
    const { pendingActions } = await session.client.pending();
    for (const item of pendingActions)
      console.log(`${item.orderId} · ${item.action} · ${terminalText(item.title, "label")}`);
    if (pendingActions.length === 0) console.log("Nothing to do.");
    break;
  }
  default:
    console.log(USAGE);
    process.exitCode = step === undefined || step === "--help" ? 0 : 1;
}
