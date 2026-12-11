import assert from "node:assert/strict";
import { test } from "node:test";

import { flattenExports } from "./pack-smoke.mjs";

test("a string export supplies the main runtime entry", () => {
  assert.deepEqual(flattenExports("./dist/index.js"), [
    { subpath: ".", runtime: true, typesTargets: [] },
  ]);
});

test("main export conditions collect runtime and nested type targets", () => {
  assert.deepEqual(
    flattenExports({
      import: { types: "./dist/import.d.ts", default: "./dist/index.js" },
      types: { node: "./dist/node.d.ts", default: "./dist/index.d.ts" },
    }),
    [
      {
        subpath: ".",
        runtime: true,
        typesTargets: ["./dist/import.d.ts", "./dist/node.d.ts", "./dist/index.d.ts"],
      },
    ],
  );
});

test("subpath exports skip package metadata and null targets and keep type-only entries", () => {
  assert.deepEqual(
    flattenExports({
      ".": "./dist/index.js",
      "./package.json": "./package.json",
      "./blocked": null,
      "./unavailable": { import: null, types: null },
      "./types": { import: null, types: "./dist/types.d.ts" },
      "./fallback": [null, { default: "./dist/fallback.js" }],
    }),
    [
      { subpath: ".", runtime: true, typesTargets: [] },
      { subpath: "./types", runtime: false, typesTargets: ["./dist/types.d.ts"] },
      { subpath: "./fallback", runtime: true, typesTargets: [] },
    ],
  );
  assert.deepEqual(flattenExports(null), []);
});

test("an unsupported subpath pattern fails with its name", () => {
  assert.throws(
    () => flattenExports({ "./features/*": "./dist/features/*.js" }),
    /unsupported export pattern "\.\/features\/\*"/u,
  );
});
