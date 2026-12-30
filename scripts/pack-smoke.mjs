import { execFileSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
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
    // tsc reports its errors on stdout.
    const stderr = (error.stderr?.trim() || error.stdout?.trim())?.slice(0, 4000);
    const detail =
      error.code === "ETIMEDOUT"
        ? "timed out after 60 seconds"
        : (/^\w*Error(?: \[.*?\])?: .+$/mu.exec(stderr ?? "")?.[0] ?? error.message.split("\n")[0]);
    throw new Error(`${label}: ${detail}${stderr ? `\n${stderr}` : ""}`, { cause: error });
  }
}

// The valid calls must compile. Each wrong one differs in a single value, so once that type
// degrades to `any` the line compiles and its unused directive is the error.
const TYPED_CONSUMER = `import type { VapiTasks } from "vapi-network";
export async function check(tasks: VapiTasks) {
  const post = { description: "", amountUsd: "1", deadline: "1h" };
  await tasks.post({ ...post, title: "" });
  // @ts-expect-error A title is text.
  await tasks.post({ ...post, title: 1 });
  await tasks.execute({ id: "", write: { action: "fund" } });
  // @ts-expect-error A task id is text.
  await tasks.execute({ id: 1, write: { action: "fund" } });
  const shown: object = await tasks.show({ id: "" });
  // @ts-expect-error A task is an object.
  const task: number = await tasks.show({ id: "" });
  const submitted: object = await tasks.submit({ id: "", proof: [], files: [] });
  // @ts-expect-error A submission result is an object.
  const entry: number = await tasks.submit({ id: "", proof: [], files: [] });
  return [shown, task, submitted, entry];
}
`;
const VIEM_CONSUMER = `import { createVapiClient, type core } from "vapi-network";
import { privateKeyToAccount } from "viem/accounts";
export const hash: core.Hex = "0x01";
export const client = createVapiClient({ account: privateKeyToAccount("0x01") });
`;

/**
 * An import that does not resolve turns a type into `any` without an error in the consumer's
 * code. Check that the SDK types survive an install on its own, and that every declaration is
 * valid and takes the caller's own account once viem is there.
 */
async function checkTypes(project, env) {
  const compile = (label, file, ...flags) =>
    run(
      `vapi-network types ${label}`,
      process.execPath,
      [
        createRequire(import.meta.url).resolve("typescript/bin/tsc"),
        ...["--noEmit", "--strict", "--pretty", "false", "--target", "es2022"],
        ...["--module", "nodenext", "--moduleResolution", "nodenext"],
        ...["--types", "node", "--typeRoots", join(repositoryRoot, "node_modules", "@types")],
        ...flags,
        file,
      ],
      project,
      env,
    );
  await writeFile(join(project, "typed.mts"), TYPED_CONSUMER);
  compile("without viem", "typed.mts", "--skipLibCheck");

  const viem = await realpath(join(repositoryRoot, "packages", "core", "node_modules", "viem"));
  await symlink(viem, join(project, "node_modules", "viem"), "junction");
  await writeFile(join(project, "viem.mts"), VIEM_CONSUMER);
  compile("with viem", "viem.mts");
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
      if (installed.name === "vapi-network") await checkTypes(project, env);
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
