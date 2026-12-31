"use client";

import { uiText } from "@/lib/i18n";
import { useEffect, useMemo, useState } from "react";
import { ChartLineUp } from "@phosphor-icons/react";
import { cardAmount } from "@/lib/card-format";
import type { OpeningRangeMode } from "@/lib/headroom";
import { percentExits, type OutcomeMark } from "@/lib/outcome-marks";
import type { LevelScale } from "@/lib/range-level";
import { levelText } from "@/lib/range-level";
import {
  openingFeesPerHour,
  openingOutcome,
  poolFeesPerHourUsd,
  poolPriceOf,
  worstCase,
} from "@/lib/position-outcome";
import type { SimDepth } from "@/lib/simulator";
import { strategyLabels } from "@/lib/strategies";
import { tokenIsInverted } from "@/lib/token-side";
import type { Pool, Strategy } from "@/lib/types";
import { DisclosureSummary } from "./disclosure-summary";
import { usePoolValueScale } from "./opening-price-chart";
import { OutcomeCurve, outcomePercent, paybackText } from "./outcome-curve";
import { usePoolBins } from "./use-pool-bins";

/** Whether the curve is open: this browser's last choice. Without one it
 * starts open where the screen is tall enough for the wizard to hold it. */
const SHOWN_KEY = "binpilot-community:opening-outcome:v1";
const TALL_SCREEN = 900;

const typed = (text: string) => Number(text.trim().replace(",", ".")) || 0;

/** The opening's TP/SL in percent as typed (position-exit-control.tsx). */
type ExitDraft = {
  unit: "sol" | "usd";
  tpEnabled: boolean;
  tpPercent: string;
  slEnabled: boolean;
  slPercent: string;
};

/** Hours of fees that pay the worst case, from the pool's last day and its
 * liquidity now; undefined when any part is unknown. */
export function worstPayback(
  pool: Pool,
  outcome: NonNullable<ReturnType<typeof openingOutcome>>,
  loss: number,
  depth: SimDepth | undefined,
) {
  const active = depth?.activeId ?? pool.activeId;
  if (!depth || active === undefined || !(loss < 0)) return undefined;
  const usd = poolFeesPerHourUsd(pool);
  const quoteUsd =
    outcome.unit === "usd" ? 1 : (tokenIsInverted(pool) ? pool.x : pool.y).usd;
  if (usd === undefined || !quoteUsd || !(quoteUsd > 0)) return undefined;
  const perHour = openingFeesPerHour({
    bins: outcome.bins,
    activeId: active,
    depth,
    poolPerHour: usd / quoteUsd,
  });
  return perHour ? -loss / perHour : undefined;
}

/** Before "Revisar": the worst the range itself can do, always in view, and
 * the result at each price of the token, one tap away. Nothing here sends
 * anything nor changes what is reviewed. */
