import { readFile } from "node:fs/promises";

import {
  formatBaseUnitsUsd,
  hireInputSchema,
  hireTask,
  isTaskUsdcAsset,
  parseOfferPackage,
  providerOfferTask,
  providerProfileTask,
  readProviderPhoto,
  type OfferView,
  type ProviderProfileOutcome,
  type TasksClient,
} from "@vapi-network/core/tasks";
import { formatUnits } from "viem";

import { parseArguments, UsageError } from "../../args.js";
import { type CliDependencies, type CliIo } from "../../cli-context.js";
import { signedIn, taskContext, taskOutput } from "./task-context.js";

type Parsed = ReturnType<typeof parseArguments>;

/** Provider verbs: the profile and the services a provider offers. Nothing here moves money. */
export const TASK_PROVIDER_VERBS = ["profile", "offer", "hire"] as const;

export const TASK_PROVIDER_OPTIONS = {
  profile: {
    value: ["--name", "--bio", "--skill", "--language", "--location", "--photo"],
    boolean: ["--remove-photo"],
    repeatable: ["--skill", "--language"],
  },
  offer: {
    value: ["--title", "--description", "--package", "--category", "--skill"],
    boolean: ["--pause", "--resume"],
    repeatable: ["--package", "--skill"],
  },
} as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

async function readText(
  path: string,
  dependencies: CliDependencies,
  readStdin: () => Promise<string>,
): Promise<string> {
  if (path === "-") return await (dependencies.readStdin ?? readStdin)();
  try {
    return await readFile(path, "utf8");
  } catch {
    throw new UsageError(`${JSON.stringify(path)} could not be read.`);
  }
}

function days(seconds: number): string {
  if (seconds % 86_400 === 0) return `${seconds / 86_400}d`;
  if (seconds % 3_600 === 0) return `${seconds / 3_600}h`;
  return `${Math.round(seconds / 60)}m`;
}

function offerPrice(asset: string, baseUnits: string, isUsdc: boolean): string {
  if (isUsdc) return `$${formatBaseUnitsUsd(baseUnits)} USDC`;
  if (asset.toLowerCase() === "eth") return `${formatUnits(BigInt(baseUnits), 18)} ETH`;
  return `${baseUnits} base units (${asset})`;
}

async function offerLines(offers: readonly OfferView[], client: TasksClient): Promise<string[]> {
  if (!offers.length) return ["No services yet. Publish one with vapi task offer --title …."];
  let deployment: ReturnType<TasksClient["deployment"]> | undefined;
  const lines = await Promise.all(
    offers.map(async (offer) => {
      const isUsdc = await isTaskUsdcAsset(
        offer.network,
        offer.asset,
        () => (deployment ??= client.deployment()),
      );
      return [
        `${offer.id} · ${offer.title} · ${offer.active ? "live" : "paused"}`,
        ...offer.packages.map(
          (item) =>
            `  ${item.tier} · ${offerPrice(offer.asset, item.priceBaseUnits, isUsdc)} · ${days(item.deliveryTimeSeconds)} · ${item.summary}`,
        ),
      ];
    }),
  );
  return lines.flat();
}

async function profileLines(
  outcome: ProviderProfileOutcome,
  baseUrl: string,
  client: TasksClient,
): Promise<string[]> {
  const { profile, verification } = outcome;
  if (!profile)
    return [
      verification.summary,
      "Create one with vapi task profile --name <name> --bio <file|-> --skill <what you do>.",
    ];
  return [
    ...(outcome.action === "created"
      ? ["Provider profile created. It is live now."]
      : outcome.action === "updated"
        ? ["Provider profile updated."]
        : []),
    `${profile.displayName} · ${profile.skills.join(", ")}`,
    ...(profile.location ? [`Location: ${profile.location}`] : []),
    ...(profile.languages.length ? [`Languages: ${profile.languages.join(", ")}`] : []),
    `Photo: ${profile.photoFileId ? "set" : "none"}`,
    `Verification: ${verification.summary}`,
    ...(verification.verified || verification.status === "taken-down"
      ? []
      : verification.checks.map((check) => `  ${check.title}: ${check.detail}`)),
    `Public profile: ${new URL(`/tasks/vendors/${profile.id}`, baseUrl).href}`,
    ...(outcome.action === "read"
      ? ["Services:", ...(await offerLines(outcome.offers, client))]
      : []),
  ];
}

