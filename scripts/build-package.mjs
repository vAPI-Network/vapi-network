import { spawn } from "node:child_process";
import { rm } from "node:fs/promises";
import { createRequire, isBuiltin } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

const packageRoot = process.cwd();
const repositoryRoot = resolve(packageRoot, "../..");
const entries = Object.fromEntries(
  process.argv.slice(2).map((argument) => {
    const separator = argument.indexOf("=");
    if (separator <= 0 || separator === argument.length - 1) {
      throw new Error(`Expected build entry as name=path; received ${JSON.stringify(argument)}.`);
    }
    return [argument.slice(0, separator), argument.slice(separator + 1)];
  }),
);

if (Object.keys(entries).length === 0) {
  throw new Error("At least one build entry is required.");
}

await rm(resolve(packageRoot, "dist"), { recursive: true, force: true });
const require = createRequire(import.meta.url);
await run(process.execPath, [
  require.resolve("typescript/bin/tsc"),
  "-p",
  resolve(packageRoot, "tsconfig.build.json"),
]);

const result = await build({
  absWorkingDir: packageRoot,
  entryPoints: entries,
  outdir: "dist",
  bundle: true,
  platform: "node",
  format: "esm",
  // Entries share modules through chunks instead of each bundling its own copy.
  splitting: true,
  chunkNames: "chunks/[name]-[hash]",
  target: "node22",
  sourcemap: true,
  sourcesContent: false,
  legalComments: "none",
  metafile: true,
  packages: "bundle",
  plugins: [nativeWebSocket()],
});

const leakedRuntimeImports = Object.entries(result.metafile.outputs).flatMap(([output, metadata]) =>
  metadata.imports
    .filter((dependency) => dependency.external && !isBuiltin(dependency.path))
    .map((dependency) => `${output}: ${dependency.path}`),
);
if (leakedRuntimeImports.length > 0) {
  throw new Error(
    `Build left package imports in self-contained dist:\n${leakedRuntimeImports.join("\n")}`,
  );
}

// A module bundled into two outputs runs twice: each copy has its own classes
// and state, so `instanceof` fails for an error thrown through another entry.
const outputsByInput = new Map();
for (const [output, metadata] of Object.entries(result.metafile.outputs)) {
  for (const input of Object.keys(metadata.inputs)) {
    outputsByInput.set(input, [...(outputsByInput.get(input) ?? []), output]);
  }
}
const duplicatedModules = [...outputsByInput]
  .filter(([, outputs]) => outputs.length > 1)
  .map(([input, outputs]) => `${input}: ${outputs.join(", ")}`);
if (duplicatedModules.length > 0) {
  throw new Error(
    `Build bundled ${duplicatedModules.length} module(s) into more than one output:\n${duplicatedModules.slice(0, 20).join("\n")}`,
  );
}

/**
 * Code splitting keeps every dynamic-import target as a chunk, including
 * viem's unused WebSocket transport, which loads `ws` through isows.
 */
function nativeWebSocket() {
  const shim = fileURLToPath(new URL("./shims/isows.mjs", import.meta.url));
  return {
    name: "native-websocket",
    setup(build) {
      build.onResolve({ filter: /^isows$/ }, () => ({ path: shim }));
    },
  };
}

async function run(command, args) {
  await new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { cwd: repositoryRoot, stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) {
        resolvePromise();
        return;
      }
      reject(new Error(`${command} failed with ${signal ? `signal ${signal}` : `exit ${code}`}.`));
    });
  });
}
