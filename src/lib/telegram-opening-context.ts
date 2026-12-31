import { escapeHtml } from "./telegram-format-basics";
import { performanceStats } from "./portfolio-performance";
import { closedWorldOf } from "./portfolio-world";
import { usdText } from "./portfolio-usd-totals";
import { quoteOfPool } from "./quote";
import { formatSignedSol, formatSolAmount } from "./telegram-format-basics";
import { SOL, USDC, USDT } from "./tokens";
import type { Operation, Pool, Position, WalletClosedPosition } from "./types";

/** What the owner sees in an opening's review about what they already have
 * there and how their day went: the
 * token's "raio-x" (how much is already in it, and its result in the closes
 * of the last 90 days) and the day's notice (the closes of the last 24 h
 * summed a loss). Both are lines of a review: they never refuse an opening.
 * Pure: the reads are telegram-bot-opening-context.ts. */

const QUOTES = new Set([SOL, USDC, USDT]);
const oneLine = (symbol: string) =>
  escapeHtml(symbol.replace(/[\s\p{Cc}]+/gu, " ").trim());

/** The token of a pool: its side that is not SOL nor a dollar. None in a
 * pool of two of them (SOL-USDC) or of none. */
export function poolToken(pool: {
  x: { mint: string; symbol: string };
  y: { mint: string; symbol: string };
}) {
  const sides = [pool.x, pool.y].filter((side) => !QUOTES.has(side.mint));
  return sides.length === 1 ? sides[0] : undefined;
}

const plural = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;

/** "🔎 BETA: 1.2 SOL já alocados em 2 posições · 90 dias: 4 encerradas, −0.31 SOL".
 * Undefined with nothing to say: no token, or nothing open and nothing
 * closed in it. A position or a close of the other world (dollar × SOL) is
 * counted in its own unit, never summed with the other: a close of the
 * token left out of the sum (the other world's, or one whose result is not
 * read) is still said to exist, "nenhuma encerrada" is only for none. */
export function tokenXrayLine(input: {
  pool: Pool;
  positions: readonly Position[];
  /** The closes of the last 90 days; absent: the history was not read. */
  closed?: readonly WalletClosedPosition[];
  /** The history came short (a pool failed, or the cap was reached). */
  partial?: boolean;
}): string | undefined {
  const token = poolToken(input.pool);
  if (!token) return undefined;
  const dollar = quoteOfPool(input.pool) === "USDC";
  const open = input.positions.filter(
    (p) => p.pool.x.mint === token.mint || p.pool.y.mint === token.mint,
  );
  // The value in the unit of the opening's world; a position of the other
  // world, or one without a value, is counted but not summed.
  const valued = open
    .map((p) => (dollar ? p.valueUsd : p.valueSol))
    .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  const total = valued.reduce((sum, v) => sum + v, 0);
  const exposure = open.length
    ? `${valued.length === open.length ? "" : "≥ "}${dollar ? usdText(total) : formatSolAmount(total)} já alocados em ${plural(open.length, "posição", "posições")}`
    : undefined;
  const closes = (input.closed ?? []).filter(
    (c) => c.pool.tokenX === token.mint || c.pool.tokenY === token.mint,
  );
  const stats = dollar
    ? performanceStats([...closes], "usd", "USDC")
    : performanceStats([...closes], "sol");
  const unit = dollar ? "US$" : "SOL";
  const unsummed = closes.length - stats.closes;
  const short = input.partial ? " (histórico parcial)" : "";
  const history = stats.closes
    ? `90 dias: ${plural(stats.closes, "encerrada", "encerradas")}, ${dollar ? usdText(stats.net, true) : formatSignedSol(stats.net)}${unsummed > 0 ? ` (+${unsummed} sem resultado em ${unit})` : ""}${short}`
    : closes.length
      ? `90 dias: ${plural(closes.length, "encerrada", "encerradas")} sem resultado em ${unit}${short}`
      : input.closed && !input.partial && exposure
        ? "90 dias: nenhuma encerrada"
        : undefined;
  if (!exposure && !history) return undefined;
  return `🔎 ${oneLine(token.symbol)}: ${[exposure, history].filter(Boolean).join(" · ")}`;
}

