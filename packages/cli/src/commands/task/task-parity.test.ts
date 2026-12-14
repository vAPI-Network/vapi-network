import { TASKS_CLIENT_VERBS, getDefaultConfig } from "@vapi-network/core";
import { createVapiServer } from "@vapi-network/mcp";
import { describe, expect, it } from "vitest";
import { type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

import { TASK_HELP } from "./task.js";

const PRIVATE_KEY = "0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef" as Hex;

describe("task interface parity", () => {
  it("keeps CLI help and MCP registration aligned with the canonical task verbs", async () => {
    const helpVerbs = [...TASK_HELP.matchAll(/^ {2}vapi task ([\w-]+)/gmu)].map(
      (match) => match[1],
    );
    expect(TASKS_CLIENT_VERBS).toEqual([
      "search",
      "show",
      "pending",
      "checkin",
      "post",
      "profile",
      "offer",
      "hire",
      "propose",
      "submit",
      "milestone",
      "cancel",
      "claim",
      "pool-claims",
      "pool-claim-file",
      "pool-allowlist",
      "pool-invites",
      "award",
      "sign",
      "fund",
      "deliver",
      "release",
      "share",
      "refund",
      "dispute",
      "counter-evidence",
      "resolve-unmatched",
      "close-rejected",
      "bump-consent-nonce",
      "prune-reviewer",
      "prune-reviewers",
      "jury",
      "vote",
      "approve-bond",
      "claim-owed",
      "reviewer-status",
      "message",
      "thread",
      "questions",
      "ask",
      "answer",
      "reply",
      "watch",
      "status",
    ]);
    expect(helpVerbs).toEqual(TASKS_CLIENT_VERBS);

    const server = createVapiServer({
      account: privateKeyToAccount(PRIVATE_KEY),
      config: getDefaultConfig({}),
      env: {},
      fetchImpl: () => Promise.reject(new Error("task parity must not use the network")),
    });
    try {
      const mcpVerbs = (await server.listTools()).tools
        .map(({ name }) => name)
        .filter((name) => name.startsWith("tasks."))
        .map((name) => name.slice("tasks.".length));
      expect(mcpVerbs).toEqual(
        TASKS_CLIENT_VERBS.map((verb) => (verb === "pool-claim-file" ? "pool-claim-media" : verb)),
      );
    } finally {
      await server.close();
    }
  });
});
