"use client";
import { CommandFailure, useCommand, type CommandAnswer } from "./use-command";
import { uiText, uiLocale } from "@/lib/i18n";
import { countOf } from "@/lib/plural";
import { FOLLOW_ACTIVE_STATES } from "@/lib/rule-state";
import { useEffect, useState } from "react";
import {
  Crosshair,
  Pause,
  Play,
  SlidersHorizontal,
} from "@phosphor-icons/react";
import type { Position, RangeFollowRule, Strategy } from "@/lib/types";
import { SOL } from "@/lib/tokens";
import { followCeilingText, isDollarWorld } from "./usdc-ui";
import { strategies, strategyLabels } from "@/lib/strategies";
import type { FollowLimits } from "@/lib/types";
import { defaultFollowLimits } from "@/lib/range-follow-budget";
import { followCardSummary } from "@/lib/range-follow-trigger";
import {
  FollowLimitsFields,
  followExpanderError,
} from "./follow-limits-fields";
import { useDrawerEditing } from "./position-drawer";

/** Why this position cannot start following the price, in the owner's words;
 * nothing when it can. With the price in the range the rule starts farming
 * (the position may hold token X); above it, SOL only (the engine's
 * followArmingMode). */
export function followBlockedReason(
  position: Pick<
    Position,
    "activeId" | "minBin" | "maxBin" | "amountX" | "amountY" | "rewards"
  > & { pool: Pick<Position["pool"], "y"> },
) {
  if (position.pool.y.mint !== SOL)
    return "Só funciona em pools cotadas em SOL.";
  if ((position.rewards || []).some((r) => Number(r.amount) > 0))
    return "Há recompensas de farm pendentes: colete antes de ativar.";
  const liquidity =
    Number(position.amountX) > 0 || Number(position.amountY) > 0;
  if (
    position.activeId >= position.minBin &&
    position.activeId <= position.maxBin
  )
    return liquidity ? undefined : "A posição está sem liquidez.";
  if (position.activeId < position.minBin)
    return "O preço está abaixo da faixa: só funciona com o preço na faixa ou acima dela.";
  if (Number(position.amountX) !== 0)
    return "Acima da faixa, só funciona com a posição inteira em SOL.";
  return Number(position.amountY) > 0
    ? undefined
    : "A posição está sem liquidez.";
}

