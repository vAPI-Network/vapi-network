// viem reaches the `ws` package only through isows, which prefers the global
// WebSocket. Node 22 has one, so the bundle uses it and never ships `ws`.
export const WebSocket = globalThis.WebSocket;
