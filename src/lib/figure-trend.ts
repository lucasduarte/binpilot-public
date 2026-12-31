/** Which way a number on the screen went since it was last drawn, from the
 * text itself: what reads the same did not change, whatever the digits
 * behind it did. Pure. */

const SUBSCRIPT = "₀₁₂₃₄₅₆₇₈₉";
const SCALE: Record<string, number> = { K: 1e3, M: 1e6, B: 1e9 };

export type Figure = { value: number; unit: string };

/** "−$1.2K" → −1200 in "$"; "0.0₅62 SOL" → 0.0000062 in "SOL". Undefined for
 * "—", a hidden value and anything with no number, or more than one, in it. */
export function figureOf(text: string): Figure | undefined {
  // Small prices write their zeros as a small count (card-format cardPrice).
  const plain = text.replace(/0\.0([₀-₉]+)/g, (_, count: string) => {
    const zeros = Number(
      [...count].map((digit) => SUBSCRIPT.indexOf(digit)).join(""),
    );
    return zeros <= 40 ? `0.${"0".repeat(zeros)}` : "?";
  });
  const found = [
    ...plain.matchAll(/\d[\d,]*(?:\.\d+)?\s?([KMB](?![A-Za-z]))?/g),
  ];
  if (found.length !== 1) return undefined;
  const [whole, scale] = found[0];
  const value =
    Number(whole.replace(/[^\d.]/g, "")) * (scale ? SCALE[scale] : 1);
  if (!Number.isFinite(value)) return undefined;
  const around = plain.replace(whole, "");
  return {
    value: /[-−]/.test(around) ? -value : value,
    unit: around.replace(/[-−+\s]/g, ""),
  };
}

export type Drawn = { text: string; of: string };
export function figureTrend(
  before: Drawn | null,
  now: Drawn,
): "up" | "down" | undefined {
  if (!before || before.of !== now.of || before.text === now.text)
    return undefined;
  const [a, b] = [figureOf(before.text), figureOf(now.text)];
  if (!a || !b || a.unit !== b.unit || a.value === b.value) return undefined;
  return b.value > a.value ? "up" : "down";
}
