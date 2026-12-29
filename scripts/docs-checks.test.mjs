import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { absoluteReadmeLinks } from "./readme-links.mjs";

const repositoryRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const STYLE = "# Rules\n\nBanned words: delve, leverage.\n";

function fixture(script, files) {
  const root = mkdtempSync(join(tmpdir(), "vapi-docs-"));
  mkdirSync(join(root, "scripts"));
  copyFileSync(join(repositoryRoot, "scripts", script), join(root, "scripts", script));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  execFileSync("git", ["init", "-q"], { cwd: root });
  const result = spawnSync(process.execPath, [join(root, "scripts", script)], {
    cwd: root,
    encoding: "utf8",
  });
  rmSync(root, { recursive: true, force: true });
  return result;
}

test("copy lint covers docs/experimental, docs/contributing and examples/experimental", () => {
  const result = fixture("lint-copy.mjs", {
    "docs/contributing/STYLE.md": STYLE,
    "docs/experimental/agents.md": "Agents delve.\n",
    "docs/contributing/releasing.md": "Releases leverage tags.\n",
    "examples/experimental/agent.md": "This script will delve.\n",
  });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /docs\/experimental\/agents\.md:1: banned word: delve/u);
  assert.match(result.stdout, /docs\/contributing\/releasing\.md:1: banned word: leverage/u);
  assert.match(result.stdout, /examples\/experimental\/agent\.md:1: banned word: delve/u);
  assert.doesNotMatch(result.stdout, /STYLE\.md/u);
});

test("link check passes resolvable links and ignores code", () => {
  const result = fixture("check-links.mjs", {
    "README.md": [
      "# Title",
      "",
      "[guide](./docs/guide.md#read-vapi-router-usage) [self](#title) [dir](./docs)",
      "`[skip](./missing.md)`",
      "```",
      "[skip](./missing.md)",
      "```",
      "[external](https://example.com/missing.md)",
    ].join("\n"),
    "docs/guide.md": "# Guide\n\n## Read `vapi router usage`\n",
  });
  assert.equal(result.stdout.trim(), "Link check passed: 2 markdown files.");
  assert.equal(result.status, 0);
});

test("link check reports missing files, missing anchors and dead repository URLs", () => {
  const url = "https://github.com/vAPI-Network/vapi-network/blob/main";
  const result = fixture("check-links.mjs", {
    "README.md": [
      "# Title",
      "",
      "[gone](./docs/wallets.md)",
      "[anchor](./docs/guide.md#nope)",
      "[self](#missing)",
      `[npm](${url}/docs/tasks-coverage.md)`,
      `[npm anchor](${url}/docs/guide.md#also-missing)`,
    ].join("\n"),
    "docs/guide.md": "# Guide\n",
    ".github/ISSUE_TEMPLATE/config.yml": `url: ${url}/docs/code.md\n`,
  });
  assert.equal(result.status, 1);
  for (const expected of [
    "README.md:3: missing file docs/wallets.md",
    "README.md:4: missing anchor #nope in docs/guide.md",
    "README.md:5: missing anchor #missing in README.md",
    "README.md:6: missing file docs/tasks-coverage.md",
    "README.md:7: missing anchor #also-missing in docs/guide.md",
    ".github/ISSUE_TEMPLATE/config.yml:1: missing file docs/code.md",
  ]) {
    assert.ok(result.stdout.includes(expected), `${expected}\n${result.stdout}`);
  }
});

test("the README stays short and leaves experimental features out", () => {
  const readme = readFileSync(join(repositoryRoot, "README.md"), "utf8");
  assert.ok(readme.split("\n").length < 150);
  assert.doesNotMatch(readme, /\b(swarms?|distribute|sweep|sub-accounts?|vapi agent)\b/iu);
});

test("the npm README links to GitHub instead of relative paths", () => {
  const base = "https://github.com/vAPI-Network/vapi-network";
  assert.equal(
    absoluteReadmeLinks(
      "[a](./docs/mcp.md#tools) [b](./examples) [c](LICENSE) [d](https://x.test) [e](#help)",
      repositoryRoot,
    ),
    `[a](${base}/blob/main/docs/mcp.md#tools) [b](${base}/tree/main/examples) ` +
      `[c](${base}/blob/main/LICENSE) [d](https://x.test) [e](#help)`,
  );
  const readme = readFileSync(join(repositoryRoot, "README.md"), "utf8");
  assert.doesNotMatch(absoluteReadmeLinks(readme, repositoryRoot), /\]\((?!https:)/u);
});
