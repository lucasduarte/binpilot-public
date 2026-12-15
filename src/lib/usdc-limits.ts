/** Checks of the dollar world's openings (pure). Amounts are in US$ except
 * where named lamports: SOL is still what pays network fees and rent. There
 * is NO amount limit by default; `maxOpenUsd` / `maxTotalUsd` are an optional
 * safety net the owner may configure (`undefined` = no limit). What stays
 * always is what prevents a failed opening: a positive amount and the SOL
 * reserve. All refusals are `RefusalError` ("limit"). */
import Decimal from "decimal.js";
import { fmtQuoteAmount } from "./quote";
import { RefusalError } from "./refusal";

/** The review line about the owner's OPTIONAL caps, or `undefined` when none
 * is configured (the default: nothing to print). */
export function usdcCapsLine(
  maxOpenUsd: number | undefined,
  maxTotalUsd: number | undefined,
): string | undefined {
  const parts = [
    maxOpenUsd === undefined ? undefined : `${usd(maxOpenUsd)} por abertura`,
    maxTotalUsd === undefined ? undefined : `${usd(maxTotalUsd)} no total`,
  ].filter((part): part is string => part !== undefined);
  return parts.length ? `Limites: ${parts.join(" · ")}` : undefined;
}

export const usdcSolReserveLamports = 50_000_000;

const usd = (value: number) => fmtQuoteAmount("USDC", value);

/** One opening: a positive amount; at most `maxOpenUsd` when the owner chose
 * that optional cap (`undefined` = no limit). */
export function assertUsdcOpenAmount(
  amountUsd: number,
  maxOpenUsd: number | undefined,
  /** An add to a position (the same positive amount and optional per-
   * operation cap, said for an add). Absent: an opening, as ever. */
  action: "open" | "add" = "open",
): void {
  if (!Number.isFinite(amountUsd) || amountUsd <= 0)
    throw new RefusalError(
      "limit",
      action === "add"
        ? "Informe um valor em dólar maior que zero para adicionar à posição."
        : "Informe um valor em dólar maior que zero para abrir a posição.",
    );
  if (maxOpenUsd !== undefined && new Decimal(amountUsd).gt(maxOpenUsd))
    throw new RefusalError(
      "limit",
      `O valor de ${usd(amountUsd)} passa do limite de ${usd(maxOpenUsd)} por ${action === "add" ? "operação" : "abertura"} que você escolheu para as pools em dólar.`,
    );
}

/** What is already open plus the new opening stays within `maxTotalUsd` when
 * the owner chose that optional cap (`undefined` = no limit). */
export function assertUsdcTotal(
  existingUsd: number,
  newUsd: number,
  maxTotalUsd: number | undefined,
): void {
  if (
    !Number.isFinite(existingUsd) ||
    existingUsd < 0 ||
    !Number.isFinite(newUsd) ||
    newUsd <= 0
  )
    throw new RefusalError(
      "limit",
      "Valores em dólar inválidos para conferir o limite total das pools em dólar.",
    );
  if (maxTotalUsd === undefined) return;
  const total = new Decimal(existingUsd).add(newUsd);
  if (total.gt(maxTotalUsd))
    throw new RefusalError(
      "limit",
      `Com ${usd(existingUsd)} já abertos, mais ${usd(newUsd)} passam do limite total de ${usd(maxTotalUsd)} que você escolheu para as pools em dólar.`,
    );
}

/** The wallet keeps at least `usdcSolReserveLamports` after the opening's
 * estimated SOL cost (fees, rent, tips). */
export function assertSolReserveForUsdcOpen(
  balanceLamports: number | bigint,
  estimatedCostLamports: number | bigint,
  /** What the wallet is about to do: open (as ever) or add to a position. */
  action: "open" | "add" = "open",
): void {
  const valid = (v: number | bigint) =>
    typeof v === "bigint" ? v >= 0n : Number.isSafeInteger(v) && v >= 0;
  if (!valid(balanceLamports) || !valid(estimatedCostLamports))
    throw new RefusalError(
      "limit",
      "Saldo ou custo em SOL inválido para conferir a reserva das pools em dólar.",
    );
  const left = BigInt(balanceLamports) - BigInt(estimatedCostLamports);
  if (left < BigInt(usdcSolReserveLamports))
    throw new RefusalError(
      "limit",
      `A carteira precisa manter pelo menos 0.05 SOL depois de ${action === "add" ? "adicionar a uma posição em dólar" : "abrir uma posição em dólar"} (para taxas e aluguel). Restariam ${(Number(left > 0n ? left : 0n) / 1e9).toFixed(4)} SOL.`,
    );
}
