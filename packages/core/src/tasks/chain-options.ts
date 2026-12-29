import type { LocalAccount, PublicClient } from "viem";

import type { TasksClient } from "./client.js";
import type { PendingTransactions } from "./pending-transactions.js";
import type { ScopeBindings } from "./scope-bindings.js";
import type { TasksDurationOverrides } from "./trusted-deployments.js";
import type { TasksV2DeploymentOverrides } from "./v2-trust.js";

export type TasksChainOptions = {
  client: TasksClient;
  account: LocalAccount;
  rpcFor: (chainId: number) => PublicClient;
  pending: PendingTransactions;
  now?: () => Date;
  sleep?: (milliseconds: number) => Promise<void>;
  randomBytes?: (size: number) => Uint8Array;
  confirmations?: number;
  trustedFactories?: Record<string, string>;
  trustedV2Deployments?: TasksV2DeploymentOverrides;
  env?: NodeJS.ProcessEnv;
  onV2UntrustedOverride?: (message: string) => void;
  trustedDurations?: TasksDurationOverrides;
  bindings?: ScopeBindings;
  /** VAPI_HOME directory for sealed jury ballots (`tasks/ballots/`). */
  ballotsHome?: string;
};

export type TasksV2ReadOptions = Omit<TasksChainOptions, "account"> & {
  account: Pick<LocalAccount, "address">;
};
