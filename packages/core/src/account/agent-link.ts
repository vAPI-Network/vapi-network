import { createHash, hkdfSync, randomBytes } from "node:crypto";
import { mkdir, open, readFile, stat, unlink } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { createSiweMessage } from "viem/siwe";

import { FileLockedError, writeJsonAtomic } from "../atomic-file.js";
import { appendAudit } from "../audit.js";
import { hasErrorCode, isAlreadyExists, isMissingFile } from "../errno.js";
import { discardBody, readBoundedBytes } from "../http-response.js";
import { DEVICE_NAME_PATTERN } from "../wallet/device.js";
import { decryptWithKey, encryptWithKey } from "../wallet/keystore.js";
import { createPublicFetch, describeNetworkFailure } from "../pay/net-guard.js";
import type { SecretStore } from "../wallet/secret-store.js";
import type { AgentLink, WalletName, WalletStore } from "../wallet/wallet-store.js";

export const AGENT_LINK_STATEMENT = "Link this wallet to a vAPI account as an agent.";
export const AGENT_LINK_REVOKED_MESSAGE =
  "This agent's link was revoked or has expired. Run vapi login to link it again.";
export const AGENT_NOT_LINKED_CALL_WARNING =
  "This agent is no longer linked to your vAPI account; Earn is not counting these Calls. Run `vapi login` to relink.";
export const UNCONFIRMED_REVOCATION_MESSAGE =
  "The link may still show in your vAPI account; remove it there.";

export type DeviceLinkStart = {
  clientId: string;
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string;
  expiresIn: number;
  interval: number;
  autoApproved: boolean;
};

export type AgentTokens = {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  scopes: string[];
};

export type LinkResult = {
  tokens: AgentTokens;
  owner: `0x${string}`;
  routerKey?: string;
  routerBaseUrl?: string;
  routerKeyError?: string;
};

const agentLinkErrorBrand = Symbol.for("@vapi-network/core/AgentLinkError");

export class AgentLinkError extends Error {
  readonly [agentLinkErrorBrand] = true;

  // A shared refresh can reject with an error from another bundle of core.
  static [Symbol.hasInstance](error: unknown): boolean {
    return (
      (this === AgentLinkError && error instanceof Error && agentLinkErrorBrand in error) ||
      super[Symbol.hasInstance](error)
    );
  }

  constructor(
    readonly code:
      | "access_denied"
      | "expired_token"
      | "invalid_agent_signature"
      | "invalid_scope"
      | "invalid_label"
      | "not_linked"
      | "http"
      | "invalid_response",
    message: string,
  ) {
    super(message);
    this.name = "AgentLinkError";
  }
}

const AGENT_LINK_LABEL_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;

export const DEFAULT_AGENT_SCOPES = ["mcp:call", "router.use"] as const;

/** EIP-4361 nonce: at least eight alphanumeric characters. */
const SIWE_NONCE = /^[a-zA-Z0-9]{8,}$/u;

const ALLOWED_AGENT_SCOPES = new Set<string>([
  ...DEFAULT_AGENT_SCOPES,
  "call.publish",
  "tasks:read",
  "tasks:write",
]);
const publicFetch = createPublicFetch({ allowPrivateNetwork: false });
const AGENT_REVOCATION_TIMEOUT_MS = 10_000;
/** How long starting a link may take, nonce and device authorization together. */
const START_DEVICE_LINK_TIMEOUT_MS = 20_000;
const AGENT_TOKEN_REFRESH_TIMEOUT_MS = 20_000;
/**
 * The only limit on a refresh request itself. The server rotates the refresh
 * token as soon as it receives the request, so a client that hangs up keeps a
 * token whose next use revokes the link. Callers stop waiting at their own
 * deadline; the request runs on until it answers or this limit, which stays
 * well below the five minutes after which a credential lock counts as stale.
 */
const AGENT_TOKEN_REFRESH_HARD_LIMIT_MS = 120_000;
const AGENT_TOKEN_REFRESH = "agent token refresh";

export function validateAgentLinkLabel(label: string): void {
  if (!AGENT_LINK_LABEL_PATTERN.test(label)) {
    throw new AgentLinkError(
      "invalid_label",
      "The agent link label must use lowercase letters, digits and hyphens, start with a letter or digit, and be at most 32 characters. Pass --label with a valid label.",
    );
  }
}

export async function startDeviceLink(args: {
  apiBase: string;
  account: {
    address: `0x${string}`;
    signMessage(a: { message: string }): Promise<`0x${string}`>;
  };
  label: string;
  scopes?: string[];
  routerAllowanceUsd?: number;
  device?: string;
  trustDevice?: boolean;
  bearer?: string;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  /** Upper bound for the whole start; past it the requests abort with an `http` error. */
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<DeviceLinkStart> {
  validateAgentLinkLabel(args.label);
  if (args.device !== undefined && !DEVICE_NAME_PATTERN.test(args.device)) {
    throw new AgentLinkError("http", "The device name is invalid.");
  }
  const scopes = args.scopes ?? [...DEFAULT_AGENT_SCOPES];
  if (scopes.some((scope) => !ALLOWED_AGENT_SCOPES.has(scope))) {
    throw new AgentLinkError("invalid_scope", "The requested agent scope is not allowed.");
  }

  return await withAgentDeadline(
    "agent link request",
    args.timeoutMs ?? START_DEVICE_LINK_TIMEOUT_MS,
    (signal) => requestDeviceLink(args, scopes, signal),
    { signal: args.signal, timeoutReason: "The agent link start timed out.", unrefTimer: true },
  );
}

async function requestDeviceLink(
  args: Parameters<typeof startDeviceLink>[0],
  scopes: string[],
  signal: AbortSignal,
): Promise<DeviceLinkStart> {
  const fetchImpl = args.fetchImpl ?? publicFetch;
  const api = new URL(args.apiBase);
  const nonceResponse = await safeFetch(
    fetchImpl,
    apiEndpoint(args.apiBase, "/api/auth/siwe-nonce?purpose=link"),
    { signal },
  );
  if (!nonceResponse.ok) {
    discardBody(nonceResponse);
    throw httpError("The vAPI sign-in nonce request failed.");
  }
  const noncePayload = await responseRecord(nonceResponse);
  const nonce = stringField(noncePayload, "nonce");
  // The SIWE message refuses any other nonce, so reject it as a protocol error here.
  if (nonce === undefined || !SIWE_NONCE.test(nonce)) {
    throw new AgentLinkError("invalid_response", "The vAPI sign-in nonce response was invalid.");
  }

  const message = createSiweMessage({
    domain: api.host,
    address: args.account.address,
    statement: AGENT_LINK_STATEMENT,
    uri: api.origin,
    version: "1",
    chainId: 8453,
    nonce,
    issuedAt: args.now?.() ?? new Date(),
  });
  // After the deadline nothing may be signed or sent, even by a transport that ignores aborts.
  signal.throwIfAborted();
  const signature = await args.account.signMessage({ message });
  signal.throwIfAborted();
  const response = await safeFetch(
    fetchImpl,
    apiEndpoint(args.apiBase, "/oauth/device_authorization"),
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(args.bearer === undefined ? {} : { authorization: `Bearer ${args.bearer}` }),
      },
      body: JSON.stringify({
        agent_message: message,
        agent_signature: signature,
        label: args.label,
        scope: scopes.join(" "),
        ...(args.routerAllowanceUsd === undefined
          ? {}
          : { router_allowance_usd: args.routerAllowanceUsd }),
        ...(args.device === undefined ? {} : { device: args.device }),
        ...(args.trustDevice === undefined ? {} : { trust_device: args.trustDevice }),
      }),
      ...(args.bearer === undefined ? {} : { redirect: "manual" }),
      signal,
    },
  );
  const payload = await responseRecord(response);
  if (!response.ok) throw deviceAuthorizationError(response.status, payload);

  return {
    clientId: requiredString(payload, "client_id"),
    deviceCode: requiredString(payload, "device_code"),
    userCode: requiredString(payload, "user_code"),
    verificationUri: requiredString(payload, "verification_uri"),
    verificationUriComplete: requiredString(payload, "verification_uri_complete"),
    expiresIn: requiredNumber(payload, "expires_in"),
    interval: requiredNumber(payload, "interval"),
    autoApproved: payload.auto_approved === true,
  };
}

