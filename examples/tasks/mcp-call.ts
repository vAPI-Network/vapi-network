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
const replies = new Map<number, (reply: Reply) => void>();
createInterface({ input: server.stdout }).on("line", (line) => {
  let reply: Reply;
  try {
    reply = JSON.parse(line) as Reply;
  } catch {
    return;
  }
  if (reply.id !== undefined) replies.get(reply.id)?.(reply);
});
const request = (id: number, method: string, params: object) =>
  new Promise<Reply>((resolve) => {
    replies.set(id, resolve);
    send({ jsonrpc: "2.0", id, method, params });
  });

await request(1, "initialize", {
  protocolVersion: "2025-11-25",
  capabilities: {},
  clientInfo: { name: "vapi-tasks-starter-kit", version: "1" },
});
send({ jsonrpc: "2.0", method: "notifications/initialized" });
const reply = await request(2, "tools/call", { name: tool, arguments: args });
server.kill();

if (reply.error) {
  console.error(`${tool} failed: ${reply.error.message}`);
  process.exit(1);
}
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
