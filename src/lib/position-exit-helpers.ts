import { isExitActive } from "./rule-state";
import { fmtQuoteAmount } from "./quote";
import { saleOutputOf } from "./sale-output";
import { isRecoveryActive } from "./operation-recovery";
import { leftUnsold } from "./sale-dust";
import {
  FEE_DECAY_MIN_SPAN_MS,
  feeDecayReadings,
  isProtectiveExit,
  outOfRangeRemainingMs,
  positionAgeHours,
  positionRangeSide,
  trailingFloor,
  type PositionExitDecision,
  type PositionExitState,
} from "./position-exit-policy";
import { formatPercent, formatSol, type NotificationEvent } from "./notify";
import { historyFingerprint } from "./closed-history-cache";
import { RENT_UNPROVEN_NOTE } from "./zap-out";
import { poolPriceConfirmed, priceTrailFields } from "./pool-price";
import { formatNumber } from "./display-format";
import type {
  ExitPreview,
  ExitTriggerConfig,
  Operation,
  Position,
  PositionExitRule,
  PositionExitTriggerKind,
} from "./types";
import type { CostsUnproven } from "./position-exit-types";
import {
  EXIT_SALE_DOUBT,
  EXIT_SALE_UNREAD,
  TAKE_PROFIT_HELD_NOTICE_AFTER_MS,
  TAKE_PROFIT_HELD_NOTICE_EVERY_MS,
  PNL_UNAVAILABLE_NOTICE_AFTER_MS,
} from "./position-exit-texts";

/** Pure pieces of the TP/SL monitor (position-exit.ts): what a reading
 * writes and tells, the lines of an exit's final notice and small helpers.
 * Nothing here reads the monitor's state (position-exit-context.ts). */

export const sameRecord = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);
export const active = (rule: PositionExitRule) => isExitActive(rule);
/** Created and never funded: no liquidity in any bin. */
export const emptyPosition = (position: Position) =>
  Number(position.amountX) === 0 && Number(position.amountY) === 0;
/** "stop em −15%, take profit em +30%": what an armed rule will act on. */
export function exitTriggersText(config: ExitTriggerConfig) {
  const unit = config.unit.toUpperCase();
  return [
    config.stopLossPercent !== undefined
      ? `stop em −${config.stopLossPercent}%`
      : "",
    config.takeProfitPercent !== undefined
      ? `take profit em +${config.takeProfitPercent}%`
      : "",
    config.trailing
      ? `trailing a partir de +${config.trailing.activationPercent}% (devolve ${config.trailing.givebackPercent}%)`
      : "",
    config.outOfRange
      ? `saída após ${config.outOfRange.minutes} min fora da faixa${config.outOfRange.downsideOnly ? " (só por baixo)" : ""}`
      : "",
    config.maxAgeHours !== undefined
      ? `saída após ${config.maxAgeHours} h de posição`
      : "",
    config.feeDecay
      ? `saída com as fees abaixo de ${config.feeDecay.fractionPercent}% da taxa de entrada e do normal de 24 h (${feeDecayReadings(config.feeDecay)} leitura(s) seguidas, ao longo de pelo menos ${FEE_DECAY_MIN_SPAN_MS / 60_000} min)`
      : "",
  ]
    .filter(Boolean)
    .join(", ")
    .concat(` (PnL em ${unit})`);
}
export const finished = (
  op: Operation,
  recoveryActive: (id: string) => boolean = isRecoveryActive,
) =>
  op.status === "completed" &&
  op.verified === true &&
  (!op.input.zapOut ||
    op.zapOut?.state === "completed" ||
    // A claim's sale only touches collected tokens in the wallet: once it
    // is no longer converting here, it never keeps the TP/SL waiting.
    (op.input.action === "claim" &&
      (op.zapOut?.state === "paused" || !recoveryActive(op.id))));
export const isSaleDoubt = (message: string | undefined) =>
  message === EXIT_SALE_DOUBT || message === EXIT_SALE_UNREAD;
export function previewSummary(preview: ExitPreview) {
  return {
    status: preview.status,
    quotedAt: preview.quotedAt,
    expectedOutputSol: preview.expectedOutputSol,
    minimumOutputSol: preview.minimumOutputSol,
    blockedTokens: preview.blockedTokens,
    tokens: preview.tokens.map((token) => ({
      mint: token.mint,
      amountAtomic: token.amountAtomic,
      decimals: token.decimals,
      status: token.status,
      expectedOutputSol: token.expectedOutputSol,
      priceImpactPercent: token.priceImpactPercent,
      reason: token.reason,
    })),
  };
}
/** Persistence of a pool-only drop after a verified reading: what the
 * policy returned, cleared when it returned none. An unavailable reading
 * says nothing about the price and leaves it as it was. */
