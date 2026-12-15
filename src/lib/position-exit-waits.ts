import { auditText } from "./audit-model";
import type { PositionExitDecision } from "./position-exit-policy";
import { formatPercent } from "./notify";
import {
  REALIZABLE_GAP_LABEL,
  REALIZABLE_NO_QUOTE,
  REALIZABLE_COST_MAX_AGE_MS,
  REALIZABLE_PAIR_NOTICE_MS,
  REALIZABLE_PAIR_REPEAT_MS,
  REALIZABLE_PERSIST_MAX_MS,
  REALIZABLE_PERSIST_MIN_MS,
  REALIZABLE_PROTECTION_NOTICE_MS,
  REALIZABLE_STOP_BIRTH_GRACE_MS,
  REALIZABLE_TP_HELD_NOTICE_MS,
  REALIZABLE_TP_HELD_REPEAT_MS,
  TAKE_PROFIT_NO_DEADLINE_TEXT,
  TAKE_PROFIT_QUOTA_WAIT_TEXT,
  realizableProtectiveCeiling,
} from "./realizable-pnl";
import type {
  Position,
  PositionExitRule,
  PositionExitTriggerKind,
} from "./types";
import type { Job } from "./position-exit-types";
import {
  PAIR_NOTICE_GROUP_MS,
  PAIR_NOTICE_LINES,
  exitKindLabels,
} from "./position-exit-texts";
import type { ExitService } from "./position-exit-context";

/** A trigger the realizable value holds back in the TP/SL monitor
 * (position-exit.ts): the take profit that waits for a quote, a protection
 * not allowed to fire, and the pair of quotes that does not complete (its
 * notices batched per wallet). */

type PairItem = {
  pool: string;
  position: string;
  unit: string;
  label: string;
  minutes: number;
  by: "quote" | "estimate";
  percent?: number;
  referencePercent?: number;
  why: string;
};

