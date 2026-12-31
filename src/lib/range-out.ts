import { formatNumber } from "./display-format";
import { tokenIsInverted } from "./token-side";
import type { Pool, Position } from "./types";

/** Words about a range and its price, the same on the notices
 * (range-alerts.ts), on the home and on the position's card: how long it has
 * been out, how far the price is from leaving it and what brings it back.
 * All in the direction of the token's price (an inverted pool is mirrored).
 * Pure. */

type RangeNow = Pick<Position, "minBin" | "maxBin" | "activeId"> & {
  pool: Pick<Pool, "binStep" | "x" | "y">;
};

/** "há 7 h" / "há 1 dia e 3 h" / "há 25 min": how long it has been out. */
export function outForText(ms: number) {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  if (minutes < 1) return "há menos de 1 min";
  if (minutes < 60) return `há ${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `há ${hours} h`;
  const days = Math.floor(hours / 24);
  return `há ${days} ${days === 1 ? "dia" : "dias"}${hours % 24 ? ` e ${hours % 24} h` : ""}`;
}
/** The same for a title: whole days ("há 2 dias"). */
export const outForShort = (ms: number) =>
  outForText(ms).replace(/ e \d+ h$/, "");

/** Bins between the price and the nearest edge of the range, out of it. */
function returnMove(position: RangeNow, side: "below" | "above") {
  const { pool } = position;
  const up = side === "below";
  const bins =
    up !== tokenIsInverted(pool)
      ? position.minBin - position.activeId
      : position.activeId - position.maxBin;
  const step = 1 + pool.binStep / 10_000;
  const percent = up ? (step ** bins - 1) * 100 : (1 - step ** -bins) * 100;
  if (!(bins > 0) || !(pool.binStep > 0) || !Number.isFinite(percent))
    return undefined;
  const text = formatNumber(percent, {
    maximumFractionDigits: percent < 100 ? 1 : 0,
  });
  return `se ${up ? "subir" : "cair"} ${text === "0" ? "menos de 0.1" : text === "100" && percent < 100 ? "99.9" : text}%`;
}
/** What the price has to do for the position to earn again: "Volta a render
 * se subir 3.3%". */
export function rangeReturnText(position: RangeNow, side: "below" | "above") {
  const move = returnMove(position, side);
  return move && `Volta a render ${move}`;
}
/** The same beside another figure: "rende se subir 3.3%". */
export function rangeReturnShort(position: RangeNow, side: "below" | "above") {
  const move = returnMove(position, side);
  return move && `rende ${move}`;
}

/** "2.9", "12", "0.04": a move in percent, short. */
const moveNumber = (percent: number) => {
  const text = formatNumber(percent, {
    maximumFractionDigits: percent < 1 ? 2 : percent < 10 ? 1 : 0,
  });
  return text === "0" ? "0.01" : text;
};
/** How far the token's price is from `bin`, signed percent: negative below
 * the price now, positive above it. */
export function moveToBin(position: RangeNow, bin: number) {
  const { pool } = position;
  const bins = (bin - position.activeId) * (tokenIsInverted(pool) ? -1 : 1);
  const percent = ((1 + pool.binStep / 10_000) ** bins - 1) * 100;
  return pool.binStep > 0 && Number.isFinite(percent) ? percent : undefined;
}
/** "−2.9%" / "+6.7%"; a fall never reads "−100%". */
export const moveText = (percent: number) => {
  const text = moveNumber(Math.abs(percent));
  return `${percent < 0 ? "−" : "+"}${percent < 0 && text === "100" ? "99.9" : text}%`;
};
/** In the range: how much the price has to move to leave it, down and up
 * ("−2.9%", "+6.7%"). Undefined out of it or without a bin step. */
export function rangeExitMoves(position: RangeNow) {
  const { minBin, maxBin, activeId } = position;
  if (activeId < minBin || activeId > maxBin) return undefined;
  const edges = [
    moveToBin(position, minBin - 1),
    moveToBin(position, maxBin + 1),
  ];
  const down = edges.find((move) => move !== undefined && move < 0);
  const up = edges.find((move) => move !== undefined && move > 0);
  return down === undefined || up === undefined
    ? undefined
    : { down: moveText(down), up: moveText(up) };
}
