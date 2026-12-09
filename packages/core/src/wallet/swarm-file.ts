import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import { z } from "zod";

import { isMissingFile } from "../config.js";
import { ARC_MAINNET_CAIP2, BASE_MAINNET_CAIP2 } from "../pay/x402-networks.js";
import { DEVICE_NAME_PATTERN } from "./device.js";
import { walletNameSchema, type WalletName } from "./wallet-name.js";

export const SWARM_NAME_PATTERN = /^[a-z][a-z0-9-]{0,15}$/;
export const SWARM_ROLE_PATTERN = /^[a-z][a-z0-9]{0,7}$/;

const atomicSchema = z.string().regex(/^\d+$/);
const addressSchema = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const capsSchema = z.strictObject({ perCallAtomic: atomicSchema, perDayAtomic: atomicSchema });
const movementIdSchema = z.string().regex(/^mv_[A-Za-z0-9_-]{8,128}$/u);
const amountUsdSchema = z.string().regex(/^\d+\.\d{2}$/u);
const setupFundingStatusSchema = z.enum(["planned", "sent", "incomplete"]);
const blockedFundingLegSchema = z.strictObject({
  to: z.string().trim().min(1),
  amountUsd: amountUsdSchema,
  reason: z.string().trim().min(1),
});
const setupFundingSchema = z.strictObject({
  amountUsd: amountUsdSchema,
  from: walletNameSchema,
  movementId: movementIdSchema.optional(),
  status: setupFundingStatusSchema,
  policy: z
    .strictObject({
      strategy: z.enum(["targets", "even", "weights"]),
      movementId: movementIdSchema.optional(),
      status: setupFundingStatusSchema,
      blocked: z.array(blockedFundingLegSchema).optional(),
    })
    .optional(),
});
const accountSteps = {
  creating: z.boolean().default(false),
  created: z.boolean(),
  capped: z.boolean(),
  linked: z.boolean(),
};
const treasurySchema = z
  .strictObject({
    account: walletNameSchema,
    // A planned account has no address until its vault derivation succeeds.
    address: addressSchema.optional(),
    steps: z.strictObject(accountSteps),
  })
  .refine(
    (value) => !value.steps.created || value.address !== undefined,
    "Created accounts require an address.",
  );
export const swarmMemberSchema = z
  .strictObject({
    account: walletNameSchema,
    address: addressSchema.optional(),
    role: z.string().regex(SWARM_ROLE_PATTERN),
    weight: z.number().int().positive(),
    targetAtomic: atomicSchema,
    ceilingAtomic: atomicSchema.nullable(),
    steps: z.strictObject({ ...accountSteps, profiled: z.boolean() }),
  })
  .refine(
    (value) => !value.steps.created || value.address !== undefined,
    "Created accounts require an address.",
  );
export const swarmFileSchema = z
  .strictObject({
    v: z.literal(1),
    name: z.string().regex(SWARM_NAME_PATTERN),
    device: z.string().regex(DEVICE_NAME_PATTERN),
    network: z.enum([BASE_MAINNET_CAIP2, ARC_MAINNET_CAIP2]),
    createdAt: z.iso.datetime(),
    treasury: treasurySchema,
    members: z.array(swarmMemberSchema),
    setupFunding: setupFundingSchema.optional(),
    policy: z.strictObject({
      strategy: z.enum(["targets", "even", "weights"]),
      treasuryCaps: capsSchema,
    }),
  })
  .refine(
    (value) =>
      new Set([value.treasury.account, ...value.members.map((member) => member.account)]).size ===
      value.members.length + 1,
    "Swarm accounts must be unique.",
  );

export type SwarmFile = z.infer<typeof swarmFileSchema>;
export type SwarmMember = SwarmFile["members"][number];
export type SwarmErrorCode =
  | "invalid_swarm"
  | "swarm_not_found"
  | "swarm_exists_different_shape"
  | "account_in_other_swarm"
  | "account_name_taken"
  | "name_too_long"
  | "treasury_refused"
  | "member_not_found"
  | "member_not_linked"
  | "draw_exceeded"
  | "request_conflict"
  | "movement_unfinished"
  | "ceiling_sweep_pending"
  | "account_address_mismatch"
  | "swarm_locked"
  | "swarm_workers_active";
export class SwarmError extends Error {
  constructor(
    readonly code: SwarmErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "SwarmError";
  }
}

export function swarmsDirectory(home: string): string {
  return join(home, "swarms");
}
export function swarmFilePath(home: string, name: string): string {
  assertSwarmName(name);
  return join(swarmsDirectory(home), `${name}.json`);
}
export async function readSwarm(home: string, name: string): Promise<SwarmFile> {
  const path = swarmFilePath(home, name);
  try {
    const swarm = parseSwarm(JSON.parse(await readFile(path, "utf8")));
    if (swarm.name !== name)
      throw new SwarmError("invalid_swarm", "Swarm name does not match its file.");
    return swarm;
  } catch (error) {
    if (isMissingFile(error)) throw new SwarmError("swarm_not_found", `No swarm named ${name}.`);
    if (error instanceof SwarmError) throw error;
    throw new SwarmError("invalid_swarm", `Invalid swarm file for ${name}.`);
  }
}
export async function listSwarms(home: string): Promise<SwarmFile[]> {
  let files: string[];
  try {
    files = await readdir(swarmsDirectory(home));
  } catch (error) {
    if (isMissingFile(error)) return [];
    throw error;
  }
  return await Promise.all(
    files
      .filter((file) => file.endsWith(".json"))
      .sort()
      .map((file) => readSwarm(home, file.slice(0, -5))),
  );
}
export function swarmParentResolver(
  home: string,
): (account: WalletName) => Promise<{ account: WalletName; address: `0x${string}` } | undefined> {
  return async (account) => {
    const swarms = await listSwarms(home);
    const matches = swarms.filter((swarm) =>
      swarm.members.some((member) => member.account === account),
    );
    if (matches.length > 1)
      throw new SwarmError(
        "account_in_other_swarm",
        `Account ${account} belongs to multiple swarms.`,
      );
    const treasury = matches[0]?.treasury;
    if (treasury === undefined) return undefined;
    if (treasury.address === undefined)
      throw new SwarmError("invalid_swarm", "The swarm treasury is not created yet.");
    return { account: treasury.account, address: treasury.address as `0x${string}` };
  };
}
export function parseSwarm(value: unknown): SwarmFile {
  const result = swarmFileSchema.safeParse(value);
  if (!result.success) throw new SwarmError("invalid_swarm", "Invalid swarm state.");
  return result.data;
}
export function assertSwarmName(name: string): void {
  if (!SWARM_NAME_PATTERN.test(name))
    throw new SwarmError(
      "invalid_swarm",
      "A swarm name must be 1 to 16 lowercase letters, digits or dashes, starting with a letter.",
    );
}
