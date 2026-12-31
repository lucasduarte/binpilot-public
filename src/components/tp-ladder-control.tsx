"use client";
import { CommandFailure, useCommand, type CommandAnswer } from "./use-command";
import { uiText } from "@/lib/i18n";
import { useEffect, useState } from "react";
import { ChartLineUp, FloppyDisk, Plus, X } from "@phosphor-icons/react";
import {
  levelBin,
  levelValueAt,
  levelValueText,
  parseLevelValue,
  type LevelContext,
} from "@/lib/exit-levels";
import { valueScaleLabel, valueScaleText } from "@/lib/market-cap-scale";
import { pricedInDollars } from "@/lib/token-side";
import {
  TP_LADDER_MAX_STEPS,
  TP_LADDER_MAX_TOTAL_PERCENT,
  TP_LADDER_NOT_SOL,
  tpLadderInputSchema,
  tpLadderOn,
  tpLadderPool,
  tpLadderProblem,
  tpLadderSummary,
  type TpLadderInput,
} from "@/lib/tp-ladder";
import type { FeesAboveRule, Position } from "@/lib/types";
import { useLevelContext } from "./position-exit-control";
import { useDrawerEditing } from "./position-drawer";

/** One row of the form: the level as typed and the percent to sell. */
export type TpLadderRow = {
  value: string;
  percent: string;
  savedBin?: number;
  unit?: LevelContext["scale"];
  original?: number;
};

/** The rows of a ladder armed now (done steps excluded: arming again
 * starts over from the position as it is). */
export const tpLadderRows = (rule?: FeesAboveRule): TpLadderRow[] =>
  rule?.ladder && tpLadderOn(rule)
    ? rule.ladder.steps
        .filter((step) => !step.doneAt)
        .map((step) => ({
          value: levelValueText(step.value),
          savedBin: step.bin,
          unit: rule.ladder!.scale,
          original: step.value,
          percent: String(step.sellPercent),
        }))
    : [{ value: "", percent: "" }];

/** The rows as the engine takes them: each value turned into the pool's bin
 * with the token's value now (a take profit rounds up: it sells at the
 * value or one bin past it), checked as the engine checks them. */
export function tpLadderDraftInput(
  rows: readonly TpLadderRow[],
  level: LevelContext | undefined,
): { input: TpLadderInput } | { error: string } {
  if (!level)
    return {
      error: "Aguarde o valor do token agora para calcular os degraus.",
    };
  const steps = [];
  for (const [index, row] of rows.entries()) {
    if (row.savedBin === undefined && row.unit && row.unit !== level.scale)
      return {
        error:
          "A unidade mudou. Volte à unidade anterior ou digite o novo alvo.",
      };
    const value =
      row.savedBin === undefined
        ? parseLevelValue(row.value, level.valueNow)
        : row.unit === level.scale
          ? row.original
          : levelValueAt(level, row.savedBin);
    if (value === undefined)
      return {
        error: `Degrau ${index + 1}: informe o ${level.scale === "usd" ? "preço USD" : "market cap"} (ex.: ${level.scale === "usd" ? "0.0025" : "2M"}).`,
      };
    const percent = Number(row.percent.trim().replace(",", "."));
    if (!Number.isInteger(percent))
      return {
        error: `Degrau ${index + 1}: informe a % a vender (número inteiro).`,
      };
    const bin = row.savedBin ?? levelBin(level, value, "take-profit");
    if (bin === undefined)
      return { error: `Degrau ${index + 1}: valor fora do alcance da pool.` };
    steps.push({ bin, value, sellPercent: percent });
  }
  const parsed = tpLadderInputSchema.safeParse({ steps, scale: level.scale });
  if (!parsed.success)
    return { error: parsed.error.issues[0]?.message || "Escada inválida." };
  const problem = tpLadderProblem(parsed.data.steps, level);
  return problem ? { error: problem } : { input: parsed.data };
}

/** "TP em escada" (tp-ladder.ts) of one position: up to 4 steps of a
 * market cap (or US$ price) and the % of the position to sell there. */
