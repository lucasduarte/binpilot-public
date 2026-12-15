import { isolatedBusy } from "./sale-isolated";
import {
  IsolatedSalePause,
  isolatedCycle,
  recheckIsolatedClosed,
  startIsolated,
} from "./sale-isolated-run";
import { isolatedIo } from "./sale-isolated-io";
import { isolatedContext, isolatedEstimate, ZapOutPause } from "./zap-out";
import { ZAP_NEXT, type ZapCycle, type ZapNext } from "./zap-out-cycle";
import type { Operation } from "./types";
/** The isolated sales of this cycle (zap-out.ts, runZapOut). ZAP_NEXT when
 * the ordinary path goes on. */
export async function runIsolatedSales(
  c: ZapCycle,
): Promise<Operation | ZapNext> {
  const { op, grant, d, dollar, protective, save, saleClock } = c;
  // ---- Isolated sale (sale-isolated.ts): a protective exit, with the
  // switch on. Each token's own cycle settles what it has in the air, from
  // what the network says, before anything else is prepared. A token whose
  // temporary account is not proven gone is never touched by the ordinary
  // path below; one that was paused meanwhile only has its tokens given
  // back. ----
  const isolated = d.isolated ?? isolatedIo;
  for (const t of op.zapOut.tokens.filter((row) => !row.completed)) {
    // (The isolated sale builds a SOL-only route through a temporary account:
    // the dollar world sells by the ordinary path.)
    const starts =
      protective &&
      !dollar &&
      !t.paused &&
      !t.isolated &&
      !t.isolatedOff &&
      !t.operationId &&
      !!t.ladder?.length &&
      isolated.config().on;
    /** Handed back by the isolated sale, about to be quoted here. */
    const handedBack =
      !t.paused &&
      !t.operationId &&
      t.isolated?.phase === "closed" &&
      !!t.isolated.leaving;
    if (!starts && !isolatedBusy(t) && !handedBack) continue;
    const context = isolatedContext(op, t, grant, d, {
      mode: t.paused ? "leave" : "sale",
      save,
      clock: saleClock,
    });
    try {
      if (handedBack) {
        const reopened = await recheckIsolatedClosed(context);
        if (reopened) return reopened;
        if (!isolatedBusy(t)) continue;
      }
      if (starts) {
        const started = await startIsolated(context, isolatedEstimate(op, t));
        // Written (its account's record, or why it sells the ordinary
        // way): the next step follows in this same cycle only when the
        // record is the one in hand.
        if (started && (started.op !== op || !t.isolated)) return started.op;
        if (!t.isolated) continue;
      }
      const moved = await isolatedCycle(context);
      if (moved) return moved;
    } catch (error) {
      if (error instanceof IsolatedSalePause)
        throw new ZapOutPause(error.message);
      throw error;
    }
  }
  return ZAP_NEXT;
}
