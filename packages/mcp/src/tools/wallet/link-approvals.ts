import type { WalletName } from "@vapi-network/core";
import { revokeUnstoredAgentLink, type saveAgentLink } from "@vapi-network/core/agent-link";

export type LinkApproval = {
  stopSignal: AbortSignal;
  save(
    operation: typeof saveAgentLink,
    args: Parameters<typeof saveAgentLink>[0],
  ): ReturnType<typeof saveAgentLink>;
};

type ActiveApproval = {
  controller: AbortController;
  settled: Promise<void>;
  outcome: "pending" | "stored" | "revoked" | "unconfirmed";
};

export type LinkApprovals = ReturnType<typeof createLinkApprovals>;

export function createLinkApprovals(fetchImpl: typeof fetch) {
  const active = new Map<WalletName, ActiveApproval>();
  const removals = new Map<WalletName, Promise<boolean>>();

  return {
    isUnlinking: (wallet: WalletName) => removals.has(wallet),

    async run<T>(
      wallet: WalletName,
      start: (
        approval: LinkApproval,
      ) => Promise<{ value: T | Promise<T>; completion: Promise<unknown> | undefined }>,
    ): Promise<T> {
      if (removals.has(wallet)) throw new Error("Wait for the current unlink to finish.");
      if (active.has(wallet))
        throw new Error("This wallet already has a link approval in progress.");
      const controller = new AbortController();
      const { signal } = controller;
      const approval: ActiveApproval = {
        controller,
        settled: Promise.resolve(),
        outcome: "pending",
      };
      const cancelled = new Error("The vAPI agent link approval was cancelled.");
      const started = Promise.resolve().then(() =>
        start({
          stopSignal: signal,
          async save(operation, args) {
            if (!signal.aborted) {
              try {
                const link = await operation(args);
                approval.outcome = "stored";
                return link;
              } catch (error) {
                if (!signal.aborted) throw error;
              }
            }

            const confirmed = await revokeUnstoredAgentLink({
              apiBase: args.apiBase,
              accessToken: args.result.tokens.accessToken,
              fetchImpl,
            });
            approval.outcome = confirmed ? "revoked" : "unconfirmed";
            throw cancelled;
          },
        }),
      );
      approval.settled = started
        .then(
          ({ value, completion }) => Promise.allSettled([value, completion]),
          () => undefined,
        )
        .then(() => {
          active.delete(wallet);
        });
      active.set(wallet, approval);

      const value = await (await started).value;
      if (signal.aborted) throw cancelled;
      return value;
    },

    async unlink(wallet: WalletName, remove: () => Promise<boolean | null>): Promise<boolean> {
      const existing = removals.get(wallet);
      if (existing !== undefined) return await existing;

      const approval = active.get(wallet);
      const removal = Promise.resolve().then(async () => {
        approval?.controller.abort();
        await approval?.settled;
        const storedRevocation = await remove();
        if (!approval || approval.outcome === "stored") return storedRevocation === true;
        return approval.outcome === "revoked" && storedRevocation !== false;
      });
      removals.set(wallet, removal);
      try {
        return await removal;
      } finally {
        removals.delete(wallet);
      }
    },
  };
}
