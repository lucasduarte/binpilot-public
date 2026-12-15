import type { OperationInput } from "./types";
import { SimulationRejected } from "./transaction-rpc";

// Only unsigned candidate construction may be repeated here; candidates are
// persisted after simulation succeeds. Never wrap signing, sending or block
// continuation with this helper.
export class ReshapeBuildExhausted extends SimulationRejected {}

export function isRefreshableReshapeFailure(
  input: OperationInput,
  error: unknown,
) {
  return (
    input.action === "reshape" &&
    input.reshapeMode !== "blocks" &&
    error instanceof SimulationRejected &&
    !(error instanceof ReshapeBuildExhausted) &&
    /"Custom"\s*:\s*600[34]\b/.test(error.message)
  );
}

export async function buildWithReshapeRefresh<T>(
  input: OperationInput,
  build: () => Promise<T>,
  onRefresh?: (attempt: number, error: SimulationRejected) => Promise<void>,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await build();
    } catch (error) {
      if (!isRefreshableReshapeFailure(input, error)) throw error;
      if (attempt === 3)
        throw new ReshapeBuildExhausted((error as Error).message, {
          cause: error,
        });
      await onRefresh?.(attempt + 1, error as SimulationRejected);
    }
  }
}
