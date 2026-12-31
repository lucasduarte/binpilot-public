import {
  compactNumber,
  compactPercent,
  compactUsd,
  formatNumber,
  shortDuration,
} from "@/lib/display-format";
import { poolMarketTokens } from "@/lib/pool-market";
import { singleTokenFees } from "@/lib/pool-fee-mode";
import { windowDuplicates } from "@/lib/scanner-columns";
import { signedPercent } from "./scanner-pool-sections";
import { columnLabel, type Row } from "./scanner-table";
import type { ScannerPoolData } from "./scanner-pool-sections";

/** The Scanner's side by side: 2 to 4 pools, a line per figure, the best
 * value of each line marked. Pure: scanner-compare.tsx only draws it. */
export type CompareLine = {
  key: string;
  label: string;
  title?: string;
  cells: { text: string; best: boolean }[];
};

/** The columns with the best value: none when fewer than two are known, or
 * when they all are the same (nothing to tell them apart by). */
export function bestOf(
  values: (number | undefined)[],
  better: "high" | "low",
): boolean[] {
  const known = values.filter(
    (v): v is number => v !== undefined && Number.isFinite(v),
  );
  const none = values.map(() => false);
  if (known.length < 2 || known.every((v) => v === known[0])) return none;
  const best = better === "high" ? Math.max(...known) : Math.min(...known);
  return values.map((v) => v === best);
}

const percent = (value: number | undefined, digits = 1) =>
  value === undefined
    ? "—"
    : `${formatNumber(value, { maximumFractionDigits: digits })}%`;
/** Fees over TVL: two decimals while small, compact after (the table's). */
const rate = (value: number | undefined) =>
  value !== undefined && value < 10 ? percent(value, 2) : compactPercent(value);

export function compareLines(
  rows: Row[],
  data: Pick<ScannerPoolData, "risks" | "marketCaps" | "volumeWindow">,
  period: string,
): CompareLine[] {
  const token = (r: Row) => poolMarketTokens(r.pool)[0].mint;
  const line = (
    key: string,
    label: string,
    value: (r: Row) => number | undefined,
    text: (value: number | undefined, r: Row) => string,
    better?: "high" | "low",
    title?: string,
  ): CompareLine => {
    const values = rows.map(value);
    const texts = rows.map((r, i) => text(values[i], r));
    // Two that read the same are the same: a difference that does not show
    // marks neither over the other.
    const wins = better ? bestOf(values, better) : [];
    const shown = texts.filter((_, i) => wins[i]);
    const best = texts.map((t) => shown.includes(t));
    const tied = best.every(Boolean);
    return {
      key,
      label,
      ...(title ? { title } : {}),
      cells: texts.map((t, i) => ({ text: t, best: best[i] && !tied })),
    };
  };
  const usd = (value: number | undefined) => compactUsd(value);
  const lines = [
    line(
      "score",
      columnLabel("score", period),
      (r) => r.score,
      (v) => String(v),
      "high",
    ),
    line(
      "feeTvl",
      columnLabel("feeTvl", period),
      (r) => r.feeTvl,
      rate,
      "high",
      `Taxas de ${period} ÷ liquidez da pool (sem anualizar).`,
    ),
    line("apr30m", "Taxas/TVL 30m", (r) => r.apr30m, rate, "high"),
    line("apr24h", "Taxas/TVL 24h", (r) => r.apr24h, rate, "high"),
    line("volume", `Volume ${period}`, (r) => r.volume, usd, "high"),
    line("volume24h", "Volume 24h", (r) => r.volume24h, usd, "high"),
    // More liquidity is a calmer pool and a smaller share of its fees: no
    // side of it is "the best".
    line(
      "tvl",
      columnLabel("tvl", period),
      (r) => r.pool.tvl || undefined,
      usd,
    ),
    line(
      "fee",
      "Taxa base",
      (r) => r.pool.fee,
      (v) => percent(v, 3),
    ),
    line(
      "feeNow",
      "Taxa agora",
      (r) => r.feeNow,
      (v) => percent(v, 2),
    ),
    line(
      "feeToken",
      "Token da taxa",
      () => undefined,
      (_, r) =>
        r.pool.collectFeeMode === undefined
          ? "—"
          : singleTokenFees(r.pool)
            ? `só ${r.pool.y.symbol}`
            : `${r.pool.x.symbol} e ${r.pool.y.symbol}`,
    ),
    line("binStep", "Bin step", (r) => r.pool.binStep, String),
    line(
      "age",
      columnLabel("age", period),
      (r) => r.age,
      (v) => (v === undefined ? "—" : shortDuration(v)),
    ),
    line("mcap", columnLabel("mcap", period), (r) => r.marketCap, usd),
    line(
      "change1h",
      "Preço em 1h",
      (r) => r.change1h,
      (v) => signedPercent(v),
    ),
    line(
      "change24h",
      "Preço em 24h",
      (r) => r.change24h,
      (v) => signedPercent(v),
    ),
    line(
      "holders",
      columnLabel("holders", period),
      (r) => r.holders,
      (v) => (v === undefined ? "—" : compactNumber(v)),
      "high",
    ),
    line(
      "organic",
      "Organic",
      (r) => data.marketCaps[token(r)]?.insight?.organicScore,
      (v) =>
        v === undefined ? "—" : formatNumber(v, { maximumFractionDigits: 0 }),
      "high",
      "Organic score da Jupiter: quanto das negociações vem de carteiras reais (0 a 100).",
    ),
    line(
      "top10",
      "Top 10",
      (r) => data.risks[token(r)]?.top10,
      (v) => percent(v),
      "low",
      "Quanto do token está nas 10 maiores carteiras.",
    ),
    line(
      "bundles",
      "Bundles",
      (r) => data.risks[token(r)]?.bundles,
      (v) => percent(v),
      "low",
    ),
    line(
      "flags",
      "Alertas",
      (r) => r.flags.filter((f) => f.level === "suspect").length,
      (_, r) => {
        const told = r.flags.filter(
          (f) => f.level === "suspect" || f.level === "caution",
        );
        return told.length ? told.map((f) => f.label).join(", ") : "nenhum";
      },
      "low",
    ),
  ];
  const twins = new Set(windowDuplicates(data.volumeWindow, "essential"));
  // A figure nobody has is not a line.
  return lines.filter(
    (l) => !twins.has(l.key) && l.cells.some((c) => c.text !== "—"),
  );
}
