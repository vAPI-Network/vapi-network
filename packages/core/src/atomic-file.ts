import { randomBytes } from "node:crypto";
import { link, mkdir, open, readdir, readFile, rename, stat, unlink } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import { hasErrorCode, isAlreadyExists, isMissingFile } from "./errno.js";
import { lockOwnerPid } from "./lock-owner.js";

const DEFAULT_LOCK_TIMEOUT_MS = 2_000;
const LOCK_RETRY_MS = 20;
const LOCK_STALE_AFTER_MS = 120_000;
const LOCK_HEARTBEAT_MS = 30_000;

export interface WriteJsonAtomicOptions {
  mode?: number;
}

export interface FileLockOptions {
  timeoutMs?: number;
  lockedMessage?: string;
  /** Stale window shared with older clients that write empty locks and ignore ownership. */
  legacyStaleAfterMs?: number;
}

type LockAttempt = {
  deadline: number;
  options: FileLockOptions;
};

interface AtomicFileTestHooks {
  beforeDirectorySync?: (directory: string) => void | Promise<void>;
  beforeLockRelease?: (path: string) => void | Promise<void>;
  afterLockHandleClose?: (path: string) => void | Promise<void>;
  beforeTombUnlink?: (tombPath: string) => void | Promise<void>;
  beforeLockAttempt?: (path: string) => void | Promise<void>;
  afterLockCreate?: (path: string) => void | Promise<void>;
  beforeStaleLockBreak?: (path: string) => void | Promise<void>;
  afterLockRename?: (tombPath: string) => void | Promise<void>;
  afterMismatchedLockRename?: (path: string) => void | Promise<void>;
  afterMismatchedLockRestore?: (path: string) => void | Promise<void>;
  isProcessAlive?: (pid: number) => boolean;
}

let atomicFileTestHooks: AtomicFileTestHooks | undefined;

export function __setAtomicFileTestHooks(hooks: AtomicFileTestHooks | undefined): void {
  atomicFileTestHooks = hooks;
}

export class FileLockedError extends Error {
  constructor(message = "Timed out waiting for the file lock.") {
    super(message);
    this.name = "FileLockedError";
  }
}

