import type { PositionExitRule } from "./types";

export function exitDistances(rule: PositionExitRule, now: number) {
  const checkedAt = Date.parse(rule.lastCheckedAt || "");
  const pnl = rule.lastPnlPercent;
  const fresh =
    Number.isFinite(checkedAt) &&
    checkedAt <= now &&
    now - checkedAt <= 90_000 &&
    typeof pnl === "number" &&
    Number.isFinite(pnl);
  return {
    fresh,
    checkedAt: Number.isFinite(checkedAt) ? checkedAt : undefined,
    pnl: fresh ? pnl : undefined,
    takeProfit:
      fresh && rule.config.takeProfitPercent !== undefined
        ? Math.max(0, rule.config.takeProfitPercent - pnl!)
        : undefined,
    stopLoss:
      fresh && rule.config.stopLossPercent !== undefined
        ? Math.max(0, pnl! + rule.config.stopLossPercent)
        : undefined,
  };
}

export function exitDistanceMeasure(
  rule: Pick<PositionExitRule, "lastPnlBasis"> & {
    config: Pick<PositionExitRule["config"], "realizablePnl">;
  },
) {
  if (!rule.config.realizablePnl) return "";
  return rule.lastPnlBasis === "realizable"
    ? "pelo valor realizável"
    : rule.lastPnlBasis === "estimated"
      ? "pela estimativa do valor realizável"
      : "pelo preço de referência";
}

/** Explain missing distances without presenting old observations as current. */
export function exitDistanceMessage(rule: PositionExitRule, now: number) {
  const distance = exitDistances(rule, now);
  if (distance.fresh) return undefined;
  if (rule.state === "paused" || rule.state === "disabled")
    return (
      rule.message || "Monitoramento pausado. Retome para atualizar o PnL."
    );
  if (
    typeof rule.lastPnlPercent === "number" &&
    Number.isFinite(rule.lastPnlPercent)
  )
    return "A última leitura do PnL expirou. Aguardando atualização do servidor.";
  return rule.message || "Aguardando a primeira leitura validada do PnL.";
}
