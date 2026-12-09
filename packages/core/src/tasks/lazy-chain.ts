import { safeTasksChainError } from "./chain-error.js";
import { TasksChainError, type TasksChain } from "./chain-port.js";
import type { SignedScopeTerms } from "./actions.js";
import { taskFeeReservationKey } from "./dispute-fee.js";
import type { PendingTransactions } from "./pending-transactions.js";
import { TaskOperationError } from "./task-errors.js";

/** Defers building the signing chain until the first operation needs it. */
export function lazyTasksChain(
  factory: () => Promise<TasksChain>,
  pending: PendingTransactions,
  signingAddress?: SignedScopeTerms["self"],
): TasksChain {
  let chain: Promise<TasksChain> | undefined;
  const get = () =>
    (chain ??= factory().catch((error: unknown) => {
      if (error instanceof TasksChainError) throw error;
      throw safeTasksChainError(error, false, false);
    }));
  async function feeChain(
    action: "dispute" | "counter-evidence",
    input: Parameters<TasksChain["dispute"]>[0],
  ) {
    let initialized: TasksChain;
    try {
      initialized = await get();
    } catch (error) {
      let exposed = true;
      try {
        exposed = await pending.exposure(taskFeeReservationKey(input.escrowId, action));
      } catch {
        /* A failed read cannot prove rollback is safe. */
      }
      throw safeTasksChainError(
        error,
        error instanceof TasksChainError && error.broadcast,
        exposed,
      );
    }
    return action === "dispute" ? initialized.dispute(input) : initialized.counterEvidence(input);
  }
  async function juryV2() {
    const initialized = await get();
    if (!initialized.juryV2)
      throw new TaskOperationError("chain_unavailable", "Local jury signing is unavailable.");
    return initialized.juryV2;
  }
  return {
    available: true,
    executeV2: async (input) => {
      const initialized = await get();
      if (!initialized.executeV2)
        throw new TaskOperationError("chain_unavailable", "V2 signing is unavailable.");
      return initialized.executeV2(input);
    },
    juryV2: {
      caseState: async (input) => (await juryV2()).caseState(input),
      assertJuryOpenable: async (input) => (await juryV2()).assertJuryOpenable(input),
      sealBallot: async (input) => (await juryV2()).sealBallot(input),
      openBallot: async (input) => (await juryV2()).openBallot(input),
      assertSealedCase: async (input) => (await juryV2()).assertSealedCase(input),
    },
    ...(signingAddress === undefined ? {} : { signingAddress }),
    getSigningAddress: async () => {
      const initialized = await get();
      const address = initialized.signingAddress ?? (await initialized.getSigningAddress?.());
      if (!address)
        throw new TasksChainError(
          "A local signing wallet is required for accepted scope recovery.",
          false,
          { authorizationExposed: false },
        );
      return address;
    },
    createEscrow: async (input) => (await get()).createEscrow(input),
    validateFunding: async (input) => {
      const initialized = await get();
      if (!initialized.validateFunding)
        throw new TasksChainError("Local funding verification is unavailable.", false, {
          authorizationExposed: false,
        });
      return initialized.validateFunding(input);
    },
    fundingAuthorizationState: async (input) => {
      const initialized = await get();
      if (!initialized.fundingAuthorizationState)
        throw new TasksChainError("Authorization state verification is unavailable.", false, {
          authorizationExposed: false,
        });
      return initialized.fundingAuthorizationState(input);
    },
    fund: async (input) => {
      let initialized: TasksChain;
      try {
        initialized = await get();
      } catch (error) {
        let exposed = true;
        try {
          exposed = await pending.exposure(input.escrowId);
        } catch {
          // A failed exposure read cannot prove rollback is safe.
        }
        throw safeTasksChainError(
          error,
          error instanceof TasksChainError && error.broadcast,
          exposed,
        );
      }
      return initialized.fund(input);
    },
    deliver: async (input) => (await get()).deliver(input),
    release: async (input) => (await get()).release(input),
    refund: async (input) => (await get()).refund(input),
    dispute: async (input) => feeChain("dispute", input),
    disputeFee: async (input) => (await get()).disputeFee(input),
    counterEvidence: async (input) => feeChain("counter-evidence", input),
    resolveUnmatched: async (input) => (await get()).resolveUnmatched(input),
    bindScope: async (binding) => (await get()).bindScope?.(binding),
    signScopeMessage: async (message) => (await get()).signScopeMessage(message),
  };
}