export async function pollDeviceLink(args: {
  apiBase: string;
  start: DeviceLinkStart;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
  immediate?: boolean;
  signal?: AbortSignal;
  stopSignal?: AbortSignal;
}): Promise<LinkResult> {
  const fetchImpl = args.fetchImpl ?? publicFetch;
  const sleep = args.sleep ?? sleepFor;
  const now = args.now ?? Date.now;
  const deadline = now() + args.start.expiresIn * 1_000;
  const expiry = new AbortController();
  const expiryTimer = setTimeout(() => expiry.abort(), Math.max(0, deadline - now()));
  expiryTimer.unref();
  const signal =
    args.signal === undefined ? expiry.signal : AbortSignal.any([expiry.signal, args.signal]);
  const waitSignal =
    args.stopSignal === undefined ? signal : AbortSignal.any([signal, args.stopSignal]);
  let stopTimer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    stopTimer = setTimeout(() => expiry.abort(), AGENT_REVOCATION_TIMEOUT_MS);
  };
  args.stopSignal?.addEventListener("abort", stop, { once: true });
  let interval = args.start.interval;
  let firstPoll = true;

  try {
    while (now() < deadline && !waitSignal.aborted) {
      if (args.immediate !== true || !firstPoll) await sleep(interval * 1_000, waitSignal);
      firstPoll = false;
      if (now() >= deadline || waitSignal.aborted) break;

      const body = new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: args.start.deviceCode,
        client_id: args.start.clientId,
      });
      let response: Response;
      try {
        response = await abortable(expiry.signal, () =>
          safeFetch(fetchImpl, apiEndpoint(args.apiBase, "/oauth/token"), {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body,
            signal,
          }),
        );
      } catch (error) {
        if (expiry.signal.aborted) throw expiredLinkError();
        throw error;
      }
      const payload = await abortable(expiry.signal, () => responseRecord(response));

      if (response.ok) {
        const scope = requiredString(payload, "scope");
        const owner = requiredOwner(payload, "owner_wallet");
        return {
          tokens: {
            accessToken: requiredString(payload, "access_token"),
            refreshToken: requiredString(payload, "refresh_token"),
            expiresAt: now() + requiredNumber(payload, "expires_in") * 1_000,
            scopes: splitScopes(scope),
          },
          owner,
          ...optionalStringProperty(payload, "router_key", "routerKey"),
          ...optionalStringProperty(payload, "router_base_url", "routerBaseUrl"),
          ...optionalStringProperty(payload, "router_key_error", "routerKeyError"),
        };
      }

      const error = stringField(payload, "error");
      if (response.status === 400 && error === "authorization_pending") continue;
      if (response.status === 400 && error === "slow_down") {
        interval += 5;
        continue;
      }
      if (response.status === 400 && error === "access_denied") {
        throw new AgentLinkError("access_denied", "The owner denied the agent link.");
      }
      if (response.status === 400 && error === "expired_token") throw expiredLinkError();
      throw linkRequestError(response.status, payload);
    }
  } finally {
    args.stopSignal?.removeEventListener("abort", stop);
    clearTimeout(stopTimer);
    clearTimeout(expiryTimer);
  }

  throw expiredLinkError();
}

export async function trustedLinkBearer(args: {
  store: WalletStore;
  secrets: SecretStore;
  apiBase: string;
  exclude?: WalletName;
  fetchImpl?: typeof fetch;
  now?: () => number;
  signal?: AbortSignal;
  /** Upper bound for each wallet's token refresh request and response body. */
  timeoutMs?: number;
}): Promise<string | undefined> {
  throwIfTokenRefreshCancelled(args.signal);
  if (!args.secrets.available) return undefined;
  let origin: string;
  try {
    origin = new URL(args.apiBase).origin;
    await args.store.reload();
  } catch {
    throwIfTokenRefreshCancelled(args.signal);
    return undefined;
  }
  throwIfTokenRefreshCancelled(args.signal);

  const defaultName = args.store.defaultName;
  const names = [
    ...(defaultName === undefined ? [] : [defaultName]),
    ...args.store.names().filter((name) => name !== defaultName),
  ];
  for (const name of names) {
    if (name === args.exclude) continue;
    let bearer: string | undefined;
    try {
      bearer = await withAgentCredentialLock(args.store, `wallet:${name}`, async () => {
        await args.store.reload();
        const link = args.store.entry(name)?.link;
        if (link === undefined || new URL(link.apiBase).origin !== origin) return undefined;
        return await agentAccessToken({
          secrets: args.secrets,
          wallets: args.store,
          wallet: name,
          ...(args.fetchImpl === undefined ? {} : { fetchImpl: args.fetchImpl }),
          ...(args.now === undefined ? {} : { now: args.now }),
          ...(args.signal === undefined ? {} : { signal: args.signal }),
          ...(args.timeoutMs === undefined ? {} : { timeoutMs: args.timeoutMs }),
        });
      });
    } catch {
      // A stale link must not prevent another linked local account from being tried.
    }
    throwIfTokenRefreshCancelled(args.signal);
    if (bearer !== undefined) return bearer;
  }
  return undefined;
}

export const agentSecretAccounts = (
  wallet: WalletName,
): { tokens: string; routerStake: string; routerBalance: string } => ({
  tokens: `vapi.agent.${wallet}.tokens`,
  routerStake: `vapi.agent.${wallet}.router.stake`,
  routerBalance: `vapi.agent.${wallet}.router.balance`,
});

/** Renames a linked wallet and its name-keyed credentials as one serialized operation. */
export async function renameAgentLinkWallet(args: {
  secrets: SecretStore;
  wallets: WalletStore;
  from: string;
  to: string;
}) {
  return await args.wallets.rename(args.from, args.to, {
    secrets: args.secrets,
    serialize: async (operation) => {
      const clientId = args.wallets.entry(args.from)?.link?.clientId;
      return clientId === undefined
        ? await operation()
        : await withAgentCredentialLock(args.wallets, clientId, operation);
    },
  });
}