export function poolDropPatch(decision: PositionExitDecision) {
  return decision.kind === "unavailable"
    ? {}
    : {
        poolDropSince: decision.poolDropSince,
        poolDropSlot: decision.poolDropSlot,
        poolDropSeenAt: decision.poolDropSeenAt,
        realizableDropSince: decision.realizableDropSince,
        realizableDropSlot: decision.realizableDropSlot,
        realizableDropSeenAt: decision.realizableDropSeenAt,
      };
}
/** Since when the take profit is held, and whether a notice is due now. */
export function heldTakeProfitPatch(
  rule: PositionExitRule,
  decision: PositionExitDecision,
  now: number,
): Partial<PositionExitRule> {
  if (decision.kind === "unavailable") return {};
  if (!decision.poolTakeProfitHeld) return { takeProfitHeldSince: undefined };
  const started = Date.parse(rule.takeProfitHeldSince || "");
  const since = Number.isFinite(started) && started <= now ? started : now;
  const notified = Date.parse(rule.takeProfitHeldNotifiedAt || "");
  const due =
    now - since >= TAKE_PROFIT_HELD_NOTICE_AFTER_MS &&
    !(
      Number.isFinite(notified) &&
      notified <= now &&
      now - notified < TAKE_PROFIT_HELD_NOTICE_EVERY_MS
    );
  return {
    takeProfitHeldSince: new Date(since).toISOString(),
    ...(due ? { takeProfitHeldNotifiedAt: new Date(now).toISOString() } : {}),
  };
}
export function takeProfitHeldNotice(
  rule: PositionExitRule,
  position: Position,
  decision: PositionExitDecision,
  now: number,
): NotificationEvent {
  const since = Date.parse(rule.takeProfitHeldSince || "");
  const minutes = Number.isFinite(since)
    ? Math.max(1, Math.round((now - since) / 60_000))
    : undefined;
  const symbol = (mint: string) =>
    mint === position.pool.x.mint
      ? position.pool.x.symbol
      : mint === position.pool.y.mint
        ? position.pool.y.symbol
        : `${mint.slice(0, 5)}…`;
  const usd = (value: number) =>
    `$${formatNumber(value, { maximumSignificantDigits: 4 })}`;
  // The take profit is reached by the reference PnL; with the rule's
  // realizable option `percent` may be the realizable value or its estimate.
  const pnl = decision.referencePercent ?? decision.percent;
  const prices = (position.accounting?.prices || [])
    .filter((e) => e.source === "pool" && !poolPriceConfirmed(e))
    .map((e) =>
      e.jupiter?.usd !== undefined
        ? `${symbol(e.mint)}: pool ${usd(e.usd)}, última cotação da Jupiter ${usd(e.jupiter.usd)}${e.jupiter.ageSlots !== undefined ? ` (há ${e.jupiter.ageSlots} slots)` : ""}`
        : `${symbol(e.mint)}: pool ${usd(e.usd)}, sem cotação da Jupiter`,
    );
  return {
    type: "exit-held",
    wallet: rule.wallet,
    pool: rule.pool,
    pair: position.pool.name,
    position: rule.position,
    level: "warning",
    title: "Take profit aguardando confirmação do preço",
    details: [
      `PnL ${pnl !== undefined ? formatPercent(pnl) : "—"} em ${(rule.config.unit ?? "sol").toUpperCase()}${rule.config.realizablePnl ? " pelo preço de referência" : ""}${rule.config.takeProfitPercent !== undefined ? ` · take profit em ${formatPercent(rule.config.takeProfitPercent)}` : ""}`,
      ...prices,
      decision.reason || "",
      ...(minutes !== undefined ? [`Aguardando há ${minutes} min.`] : []),
      "O stop loss continua ativo. Para sair agora, feche a posição manualmente.",
    ].filter(Boolean),
  };
}
/** Since when the readings have no PnL, and whether the notice is due now. */
export function pnlUnavailablePatch(
  rule: PositionExitRule,
  decision: PositionExitDecision,
  now: number,
): Partial<PositionExitRule> {
  // Only time exits: a reading without a PnL holds nothing back.
  const byPnl =
    rule.config.takeProfitPercent !== undefined ||
    rule.config.stopLossPercent !== undefined ||
    rule.config.trailing !== undefined;
  if (decision.kind !== "unavailable" || !byPnl)
    return rule.pnlUnavailableSince || rule.pnlUnavailableNotifiedAt
      ? { pnlUnavailableSince: undefined, pnlUnavailableNotifiedAt: undefined }
      : {};
  const started = Date.parse(rule.pnlUnavailableSince || "");
  const since = Number.isFinite(started) && started <= now ? started : now;
  const due =
    !rule.pnlUnavailableNotifiedAt &&
    now - since >= PNL_UNAVAILABLE_NOTICE_AFTER_MS;
  return {
    pnlUnavailableSince: new Date(since).toISOString(),
    ...(due ? { pnlUnavailableNotifiedAt: new Date(now).toISOString() } : {}),
  };
}
export function pnlUnavailableNotice(
  rule: PositionExitRule,
  position: Position,
  decision: PositionExitDecision,
  since: string,
  now: number,
): NotificationEvent {
  const minutes = Math.max(1, Math.round((now - Date.parse(since)) / 60_000));
  return {
    type: "exit-held",
    wallet: rule.wallet,
    pool: rule.pool,
    pair: position.pool.name,
    position: rule.position,
    level: "warning",
    title: "TP/SL sem PnL para avaliar",
    details: [
      decision.reason || "",
      `Sem PnL verificado em ${(rule.config.unit ?? "sol").toUpperCase()} há ${minutes} min: stop loss, take profit e trailing não disparam enquanto isso durar. As saídas por tempo (fora da faixa, idade máxima) continuam valendo.`,
      "Para sair agora, feche a posição manualmente. Este aviso vem uma vez por ocorrência.",
    ].filter(Boolean),
    // One per episode: a later one is never taken for a repeat of this.
    subject: `${rule.position}:pnl-unavailable:${since}`,
  };
}
/** What one evaluation read, in the fields a later investigation needs.
 * Never throws: it runs between the decision and the execution of an exit. */
