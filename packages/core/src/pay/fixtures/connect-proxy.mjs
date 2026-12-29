import fs from "node:fs";
import net from "node:net";
import { createServer } from "node:https";
import { duplexPair } from "node:stream";
import assert from "node:assert/strict";
import { assertPublicUrl, createPublicFetch } from "../net-guard.js";
const origins = ["https://api.vapinetwork.ai", "https://router.vapinetwork.ai"];
const options = { allowPrivateNetwork: false, lookup: async () => [] };

if (
  process.env.no_proxy ||
  process.env.NO_PROXY ||
  process.env.NODE_USE_ENV_PROXY !== "1" ||
  !process.env.HTTPS_PROXY
) {
  for (const origin of origins)
    await assert.rejects(assertPublicUrl(new URL(origin), options), { reason: "unresolved" });
  process.exit(0);
}
for (const origin of origins) await assertPublicUrl(new URL(origin), options);
for (const origin of [
  "https://other.example",
  "https://api.vapinetwork.ai:444",
  "http://api.vapinetwork.ai",
  "https://x@api.vapinetwork.ai",
  "https://127.0.0.1",
])
  await assert.rejects(assertPublicUrl(new URL(origin), options));
await assert.rejects(
  assertPublicUrl(new URL(origins[0]), {
    ...options,
    lookup: async () => ["1.1.1.1", "127.0.0.1"],
  }),
  { reason: "blocked" },
);
// Supply the local CONNECT proxy over a duplex pair so the test needs no listening ports.

const server = createServer(
  { key: fs.readFileSync(process.argv[2]), cert: fs.readFileSync(process.argv[3]) },
  (_, res) => res.end("accepted"),
);

net.connect = (options, connected) => {
  assert.equal(options.host, "localhost");
  assert.equal(options.lookup, undefined);
  const [client, proxy] = duplexPair();
  client.setTimeout = () => client;
  proxy.setTimeout = () => proxy;
  proxy.once("data", (chunk) => {
    assert.match(chunk.toString(), /^CONNECT api\.vapinetwork\.ai:443 HTTP\/1\.1/);
    proxy.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    server.emit("connection", proxy);
  });
  process.nextTick(connected);
  return client;
};
// The proxy resolves only the origin. A redirect gets its own guard decision.
await assert.rejects(createPublicFetch(options)("https://redirect.example"), {
  reason: "unresolved",
});
const response = await createPublicFetch(options)(origins[0], {
  signal: AbortSignal.timeout(2000),
});
assert.equal(await response.text(), "accepted");
