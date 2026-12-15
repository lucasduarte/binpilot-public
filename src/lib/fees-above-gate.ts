import { feesAboveKeeps } from "./fees-above-policy";
import { positionExitId } from "./position-exit-access";
import { get } from "./store";
import { ownerKeepMints } from "./owner-keep-list";
import type { Operation } from "./types";
import { logSwallowed } from "./diagnostic-log";

/** What the sale of "taxas ao sair por cima" asks before every attempt
 * (zap-out.ts calls it for that sale only; the sales of an exit and of a
 * Zap Out never do):
 * - `exiting`: the TP/SL of the sale's own position fired and has not
 *   ended. It sells the same token: the exit comes first.
 * - `kept`: the token is on the owner's "🔒 Não vender" list as it is NOW
 *   (marked after the sale was created or paused); null when the list
 *   cannot be read, and nothing is sold then. */
export type FeesAboveGate = { exiting: boolean; kept: boolean | null };
export async function feesAboveGate(
  op: Pick<Operation, "network" | "wallet" | "input">,
  mint: string,
): Promise<FeesAboveGate> {
  const rule = op.input.position
    ? await get<{ state?: string; endedAt?: string }>(
        "position-exit",
        positionExitId(op.network, op.wallet, op.input.position),
        op.wallet,
      )
    : null;
  const keep = await ownerKeepMints(op.wallet).catch(
    (error) => (logSwallowed("fees-above-gate:feesAboveGate", error), null),
  );
  return {
    exiting: rule?.state === "exiting" && !rule.endedAt,
    kept: keep ? feesAboveKeeps(keep, mint) : null,
  };
}
