import {
  formatSignedPercent,
  formatSignedSol,
  formatSolAmount,
  formatSignedUsd,
  dollarResultText,
  realizedDollars,
} from "./telegram-format";
import { REALIZED_UNVERIFIED } from "./realized-exit-pnl";
import { valueScaleLabel, valueScaleText } from "./market-cap-scale";
import type {
  ExitTriggerConfig,
  PositionExitRule,
  PositionExitTriggerKind,
} from "./types";

/** PnL lines of the TP/SL notices. The trigger's number is an estimate taken
 * at the instant it fired, by one of two measures; the completion reports
 * what actually reached the wallet when the receipts prove it. The texts say
 * which is which, so the notice and the PnL card stop looking like two
 * versions of one number. Pure: formatting only. */

type Trigger = NonNullable<PositionExitRule["trigger"]>;
const amount = (percent: number | undefined, sol: number | undefined) =>
  `${formatSignedPercent(percent)}${sol !== undefined ? ` (${formatSignedSol(sol)})` : ""}`;
const MEASURE = {
  reference: "pelo preço de referência",
  realizable: "pelo valor realizável",
} as const;

/** The percentage of a rule with the amount of the same unit beside it: in
 * a USD rule the percentage is over the deposit in USD, so the amount is
 * the USD one, never the SOL one (another measure). */
const estimated = (
  unit: "sol" | "usd",
  trigger: Pick<Trigger, "pnlPercent" | "pnlSol" | "pnlUsd">,
) =>
  unit === "usd"
    ? `${formatSignedPercent(trigger.pnlPercent)}${trigger.pnlUsd !== undefined ? ` (${formatSignedUsd(trigger.pnlUsd)})` : ""}`
    : amount(trigger.pnlPercent, trigger.pnlSol);

/** A span of seconds as the notices say it. */
export const spanText = (seconds: number) =>
  seconds < 120
    ? `${Math.max(0, Math.round(seconds))} s`
    : `${Math.round(seconds / 60)} min`;
/** Why a take profit fired by the reference with the realizable PnL on:
 * the sale quote was missing (quote-log.ts), and what stood for it. */
export function quoteMissingLine(
  missing: NonNullable<Trigger["quoteMissing"]>,
) {
  const head = `A regra usa o valor realizável, mas a cotação de venda ficou sem resposta por ${spanText(missing.seconds)} (${missing.asks} ${missing.asks === 1 ? "tentativa" : "tentativas"}): o take profit disparou pelo preço de referência.`;
  return missing.estimatePercent !== undefined
    ? `${head} Pelo custo de saída medido há ${spanText(missing.estimateAgeSeconds ?? 0)}, o valor realizável estimado era ${formatSignedPercent(missing.estimatePercent)}, no alvo ou acima.`
    : `${head} Não havia custo de saída medido nos últimos 5 min: o resultado realizado pode ficar abaixo do alvo.`;
}

/** "Disparou": the estimate, its measure, and what the measure leaves out. */
export function triggerPnlLines(input: {
  unit: "sol" | "usd";
  /** The rule judges by the realizable value. */
  realizablePnl?: boolean;
  /** This exit leaves a token in the wallet ("🔒 Não vender"): it was not
   * in the sale quote (exit-cost.ts). */
  keeps?: boolean;
  trigger: Pick<
    Trigger,
    "pnlPercent" | "pnlSol" | "basis" | "referencePercent" | "exitCostSol"
  > &
    Partial<
      Pick<
        Trigger,
        "kind" | "pnlUsd" | "referenceFallbackMinutes" | "quoteMissing"
      >
    >;
}): string[] {
  const { trigger } = input;
  const unit = input.unit.toUpperCase();
  // A time exit fired without a verified PnL: nothing to estimate.
  if (trigger.pnlPercent === undefined)
    return [`PnL em ${unit} indisponível no disparo.`];
  const basis = trigger.basis ?? "reference";
  const lines = [
    `PnL estimado em ${unit}, ${MEASURE[basis]}: ${estimated(input.unit, trigger)}`,
  ];
  if (basis === "realizable") {
    lines.push(
      `${
        input.keeps
          ? "Cotação de venda só do que será vendido, com taxa da pool, impacto e custos de rede; o token marcado em 🔒 Não vender fica na carteira e conta pelo preço de referência."
          : "Cotação de venda dos tokens, com taxa da pool, impacto e custos de rede."
      }${trigger.referencePercent !== undefined ? ` Pelo preço de referência: ${formatSignedPercent(trigger.referencePercent)}.` : ""}`,
    );
    return lines;
  }
  if (input.realizablePnl) {
    if (trigger.kind === "take-profit" && trigger.quoteMissing)
      lines.push(quoteMissingLine(trigger.quoteMissing));
    else if (trigger.kind === "take-profit")
      lines.push(
        `A regra usa o valor realizável, mas o take profit ficou ${trigger.referenceFallbackMinutes ?? "vários"} min sem um valor realizável válido e caiu para o preço de referência, como configurado na regra.`,
      );
    else if (
      trigger.kind === "stop-loss" ||
      trigger.kind === "trailing-take-profit"
    )
      lines.push(
        "A regra usa o valor realizável, mas a proteção dispara pela primeira medida que cruza o limite: aqui, o preço de referência, sem esperar cotação de venda.",
      );
  }
  lines.push(
    "A venda costuma render menos que isso: taxa da pool, impacto de preço e custos de rede.",
  );
  return lines;
}