export function observedFields(
  read: { position?: Position; observedAt: number; currentSlot: number },
  config: ExitTriggerConfig,
  decision?: PositionExitDecision,
  tracked?: { state: PositionExitState; now: number },
): Record<string, unknown> {
  try {
    const p = read.position;
    const percent = decision?.percent;
    // Each trailing floor is compared with its own measure.
    const referencePercent = decision?.referencePercent ?? percent;
    const realizablePercent =
      decision?.realizablePercent ?? decision?.estimatedPercent;
    const realizableFloor =
      decision?.realizableFloorPercent ??
      (tracked
        ? trailingFloor(config.trailing, tracked.state.realizablePeakPercent)
        : undefined);
    const observedAt = new Date(read.observedAt);
    const floor =
      decision?.floorPercent ??
      (tracked
        ? trailingFloor(config.trailing, tracked.state.peakPercent)
        : undefined);
    const age = p && tracked ? positionAgeHours(p, tracked.now) : undefined;
    return {
      observedAt: Number.isNaN(observedAt.getTime())
        ? String(read.observedAt)
        : observedAt.toISOString(),
      slot: read.currentSlot,
      ...(p
        ? {
            snapshotSlot: p.snapshotSlot,
            pair: p.pool.name,
            activeBin: p.activeId,
            minBin: p.minBin,
            maxBin: p.maxBin,
            amountX: p.amountX,
            amountY: p.amountY,
            valueSol: p.valueSol,
            pnlStatus: p.pnl?.status,
            pnlSol: p.pnl?.sol,
            pnlSolPercent: p.pnl?.solPercent,
            pnlUsdPercent: p.pnl?.usdPercent,
            // What a rule in USD measures.
            pnlUsdHistoricalPercent: p.pnl?.usdHistoricalPercent,
            pnlReason: p.pnl?.reason,
            openedAt: p.openedAt,
            // Prices that did not come plainly from Jupiter, and any large
            // gap between Jupiter and the pool.
            ...priceTrailFields(p),
          }
        : {}),
      ...(decision
        ? {
            decision: decision.kind,
            unit: config.unit,
            percent,
            // Which PnL `percent` is, and both when the rule judges by the
            // realizable value: reference, realizable (a sale quote of this
            // reading) or the estimate, and the difference between them.
            pnlBasis: decision.basis ?? "reference",
            referencePercent,
            realizablePercent: decision.realizablePercent,
            estimatedPercent: decision.estimatedPercent,
            exitCostSol: decision.exitCostSol,
            exitCostPercent: decision.exitCostPercent,
            realizableFallback: decision.basisFallback,
            implausibleQuote: decision.implausibleQuote,
            heldTakeProfit: decision.heldTakeProfit,
            reason: decision.reason,
            // The take profit without a sale quote (quote-log.ts): what it
            // waits for, or that it fired by the reference for it.
            ...(decision.takeProfitQuoteWait
              ? {
                  quoteWait: decision.takeProfitQuoteWait.wait,
                  quoteAsks: decision.takeProfitQuoteWait.asks,
                  quoteRefused: decision.takeProfitQuoteWait.refused,
                  quoteMissingMs: decision.takeProfitQuoteWait.missingMs,
                }
              : {}),
            ...(decision.takeProfitQuoteMissing
              ? { quoteMissing: decision.takeProfitQuoteMissing }
              : {}),
            // Take profit waiting for a price that confirms it, and a
            // protective exit waiting for a pool-only drop to persist.
            ...(decision.poolTakeProfitHeld
              ? { poolTakeProfitHeld: true }
              : {}),
            ...(decision.poolDropHeld
              ? { poolDropHeld: decision.poolDropHeld }
              : {}),
            ...(decision.poolDropSince
              ? {
                  poolDropSince: decision.poolDropSince,
                  poolDropSlot: decision.poolDropSlot,
                }
              : {}),
            ...(decision.realizableDropSince
              ? {
                  realizableDropSince: decision.realizableDropSince,
                  realizableDropSlot: decision.realizableDropSlot,
                }
              : {}),
            peakPercent: decision.peakPercent,
            floorPercent: floor,
            realizablePeakPercent: decision.realizablePeakPercent,
            realizableFloorPercent: realizableFloor,
            // Distance to each configured trigger; zero or less = reached.
            ...(percent !== undefined && config.stopLossPercent !== undefined
              ? { toStopLoss: percent + config.stopLossPercent }
              : {}),
            ...(percent !== undefined && config.takeProfitPercent !== undefined
              ? { toTakeProfit: config.takeProfitPercent - percent }
              : {}),
            ...(referencePercent !== undefined && floor !== undefined
              ? { toTrailingFloor: referencePercent - floor }
              : {}),
            ...(realizablePercent !== undefined && realizableFloor !== undefined
              ? { toRealizableFloor: realizablePercent - realizableFloor }
              : {}),
          }
        : {}),
      ...(tracked && p
        ? {
            outOfRangeSince: tracked.state.outOfRangeSince,
            outOfRangeSide: tracked.state.outOfRangeSide,
            ...(config.outOfRange
              ? {
                  toOutOfRangeMs: outOfRangeRemainingMs(
                    config,
                    tracked.state,
                    positionRangeSide(p),
                    tracked.now,
                  ),
                }
              : {}),
            ...(config.maxAgeHours !== undefined && age !== undefined
              ? { ageHours: age, toMaxAgeHours: config.maxAgeHours - age }
              : {}),
          }
        : {}),
    };
  } catch {
    return {};
  }
}
/** A recorded fee-decay baseline that can be judged against. */
export const validFeeDecayBaseline = (
  baseline: PositionExitRule["feeDecayBaseline"],
) =>
  baseline &&
  typeof baseline.percent === "number" &&
  Number.isFinite(baseline.percent) &&
  baseline.percent > 0 &&
  Number.isFinite(Date.parse(baseline.at || ""))
    ? baseline
    : undefined;
