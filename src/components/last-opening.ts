import { liquidityRange } from "@/lib/math";
import { OPENING_RANGE_MODES } from "@/lib/headroom";
import { strategies } from "@/lib/strategies";
import type { Pool, Strategy } from "@/lib/types";
import { rangePercentsValid } from "./decimal-field";
import type { RangeMode } from "./auto-grid-toggle";

/** The last plain opening sent from this browser: what "Repetir última
 * abertura" fills. An Auto Grid is not kept:
 * these fields alone would repeat it as a plain position. Per viewer: nothing
 * here decides what is sent, only what the form shows first. */
export const LAST_OPENING_KEY = "binpilot-community:last-opening";

export type OpeningRange = {
  rangeMode: RangeMode;
  lower: number;
  upper: number;
};
export type LastOpening = OpeningRange & {
  pool: string;
  name: string;
  strategy: Strategy;
  amountX: string;
  amountY: string;
};

type PoolRange = Pick<Pool, "price" | "binStep" | "activeId"> & {
  x: Pick<Pool["x"], "decimals">;
  y: Pick<Pool["y"], "decimals">;
};

const percent = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;
const text = (value: unknown) =>
  typeof value === "string" ? value : undefined;

/** A stored record, or nothing: a field out of place drops the whole record,
 * never half of it. */
export function parseLastOpening(raw: string | null | undefined) {
  if (!raw) return undefined;
  let value: Record<string, unknown>;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!value || typeof value !== "object") return undefined;
  const strategy = strategies.find((s) => s === value.strategy);
  const rangeMode = OPENING_RANGE_MODES.find(
    (mode) => mode === value.rangeMode,
  );
  const lower = percent(value.lower),
    upper = percent(value.upper),
    pool = text(value.pool),
    name = text(value.name),
    amountX = text(value.amountX),
    amountY = text(value.amountY);
  if (
    !pool ||
    !name ||
    !strategy ||
    !rangeMode ||
    lower === undefined ||
    upper === undefined ||
    amountX === undefined ||
    amountY === undefined
  )
    return undefined;
  return {
    pool,
    name,
    strategy,
    rangeMode,
    lower,
    upper,
    amountX,
    amountY,
  } satisfies LastOpening;
}

export function readLastOpening(storage: () => Pick<Storage, "getItem">) {
  try {
    return parseLastOpening(storage().getItem(LAST_OPENING_KEY));
  } catch {
    return undefined;
  }
}

export function saveLastOpening(
  storage: () => Pick<Storage, "setItem">,
  opening: LastOpening,
) {
  try {
    storage().setItem(LAST_OPENING_KEY, JSON.stringify(opening));
  } catch {
    /* The next opening starts from the defaults. */
  }
}

/** The range of the last opening sent from this browser, an Auto Grid's too:
 * what a new opening starts from. Kept apart from the record above, which
 * leaves an Auto Grid out so that "Repetir" never repeats one as a plain
 * position. */
export const LAST_RANGE_KEY = "binpilot-community:last-range";

export function parseLastRange(
  raw: string | null | undefined,
): OpeningRange | undefined {
  if (!raw) return undefined;
  let value: Record<string, unknown>;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!value || typeof value !== "object") return undefined;
  const rangeMode = OPENING_RANGE_MODES.find(
    (mode) => mode === value.rangeMode,
  );
  const lower = percent(value.lower),
    upper = percent(value.upper);
  if (!rangeMode || lower === undefined || upper === undefined)
    return undefined;
  return { rangeMode, lower, upper };
}

/** The last range used; a browser that has none yet has its last opening's. */
export function readLastRange(storage: () => Pick<Storage, "getItem">) {
  try {
    return (
      parseLastRange(storage().getItem(LAST_RANGE_KEY)) ??
      readLastOpening(storage)
    );
  } catch {
    return undefined;
  }
}

export function saveLastRange(
  storage: () => Pick<Storage, "setItem">,
  { rangeMode, lower, upper }: OpeningRange,
) {
  try {
    storage().setItem(
      LAST_RANGE_KEY,
      JSON.stringify({ rangeMode, lower, upper }),
    );
  } catch {
    /* The next opening starts from the defaults. */
  }
}

/** The bins of a range in this pool; undefined when it holds none. */
export function rangeBins(range: OpeningRange, pool: PoolRange) {
  if (!rangePercentsValid(range.rangeMode, range.lower, range.upper))
    return undefined;
  try {
    const { minBin, maxBin } = liquidityRange(
      pool.price,
      range.lower,
      range.upper,
      pool.binStep,
      pool.x.decimals,
      pool.y.decimals,
      range.rangeMode,
      pool.activeId,
    );
    return maxBin - minBin + 1;
  } catch {
    return undefined;
  }
}

const fits = (range: OpeningRange, pool: PoolRange, maxBins: number) => {
  const bins = rangeBins(range, pool);
  return bins !== undefined && bins <= maxBins;
};

/** The range a new opening shows first: the last one used, unless this pool
 * cannot take it (a width in percent is many more bins at a small bin step),
 * where it is the wizard's default width on both sides. No pool yet: the last
 * one, judged once a pool is chosen. */
export function startingRange(
  last: OpeningRange | undefined,
  pool: PoolRange | undefined,
  maxBins: number,
  width: number,
): OpeningRange {
  if (last && (!pool || fits(last, pool, maxBins)))
    return {
      rangeMode: last.rangeMode,
      lower: last.lower,
      upper: last.upper,
    };
  return { rangeMode: "both", lower: width, upper: width };
}

/** Why the last opening cannot be repeated now, in the owner's words, or
 * nothing. `refusal`: what the dollar world says of this pool, if anything. */
export function repeatRefusal(
  last: LastOpening,
  pool: PoolRange,
  maxBins: number,
  refusal?: string,
) {
  if (refusal) return `${last.name} não pode ser aberta agora. ${refusal}`;
  if (!fits(last, pool, maxBins))
    return `A faixa da última abertura não cabe mais em ${last.name}. Escolha uma pool.`;
  return undefined;
}

/** The last pool could not be read. */
export const repeatUnreadable = (last: LastOpening, reason: string) =>
  `Não foi possível ler ${last.name}: ${reason} Nada foi preenchido. Escolha uma pool.`;
