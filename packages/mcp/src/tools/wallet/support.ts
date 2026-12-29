import {
  MAX_SUPPORT_REPORT_SEND_MESSAGE_LENGTH,
  createSupportReport,
  getVapiPaths,
} from "@vapi-network/core";
import { z } from "zod";

import { asStructuredToolResult } from "../../tool-result.js";
import type { ToolResult } from "../../tool-registrar.js";

const supportReportResultSchema = z.object({
  path: z.string(),
  issueUrl: z.string(),
  reportId: z.uuid().optional(),
  responseCode: z.number().int().optional(),
  report: z.object({
    message: z.string(),
    clientVersion: z.string(),
    os: z.object({ platform: z.string(), release: z.string(), arch: z.string() }),
    node: z.string(),
    receiptIds: z.array(z.string()),
    receiptAddresses: z
      .array(
        z.object({
          receiptId: z.string(),
          payer: z.string().optional(),
          payTo: z.string().optional(),
        }),
      )
      .optional(),
  }),
});

export const supportReportTool = {
  description:
    "Write a privacy-preserving bug report locally. Upload only when send is explicitly true.",
  inputSchema: {
    message: z
      .string()
      .trim()
      .min(1)
      .max(10_000)
      .describe(
        `Report message. Sending to vAPI allows up to ${MAX_SUPPORT_REPORT_SEND_MESSAGE_LENGTH.toLocaleString("en-US")} characters after trimming.`,
      ),
    includeAddresses: z.boolean().optional(),
    send: z.boolean().optional(),
  },
  outputSchema: supportReportResultSchema,
};

/**
 * `support.report`: writes the report locally and uploads it only when `send`
 * is true. `paths` is read on every call.
 */
export function createSupportReportTool(options: {
  fetchImpl: typeof fetch;
  allowPrivateNetwork?: boolean | undefined;
  paths: {
    readonly receiptsPath?: string | undefined;
    readonly reportsDirectory?: string | undefined;
  };
}): (input: {
  message: string;
  includeAddresses?: boolean | undefined;
  send?: boolean | undefined;
}) => Promise<ToolResult> {
  return async (input) =>
    asStructuredToolResult(() =>
      createSupportReport({
        message: input.message,
        includeAddresses: input.includeAddresses,
        send: input.send,
        receiptsPath: options.paths.receiptsPath ?? getVapiPaths().receipts,
        ...(options.paths.reportsDirectory
          ? { reportsDirectory: options.paths.reportsDirectory }
          : {}),
        fetchImpl: options.fetchImpl,
        allowPrivateNetwork: options.allowPrivateNetwork,
      }),
    );
}
