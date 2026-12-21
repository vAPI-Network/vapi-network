/** Keep payer balance checks out of the vendor fetch mock's call history. */
export function fundedRpc(fetchImpl: typeof fetch, balanceAtomic = 1_000_000_000n): typeof fetch {
  return async (...args) => {
    const [input, init] = args;
    const request = input instanceof Request ? input : undefined;
    if ((init?.method ?? request?.method)?.toUpperCase() !== "POST") return fetchImpl(...args);
    const body =
      init?.body ?? (request && !request.bodyUsed ? await request.clone().text() : undefined);
    if (typeof body !== "string" || !body.includes('"jsonrpc"')) return fetchImpl(...args);

    let rpc: {
      jsonrpc?: string;
      id?: number | string;
      method?: string;
      params?: [{ data?: string }] | [string, { mint: string }];
    } | null;
    try {
      rpc = JSON.parse(body);
    } catch {
      return fetchImpl(...args);
    }
    if (rpc?.jsonrpc !== "2.0") return fetchImpl(...args);
    const { jsonrpc, id, method, params } = rpc;
    const firstParam = params?.[0];
    if (
      method === "eth_call" &&
      typeof firstParam === "object" &&
      typeof firstParam?.data === "string" &&
      firstParam.data.startsWith("0x70a08231")
    ) {
      const result = `0x${balanceAtomic.toString(16).padStart(64, "0")}`;
      return Response.json({ jsonrpc, id, result });
    }
    const mint = params?.[1]?.mint;
    if (
      method === "getTokenAccountsByOwner" &&
      typeof firstParam === "string" &&
      typeof mint === "string"
    ) {
      const value = [
        {
          pubkey: "SysvarRent111111111111111111111111111111111",
          account: {
            data: {
              parsed: {
                info: {
                  mint,
                  owner: firstParam,
                  tokenAmount: { amount: balanceAtomic.toString(), decimals: 6 },
                },
              },
            },
          },
        },
      ];
      return Response.json({ jsonrpc, id, result: { context: { slot: 1 }, value } });
    }
    return fetchImpl(...args);
  };
}
