"use client";
import { CommandFailure, useCommand, type CommandAnswer } from "./use-command";
import { uiText } from "@/lib/i18n";
import { useEffect, useState } from "react";
import { ArrowsLeftRight, FloppyDisk } from "@phosphor-icons/react";
import {
  EDGE_FLIP_BUFFER,
  EDGE_FLIP_COOLDOWN_MS,
  EDGE_FLIP_DEFAULTS,
  edgeDistanceText,
  edgeFlipDefaultBins,
  edgeFlipMaxBins,
  edgeFlipOn,
  edgeFlipProblem,
  edgeFlipSummary,
} from "@/lib/edge-flip";
import { quoteStrictOfPool } from "@/lib/quote";
import { strategies, strategyLabels } from "@/lib/strategies";
import type { EdgeFlip, FeesAboveRule, Position, Strategy } from "@/lib/types";
import { useDrawerEditing } from "./position-drawer";

type Draft = { center: Strategy; edge: Strategy; edgeBins: string };
type Range = Pick<Position, "minBin" | "maxBin" | "activeId">;

/** The form as saved now, or the defaults for this range. */
export function edgeFlipDraft(rule: FeesAboveRule | undefined, range: Range) {
  const flip = rule && edgeFlipOn(rule) ? rule.edgeFlip : undefined;
  return {
    center: flip?.center ?? EDGE_FLIP_DEFAULTS.center,
    edge: flip?.edge ?? EDGE_FLIP_DEFAULTS.edge,
    edgeBins: String(
      flip?.edgeBins ??
        edgeFlipDefaultBins(range.maxBin - range.minBin + 1) ??
        "",
    ),
  } satisfies Draft;
}

/** The form as the engine takes it, checked as the engine checks it. */
export function edgeFlipDraftInput(
  draft: Draft,
  range: Range,
):
  | { input: Pick<EdgeFlip, "center" | "edge" | "edgeBins"> }
  | { error: string } {
  const edgeBins = Number(draft.edgeBins.trim());
  const input = { center: draft.center, edge: draft.edge, edgeBins };
  const problem = edgeFlipProblem(input, range);
  return problem ? { error: problem } : { input };
}

/** "Troca de forma na borda" (edge-flip.ts) of one position: the shape in
 * the middle of the range, the one near its edges and how near is "near".
 * Closed, it says what is set. */
export function EdgeFlipControl({
  position,
  rule,
  busy,
  disabled,
  onSave,
}: {
  position: Pick<
    Position,
    "address" | "minBin" | "maxBin" | "activeId" | "strategy"
  > & { pool?: Position["pool"] };
  rule?: FeesAboveRule;
  busy: boolean;
  disabled?: boolean;
  onSave: (
    flip: Pick<EdgeFlip, "center" | "edge" | "edgeBins"> | null,
  ) => CommandAnswer | Promise<CommandAnswer>;
}) {
  const { acting, failure, run } = useCommand();
  const on = !!rule && edgeFlipOn(rule);
  const width = position.maxBin - position.minBin + 1;
  const max = edgeFlipMaxBins(width);
  const saved = JSON.stringify(edgeFlipDraft(rule, position));
  const [draft, setDraft] = useState<Draft>(() => JSON.parse(saved));
  useEffect(() => setDraft(JSON.parse(saved)), [saved]);
  const edited = JSON.stringify(draft) !== saved;
  useDrawerEditing(edited);
  // A range too narrow for a "borda", with nothing set: not offered.
  // A dollar pool (USDC): only its own Auto Grid redistributes the range.
  if (
    !on &&
    (max < 1 ||
      (!!position.pool && quoteStrictOfPool(position.pool) === "USDC"))
  )
    return null;
  const checked = edgeFlipDraftInput(draft, position);
  const set = (entry: Partial<Draft>) => setDraft({ ...draft, ...entry });
  const select = (key: "center" | "edge", label: string) => (
    <label>
      {uiText(label)}
      <select
        value={draft[key]}
        disabled={busy || disabled}
        onChange={(event) => set({ [key]: event.target.value as Strategy })}
      >
        {strategies.map((s) => (
          <option key={s} value={s}>
            {uiText(strategyLabels[s])}
          </option>
        ))}
      </select>
    </label>
  );
  const flips = rule?.edgeFlip?.flips ?? 0;
  return (
    <details className="position-automation-options">
      <summary>
        {uiText("Troca de forma na borda")}{" "}
        <span className={`automation-state${on ? " is-on" : ""}`}>
          {on ? uiText(edgeFlipSummary(rule!.edgeFlip!)) : uiText("Desligado")}
        </span>
      </summary>
      <div className="range-follow-control edge-flip-control">
        <div>
          <strong className="automation-title">
            <ArrowsLeftRight size={18} aria-hidden="true" />{" "}
            {uiText("Troca de forma na borda")}
          </strong>
          <small>
            {uiText(
              "Com o preço no meio da faixa, a posição fica numa forma; perto da borda, troca para outra. Volta para a do meio quando o preço entra",
            )}{" "}
            {uiText(EDGE_FLIP_BUFFER)}{" "}
            {uiText(
              "bins além da borda. Cada troca redistribui a faixa inteira numa transação só: mesma faixa, sem swap, paga a taxa de rede. No mínimo",
            )}{" "}
            {uiText(EDGE_FLIP_COOLDOWN_MS / 60_000)}{" "}
            {uiText("min entre trocas; fora da faixa, nada muda.")}
          </small>
          <small>
            {uiText("Agora: preço")} {uiText(edgeDistanceText(position))}
            {position.strategy
              ? uiText(`, forma ${strategyLabels[position.strategy]}`)
              : ""}
            .{" "}
            {!on &&
              uiText(
                "Ao ligar, a posição já vai para a forma que o preço pede, se ainda não estiver nela.",
              )}
          </small>
          {on && rule?.message && (
            <small role="status" title={uiText(rule.message)}>
              {uiText(rule.message)}
              {flips
                ? uiText(` · ${flips} ${flips === 1 ? "troca" : "trocas"}`)
                : ""}
            </small>
          )}
        </div>
        <div className="edge-flip-fields">
          {uiText(select("center", "No meio"))}
          {uiText(select("edge", "Perto da borda"))}
          <label>
            {uiText("Borda (bins)")}
            <input
              type="text"
              inputMode="numeric"
              autoComplete="off"
              placeholder={max >= 1 ? uiText(`1 a ${max}`) : ""}
              value={draft.edgeBins}
              disabled={busy || disabled}
              onChange={(event) => set({ edgeBins: event.target.value })}
            />
          </label>
        </div>
        <div className="range-follow-actions">
          <button
            type="button"
            className="button small save-action"
            aria-busy={busy}
            disabled={busy || disabled || (on && !edited) || "error" in checked}
            onClick={() =>
              "input" in checked &&
              void run("save", () => onSave(checked.input))
            }
          >
            <FloppyDisk size={16} aria-hidden="true" />{" "}
            {acting === "save"
              ? on
                ? uiText("Salvando…")
                : uiText("Ligando…")
              : on
                ? uiText("Salvar")
                : uiText("Ligar")}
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
        {"error" in checked && (edited || !on) && (
          <small className="field-error" role="alert">
            {uiText(checked.error)}
          </small>
        )}
      </div>
    </details>
  );
}
