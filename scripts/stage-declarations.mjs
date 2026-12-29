import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { isBuiltin } from "node:module";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

import ts from "typescript";

// TypeScript resolves against the workspace before npm's standalone manifest drops dependencies.
export async function stageDeclarations(sourceDist, publishDist, entry) {
  const program = ts.createProgram([resolve(sourceDist, entry)], {
    module: ts.ModuleKind.NodeNext,
    types: [],
  });
  const destinations = new Map();
  const dependencies = new Set();
  for (const source of program.getSourceFiles()) {
    if (program.isSourceFileDefaultLibrary(source)) continue;
    const dependencyDirectory = /^(.*\/node_modules\/(?:@[^/]+\/)?[^/]+)\//u.exec(
      source.fileName,
    )?.[1];
    // Use the consumer's Node ambient types.
    if (dependencyDirectory?.endsWith("/@types/node")) continue;
    if (dependencyDirectory) dependencies.add(dependencyDirectory);
    if (!source.isDeclarationFile)
      throw new Error(`Expected a declaration for ${source.fileName}.`);

    const path = relative(sourceDist, source.fileName);
    const local = path !== ".." && !path.startsWith(`..${sep}`);
    const name = basename(source.fileName).replace(
      /\.d\.ts$/u,
      source.impliedNodeFormat === ts.ModuleKind.CommonJS ? ".d.cts" : ".d.mts",
    );
    destinations.set(
      source.fileName,
      local ? join(publishDist, path) : join(publishDist, "types", `${destinations.size}-${name}`),
    );
  }

  const pathTo = (from, target) => {
    const path = relative(dirname(from), target).split(sep).join("/");
    return path.startsWith(".") ? path : `./${path}`;
  };

  await mkdir(join(publishDist, "types"), { recursive: true });
  for (const [file, destination] of destinations) {
    const source = program.getSourceFile(file);
    const edits = [];
    for (const specifier of source.imports ?? []) {
      if (isBuiltin(specifier.text)) continue;
      const resolved = program.getResolvedModuleFromModuleSpecifier(
        specifier,
        source,
      )?.resolvedModule;
      const target = destinations.get(resolved?.resolvedFileName);
      if (target === undefined)
        throw new Error(`Missing declaration for ${specifier.text} in ${file}.`);
      const path = pathTo(destination, target).replace(/\.d\.([cm]?)ts$/u, ".$1js");
      edits.push({ start: specifier.getStart(source) + 1, end: specifier.end - 1, path });
    }
    for (const reference of source.referencedFiles) {
      const target = destinations.get(resolve(dirname(file), reference.fileName));
      if (target === undefined)
        throw new Error(`Missing declaration reference ${reference.fileName} in ${file}.`);
      edits.push({ start: reference.pos, end: reference.end, path: pathTo(destination, target) });
    }
    let contents = source.text;
    for (const { start, end, path } of edits.sort((left, right) => right.start - left.start)) {
      contents = contents.slice(0, start) + path + contents.slice(end);
    }
    await writeFile(destination, contents);
  }

  const notices = [];
  for (const dependency of [...dependencies].sort()) {
    const { name, version, license } = JSON.parse(await readFile(join(dependency, "package.json")));
    const entries = (await readdir(dependency)).filter((entry) =>
      /^(licen[cs]e|notice|copying)(\..*)?$/iu.test(entry),
    );
    const texts = await Promise.all(
      entries.sort().map((entry) => readFile(join(dependency, entry), "utf8")),
    );
    notices.push([`${name}@${version} (${license})`, ...texts].join("\n\n"));
  }
  await writeFile(join(publishDist, "types", "THIRD-PARTY-NOTICES.txt"), notices.join("\n\n"));
}
