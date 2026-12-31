"use client";
import { CommandFailure, useCommand, type CommandAnswer } from "./use-command";
import { uiText } from "@/lib/i18n";
import { useEffect, useState } from "react";
import { FloppyDisk, HandCoins } from "@phosphor-icons/react";
import { DecimalTextInput } from "./decimal-field";
import { decimalAmount } from "@/lib/decimal-input";
import {
  FEES_IN_RANGE_COOLDOWN_MS,
  feesInRangeAffordable,
  feesInRangeBelowMinimum,
  feesInRangeMinSolSchema,
  feesInRangeOn,
  feesInRangeSolText,
  type FeesInRangeEstimate,
} from "@/lib/fees-in-range";
import { SOL } from "@/lib/tokens";
import type { FeesAboveRule, Position } from "@/lib/types";
import { useDrawerEditing } from "./position-drawer";

/** "Coletar taxas na faixa a partir de X" (fees-in-range.ts) of one
 * position: X in SOL, the estimated cost of one claim + sale and the lowest
 * X it allows. The engine refuses an X below that minimum as well. */
export function FeesInRangeFields({
  rule,
  estimate,
  error,
  busy,
  disabled,
  onSave,
}: {
  rule?: FeesAboveRule;
  /** Undefined while it loads or when `error` says why it could not. */
  estimate?: FeesInRangeEstimate;
  error?: string;
  busy: boolean;
  disabled?: boolean;
  /** `reinvest`: put the claim back into the position instead of selling. */
  onSave: (
    minSol: string | null,
    reinvest?: boolean,
  ) => CommandAnswer | Promise<CommandAnswer>;
}) {
  const { acting, failure, run } = useCommand();
  const minSol = rule && feesInRangeOn(rule) ? rule.inRange!.minSol : "";
  const savedReinvest = !!minSol && rule?.inRange?.reinvest === true;
  const [text, setText] = useState(minSol);
  const [reinvest, setReinvest] = useState(savedReinvest);
  useEffect(() => setText(minSol), [minSol]);
  useEffect(() => setReinvest(savedReinvest), [savedReinvest]);
  // A value typed and not saved: a row click of the table keeps the drawer.
  useDrawerEditing(text !== minSol || reinvest !== savedReinvest);
  let value: string | undefined;
  try {
    const parsed = feesInRangeMinSolSchema.safeParse(decimalAmount(text));
    if (parsed.success && text.trim()) value = parsed.data;
  } catch {
    /* not a number: nothing to save */
  }
  const below =
    !!value &&
    !!estimate &&
    !feesInRangeAffordable(value, estimate.costLamports);
  const hours = FEES_IN_RANGE_COOLDOWN_MS / 3_600_000;
  return (
    <div className="range-follow-control fees-in-range-control">
      <div>
        <strong className="automation-title">
          <HandCoins size={18} aria-hidden="true" />{" "}
          {uiText("Coletar taxas na faixa")}
        </strong>
        <small>
          {estimate
            ? uiText(
                `Custo estimado: ${feesInRangeSolText(estimate.costLamports)} SOL${reinvest ? " (coleta + depósito, sem venda)" : " + impacto da venda"} · mínimo ${feesInRangeSolText(estimate.minimumLamports)} SOL (${estimate.multiple}×) · ${hours} h entre coletas`,
              )
            : error
              ? uiText(`Custo estimado: indisponível. ${error}`)
              : uiText("Custo estimado: calculando…")}
        </small>
        {minSol && rule?.message && (
          <small role="status" title={uiText(rule.message)}>
            {uiText(rule.message)}
          </small>
        )}
      </div>
      <div className="range-follow-actions">
        <label>
          {uiText("A partir de (SOL)")}
          <DecimalTextInput
            value={text}
            onChange={setText}
            placeholder={
              estimate
                ? uiText(feesInRangeSolText(estimate.minimumLamports))
                : "0.1"
            }
            disabled={busy || disabled}
            aria-label={uiText("Coletar taxas na faixa a partir de, em SOL")}
          />
        </label>
        <button
          type="button"
          className="button small save-action"
          aria-busy={busy}
          disabled={
            busy ||
            disabled ||
            !value ||
            !estimate ||
            below ||
            (value === minSol && reinvest === savedReinvest)
          }
          onClick={() =>
            value && void run("save", () => onSave(value, reinvest))
          }
        >
          <FloppyDisk size={16} aria-hidden="true" />{" "}
          {acting === "save" ? uiText("Salvando…") : uiText("Salvar")}
        </button>
        {minSol && (
          <button
            type="button"
            className="button small action-amber"
            disabled={busy}
            onClick={() => void run("off", () => onSave(null))}
          >
            {acting === "off" ? uiText("Desligando…") : uiText("Desligar")}
          </button>
        )}
      </div>
      <CommandFailure text={failure} />
      <label className="range-follow-opt-in fees-reinvest-toggle">
        <input
          type="checkbox"
          checked={reinvest}
          disabled={busy || disabled}
          onChange={(event) => setReinvest(event.target.checked)}
        />
        <span>
          {uiText(
            "Reinvestir na posição em vez de vender: o SOL e o token coletados voltam para a faixa (nada é vendido). Desligado: vende o token para SOL.",
          )}
        </span>
      </label>
      {below && estimate && (
        <small className="field-error" role="alert">
          {uiText(feesInRangeBelowMinimum(estimate))}
        </small>
      )}
    </div>
  );
}

/** The card's control: closed, it says what is set; opened, it asks the
 * engine for the estimate (one read of the position). */
export function FeesInRangeControl({
  position,
  rule,
  busy,
  disabled,
  onSave,
  loadEstimate,
}: {
  position: Pick<Position, "address" | "pool">;
  rule?: FeesAboveRule;
  busy: boolean;
  disabled?: boolean;
  onSave: (
    minSol: string | null,
    reinvest?: boolean,
  ) => CommandAnswer | Promise<CommandAnswer>;
  loadEstimate: () => Promise<FeesInRangeEstimate>;
}) {
  const [open, setOpen] = useState(false);
  const [estimate, setEstimate] = useState<FeesInRangeEstimate>();
  const [error, setError] = useState<string>();
  const on = !!rule && feesInRangeOn(rule);
  useEffect(() => {
    if (!open) return;
    let live = true;
    setError(undefined);
    loadEstimate().then(
      (value) => live && setEstimate(value),
      (reason) =>
        live &&
        setError(
          reason instanceof Error && reason.message
            ? reason.message
            : "Tente de novo.",
        ),
    );
    return () => {
      live = false;
    };
    // One estimate per opening of this position's control.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, position.address]);
  if (!on && (position.pool.y.mint !== SOL || position.pool.x.mint === SOL))
    return null;
  return (
    <details
      className="position-automation-options"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>
        {uiText("Coletar taxas na faixa")}{" "}
        <span className={`automation-state${on ? " is-on" : ""}`}>
          {on
            ? uiText(
                `a partir de ${rule!.inRange!.minSol} SOL${rule!.inRange!.reinvest ? " · reinveste" : ""}`,
              )
            : uiText("Desligado")}
        </span>
      </summary>
      {open && (
        <FeesInRangeFields
          rule={rule}
          estimate={estimate}
          error={error}
          busy={busy}
          disabled={disabled}
          onSave={onSave}
        />
      )}
    </details>
  );
}
