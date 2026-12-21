/** Keep payer balance checks out of the vendor fetch mock's call history. */
export declare function fundedRpc(fetchImpl: typeof fetch, balanceAtomic?: bigint): typeof fetch;