export function createExitWaits(service: ExitService) {
  const { d, stamp, emit, record } = service;
  /** Option on, reference past the take profit and no valid realizable
   * value: the rule records since when and why (the bot and the panel show
   * it), and the owner is told after REALIZABLE_TP_HELD_NOTICE_MS, then at
   * most every REALIZABLE_TP_HELD_REPEAT_MS. A reading with a valid
   * realizable value (the take profit then waits for the price, as the
   * option means) or under the target ends it. While the price itself is
   * unconfirmed (`poolTakeProfitHeld`) the "exit-held" notice speaks for
   * the wait and this one stays quiet (its deadline waits for the price
   * too); the episode keeps counting. */
  function takeProfitWait(
    rule: PositionExitRule,
    decision: PositionExitDecision,
  ): Partial<PositionExitRule> {
    if (!rule.config.realizablePnl) return {};
    if (
      decision.kind !== "wait" ||
      !decision.heldTakeProfit ||
      decision.realizablePercent !== undefined ||
      decision.referencePercent === undefined
    )
      return rule.takeProfitHeld ? { takeProfitHeld: undefined } : {};
    const previous = rule.takeProfitHeld;
    // A reading that asked for nothing (between quotes) keeps the reason of
    // the last one that tried.
    const informative =
      !previous ||
      (decision.basisFallback !== undefined &&
        decision.basisFallback !== REALIZABLE_NO_QUOTE);
    const held: NonNullable<PositionExitRule["takeProfitHeld"]> = {
      since: previous?.since ?? stamp(),
      code: informative ? (decision.basisGap ?? "no-quote") : previous.code,
      reason: informative
        ? auditText(decision.basisFallback || REALIZABLE_NO_QUOTE).slice(0, 200)
        : previous.reason,
      referencePercent: decision.referencePercent,
      ...(decision.estimatedPercent !== undefined
        ? { estimatedPercent: decision.estimatedPercent }
        : {}),
      ...(previous?.noticedAt ? { noticedAt: previous.noticedAt } : {}),
    };
    const at = d.now();
    const since = Date.parse(held.since);
    const noticed = Date.parse(held.noticedAt || "");
    if (
      !decision.poolTakeProfitHeld &&
      Number.isFinite(since) &&
      at - since >= REALIZABLE_TP_HELD_NOTICE_MS &&
      !(Number.isFinite(noticed) && at - noticed < REALIZABLE_TP_HELD_REPEAT_MS)
    ) {
      held.noticedAt = stamp();
      const deadline = rule.config.takeProfitFallbackMinutes;
      const minutes = Math.floor((at - since) / 60_000);
      emit({
        type: "exit-failed",
        wallet: rule.wallet,
        pool: rule.pool,
        position: rule.position,
        level: "warning",
        title: `Take profit esperando há ${minutes} min: sem valor realizável válido`,
        details: [
          `Alvo: ${formatPercent(rule.config.takeProfitPercent)} · PnL em ${rule.config.unit.toUpperCase()} pelo preço de referência: ${formatPercent(held.referencePercent)}${held.estimatedPercent !== undefined ? ` · última estimativa do realizável: ${formatPercent(held.estimatedPercent)}` : ""}`,
          `Motivo: ${REALIZABLE_GAP_LABEL[held.code]}. ${held.reason}`,
          deadline !== undefined
            ? `Com ${deadline} min sem valor realizável válido, o take profit dispara pelo preço de referência (prazo da regra).`
            : held.code === "quota" || held.code === "protective-sale"
              ? TAKE_PROFIT_QUOTA_WAIT_TEXT
              : TAKE_PROFIT_NO_DEADLINE_TEXT,
          `Medido às ${stamp().slice(11, 19)} UTC.`,
        ],
        subject: `${rule.position}:take-profit-held`,
      });
    }
    return { takeProfitHeld: held };
  }
  /** The realizable value crossed a protective limit and was not allowed
   * to fire it (position-exit-policy: `protectionHeld`): the owner is told,
   * at most once every REALIZABLE_PROTECTION_NOTICE_MS per reason. */
  function noteProtectionHeld(
    rule: PositionExitRule,
    job: Job,
    position: Position,
    decision: PositionExitDecision,
  ) {
    const held = decision.protectionHeld;
    if (!held) return;
    const memory = (job.exitCost ||= {});
    const last = memory.heldNoticeAt?.[held.reason] ?? -Infinity;
    if (d.now() - last < REALIZABLE_PROTECTION_NOTICE_MS) return;
    memory.heldNoticeAt = { ...memory.heldNoticeAt, [held.reason]: d.now() };
    const label = exitKindLabels[held.kind];
    const numbers = `PnL em ${rule.config.unit.toUpperCase()} pelo valor realizável: ${formatPercent(decision.realizablePercent)} · pelo preço de referência: ${formatPercent(decision.referencePercent)}`;
    const share = (value: number | undefined) =>
      value === undefined ? "—" : `${(value * 100).toFixed(1)}%`;
    const points = (value: number | undefined) =>
      value === undefined ? "—" : String(Math.round(value * 10) / 10);
    emit({
      type: "exit-failed",
      wallet: rule.wallet,
      pool: rule.pool,
      position: rule.position,
      level: "warning",
      title:
        held.reason === "cost-ceiling"
          ? `${label} pelo valor realizável ignorado: custo de saída acima do teto da proteção`
          : "Stop loss menor que o custo de saída: disparo pelo valor realizável segurado",
      details:
        held.reason === "cost-ceiling"
          ? [
              numbers,
              `A cotação de venda indica um custo de ${share(decision.saleCostRate)} do valor em tokens; a proteção pelo valor realizável aceita até ${share(realizableProtectiveCeiling(rule.config, position.pool))} (impacto máximo da regra mais a taxa da pool).`,
              "A proteção segue valendo só pelo preço de referência.",
              `Medido às ${stamp().slice(11, 19)} UTC.`,
            ]
          : [
              numbers,
              `Stop loss de ${points(rule.config.stopLossPercent)}% e custo de saída medido de ${points(decision.exitCostPercent)} pontos de PnL: pelo valor realizável o stop dispararia logo na abertura.`,
              `O disparo pelo valor realizável fica segurado nos primeiros ${REALIZABLE_STOP_BIRTH_GRACE_MS / 60_000} min da regra; depois disso ele vale. Pelo preço de referência o stop segue valendo o tempo todo.`,
              "Para mudar: aumente o stop loss, desligue o PnL realizável ou salve a regra de novo confirmando esse stop.",
              `Medido às ${stamp().slice(11, 19)} UTC.`,
            ],
      subject: `${rule.position}:protection-${held.reason}`,
    });
    void record({
      wallet: rule.wallet,
      category: "automation",
      level: "warning",
      position: rule.position,
      message: `TP/SL · ${label} cruzado pelo valor realizável e não disparado (${held.reason === "cost-ceiling" ? "custo acima do teto da proteção" : "stop menor que o custo de saída, não confirmado"})`,
      data: {
        record: rule.id,
        unit: rule.config.unit,
        realizablePercent: decision.realizablePercent,
        referencePercent: decision.referencePercent,
        exitCostPercent: decision.exitCostPercent,
        saleCostRate: decision.saleCostRate,
      },
    }).catch(() => undefined);
  }
  /** Room in the budget of the realizable quotes for the second quote of
   * the pair that `memory.protective` has just started. */
  function holdPair(position: Position, firstAt: number) {
    try {
      d.holdPair?.(position, firstAt + REALIZABLE_PERSIST_MAX_MS);
    } catch {
      /* a courtesy: the second quote is asked all the same */
    }
  }
  /** Notices of a pair that does not complete, waiting to go out, by
   * wallet. Many positions cross together when the quota is disputed, and
   * one notice per position would run into the notifier's own limit: the
   * ones that come due within PAIR_NOTICE_GROUP_MS of the first go out as
   * one notice listing the positions. Sent by the next evaluation of any
   * rule after that window (`force`: at once, the service is stopping). */
  const pairBatches = new Map<string, { at: number; items: PairItem[] }>();
  function flushPairNotices(force = false) {
    for (const [wallet, batch] of pairBatches) {
      if (!force && d.now() - batch.at < PAIR_NOTICE_GROUP_MS) continue;
      pairBatches.delete(wallet);
      const [first] = batch.items;
      const numbers = (item: PairItem) =>
        `PnL em ${item.unit.toUpperCase()} pelo valor realizável (${item.by === "quote" ? "última cotação" : "estimativa"}): ${formatPercent(item.percent)} · pelo preço de referência: ${formatPercent(item.referencePercent)}`;
      const pairText = `A proteção pelo valor realizável só prepara a saída com duas cotações de venda que cruzem o limite, ${REALIZABLE_PERSIST_MIN_MS / 1000} a ${REALIZABLE_PERSIST_MAX_MS / 1000} s uma da outra.`;
      const action =
        "O que você pode fazer: se quiser sair agora, feche a posição você mesmo (Zap Out no painel ou no bot). Para o par se completar: menos posições com PnL realizável ligado no TP/SL ao mesmo tempo, ou um plano da Jupiter com mais cota.";
      const measured = `Medido às ${stamp().slice(11, 19)} UTC.`;
      if (batch.items.length === 1)
        emit({
          type: "exit-failed",
          wallet,
          pool: first.pool,
          position: first.position,
          level: "warning",
          title: `${first.label} pelo valor realizável cruzado há ${first.minutes} min, sem as duas cotações que confirmam a saída`,
          details: [
            numbers(first),
            `${pairText} Há ${first.minutes} min esse par não se completa: ${first.why}`,
            `Pelo preço de referência o ${first.label.toLowerCase()} continua valendo e não depende de cotação: se o PnL de referência cruzar o limite, a saída é preparada.`,
            action,
            measured,
          ],
          subject: `${first.position}:protection-pair`,
        });
      else {
        const shown = batch.items.slice(0, PAIR_NOTICE_LINES);
        emit({
          type: "exit-failed",
          wallet,
          level: "warning",
          title: `${batch.items.length} posições com a proteção pelo valor realizável cruzada, sem as duas cotações que confirmam a saída`,
          details: [
            ...shown.map(
              (item) =>
                `• ${item.position.slice(0, 4)}…${item.position.slice(-4)} · ${item.label} cruzado há ${item.minutes} min · ${numbers(item)}`,
            ),
            ...(batch.items.length > shown.length
              ? [`… e mais ${batch.items.length - shown.length}.`]
              : []),
            `${pairText} Esse par não se completa nessas posições: ${first.why}`,
            "Pelo preço de referência a proteção de cada uma continua valendo e não depende de cotação: se o PnL de referência cruzar o limite, a saída é preparada.",
            action.replace("feche a posição", "feche as posições"),
            measured,
          ],
          subject: `${wallet}:protection-pair:${d.now()}`,
        });
      }
    }
  }
  /** Protection by the realizable value alone needs two quotes 15 to 30 s
   * apart. With the quota disputed or the quotes failing the pair may never
   * come, and the rule would only alternate "waiting for the second quote"
   * and "watching". So the wait is counted from the first reading that
   * shows the limit crossed (a quote, or the estimate between quotes) and
   * told to the owner after REALIZABLE_PAIR_NOTICE_MS, then at most every
   * REALIZABLE_PAIR_REPEAT_MS. A reading with a realizable value or estimate
   * back inside the limits ends the count; one that says nothing about that
   * value (no quote and no estimate) neither feeds nor ends it, until what
   * was last seen is older than an estimate may be
   * (REALIZABLE_COST_MAX_AGE_MS). Kept in memory: a restart starts the count
   * again. It changes nothing in what fires. */
  function notePairWait(
    rule: PositionExitRule,
    job: Job,
    decision: PositionExitDecision,
    persisting: { kind: PositionExitTriggerKind } | undefined,
  ) {
    if (!rule.config.realizablePnl) return;
    const memory = (job.exitCost ||= {});
    const at = d.now();
    // A drop seen only in the pool price waits for something else, and has
    // its own notice.
    const kind =
      persisting?.kind ??
      (decision.kind === "wait" && !decision.poolDropHeld
        ? decision.estimateCrossed
        : undefined);
    if (kind)
      memory.pairWait = {
        since: memory.pairWait?.since ?? at,
        seenAt: at,
        kind,
        by: persisting ? "quote" : "estimate",
        percent: persisting
          ? decision.percent
          : (decision.estimatedPercent ?? decision.percent),
        referencePercent: decision.referencePercent,
      };
    else if (
      decision.kind === "wait" &&
      (decision.poolDropHeld ||
        decision.basis === "realizable" ||
        decision.basis === "estimated")
    )
      memory.pairWait = undefined;
    // Nothing has shown the limit crossed for as long as an estimate may
    // live: what is known is too old to count from or to tell.
    if (
      memory.pairWait &&
      at - memory.pairWait.seenAt > REALIZABLE_COST_MAX_AGE_MS
    )
      memory.pairWait = undefined;
    const wait = memory.pairWait;
    if (
      !wait ||
      at - wait.since < REALIZABLE_PAIR_NOTICE_MS ||
      at - (memory.pairNoticeAt ?? -Infinity) < REALIZABLE_PAIR_REPEAT_MS
    )
      return;
    memory.pairNoticeAt = at;
    const label = exitKindLabels[wait.kind];
    const minutes = Math.floor((at - wait.since) / 60_000);
    const failure = memory.lastFailure;
    // Handed over to the wallet's batch: with many positions crossed at
    // once, one notice lists them all (flushPairNotices).
    const batch = pairBatches.get(rule.wallet) ?? { at, items: [] };
    pairBatches.set(rule.wallet, batch);
    batch.items.push({
      pool: rule.pool,
      position: rule.position,
      unit: rule.config.unit,
      label,
      minutes,
      by: wait.by,
      percent: wait.percent,
      referencePercent: wait.referencePercent,
      why: failure
        ? `${REALIZABLE_GAP_LABEL[failure.code] ?? REALIZABLE_GAP_LABEL["no-quote"]}. ${failure.reason}`
        : "as cotações não chegaram duas vezes dentro desse intervalo.",
    });
    void record({
      wallet: rule.wallet,
      category: "automation",
      level: "warning",
      position: rule.position,
      message: `TP/SL · ${label} cruzado pelo valor realizável há ${minutes} min sem o par de cotações que confirma a saída`,
      data: {
        record: rule.id,
        unit: rule.config.unit,
        by: wait.by,
        percent: wait.percent,
        referencePercent: wait.referencePercent,
        since: new Date(wait.since).toISOString(),
        reason: failure?.reason,
      },
    }).catch(() => undefined);
  }
  return {
    takeProfitWait,
    noteProtectionHeld,
    holdPair,
    flushPairNotices,
    notePairWait,
  };
}
