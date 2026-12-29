import { discardBody, readBoundedBytes } from "./http-response.js";
import { z } from "zod";
import { mkdir, writeFile } from "node:fs/promises";
import { arch, platform, release } from "node:os";
import { join } from "node:path";

import { isAlreadyExists } from "./errno.js";
import { DEFAULT_REGISTRY_URL, getVapiPaths } from "./config.js";
import {
  createPublicFetch,
  describeNetworkFailure,
  NetworkGuardError,
  type LookupFn,
} from "./pay/net-guard.js";
import { readReceipts } from "./pay/receipts.js";

export const VAPI_CLIENT_VERSION = "0.23.0";
export const MAX_SUPPORT_REPORT_SEND_MESSAGE_LENGTH = 2_000;

export type SupportSystemInfo = {
  platform: string;
  release: string;
  arch: string;
  node: string;
};

export type SupportReport = {
  message: string;
  clientVersion: string;
  os: {
    platform: string;
    release: string;
    arch: string;
  };
  node: string;
  receiptIds: string[];
  receiptAddresses?: Array<{
    receiptId: string;
    payer?: string;
    payTo?: string;
  }>;
};

export type CreateSupportReportOptions = {
  message: string;
  includeAddresses?: boolean;
  send?: boolean;
  reportsDirectory?: string;
  receiptsPath?: string;
  clientVersion?: string;
  now?: Date;
  systemInfo?: SupportSystemInfo;
  registryUrl?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  allowPrivateNetwork?: boolean;
  lookup?: LookupFn;
};

export type CreateSupportReportResult = {
  path: string;
  issueUrl: string;
  report: SupportReport;
  responseCode?: number;
  reportId?: string;
};

/** Write a privacy-preserving support report locally and optionally upload it. */
export async function createSupportReport(
  options: CreateSupportReportOptions,
): Promise<CreateSupportReportResult> {
  const message = options.message.trim();
  if (!message) throw new Error("Support report message must not be empty.");
  if (options.send && message.length > MAX_SUPPORT_REPORT_SEND_MESSAGE_LENGTH) {
    throw new Error(
      `Support report message exceeds the ${MAX_SUPPORT_REPORT_SEND_MESSAGE_LENGTH.toLocaleString("en-US")}-character limit for sending (${message.length.toLocaleString("en-US")} characters). Send the report in parts.`,
    );
  }

  const paths = getVapiPaths();
  const reportsDirectory = options.reportsDirectory ?? join(paths.directory, "reports");
  const receipts = await readReceipts(options.receiptsPath ?? paths.receipts, { limit: 5 });
  const system = options.systemInfo ?? defaultSystemInfo();
  const report: SupportReport = {
    message,
    clientVersion: options.clientVersion ?? VAPI_CLIENT_VERSION,
    os: {
      platform: system.platform,
      release: system.release,
      arch: system.arch,
    },
    node: system.node,
    receiptIds: receipts.map(({ id }) => id),
    ...(options.includeAddresses
      ? {
          receiptAddresses: receipts.flatMap((receipt) => {
            const payer = receipt.payer;
            const payTo = receipt.quote?.payTo;
            if (payer === undefined && payTo === undefined) return [];
            return [
              {
                receiptId: receipt.id,
                ...(payer === undefined ? {} : { payer }),
                ...(payTo === undefined ? {} : { payTo }),
              },
            ];
          }),
        }
      : {}),
  };

  const now = options.now ?? new Date();
  const timestamp = now.toISOString();
  await mkdir(reportsDirectory, { recursive: true, mode: 0o700 });
  const serialized = `${JSON.stringify(report, null, 2)}\n`;
  const path = await writeNewReport(
    join(reportsDirectory, sanitizeTimestamp(timestamp)),
    serialized,
  );

  const issueUrl = buildSupportIssueUrl(message, report.clientVersion);
  if (!options.send) return { path, issueUrl, report };

  const env = options.env ?? process.env;
  const registryUrl =
    options.registryUrl?.trim() || env.VAPI_REGISTRY_URL?.trim() || DEFAULT_REGISTRY_URL;
  const fetchImpl =
    options.fetchImpl ??
    createPublicFetch({
      allowPrivateNetwork: options.allowPrivateNetwork ?? false,
      ...(options.lookup === undefined ? {} : { lookup: options.lookup }),
    });
  let response: Response;
  let endpoint: URL | undefined;
  try {
    endpoint = supportEndpoint(registryUrl);
    response = await fetchImpl(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: serialized,
    });
  } catch (error) {
    const reason = !endpoint
      ? "Invalid registry URL."
      : error instanceof NetworkGuardError && error.reason === "blocked"
        ? error.message
        : describeNetworkFailure(error, endpoint, env);
    throw new Error("Report saved at " + path + ". Upload failed: " + reason);
  }
  const result = { path, issueUrl, report, responseCode: response.status };
  if (!response.ok) {
    discardBody(response);
    return result;
  }
  try {
    const bytes = await readBoundedBytes(response, 4096, { signal: AbortSignal.timeout(1000) });
    if (bytes) {
      const parsed = z
        .object({ ok: z.literal(true), reportId: z.uuid() })
        .safeParse(JSON.parse(new TextDecoder().decode(bytes)));
      if (parsed.success) return { ...result, reportId: parsed.data.reportId };
    }
  } catch {
    // The upload already succeeded. Its acknowledgement is optional.
  }
  return result;
}

export function buildSupportIssueUrl(message: string, version = VAPI_CLIENT_VERSION): string {
  return (
    "https://github.com/vAPI-Network/vapi-network/issues/new?template=bug.yml" +
    `&title=${encodeURIComponent(message)}` +
    `&version=${encodeURIComponent(version)}`
  );
}

function defaultSystemInfo(): SupportSystemInfo {
  return {
    platform: platform(),
    release: release(),
    arch: arch(),
    node: process.version,
  };
}

/** Reports from the same millisecond share a timestamp, so later ones get `-2`, `-3` and so on. */
async function writeNewReport(base: string, contents: string): Promise<string> {
  for (let copy = 1; ; copy += 1) {
    const path = `${base}${copy === 1 ? "" : `-${copy}`}.json`;
    try {
      await writeFile(path, contents, { encoding: "utf8", mode: 0o600, flag: "wx" });
      return path;
    } catch (error) {
      if (!isAlreadyExists(error)) throw error;
    }
  }
}

function sanitizeTimestamp(timestamp: string): string {
  return timestamp.replace(/[:.]/g, "-");
}

function supportEndpoint(registryUrl: string): URL {
  const endpoint = new URL(registryUrl);
  endpoint.search = "";
  endpoint.hash = "";
  const prefix = endpoint.pathname === "/" ? "" : endpoint.pathname.replace(/\/+$/, "");
  endpoint.pathname = `${prefix}/api/support/reports`;
  return endpoint;
}
