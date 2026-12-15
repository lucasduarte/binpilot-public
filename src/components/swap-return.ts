import type { Operation, Pool, Position } from "@/lib/types";

export type DepositWizard<Fields> = {
  action: "open" | "add";
  pool: Pool;
  /** Adicionar's position (null for an opening). */
  position: Position | null;
  step: number;
  fields: Fields;
};
export type SwapReturn<Fields> = {
  wizard: DepositWizard<Fields>;
  /** The swap's operation, once planned: only it leads back. */
  swapId?: string;
};

/** The way back from a swap started in this wizard; null when it is no
 * deposit wizard (nothing to come back to). */
export function leaveForSwap<Fields>(
  action: string | null,
  pool: Pool | null,
  position: Position | null,
  step: number,
  fields: Fields,
): SwapReturn<Fields> | null {
  if (!pool) return null;
  if (action === "open")
    return { wizard: { action, pool, position: null, step, fields } };
  if (action === "add" && position)
    return { wizard: { action, pool, position, step, fields } };
  return null;
}

/** A plan was made: a swap's ties the way back to it (once); any other
 * plan leaves it as it is. */
export function bindSwapReturn<Fields>(
  back: SwapReturn<Fields> | null,
  plan: Pick<Operation, "id"> & { input: Pick<Operation["input"], "action"> },
): SwapReturn<Fields> | null {
  return back && !back.swapId && plan.input.action === "swap"
    ? { ...back, swapId: plan.id }
    : back;
}

/** A retry with another slippage replaced the swap's operation by a new
 * one: the way back follows it. */
export function rebindSwapReturn<Fields>(
  back: SwapReturn<Fields> | null,
  replaced: Pick<Operation, "id">,
  operation: Pick<Operation, "id">,
): SwapReturn<Fields> | null {
  return back?.swapId === replaced.id
    ? { ...back, swapId: operation.id }
    : back;
}

/** Another wizard was opened: a way back no swap was planned for yet is
 * dropped (the next swap would not be the one it was for). */
export const keepBoundReturn = <Fields>(back: SwapReturn<Fields> | null) =>
  back?.swapId ? back : null;

/** The wizard to come back to from this operation on screen: the one its
 * swap was started from, once that swap completed. */
export function swapReturnFor<Fields>(
  back: SwapReturn<Fields> | null,
  op: Pick<Operation, "id" | "status"> | null,
): DepositWizard<Fields> | null {
  return back?.swapId && op?.id === back.swapId && op.status === "completed"
    ? back.wizard
    : null;
}

/** The position to come back to: its latest reading while it is still
 * listed (the swap does not touch it), else the one the wizard had. */
export function returnPosition(
  wizard: Pick<DepositWizard<unknown>, "position">,
  positions: Position[],
) {
  const position = wizard.position;
  if (!position) return null;
  return positions.find((p) => p.address === position.address) ?? position;
}