async function withLinkPurchaseLock<T>(
  wallets: WalletStore,
  wallet: WalletName,
  operation: () => Promise<T>,
): Promise<T> {
  try {
    return await wallets.withRouterPurchaseLock(wallet, operation);
  } catch (error) {
    if (!(error instanceof FileLockedError)) throw error;
    throw httpError("A Router purchase is in progress. Retry login or logout after it completes.");
  }
}

/**
 * Lock order: wallet → client-id → item → publish.
 * The publish lock is a leaf; acquire no other credential locks while holding it.
 * Hold it only across local reads and writes, never a network request.
 */
export async function withCredentialPublishLock<T>(
  wallets: WalletStore,
  wallet: WalletName,
  operation: () => Promise<T>,
): Promise<T> {
  const digest = createHash("sha256").update(wallet).digest("hex").slice(0, 24);
  const lockPath = `${wallets.registryPath}.${digest}.agent-publish.lock`;
  return await withCredentialLockFile(lockPath, operation);
}

export async function saveAgentLink(args: {
  secrets: SecretStore;
  wallets: WalletStore;
  wallet: WalletName;
  start: DeviceLinkStart;
  result: LinkResult;
  apiBase: string;
  label: string;
  home?: string;
}): Promise<AgentLink> {
  return await withLinkPurchaseLock(args.wallets, args.wallet, async () => {
    if (!args.secrets.available) {
      throw new Error(
        "No OS secret store is available on this machine, so the agent link cannot be stored safely. Nothing was saved.",
      );
    }

    const link: AgentLink = {
      apiBase: args.apiBase,
      clientId: args.start.clientId,
      owner: args.result.owner,
      label: args.label,
      scopes: [...args.result.tokens.scopes],
      linkedAt: new Date().toISOString(),
      ...(args.result.routerKey === undefined || args.result.routerBaseUrl === undefined
        ? {}
        : { routerBaseUrl: args.result.routerBaseUrl }),
    };

    const accounts = agentSecretAccounts(args.wallet);
    await withAgentCredentialLock(args.wallets, `wallet:${args.wallet}`, async () => {
      const item = await agentTokenItem(args, accounts.tokens);
      await withCredentialLockFile(item.lockPath, async () => {
        await withCredentialPublishLock(args.wallets, args.wallet, async () => {
          await args.wallets.reload();
          const previousLink = args.wallets.entry(args.wallet)?.link;
          const previousSecrets = await readSecretSnapshot(args.secrets, accounts);

          try {
            await safeSetSecret(
              args.secrets,
              accounts.tokens,
              JSON.stringify({ ...args.result.tokens, clientId: link.clientId }),
            );
            await writeOptionalSecret(args.secrets, accounts.routerStake, args.result.routerKey);
            // Balance keys belong to the prior owner/link generation and are never returned here.
            await writeOptionalSecret(args.secrets, accounts.routerBalance, undefined);
            await args.wallets.setLink(args.wallet, link);
          } catch (error) {
            const secretsRestored = await restoreSecretSnapshot(
              args.secrets,
              accounts,
              previousSecrets,
            );
            const metadataRestored = await restoreLinkMetadata(
              args.wallets,
              args.wallet,
              previousLink,
            );
            if (!secretsRestored || !metadataRestored) {
              // A missing link is safer than metadata that can select the wrong owner's credentials.
              await args.wallets.clearLink(args.wallet).catch(() => undefined);
              throw httpError(
                "The agent link could not be stored consistently. Local link metadata was cleared; run vapi login again.",
              );
            }
            throw error;
          }
          await clearPendingTokens(item, parseTokens(previousSecrets.tokens));
        });
      });
    });

    await appendAudit(args.home ?? args.wallets.home, {
      event: "agent.linked",
      wallet: args.wallet,
      owner: args.result.owner,
      tty: Boolean(process.stderr.isTTY),
    });
    return link;
  });
}

export async function agentAccessToken(args: {
  secrets: SecretStore;
  wallets: WalletStore;
  wallet: WalletName;
  fetchImpl?: typeof fetch;
  now?: () => number;
  signal?: AbortSignal;
  /** Upper bound for how long this caller waits for a refresh. */
  timeoutMs?: number;
}): Promise<string> {
  throwIfTokenRefreshCancelled(args.signal);
  return await resolveAgentAccessToken(args, {});
}

/**
 * The warning a paid Call from `wallet` should carry when the wallet was linked
 * as an agent and that link is gone, so Earn no longer counts its Calls.
 *
 * Cheap enough to run beside every payment: no request while the access token
 * is valid (an hour), otherwise the one shared token refresh, whose answer is
 * stored even if the caller stops waiting. A wallet that was never linked, a
 * missing secret store and being offline are not reported as an unlink.
 *
 * `payer` is the address that signs the payment when it is not the wallet's own
 * key (an injected SDK signer). The link covers only Calls paid from the linked
 * wallet's address, so another payer never gets this wallet's warning.
 */
export async function agentLinkWarning(args: {
  secrets: SecretStore;
  wallets: WalletStore;
  wallet: WalletName;
  payer?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}): Promise<string | undefined> {
  if (!args.secrets.available) return undefined;
  try {
    await args.wallets.reload();
    if (args.wallets.entry(args.wallet)?.link === undefined) return undefined;
    if (
      args.payer !== undefined &&
      (await args.wallets.readAddress(args.wallet))?.toLowerCase() !== args.payer.toLowerCase()
    ) {
      return undefined;
    }
    await agentAccessToken(args);
    return undefined;
  } catch (error) {
    return error instanceof AgentLinkError && error.code === "not_linked"
      ? AGENT_NOT_LINKED_CALL_WARNING
      : undefined;
  }
}

export async function agentFetch(
  args: {
    secrets: SecretStore;
    wallets: WalletStore;
    wallet: WalletName;
    fetchImpl?: typeof fetch;
    now?: () => number;
  },
  url: string,
  init?: RequestInit,
): Promise<Response> {
  return await agentFetchWithin(args, url, init, undefined);
}

/**
 * The revocation deadline spans remote requests and waiting for refreshes.
 * The shared refresh continues under its own deadline.
 */
async function agentFetchWithin(
  args: Parameters<typeof agentFetch>[0],
  url: string,
  init: RequestInit | undefined,
  revocationSignal: AbortSignal | undefined,
): Promise<Response> {
  const fetchImpl = args.fetchImpl ?? publicFetch;
  const accessToken = await resolveAgentAccessToken(args, { revocationSignal });
  const response = await abortable(revocationSignal, () =>
    safeAgentFetch(fetchImpl, url, withBearer(init, accessToken)),
  );
  if (response.status !== 401) return response;

  const refreshedToken = await resolveAgentAccessToken(args, {
    rejectedAccessToken: accessToken,
    revocationSignal,
  });
  const refreshedResponse = await abortable(revocationSignal, () =>
    safeAgentFetch(fetchImpl, url, withBearer(init, refreshedToken)),
  );
  if (refreshedResponse.status === 401) {
    throw new AgentLinkError("not_linked", AGENT_LINK_REVOKED_MESSAGE);
  }
  return refreshedResponse;
}

