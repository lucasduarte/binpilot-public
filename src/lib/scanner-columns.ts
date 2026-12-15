/** Columns of the scanner table: the "Essencial / Completo" preset (Essencial
 * by default, each browser keeps its own) and the data columns that no pool of the search
 * has a value for, hidden whatever the preset (without the Jupiter key,
 * 1h, 24h and Compras 1h are "—" on every row). Keys are the ScannerTable's
 * column keys. */
export type ColumnPreset = "essential" | "full";
export const COLUMN_PRESETS: readonly { id: ColumnPreset; label: string }[] = [
  { id: "essential", label: "Essencial" },
  { id: "full", label: "Completo" },
];
/** The chevron and the pool (its actions too) are always there. */
export const FIXED_COLUMNS: readonly string[] = ["expand", "pool"];
/** The default columns, in this order (Essencial draws them so; Completo
 * keeps the table order): the pool's quality, its market and the "Período"
 * window's volume and fees/TVL. The rest is in Completo. */
export const ESSENTIAL_COLUMNS: readonly string[] = [
  "score",
  "trend",
  "age",
  "mcap",
  "tvl",
  "volume",
  "feeTvl",
  "change1h",
  "change24h",
];
/** Read from the token market (DexScreener caps, Jupiter's token data with
 * the owner's key) after the pools arrive: judged empty only once that read
 * has landed, so they do not drop out and back while it runs. */
export const MARKET_COLUMNS: readonly string[] = [
  "mcap",
  "fdv",
  "holders",
  "change5m",
  "change1h",
  "change6h",
  "change24h",
  "buys1h",
];
/** Read only from Jupiter's token data. */
export const JUPITER_COLUMNS: readonly string[] = [
  "change5m",
  "change1h",
  "change6h",
  "change24h",
  "buys1h",
];

/** A stored preset is kept (it was chosen by a click: nothing is stored
 * before one); anything else (nothing stored, an old value) is Essencial. */
export const parseColumnPreset = (raw: unknown): ColumnPreset =>
  raw === "full" ? "full" : "essential";

/** The columns of `values` that no row has a value for (`undefined` on
 * every row, what the table shows as "—"). None without rows; the market
 * columns only once `marketRead`. */
export function emptyColumns<R>(
  rows: readonly R[],
  values: Readonly<Record<string, (row: R) => unknown>>,
  options: { marketRead: boolean },
): string[] {
  if (!rows.length) return [];
  return Object.keys(values).filter(
    (key) =>
      (options.marketRead || !MARKET_COLUMNS.includes(key)) &&
      rows.every((row) => values[key](row) === undefined),
  );
}

/** The columns to draw: the fixed ones, then those of the preset that have
 * data (Completo in table order, Essencial in ESSENTIAL_COLUMNS order), then
 * the sorted column when the preset leaves it out, so a sort is never
 * invisible. */
export function visibleColumns(
  keys: readonly string[],
  options: {
    preset: ColumnPreset;
    empty: readonly string[];
    sortKey?: string;
  },
): string[] {
  const usable = (key: string) =>
    keys.includes(key) && !options.empty.includes(key);
  if (options.preset === "full")
    return keys.filter((key) => FIXED_COLUMNS.includes(key) || usable(key));
  const shown = [
    ...keys.filter((key) => FIXED_COLUMNS.includes(key)),
    ...ESSENTIAL_COLUMNS.filter(usable),
  ];
  const sorted = options.sortKey;
  if (sorted && usable(sorted) && !shown.includes(sorted)) shown.push(sorted);
  return shown;
}

/** The empty columns this preset would show: what the "Sem dados" note
 * lists. */
export const missingColumns = (
  empty: readonly string[],
  preset: ColumnPreset,
) =>
  empty.filter(
    (key) =>
      !FIXED_COLUMNS.includes(key) &&
      (preset === "full" || ESSENTIAL_COLUMNS.includes(key)),
  );

/** Columns that repeat another at this "Período" window (Volume 24h twice,
 * say), left out of the table. Completo keeps its fixed windows and drops
 * the "Período" twin; Essencial shows the "Período" columns, so it drops the
 * fixed twin (only there when sorted by it). */
export function windowDuplicates(
  window: string,
  preset: ColumnPreset,
): string[] {
  const twins: Record<string, Record<string, string>> = {
    "30m": { fees: "fees30m", volume: "volume30m", feeTvl: "apr30m" },
    "1h": { volume: "volume1h" },
    "4h": { volume: "volume4h" },
    "24h": { volume: "volume24h", feeTvl: "apr24h" },
  };
  const pairs = twins[window] ?? {};
  return preset === "full" ? Object.keys(pairs) : Object.values(pairs);
}
