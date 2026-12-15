import { z } from "zod";
import { refusalKind } from "./refusal";
import { strategies, strategyLabels } from "./strategies";
import type {
  EdgeFlip,
  FeesAboveRule,
  Operation,
  Position,
  Strategy,
} from "./types";

/** "Troca de forma na borda" (HawkFi's Precision Flip, in the position's own
 * range): the position keeps one shape while the price is in the middle of
 * the range (Curve, by default) and another near its edges (50% Bid-Ask +
 * 50% Spot), each change one reshape of the whole range in ONE transaction
 * (position-reshape.ts: the withdrawal and the deposit are one atomic
 * instruction; no swap; bins of the range only, never a new bin array).
 * Run by the fees-above service (its record, its lock, its notices). Pure. */

/** The name of this option in the audit and the notices. */
export const EDGE_FLIP_ORIGIN = "Troca de forma na borda";
/** Bins between the way in and the way out: near the edge below `edgeBins`,
 * back in the middle only `edgeBins + EDGE_FLIP_BUFFER` bins in, so a price
 * that sits on the line does not flip back and forth. */
export const EDGE_FLIP_BUFFER = 2;
/** Two changes are at least this far apart (each one pays a transaction). */
export const EDGE_FLIP_COOLDOWN_MS = 10 * 60_000;
/** A reshape that did not happen is tried again after this. */
export const EDGE_FLIP_RETRY_MS = 15 * 60_000;
/** A wait that is no failure (another operation in flight, the price left
 * the zone before the send, a plan that gave way): planned again after this. */
export const EDGE_FLIP_WAIT_MS = 90_000;
/** After this many failures in a row the option switches itself off. */
export const EDGE_FLIP_MAX_FAILURES = 3;
/** At most this many changes in 24 h: a price that keeps crossing the
 * buffer does not pay a transaction every cooldown. */
export const EDGE_FLIP_DAY_CAP = 24;
const DAY_MS = 24 * 60 * 60_000;
export const EDGE_FLIP_DEFAULTS = {
  center: "curve" as Strategy,
  edge: "bidask-spot" as Strategy,
};

export const edgeFlipOn = (rule: Pick<FeesAboveRule, "edgeFlip" | "endedAt">) =>
  !!rule.edgeFlip && !rule.endedAt;

type Range = Pick<Position, "minBin" | "maxBin" | "activeId">;

/** Bins from the active bin to the nearer edge of the range (0: on an edge
 * bin); undefined with the price out of the range. */
export function edgeDistance(range: Range) {
  if (range.activeId < range.minBin || range.activeId > range.maxBin)
    return undefined;
  return Math.min(range.activeId - range.minBin, range.maxBin - range.activeId);
}

/** The widest "borda" a range of `width` bins takes: its middle must stay
 * reachable (`edgeBins + EDGE_FLIP_BUFFER` at most the deepest distance).
 * Below 1: the range is too narrow. */
export const edgeFlipMaxBins = (width: number) =>
  Math.floor((width - 1) / 2) - EDGE_FLIP_BUFFER;

/** The "borda" offered for a range: a fifth of its width, within the limit;
 * undefined when the range is too narrow. */
export function edgeFlipDefaultBins(width: number) {
  const max = edgeFlipMaxBins(width);
  if (max < 1) return undefined;
  return Math.min(max, Math.max(1, Math.round(width * 0.2)));
}

/** The zone the price asks for now. In the middle it goes to the edge
 * below `edgeBins`; at the edge it comes back only `edgeBins +
 * EDGE_FLIP_BUFFER` bins in. With no zone yet, by `edgeBins` alone.
 * Undefined out of the range. */
export function edgeFlipZone(
  flip: Pick<EdgeFlip, "edgeBins" | "zone">,
  range: Range,
): "center" | "edge" | undefined {
  const distance = edgeDistance(range);
  if (distance === undefined) return undefined;
  if (flip.zone === "edge")
    return distance >= flip.edgeBins + EDGE_FLIP_BUFFER ? "center" : "edge";
  return distance < flip.edgeBins ? "edge" : "center";
}

export const edgeFlipStrategy = (
  flip: Pick<EdgeFlip, "center" | "edge">,
  zone: "center" | "edge",
) => (zone === "edge" ? flip.edge : flip.center);

/** What the rule does at this look:
 * - "out": the price is out of the range (nothing: a reshape there would
 *   put everything on one side);
 * - "stay": the zone did not change;
 * - "record": the first look, and the position already has the shape the
 *   price asks for: the zone is only noted;
 * - "wait": a change is due but waits for the cooldown or a retry;
 * - "flip": reshape to `strategy` now. */
export type EdgeFlipNext =
  | { kind: "out" }
  | { kind: "stay"; zone: "center" | "edge" }
  | { kind: "record"; zone: "center" | "edge" }
  | {
      kind: "wait";
      zone: "center" | "edge";
      until: number;
      why: "cooldown" | "retry" | "day-cap";
    }
  | { kind: "flip"; zone: "center" | "edge"; strategy: Strategy };