export async function writeJsonAtomic(
  path: string,
  value: unknown,
  options: WriteJsonAtomicOptions = {},
): Promise<void> {
  const directory = dirname(path);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporaryPath = join(
    directory,
    `.${basename(path)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  let handle: FileHandle | undefined;
  try {
    handle = await open(temporaryPath, "wx", options.mode ?? 0o600);
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(temporaryPath, path);

    // Windows cannot flush a directory handle; NTFS journals the entry itself.
    if (process.platform !== "win32") {
      const directoryHandle = await open(directory, "r");
      try {
        await atomicFileTestHooks?.beforeDirectorySync?.(directory);
        await directoryHandle.sync();
      } finally {
        await directoryHandle.close();
      }
    }
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await unlink(temporaryPath).catch(() => undefined);
    throw error;
  }
}

export async function withFileLock<T>(
  lockPath: string,
  fn: () => Promise<T>,
  options: FileLockOptions = {},
): Promise<T> {
  await mkdir(dirname(lockPath), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + (options.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS);
  const attempt = {
    deadline,
    options: {
      ...options,
      lockedMessage:
        options.lockedMessage ??
        `Timed out waiting for the file lock at ${lockPath}. Remove it and its .stale.* files only when no vAPI command is running.`,
    },
  };
  const { legacyStaleAfterMs } = options;
  const heartbeatMs =
    legacyStaleAfterMs === undefined
      ? LOCK_HEARTBEAT_MS
      : Math.min(LOCK_HEARTBEAT_MS, legacyStaleAfterMs / 3);
  const ownerRecord = {
    pid: process.pid,
    token: randomBytes(16).toString("hex"),
  };
  const owner = JSON.stringify(ownerRecord);
  const releasedOwner = JSON.stringify({ ...ownerRecord, released: true });
  let handle: FileHandle | undefined;

  try {
    while (handle === undefined) {
      await atomicFileTestHooks?.beforeLockAttempt?.(lockPath);
      try {
        const candidate = await open(lockPath, "wx", 0o600);
        let discarding = false;
        try {
          await candidate.writeFile(owner, "utf8");
          await candidate.sync();
          await atomicFileTestHooks?.afterLockCreate?.(lockPath);
          // A legacy takeover can displace an empty candidate before its owner is written.
          const takeover = await lockTakeoverInProgress(lockPath);
          const displaced = (await candidate.stat()).nlink === 0;
          if (takeover || displaced) {
            discarding = true;
            if (!displaced) await removeOwnedLock(lockPath, [owner], attempt);
            await candidate.close();
            await removeAbandonedLockTombs(lockPath, legacyStaleAfterMs);
            if (Date.now() >= deadline) {
              throw new FileLockedError(attempt.options.lockedMessage);
            }
            await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
            continue;
          }
          handle = candidate;
        } catch (error) {
          // A failed read can restore our candidate at the original path. Mark only
          // this inode, even if another contender has moved or replaced it.
          await markLockReleased(candidate, releasedOwner).catch(() => undefined);
          await candidate.close().catch(() => undefined);
          if (!discarding) {
            await removeOwnedLock(lockPath, [owner, releasedOwner], attempt).catch(() => undefined);
          }
          throw error;
        }
      } catch (error) {
        if (!isAlreadyExists(error)) throw error;
        await removeStaleLock(lockPath, attempt);
        if (Date.now() >= deadline) {
          throw new FileLockedError(attempt.options.lockedMessage);
        }
        await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
      }
    }
  } catch (error) {
    // A failed attempt leaves no tomb with its own record: a live process's
    // unreleased tomb blocks every later caller.
    await removeOwnedTombs(lockPath, [owner, releasedOwner]).catch(() => undefined);
    throw error;
  }

  const ownedHandle = handle;
  const heartbeat = setInterval(() => {
    const time = new Date();
    void ownedHandle.utimes(time, time).catch(() => undefined);
  }, heartbeatMs);
  heartbeat.unref();

  try {
    return await fn();
  } finally {
    clearInterval(heartbeat);
    try {
      try {
        await atomicFileTestHooks?.beforeLockRelease?.(lockPath);
        await markLockReleased(ownedHandle, releasedOwner);
      } finally {
        try {
          await ownedHandle.close();
          await atomicFileTestHooks?.afterLockHandleClose?.(lockPath);
        } finally {
          await removeOwnedLock(lockPath, [owner, releasedOwner], {
            ...attempt,
            deadline: Date.now() + (options.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS),
          });
        }
      }
    } catch {
      // Release failures cannot undo the finished operation; an unremoved lock
      // is reported as busy by the next caller.
    }
  }
}

async function removeStaleLock(path: string, attempt: LockAttempt): Promise<void> {
  try {
    const owner = await readFile(path, "utf8");
    if (lockOwnerReleased(owner)) {
      await removeOwnedLock(path, [owner], attempt);
      return;
    }
    if (
      !lockOwnerAbandoned(owner, (await stat(path)).mtimeMs, attempt.options.legacyStaleAfterMs)
    ) {
      return;
    }
    await atomicFileTestHooks?.beforeStaleLockBreak?.(path);
    await removeOwnedLock(path, [owner], attempt, true);
  } catch (error) {
    if (!isMissingFile(error)) throw error;
  }
}

async function removeOwnedLock(
  path: string,
  owners: readonly string[],
  attempt: LockAttempt,
  staleDeadOwner = false,
): Promise<void> {
  const tombPath = `${path}.stale.${randomBytes(16).toString("hex")}`;
  try {
    await rename(path, tombPath);
  } catch (error) {
    if (isMissingFile(error)) {
      // A stale observation does not authorize deleting another waiter's tomb.
      if (!staleDeadOwner) await removeOwnedTombs(path, owners);
      const currentOwner = await readFile(path, "utf8").catch(() => undefined);
      if (currentOwner !== undefined && owners.includes(currentOwner)) {
        if (Date.now() >= attempt.deadline)
          throw new FileLockedError(attempt.options.lockedMessage);
        await removeOwnedLock(path, owners, attempt, staleDeadOwner);
      }
      return;
    }
    throw error;
  }

  let pendingError: unknown;
  let renamedOwner: string | undefined;
  let mismatched = false;
  let restore = false;
  try {
    await atomicFileTestHooks?.afterLockRename?.(tombPath);
    renamedOwner = await readFile(tombPath, "utf8");
    if (!lockOwnerReleased(renamedOwner)) {
      if (!owners.includes(renamedOwner)) {
        mismatched = true;
        await atomicFileTestHooks?.afterMismatchedLockRename?.(path);
        restore = !lockOwnerReleased(await readFile(tombPath, "utf8"));
      } else if (staleDeadOwner) {
        // A holder in another PID namespace may have refreshed the inode since the first read.
        restore = !lockOwnerAbandoned(
          renamedOwner,
          (await stat(tombPath)).mtimeMs,
          attempt.options.legacyStaleAfterMs,
        );
      }
    }
  } catch (error) {
    if (isMissingFile(error)) return;
    pendingError = error;
    restore = true;
  }

  // Keep the tomb as a barrier to new holders until the original inode is back at path.
  if (restore) await restoreRenamedLock(path, tombPath, attempt);
  if (mismatched && pendingError === undefined) {
    await atomicFileTestHooks?.afterMismatchedLockRestore?.(path);
  }
  try {
    await atomicFileTestHooks?.beforeTombUnlink?.(tombPath);
    await unlink(tombPath);
  } catch (error) {
    if (
      !tombUnlinkTolerated(
        error,
        renamedOwner !== undefined &&
          (lockOwnerReleased(renamedOwner) || (staleDeadOwner && !restore)) &&
          owners.includes(renamedOwner),
      ) &&
      pendingError === undefined
    ) {
      pendingError = error;
    }
  }
  if (pendingError !== undefined) throw pendingError;
}

async function lockTakeoverInProgress(path: string): Promise<boolean> {
  const prefix = `${basename(path)}.stale.`;
  return (await readdir(dirname(path))).some((entry) => entry.startsWith(prefix));
}

async function removeAbandonedLockTombs(path: string, legacyStaleAfterMs?: number): Promise<void> {
  const directory = dirname(path);
  const prefix = `${basename(path)}.stale.`;
  for (const entry of await readdir(directory)) {
    if (!entry.startsWith(prefix)) continue;
    const tombPath = join(directory, entry);
    const owner = await readFile(tombPath, "utf8").catch(() => undefined);
    const metadata = await stat(tombPath).catch(() => undefined);
    if (metadata === undefined || owner === undefined) continue;
    const abandoned =
      lockOwnerReleased(owner) || lockOwnerAbandoned(owner, metadata.mtimeMs, legacyStaleAfterMs);
    if (!abandoned) continue;
    await unlink(tombPath).catch((error: unknown) => {
      if (!tombUnlinkTolerated(error, true)) throw error;
    });
  }
}

async function removeOwnedTombs(path: string, owners: readonly string[]): Promise<void> {
  const directory = dirname(path);
  const prefix = `${basename(path)}.stale.`;
  for (const entry of await readdir(directory)) {
    if (!entry.startsWith(prefix)) continue;
    const tombPath = join(directory, entry);
    const owner = await readFile(tombPath, "utf8").catch(() => undefined);
    if (owner === undefined || !owners.includes(owner)) continue;
    try {
      await atomicFileTestHooks?.beforeTombUnlink?.(tombPath);
      await unlink(tombPath);
    } catch (error) {
      if (!tombUnlinkTolerated(error, lockOwnerReleased(owner))) throw error;
    }
  }
}

async function restoreRenamedLock(
  path: string,
  tombPath: string,
  attempt: LockAttempt,
): Promise<void> {
  while (true) {
    try {
      await link(tombPath, path);
      return;
    } catch (error) {
      if (isMissingFile(error)) return;
      if (!isAlreadyExists(error)) throw error;
      const remaining = attempt.deadline - Date.now();
      if (remaining <= 0) throw new FileLockedError(attempt.options.lockedMessage);
      await new Promise((resolve) => setTimeout(resolve, Math.min(LOCK_RETRY_MS, remaining)));
      if (Date.now() >= attempt.deadline) throw new FileLockedError(attempt.options.lockedMessage);
    }
  }
}

async function markLockReleased(handle: FileHandle, owner: string): Promise<void> {
  const contents = Buffer.from(owner, "utf8");
  await handle.write(contents, 0, contents.length, 0);
  await handle.truncate(contents.length);
  await handle.sync();
}

function lockOwnerReleased(owner: string): boolean {
  try {
    const value: unknown = JSON.parse(owner);
    return typeof value === "object" && value !== null && Reflect.get(value, "released") === true;
  } catch {
    return false;
  }
}

function lockOwnerAbandoned(owner: string, mtimeMs: number, legacyStaleAfterMs?: number): boolean {
  const pid = lockOwnerPid(owner);
  return (
    Date.now() - mtimeMs > (legacyStaleAfterMs ?? LOCK_STALE_AFTER_MS) &&
    (pid === undefined || !processIsAlive(pid))
  );
}

export function processIsAlive(pid: number): boolean {
  if (atomicFileTestHooks?.isProcessAlive !== undefined) {
    return atomicFileTestHooks.isProcessAlive(pid);
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return hasErrorCode(error, "EPERM");
  }
}

/**
 * Windows permission or busy errors are tolerated only for reapable tombs.
 * A released or abandoned tomb left behind is reaped by any later pass; an
 * unreleased tomb belonging to a live process never is.
 */
function tombUnlinkTolerated(error: unknown, reapable: boolean): boolean {
  return (
    isMissingFile(error) ||
    (reapable &&
      process.platform === "win32" &&
      (hasErrorCode(error, "EPERM") || hasErrorCode(error, "EBUSY")))
  );
}