/** Opt-in move guards, summarized next to the limits. */
export function followGuardSummary(limits: FollowLimits) {
  return [
    limits.dwellSeconds ? ` · espera ${limits.dwellSeconds} s` : "",
    limits.maxMovesPerPool24h
      ? ` · até ${limits.maxMovesPerPool24h}/pool em 24 h`
      : "",
    limits.costGateHours
      ? ` · custo ≤ ${String(limits.costGateHours)} h de taxas`
      : "",
    limits.expanderMaxBins
      ? ` · expander até ${limits.expanderMaxBins} bins${limits.expanderAtMax === "stop" ? " e para" : ""}`
      : "",
  ].join("");
}
export function RangeFollowControl({
  position,
  rule,
  busy,
  onChange,
}: {
  position: Position;
  rule?: RangeFollowRule;
  busy: boolean;
  onChange: (
    command: "enable" | "pause",
    strategy: Strategy,
    limits?: FollowLimits,
  ) => CommandAnswer | Promise<CommandAnswer>;
}) {
  const { acting, failure, run } = useCommand();
  const [limits, setLimits] = useState<FollowLimits>(
    rule?.limits || defaultFollowLimits,
  );
  const [editingLimits, setEditingLimits] = useState(false);
  // The card stays mounted (keyed by address): limits changed elsewhere
  // (Serviços, the bot) replace the ones shown here unless the owner is
  // editing them, so "Retomar" never sends back the limits of the mount.
  const limitsKey = JSON.stringify(rule?.limits ?? null);
  useEffect(() => {
    if (!editingLimits)
      setLimits(
        limitsKey === "null"
          ? defaultFollowLimits
          : (JSON.parse(limitsKey) as FollowLimits),
      );
    // Only when the rule's limits change: closing the editor keeps the
    // owner's draft.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [limitsKey]);
  // Only chosen here when the position has no distribution of its own.
  const [strategy, setStrategy] = useState<Strategy>(
    position.strategy || rule?.strategy || "bidask",
  );
  const running = rule && FOLLOW_ACTIVE_STATES.includes(rule.state);
  const quote = isDollarWorld(position, rule) ? "USDC" : "SOL";
  // The range the limits are saved for: the expander's maximum must be
  // above its width (the engine refuses it otherwise).
  const width = position.maxBin - position.minBin + 1;
  // Pending fees are collected by the next move; farm rewards are not.
  const blocked = followBlockedReason(position);
  const eligible = !blocked;
  // The limits editor open, or a draft not sent yet (closing the editor
  // keeps it, and "Próxima ativação" shows it): a row click of the table
  // keeps this drawer.
  useDrawerEditing(
    !running &&
      eligible &&
      (editingLimits ||
        JSON.stringify(limits) !==
          (limitsKey === "null"
            ? JSON.stringify(defaultFollowLimits)
            : limitsKey)),
  );
  if (position.pool.y.mint !== SOL && !rule) return null;
  return (
    <section
      className="range-follow-control"
      aria-label={uiText("Acompanhamento automático da faixa")}
    >
      <div>
        <strong className="automation-title">
          <Crosshair size={18} aria-hidden="true" />{" "}
          {uiText("Acompanhar faixa")}
        </strong>
        {rule && (
          <small title={uiText(rule.message)}>
            {rule.state === "entered"
              ? uiText("Concluído")
              : rule.state === "watching" && rule.inRangeSince
                ? uiText("Na faixa (farmando)")
                : rule.state === "moving"
                  ? uiText("Movendo a faixa")
                  : running
                    ? uiText("Ativo")
                    : uiText("Pausado")}{" "}
            {uiText(
              `· ${countOf(rule.moves, "reposicionamento", "reposicionamentos")} · próximo movimento:`,
            )}{" "}
            {uiText(
              followCardSummary(rule, position.activeId, position.pool.binStep),
            )}{" "}
            {uiText(
              `· depois fica a ${countOf(rule.gap, "bin", "bins")} do preço`,
            )}
          </small>
        )}
        {/* What went wrong with the last move, and when it is tried again:
            a tooltip is out of reach on a phone. */}
        {rule && running && (rule.failures || rule.refusedSends) ? (
          <small className="amber-text" role="status">
            {uiText(rule.message)}
          </small>
        ) : rule && running && rule.monitor ? (
          <small className="amber-text" role="status">
            {uiText(
              rule.monitor === "late"
                ? "Verificação atrasada: o bot não olha esta posição há mais tempo que o normal."
                : "A verificação falhou mais de uma vez; o bot continua tentando.",
            )}
          </small>
        ) : null}
      </div>
      <div className="range-follow-actions">
        {!running && eligible && (
          <button
            className="button small action-violet"
            aria-expanded={editingLimits}
            type="button"
            onClick={() => setEditingLimits(!editingLimits)}
          >
            <SlidersHorizontal size={16} aria-hidden="true" />{" "}
            {uiText("Limites")}
          </button>
        )}
        {!running && eligible && !position.strategy && (
          <label>
            {uiText("Distribuição")}
            <select
              value={strategy}
              disabled={busy}
              onChange={(e) => setStrategy(e.target.value as Strategy)}
            >
              {strategies.map((s) => (
                <option key={s} value={s}>
                  {uiText(strategyLabels[s])}
                </option>
              ))}
            </select>
          </label>
        )}
        <button
          type="button"
          className={`button small ${running ? "action-amber" : "action-violet"}`}
          aria-label={
            running
              ? uiText("Pausar acompanhamento")
              : rule?.state === "entered"
                ? uiText("Entrou na faixa")
                : rule
                  ? uiText("Retomar acompanhamento")
                  : uiText("Ativar acompanhamento")
          }
          disabled={
            busy ||
            (!running &&
              (!eligible ||
                rule?.state === "entered" ||
                !!followExpanderError(limits, width, rule?.limits)))
          }
          title={uiText(rule?.message || blocked)}
          onClick={() =>
            // The position's distribution as it is now (a move or reshape
            // since the mount may have changed it), else the one chosen.
            void run(running ? "pause" : "enable", () =>
              onChange(
                running ? "pause" : "enable",
                position.strategy || strategy,
                limits,
              ),
            )
          }
        >
          {running ? (
            <Pause size={16} aria-hidden="true" />
          ) : (
            <Play size={16} aria-hidden="true" />
          )}
          {acting === "pause"
            ? uiText("Pausando…")
            : acting === "enable"
              ? rule
                ? uiText("Retomando…")
                : uiText("Ligando…")
              : running
                ? uiText("Pausar")
                : rule?.state === "entered"
                  ? uiText("Entrou na faixa")
                  : rule
                    ? uiText("Retomar")
                    : uiText("Ativar")}
        </button>
      </div>
      <CommandFailure text={failure} />
      {editingLimits && !running && eligible && (
        <FollowLimitsFields
          value={limits}
          onChange={setLimits}
          disabled={busy}
          quote={quote}
          width={width}
          grid={!!rule?.grid}
          stored={rule?.limits}
        />
      )}
      {!running && eligible && (
        <small className="follow-limits-summary">
          {uiText("Próxima ativação: até")} {uiText(limits.maxMoves)}{" "}
          {uiText("movimentos ·")} {uiText(String(limits.dailyBudgetSol))}{" "}
          {uiText("SOL/dia ·")} {Math.round(limits.durationMinutes / 60)}
          {uiText("h")}
          {uiText(followCeilingText(limits, quote))}
          {uiText(followGuardSummary(limits))}
        </small>
      )}
      {!running && blocked && rule?.state !== "entered" && (
        <small className="follow-limits-summary follow-blocked" role="note">
          {uiText(blocked)}
        </small>
      )}
      {rule?.state === "paused" && (
        <small className="follow-limits-summary" role="status">
          {uiText(rule.message)}
        </small>
      )}
      {running && rule?.deferredReason && (
        <small className="follow-limits-summary follow-deferred" role="status">
          {uiText(rule.deferredReason)}
        </small>
      )}
      {rule?.limits && running && (
        <small className="follow-limits-summary">
          {uiText("Até")} {uiText(rule.limits.maxMoves)}{" "}
          {uiText("movimentos ·")} {uiText(String(rule.limits.dailyBudgetSol))}{" "}
          {uiText("SOL/dia · até")}{" "}
          {new Date(rule.limitExpiresAt || rule.updatedAt).toLocaleString(
            uiLocale(),
          )}
          {uiText(followCeilingText(rule.limits, quote))}
          {uiText(followGuardSummary(rule.limits))}
        </small>
      )}
    </section>
  );
}
