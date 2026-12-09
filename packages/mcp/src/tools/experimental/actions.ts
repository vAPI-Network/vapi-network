import { actions } from "../../actions/register.js";
import { accountsSend } from "./accounts.js";
import { swarmAgentActions } from "./swarm-agent.js";
import { swarmActions } from "./swarm.js";

export const experimentalActions = [accountsSend, ...swarmActions, ...swarmAgentActions] as const;

export const registeredActions = [...actions, ...experimentalActions] as const;

export function findAction(name: string): (typeof registeredActions)[number] | undefined {
  return registeredActions.find((action) => action.name === name);
}