export const lastSignature = (op: Operation) =>
  [...op.steps].reverse().find((step) => step.signature)?.signature;
/** The final notice of an exit sold on the ladder: per token, what was
 * realized (from the swap's receipts, when they tell) and on which step. A
 * take profit may have given part of the profit back to sell: this is where
 * the owner reads it. */
export function soldOnLadderLines(
  op?:
    | (Pick<Operation, "zapOut"> & Partial<Pick<Operation, "quote" | "input">>)
    | null,
) {
  // `receivedSol` is in the sale's output unit: SOL, or US$ in the dollar world.
  const dollar = (op?.quote ?? op?.input?.quote) === "USDC";
  return [
    ...(op?.zapOut?.tokens || [])
      // A token done without a sale (dust) is never said as sold
      // (unsoldLines says what it is).
      .filter((token) => token.slippageBps !== undefined && !leftUnsold(token))
      .map(
        (token) =>
          `${token.mint.slice(0, 4)}…${token.mint.slice(-4)}: vendido${typeof token.receivedSol === "number" && Number.isFinite(token.receivedSol) ? ` por ${dollar ? fmtQuoteAmount("USDC", token.receivedSol) : formatSol(token.receivedSol)}` : ""} no degrau de ${token.slippageBps! / 100}% de slippage (tentativa ${token.attempts}).`,
      ),
    // A protective exit that sold without the rent proof of its withdrawal
    // says so here, in the notice that already goes out.
    ...(op?.zapOut?.rentUnproven
      ? [
          `${RENT_UNPROVEN_NOTE} O aluguel desta saída fica fora do detalhe de custos (não comprovado).`,
        ]
      : []),
  ];
}
/** The final notice of an exit, per token its Zap Out finished without a
 * sale (sale-dust.ts leftUnsold): left in the wallet as dust, or no longer
 * in it. Never said as sold. */