async function revocationConfirmed(response: Response, signal: AbortSignal): Promise<boolean> {
  if (response.status !== 200) {
    discardBody(response);
    return false;
  }
  const bytes = await readBoundedBytes(response, 256 * 1024, { signal });
  if (!bytes) return false;
  const result: unknown = JSON.parse(new TextDecoder().decode(bytes));
  return (
    isRecord(result) &&
    result.derivedStateCleanup === "complete" &&
    result.routerCleanup === "complete"
  );
}

export async function revokeUnstoredAgentLink(args: {
  apiBase: string;
  accessToken: string;
  fetchImpl?: typeof fetch;
}): Promise<boolean> {
  return await withAgentDeadline(
    "pending agent link revocation",
    AGENT_REVOCATION_TIMEOUT_MS,
    async (signal) => {
      const response = await safeAgentFetch(
        args.fetchImpl ?? publicFetch,
        apiEndpoint(args.apiBase, "/api/agents/self"),
        withBearer({ method: "DELETE", redirect: "error", signal }, args.accessToken),
      );
      return await revocationConfirmed(response, signal);
    },
    {},
  ).catch(() => false);
}

export async function forgetAgentLink(args: {
  secrets: SecretStore;
  wallets: WalletStore;
  wallet: WalletName;
  fetchImpl?: typeof fetch;
  home?: string;
  revocationTimeoutMs?: number;
}): Promise<boolean | null> {
  return await withLinkPurchaseLock(args.wallets, args.wallet, async () => {
    await args.wallets.reload();
    const link = args.wallets.entry(args.wallet)?.link;
    if (!link) return null;
    if (!args.secrets.available)
      throw httpError(
        "The OS secret store is unavailable. Local credentials could not be removed.",
      );
    let confirmed = false;
    const deadline = new AbortController();
    const timer = setTimeout(
      () => deadline.abort(),
      args.revocationTimeoutMs ?? AGENT_REVOCATION_TIMEOUT_MS,
    );
    try {
      const response = await agentFetchWithin(
        args,
        apiEndpoint(link.apiBase, "/api/agents/self"),
        { method: "DELETE", redirect: "error", signal: deadline.signal },
        deadline.signal,
      );
      confirmed = await revocationConfirmed(response, deadline.signal);
    } catch {
      // Remote revocation is best effort. Local secrets must still be removed.
    } finally {
      clearTimeout(timer);
    }

    const accounts = agentSecretAccounts(args.wallet);
    await withAgentCredentialLock(args.wallets, `wallet:${args.wallet}`, async () => {
      const item = await agentTokenItem(args, accounts.tokens);
      await withCredentialPublishLock(args.wallets, args.wallet, async () => {
        const stored = parseTokens(await safeGetSecret(args.secrets, accounts.tokens));
        if (stored?.clientId === undefined || stored.clientId === link.clientId) {
          await removeSecretAccounts(args.secrets, accounts);
          await clearPendingTokens(item, stored);
        }
        await args.wallets.clearLink(args.wallet);
      });
    });
    await appendAudit(args.home ?? args.wallets.home, {
      event: "agent.unlinked",
      wallet: args.wallet,
      owner: link.owner,
      tty: Boolean(process.stderr.isTTY),
    });
    return confirmed;
  });
}

async function resolveAgentAccessToken(
  args: Parameters<typeof agentAccessToken>[0],
  options: { rejectedAccessToken?: string; revocationSignal?: AbortSignal | undefined },
): Promise<string> {
  await args.wallets.reload();
  const link = args.wallets.entry(args.wallet)?.link;
  if (link === undefined || !args.secrets.available) throw notLinkedError();
  const item = await agentTokenItem(args, agentSecretAccounts(args.wallet).tokens);
  const state = await readAgentTokens(args.secrets, item);
  if (
    !state.recovery &&
    state.paths.size === 0 &&
    !belongsToAnotherLink(state.tokens, link.clientId)
  ) {
    const tokens = state.tokens;
    if (tokens === undefined) throw notLinkedError();
    if (tokens.revoked) throw new AgentLinkError("not_linked", AGENT_LINK_REVOKED_MESSAGE);
    if (options.rejectedAccessToken === undefined && freshAccess(tokens, args.now ?? Date.now)) {
      return tokens.accessToken;
    }
  }

  const signal = options.revocationSignal ?? args.signal;
  throwIfTokenRefreshCancelled(signal);
  const shared = sharedRefresh(args, item, link.clientId, options.rejectedAccessToken);
  return await withAgentDeadline(
    AGENT_TOKEN_REFRESH,
    args.timeoutMs ?? AGENT_TOKEN_REFRESH_TIMEOUT_MS,
    async () => await shared,
    { signal },
  );
}

// Core can appear in more than one self-contained package bundle.
type AgentRefreshState = {
  inFlightRefreshes: Map<string, Promise<string>>;
  pendingInMemory: Map<string, PendingTokens>;
};
const agentRefreshState = Symbol.for("@vapi-network/core/agent-refresh-state");
const processState = globalThis as unknown as Record<symbol, AgentRefreshState | undefined>;
const { inFlightRefreshes, pendingInMemory } = (processState[agentRefreshState] ??= {
  inFlightRefreshes: new Map<string, Promise<string>>(),
  pendingInMemory: new Map<string, PendingTokens>(),
});

/**
 * One refresh per agent in this process, shared by every caller whatever made
 * it refresh, and detached from each: a caller that aborts or times out only
 * stops waiting for it. A caller whose access token was rejected and who gets
 * that same token back from a shared refresh starts a forced one after it.
 */
function sharedRefresh(
  args: Parameters<typeof agentAccessToken>[0],
  item: AgentTokenItem,
  clientId: string,
  rejectedAccessToken: string | undefined,
): Promise<string> {
  const key = [args.wallets.registryPath, item.key, clientId].join("\0");
  const running = inFlightRefreshes.get(key);
  if (running !== undefined) {
    const joined = running.then((token) =>
      rejectedAccessToken !== undefined && token === rejectedAccessToken
        ? sharedRefresh(args, item, clientId, rejectedAccessToken)
        : token,
    );
    // A caller that gave up before it waited never handles this promise.
    void joined.catch(() => undefined);
    return joined;
  }
  const refresh: Promise<string> = refreshAgentTokens(
    args,
    item,
    clientId,
    rejectedAccessToken,
  ).finally(() => {
    // Removed before anyone sees the result, so a forced follow-up starts fresh.
    if (inFlightRefreshes.get(key) === refresh) inFlightRefreshes.delete(key);
  });
  inFlightRefreshes.set(key, refresh);
  void refresh.catch(() => undefined);
  return refresh;
}

/**
 * Whether a request is the agent token refresh. A transport wrapper that adds a
 * caller's deadline or cancellation must leave this request alone: vAPI rotates
 * the refresh token when it receives it, so cutting it off ends the link.
 */
