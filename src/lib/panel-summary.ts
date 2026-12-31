/** The summary cards above the board (Valor agora, PnL, Taxas a coletar, Na
 * faixa, PnL fechadas, APR de taxas, and the dollar strip) follow
 * the open tab: world AND type. These pure helpers only pick the set; the
 * cards keep their own computations (portfolio-pnl-totals, dashboard,
 * portfolio-usd-totals, blue-chip-closed-*), which filter the world
 * themselves. No network: open positions take their type from the rules the
 * panel already has (position-kind.ts), closed ones from the saved opening
 * operation (input.autoGrid / input.autoGridDual, world-panel openingKind)
 * or the Auto Grid mark of their close (details.autoGrid).
 */
import type { Position } from "./types";
import type { Quote } from "./quote";
import type { KindOf, PanelKind, PositionKind } from "./position-kind";
import { openingKind, KIND_LABEL } from "./world-panel";
import { usdWorldVisible } from "./portfolio-usd-totals";
import {
  filterClosedWorld,
  filterWorld,
  type ClosedWorldCarrier,
} from "./portfolio-world";

/** The part of an operation the closed-type lookup reads. */
type OpeningOperation = {
  createdAt?: string;
  status?: string;
  input: {
    action: string;
    position?: string;
    autoGrid?: unknown;
    autoGridDual?: { kind?: string };
  };
  details?: Record<string, unknown>;
};

/** position address → the type its saved opening asked for. A closed
 * position whose opening the panel does not have (opened outside the bot, or
 * no address on record) is "manual". The opening is found as
 * position-opening-read.ts finds it: action "open" and the position in
 * `details.position` or `input.position`; the earliest one wins. A position
 * the bot closed as an Auto Grid (its completed close says
 * `details.autoGrid`, execution.ts; a plan cancelled or replaced never
 * counts) is "auto-grid" unless its opening asked for another automation:
 * an Auto Grid switched on over a position that already existed has
 * a plain opening, or none. */
export function closedKinds(operations: readonly OpeningOperation[]): KindOf {
  const kinds = new Map<string, { kind: PositionKind; at: number }>();
  const gridCloses = new Set<string>();
  for (const op of operations) {
    if (
      op.input?.action === "close" &&
      op.status === "completed" &&
      op.details?.autoGrid === true &&
      typeof op.input.position === "string"
    )
      gridCloses.add(op.input.position);
    if (op.input?.action !== "open") continue;
    const at = Date.parse(op.createdAt ?? "");
    const ms = Number.isFinite(at) ? at : Infinity;
    const kind = openingKind(op.input);
    const addresses = new Set(
      [op.details?.position, op.input.position].filter(
        (v): v is string => typeof v === "string" && v.length > 0,
      ),
    );
    for (const address of addresses) {
      const seen = kinds.get(address);
      if (!seen || ms < seen.at) kinds.set(address, { kind, at: ms });
    }
  }
  return (address) => {
    const opened = kinds.get(address)?.kind ?? "manual";
    return opened === "manual" && gridCloses.has(address)
      ? "auto-grid"
      : opened;
  };
}

/** The open positions of one type (both worlds: each card filters its own
 * world, as it always did); "Todas": every one. */
export const summaryPositions = (
  positions: readonly Position[],
  kind: PanelKind,
  kindOf: KindOf,
): Position[] =>
  kind === "all"
    ? [...positions]
    : positions.filter((p) => kindOf(p.address) === kind);

/** The cards of every tab's strip, in order: the SOL tabs and the dollar
 * tabs draw the same boxes, each in its tab's unit. The board
 * draws the first four (Valor agora, PnL, Taxas a coletar, Na faixa) and
 * only with two positions or more in the tab;
 * the last two (PnL fechadas, APR de taxas) are a
 * watched wallet's, the board has them in "Resultado total". */
export const SUMMARY_CARDS = [
  "placed-now",
  "pnl",
  "fees",
  "in-range",
  "closed",
  "apr",
] as const;

/** "Dentro da faixa" of a tab: pass the tab's positions (summaryPositions). */
export { inRangeCard, type InRangeCard } from "./portfolio-world";

/** The closed records of one type. `key` is the position address
 * (recent-closed.ts); a record keyed by its operation id has no address and
 * is "manual". */
export const summaryClosed = <T extends { key: string }>(
  records: readonly T[],
  kind: PanelKind,
  closedKindOf: KindOf,
): T[] =>
  kind === "all"
    ? [...records]
    : records.filter((r) => closedKindOf(r.key) === kind);

/** The title of a strip: the tab it summarizes ("SOL · Auto Grid dual");
 * in Manuais and Todas, the world of the strip ("Manuais · Dólar"). De fora
 * has none of the owner's: each wallet there has its own (outside-
 * wallets.tsx). */
export function summaryLabel(
  world: Quote,
  kind: PanelKind,
  /** Another wallet's cards are in the list too: "Todas" would promise a sum
   * of them all, and this one is only of his. */
  beside = false,
): string {
  const name = world === "USDC" ? "Dólar" : "SOL";
  return kind === "manual"
    ? `Manuais · ${name}`
    : kind === "all" || kind === "outside"
      ? `${beside ? "Suas" : "Todas"} · ${name}`
      : `${name} · ${KIND_LABEL[kind]}`;
}

/** Which strips the open tab draws. A world tab: its own world's strip
 * only. Manuais and Todas (both worlds): each world's strip over its own
 * positions, since no card ever sums SOL with dollars; the dollar one only
 * when it has a position or closed record, the SOL one unless the dollar
 * one is all there is. */
export function summaryStrips(input: {
  world: Quote;
  kind: PanelKind;
  /** The tab's positions and closed records (summaryPositions / Closed). */
  positions: readonly Position[];
  closed: readonly ClosedWorldCarrier[];
}): { sol: boolean; usd: boolean } {
  if (input.kind === "outside") return { sol: false, usd: false };
  if (input.kind !== "manual" && input.kind !== "all")
    return { sol: input.world === "SOL", usd: input.world === "USDC" };
  const usd = usdWorldVisible(input.positions, input.closed);
  const sol =
    filterWorld(input.positions, "SOL").length > 0 ||
    filterClosedWorld(input.closed, "SOL").length > 0;
  return { sol: sol || !usd, usd };
}
