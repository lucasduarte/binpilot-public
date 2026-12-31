"use client";

import { uiText } from "@/lib/i18n";
import { useState } from "react";
import { ChartLineUp } from "@phosphor-icons/react";
import {
  levelExits,
  percentExits,
  type OutcomeMark,
} from "@/lib/outcome-marks";
import { breakEven, type Outcome } from "@/lib/position-outcome";
import type { LevelScale } from "@/lib/range-level";
import type { ExitTriggerConfig, Pool } from "@/lib/types";
import { DisclosureSummary } from "./disclosure-summary";
import { OutcomeCurve } from "./outcome-curve";

/** The card's "Resultado por preço": what this position ends with at each
 * price of the token, with the price now, the break-even and the TP/SL that
 * is on. Closed until asked for, so the card opens as tall as before. */
export function PositionOutcomeCurve({
  outcome,
  judged = outcome,
  pool,
  marketCap,
  exit,
  hidden,
}: {
  outcome: Outcome;
  /** The curve a TP/SL judges by: the calculated result, whatever Entrada
   * was typed on the card (position-entry.ts). */
  judged?: Outcome;
  pool: Pool;
  marketCap?: LevelScale;
  /** The TP/SL being watched; absent: none is on. */
  exit?: ExitTriggerConfig;
  hidden: boolean;
}) {
  const [open, setOpen] = useState(false);
  const even = breakEven(outcome);
  const marks: OutcomeMark[] = [
    { key: "now", price: outcome.now, label: "agora" },
    ...(even.kind === "price" && !hidden
      ? [{ key: "even" as const, price: even.price, label: "empate" }]
      : []),
    // A side set as a level is that level; else the one in percent.
    ...[
      ...levelExits(pool, exit?.levels),
      ...percentExits(judged, exit),
    ].filter((mark, i, all) => all.findIndex((m) => m.key === mark.key) === i),
  ];
  return (
    <details
      className="position-outcome"
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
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
            name="Esta posição"
            hidden={hidden}
          />
          <p className="outcome-note">
            {uiText(
              "Com as taxas até agora, sem contar as próximas nem novos rebalanceamentos.",
            )}
          </p>
        </>
      )}
    </details>
  );
}
