"use client";

import { uiText } from "@/lib/i18n";
import { ArrowSquareOut } from "@phosphor-icons/react";
import { numberFormat } from "@/lib/display-format";
import { depositSides, type OpeningRangeMode } from "@/lib/headroom";
import type { Pool } from "@/lib/types";

const pct = (n: number) =>
  `${numberFormat({ maximumFractionDigits: n >= 10 ? 0 : 1 }).format(n)}%`;

/** How the deposit splits between the pool's two tokens, by value in the
 * pool's quote (Y): the amounts typed, or the range's side when none is
 * typed yet. Undefined when it cannot be said (both sides, nothing typed). */
export function depositSplit(
  pool: Pick<Pool, "price" | "x" | "y">,
  amountX: string,
  amountY: string,
  rangeMode: OpeningRangeMode,
): { x: number; y: number } | undefined {
  const x = Number(amountX.replace(",", ".")) || 0;
  const y = Number(amountY.replace(",", ".")) || 0;
  const valueX = x > 0 && pool.price > 0 ? x * pool.price : 0;
  const total = valueX + (y > 0 ? y : 0);
  if (total > 0) {
    const share = (valueX / total) * 100;
    return { x: share, y: 100 - share };
  }
  const typed = depositSides(rangeMode, pool);
  if (typed.x && typed.y) return undefined;
  return typed.x ? { x: 100, y: 0 } : { x: 0, y: 100 };
}

/** The pool's fees of the last 24 h over its TVL, in % (undefined without
 * a TVL: an unlisted pool's figures are placeholders). */
export function feesOverTvl(pool: Pick<Pool, "fees24h" | "tvl">) {
  return pool.tvl > 0 && pool.fees24h >= 0
    ? (pool.fees24h / pool.tvl) * 100
    : undefined;
}

/** The line before "Revisar": how the deposit
 * splits, how many bins, what the pool paid its LPs in 24 h, and a link
 * that runs this strategy in the Simulador (a new browser tab). Read only:
 * the review stays the same. */
export function OpeningSummary({
  pool,
  bins,
  amountX,
  amountY,
  rangeMode,
  simulatorHref,
}: {
  pool: Pool;
  bins: number | undefined;
  amountX: string;
  amountY: string;
  rangeMode: OpeningRangeMode;
  simulatorHref?: string;
}) {
  const split = depositSplit(pool, amountX, amountY, rangeMode);
  const yield24h = feesOverTvl(pool);
  const parts = [
    split &&
      `${pool.x.symbol} ${pct(split.x)} · ${pool.y.symbol} ${pct(split.y)}`,
    bins !== undefined && `${bins} ${bins === 1 ? "bin" : "bins"}`,
    yield24h !== undefined && `Taxas/TVL 24h ${pct(yield24h)}`,
  ].filter((part): part is string => !!part);
  if (!parts.length && !simulatorHref) return null;
  return (
    <p className="opening-summary" aria-label={uiText("Resumo da abertura")}>
      <span>{uiText(parts.join(" · "))}</span>
      {simulatorHref && (
        <a
          className="text-button"
          href={simulatorHref}
          target="_blank"
          rel="noopener noreferrer"
          title={uiText(
            "Roda esta faixa e formato nas velas dos últimos dias desta pool, numa nova aba",
          )}
        >
          {uiText("Simular")} <ArrowSquareOut size={13} />
        </a>
      )}
    </p>
  );
}