export function unsoldLines(
  op?:
    | (Pick<Operation, "zapOut"> & Partial<Pick<Operation, "quote" | "input">>)
    | null,
) {
  const out = saleOutputOf(op?.quote ?? op?.input?.quote);
  return (op?.zapOut?.tokens || []).filter(leftUnsold).map((token) => {
    const name = `${token.mint.slice(0, 4)}…${token.mint.slice(-4)}`;
    return token.dust
      ? `🪙 ${name}: poeira (${token.amount}, cerca de ${token.dust.expectedOutput} ${out.name}) deixada na carteira, não vendida: vender custaria mais que o valor.`
      : `${name}: já não estava na carteira (vendido ou movido fora desta venda); nada vendido nesta saída.`;
  });
}
/** Identity of everything signature resolution depends on. A proof that all
 * attempts are finalized or expired is immutable for identical content. */
export const settlementFingerprint = (op: Operation) =>
  historyFingerprint([
    op.id,
    op.status,
    op.cancelledAt,
    op.steps,
    op.previousAttempts || [],
    op.events || [],
  ]);
/** "3 s", "15 s", "1 min", "5 min". */
export const retryWait = (ms: number) =>
  ms < 60_000
    ? `${Math.max(1, Math.ceil(ms / 1000))} s`
    : `${Math.round(ms / 60_000)} min`;
/** Where the exits of this kind that did not start are counted. */
export const failuresOf = (kind: PositionExitTriggerKind | undefined) =>
  kind && !isProtectiveExit(kind) ? "takeProfitFailures" : "triggerFailures";
/** What the rule says once its exit is proven: with a token kept by the
 * owner's decision, or done without a sale (dust), the exit is done all
 * the same, and says so (never as converted). */
export const completedMessage = (op: Operation) => {
  const tokens = op.zapOut?.tokens ?? [];
  const left = tokens.filter(leftUnsold);
  const sold = tokens.length > left.length;
  const unsold = `${left.some((token) => token.dust) ? " Poeira deixada na carteira, não vendida: vender custaria mais que o valor." : ""}${left.some((token) => !token.dust) ? " Um token já não estava na carteira (vendido ou movido fora desta venda)." : ""}`;
  const out = saleOutputOf(op.quote ?? op.input.quote).name;
  return op.zapOut?.kept?.length
    ? sold
      ? `TP/SL concluído: retirada e conversão para ${out} verificadas; o token marcado para não vender ficou na carteira.${unsold}`
      : `TP/SL concluído: retirada verificada; o token marcado para não vender ficou na carteira, nada ${unsold ? "vendido" : "a vender"}.${unsold}`
    : sold || !tokens.length
      ? `TP/SL concluído: retirada e conversão para ${out} verificadas.${unsold}`
      : `TP/SL concluído: retirada verificada; nada vendido.${unsold}`;
};
/** What the receipt of the doubted sale shows, in the owner's words. */
export const saleDoubtLine = (blind: CostsUnproven) =>
  blind.unreadable
    ? "O valor de SOL registrado no recibo de uma transação desta saída não é uma variação de saldo (não pôde ser lido): não dá para dizer, pelo recibo, quanto a venda rendeu, nem se rendeu."
    : `O recibo de uma venda veio sem os custos (taxa, gorjeta e aluguel das contas) e mostra que o saldo de SOL da carteira não subiu nela (${formatSol(Number(blind.solDelta))} no recibo): a venda pode não ter rendido nada.`;
/** What such an exit holds back while it waits (server-services
 * protectiveExitUnderWay: an exit of a protective trigger that has not
 * finished). A plain take profit holds none of it. */
export const saleDoubtHoldLines = (rule: PositionExitRule) =>
  rule.trigger && isProtectiveExit(rule.trigger.kind)
    ? [
        "Enquanto ela estiver assim, conta como saída de proteção em andamento. Por causa dela ficam em espera, na carteira inteira: a varredura automática, a retomada automática dos outros Zap Outs pausados e a coleta de “taxas ao sair por cima”.",
      ]
    : [];
