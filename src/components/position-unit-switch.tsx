"use client";
import { uiText } from "@/lib/i18n";
import { countedUnit, type PositionUnit } from "@/lib/position-unit";
import type { Position } from "@/lib/types";

/** "SOL | USD" of one position (position-unit.ts): what its card is written
 * in, the summary that sums it and the tab that lists it. Saved for that
 * position alone. */
export function PositionUnitSwitch({
  position,
  onChange,
}: {
  position: Position;
  onChange: (unit: PositionUnit) => void;
}) {
  const unit = countedUnit(position);
  return (
    <span
      className="segmented position-unit-switch"
      role="group"
      aria-label={uiText(`${position.pool.name}: contar em SOL ou em USD`)}
    >
      {(["sol", "usd"] as const).map((value) => (
        <button
          key={value}
          type="button"
          className={unit === value ? "active" : ""}
          aria-pressed={unit === value}
          title={uiText(
            value === "sol"
              ? "Contar esta posição em SOL: os números do card e a soma do resumo. Fica salvo."
              : "Contar esta posição em dólar: os números do card e a soma do resumo. Fica salvo.",
          )}
          onClick={() => {
            if (unit !== value) onChange(value);
          }}
        >
          {value.toUpperCase()}
        </button>
      ))}
    </span>
  );
}
