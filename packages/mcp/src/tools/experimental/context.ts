import type { TransferResult } from "@vapi-network/core";

import type { AccountsSendInput } from "./accounts.js";
import type { DetachedRunSummary, DetachedSwarmRunResult } from "./agent/runtime.js";
import type { SwarmRunInput, SwarmRunResult } from "./agent/swarm-run.js";
import type {
  SwarmAddInput,
  SwarmDissolveInput,
  SwarmDissolveOutput,
  SwarmFundInput,
  SwarmFundOutput,
  SwarmLeaveInput,
  SwarmLeaveOutput,
  SwarmRebalanceInput,
  SwarmRebalanceOutput,
  SwarmSetupInput,
  SwarmSetupOutput,
  SwarmStatusInput,
  SwarmStatusOutput,
} from "./swarm.js";

export type SwarmRunActionInput = SwarmRunInput & { detach?: boolean };
export type SwarmRunActionResult = SwarmRunResult | DetachedSwarmRunResult;
export type SwarmRunsInput = { name: string };
export type SwarmRunsResult = { swarm: string; runs: DetachedRunSummary[] };

export type AccountsPort = {
  send(input: AccountsSendInput): Promise<TransferResult>;
};

export type SwarmPort = {
  setup(input: SwarmSetupInput): Promise<SwarmSetupOutput>;
  add(input: SwarmAddInput): Promise<SwarmSetupOutput>;
  leave(input: SwarmLeaveInput): Promise<SwarmLeaveOutput>;
  fund(input: SwarmFundInput): Promise<SwarmFundOutput>;
  rebalance(input: SwarmRebalanceInput): Promise<SwarmRebalanceOutput>;
  status(input: SwarmStatusInput): Promise<SwarmStatusOutput>;
  dissolve(input: SwarmDissolveInput): Promise<SwarmDissolveOutput>;
};

declare module "../../actions/context.js" {
  interface ActionContext {
    accounts?: AccountsPort;
    swarm?: SwarmPort;
    swarmRun?: { run(input: SwarmRunActionInput): Promise<SwarmRunActionResult> };
    swarmRuns?: { list(input: SwarmRunsInput): Promise<SwarmRunsResult> };
  }
}
