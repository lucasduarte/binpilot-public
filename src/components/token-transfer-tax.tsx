import { uiText } from "@/lib/i18n";
import { formatNumber } from "@/lib/display-format";
import type { Operation, Token } from "@/lib/types";
import { SOL } from "@/lib/tokens";
import { TokenAvatar } from "./token-avatar";

function tokenAmount(raw: string | undefined, decimals: number) {
  if (
    !raw ||
    !/^\d+$/.test(raw) ||
    !Number.isInteger(decimals) ||
    decimals < 0 ||
    decimals > 30
  )
    return undefined;
  const digits = BigInt(raw)
    .toString()
    .padStart(decimals + 1, "0");
  // Exact BigInt grouping; never round through a float.
  const whole = formatNumber(
    BigInt(decimals ? digits.slice(0, -decimals) : digits),
  );
  const fraction = decimals ? digits.slice(-decimals).replace(/0+$/, "") : "";
  return fraction ? `${whole}.${fraction}` : whole;
}

function taxDescription(token: Token, compact: boolean, zero: boolean) {
  const tax = token.transferTax;
  if (tax?.status === "none")
    return compact && zero && token.mint !== SOL
      ? { unknown: false, text: `Taxa token ${token.symbol}: 0%` }
      : undefined;
  if (
    tax?.status !== "configured" ||
    !Number.isInteger(tax.basisPoints) ||
    tax.basisPoints! < 0 ||
    tax.basisPoints! > 10000
  )
    return {
      unknown: true,
      text: `Taxa de transferência ${token.symbol}: não verificada`,
    };
  const percent = (bps: number) =>
    formatNumber(bps / 100, { maximumFractionDigits: 2 });
  const maximum = tokenAmount(tax.maximumFeeRaw, token.decimals);
  const next = tax.next;
  const nextMaximum = next
    ? tokenAmount(next.maximumFeeRaw, token.decimals)
    : undefined;
  return {
    unknown: false,
    text: `Taxa token ${token.symbol}: ${percent(tax.basisPoints!)}% (${maximum === undefined ? "teto não verificado" : `teto ${maximum} ${token.symbol}`})${next ? ` · próxima: ${percent(next.basisPoints)}%${nextMaximum === undefined ? "" : ` (teto ${nextMaximum} ${token.symbol})`}, época ${next.epoch}` : ""}`,
  };
}

export function TokenTransferTaxes({
  tokens,
  compact = false,
  zero = true,
}: {
  tokens: Token[];
  compact?: boolean;
  /** Compact: also a chip for a token with no tax ("0%"). The position card
   * and the table pass false: a chip only above 0% or while unverified. */
  zero?: boolean;
}) {
  const rows = [...new Map(tokens.map((token) => [token.mint, token])).values()]
    .map((token) => ({
      token,
      description: taxDescription(token, compact, zero),
    }))
    .filter((row) => row.description);
  if (!rows.length) return null;
  return (
    <div
      className={`token-transfer-taxes ${compact ? "compact" : "notice amber"}`}
      aria-label={uiText("Taxas de transferência dos tokens")}
    >
      {rows.map(({ token, description }) => (
        <span
          key={token.mint}
          className={
            compact
              ? `badge ${description!.unknown || token.transferTax?.status === "none" ? "" : "amber"}`
              : ""
          }
          title={uiText(
            "Taxa de transferência do token, distinta da taxa de negociação da pool.",
          )}
        >
          <TokenAvatar token={token} />
          {uiText(description!.text)}
        </span>
      ))}
      {!compact && (
        <small>
          {uiText(
            "Cobrada pelo token nas transferências, além das taxas da pool e da rede.",
          )}
        </small>
      )}
    </div>
  );
}

export function OperationTransferTaxes({
  operation,
}: {
  operation: Operation;
}) {
  const tokens = (["X", "Y"] as const).flatMap((side): Token[] => {
    const detail = operation.details;
    const mint = detail[`token${side}`];
    if (typeof mint !== "string") return [];
    const status = detail[`token${side}TaxStatus`];
    const bps = detail[`token${side}TaxBps`];
    const maximum = detail[`token${side}TaxMaximumRaw`];
    const nextBps = detail[`token${side}TaxNextBps`];
    const nextEpoch = detail[`token${side}TaxNextEpoch`];
    const nextMaximum = detail[`token${side}TaxNextMaximumRaw`];
    return [
      {
        mint,
        symbol: String(detail[`symbol${side}`] || mint.slice(0, 6)),
        decimals: Number(detail[`decimals${side}`]),
        transferTax: {
          status:
            status === "none" || status === "configured" ? status : "unknown",
          basisPoints: typeof bps === "number" ? bps : undefined,
          maximumFeeRaw: typeof maximum === "string" ? maximum : undefined,
          ...(typeof nextBps === "number" && typeof nextEpoch === "string"
            ? {
                next: {
                  basisPoints: nextBps,
                  epoch: nextEpoch,
                  maximumFeeRaw:
                    typeof nextMaximum === "string" ? nextMaximum : "",
                },
              }
            : {}),
        },
      },
    ];
  });
  return <TokenTransferTaxes tokens={tokens} />;
}
