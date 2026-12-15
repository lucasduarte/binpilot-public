"use client";
import { uiText } from "@/lib/i18n";
import { Crosshair, Percent } from "@phosphor-icons/react";
import { Instrument } from "./terminal-presentation";
import { cardAmount } from "@/lib/card-format";
import { compactPercent, formatNumber } from "@/lib/display-format";
import type { PerformanceSummary } from "@/lib/consolidated-pnl";
import type { InRangeCard } from "@/lib/panel-summary";

/** " · 82% em 7d" for the "Dentro da faixa" reading, when sampled. */
export function presenceLabel(summary: PerformanceSummary) {
  return summary.presence.percent === undefined
    ? ""
    : ` · ${formatNumber(Math.round(summary.presence.percent))}% em 7d`;
}

/** Wallet fee APR (capital-weighted) with the fees × price/IL split in USD. */
export function PerformanceInstrument({
  summary,
  hidden,
  loaded,
  card,
}: {
  summary: PerformanceSummary;
  hidden: boolean;
  loaded: boolean;
  /** The summary card id (`data-card`), in the board's strips. */
  card?: string;
}) {
  const apr = summary.apr.usd;
  const fees = summary.fees.usd,
    price = summary.price.usd;
  const veil = (s: string) => (hidden ? "••••••" : s);
  const partial = loaded && summary.total > 0 && apr.covered < summary.total;
  return (
    <Instrument
      icon={<Percent size={17} weight="duotone" />}
      accent="brass"
      card={card}
      label={`APR de taxas${apr.estimated ? " · estimado" : ""}${partial && apr.value !== undefined ? " · parcial" : ""}`}
      value={veil(compactPercent(apr.value))}
      sub={
        <span
          title={
            hidden
              ? undefined
              : uiText(
                  `Média ponderada pelo capital médio de ${apr.covered}/${summary.total} posições. PnL em USD: taxas ${cardAmount(fees.value, "usd", true)} · preço/IL ${cardAmount(price.value, "usd", true)}.`,
                )
          }
        >
          {!loaded
            ? "—"
            : !summary.total
              ? uiText("Sem posições abertas")
              : fees.value === undefined
                ? uiText(`${apr.covered}/${summary.total} posições com APR`)
                : uiText(
                    veil(`${cardAmount(fees.value, "usd", true)} em taxas`),
                  )}
        </span>
      }
    />
  );
}

/** "Dentro da faixa" of a tab (panel-summary.ts inRangeCard over the tab's
 * positions), with the time in range of those same positions over 7 days.
 * The same card in the SOL and the dollar strips: a count, no amounts. */
export function InRangeInstrument({
  card,
  presence,
}: {
  card: InRangeCard;
  /** performanceSummary of the same tab's positions, same world. */
  presence: PerformanceSummary;
}) {
  return (
    <Instrument
      label="Dentro da faixa"
      card="in-range"
      icon={<Crosshair size={17} weight="duotone" />}
      accent={!card.total ? "neutral" : card.outside ? "loss" : "gain"}
      value={card.total ? `${card.inside}/${card.total}` : "—"}
      tone={card.outside ? "negative" : undefined}
      sub={!card.total ? card.line : `${card.line}${presenceLabel(presence)}`}
    />
  );
}
