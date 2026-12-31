import type { SimDepth } from "./simulator";

/** The pool's liquidity (everyone's) in each bar of a position's bin chart,
 * in the pool's quote token. A bar groups bins `start` to `end`; one with
 * any bin past what was read is unknown, never zero. */
export function poolDepthPerBar(
  bars: { start: number; end: number }[],
  depth: SimDepth,
  activeId: number,
): (number | undefined)[] {
  const center = depth.activeId ?? activeId;
  const at = (bin: number) =>
    bin === center
      ? depth.active
      : bin < center
        ? depth.below[center - bin - 1]
        : depth.above[bin - center - 1];
  return bars.map((bar) => {
    let total = 0;
    for (let bin = bar.start; bin <= bar.end; bin++) {
      const amount = at(bin);
      if (amount === undefined) return undefined;
      total += amount;
    }
    return total;
  });
}

/** Below this many bars, or this far over the rest, nothing is a spike. */
const SPIKE_MIN_BARS = 12;
const SPIKE_TIMES = 1.6;

/** What the top of the box stands for: the fullest bar, unless a few stand
 * alone far over all the others (one LP's single bin). Those are cut at the
 * top, and `cut` says so: with them as the scale every other bar would lie
 * flat on the floor. */
export function poolDepthScale(amounts: (number | undefined)[]): {
  top: number;
  cut: boolean;
} {
  const sorted = amounts
    .filter((a): a is number => a !== undefined)
    .sort((a, b) => b - a);
  const full = sorted[0] ?? 0;
  if (sorted.length < SPIKE_MIN_BARS) return { top: full, cut: false };
  // The fullest bar once the 5% that could be spikes are set apart.
  const rest = sorted[Math.max(1, Math.floor(sorted.length * 0.05))];
  return rest > 0 && full > rest * SPIKE_TIMES
    ? { top: rest * 1.15, cut: true }
    : { top: full, cut: false };
}

/** Those amounts as SVG paths over a `bars.length` × 100 box: a step per bar,
 * broken where a bar is unknown. `area` is closed on the floor, `line` is its
 * top alone. Empty when there is nothing to draw. */
export function poolDepthPaths(amounts: (number | undefined)[]): {
  area: string;
  line: string;
  cut: boolean;
} {
  const { top, cut } = poolDepthScale(amounts);
  let area = "";
  let line = "";
  if (!(top > 0)) return { area, line, cut: false };
  let open = false;
  amounts.forEach((amount, i) => {
    if (amount === undefined) {
      if (open) area += "V100Z";
      open = false;
      return;
    }
    const y = +(100 - Math.min(1, amount / top) * 100).toFixed(2);
    area += open ? `V${y}H${i + 1}` : `M${i} 100V${y}H${i + 1}`;
    line += open ? `V${y}H${i + 1}` : `M${i} ${y}H${i + 1}`;
    open = true;
  });
  if (open) area += "V100Z";
  return { area, line, cut };
}