/** The closes of `operations` since `since`, as the performance figures
 * read them (each with its result, when the history already has it). The
 * daily summary's and the day's notice's one list. */
export function closedSince(
  operations: readonly Operation[],
  since: number,
): Operation[] {
  return operations.filter(
    (op) =>
      op.input.action === "close" &&
      op.status === "completed" &&
      !op.details?.zapParentId &&
      Date.parse(op.createdAt) >= since,
  );
}
export const closedPositionsOf = (
  closes: readonly Operation[],
): WalletClosedPosition[] =>
  closes.map(
    (op) =>
      ({
        address: op.input.position ?? op.id,
        pnl: {
          ...(op.closedPnl ?? { status: "unavailable" }),
          closedAt: op.closedPnl?.closedAt ?? op.createdAt,
        },
        // The world of a close: what the operation stored (a dollar close
        // reads in US$), else what its result says.
        ...(closedWorldOf({ quote: op.quote, pnl: op.closedPnl }) === "USDC"
          ? { quote: "USDC" as const }
          : {}),
      }) as unknown as WalletClosedPosition,
  );

/** A day's loss smaller than this is not said (dust of rounding and rent). */
export const DAY_BRAKE_MIN_SOL = 0.01;
export const DAY_BRAKE_MIN_USD = 1;

/** "🛑 Dia no vermelho: as 3 encerradas das últimas 24 h somam −0.42 SOL.
 * Só um aviso: nada é bloqueado." Undefined when the closes of the last
 * 24 h (of the opening's world) did not sum a loss worth saying. With a
 * close still without a result, the sum is said to be of the ones that have
 * it, and the unread ones are counted beside it: "as 2 encerradas com
 * resultado das últimas 24 h somam −0.42 SOL. Ainda sem resultado lido:
 * mais 1." */
export function dayBrakeLine(
  closed: readonly WalletClosedPosition[],
  world: "SOL" | "USDC",
): string | undefined {
  const stats =
    world === "USDC"
      ? performanceStats([...closed], "usd", "USDC")
      : performanceStats([...closed], "sol");
  const floor = world === "USDC" ? DAY_BRAKE_MIN_USD : DAY_BRAKE_MIN_SOL;
  if (!stats.closes || !(stats.net <= -floor)) return undefined;
  const sum =
    world === "USDC" ? usdText(stats.net, true) : formatSignedSol(stats.net);
  const read =
    stats.closes === 1
      ? stats.pending
        ? "a encerrada com resultado das últimas 24 h deu"
        : "a encerrada das últimas 24 h deu"
      : `as ${stats.closes} ${stats.pending ? "encerradas com resultado das últimas 24 h somam" : "encerradas das últimas 24 h somam"}`;
  const unread = stats.pending
    ? ` Ainda sem resultado lido: mais ${stats.pending}.`
    : "";
  return `🛑 Dia no vermelho: ${read} ${sum}.${unread} Só um aviso: nada é bloqueado.`;
}

/** "🛑 Resultado do dia incompleto: 2 encerradas das últimas 24 h ainda estão
 * sem resultado lido. Só um aviso: nada é bloqueado." A close of the
 * opening's world whose result is not read (Meteora indexes it minutes after
 * the close, or the read failed or ran late): the day's sum is not known,
 * and the close made right before an opening is the one that matters most. */
export function dayUnreadLine(
  closed: readonly WalletClosedPosition[],
  world: "SOL" | "USDC",
): string | undefined {
  const { pending } =
    world === "USDC"
      ? performanceStats([...closed], "usd", "USDC")
      : performanceStats([...closed], "sol");
  if (!pending) return undefined;
  return pending === 1
    ? "🛑 Resultado do dia incompleto: 1 encerrada das últimas 24 h ainda está sem resultado lido. Só um aviso: nada é bloqueado."
    : `🛑 Resultado do dia incompleto: ${pending} encerradas das últimas 24 h ainda estão sem resultado lido. Só um aviso: nada é bloqueado.`;
}

/** The day's notice of an opening's review: the loss, else what is still
 * unread. */
export const dayNoticeLine = (
  closed: readonly WalletClosedPosition[],
  world: "SOL" | "USDC",
) => dayBrakeLine(closed, world) ?? dayUnreadLine(closed, world);
