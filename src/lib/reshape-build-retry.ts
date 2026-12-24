import { createHash } from "node:crypto";
import type { OperationInput } from "./types";
import { SimulationRejected } from "./transaction-rpc";
import { ReshapeBinMoved } from "./reshape-bin-check";
import { dlmmError } from "./dlmm-error";

export const reshapeRetryEnabled = () =>
  process.env.BINPILOT_RESHAPE_RETRY === "on";

// Trades change the X/Y mix. A deposit, withdrawal or another reshape
// changes the owner's shares by bin and invalidates the original approval.
export function reshapeShares(
  bins: readonly { binId: number; positionLiquidity: string }[],
) {
  if (!bins.length || bins.some((b) => !/^\d+$/.test(b.positionLiquidity)))
    return undefined;
  return createHash("sha256")
    .update(JSON.stringify(bins.map((b) => [b.binId, b.positionLiquidity])))
    .digest("hex");
}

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
    (error instanceof ReshapeBinMoved ||
      dlmmError(error.message, 6003) ||
      dlmmError(error.message, 6004))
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
