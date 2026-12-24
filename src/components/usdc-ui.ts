/** Pure helpers of the dollar world's panel (TOKEN-USDC pools, "US$"). The
 * panel keeps two worlds apart: every figure of a position is in the
 * position's own currency, and nothing here converts one into the other (the
 * only "≈ US$" is next to a SOL network cost, which is SOL in both worlds).
 * No JSX, no I/O: the components and the tests import these.
 *
 * SOL positions go through none of the dollar branches: every function here
 * answers "SOL / as today" for a position or pool that is not USDC-quoted, so
 * the SOL panel renders byte-identically. */
import { cardSol, usdPrice, type CardCurrency } from "@/lib/card-format";
import { sortPositionsBySol, sortPositionsByUsd } from "@/lib/position-order";
import {
  fmtQuoteAmount,
  quoteOfPool,
  quoteStrictOfPool,
  QUOTE_TAG,
  type Quote,
  type QuotePoolLike,
} from "@/lib/quote";
import { SOL } from "@/lib/tokens";
import type { FollowLimits, Position, RangeFollowRule } from "@/lib/types";
import type { UsdcStrategy, UsdcWorldView } from "@/lib/usdc-world-constants";

/** What the panel needs of the dollar world's switch (the server's
 * `usdcWorldState`, read through the `usdc-world` route; the settings screen
 * uses the whole `UsdcWorldView`). */
export type UsdcWorldLite = Pick<
  UsdcWorldView,
  "enabled" | "grid" | "maxOpenUsd" | "maxTotalUsd"
> & {
  strategies: readonly UsdcStrategy[];
  /** Phase 3: selling the pool's token into USDC is on (absent = off). */
  sell?: boolean;
};

/** The panel's view while the state is unknown or unreadable: the dollar
 * world is OFF (the safe side). No cap: caps are optional. */
export const USDC_WORLD_OFF: UsdcWorldLite = {
  enabled: false,
  grid: false,
  sell: false,
  strategies: ["autogrid"],
};

export const USDC_SOL_RESERVE_SOL = 0.05;

// ---- the world of a position / rule / pool ----

type QuoteCarrier = { quote?: Quote };
export function positionWorld(
  position: Pick<Position, "pool"> & QuoteCarrier,
): Quote {
  return position.quote ?? quoteOfPool(position.pool);
}
/** True when a card/control belongs to the dollar world: the position, its
 * follower rule or its pool says so. */
export function isDollarWorld(
  position: Pick<Position, "pool"> & QuoteCarrier,
  rule?: Pick<RangeFollowRule, "quote">,
): boolean {
  return (
    position.quote === "USDC" ||
    rule?.quote === "USDC" ||
    quoteOfPool(position.pool) === "USDC"
  );
}

/** The chip text of a row: "SOL" or "US$". */
export const worldChipLabel = (quote: Quote) => QUOTE_TAG[quote];

/** The currency a position's amounts are shown in: a dollar-world position is
 * always US$ (the SOL/US$ switch of the cards never converts it); a SOL
 * position follows the owner's choice. */
export function rowCurrency(
  position: Pick<Position, "pool"> & QuoteCarrier,
  chosen: CardCurrency,
): CardCurrency {
  return positionWorld(position) === "USDC" ? "usd" : chosen;
}

/** The order the panel keeps positions in after a read: the SOL order
 * (`sortPositionsBySol`) while there is no dollar position, otherwise the
 * dollar-value order of the one table (`sortPositionsByUsd`), which keeps
 * both worlds. `sortPositionsBySol` alone would drop the dollar positions. */
export function orderPortfolioPositions(positions: Position[]): Position[] {
  return positions.some((p) => p.quote === "USDC")
    ? sortPositionsByUsd(positions)
    : sortPositionsBySol(positions);
}

// ---- figures ----

/** "$0.0₂1234" / "$12.35": a token's price or average cost in the
 * dollar world (card-format.ts usdPrice). */