export function isAgentTokenRequest(input: RequestInfo | URL): boolean {
  try {
    return new URL(input instanceof Request ? input.url : input).pathname === "/oauth/token";
  } catch {
    return false;
  }
}

async function refreshAgentTokens(
  args: Parameters<typeof agentAccessToken>[0],
  item: AgentTokenItem,
  clientId: string,
  rejectedAccessToken: string | undefined,
): Promise<string> {
  const now = args.now ?? Date.now;
  return await withRefreshItemLock(args.wallets, item, clientId, async () => {
    const { link, state, current } = await withCredentialPublishLock(
      args.wallets,
      args.wallet,
      async () => {
        await args.wallets.reload();
        const link = args.wallets.entry(args.wallet)?.link;
        if (link === undefined) throw notLinkedError();
        if (link.clientId !== clientId) throw linkChangedError();
        const state = await readAgentTokens(args.secrets, item);
        const current = state.tokens;
        if (current === undefined) throw notLinkedError();
        if (
          belongsToAnotherLink(state.stored, clientId) ||
          belongsToAnotherLink(current, clientId)
        ) {
          throw otherLinkError();
        }
        await adoptPendingTokens(args.secrets, item, state, current);
        return { link, state, current };
      },
    );
    if (current.revoked) throw new AgentLinkError("not_linked", AGENT_LINK_REVOKED_MESSAGE);
    if (
      rejectedAccessToken === undefined
        ? freshAccess(current, now)
        : current.accessToken !== "" && current.accessToken !== rejectedAccessToken
    ) {
      return current.accessToken;
    }

    const refreshToken = current.refreshToken;
    if (refreshToken === undefined) throw notLinkedError();

    const { response, payload } = await withAgentDeadline(
      AGENT_TOKEN_REFRESH,
      AGENT_TOKEN_REFRESH_HARD_LIMIT_MS,
      async (signal) => {
        const response = await safeFetch(
          args.fetchImpl ?? publicFetch,
          apiEndpoint(link.apiBase, "/oauth/token"),
          {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
              grant_type: "refresh_token",
              refresh_token: refreshToken,
              client_id: clientId,
            }),
            signal,
          },
        );
        return { response, payload: await responseRecord(response) };
      },
      { unrefTimer: true },
    );
    if (!response.ok) {
      if (response.status === 400 && stringField(payload, "error") === "invalid_grant") {
        await rememberRevokedLink(args, item, clientId, current, state, refreshToken);
        throw new AgentLinkError("not_linked", AGENT_LINK_REVOKED_MESSAGE);
      }
      throw httpError("The vAPI agent token refresh failed.");
    }

    const rotated = rotatedRefreshToken(payload);
    const accessToken = stringField(payload, "access_token");
    const expiresIn = numberField(payload, "expires_in");
    const expiresAt = expiresIn === undefined ? undefined : now() + expiresIn * 1_000;
    const scope = stringField(payload, "scope");
    const valid =
      accessToken !== undefined &&
      accessToken !== "" &&
      expiresAt !== undefined &&
      Number.isFinite(expiresAt) &&
      (rotated === undefined
        ? scope !== ""
        : accessToken.trim() !== "" &&
          expiresIn !== undefined &&
          expiresIn >= 0 &&
          Boolean(scope?.trim()));
    if (rotated === undefined && !valid) throw invalidResponseError();
    const refreshed: ParsedAgentTokens = {
      accessToken: valid ? accessToken : "",
      refreshToken: rotated ?? refreshToken,
      expiresAt: valid ? expiresAt : 0,
      scopes: scope && scope.trim() ? splitScopes(scope) : current.scopes,
      clientId,
    };

    // Keep the rotated pair recoverable through a crash or a partial store write.
    const pending = recoveryForRefresh(item, state, refreshToken, refreshed);
    const path = pendingPath(item.directory, pending.anchor);
    const sealed = await sealPendingTokens(item, path, pending);
    let checkedLink = false;
    try {
      await withCredentialPublishLock(args.wallets, args.wallet, async () => {
        await args.wallets.reload();
        checkedLink = true;
        const latest = args.wallets.entry(args.wallet)?.link;
        let discard: AgentLinkError | undefined;
        if (latest === undefined) discard = notLinkedError();
        else if (latest.clientId !== clientId) discard = linkChangedError();

        // A failed read leaves ownership unknown. Keep the sealed pair for recovery.
        const raw = discard
          ? undefined
          : await safeGetSecret(args.secrets, item.account).catch(() => null);
        if (raw !== null && belongsToAnotherLink(parseTokens(raw), clientId)) {
          discard = otherLinkError();
        }
        if (discard !== undefined) {
          await unlink(path).catch(() => undefined);
          throw discard;
        }
        if (raw !== null && (await tryStoreTokens(args.secrets, item.account, refreshed))) {
          await discardPendingTokens(item, state.paths.add(path));
        } else if (!sealed) {
          retainPendingTokens(item, pending);
        }
      });
    } catch (error) {
      if (!checkedLink && !sealed) retainPendingTokens(item, pending);
      throw error;
    }
    if (!valid) throw invalidResponseError();
    return refreshed.accessToken;
  });
}

/** Records invalid_grant while this refresh still holds the item lock. */
async function rememberRevokedLink(
  args: Parameters<typeof agentAccessToken>[0],
  item: AgentTokenItem,
  clientId: string,
  sent: ParsedAgentTokens,
  state: AgentTokenState,
  refreshToken: string,
): Promise<void> {
  await withCredentialPublishLock(args.wallets, args.wallet, async () => {
    await args.wallets.reload();
    if (args.wallets.entry(args.wallet)?.link?.clientId !== clientId) return;
    const latest = await readAgentTokens(args.secrets, item);
    if (
      belongsToAnotherLink(latest.stored, clientId) ||
      belongsToAnotherLink(latest.tokens, clientId) ||
      latest.tokens?.refreshToken !== refreshToken ||
      latest.tokens.accessToken !== sent.accessToken
    ) {
      return;
    }
    const revoked: ParsedAgentTokens = {
      accessToken: sent.accessToken,
      refreshable: false,
      revoked: true,
      expiresAt: 0,
      scopes: sent.scopes,
      clientId,
    };
    if (await tryStoreTokens(args.secrets, item.account, revoked)) {
      await discardPendingTokens(item, state.paths);
      return;
    }
    const pending = recoveryForRefresh(item, state, refreshToken, revoked);
    if (!(await sealPendingTokens(item, pendingPath(item.directory, pending.anchor), pending))) {
      retainPendingTokens(item, pending);
    }
  }).catch(() => undefined);
}

