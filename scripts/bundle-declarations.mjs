import { readdir, rm } from "node:fs/promises";
import { isBuiltin } from "node:module";
import { join, resolve } from "node:path";

import { rollup } from "rollup";
import { dts } from "rollup-plugin-dts";
import ts from "typescript";

const compilerOptions = {
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  target: ts.ScriptTarget.ES2022,
};

/**
 * Replaces the staged declaration files with one self-contained file per typed export, plus the
 * chunks they share. A published package has no dependencies, so a declaration that imports
 * another package would resolve to `any` for the people who install it.
 */
export async function bundleDeclarations({ packageRoot, publishRoot, exports }) {
  const entries = Object.values(exports).flatMap(({ types }) => (types ? [types] : []));
  if (entries.length === 0) return;

  const bundle = await rollup({
    input: Object.fromEntries(
      entries.map((path) => [path.replace(/^\.\//u, ""), resolve(packageRoot, path)]),
    ),
    plugins: [resolveTypes(), dts({ respectExternal: true, compilerOptions })],
    onwarn({ message }) {
      // Rollup's hints about cycles and import order do not apply to types. An import that does
      // not resolve throws below. A module augmentation is the one thing a bundle drops: the
      // experimental tools use one to add optional ports to ActionContext, which stay out.
      if (message.includes("declare module") && !message.includes("actions/context.js"))
        throw new Error(`Bundling declarations: ${message}`);
    },
  });
  try {
    await removeDeclarations(publishRoot);
    await bundle.write({
      dir: publishRoot,
      format: "es",
      entryFileNames: "[name]",
      chunkFileNames: "dist/chunks/types-[hash].d.ts",
    });
  } finally {
    await bundle.close();
  }
}

function resolveTypes() {
  return {
    name: "resolve-types",
    resolveId(specifier, importer) {
      if (importer === undefined) return null;
      if (isBuiltin(specifier)) return { id: specifier, external: true };
      const { resolvedModule } = ts.resolveModuleName(specifier, importer, compilerOptions, ts.sys);
      if (!resolvedModule) throw new Error(`Cannot resolve types of ${specifier} in ${importer}.`);
      return resolvedModule.resolvedFileName;
    },
  };
}

async function removeDeclarations(root) {
  const files = await readdir(root, { recursive: true });
  await Promise.all(
    files
      .filter((file) => /\.d\.ts(?:\.map)?$/u.test(file))
      .map((file) => rm(join(root, file), { force: true })),
  );
}
