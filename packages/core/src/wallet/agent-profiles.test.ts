import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  agentProfileSchema,
  createAgentProfileSchema,
  listAgentProfiles,
  type AgentProfileInput,
} from "./agent-profiles.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function temporaryHome(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return join(directory, "home");
}

function profile(overrides: Partial<AgentProfileInput> = {}): AgentProfileInput {
  return {
    version: 1,
    name: "researcher",
    wallet: "researcher",
    model: "openai/gpt-5",
    instructions: "Research carefully and cite sources.",
    createdAt: "2026-09-23T10:00:00.000Z",
    ...overrides,
  };
}

describe("agent profile schema and listing", () => {
  it("returns an empty list when the agents directory is missing", async () => {
    await expect(
      listAgentProfiles(await temporaryHome("vapi-agent-profile-missing-list-")),
    ).resolves.toEqual([]);
  });

  it("builds a schema from a tool list that accepts exactly those names", () => {
    const schema = createAgentProfileSchema(["call.search", "call.read"]);

    expect(schema.parse(profile()).tools).toEqual(["call.search", "call.read"]);
    expect(schema.parse({ ...profile(), tools: ["call.read"] }).tools).toEqual(["call.read"]);
    expect(() => schema.parse({ ...profile(), tools: ["call.pay"] })).toThrow();
    expect(() => createAgentProfileSchema([])).toThrow("at least one registered tool");
  });

  it("rejects an unknown grant", () => {
    expect(() => agentProfileSchema.parse({ ...profile(), grants: ["spend"] })).toThrow();
  });
});
