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
  output(io, json, result, formatSupportReport(result));
}

function formatSupportReport(result: Awaited<ReturnType<typeof createSupportReport>>): string {
  const lines = [
    `Report: ${result.path}`,
    `Public GitHub issue link (message in the title): ${result.issueUrl}`,
  ];
  const status = result.responseCode;
  if (status !== undefined) {
    lines.push(
      status >= 200 && status < 300
        ? "Report sent to vAPI."
        : `vAPI did not accept the report (HTTP ${status}).`,
    );
  }
  return lines.join("\n");
}
