import { protectiveLadder } from "./protective-sale";
import { protectiveExitsSelling } from "./jupiter-budget";
import { isFeesAboveSale } from "./fees-above-policy";
import { feesGate, SALE_YIELD_MAX_MS, type ZapToken } from "./zap-out";
import { ZAP_NEXT, type ZapCycle, type ZapNext } from "./zap-out-cycle";
import type { Operation } from "./types";
/** The attempt of a token (zap-out.ts, runZapOut): the ladder of an older
 * record, the yield to a protective exit, the pace of the ladder and the
 * reservation of the attempt's id. ZAP_NEXT when the attempt goes on. */
export async function reserveZapAttempt(
  c: ZapCycle,
  token: ZapToken,
): Promise<Operation | ZapNext> {
  const { op, d, out, protective, save, dropKept, saleClock } = c;
  // Sized before the ladder existed (an update in the middle of a sale).
  // An attempt already under way keeps the limits it was created with;
  // the ladder, and the floor it replaces, start with the next one.
  if (protective && !token.ladder?.length && !token.operationId) {
    const before = structuredClone(op);
    token.ladder = protectiveLadder(
      op.input.slippageBps,
      Number(op.details.exitMaxSlippageBps) || undefined,
    );
    // The floor of the trigger instant is exactly what the ladder replaces,
    // and the ladder starts at its first step.
    token.minimumOutputSol = "0";
    token.rung = 0;
    token.doubts = 0;
    token.doubtSince = undefined;
    return save(before);
  }
  if (!token.operationId && token.ladder?.length) {
    const now = Date.now();
    // A protective exit that is selling quotes first: the sale of a manual
    // Zap Out or of a take profit asks Jupiter for nothing meanwhile, and
    // its own clocks do not run. In all it waits a limited time.
    if (!protective) {
      // The fees of "taxas ao sair por cima" are never in a hurry against a
      // protection: their sale waits for as long as a protective exit sells
      // (no 2 min limit), and for the TP/SL of its own position to finish.
      const patient = isFeesAboveSale(op);
      const gate = patient
        ? await (d.feesGate ?? feesGate)(op, token.mint)
        : undefined;
      if (gate) {
        // Asked again before every attempt: a token the owner marked since
        // the sale was created (or paused) leaves it unsold; unreadable,
        // nothing is sold.
        if (gate.kept === null) return op;
        if (gate.kept) return dropKept(token);
      }
      const waitedBefore = Number.isFinite(token.yieldedMs)
        ? Math.max(0, token.yieldedMs!)
        : 0;
      const waiting =
        token.yieldSince === undefined ? 0 : now - Date.parse(token.yieldSince);
      if (
        ((
          d.protectiveSelling ?? ((at) => protectiveExitsSelling(at, op.id) > 0)
        )(now) ||
          !!gate?.exiting) &&
        // An unreadable stamp ends the wait instead of extending it.
        (patient || waitedBefore + waiting < SALE_YIELD_MAX_MS)
      ) {
        if (token.yieldSince !== undefined) return op;
        const before = structuredClone(op);
        token.yieldSince = new Date(now).toISOString();
        op.zapOut.message = patient
          ? "Aguardando uma saída de proteção terminar antes de vender as taxas."
          : "Aguardando uma saída de proteção terminar de vender antes de cotar (até 2 min).";
        return save(before);
      }
      if (token.yieldSince !== undefined) {
        const before = structuredClone(op);
        const waited = Number.isFinite(waiting)
          ? Math.min(
              Math.max(0, waiting),
              patient ? Infinity : SALE_YIELD_MAX_MS - waitedBefore,
            )
          : 0;
        const later = (value?: string) => {
          const at = value === undefined ? NaN : Date.parse(value);
          return Number.isFinite(at)
            ? new Date(at + waited).toISOString()
            : value;
        };
        token.yieldedMs = waitedBefore + waited;
        token.yieldSince = undefined;
        op.zapOut.message = `Convertendo os tokens desta posição para ${out.name}.`;
        token.lastStepSince = later(token.lastStepSince);
        token.stalledSince = later(token.stalledSince);
        token.idleSince = later(token.idleSince);
        token.doubtSince = later(token.doubtSince);
        return save(before);
      }
    }
    const { step, pace, away, lastStepSince, stalledSince } = saleClock(
      token,
      now,
    );
    if (pace.exhausted) {
      const before = structuredClone(op);
      token.paused = true;
      token.pauseReason =
        (pace.reason === "stalled"
          ? `Venda não concluída: 11 minutos sem conseguir uma cotação ou um envio utilizável (parou no degrau de ${step.slippageBps / 100}% de slippage).`
          : `Venda não concluída após todos os degraus de slippage (até ${step.slippageBps / 100}%).`) +
        ` Tokens preservados na carteira.${token.lastRefusal ? ` Último motivo: ${token.lastRefusal}` : ""}`;
      return save(before);
    }
    if (pace.wait > 0) return op;
    const before = structuredClone(op);
    token.attemptSequence =
      Math.max(token.attemptSequence || 0, token.attempts) + 1;
    token.attempts++;
    token.operationId = `${op.id}:zap:${token.mint}:${token.attemptSequence}`;
    token.step = step.index;
    token.slippageBps = step.slippageBps;
    token.maxPriceImpactBps = step.maxPriceImpactBps;
    token.impactUnlimited = step.maxPriceImpactBps === undefined;
    token.lastAttemptAt = new Date(now).toISOString();
    if (away) {
      if (lastStepSince !== undefined)
        token.lastStepSince = new Date(lastStepSince).toISOString();
      if (stalledSince !== undefined)
        token.stalledSince = new Date(stalledSince).toISOString();
    }
    if (step.last) token.lastStepSince ??= token.lastAttemptAt;
    op.zapOut.state = "swapping";
    // Reserve and quote in the same cycle: the reservation is durable
    // before anything is asked of Jupiter.
    if ((await save(before)) !== op) return op;
  }
  if (!token.operationId) {
    if (token.attempts >= 3) {
      const before = structuredClone(op);
      token.paused = true;
      token.pauseReason =
        "Três tentativas utilizadas. Revise e retome este token.";
      return save(before);
    }
    const before = structuredClone(op);
    token.attemptSequence =
      Math.max(token.attemptSequence || 0, token.attempts) + 1;
    token.attempts++;
    token.operationId = `${op.id}:zap:${token.mint}:${token.attemptSequence}`;
    op.zapOut.state = "swapping";
    return save(before);
  }
  return ZAP_NEXT;
}