export function quotePriceText(quote: Quote, value: number | undefined) {
  if (value === undefined || !Number.isFinite(value)) return "—";
  if (quote === "SOL") return `${cardSol(value)}`;
  return value === 0 ? fmtQuoteAmount("USDC", 0) : usdPrice(value);
}

/** A signed amount in a world ("+$1.00" / "−$1.00" / "+0.12 SOL"). */
export function quoteSigned(quote: Quote, value: number | undefined) {
  if (value === undefined || !Number.isFinite(value)) return "—";
  const text = fmtQuoteAmount(quote, value);
  return value > 0 && /[1-9]/.test(text) ? `+${text}` : text;
}

/** Atomic units (a decimal string) of the dollar world's quote to US$ as a
 * number (6 decimals); undefined for anything that is not an integer text. */
export function usdcAtomicToNumber(atomic: string | undefined) {
  if (!atomic || !/^-?\d+$/.test(atomic)) return undefined;
  return Number(atomic) / 1e6;
}

/** The SOL cost of a network fee / rent / tip with "≈ US$" beside it when the
 * SOL price is known ("0.0123 SOL (≈ $1,85)"); the SOL text alone in the
 * SOL world (`quote` "SOL") or without a price. */
export function solCostText(
  sol: number,
  quote: Quote,
  solUsd?: number,
): string {
  const text = cardSol(sol);
  if (quote !== "USDC" || solUsd === undefined || !(solUsd > 0)) return text;
  return `${text} (≈ ${fmtQuoteAmount("USDC", sol * solUsd)})`;
}

export function followCeilingText(limits: FollowLimits, quote: Quote) {
  if (quote === "USDC")
    return limits.maxPriceQuote ? ` · teto $${limits.maxPriceQuote}/token` : "";
  return limits.maxPriceSol ? ` · teto ${limits.maxPriceSol} SOL/token` : "";
}

// ---- texts (the guard's, for the panel; tests pin them to USDC_REFUSALS) ----

/** What a dollar pool allows, in the guard's own words. */
export const ONLY_GRID =
  "Nas pools em dólar (USDC) só valem abrir Auto Grid ou posição comum, adicionar USDC a uma posição e sacar ou fechar a posição.";
export const USDC_PANEL_TEXTS = {
  sale: `Vender o token (Zap Out, coletar e vender) das pools em dólar (USDC) está desligado: ligue a venda em USDC nas configurações (fica em teste: começar com 5 a 10 dólares). ${ONLY_GRID}`,
  exitRule: `A saída de um TP/SL nas pools em dólar (USDC) é só o fechamento completo da posição com a venda em USDC. Nada foi feito. ${ONLY_GRID}`,
  tpslArm:
    "TP/SL em posição em dólar (USDC) está desligado: ligue a venda em USDC nas configurações (fica em teste: começar com 5 a 10 dólares). Nada foi armado.",
  feesAbove: `Taxas ao sair por cima não valem para pools em dólar (USDC). ${ONLY_GRID}`,
  add: `Nas pools em dólar (USDC) adicionar liquidez é só um depósito de USDC na faixa da própria posição, feito por você (não pelo Auto Grid). ${ONLY_GRID}`,
  plainOpen: `A posição comum nas pools em dólar (USDC) abre só com os tokens da carteira, sem acompanhar a faixa. ${ONLY_GRID}`,
  ownerRange: `Mover ou redistribuir a faixa à mão não vale para pools em dólar (USDC): só o próprio Auto Grid refaz a faixa. ${ONLY_GRID}`,
  strategy:
    "Esta estratégia não está liberada para as pools em dólar (USDC). Ajuste as estratégias liberadas nas configurações.",
  stablePrice:
    "O token desta pool está cotado perto de $1 (entre $0.97 e $1.03): parece uma moeda estável, e o mundo em dólar (USDC) não abre novas posições assim. Nada foi aberto.",
} as const;
/** Why an add to a dollar position waits for the local vault: the engine
 * pauses and resumes the Auto Grid and signs the deposit. */
