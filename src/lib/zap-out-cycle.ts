import { DEFAULT_ZAP_IMPACT_BPS } from "./jupiter";
import { protectivePace, protectiveStep } from "./protective-sale";
import type { SaleOutput } from "./sale-output";
import type { Dependencies, ZapToken, zapAttemptLimits } from "./zap-out";
import type { Operation } from "./types";
/** A record whose sale is sized (`zapOut` of version 2). */
export type SizedOp = Operation & {
  zapOut: NonNullable<Operation["zapOut"]>;
};
export type ZapStep = Operation["steps"][number];
/** A phase of runZapOut (zap-out.ts) that lets the cycle go on: with the
 * child (and its step) the next phase works on. */
export class ZapNext {
  constructor(
    readonly child?: Operation,
    readonly step?: ZapStep,
  ) {}
}
export const ZAP_NEXT = new ZapNext();
/** The record saved against `before` (compare-and-swap); the one stored
 * when another write came first. */
export function zapOutSave(d: Dependencies, current: () => Operation) {
  return async (before: Operation) => {
    const op = current();
    if (!(await d.replace("operation", op.id, op.wallet, before, op)))
      return (await d.get("operation", op.id, op.wallet))!;
    return op;
  };
}
export function zapSaleClock(op: Operation) {
  /** Where a token of a protective sale stands: its step, and whether it may
   * try now. Patience is counted in time spent trying: after an absence
   * (vault locked, engine stopped) the clocks resume where they were. */
  const saleClock = (t: ZapToken, now: number, rung = t.rung || 0) => {
    const step = protectiveStep(
      t.ladder!,
      rung,
      op.input.zapMaxPriceImpactBps ?? DEFAULT_ZAP_IMPACT_BPS,
    );
    const stamp = (value?: string) =>
      value === undefined ? undefined : Date.parse(value);
    const last = stamp(t.lastAttemptAt);
    // Absence is time with no attempt under way: counted from when the last
    // one ended, never across an attempt that took long to expire.
    const idle = stamp(t.idleSince);
    const away =
      idle !== undefined && Number.isFinite(idle) && now - idle > 60_000
        ? now - idle
        : 0;
    const shifted = (value?: string) => {
      const at = stamp(value);
      return at === undefined ? undefined : at + away;
    };
    const lastStepSince = shifted(t.lastStepSince);
    const stalledSince = shifted(t.stalledSince);
    return {
      step,
      away,
      lastStepSince,
      stalledSince,
      pace: protectivePace(
        step,
        { lastAttemptAt: last, lastStepSince, stalledSince },
        now,
      ),
    };
  };
  return saleClock;
}
export type SaleClock = ReturnType<typeof zapSaleClock>;
/** What every phase of one cycle shares, once the sale is sized. */
export type ZapCycle = {
  op: SizedOp;
  grant: string;
  d: Dependencies;
  out: SaleOutput;
  dollar: boolean;
  save: (before: Operation) => Promise<Operation>;
  dropKept: (token: ZapToken) => Promise<Operation>;
  protective: boolean;
  onLadder: (t: ZapToken) => boolean;
  saleClock: SaleClock;
};
/** One attempt of one token. */
export type ZapAttemptBase = ZapCycle & {
  token: ZapToken;
  limits: ReturnType<typeof zapAttemptLimits>;
  ladder: boolean;
};
export type ZapAttempt = ZapAttemptBase &
  ReturnType<typeof import("./zap-out-outcomes").zapAttemptOutcomes>;
