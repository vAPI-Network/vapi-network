import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repositoryRoot = dirname(dirname(fileURLToPath(import.meta.url)));

export function flattenExports(exports) {
  const targets =
    exports && Object.keys(exports).some((key) => key.startsWith("."))
      ? Object.entries(exports)
      : [[".", exports]];

  return targets.flatMap(([subpath, target]) => {
    if (subpath === "./package.json") return [];
    if (subpath.includes("*")) throw new Error(`unsupported export pattern "${subpath}"`);

    const entry = { subpath, runtime: false, typesTargets: [] };
    collect(target, false);
    return entry.runtime || entry.typesTargets.length > 0 ? [entry] : [];

    function collect(value, types) {
      if (typeof value === "string") {
        if (types) entry.typesTargets.push(value);
        else entry.runtime = true;
      } else if (value && typeof value === "object") {
        for (const [condition, nested] of Object.entries(value)) {
          collect(nested, types || condition === "types");
        }
      }
    }
  });
}

async function readManifest(directory) {
  return JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
}

function run(label, command, args, cwd, env) {
  try {
    return execFileSync(command, args, {
      cwd,
      env,
      encoding: "utf8",
      timeout: 60_000,
      killSignal: "SIGKILL",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    const stderr = error.stderr?.trim();
    const output = [error.stdout?.trim(), stderr].filter(Boolean).join("\n");
    const detail =
      error.code === "ETIMEDOUT"
        ? "timed out after 60 seconds"
        : (/^\w*Error(?: \[.*?\])?: .+$/mu.exec(stderr ?? "")?.[0] ?? error.message.split("\n")[0]);
    throw new Error(`${label}: ${detail}${output ? `\n${output}` : ""}`, { cause: error });
  }
}

async function smoke() {
  const packCheck = await readFile(join(repositoryRoot, "scripts", "pack-check.mjs"), "utf8");
  const expectedVersion = /^const EXPECTED_VERSION = "([^"]+)";\r?$/mu.exec(packCheck)?.[1];
  if (!expectedVersion)
    throw new Error("could not find EXPECTED_VERSION in scripts/pack-check.mjs");

  const temporaryParent = await realpath(tmpdir());
  const repository = await realpath(repositoryRoot);
  if (temporaryParent === repository || temporaryParent.startsWith(repository + sep)) {
    throw new Error("the system temporary directory must be outside the repository");
  }
  const temporaryRoot = await mkdtemp(join(temporaryParent, "vapi-pack-smoke-"));
  try {
    const tarballs = join(temporaryRoot, "tarballs");
    const home = join(temporaryRoot, "home");
    const vapiHome = join(temporaryRoot, "vapi");
    const offlineEndpoint = "http://[::1]:1";
    for (const directory of [tarballs, home, vapiHome]) await mkdir(directory);
    const env = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      TMPDIR: temporaryRoot,
      TMP: temporaryRoot,
      TEMP: temporaryRoot,
      VAPI_HOME: vapiHome,
      VAPI_REGISTRY_URL: offlineEndpoint,
      BASE_RPC_URL: offlineEndpoint,
      NODE_PATH: "",
      NODE_COMPILE_CACHE: join(temporaryRoot, "node-compile-cache"),
      npm_config_userconfig: join(home, ".npmrc"),
      npm_config_cache: join(temporaryRoot, "npm-cache"),
      npm_config_offline: "true",
      npm_config_update_notifier: "false",
      npm_config_audit: "false",
      npm_config_fund: "false",
      npm_config_ignore_scripts: "true",
    };

    const packagesRoot = join(repositoryRoot, "packages");
    const directories = await readdir(packagesRoot, { withFileTypes: true });
    let checked = 0;
    for (const directory of directories.sort((left, right) =>
      left.name.localeCompare(right.name),
    )) {
      if (!directory.isDirectory()) continue;
      const packageRoot = join(packagesRoot, directory.name);
      let source;
      try {
        source = await readManifest(packageRoot);
      } catch (error) {
        if (error.code === "ENOENT") continue;
        throw error;
      }
      if (source.private === true) continue;

      const publishRoot = join(packageRoot, "publish");
      try {
        await stat(join(publishRoot, "package.json"));
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
        throw new Error(`${source.name} has no staged manifest. Run pnpm pack:check first.`, {
          cause: error,
        });
      }

      const project = join(temporaryRoot, `project-${directory.name}`);
      await mkdir(project);
      await writeFile(join(project, "package.json"), '{"private":true}\n');
      const [report] = JSON.parse(
        run(
          `${source.name} npm pack`,
          "npm",
          ["pack", "--ignore-scripts", "--json", "--pack-destination", tarballs, publishRoot],
          project,
          env,
        ),
      );
      run(
        `${source.name} standalone install`,
        "npm",
        ["install", "--offline", "--no-audit", "--no-fund", join(tarballs, report.filename)],
        project,
        env,
      );

      const installedRoot = join(project, "node_modules", source.name);
      const installed = await readManifest(installedRoot);
      let entries;
      try {
        entries = flattenExports(installed.exports);
      } catch (error) {
        throw new Error(`${installed.name}: ${error.message}`, { cause: error });
      }
      for (const { subpath, runtime, typesTargets } of entries) {
        const label = `${installed.name} entry "${subpath}"`;
        for (const target of typesTargets) {
          const path = resolve(installedRoot, target);
          if (!path.startsWith(installedRoot + sep)) {
            throw new Error(`${label}: types target "${target}" is outside the installed package`);
          }
          try {
            const file = await stat(path);
            if (!file.isFile()) throw new Error("target is not a file");
          } catch (error) {
            throw new Error(`${label}: checking types file "${target}": ${error.message}`, {
              cause: error,
            });
          }
        }
        if (runtime) {
          const specifier = subpath === "." ? installed.name : installed.name + subpath.slice(1);
          run(
            label,
            process.execPath,
            ["--input-type=module", "-e", `await import(${JSON.stringify(specifier)})`],
            project,
            env,
          );
        }
      }

      if (installed.name === "vapi-network") {
        const guide = await readFile(join(repositoryRoot, "docs", "sdk.md"), "utf8");
        const sample = /### Wallet-bound Tasks[\s\S]*?```ts\n([\s\S]*?)\n```/u.exec(guide)?.[1];
        if (sample === undefined) throw new Error("The SDK guide has no Tasks TypeScript example.");
        await writeFile(
          join(project, "tasks.mts"),
          `${sample}

declare const tasks: import("vapi-network").VapiTasks;
// @ts-expect-error the standalone declaration preserves the action union
tasks.execute({ id: "id", write: { action: "unknown" } });
// @ts-expect-error the standalone declaration preserves input types
tasks.propose({ id: "id", price: "5", durationSeconds: 60, note: "proposal" });
`,
        );
        const require = createRequire(import.meta.url);
        run(
          "vapi-network standalone Tasks types",
          process.execPath,
          [
            require.resolve("typescript/bin/tsc"),
            "--noEmit",
            "--strict",
            "--skipLibCheck",
            "--module",
            "nodenext",
            "--target",
            "es2022",
            "tasks.mts",
          ],
          project,
          env,
        );
      }

      const bins = [];
      if (installed.name === "@vapi-network/cli" || installed.name === "vapi-network") {
        if (typeof installed.bin === "string") bins.push(installed.name.split("/").at(-1));
        else bins.push(...Object.keys(installed.bin ?? {}));
        if (bins.length === 0) throw new Error(`${installed.name}: the tarball installs no bin`);
        for (const bin of bins) {
          const label = `${installed.name} bin "${bin}" --version`;
          const version = run(
            label,
            join(project, "node_modules", ".bin", bin),
            ["--version"],
            project,
            env,
          ).trim();
          if (version !== expectedVersion) {
            throw new Error(
              `${label}: expected ${expectedVersion}, received ${JSON.stringify(version)}`,
            );
          }
        }
      }
      checked += 1;
      console.log(
        `pack smoke passed (${installed.name}@${installed.version}, ${entries.length} exports, ${bins.length} bins)`,
      );
    }

    if (checked === 0) throw new Error("no publishable packages found");
    console.log(`smoke-tested ${checked} publishable packages`);
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true });
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await smoke();
  } catch (error) {
    console.error(`pack smoke failed: ${error.message}`);
    process.exitCode = 1;
  }
}
