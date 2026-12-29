import { createSupportReport, getVapiPaths } from "@vapi-network/core";

import { parseArguments, requiredPositional } from "../../args.js";
import { loadCommandFetch, output, type CliDependencies, type CliIo } from "../../cli-context.js";

export async function reportCommand(
  argv: string[],
  json: boolean,
  io: CliIo,
  dependencies: CliDependencies,
): Promise<void> {
  const parsed = parseArguments(argv, {
    valueOptions: new Set(),
    booleanOptions: new Set(["--include-addresses", "--send"]),
    maximumPositionals: 1,
  });
  const message = requiredPositional(
    parsed.positionals[0],
    '"<what happened>"',
    'Usage: vapi report "<what happened>" [--include-addresses] [--send] [--json]\n' +
      "--send sends the report privately to vAPI, and the GitHub link opens a public issue with the message in its title.",
  );
  const paths = getVapiPaths();
  const send = parsed.has("--send");
  const result = await createSupportReport({
    message,
    includeAddresses: parsed.has("--include-addresses"),
    send,
    receiptsPath: paths.receipts,
    ...(send ? { fetchImpl: await loadCommandFetch(dependencies) } : {}),
  });
  if (
    result.responseCode !== undefined &&
    (result.responseCode < 200 || result.responseCode >= 300)
  )
    throw new Error(
      "Report saved at " +
        result.path +
        ". vAPI did not accept the report (HTTP " +
        result.responseCode +
        ").",
    );
  output(io, json, result, formatSupportReport(result));
}

function formatSupportReport(result: Awaited<ReturnType<typeof createSupportReport>>): string {
  const lines = [
    `Report: ${result.path}`,
    `Public GitHub issue link (message in the title): ${result.issueUrl}`,
  ];
  if (result.responseCode !== undefined) lines.push("Report sent to vAPI.");
  if (result.reportId) lines.push("Report ID: " + result.reportId);
  return lines.join("\n");
}