export function OpeningOutcome({
  pool,
  range,
  rangeMode,
  strategy,
  amountX,
  amountY,
  exit,
  hidden = false,
}: {
  pool: Pool;
  range: { minBin: number; maxBin: number } | null | undefined;
  rangeMode: OpeningRangeMode;
  strategy: Strategy;
  amountX: string;
  amountY: string;
  exit?: ExitDraft;
  hidden?: boolean;
}) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    let saved: string | null = null;
    try {
      saved = localStorage.getItem(SHOWN_KEY);
    } catch {
      /* No storage: by the screen. */
    }
    setOpen(saved ? saved === "1" : window.innerHeight >= TALL_SCREEN);
  }, []);
  const marketCap = usePoolValueScale(pool);
  const min = range?.minBin;
  const max = range?.maxBin;
  // The other shape for the same money: what the choice of shape changes.
  const against: Strategy = strategy === "spot" ? "bidask" : "spot";
  const [outcome, other] = useMemo(() => {
    const of = (shape: Strategy) =>
      min === undefined || max === undefined
        ? undefined
        : openingOutcome({
            pool,
            range: { minBin: min, maxBin: max },
            rangeMode,
            strategy: shape,
            amountX: typed(amountX),
            amountY: typed(amountY),
          });
    return [of(strategy), of(against)];
  }, [pool, min, max, rangeMode, strategy, against, amountX, amountY]);
  const { depth } = usePoolBins(pool.address, !!outcome);
  if (!outcome) return null;
  const worst = worstCase(outcome);
  // Only token, over the price: it earns nothing until the price gets there.
  const hours = worst.fall
    ? undefined
    : worstPayback(pool, outcome, worst.result, depth);
  const marks: OutcomeMark[] = [
    { key: "now", price: outcome.now, label: "agora" },
    // Fees are not in the curve: the real trigger comes a little earlier on
    // the way up and later on the way down.
    ...percentExits(
      outcome,
      exit && {
        unit: exit.unit,
        takeProfitPercent: exit.tpEnabled ? typed(exit.tpPercent) : undefined,
        stopLossPercent: exit.slEnabled ? typed(exit.slPercent) : undefined,
      },
    ),
  ];
  return (
    <section
      className="opening-outcome"
      aria-label={uiText("Resultado desta abertura por preço")}
    >
      <WorstCaseLine
        pool={pool}
        marketCap={marketCap}
        unit={outcome.unit}
        worst={worst}
        hours={hours}
        hidden={hidden}
      />
      <details
        open={open}
        onToggle={(event) => {
          const next = event.currentTarget.open;
          if (next === open) return;
          setOpen(next);
          try {
            localStorage.setItem(SHOWN_KEY, next ? "1" : "0");
          } catch {
            /* Not remembered. */
          }
        }}
      >
        <DisclosureSummary icon={<ChartLineUp size={16} aria-hidden="true" />}>
          {uiText("Resultado por preço")}
        </DisclosureSummary>
        {open && (
          <>
            <OutcomeCurve
              outcome={outcome}
              pool={pool}
              marketCap={marketCap}
              marks={marks}
              name={strategyLabels[strategy]}
              compare={other && { name: strategyLabels[against], at: other.at }}
              hidden={hidden}
            />
            <p className="outcome-note">
              {uiText(
                "Sem as taxas que ela render e sem rebalancear no caminho.",
              )}
            </p>
          </>
        )}
      </details>
    </section>
  );
}

export function WorstCaseLine({
  pool,
  marketCap,
  unit,
  worst,
  hours,
  hidden = false,
}: {
  pool: Pool;
  marketCap?: LevelScale;
  unit: "sol" | "usd";
  worst: ReturnType<typeof worstCase>;
  hours: number | undefined;
  hidden?: boolean;
}) {
  const level = levelText(
    { pool, minBin: 0, maxBin: 0 },
    poolPriceOf(pool, worst.price),
    marketCap,
  );
  const percent =
    worst.percent === undefined
      ? undefined
      : outcomePercent(worst.percent, 100);
  return (
    <p
      className="opening-worst"
      title={uiText(
        worst.fall
          ? "Esta faixa fica toda acima do preço: é só token até ele subir, e a perda acompanha a queda."
          : "Com o preço no piso da faixa, tudo virou token. Abaixo dele a perda continua. As horas usam as taxas da pool nas últimas 24 h e a sua parte nos bins da faixa: é uma estimativa.",
      )}
    >
      <span>
        {uiText(
          worst.fall
            ? `Só token, sem piso. Se ele cair ${worst.fall}%:`
            : `Pior caso da faixa, em ${level}:`,
        )}{" "}
        <b className={hidden ? undefined : "negative"}>
          {hidden ? "••••" : cardAmount(worst.result, unit, true)}
          {percent && !hidden ? ` (${percent})` : ""}
        </b>
      </span>
      {hours !== undefined && (
        <span>
          {uiText(
            `cerca de ${paybackText(hours)} de taxas pagam, com o preço na faixa`,
          )}
        </span>
      )}
    </p>
  );
}
