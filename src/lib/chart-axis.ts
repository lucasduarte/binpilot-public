/** Axes shared by the panel's SVG charts (position-price-chart.tsx,
 * simulator-charts.tsx): round times in the reader's own clock, and labels
 * that never sit on each other. Pure. */

import { currentLanguage, uiLocale } from "./i18n";

// "12 PM", not "12:00 PM": with the day before it, the longer one ran into
// the next label.
const hourText = (t: number) => {
  const at = new Date(t * 1000);
  return at.toLocaleTimeString(
    uiLocale(),
    currentLanguage() === "en"
      ? { hour: "numeric", ...(at.getMinutes() ? { minute: "2-digit" } : {}) }
      : { hour: "2-digit", minute: "2-digit" },
  );
};
const dayText = (t: number) =>
  new Date(t * 1000).toLocaleDateString(uiLocale(), {
    day: "2-digit",
    month: "2-digit",
  });

/** Round times from `first` to `last` for the bottom axis, at most about
 * `most`: the day on a daily step, else the hour, with the day where it
 * changes. Rounded on the local clock: a day's mark is its midnight, not
 * 21:00 of the day before. */
export function timeAxis(first: number, last: number, most = 6) {
  const span = last - first;
  const step =
    [0.25, 0.5, 1, 2, 3, 6, 12, 24, 48]
      .map((hours) => hours * 3600)
      .find((s) => span / s <= most) ?? 7 * 86_400;
  const offset = new Date(first * 1000).getTimezoneOffset() * 60;
  const ticks: { t: number; label: string; day?: boolean }[] = [];
  let lastDay = "";
  for (
    let t = Math.ceil((first - offset) / step) * step + offset;
    t <= last;
    t += step
  ) {
    const day = dayText(t);
    ticks.push({
      t,
      day: step < 86_400 && day !== lastDay,
      label:
        step >= 86_400
          ? day
          : day !== lastDay
            ? `${day} ${hourText(t)}`
            : hourText(t),
    });
    lastDay = day;
  }
  return ticks;
}

/** The bottom labels that fit, each centered on its time and kept inside the
 * axis. Of two that would run into each other the first stays, unless the
 * second is where the day changes. */
export function fitTimes<T extends { t: number; label: string; day?: boolean }>(
  ticks: T[],
  x: (t: number) => number,
  letter: number,
  width: number,
): (T & { x: number })[] {
  const placed: (T & { x: number })[] = [];
  const half = (tick: T) => (tick.label.length * letter) / 2;
  for (const tick of ticks) {
    const at = Math.min(width - half(tick), Math.max(half(tick), x(tick.t)));
    const collides = () => {
      const last = placed.at(-1);
      return last && at - half(tick) < last.x + half(last) + letter;
    };
    while (tick.day && collides()) placed.pop();
    if (!collides()) placed.push({ ...tick, x: at });
  }
  return placed;
}

/** Labels at their heights, pushed apart to `gap` so none overlap and,
 * with `bounds`, kept between them (the top and the bottom of the plot). */
export function spreadLabels<T extends { at: number }>(
  items: T[],
  gap: number,
  bounds: { min: number; max: number } = { min: -Infinity, max: Infinity },
) {
  const placed: (T & { shown: number })[] = [];
  for (const item of [...items].sort((a, b) => a.at - b.at)) {
    const prev = placed.at(-1);
    placed.push({
      ...item,
      shown: Math.max(item.at, bounds.min, prev ? prev.shown + gap : -Infinity),
    });
  }
  let limit = bounds.max;
  for (let i = placed.length - 1; i >= 0 && placed[i].shown > limit; i--) {
    placed[i].shown = limit;
    limit -= gap;
  }
  return placed;
}

/** The axis' words, every one with the same number of decimals ("$0.65",
 * "$0.70", not "$0.7"). A text that is not a plain figure stays as it is. */
export function tickTexts(ticks: number[], text: (value: number) => string) {
  const texts = ticks.map(text);
  const parts = texts.map((t) => /^(\D*[\d,]+)(?:\.(\d+))?([KMB]?)$/.exec(t));
  if (parts.some((p) => !p) || new Set(parts.map((p) => p![3])).size > 1)
    return texts;
  const decimals = Math.max(0, ...parts.map((p) => p![2]?.length ?? 0));
  if (!decimals) return texts;
  return parts.map(
    (p) => `${p![1]}.${(p![2] ?? "").padEnd(decimals, "0")}${p![3]}`,
  );
}