export const DOLLAR_ADD_VAULT =
  "Adicionar a uma posição em dólar (USDC) só com o cofre local desbloqueado: o servidor pausa e retoma o Auto Grid e assina o depósito.";
/** Why an opening in a dollar pool waits for the local vault. */
export const DOLLAR_OPEN_VAULT =
  "As pools em dólar (USDC) só abrem com o cofre local desbloqueado.";
/** Shown where a dollar pool is met while the world is off. */
export const USDC_OFF_TEXT =
  "Esta pool é em dólar (USDC) e as pools em dólar estão desligadas. Ligue em Sistema → Configurações → Segurança para abrir nela.";
export const USDC_GRID_OFF_TEXT =
  "O Auto Grid das pools em dólar (USDC) está desligado. Ligue em Sistema → Configurações → Segurança para abrir Auto Grid nesta pool.";

// ---- the opening wizard ----

/** What the opening wizard does with a pool.
 * - `sol`: not a dollar pool: today's wizard, untouched.
 * - `off` / `grid-off` / `stable`: a dollar pool the wizard refuses (text).
 * - `ready`: the dollar opening (amount in US$, Auto Grid only). */
export type DollarOpening =
  | { kind: "sol" }
  | { kind: "off" | "grid-off" | "stable"; message: string }
  | {
      kind: "ready";
      /** The owner's OPTIONAL caps (undefined = no limit). */
      maxOpenUsd?: number;
      maxTotalUsd?: number;
      strategies: readonly UsdcStrategy[];
    };

export function dollarOpeningOf(
  pool: (QuotePoolLike & { price?: number }) | null | undefined,
  world: UsdcWorldLite = USDC_WORLD_OFF,
): DollarOpening {
  if (!pool || quoteStrictOfPool(pool) !== "USDC") return { kind: "sol" };
  if (!world.enabled) return { kind: "off", message: USDC_OFF_TEXT };
  if (!world.grid) return { kind: "grid-off", message: USDC_GRID_OFF_TEXT };
  if (quoteStrictOfPool(pool, { admitting: true }) !== "USDC")
    return { kind: "stable", message: USDC_PANEL_TEXTS.stablePrice };
  return {
    kind: "ready",
    maxOpenUsd: world.maxOpenUsd,
    maxTotalUsd: world.maxTotalUsd,
    strategies: world.strategies,
  };
}

/** What the "add" wizard does with the pool of an existing position.
 * - `sol`: not a dollar pool: today's wizard, untouched.
 * - `off` / `grid-off`: a dollar pool whose world or grid switch is off.
 * - `ready`: the dollar add (US$ amount, USDC only, below the price). Judged
 *   by the pool's mints alone: the stable band is for NEW openings only, a
 *   position that exists can always take an add. */
export type DollarAdd =
  | { kind: "sol" }
  | { kind: "off" | "grid-off"; message: string }
  | {
      kind: "ready";
      /** The owner's OPTIONAL per-operation cap (undefined = no limit). */
      maxOpenUsd?: number;
    };
export function dollarAddOf(
  pool: QuotePoolLike | null | undefined,
  world: UsdcWorldLite = USDC_WORLD_OFF,
): DollarAdd {
  if (!pool || quoteStrictOfPool(pool) !== "USDC") return { kind: "sol" };
  if (!world.enabled) return { kind: "off", message: USDC_OFF_TEXT };
  if (!world.grid) return { kind: "grid-off", message: USDC_GRID_OFF_TEXT };
  return { kind: "ready", maxOpenUsd: world.maxOpenUsd };
}

/** Why the typed US$ amount cannot be opened (pt-BR), or undefined when it is
 * fine or empty. At most 6 decimals, positive, and at most the per-position cap
 * only when the owner configured that optional cap (`maxUsd` undefined = no
 * limit). */
