import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const SOURCE = dirname(fileURLToPath(import.meta.url));
const DISPATCHER = join(SOURCE, "cli.ts");
const ENTRY_POINTS = new Set(["bin.ts", "index.ts", "update-check.ts"]);
const RELATIVE_IMPORT = /(?:from\s+|import\s*\(\s*|import\s+)["'](\.[^"']+)["']/gu;

function sourceFiles(directory: string): string[] {
  return readdirSync(directory).flatMap((entry) => {
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return path.endsWith(".ts") && !path.endsWith(".test.ts") ? [path] : [];
  });
}

function importsOf(file: string): string[] {
  return [...readFileSync(file, "utf8").matchAll(RELATIVE_IMPORT)].flatMap(([, specifier]) => {
    const target = resolve(dirname(file), specifier!).replace(/\.js$/u, ".ts");
    if (existsSync(target)) return [target];
    const index = join(target.replace(/\.ts$/u, ""), "index.ts");
    return existsSync(index) ? [index] : [];
  });
}

describe("CLI dispatcher imports", () => {
  const graph = new Map(sourceFiles(SOURCE).map((file) => [file, importsOf(file)]));

  it("is imported only by the entry points", () => {
    const importers = [...graph]
      .filter(([, imports]) => imports.includes(DISPATCHER))
      .map(([file]) => relative(SOURCE, file))
      .sort();
    expect(importers.filter((file) => !ENTRY_POINTS.has(file))).toEqual([]);
  });

  it("sits on no import cycle", () => {
    const seen = new Set<string>();
    const pending = [...(graph.get(DISPATCHER) ?? [])];
    while (pending.length > 0) {
      const file = pending.pop()!;
      if (seen.has(file)) continue;
      seen.add(file);
      pending.push(...(graph.get(file) ?? []));
    }
    expect(seen.has(DISPATCHER)).toBe(false);
  });
});
