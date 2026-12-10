import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it } from "vitest";

import { writeJsonAtomic } from "../atomic-file.js";
import { BASE_MAINNET_CAIP2 } from "../pay/x402-networks.js";
import type { SwarmFile } from "./swarm.js";
import { assertSwarmWorkersStopped } from "./swarm-workers.js";

it("allows dissolution past a legacy running worker and preserves its files", async () => {
  const home = await mkdtemp(join(tmpdir(), "vapi-swarm-workers-"));
  try {
    const swarm: SwarmFile = {
      v: 1,
      name: "team",
      device: "test-device",
      network: BASE_MAINNET_CAIP2,
      createdAt: "2026-09-30T10:00:00.000Z",
      treasury: {
        account: "team-treasury",
        steps: { creating: false, created: true, capped: true, linked: false },
      },
      members: [],
      policy: {
        strategy: "even",
        treasuryCaps: { perCallAtomic: "5000000", perDayAtomic: "20000000" },
      },
    };
    const directory = join(home, "runs");
    const runId = `run_${"a".repeat(24)}`;
    const runPath = join(directory, `${runId}.json`);
    const sidecarPath = join(directory, `${runId}.railway.json`);
    const worker = {
      v: 1,
      runId,
      kind: "railway",
      state: "running",
      member: { account: "team-lead-1", swarm: swarm.name },
      handle: { ref: "sbx_old" },
    };
    const sidecar = {
      v: 1,
      runId,
      swarm: swarm.name,
      account: "team-lead-1",
      state: "running",
      sandboxId: "sbx_old",
    };
    await mkdir(directory);
    await writeJsonAtomic(runPath, worker);
    await writeJsonAtomic(sidecarPath, sidecar);

    await expect(assertSwarmWorkersStopped(home, swarm)).resolves.toBeUndefined();
    expect(JSON.parse(await readFile(runPath, "utf8"))).toEqual(worker);
    expect(JSON.parse(await readFile(sidecarPath, "utf8"))).toEqual(sidecar);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
