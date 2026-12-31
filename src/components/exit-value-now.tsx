"use client";
import { uiText } from "@/lib/i18n";
import { cardAmount } from "@/lib/card-format";
import { positionCapital } from "@/lib/position-capital";
import type { Position } from "@/lib/types";
import { capitalAmount, capitalParts } from "./position-capital-view";
import { positionWorld } from "./usdc-ui";
import { DataAge, useAgeKind } from "./data-age";
import { isAged, type ReadState } from "@/lib/data-age";
import { PORTFOLIO_STALE_MS } from "@/lib/portfolio-sync";
import { countedPosition, countedUnit } from "@/lib/position-unit";

/** "Valor agora" at the top of Retirar and Encerrar: the very figure of the
 * position's card (same currency, same sum), and under it what is in the
 * position now, the part these actions take from. With the PnL base the
 * card's sum also counts what already went to the wallet (collected fees,
 * withdrawals): said, so the figure is never read as what this exit
 * returns. Display only. */
export function ExitValueNow({
  position: shown,
  read,
  veil,
}: {
  /** The position as of the last read, not as it was when the dialog opened. */
  position: Position;
  /** That read: said only once it is old (lib/data-age.ts). */
  read?: ReadState;
  veil: (value: string) => string;
}) {
  const aged = isAged(useAgeKind(read ?? {}, PORTFOLIO_STALE_MS));
  const position = countedPosition(shown);
  const dollar = positionWorld(position) === "USDC";
  const currency = countedUnit(position);
  const capital = positionCapital(position, currency);
  if (!capital) return null;
  const total = dollar
    ? capitalAmount(capital.total, "usd", true)
    : cardAmount(capital.total, currency);
  const parts = capitalParts(capital, dollar);
  const inPosition = parts.filter(
    (part) => part.key === "pool" || part.key === "pending",
  );
  // Only money that did reach the wallet: collected fees, withdrawals and
  // leftovers (a negative remainder is a price difference, not money there).
  const elsewhere =
    (capital.claimed ?? 0) > 0 ||
    parts.some((part) => part.key === "other" && (capital.other ?? 0) > 0);
  return (
    <p
      className="exit-value-now"
      aria-label={uiText("Valor agora")}
      data-aged={aged ? "" : undefined}
    >
      <small>{uiText("Valor agora")}</small>
      <strong className="fades">{uiText(veil(total))}</strong>
      {aged && <DataAge read={read!} staleMs={PORTFOLIO_STALE_MS} />}
      {inPosition.length > 0 && (
        <small>
          {uiText(
            veil(
              inPosition.map((part) => `${part.label} ${part.value}`).join(" "),
            ),
          )}
          {elsewhere && uiText(" · o resto já está na carteira")}
        </small>
      )}
    </p>
  );
}