export function quoteAmountProblem(
  text: string,
  maxUsd?: number,
): string | undefined {
  const typed = text.trim().replace(",", ".");
  if (!typed) return undefined;
  if (!/^\d*(?:\.\d*)?$/.test(typed) || !/\d/.test(typed))
    return "Número inválido.";
  const decimals = typed.split(".")[1]?.length ?? 0;
  if (decimals > 6) return "No máximo 6 casas decimais (USDC).";
  const value = Number(typed);
  if (!(value > 0)) return "Informe um valor maior que zero.";
  if (maxUsd !== undefined && value > maxUsd)
    return `Acima do limite por posição de ${fmtQuoteAmount("USDC", maxUsd)}.`;
  return undefined;
}

/** Indicative SOL the opening of a dollar position costs in fees and rent
 * (a position account and, often, one bin array): the exact figure appears in
 * the review, from the simulation. */
export const USDC_OPEN_COST_ESTIMATE_SOL = 0.06;
/** The same for an add into the range the position already has (no position
 * account): network fees, and rent only if new bin arrays are needed. */
export const USDC_ADD_COST_ESTIMATE_SOL = 0.005;
const solPt = new Intl.NumberFormat("en-US", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 4,
});
/** The two lines under the amount of a dollar opening: the SOL that pays fees
 * and rent (never US$; "≈ US$" beside it when the SOL price is known), and
 * the wallet's SOL reserve. */
export function solFeeLines(
  estimateSol: number = USDC_OPEN_COST_ESTIMATE_SOL,
  solUsd?: number,
) {
  const usd =
    solUsd !== undefined && solUsd > 0
      ? ` · ≈ ${fmtQuoteAmount("USDC", estimateSol * solUsd)}`
      : "";
  return {
    fees: `Taxas e aluguel: ~${solPt.format(estimateSol)} SOL (pago em SOL)${usd}`,
    reserve: `Reserva de SOL: sua carteira precisa manter ≥ ${solPt.format(USDC_SOL_RESERVE_SOL)} SOL`,
  };
}

/** True when a token is SOL (the wizard's "SOL pool" test), kept here so the
 * dollar branches read the same way. */
export const isSolMint = (mint: string | undefined) => mint === SOL;

// ---- the opening links ----

export type OpeningLinkQuote = "USDC" | undefined;

/** The pool and the link checked together, before the wizard is filled.
 * - `ok`: the link's world matches the pool's (`quote` "USDC" or "SOL").
 * - `refused`: the pt-BR notice to show; nothing is opened. */
export type OpeningLinkCheck =
  | { ok: true; quote: Quote }
  | { ok: false; message: string };

export function openingLinkCheck(
  name: "Auto Grid",
  pool: QuotePoolLike & {
    y: { mint: string };
    price?: number;
  },
  link: { quote?: OpeningLinkQuote },
  world: UsdcWorldLite = USDC_WORLD_OFF,
): OpeningLinkCheck {
  const dollarPool = quoteStrictOfPool(pool) === "USDC";
  if (link.quote === "USDC") {
    if (!dollarPool)
      return {
        ok: false,
        message: `O link do ${name} pede dólar (quote=usdc), mas esta pool não é TOKEN-USDC. Nada foi aberto.`,
      };
    const opening = dollarOpeningOf(pool, world);
    if (opening.kind !== "ready")
      return {
        ok: false,
        message:
          opening.kind === "sol"
            ? `O ${name} exige uma pool TOKEN-USDC.`
            : opening.message,
      };
    if (!opening.strategies.length)
      return { ok: false, message: USDC_PANEL_TEXTS.strategy };
    return { ok: true, quote: "USDC" };
  }
  if (dollarPool)
    return {
      ok: false,
      message: `Este link do ${name} é em SOL (sem quote=usdc) e a pool é TOKEN-USDC: um link em SOL não abre pool em dólar. Nada foi aberto.`,
    };
  // SOL-TOKEN too: the grid is mirrored there (grid-mirror.ts).
  if (pool.y.mint !== SOL && pool.x?.mint !== SOL)
    return {
      ok: false,
      message: `O ${name} exige uma pool TOKEN-SOL ou SOL-TOKEN.`,
    };
  return { ok: true, quote: "SOL" };
}