async function withAgentDeadline<T>(
  request: string,
  timeoutMs: number,
  operation: (signal: AbortSignal) => Promise<T>,
  options: {
    signal?: AbortSignal | undefined;
    timeoutReason?: string;
    unrefTimer?: boolean;
  },
): Promise<T> {
  const timedOut = new Error(options.timeoutReason ?? `The ${request} timed out.`);
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(timedOut), timeoutMs);
  // A stalled refresh needs to reject and release its credential locks before Node exits.
  if (options.unrefTimer) timer.unref();
  const signal =
    options.signal === undefined
      ? deadline.signal
      : AbortSignal.any([deadline.signal, options.signal]);
  try {
    return await abortable(signal, () => operation(signal));
  } catch (error) {
    // The combined signal keeps the first reason, so a later caller abort cannot hide the timeout.
    if (signal.reason === timedOut) {
      const seconds = Math.max(1, Math.ceil(timeoutMs / 1_000));
      throw httpError(
        `vAPI did not answer the ${request} within ${seconds} second${seconds === 1 ? "" : "s"}.`,
      );
    }
    if (signal.aborted && error === signal.reason) throw agentRequestCancelled(request);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function agentRequestCancelled(request: string): AgentLinkError {
  return httpError(`The vAPI ${request} was cancelled.`);
}

function throwIfTokenRefreshCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw agentRequestCancelled(AGENT_TOKEN_REFRESH);
}