export async function taskProviderCommand(
  verb: (typeof TASK_PROVIDER_VERBS)[number],
  parsed: Parsed,
  json: boolean,
  io: CliIo,
  dependencies: CliDependencies,
  readStdin: () => Promise<string>,
): Promise<number | undefined> {
  if (verb === "profile") {
    if (parsed.one("--photo") !== undefined && parsed.has("--remove-photo"))
      throw new UsageError("--photo and --remove-photo cannot be used together.");
    const context = await taskContext(parsed, io, dependencies);
    signedIn(context);
    const bioPath = parsed.one("--bio");
    const photoPath = parsed.one("--photo");
    const changes = {
      ...(parsed.one("--name") === undefined ? {} : { displayName: parsed.one("--name")! }),
      ...(bioPath === undefined ? {} : { bio: await readText(bioPath, dependencies, readStdin) }),
      ...(parsed.many("--skill").length ? { skills: parsed.many("--skill") } : {}),
      ...(parsed.many("--language").length ? { languages: parsed.many("--language") } : {}),
      ...(parsed.one("--location") === undefined ? {} : { location: parsed.one("--location")! }),
      ...(photoPath === undefined ? {} : { photo: await readProviderPhoto(photoPath) }),
      ...(parsed.has("--remove-photo") ? { removePhoto: true } : {}),
    };
    const outcome = await providerProfileTask(context, changes);
    const lines = json ? [] : await profileLines(outcome, context.baseUrl, context.client);
    taskOutput(io, json, context, verb, outcome, lines);
    return;
  }

  const id = parsed.positionals[0];
  if (id !== undefined && !UUID.test(id)) throw new UsageError("<offerId> must be a UUID.");
  if (verb === "hire") {
    const path = parsed.one("--brief");
    if (!id || !path || !parsed.one("--package"))
      throw new UsageError("task hire requires an offer ID, --package and --brief.");
    const idempotencyKey = parsed.one("--idempotency-key");
    if (idempotencyKey !== undefined && !UUID.test(idempotencyKey))
      throw new UsageError("--idempotency-key must be a UUID.");
    const context = await taskContext(parsed, io, dependencies);
    signedIn(context);
    const selection = hireInputSchema.safeParse({
      offerId: id,
      packageTier: parsed.one("--package"),
      brief: await readText(path, dependencies, readStdin),
      title: parsed.one("--title"),
      policyFamily: parsed.one("--category"),
    });
    if (!selection.success)
      throw new UsageError(
        `Invalid hire input at ${selection.error.issues[0]?.path.join(".") || "<root>"}.`,
      );
    const result = await hireTask(context, { ...selection.data, idempotencyKey });
    taskOutput(io, json, context, verb, result, [
      result.action === "draft_saved"
        ? `Draft saved for the owner. Review and fund it at ${result.url}`
        : `Invited task created. Review the terms with vapi task show ${result.workOrder.id} before funding.`,
      "No money moved.",
      `Idempotency key: ${result.idempotencyKey}`,
    ]);
    return;
  }
  if (parsed.has("--pause") && parsed.has("--resume"))
    throw new UsageError("--pause and --resume cannot be used together.");
  const descriptionPath = parsed.one("--description");
  const changes = {
    ...(id === undefined ? {} : { id: id.toLowerCase() }),
    ...(parsed.one("--title") === undefined ? {} : { title: parsed.one("--title")! }),
    ...(descriptionPath === undefined
      ? {}
      : { description: await readText(descriptionPath, dependencies, readStdin) }),
    ...(parsed.many("--package").length
      ? { packages: parsed.many("--package").map(parseOfferPackage) }
      : {}),
    ...(parsed.one("--category") === undefined ? {} : { category: parsed.one("--category")! }),
    ...(parsed.many("--skill").length ? { skills: parsed.many("--skill") } : {}),
    ...(parsed.has("--pause") ? { paused: true } : parsed.has("--resume") ? { paused: false } : {}),
  };
  const context = await taskContext(parsed, io, dependencies);
  signedIn(context);
  const outcome = await providerOfferTask(context, changes);
  if (json) {
    taskOutput(io, json, context, verb, outcome, []);
    return;
  }
  if (outcome.action === "list") {
    taskOutput(io, json, context, verb, outcome, await offerLines(outcome.offers, context.client));
    return;
  }
  const { offer } = outcome;
  taskOutput(io, json, context, verb, outcome, [
    outcome.action === "created"
      ? `Service published: ${offer.id}. Hiring it moves money only when the buyer funds escrow.`
      : `Service updated: ${offer.id}.`,
    ...(await offerLines([offer], context.client)),
    `Service page: ${new URL(`/tasks/services/${offer.id}`, context.baseUrl).href}`,
  ]);
  return;
}
