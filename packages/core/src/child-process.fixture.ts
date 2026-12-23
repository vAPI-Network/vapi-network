import { fork } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { build } from "esbuild";

// Run the actual source in a separate Node process, including before the first build.
export async function holdInChild(directory: string, resolveDir: string, contents: string) {
  const outfile = join(directory, "holder.mjs");
  await build({
    stdin: { contents, resolveDir },
    bundle: true,
    platform: "node",
    format: "esm",
    outfile,
  });
  const child = fork(outfile, [], {
    cwd: directory,
    execArgv: [],
    env: { HOME: directory, VAPI_HOME: directory },
  });
  const exited = once(child, "exit");
  try {
    await Promise.race([
      once(child, "message"),
      exited.then(() => {
        throw new Error("Child exited before acquiring the lock");
      }),
    ]);
  } catch (error) {
    child.kill();
    throw error;
  }
  return {
    child,
    async release() {
      if (child.connected) child.disconnect();
      const [code] = await exited;
      if (code !== 0) throw new Error(`Holder exited with code ${code}`);
    },
  };
}