export function edgeFlipNext(
  flip: EdgeFlip,
  position: Range & Pick<Position, "strategy">,
  now: number,
): EdgeFlipNext {
  const zone = edgeFlipZone(flip, position);
  if (!zone) return { kind: "out" };
  if (flip.zone === zone) return { kind: "stay", zone };
  const strategy = edgeFlipStrategy(flip, zone);
  if (!flip.zone && position.strategy === strategy)
    return { kind: "record", zone };
  const after = (at: string | undefined, ms: number) => {
    const time = Date.parse(at ?? "");
    return Number.isFinite(time) ? time + ms : -Infinity;
  };
  const recent = (flip.recent ?? [])
    .map((at) => Date.parse(at))
    .filter((at) => Number.isFinite(at))
    .sort((a, b) => b - a);
  const waits = [
    {
      why: "cooldown" as const,
      until: after(flip.lastFlipAt, EDGE_FLIP_COOLDOWN_MS),
    },
    { why: "retry" as const, until: after(flip.retryAt, 0) },
    {
      why: "day-cap" as const,
      until:
        recent.length >= EDGE_FLIP_DAY_CAP
          ? recent[EDGE_FLIP_DAY_CAP - 1] + DAY_MS
          : -Infinity,
    },
  ].sort((a, b) => b.until - a.until);
  if (now < waits[0].until)
    return { kind: "wait", zone, until: waits[0].until, why: waits[0].why };
  return { kind: "flip", zone, strategy };
}

/** What is wrong with these settings for this range, or undefined. */
export function edgeFlipProblem(
  input: Pick<EdgeFlip, "center" | "edge" | "edgeBins">,
  range: Pick<Position, "minBin" | "maxBin">,
) {
  if (input.center === input.edge)
    return "Escolha formas diferentes para o meio e para a borda.";
  const width = range.maxBin - range.minBin + 1;
  const max = edgeFlipMaxBins(width);
  if (max < 1)
    return `Faixa curta demais (${width} bins): a troca de forma precisa de pelo menos ${2 * (1 + EDGE_FLIP_BUFFER) + 1} bins.`;
  if (
    !Number.isInteger(input.edgeBins) ||
    input.edgeBins < 1 ||
    input.edgeBins > max
  )
    return `A borda vai de 1 a ${max} bins nesta faixa de ${width} bins.`;
  return undefined;
}

const bins = (n: number) => `${n} ${n === 1 ? "bin" : "bins"}`;
/** "Curve no meio, 50% Bid-Ask + 50% Spot a menos de 4 bins da borda". */
export const edgeFlipSummary = (
  flip: Pick<EdgeFlip, "center" | "edge" | "edgeBins">,
) =>
  `${strategyLabels[flip.center]} no meio, ${strategyLabels[flip.edge]} a menos de ${bins(flip.edgeBins)} da borda`;

/** Where the price is, for the notices: "a 2 bins da borda". */
export const edgeDistanceText = (range: Range) => {
  const distance = edgeDistance(range);
  return distance === undefined
    ? "fora da faixa"
    : distance === 0
      ? "no bin da borda"
      : `a ${bins(distance)} da borda`;
};

/** The reshape of this rule (its record says the zone it goes to). */
export const isEdgeFlipReshape = (op: Pick<Operation, "input" | "details">) =>
  op.input.action === "reshape" &&
  (op.details.edgeFlip === "center" || op.details.edgeFlip === "edge");

/** "Desligue o Acompanhar": a followed range moves by itself. */
export const EDGE_FLIP_FOLLOWED =
  "Esta posição tem o Acompanhar ligado, que move a faixa sozinho: desligue-o para usar a troca de forma.";
/** What the panel and the bot send to set it. */
export const edgeFlipInputSchema = z.object({
  center: z.enum(strategies as [Strategy, ...Strategy[]]),
  edge: z.enum(strategies as [Strategy, ...Strategy[]]),
  edgeBins: z.number().int().min(1).max(700),
});

/** The ladder and the troca de forma both act on the liquidity: one or the
 * other on a position. */
export const EDGE_FLIP_WITH_LADDER =
  "Esta posição tem “TP em escada” ligado: desligue a escada antes de ligar a troca de forma (as duas mexem na mesma liquidez).";
export const TP_LADDER_WITH_EDGE_FLIP =
  "Esta posição tem “Troca de forma na borda” ligada: desligue-a antes de armar a escada (as duas mexem na mesma liquidez).";
/** Turning on the Acompanhar over a troca de forma. */
export const EDGE_FLIP_FOLLOW_REFUSED =
  "Esta posição tem “Troca de forma na borda” ligada: desligue-a antes de ligar o Acompanhar (ele move a faixa que ela redistribui).";
/** What the rule says while the day's cap holds it. */
export const EDGE_FLIP_DAY_CAP_TEXT = `Troca de forma: ${EDGE_FLIP_DAY_CAP} trocas nas últimas 24 h, o limite. A próxima espera.`;

/** Not now, and not a failure: the price left the zone between the look
 * and the plan (the plan read it again). */
export class EdgeFlipWait extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EdgeFlipWait";
  }
}
/** A refusal that only says "wait" (another operation of the position
 * still holds it, the price moved): never counted as a failure. */
export const edgeFlipTransient = (error: unknown) =>
  error instanceof EdgeFlipWait ||
  refusalKind(error) === "pending" ||
  (error instanceof Error && /ainda em voo/.test(error.message));

/** The plan read the active bin again (the reshape's `activeId`): the zone
 * it goes to must still be the one the price asks for. */
export function assertEdgeFlipStillDue(
  flip: { zone: "center" | "edge"; from?: "center" | "edge"; edgeBins: number },
  range: Pick<Position, "minBin" | "maxBin">,
  activeId: unknown,
) {
  if (typeof activeId !== "number" || !Number.isFinite(activeId)) return;
  const now = edgeFlipZone(
    { edgeBins: flip.edgeBins, zone: flip.from },
    { ...range, activeId },
  );
  if (now !== flip.zone)
    throw new EdgeFlipWait(
      "O preço saiu da zona antes do envio: nada foi enviado.",
    );
}
