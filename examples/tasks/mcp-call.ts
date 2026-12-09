/**
 * Calls one tool on the local vAPI MCP server and prints the result. No dependencies.
 *
 *   node --experimental-strip-types examples/tasks/mcp-call.ts tasks.show '{"id":"<task id>"}'
 *
 * It starts `vapi mcp` over stdio (set VAPI_MCP to another command, for example
 * "npx -y vapi-network@latest mcp"), sends initialize and one tools/call, prints the
 * result, then stops the server. When the result names a transaction it also prints
 * the BaseScan link (EXPLORER_URL changes the explorer).
 */
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const [tool, json = "{}"] = process.argv.slice(2);
if (!tool) {
  console.error("Usage: mcp-call.ts <tool> '<JSON arguments>'");
  process.exit(1);
}
const args: unknown = JSON.parse(json);

const [command, ...commandArgs] = (process.env.VAPI_MCP ?? "vapi mcp").split(" ");
const server = spawn(command!, commandArgs, { stdio: ["pipe", "pipe", "inherit"] });
const send = (message: object) => server.stdin.write(`${JSON.stringify(message)}\n`);

type Reply = { id?: number; result?: Record<string, unknown>; error?: { message: string } };
const waiting = new Map<number, { resolve: (reply: Reply) => void; reject: (e: Error) => void }>();
createInterface({ input: server.stdout }).on("line", (line) => {
  let reply: Reply;
  try {
    reply = JSON.parse(line) as Reply;
  } catch {
    return;
  }
  if (reply.id !== undefined) waiting.get(reply.id)?.resolve(reply);
});
// A server that cannot start or stops early fails every open request instead of hanging.
const stopped = (why: string) => {
  for (const { reject } of waiting.values()) reject(new Error(why));
  waiting.clear();
};
server.on("error", (error) => stopped(`The MCP server did not start: ${error.message}`));
server.on("exit", (code) => stopped(`The MCP server stopped (exit code ${code}).`));
server.stdout.on("close", () => stopped("The MCP server closed its output."));

/** Sends one request; only a reply carrying a result counts, an error or anything else fails. */
const request = (id: number, method: string, params: object) =>
  new Promise<Reply>((resolve, reject) => {
    waiting.set(id, { resolve, reject });
    send({ jsonrpc: "2.0", id, method, params });
  }).then((reply) => {
    if (reply.error) throw new Error(`${method} failed: ${reply.error.message}`);
    if (typeof reply.result !== "object" || reply.result === null)
      throw new Error(`${method} returned no result.`);
    return reply;
  });

let reply: Reply;
try {
  // The tool is called only after the server accepted the handshake.
  await request(1, "initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "vapi-tasks-starter-kit", version: "1" },
  });
  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  reply = await request(2, "tools/call", { name: tool, arguments: args });
} catch (error) {
  server.kill();
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
server.kill();
const result = reply.result ?? {};
const content = result.content as Array<{ type: string; text?: string }> | undefined;
const text = content?.find((item) => item.type === "text")?.text;
let value: unknown = result.structuredContent;
if (value === undefined && text !== undefined) {
  try {
    value = JSON.parse(text);
  } catch {
    value = text;
  }
}
console.log(typeof value === "string" ? value : JSON.stringify(value, null, 2));

const operation = (value as { operation?: { transactionHash?: string | null } } | null)?.operation;
if (operation?.transactionHash) {
  const explorer = process.env.EXPLORER_URL ?? "https://basescan.org";
  console.log(`Transaction: ${explorer}/tx/${operation.transactionHash}`);
}
if (result.isError === true) process.exitCode = 1;
