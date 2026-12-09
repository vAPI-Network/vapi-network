import type {
  AgentProfile,
  MarketplaceDiscoveryPage,
  RunBudget,
  RunRef,
  VapiConfig,
} from "@vapi-network/core";

import type { CallToolInput, CallToolResult } from "../tools/call/call.js";
import type { InspectToolInput, InspectToolResult } from "../tools/call/inspect.js";
import type { MarketplaceSearchInput } from "../tools/call/search.js";
import type { CallReadInput, CallReadOutput } from "./call-read-schema.js";

export type ActionSurface = "cli" | "mcp" | "agent";

export type SwarmRunScope = {
  name: string;
  treasury: string;
  member: string;
  depth: 0 | 1;
  draw: RunBudget;
};

export type ActionRunState = {
  ref?: RunRef;
  swarm?: SwarmRunScope;
  searchedRefs: Set<string>;
  inspected: Map<string, InspectToolResult>;
  paidOrigins: Set<string>;
};

export function createRunState(): ActionRunState {
  return {
    searchedRefs: new Set<string>(),
    inspected: new Map<string, InspectToolResult>(),
    paidOrigins: new Set<string>(),
  };
}

export function inspectionCacheKey(input: Pick<InspectToolInput, "id" | "endpoint">): string {
  return JSON.stringify([input.id, input.endpoint ?? null]);
}

export type CallPort = {
  search(input: MarketplaceSearchInput): Promise<MarketplaceDiscoveryPage>;
  inspect(input: InspectToolInput): Promise<InspectToolResult>;
  pay(input: CallToolInput & { wallet?: string }): Promise<{ wallet: string } & CallToolResult>;
  read?(input: CallReadInput): Promise<CallReadOutput>;
};

// tools/experimental/context.ts merges the send and swarm ports into this interface.
export interface ActionContext {
  config: VapiConfig;
  fetch?: typeof fetch;
  clock: () => Date;
  call: CallPort;
  caps?: { perCallUsd: number; perDayUsd?: string };
  askOwner?: (question: {
    action: string;
    reason: string;
    ref?: string;
    priceUsd?: number;
  }) => Promise<boolean>;
  journal?: {
    decided?: (action: string, decision: string) => void | Promise<void>;
  };
  caller: {
    surface: ActionSurface;
    profile?: AgentProfile;
    run?: ActionRunState;
  };
}