/** The level a take profit or stop loss by level fired at, as the owner
 * typed it ("Nível do take profit: MC $2.1M"); "" for any other exit or a
 * level saved without its typed value. */
export function levelTriggerLine(
  levels: ExitTriggerConfig["levels"],
  kind: PositionExitTriggerKind,
) {
  if (!levels || (kind !== "level-take-profit" && kind !== "level-stop-loss"))
    return "";
  const value =
    kind === "level-take-profit"
      ? levels.takeProfitValue
      : levels.stopLossValue;
  if (value === undefined) return "";
  const scale = levels.scale ?? "mc";
  return `Nível do ${kind === "level-take-profit" ? "take profit" : "stop loss"}: ${valueScaleLabel(scale)} ${valueScaleText(value, scale)}`;
}

/** "Concluído": the realized result when proven, otherwise the trigger's
 * estimate, named as such. The realized result is always in SOL; the
 * estimate is in the rule's unit, and a rule in USD says the two are not
 * the same basis. A result that counts a token the exit kept in the wallet
 * ("🔒 Não vender") is not called realized: that part was never sold, it is
 * valued at the reference price of its receipt. */
export function completionPnlLines(input: {
  unit: "sol" | "usd";
  trigger?: Pick<Trigger, "pnlPercent" | "pnlSol" | "pnlUsd" | "basis">;
  /** From the verified receipts (realizedExitPnl); absent = not proven. */
  realized?: {
    sol: number;
    solPercent?: number;
    /** The same receipts in real dollars, over the dollars put in. */
    usd?: number;
    basisUsd?: number;
    /** Tokens left in the wallet, counted in `sol` (RealizedExitPnl). */
    kept?: { estimatedSol: number }[];
    /** Its cycle is known to be unproven (cycleUnproven). */
    unverified?: boolean;
  };
}): string[] {
  const { trigger, realized } = input;
  const usd = input.unit === "usd";
  const estimate =
    trigger?.pnlPercent !== undefined
      ? `PnL estimado no disparo em ${input.unit.toUpperCase()}, ${MEASURE[trigger.basis ?? "reference"]}: ${estimated(
          input.unit,
          trigger,
        )}`
      : "";
  if (realized) {
    const result = `${formatSignedSol(realized.sol)}${realized.solPercent !== undefined ? ` (${formatSignedPercent(realized.solPercent)})` : ""}${realized.unverified ? ` · ${REALIZED_UNVERIFIED}` : ""}`;
    const dollars = dollarResultText(...realizedDollars(realized));
    const kept = realized.kept?.length
      ? realized.kept.reduce((sum, token) => sum + token.estimatedSol, 0)
      : undefined;
    return [
      ...(kept === undefined
        ? [
            `Resultado realizado${usd ? " em SOL" : ""}: ${result}`,
            "É o que entrou e saiu da carteira, do aporte à venda (mesma base do card de PnL).",
          ]
        : [
            `Resultado estimado${usd ? " em SOL" : ""}: ${result} · estimativa: conta o token mantido`,
            `Não é todo realizado: ${kept !== 0 && Math.abs(kept) < 0.0001 ? "" : "≈ "}${formatSolAmount(kept)} desse valor é o token que ficou na carteira, contado pelo preço de referência da retirada, não por uma venda. O restante é o que entrou e saiu da carteira, do aporte à venda.`,
          ]),
      dollars ? `Em dólar: ${dollars}` : "",
      estimate,
      estimate && usd && dollars
        ? "A estimativa da regra é em USD: compare com a linha em dólar, não com o percentual em SOL."
        : "",
      estimate && usd && !dollars
        ? `As bases são diferentes: o resultado ${kept === undefined ? "realizado " : ""}é medido em SOL e a estimativa da regra em USD; os dois percentuais não se comparam diretamente.`
        : "",
    ].filter(Boolean);
  }
  return estimate
    ? [
        estimate,
        "É a estimativa do instante do disparo, não o resultado realizado: esse ainda não pôde ser comprovado pelos recibos. Confira o card de PnL.",
      ]
    : [];
}
