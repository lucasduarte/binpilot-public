"use client";
import { uiText } from "@/lib/i18n";
import { cardAmount } from "@/lib/card-format";
import { positionCapital } from "@/lib/position-capital";
import type { Position } from "@/lib/types";
import { capitalAmount, capitalParts } from "./position-capital-view";
import { positionWorld } from "./usdc-ui";
import { countedPosition, countedUnit } from "@/lib/position-unit";

/** "Valor agora" at the top of Retirar and Encerrar: the very figure of the
 * position's card (same currency, same sum), and under it what is in the
 * position now, the part these actions take from. With the PnL base the
 * card's sum also counts what already went to the wallet (collected fees,
 * withdrawals): said, so the figure is never read as what this exit
 * returns. Display only. */
export function ExitValueNow({
  position: read,
  veil,
}: {
  position: Position;
  veil: (value: string) => string;
}) {
  const position = countedPosition(read);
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
    <p className="exit-value-now" aria-label={uiText("Valor agora")}>
      <small>{uiText("Valor agora")}</small>
      <strong>{uiText(veil(total))}</strong>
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