/** Bound injected transports too, even when they ignore the abort signal. */
async function abortable<T>(
  signal: AbortSignal | undefined,
  operation: () => Promise<T>,
): Promise<T> {
  if (signal === undefined) return await operation();
  signal.throwIfAborted();
  let onAbort: () => void = () => undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([operation(), aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

type AgentSecretAccountSet = ReturnType<typeof agentSecretAccounts>;

type SecretSnapshot = {
  tokens?: string;
  routerStake?: string;
  routerBalance?: string;
};

async function readSecretSnapshot(
  secrets: SecretStore,
  accounts: AgentSecretAccountSet,
): Promise<SecretSnapshot> {
  const [tokens, routerStake, routerBalance] = await Promise.all([
    safeGetSecret(secrets, accounts.tokens),
    safeGetSecret(secrets, accounts.routerStake),
    safeGetSecret(secrets, accounts.routerBalance),
  ]);
  return {
    ...(tokens === undefined ? {} : { tokens }),
    ...(routerStake === undefined ? {} : { routerStake }),
    ...(routerBalance === undefined ? {} : { routerBalance }),
  };
}

async function restoreSecretSnapshot(
  secrets: SecretStore,
  accounts: AgentSecretAccountSet,
  snapshot: SecretSnapshot,
): Promise<boolean> {
  try {
    await writeOptionalSecret(secrets, accounts.tokens, snapshot.tokens);
    await writeOptionalSecret(secrets, accounts.routerStake, snapshot.routerStake);
    await writeOptionalSecret(secrets, accounts.routerBalance, snapshot.routerBalance);
    return true;
  } catch {
    return false;
  }
}

async function restoreLinkMetadata(
  wallets: WalletStore,
  wallet: WalletName,
  link: AgentLink | undefined,
): Promise<boolean> {
  try {
    if (link === undefined) await wallets.clearLink(wallet);
    else await wallets.setLink(wallet, link);
    return true;
  } catch {
    return false;
  }
}

async function writeOptionalSecret(
  secrets: SecretStore,
  account: string,
  value: string | undefined,
): Promise<void> {
  if (value === undefined) await safeRemoveSecret(secrets, account);
  else await safeSetSecret(secrets, account, value);
}

async function removeSecretAccounts(
  secrets: SecretStore,
  accounts: AgentSecretAccountSet,
): Promise<void> {
  await safeRemoveSecret(secrets, accounts.tokens);
  await safeRemoveSecret(secrets, accounts.routerStake);
  await safeRemoveSecret(secrets, accounts.routerBalance);
}

/** Serializes reads and writes of one agent link's credentials across processes. */
export async function withAgentCredentialLock<T>(
  wallets: WalletStore,
  clientId: string,
  operation: () => Promise<T>,
): Promise<T> {
  const digest = createHash("sha256").update(clientId).digest("hex").slice(0, 24);
  const lockPath = `${wallets.registryPath}.${digest}.agent-link.lock`;
  return await withCredentialLockFile(lockPath, operation);
}

type AgentTokenItem = {
  account: string;
  directory: string;
  otherDirectory: string | undefined;
  key: string;
  lockPath: string;
};

async function agentTokenItem(
  args: Pick<Parameters<typeof agentAccessToken>[0], "secrets" | "wallets">,
  account: string,
): Promise<AgentTokenItem> {
  const configured = args.secrets.lockDirectory;
  const sharedDirectory = configured === undefined ? undefined : resolve(configured);
  const shared =
    sharedDirectory !== undefined &&
    (await mkdir(sharedDirectory, { recursive: true, mode: 0o700 }).then(
      () => true,
      () => false,
    ));
  const localDirectory = resolve(dirname(args.wallets.registryPath));
  const directory = shared ? sharedDirectory : localDirectory;
  const alternate = shared ? localDirectory : sharedDirectory;
  const key = `${directory}\0${account}`;
  const digest = createHash("sha256").update(key).digest("hex");
  return {
    account,
    directory,
    otherDirectory: alternate === directory ? undefined : alternate,
    key,
    lockPath: join(directory, `${digest}.agent-item.lock`),
  };
}

async function withRefreshItemLock<T>(
  wallets: WalletStore,
  item: AgentTokenItem,
  clientId: string,
  operation: () => Promise<T>,
): Promise<T> {
  return await withAgentCredentialLock(wallets, clientId, async () =>
    withCredentialLockFile(item.lockPath, operation),
  );
}

async function withCredentialLockFile<T>(
  lockPath: string,
  operation: () => Promise<T>,
): Promise<T> {
  await mkdir(dirname(lockPath), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + 30_000;
  let handle: FileHandle | undefined;

  while (!handle) {
    try {
      handle = await open(lockPath, "wx", 0o600);
    } catch (error) {
      if (!isAlreadyExists(error)) throw error;
      await removeStaleCredentialLock(lockPath);
      if (Date.now() >= deadline) {
        throw httpError("Timed out waiting to update the agent credentials.");
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  try {
    return await operation();
  } finally {
    await handle.close().catch(() => undefined);
    await unlink(lockPath).catch(() => undefined);
  }
}

async function removeStaleCredentialLock(path: string): Promise<void> {
  try {
    const metadata = await stat(path);
    if (Date.now() - metadata.mtimeMs > 5 * 60_000) await unlink(path);
  } catch {
    // Another waiter may have removed it, or a transient stat failed. Retry the lock itself.
  }
}

async function safeGetSecret(secrets: SecretStore, account: string): Promise<string | undefined> {
  try {
    return await secrets.get(account);
  } catch {
    throw httpError("The agent tokens could not be read from the OS secret store.");
  }
}

async function safeSetSecret(secrets: SecretStore, account: string, value: string): Promise<void> {
  try {
    await secrets.set(account, value);
  } catch {
    throw httpError("The agent credentials could not be stored in the OS secret store.");
  }
}

async function safeRemoveSecret(secrets: SecretStore, account: string): Promise<void> {
  try {
    await secrets.remove(account);
  } catch {
    throw httpError("The agent credentials could not be removed from the OS secret store.");
  }
}

type ParsedAgentTokens = Omit<AgentTokens, "refreshToken"> & {
  refreshToken?: string;
  refreshable?: false;
  clientId?: string;
  /** vAPI answered a refresh with invalid_grant; see rememberRevokedLink. */
  revoked?: true;
};

function parseTokens(value: string | undefined): ParsedAgentTokens | undefined {
  if (value === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  const accessToken = stringField(parsed, "accessToken");
  const refreshToken = stringField(parsed, "refreshToken") || undefined;
  const clientId = stringField(parsed, "clientId");
  const refreshable = parsed.refreshable;
  const expiresAt = numberField(parsed, "expiresAt");
  const scopes = parsed.scopes;
  if (
    accessToken === undefined ||
    (accessToken === "" &&
      (expiresAt !== 0 || (refreshToken === undefined && parsed.revoked !== true))) ||
    expiresAt === undefined ||
    !Array.isArray(scopes) ||
    scopes.some((scope) => typeof scope !== "string") ||
    (refreshToken === undefined ? refreshable !== false : refreshable === false)
  ) {
    return undefined;
  }
  return {
    accessToken,
    ...(clientId === undefined ? {} : { clientId }),
    ...(refreshToken === undefined ? { refreshable: false as const } : { refreshToken }),
    ...(refreshToken === undefined && parsed.revoked === true ? { revoked: true as const } : {}),
    expiresAt,
    scopes: scopes as string[],
  };
}

function freshAccess(tokens: ParsedAgentTokens, now: () => number): boolean {
  return tokens.accessToken !== "" && tokens.expiresAt - 60_000 > now();
}

function belongsToAnotherLink(tokens: ParsedAgentTokens | undefined, clientId: string): boolean {
  return tokens?.clientId !== undefined && tokens.clientId !== clientId;
}

function otherLinkError(): AgentLinkError {
  return new AgentLinkError(
    "not_linked",
    "Your wallet name was linked to a different agent link by another vAPI home on this machine. Run vapi login here or use a different wallet name.",
  );
}

function linkChangedError(): AgentLinkError {
  return httpError("The agent link changed during the token refresh. Retry the request.");
}

type PendingTokens = { anchor: string; tokens: ParsedAgentTokens };
type AgentTokenState = {
  stored: ParsedAgentTokens | undefined;
  tokens: ParsedAgentTokens | undefined;
  paths: Set<string>;
  invalidPaths: string[];
  recovery?: PendingTokens | undefined;
};

function pendingPath(directory: string, refreshToken: string): string {
  const digest = createHash("sha256").update(refreshToken).digest("hex").slice(0, 24);
  return join(directory, "agent-pending", `${digest}.json`);
}

function pendingPaths(item: AgentTokenItem, refreshToken: string): string[] {
  const paths = [pendingPath(item.directory, refreshToken)];
  if (item.otherDirectory !== undefined) paths.push(pendingPath(item.otherDirectory, refreshToken));
  return paths;
}

function pendingKey(refreshToken: string, salt: Buffer): Buffer {
  return Buffer.from(
    hkdfSync("sha256", refreshToken, salt, "vapi-network agent token recovery", 32),
  );
}

async function openPendingTokens(
  path: string,
  refreshToken: string,
  alternateDirectory: boolean,
): Promise<ParsedAgentTokens | null | undefined> {
  let contents: string;
  try {
    contents = await readFile(path, "utf8");
  } catch (error) {
    if (isMissingFile(error) || hasErrorCode(error, "ENOTDIR")) return undefined;
    if (alternateDirectory && (hasErrorCode(error, "EACCES") || hasErrorCode(error, "EPERM"))) {
      return undefined;
    }
    if (hasErrorCode(error, "EISDIR")) return null;
    throw httpError("The pending agent credentials could not be read.");
  }
  try {
    const sealed: unknown = JSON.parse(contents);
    if (!isRecord(sealed)) return null;
    const { salt, nonce, tag, ciphertext } = sealed;
    if (
      typeof salt !== "string" ||
      typeof nonce !== "string" ||
      typeof tag !== "string" ||
      typeof ciphertext !== "string"
    ) {
      return null;
    }
    return (
      parseTokens(
        decryptWithKey(pendingKey(refreshToken, Buffer.from(salt, "base64")), {
          nonce: Buffer.from(nonce, "base64"),
          tag: Buffer.from(tag, "base64"),
          ciphertext: Buffer.from(ciphertext, "base64"),
        }).toString("utf8"),
      ) ?? null
    );
  } catch {
    return null;
  }
}

async function readPendingTokens(
  item: AgentTokenItem,
  stored: ParsedAgentTokens | undefined,
): Promise<AgentTokenState> {
  const state: AgentTokenState = { stored, tokens: stored, paths: new Set(), invalidPaths: [] };
  const remembered = pendingInMemory.get(item.key);
  // Several rotations may be sealed before the store accepts a write. Follow the
  // chain starting at the refresh token that is still in the store.
  while (true) {
    const refreshToken = state.tokens?.refreshToken;
    if (
      remembered !== undefined &&
      (state.tokens === undefined || refreshToken === remembered.anchor)
    ) {
      for (const path of pendingPaths(item, remembered.anchor)) state.paths.add(path);
      state.tokens = remembered.tokens;
      state.recovery = remembered;
      break;
    }
    if (refreshToken === undefined) break;
    const paths = pendingPaths(item, refreshToken);
    if (paths.some((path) => state.paths.has(path))) break;
    let tokens: ParsedAgentTokens | undefined;
    for (const [index, path] of paths.entries()) {
      const recovered = await openPendingTokens(path, refreshToken, index !== 0);
      if (recovered === undefined) continue;
      state.paths.add(path);
      if (recovered === null) state.invalidPaths.push(path);
      else tokens ??= recovered;
    }
    if (tokens === undefined) break;
    state.tokens = tokens;
    state.recovery = { anchor: refreshToken, tokens };
  }
  return state;
}

async function readAgentTokens(
  secrets: SecretStore,
  item: AgentTokenItem,
): Promise<AgentTokenState> {
  const raw = await safeGetSecret(secrets, item.account).catch((error: unknown) => {
    if (!pendingInMemory.has(item.key)) throw error;
    return undefined;
  });
  return await readPendingTokens(item, parseTokens(raw));
}

async function discardPendingTokens(item: AgentTokenItem, paths: Set<string>): Promise<void> {
  pendingInMemory.delete(item.key);
  await Promise.all([...paths].map(async (path) => await unlink(path).catch(() => undefined)));
  paths.clear();
}

async function clearPendingTokens(item: AgentTokenItem, stored: ParsedAgentTokens | undefined) {
  const state = await readPendingTokens(item, stored).catch(() => undefined);
  await discardPendingTokens(item, state?.paths ?? new Set());
}

async function adoptPendingTokens(
  secrets: SecretStore,
  item: AgentTokenItem,
  state: AgentTokenState,
  current: ParsedAgentTokens,
): Promise<void> {
  for (const path of state.invalidPaths) {
    await unlink(path).catch(() => undefined);
    state.paths.delete(path);
  }
  if (state.recovery === undefined) return;
  try {
    await safeSetSecret(secrets, item.account, JSON.stringify(current));
  } catch {
    return;
  }
  await discardPendingTokens(item, state.paths);
  state.recovery = undefined;
}

async function tryStoreTokens(
  secrets: SecretStore,
  account: string,
  tokens: ParsedAgentTokens,
): Promise<boolean> {
  const value = JSON.stringify(tokens);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (attempt > 0) await delay(attempt * 5);
    try {
      await safeSetSecret(secrets, account, value);
      return true;
    } catch {
      // The refresh token was used. Keep trying to commit its replacement.
    }
  }
  return false;
}

function recoveryForRefresh(
  item: AgentTokenItem,
  state: AgentTokenState,
  refreshToken: string,
  tokens: ParsedAgentTokens,
): PendingTokens {
  // If the sent token was only in memory, seal to the last disk-reachable token
  // so another process can recover even without the missing intermediate record.
  const remembered = pendingInMemory.get(item.key);
  const anchor =
    remembered !== undefined && state.recovery === remembered ? remembered.anchor : refreshToken;
  return { anchor, tokens };
}

async function sealPendingTokens(
  item: AgentTokenItem,
  path: string,
  { anchor, tokens }: PendingTokens,
): Promise<boolean> {
  try {
    const salt = randomBytes(32);
    const sealed = encryptWithKey(pendingKey(anchor, salt), Buffer.from(JSON.stringify(tokens)));
    await writeJsonAtomic(path, {
      salt: salt.toString("base64"),
      nonce: sealed.nonce.toString("base64"),
      tag: sealed.tag.toString("base64"),
      ciphertext: sealed.ciphertext.toString("base64"),
    });
    pendingInMemory.delete(item.key);
    return true;
  } catch {
    return false;
  }
}

function retainPendingTokens(item: AgentTokenItem, pending: PendingTokens): never {
  pendingInMemory.set(item.key, pending);
  throw httpError(
    "The refreshed agent credentials could not be stored. The link may need vapi login.",
  );
}

function withBearer(init: RequestInit | undefined, accessToken: string): RequestInit {
  const headers = new Headers(init?.headers);
  headers.set("authorization", `Bearer ${accessToken}`);
  return { ...init, headers };
}

async function safeFetch(
  fetchImpl: typeof fetch,
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  try {
    return await fetchImpl(input, init);
  } catch (error) {
    throw httpError(`The vAPI agent link request failed: ${networkFailure(error, input)}`);
  }
}

async function safeAgentFetch(
  fetchImpl: typeof fetch,
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  try {
    return await fetchImpl(input, init);
  } catch (error) {
    throw httpError(`The vAPI agent request failed: ${networkFailure(error, input)}`);
  }
}

function networkFailure(error: unknown, input: RequestInfo | URL): string {
  let url: URL;
  try {
    url = new URL(input instanceof Request ? input.url : input);
  } catch {
    return "the request did not reach vAPI.";
  }
  return describeNetworkFailure(error, url);
}

function deviceAuthorizationError(
  status: number,
  payload: Record<string, unknown>,
): AgentLinkError {
  const error = stringField(payload, "error");
  if (status === 401 && error === "invalid_agent_signature") {
    return new AgentLinkError(
      "invalid_agent_signature",
      "The agent wallet signature was rejected.",
    );
  }
  if (status === 400 && error === "invalid_scope") {
    return new AgentLinkError("invalid_scope", "The requested agent scope is not allowed.");
  }
  return linkRequestError(status, payload);
}

const SERVER_ERROR_CODE = /^[a-z][a-z0-9_]{0,31}$/u;

/**
 * Names the HTTP status and the server's error code, so a refused link can be
 * told apart from a rate limit or a proxy answering in vAPI's place. Only an
 * error code of at most 32 lowercase letters, digits and underscores is
 * repeated. Sentences, descriptions and any other field of the response never
 * are, because this message reaches terminals and MCP clients.
 */
function linkRequestError(status: number, payload: Record<string, unknown>): AgentLinkError {
  const code = stringField(payload, "error");
  const detail =
    code !== undefined && SERVER_ERROR_CODE.test(code)
      ? `HTTP ${status}, ${code}`
      : `HTTP ${status}`;
  const hint =
    status === 429 ? " Too many link requests; wait a few minutes and run vapi login again." : "";
  return httpError(`The vAPI agent link request failed (${detail}).${hint}`);
}

function notLinkedError(): AgentLinkError {
  return new AgentLinkError("not_linked", "Run vapi login first.");
}

function expiredLinkError(): AgentLinkError {
  return new AgentLinkError(
    "expired_token",
    "The agent link request expired. Run vapi login again.",
  );
}

function httpError(message: string): AgentLinkError {
  return new AgentLinkError("http", message);
}

/**
 * The service answered with success but the body breaks the link protocol.
 * Kept apart from `http` (unreachable or refused) because after the owner
 * approves, a broken success must fail loudly instead of passing for an outage.
 */
function invalidResponseError(): AgentLinkError {
  return new AgentLinkError("invalid_response", "The vAPI agent link response was invalid.");
}

function apiEndpoint(apiBase: string, path: string): string {
  return new URL(path, new URL(apiBase).origin).toString();
}

/**
 * A failed response often has no JSON body (a gateway or proxy error page), so
 * it reads as an empty record and the caller reports the HTTP status. Only a
 * successful response must be a JSON object.
 */
async function responseRecord(response: Response): Promise<Record<string, unknown>> {
  let text: string;
  try {
    text = await response.text();
  } catch {
    // The body stream failed: a transport outage, not a protocol error.
    if (!response.ok) return {};
    throw httpError("The vAPI agent link response was cut off.");
  }
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    if (!response.ok) return {};
    throw invalidResponseError();
  }
  if (!isRecord(payload)) {
    if (!response.ok) return {};
    throw invalidResponseError();
  }
  return payload;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
}

function numberField(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function requiredString(record: Record<string, unknown>, key: string): string {
  const value = stringField(record, key);
  if (value === undefined || value === "") throw invalidResponseError();
  return value;
}

/** A refresh may rotate the refresh token; an empty one is a protocol error, not "keep the old". */
function rotatedRefreshToken(record: Record<string, unknown>): string | undefined {
  const rotated = stringField(record, "refresh_token");
  if (rotated === "") throw invalidResponseError();
  return rotated;
}

function requiredNumber(record: Record<string, unknown>, key: string): number {
  const value = numberField(record, key);
  if (value === undefined) throw invalidResponseError();
  return value;
}

function requiredOwner(record: Record<string, unknown>, key: string): `0x${string}` {
  const value = requiredString(record, key);
  if (!value.startsWith("0x")) throw invalidResponseError();
  return value as `0x${string}`;
}

function optionalStringProperty<Key extends string>(
  record: Record<string, unknown>,
  source: string,
  target: Key,
): Partial<Record<Key, string>> {
  const value = stringField(record, source);
  return value === undefined ? {} : ({ [target]: value } as Record<Key, string>);
}

function splitScopes(scope: string): string[] {
  return scope.split(/\s+/u).filter(Boolean);
}

async function sleepFor(milliseconds: number, signal?: AbortSignal): Promise<void> {
  try {
    await delay(milliseconds, undefined, { signal });
  } catch (error) {
    if (!signal?.aborted) throw error;
  }
}