export function TpLadderFields({
  rule,
  level,
  busy,
  disabled,
  onSave,
}: {
  rule?: FeesAboveRule;
  level?: LevelContext;
  busy: boolean;
  disabled?: boolean;
  onSave: (
    ladder: TpLadderInput | null,
  ) => CommandAnswer | Promise<CommandAnswer>;
}) {
  const on = !!rule && tpLadderOn(rule);
  const savedRows = JSON.stringify(tpLadderRows(rule));
  const { acting, failure, run } = useCommand();
  const [rows, setRows] = useState<TpLadderRow[]>(() => tpLadderRows(rule));
  useEffect(() => setRows(JSON.parse(savedRows)), [savedRows]);
  const edited = JSON.stringify(rows) !== savedRows;
  // Steps typed and not saved: a row click of the table keeps the drawer.
  useDrawerEditing(edited);
  const draft = tpLadderDraftInput(rows, level);
  const total = rows.reduce(
    (sum, row) => sum + (Number(row.percent.replace(",", ".")) || 0),
    0,
  );
  const scale = level?.scale ?? rule?.ladder?.scale ?? "mc";
  const name = scale === "usd" ? "Preço USD" : "Market cap";
  const typed = rows.some((row) => row.value.trim() || row.percent.trim());
  const set = (index: number, entry: Partial<TpLadderRow>) =>
    setRows(rows.map((row, i) => (i === index ? { ...row, ...entry } : row)));
  return (
    <div className="range-follow-control tp-ladder-control">
      <div>
        <strong className="automation-title">
          <ChartLineUp size={18} aria-hidden="true" /> {uiText("TP em escada")}
        </strong>
        <small>
          {uiText(
            "Vende parte da posição em cada nível: retira a % da liquidez e vende o token recebido para SOL. Até",
          )}{" "}
          {uiText(TP_LADDER_MAX_STEPS)} {uiText("degraus e")}{" "}
          {uiText(TP_LADDER_MAX_TOTAL_PERCENT)}
          {uiText(
            "% no total; o resto fica com o TP/SL. Após 30 s no nível, a retirada pode começar. A venda tem cotação própria. Ao salvar, as porcentagens passam a valer sobre a posição restante.",
          )}
        </small>
        {level && (
          <small>
            {uiText("Agora:")} {uiText(valueScaleLabel(level.scale))}{" "}
            {uiText(valueScaleText(level.valueNow, level.scale))}.
          </small>
        )}
        {on && rule?.message && (
          <small role="status" title={uiText(rule.message)}>
            {uiText(rule.message)}
          </small>
        )}
        {rule?.ladder?.review && rule.message !== rule.ladder.review && (
          <small role="alert">{uiText(rule.ladder.review)}</small>
        )}
        {rule?.ladder?.steps.some((step) => step.doneAt) && (
          <small>
            {uiText("Feitos:")} {uiText(tpLadderSummary(rule.ladder))}
          </small>
        )}
      </div>
      <div className="tp-ladder-rows">
        {rows.map((row, index) => (
          <div className="tp-ladder-row" key={index}>
            <label>
              {name} {uiText(index + 1)}
              <input
                type="text"
                inputMode="decimal"
                autoComplete="off"
                placeholder={
                  scale === "usd" ? uiText("Ex.: 0.0025") : uiText("Ex.: 2M")
                }
                value={
                  row.savedBin !== undefined && level && row.unit !== scale
                    ? levelValueText(levelValueAt(level, row.savedBin) ?? 0)
                    : row.value
                }
                disabled={busy || disabled}
                onChange={(event) =>
                  set(index, {
                    value: event.target.value,
                    unit: scale,
                    savedBin: undefined,
                    original: undefined,
                  })
                }
              />
            </label>
            <label>
              {uiText("% da posição")}
              <input
                type="text"
                inputMode="numeric"
                autoComplete="off"
                placeholder={uiText("Ex.: 30")}
                value={row.percent}
                disabled={busy || disabled}
                onChange={(event) =>
                  set(index, { percent: event.target.value })
                }
              />
            </label>
            {rows.length > 1 && (
              <button
                type="button"
                className="button small icon-only"
                aria-label={uiText(`Remover o degrau ${index + 1}`)}
                disabled={busy || disabled}
                onClick={() => setRows(rows.filter((_, i) => i !== index))}
              >
                <X size={14} aria-hidden="true" />
              </button>
            )}
            {(() => {
              const target = parseLevelValue(row.value, level?.valueNow);
              const bin =
                row.savedBin ??
                (level && target && row.unit === scale
                  ? levelBin(level, target, "take-profit")
                  : undefined);
              const recalculated =
                level &&
                row.savedBin !== undefined &&
                row.unit === scale &&
                row.original
                  ? levelBin(level, row.original, "take-profit")
                  : undefined;
              const current =
                level && bin !== undefined
                  ? levelValueAt(level, bin)
                  : undefined;
              return (
                bin !== undefined && (
                  <small style={{ flexBasis: "100%" }}>
                    {row.savedBin !== undefined && row.unit
                      ? uiText(
                          "Salvo em " +
                            valueScaleLabel(row.unit) +
                            " " +
                            row.value +
                            " · ",
                        )
                      : uiText("Novo alvo · ")}
                    {uiText("Bin")} {uiText(bin)}
                    {recalculated !== undefined &&
                      recalculated !== bin &&
                      uiText(
                        " · Confira o alvo. A cotação atual aponta para o bin " +
                          recalculated +
                          ". O bin salvo será mantido.",
                      )}
                    {current && level
                      ? uiText(
                          " · Efetivo " + valueScaleText(current, level.scale),
                        )
                      : ""}
                  </small>
                )
              );
            })()}
          </div>
        ))}
      </div>
      <div className="range-follow-actions">
        {rows.length < TP_LADDER_MAX_STEPS && (
          <button
            type="button"
            className="button small"
            disabled={busy || disabled}
            onClick={() => setRows([...rows, { value: "", percent: "" }])}
          >
            <Plus size={14} aria-hidden="true" /> {uiText("Degrau")}
          </button>
        )}
        <small>
          {uiText("Total:")} {total}%
        </small>
        <button
          type="button"
          className="button small save-action"
          aria-busy={busy}
          disabled={
            busy ||
            disabled ||
            (!edited && !rule?.ladder?.review) ||
            rule?.collecting?.ladderStep !== undefined ||
            "error" in draft
          }
          onClick={() =>
            "input" in draft && void run("save", () => onSave(draft.input))
          }
        >
          <FloppyDisk size={16} aria-hidden="true" />{" "}
          {acting === "save"
            ? uiText("Salvando…")
            : rule?.ladder?.review
              ? uiText("Rearmar sobre o saldo atual")
              : uiText("Salvar")}
        </button>
        {on && (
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
      {typed && (edited || rule?.ladder?.review) && "error" in draft && (
        <small className="field-error" role="alert">
          {uiText(draft.error)}
        </small>
      )}
    </div>
  );
}

/** The card's control: closed, it says what is set. A pool with SOL on one
 * side only, not priced in dollars. */
export function TpLadderControl({
  position,
  rule,
  busy,
  disabled,
  onSave,
}: {
  position: Pick<Position, "address" | "pool" | "activeId">;
  rule?: FeesAboveRule;
  busy: boolean;
  disabled?: boolean;
  onSave: (
    ladder: TpLadderInput | null,
  ) => CommandAnswer | Promise<CommandAnswer>;
}) {
  const [open, setOpen] = useState(false);
  const level = useLevelContext(open ? position : undefined);
  const on = !!rule && tpLadderOn(rule);
  const fits = tpLadderPool(position.pool) && !pricedInDollars(position.pool);
  if (!on && !fits) return null;
  return (
    <details
      className="position-automation-options"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>
        {uiText("TP em escada")}{" "}
        <span className={`automation-state${on ? " is-on" : ""}`}>
          {on ? uiText(tpLadderSummary(rule!.ladder!)) : uiText("Desligado")}
        </span>
      </summary>
      {open &&
        (fits ? (
          <TpLadderFields
            rule={rule}
            level={level}
            busy={busy}
            disabled={disabled}
            onSave={onSave}
          />
        ) : (
          <small>{uiText(TP_LADDER_NOT_SOL)}</small>
        ))}
    </details>
  );
}
