import { z } from "zod";

import { TasksClientError } from "./client.js";
import {
  requireTaskMethod,
  taskRequest,
  TaskInputError,
  TaskOperationError,
  type TaskOperationContext,
} from "./operation-support.js";
import { safeTaskRetryAfter } from "./retry-after.js";
import { normalizePoolAddresses, poolAllowlistBody, poolInviteCountSchema } from "./types.js";

type PoolAccessContext = Pick<TaskOperationContext, "client" | "signInHint" | "randomUUID">;
type PoolAccessRoute =
  "poolAllowlist" | "replacePoolAllowlist" | "poolInvites" | "createPoolInvites";

const poolAccessRefusals = new Map([
  [
    "404:pool_not_found",
    "No pool with this ID was found for this wallet. An agent link cannot manage a pool's allowlist or invites yet. Use the owner's own sign-in or the website.",
  ],
  [
    "409:pool_required",
    "This task must be a reward pool to have an allowlist or invite codes. Nothing was changed.",
  ],
  ["400:invite_limit", "A pool can have at most 5,000 invite codes in total. Nothing was created."],
  [
    "409:idempotency_conflict",
    "This idempotency key was already used with a different request. Use a new key or repeat the original count with this key to get the same codes. Nothing was created.",
  ],
]);

async function poolAccessRequest<T>(
  ctx: PoolAccessContext,
  verb: "pool-allowlist" | "pool-invites",
  route: PoolAccessRoute,
  operation: () => Promise<T>,
  retryArgs?: { id: string; count: number; idempotencyKey: string },
): Promise<T> {
  return taskRequest(
    verb,
    route,
    async () => {
      try {
        return await operation();
      } catch (error) {
        if (error instanceof TasksClientError) {
          const refusal = poolAccessRefusals.get(`${error.status}:${error.serverCode}`);
          if (error.serverCode && refusal) throw new TaskOperationError(error.serverCode, refusal);
          if (error.status === 404 && !error.serverCode)
            throw new TaskOperationError(
              "not_available",
              `${verb} is not available on this server yet.`,
            );
          const status = error.status ?? 0;
          const ambiguous =
            error.code === "network" ||
            error.code === "timeout" ||
            (status >= 500 && status < 600) ||
            (error.code === "invalid_response" && status >= 200 && status < 300);
          if (retryArgs && ambiguous) {
            const retryAfter = safeTaskRetryAfter(error.retryAfter);
            throw new TaskOperationError(
              error.serverCode ?? (error.code === "http" ? `http_${status}` : error.code),
              `Invite codes may or may not have been created. Retry with the same count (${retryArgs.count}) and idempotency key (${retryArgs.idempotencyKey}) to recover the batch if it was created.`,
              undefined,
              {
                idempotencyKey: retryArgs.idempotencyKey,
                retryArgs,
                ...(retryAfter === undefined ? {} : { retryAfter }),
              },
            );
          }
        }
        throw error;
      }
    },
    ctx,
  );
}

export async function poolAllowlistTask(ctx: PoolAccessContext, input: { id: string }) {
  return poolAccessRequest(ctx, "pool-allowlist", "poolAllowlist", () =>
    requireTaskMethod(ctx.client, "poolAllowlist")(input.id),
  );
}

export async function replacePoolAllowlistTask(
  ctx: PoolAccessContext,
  input: { id: string; addresses: readonly string[] },
) {
  const body = poolAllowlistBody(input.addresses);
  return poolAccessRequest(ctx, "pool-allowlist", "replacePoolAllowlist", () =>
    requireTaskMethod(ctx.client, "replacePoolAllowlist")(input.id, body),
  );
}

/** Reads the current allowlist and replaces it only if its membership changes. */
export async function editPoolAllowlistTask(
  ctx: PoolAccessContext,
  input: { id: string; add?: readonly string[]; remove?: readonly string[] },
) {
  const add = normalizePoolAddresses(input.add ?? []);
  const remove = new Set(normalizePoolAddresses(input.remove ?? []));
  if (add.some((address) => remove.has(address)))
    throw new TaskInputError("An address cannot be added and removed in the same edit.");

  const current = await poolAllowlistTask(ctx, input);
  const addresses = normalizePoolAddresses(current.addresses);
  const existing = new Set(addresses);
  const added = add.filter((address) => !existing.has(address));
  const removed = addresses.filter((address) => remove.has(address));
  if (added.length === 0 && removed.length === 0) return { addresses, added, removed };

  const result = await replacePoolAllowlistTask(ctx, {
    id: input.id,
    addresses: [...addresses.filter((address) => !remove.has(address)), ...added],
  });
  return { ...result, added, removed };
}

export async function poolInvitesTask(ctx: PoolAccessContext, input: { id: string }) {
  return poolAccessRequest(ctx, "pool-invites", "poolInvites", () =>
    requireTaskMethod(ctx.client, "poolInvites")(input.id),
  );
}

export async function createPoolInvitesTask(
  ctx: PoolAccessContext,
  input: { id: string; count: number; idempotencyKey?: string },
) {
  if (!poolInviteCountSchema.safeParse(input.count).success)
    throw new TaskInputError("Invite count must be an integer from 1 to 5,000.");
  const idempotencyKey = input.idempotencyKey ?? ctx.randomUUID();
  if (!z.uuid().safeParse(idempotencyKey).success)
    throw new TaskInputError("Idempotency-Key must be a UUID.");

  const result = await poolAccessRequest(
    ctx,
    "pool-invites",
    "createPoolInvites",
    () =>
      requireTaskMethod(ctx.client, "createPoolInvites")(
        input.id,
        { count: input.count },
        { idempotencyKey },
      ),
    { id: input.id, count: input.count, idempotencyKey },
  );
  return { ...result, idempotencyKey };
}
