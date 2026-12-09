import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";

import { z } from "zod";

import { writeJsonAtomic } from "../atomic-file.js";
import { getVapiPaths, isMissingFile } from "../config.js";
import {
  createFileSecretStore,
  FILE_SECRET_STORE_MIN_PASSWORD,
  FILE_SECRET_STORE_PASSWORD_ENV,
} from "./file-secret-store.js";
import { KeystoreError } from "./keystore.js";
import type { SecretStore } from "./secret-store-type.js";
import { withVaultLock } from "./vault.js";

/** The store chosen when a vault is created; a missing pin means the OS store. */
export type SecretBackend = "os" | "file";

const pinSchema = z.object({ v: z.literal(1), backend: z.enum(["os", "file"]) }).strict();

/** The pin that keeps a vault's secrets in one backend. */
export function secretBackendPath(home = getVapiPaths().directory): string {
  return join(home, "secret-store.json");
}

/** The encrypted file used on machines without a working keyring. */
export function secretsFilePath(home = getVapiPaths().directory): string {
  return join(home, "secrets.json");
}

/** Reads the vault's backend pin, defaulting to the OS store when absent. */
export function readSecretBackend(home = getVapiPaths().directory): SecretBackend {
  return readSecretBackendPin(home) ?? "os";
}

export function readSecretBackendPin(home: string): SecretBackend | undefined {
  const path = secretBackendPath(home);
  try {
    const parsed = pinSchema.safeParse(JSON.parse(readFileSync(path, "utf8")) as unknown);
    if (parsed.success) return parsed.data.backend;
  } catch (error) {
    if (isMissingFile(error)) return undefined;
  }
  throw new KeystoreError(`The vAPI secret-store pin at ${path} is damaged.`);
}

/**
 * Chooses and pins a new vault's backend. macOS and Windows always use their
 * OS store, Linux uses its keyring when a probe round-trips, and every other
 * platform (Node under Termux reports "android") has no OS store at all.
 */
export async function chooseSecretBackend(options: {
  home: string;
  os: SecretStore;
  env?: NodeJS.ProcessEnv;
}): Promise<SecretBackend> {
  const env = options.env ?? process.env;
  const osWorks = await osStoreUsable(options.os);
  const path = secretBackendPath(options.home);
  return await withVaultLock(path, async () => {
    // Another setup may have finished while the OS probe was waiting.
    const pinned = readSecretBackendPin(options.home);
    if (pinned !== undefined) {
      if (pinned === "os" && !hasOsStore(options.os.platform)) {
        // Releases up to 0.16.1 pinned the OS store on platforms that have
        // none. Rewriting the pin here could race a setup on another platform
        // sharing this home, so the owner removes it.
        throw new KeystoreError(
          [
            `This vAPI home is set to use the OS secret store, which ${options.os.platform} does not have.`,
            `If vapi setup never finished here, delete ${path}, set ${FILE_SECRET_STORE_PASSWORD_ENV} (at least ${FILE_SECRET_STORE_MIN_PASSWORD} characters) and run vapi setup again.`,
          ].join(" "),
        );
      }
      return pinned;
    }
    if (await fileExists(join(options.home, "vault.json"))) return "os";

    let backend: SecretBackend;
    if (osWorks) {
      backend = "os";
    } else if (env[FILE_SECRET_STORE_PASSWORD_ENV]) {
      await createFileSecretStore({ path: secretsFilePath(options.home), env });
      backend = "file";
    } else {
      throw new KeystoreError(
        [
          `This machine has no working keyring (${options.os.description}).`,
          `Set ${FILE_SECRET_STORE_PASSWORD_ENV} (at least ${FILE_SECRET_STORE_MIN_PASSWORD} characters; in a GitHub Codespace add it as a Codespaces secret) and run vapi setup again,`,
          "or run vapi on your own computer, or connect Claude from https://api.vapinetwork.ai/connect.",
        ].join(" "),
      );
    }
    await writeJsonAtomic(path, { v: 1, backend }, { mode: 0o600 });
    return backend;
  });
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (isMissingFile(error)) return false;
    throw error;
  }
}

function hasOsStore(platform: NodeJS.Platform): boolean {
  return platform === "darwin" || platform === "win32" || platform === "linux";
}

async function osStoreUsable(store: SecretStore): Promise<boolean> {
  if (store.platform === "linux") return await osStoreWorks(store);
  return hasOsStore(store.platform);
}

async function osStoreWorks(store: SecretStore): Promise<boolean> {
  if (!store.available) return false;
  const account = `setup-probe-${randomUUID()}`;
  try {
    try {
      await store.set(account, "ok");
      return (await store.get(account)) === "ok";
    } finally {
      await store.remove(account);
    }
  } catch {
    return false;
  }
}
