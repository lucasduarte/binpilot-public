"use client";

import { useMemo } from "react";
import { numberFormat } from "@/lib/display-format";
import type { OpeningRangeMode } from "@/lib/headroom";
import { uiText } from "@/lib/i18n";
import {
  RANGE_LIMITS,
  priceSpans,
  spanCut,
  spanFits,
  spanPercents,
  spanSides,
  type PriceSpan,
  type SpanRead,
} from "@/lib/price-span";
import type { Pool } from "@/lib/types";
import { CANDLES_STALE_MS, usePoolCandles } from "./position-price-chart";
import { useNow } from "./use-now";

type Edges = { lower: number; upper: number };

/** A percent of a button: −0.21%, +4.8%, +250%, 0% with the price at that
 * end. The field gets the exact one. */
const short = (sign: "−" | "+", n: number) =>
  `${n ? sign : ""}${numberFormat({ maximumFractionDigits: n < 1 ? 2 : n < 100 ? 1 : 0 }).format(n)}%`;

/** "Mínimo e máximo de 1h · 4h · 24h · 7d" under the percents of the range:
 * one tap fills the fields with where the price has been (price-span.ts).
 * Only fills them: nothing is sent, and they can still be changed. */
export function OpeningPriceSpans({
  pool,
  mode,
  lower,
  upper,
  priceText,
  onPick,
}: {
  pool: Pool;
  mode: OpeningRangeMode;
  lower: number;
  upper: number;
  /** A pool price as the range's edges are written. */
  priceText: (price: number) => string;
  onPick: (edges: Partial<Edges>) => void;
}) {
  const now = useNow();
  const fine = usePoolCandles(pool.address, "5m", true);
  const day = usePoolCandles(pool.address, "30m", true);
  const week = usePoolCandles(pool.address, "4h", true);
  const spans = useMemo(
    () =>
      priceSpans(pool.price, {
        "5m": spanRead(fine, now),
        "30m": spanRead(day, now),
        "4h": spanRead(week, now),
      }),
    [pool.price, fine, day, week, now],
  );
  return (
    <PriceSpanChips
      {...{ pool, mode, lower, upper, spans, priceText, onPick }}
    />
  );
}

/** Candles as a window may use them: an old read is not "the last hour". */
export function spanRead(
  read: ReturnType<typeof usePoolCandles>,
  now: number,
): SpanRead {
  if (!read) return { state: "loading" };
  if (!read.candles || !read.at || now - read.at > CANDLES_STALE_MS)
    return { state: "failed" };
  return { state: "ready", candles: read.candles, at: read.at };
}

export function PriceSpanChips({
  pool,
  mode,
  lower,
  upper,
  spans,
  priceText,
  onPick,
}: {
  pool: Pool;
  mode: OpeningRangeMode;
  lower: number;
  upper: number;
  spans: PriceSpan[];
  priceText: (price: number) => string;
  onPick: (edges: Partial<Edges>) => void;
}) {
  if (!spans.length) return null;
  const sides = spanSides(mode);
  return (
    <div
      className="opening-price-spans"
      role="group"
      aria-labelledby="opening-price-spans"
    >
      <span id="opening-price-spans">
        {uiText(
          sides.lower && sides.upper
            ? "Mínimo e máximo de"
            : sides.lower
              ? "Mínimo de"
              : "Máximo de",
        )}
      </span>
      {spans.map((span) => {
        if (span.state !== "ready")
          return (
            <button
              key={span.key}
              type="button"
              className="chip"
              disabled
              aria-busy={span.state === "loading" || undefined}
              title={uiText(
                span.state === "loading"
                  ? "Carregando velas…"
                  : "Preços desta janela não lidos agora.",
              )}
            >
              {span.key} <small>{span.state === "loading" ? "…" : "—"}</small>
            </button>
          );
        const edges = spanPercents(pool, span);
        const fits = spanFits(pool, mode, edges);
        // The window goes past what the field takes: the range stops at
        // the limit, short of that price. Said on the button and its title.
        const cut = spanCut(pool, span);
        const beyond = (side: "lower" | "upper") =>
          cut[side]
            ? ` (${uiText("além do limite de")} ${side === "lower" ? "−" : "+"}${RANGE_LIMITS[side]}%${uiText(": a faixa termina antes dele")})`
            : "";
        const chosen =
          fits &&
          (!sides.lower || lower === edges.lower) &&
          (!sides.upper || upper === edges.upper);
        return (
          <button
            key={span.key}
            type="button"
            className={chosen ? "chip selected" : "chip"}
            aria-pressed={chosen}
            disabled={!fits}
            title={
              fits
                ? [
                    sides.lower &&
                      `${uiText("Preço mais baixo:")} ${priceText(span.low)}${beyond("lower")}`,
                    sides.upper &&
                      `${uiText("Preço mais alto:")} ${priceText(span.high)}${beyond("upper")}`,
                  ]
                    .filter(Boolean)
                    .join(" · ")
                : uiText(
                    "O preço de agora está na ponta desta janela: não sobra bin deste lado.",
                  )
            }
            onClick={() =>
              onPick({
                ...(sides.lower ? { lower: edges.lower } : {}),
                ...(sides.upper ? { upper: edges.upper } : {}),
              })
            }
          >
            {span.key}{" "}
            <small>
              {sides.lower && (
                <span>
                  {short("−", edges.lower)}
                  {cut.lower ? ` ${uiText("máx.")}` : ""}
                </span>
              )}{" "}
              {sides.upper && (
                <span>
                  {short("+", edges.upper)}
                  {cut.upper ? ` ${uiText("máx.")}` : ""}
                </span>
              )}
            </small>
          </button>
        );
      })}
    </div>
  );
}
