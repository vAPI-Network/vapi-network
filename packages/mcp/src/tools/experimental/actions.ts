import { callInspect, callPay, callSearch } from "../../actions/call.js";
import { callRead } from "../../actions/call-read.js";
import { accountsSend } from "./accounts.js";
import { swarmAgentActions } from "./swarm-agent.js";
import { swarmActions } from "./swarm.js";

export const experimentalActions = [accountsSend, ...swarmActions, ...swarmAgentActions] as const;

// Public `actions` order is part of the SDK surface; keep main's positions.
export const registeredActions = [
  callSearch,
  callInspect,
  callPay,
  accountsSend,
  ...swarmActions,
  callRead,
  ...swarmAgentActions,
] as const;

export function findAction(name: string): (typeof registeredActions)[number] | undefined {
  return registeredActions.find((action) => action.name === name);
}
