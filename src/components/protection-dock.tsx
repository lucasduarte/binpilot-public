"use client";
import { exitMonitor } from "@/lib/rules-read";
import { uiText } from "@/lib/i18n";
import { EXIT_ACTIVE_STATES } from "@/lib/rule-state";
import { useCallback, useEffect, useState } from "react";
import {
  CaretDown,
  CaretUp,
  ShieldCheck,
  WarningCircle,
  X,
} from "@phosphor-icons/react";
import { useExclusivePanel } from "./floating-monitors";
import { statusBadgeTone } from "@/lib/operation-view";
import {
  exitDistanceMeasure,
  exitDistances,
  exitDistanceMessage,
} from "@/lib/exit-distance";
import { cardNumber } from "@/lib/card-format";
import {
  valueScaleLabel,
  valueScaleText,
  type ValueScale,
} from "@/lib/market-cap-scale";
import { serviceStatus } from "@/lib/service-status";
import { rulePnlPercent } from "@/lib/position-pnl-display";
import type { Pool, Position, ServicesSnapshot } from "@/lib/types";
import { RulePairLabel } from "./token-avatar";
import { usePoll, type Poll } from "./shared-poll";

/** "MC $2M": a level of the token's price as it was saved. */
const levelTargetText = (value: number | undefined, scale: ValueScale = "mc") =>
  `${valueScaleLabel(scale)} ${valueScaleText(value, scale)}`;

