import { activeAgentMarker, type AgentMarker } from "@vapi-network/core";

import { getEnvironment, isStdinInteractive, type CliDependencies } from "./cli-context.js";

type PersonDecision = { allowed: true } | { allowed: false; reason: string; marker?: AgentMarker };

export function personAtTerminal(dependencies: CliDependencies): PersonDecision {
  const marker = activeAgentMarker(getEnvironment(dependencies));
  if (marker !== undefined) {
    return { allowed: false, marker, reason: `${marker} is set, so this is an agent session.` };
  }
  if (!isStdinInteractive(dependencies)) {
    return { allowed: false, reason: "Standard input is not a terminal." };
  }
  return { allowed: true };
}