export function ProtectionDock({
  services,
  wallet,
  pools,
  positions = [],
  hidden = false,
  onManage,
}: {
  /** Shared services snapshot (the Terminal's 5 s poll). */
  services: Poll<ServicesSnapshot>;
  wallet: string;
  pools: Pool[];
  positions?: Position[];
  hidden?: boolean;
  onManage: () => void;
}) {
  const snapshot = usePoll(services);
  const [minimized, setMinimized] = useState(true);
  useEffect(() => {
    try {
      // Compact by default; the dock stays open only when the user asked.
      setMinimized(
        localStorage.getItem(`binpilot-community:protection-dock:${wallet}`) !==
          "expanded",
      );
    } catch {
      /* preference is optional */
    }
  }, [wallet]);
  const collapse = useCallback(() => setMinimized(true), []);
  useExclusivePanel("protection", !minimized, collapse);
  function toggle() {
    const next = !minimized;
    setMinimized(next);
    try {
      localStorage.setItem(
        `binpilot-community:protection-dock:${wallet}`,
        next ? "minimized" : "expanded",
      );
    } catch {
      /* keep current preference in memory */
    }
  }
  return (
    <ProtectionDockView
      wallet={wallet}
      pools={pools}
      positions={positions}
      hidden={hidden}
      onManage={onManage}
      data={snapshot.data}
      error={!!snapshot.error}
      minimized={minimized}
      now={snapshot.checkedAt ?? 0}
      onToggle={toggle}
    />
  );
}
export function ProtectionDockView({
  wallet,
  pools,
  positions = [],
  hidden = false,
  onManage,
  data,
  error,
  minimized,
  now,
  onToggle,
}: {
  wallet: string;
  pools: Pool[];
  positions?: Position[];
  hidden?: boolean;
  onManage: () => void;
  data?: ServicesSnapshot;
  error: boolean;
  minimized: boolean;
  now: number;
  onToggle: () => void;
}) {
  const rules =
    data?.exits.filter(
      ({ rule }) =>
        rule.wallet === wallet &&
        !rule.endedAt &&
        !["completed", "disabled"].includes(rule.state),
    ) || [];
  const active = rules.filter(
    ({ rule, job }) =>
      EXIT_ACTIVE_STATES.includes(rule.state) &&
      job.attached &&
      data?.vaultUnlocked,
  ).length;
  const waiting = rules.filter(
    ({ rule, job }) =>
      rule.state === "watching" &&
      job.attached &&
      data?.vaultUnlocked &&
      !exitDistances(rule, now).fresh,
  ).length;
  // A sale under way comes first, then a check that is late or keeps
  // failing (one error in a row is no news): the closed pill says it too.
  const leaving = rules.filter(({ rule }) => rule.state === "exiting").length;
  const late = rules.filter(
    ({ rule, job }) =>
      EXIT_ACTIVE_STATES.includes(rule.state) &&
      job.attached &&
      data?.vaultUnlocked &&
      exitMonitor(rule, job, now),
  ).length;
  const summary = error
    ? "Sem conexão"
    : data
      ? data.authenticated
        ? leaving
          ? `${leaving} saindo agora`
          : late
            ? `${late} com verificação atrasada`
            : `${active - waiting} ativos${waiting ? ` · ${waiting} aguardando PnL` : ""}`
        : "Conectar carteira"
      : "Carregando…";
  return (
    <section
      className={`protection-dock monitor-tray${minimized ? "" : " is-open"}${error || (data?.authenticated && (leaving || late)) ? " is-warning" : ""}${minimized && !error && !!data?.authenticated && rules.length === 0 ? " is-idle" : ""}`}
      aria-label={uiText("TP e SL em acompanhamento")}
    >
      <button
        type="button"
        className="monitor-pill"
        onClick={onToggle}
        aria-label={uiText(
          `${minimized ? "Expandir" : "Minimizar"} TP/SL · ${summary}`,
        )}
        aria-expanded={!minimized}
        aria-controls={minimized ? undefined : "protection-dock-panel"}
      >
        <ShieldCheck size={16} aria-hidden="true" />
        {minimized && rules.length > 0 && (
          <b className="monitor-pill-count" aria-hidden="true">
            {rules.length}
          </b>
        )}
        <span className="monitor-pill-text">
          <strong>{uiText("TP / SL")}</strong>
          <small>{uiText(summary)}</small>
        </span>
        {minimized ? (
          <CaretUp size={14} aria-hidden="true" />
        ) : (
          <CaretDown size={14} aria-hidden="true" />
        )}
      </button>
      {!minimized && (
        <div
          className="monitor-panel protection-dock-body"
          id="protection-dock-panel"
          role="region"
          aria-label={uiText("Proteções TP/SL")}
        >
          <header className="monitor-panel-head">
            <strong>{uiText("Take profit e stop loss")}</strong>
            <span className="count">{uiText(rules.length)}</span>
            <button
              type="button"
              className="icon-button"
              aria-label={uiText("Recolher TP/SL")}
              onClick={onToggle}
            >
              <X size={16} />
            </button>
          </header>
          <div className="monitor-panel-body">
            {error && (
              <p className="amber" role="status">
                <WarningCircle size={15} />{" "}
                {uiText("Sem conexão · estado pode estar desatualizado.")}
              </p>
            )}
            {data?.authenticated && !data.vaultUnlocked && (
              <p className="amber">
                {uiText("Cofre bloqueado · execução automática indisponível.")}
              </p>
            )}
            {!rules.length && (
              <p className="muted">
                {data
                  ? data.authenticated
                    ? uiText("Sem TP/SL.")
                    : uiText("Carteira não conectada.")
                  : uiText("Consultando…")}
              </p>
            )}
            {rules.map(({ rule, job }) => {
              const distance = exitDistances(rule, now);
              const position = positions.find(
                (p) =>
                  p.address === rule.position && p.pool.address === rule.pool,
              );
              const quotedAt = Date.parse(position?.valuation?.updatedAt || "");
              const current =
                !error &&
                position &&
                quotedAt <= now &&
                now - quotedAt <= 90_000
                  ? rulePnlPercent(position, rule.config.unit)
                  : undefined;
              const pnl =
                !error && distance.pnl !== undefined
                  ? { percent: distance.pnl, unit: rule.config.unit }
                  : current;
              const service = serviceStatus(
                rule.state,
                job,
                !!data?.vaultUnlocked,
                now,
              );
              const status =
                rule.state === "watching" &&
                !distance.fresh &&
                service.tone === "green"
                  ? { label: "Aguardando PnL", tone: "amber" }
                  : service;
              return (
                <article key={rule.id}>
                  <div className="protection-identity">
                    <RulePairLabel rule={rule} pools={pools} />
                    <span className={`badge ${statusBadgeTone(status.tone)}`}>
                      {uiText(status.label)}
                    </span>
                  </div>
                  <div className="protection-targets">
                    {rule.config.takeProfitPercent !== undefined && (
                      <span className="positive">
                        {uiText("TP +")}
                        {uiText(cardNumber(rule.config.takeProfitPercent))}%
                        <small>
                          {hidden
                            ? "••••"
                            : !error && distance.takeProfit !== undefined
                              ? uiText(
                                  `Faltam ${cardNumber(distance.takeProfit)}%`,
                                )
                              : uiText("Aguardando leitura")}
                        </small>
                      </span>
                    )}
                    {rule.config.stopLossPercent !== undefined && (
                      <span className="negative">
                        {uiText("SL −")}
                        {uiText(cardNumber(rule.config.stopLossPercent))}%
                        <small>
                          {hidden
                            ? "••••"
                            : !error && distance.stopLoss !== undefined
                              ? uiText(
                                  `Distância ${cardNumber(distance.stopLoss)}%`,
                                )
                              : uiText("Aguardando leitura")}
                        </small>
                      </span>
                    )}
                    {rule.config.levels?.takeProfitBin !== undefined && (
                      <span className="positive">
                        {uiText(
                          `TP ${levelTargetText(
                            rule.config.levels.takeProfitValue,
                            rule.config.levels.scale,
                          )}`,
                        )}
                        <small>{uiText("Por nível de preço")}</small>
                      </span>
                    )}
                    {rule.config.levels?.stopLossBin !== undefined && (
                      <span className="negative">
                        {uiText(
                          `SL ${levelTargetText(
                            rule.config.levels.stopLossValue,
                            rule.config.levels.scale,
                          )}`,
                        )}
                        <small>{uiText("Por nível de preço")}</small>
                      </span>
                    )}
                    {rule.config.trailing && (
                      <span>
                        {uiText("Trailing +")}
                        {uiText(
                          cardNumber(rule.config.trailing.activationPercent),
                        )}
                        %
                        <small>
                          {uiText("Devolve")}{" "}
                          {uiText(
                            cardNumber(rule.config.trailing.givebackPercent),
                          )}
                          {uiText("% do pico")}
                        </small>
                      </span>
                    )}
                    {rule.config.outOfRange && (
                      <span>
                        {uiText("Fora da faixa")}
                        <small>
                          {uiText(rule.config.outOfRange.minutes)}{" "}
                          {uiText("min")}
                          {rule.config.outOfRange.downsideOnly
                            ? uiText(" · só abaixo")
                            : ""}
                        </small>
                      </span>
                    )}
                    {rule.config.maxAgeHours !== undefined && (
                      <span>
                        {uiText("Idade máx.")}
                        <small>
                          {uiText(cardNumber(rule.config.maxAgeHours))}{" "}
                          {uiText("h")}
                        </small>
                      </span>
                    )}
                    {rule.config.feeDecay && (
                      <span>
                        {uiText("Taxas esfriando")}
                        <small>
                          {uiText("abaixo de")}{" "}
                          {uiText(
                            cardNumber(rule.config.feeDecay.fractionPercent),
                          )}
                          %
                        </small>
                      </span>
                    )}
                  </div>
                  <small className="muted" style={{ display: "block" }}>
                    {uiText("PnL em")}{" "}
                    {(pnl?.unit || rule.config.unit).toUpperCase()}
                    {distance.pnl !== undefined && exitDistanceMeasure(rule)
                      ? uiText(` ${exitDistanceMeasure(rule)}`)
                      : ""}{" "}
                    ·{" "}
                    <strong
                      className={
                        hidden || !pnl
                          ? ""
                          : pnl.percent < 0
                            ? "negative"
                            : "positive"
                      }
                    >
                      {hidden
                        ? "••••"
                        : pnl
                          ? uiText(
                              `${pnl.percent > 0 ? "+" : ""}${cardNumber(pnl.percent)}%`,
                            )
                          : uiText("% indisponível")}
                    </strong>
                    {!hidden &&
                      pnl &&
                      distance.pnl === undefined &&
                      uiText(" · dashboard")}
                  </small>
                  {!hidden && pnl && pnl.unit !== rule.config.unit && (
                    <small className="amber" style={{ display: "block" }}>
                      {uiText("Referência em")} {pnl.unit.toUpperCase()}{" "}
                      {uiText("· o gatilho usa")}{" "}
                      {rule.config.unit.toUpperCase()}
                    </small>
                  )}
                  {!error && !distance.fresh && (
                    <small className="muted" style={{ display: "block" }}>
                      {uiText(exitDistanceMessage(rule, now))}
                    </small>
                  )}
                </article>
              );
            })}
          </div>
          <footer className="monitor-panel-foot">
            <button className="button small full" onClick={onManage}>
              {uiText("Gerenciar proteções")}
            </button>
          </footer>
        </div>
      )}
    </section>
  );
}
