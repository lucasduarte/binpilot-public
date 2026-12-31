"use client";
import { pollRules, rulesNote } from "@/lib/rules-read";
import { uiText, uiLocale } from "@/lib/i18n";
import { countOf } from "@/lib/plural";
import { realRange } from "@/lib/grid-mirror";
import { terminalFetch } from "@/lib/browser-key";
import { useEffect, useRef, useState } from "react";
import { usePoll, type Poll } from "./shared-poll";
import {
  ArrowSquareOut,
  Clock,
  Crosshair,
  LockKey,
  LockKeyOpen,
  Pause,
  Play,
  ShieldCheck,
  SlidersHorizontal,
  Stack,
  Trash,
  Warning,
} from "@phosphor-icons/react";
import type {
  Position,
  FeesAboveRule,
  Pool,
  PositionExitRule,
  RangeFollowRule,
  ServicesSnapshot,
  ServiceJobStatus,
  FollowLimits,
  Strategy,
} from "@/lib/types";
import {
  activeServiceState,
  followerStatus,
  serviceStatus,
} from "@/lib/service-status";
import {
  closedEditor,
  conflictingFields,
  closeEditor,
  editDraft,
  observeFresh,
  openEditor,
  reloadEditor,
} from "@/lib/draft-editor";
import { vaultNotice } from "@/lib/vault-ui";
import { statusBadgeTone } from "@/lib/operation-view";
import { strategyLabels, strategies } from "@/lib/strategies";
import { defaultFollowLimits } from "@/lib/range-follow-budget";
import { followTriggerSummary } from "@/lib/range-follow-trigger";
import { TokenPair, useRulePool } from "./token-avatar";
import {
  FollowLimitsFields,
  followExpanderError,
} from "./follow-limits-fields";
import { followGuardSummary } from "./range-follow-control";
import { PositionExitControl } from "./position-exit-control";
import { feesInRangeOn } from "@/lib/fees-in-range";
import { tpLadderOn, tpLadderSummary } from "@/lib/tp-ladder";
import { edgeFlipOn, edgeFlipSummary } from "@/lib/edge-flip";
import { panelGridWording } from "./auto-grid-wording";
import { ruleQuote } from "@/lib/quote";
import { followCeilingText } from "./usdc-ui";

const short = (value: string) => `${value.slice(0, 5)}…${value.slice(-5)}`;
const time = (value?: string) =>
  value
    ? new Date(value).toLocaleString(uiLocale())
    : uiText("Ainda não verificado");
async function request<T>(
  path: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const response = await terminalFetch(`/api/terminal/${path}`, {
    method: body ? "POST" : "GET",
    signal,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await response.json();
  if (!response.ok || data.error)
    throw new Error(data.error || "Falha ao consultar serviços.");
  return data;
}

function Identity({
  rule,
  pools,
}: {
  rule: Pick<RangeFollowRule, "pool" | "position" | "mintX" | "mintY">;
  pools: Pool[];
}) {
  const pair = useRulePool(rule, pools);
  return (
    <div className="pool-cell">
      {pair && <TokenPair pool={pair} />}
      <div>
        <h3>{uiText(pair?.name || `Pool ${short(rule.pool)}`)}</h3>
        <small>
          {uiText("Posição")} {short(rule.position)}
        </small>
      </div>
    </div>
  );
}
type RuleKind = "range-follow" | "position-exit";
/** Manual removal with an inline confirmation. Active rules must be paused
 * first; removing never touches the position or its funds. */
function RemoveRule({
  active,
  busy,
  onRemove,
}: {
  active: boolean;
  busy: boolean;
  onRemove: () => Promise<boolean>;
}) {
  const [confirming, setConfirming] = useState(false);
  if (confirming)
    return (
      <div className="rule-remove-confirm" role="group" aria-live="polite">
        <span>{uiText("Remover acompanhamento desta posição?")}</span>
        <small>{uiText("A posição e os fundos não são alterados.")}</small>
        <div className="service-actions">
          <button
            className="button small danger"
            disabled={busy}
            onClick={async () => {
              if (await onRemove()) setConfirming(false);
            }}
          >
            <Trash size={16} />
            {busy ? uiText("Removendo…") : uiText("Remover")}
          </button>
          <button
            className="button small"
            disabled={busy}
            onClick={() => setConfirming(false)}
          >
            {uiText("Cancelar")}
          </button>
        </div>
      </div>
    );
  const reason = active ? "Pause a regra antes de remover." : undefined;
  return (
    <span className="rule-remove" title={uiText(reason)}>
      <button
        className="button small"
        disabled={busy || active}
        aria-label={reason ? uiText(`Remover (${reason})`) : uiText("Remover")}
        onClick={() => setConfirming(true)}
      >
        <Trash size={16} />
        {uiText("Remover")}
      </button>
    </span>
  );
}
/** Some option of the position's fees rule runs: above the range, in the
 * range, the TP em escada or the troca de forma na borda. */
const feesRuleRunning = (rule: FeesAboveRule) =>
  rule.enabled ||
  feesInRangeOn(rule) ||
  tpLadderOn(rule) ||
  edgeFlipOn(rule) ||
  !!rule.saleOperation ||
  !!rule.pendingOperation;

export function ServiceTiming({
  job,
  checkedAt,
}: {
  job: ServiceJobStatus;
  checkedAt?: string;
}) {
  return (
    <div className="service-timing">
      <Clock size={14} aria-hidden="true" />
      <span>
        {uiText("Última verificação:")} {time(job.lastFinishedAt || checkedAt)}
      </span>
      {job.busy && <span>{uiText("Consulta em andamento")}</span>}
      {job.errors > 0 && (
        <span className="amber">
          {uiText(countOf(job.errors, "falha seguida", "falhas seguidas"))}
        </span>
      )}
    </div>
  );
}
export function FollowService({
  rule,
  job,
  pools,
  unlocked,
  authenticated,
  busy,
  onChange,
  onRemove,
  onOperation,
}: {
  rule: RangeFollowRule;
  job: ServiceJobStatus;
  pools: Pool[];
  unlocked: boolean;
  authenticated: boolean;
  busy: boolean;
  onChange: (body: unknown) => Promise<boolean>;
  onRemove: () => Promise<boolean>;
  onOperation: (id: string) => void;
}) {
  // The editor over the rule's limits and preset (draft-editor.ts): closed,
  // it follows the rule as it is now; open, the draft is kept and `stale`
  // says they changed elsewhere (Retomar sends the whole draft, so it waits
  // for "Recarregar" rather than send limits older than the stored ones).
  const [stored, setStored] = useState(() =>
    closedEditor({
      limits: rule.limits || defaultFollowLimits,
      strategy: rule.strategy,
    }),
  );
  const form = observeFresh(stored, {
    limits: rule.limits || defaultFollowLimits,
    strategy: rule.strategy,
  });
  if (form !== stored) setStored(form);
  const { editing } = form;
  const { limits, strategy } = form.draft;
  const conflicts = conflictingFields(form, ["limits", "strategy"]);
  const setLimits = (next: FollowLimits) =>
    setStored((state) => editDraft(state, { ...state.draft, limits: next }));
  const setStrategy = (next: Strategy) =>
    setStored((state) => editDraft(state, { ...state.draft, strategy: next }));
  const running = activeServiceState(rule.state);
  const quote = ruleQuote(rule);
  const badge = followerStatus(rule, job, unlocked);
  const completed = rule.state === "entered" || rule.state === "stopped";
  const operation = rule.pendingOperation || rule.openingOperation;
  async function change(command: "enable" | "pause") {
    // Pausar never carries the draft: the engine's pause ignores limits and
    // strategy, and the editor may be open on settings that are stale.
    const body =
      command === "pause"
        ? {
            command,
            pool: rule.pool,
            position: rule.position,
            strategy: rule.strategy,
            limits: rule.limits,
            priorityFeeLamports: rule.priorityFeeLamports,
          }
        : {
            command,
            pool: rule.pool,
            position: rule.position,
            strategy: editing ? strategy : rule.strategy,
            limits: editing ? limits : rule.limits,
            priorityFeeLamports: rule.priorityFeeLamports,
          };
    if ((await onChange(body)) && command === "enable") setStored(closeEditor);
  }
  return (
    <article className="panel service-card">
      <div className="section-heading">
        <Identity rule={rule} pools={pools} />
        <span className={`badge ${statusBadgeTone(badge.tone)}`}>
          {uiText(badge.label)}
        </span>
      </div>
      <p className="service-rule-summary">
        <Crosshair size={18} aria-hidden="true" /> {uiText("Move com")}{" "}
        {uiText(followTriggerSummary(rule))}{" "}
        {uiText(`· fica a ${countOf(rule.gap, "bin", "bins")} do preço ·`)}{" "}
        {uiText(strategyLabels[rule.strategy])} ·{" "}
        {uiText(countOf(rule.moves, "reposicionamento", "reposicionamentos"))}
      </p>
      <ServiceTiming job={job} />
      <p className="service-message" role="status">
        {uiText(panelGridWording(rule.message))}
      </p>
      <div className="service-actions">
        {running && (
          <button
            className="button small action-amber"
            disabled={!authenticated || busy}
            onClick={() => void change("pause")}
          >
            <Pause size={16} />
            {uiText("Pausar")}
          </button>
        )}
        {!completed && (!running || !job.attached) && (
          <button
            className="button small action-violet"
            disabled={
              !unlocked ||
              busy ||
              (editing && form.stale) ||
              (editing &&
                !!followExpanderError(limits, rule.width, rule.limits))
            }
            onClick={() => void change("enable")}
          >
            <Play size={16} />
            {busy ? uiText("Aguarde…") : uiText("Retomar")}
          </button>
        )}
        {!running && !completed && (
          <button
            className="button small"
            disabled={!unlocked || busy}
            aria-expanded={editing}
            onClick={() => {
              setStored((state) =>
                state.editing
                  ? closeEditor(state)
                  : openEditor({
                      limits: rule.limits || defaultFollowLimits,
                      strategy: rule.strategy,
                    }),
              );
            }}
          >
            <SlidersHorizontal size={16} />
            {uiText("Limites e preset")}
          </button>
        )}
        {operation && (
          <button
            className="button small"
            onClick={() => onOperation(operation)}
          >
            <ArrowSquareOut size={16} />
            {uiText("Ver operação")}
          </button>
        )}
        <RemoveRule
          active={running}
          busy={!authenticated || busy}
          onRemove={onRemove}
        />
      </div>
      {editing && (
        <div className="service-editor">
          {form.stale && (
            <p role="alert">
              {conflicts.length
                ? uiText(
                    `Você e outra origem mudaram: ${conflicts.map((key) => (key === "limits" ? "Limites" : "Distribuição")).join(", ")}. Recarregar descarta o seu valor. `,
                  )
                : uiText(
                    "Os limites ou o preset mudaram desde que você abriu o editor. ",
                  )}
              <button
                type="button"
                className="button small"
                onClick={() => setStored(reloadEditor)}
              >
                {uiText("Recarregar")}
              </button>
            </p>
          )}
          <label className="field-label">
            {uiText("Distribuição")}
            <select
              disabled={busy}
              value={strategy}
              onChange={(e) => setStrategy(e.target.value as Strategy)}
            >
              {strategies.map((s) => (
                <option value={s} key={s}>
                  {uiText(strategyLabels[s])}
                </option>
              ))}
            </select>
          </label>
          <FollowLimitsFields
            value={limits}
            onChange={setLimits}
            disabled={busy}
            quote={quote}
            width={rule.width}
            grid={!!rule.grid}
            stored={rule.limits}
          />
          <p>{uiText("Os limites serão aplicados ao clicar em Retomar.")}</p>
        </div>
      )}
      <details className="review-details">
        <summary>{uiText("Limites e faixa")}</summary>
        <p>
          {uiText("Bins")} {uiText(realRange(rule, rule).minBin)} {uiText("a")}{" "}
          {uiText(realRange(rule, rule).maxBin)} · {rule.width}{" "}
          {uiText(
            "bins. Na faixa, farma e volta a acompanhar quando o preço sair por cima.",
          )}
        </p>
        {rule.limits && rule.grid && (
          <p>
            {uiText("Auto Grid · sem prazo e sem limite de movimentos ·")}{" "}
            {uiText(rule.limits.dailyBudgetSol)} {uiText("SOL/dia")}
          </p>
        )}
        {rule.limits && !rule.grid && (
          <p>
            {uiText("Até")} {uiText(rule.limits.maxMoves)}{" "}
            {uiText("movimentos ·")} {uiText(rule.limits.dailyBudgetSol)}{" "}
            {uiText("SOL/dia · vence")} {time(rule.limitExpiresAt)}
            {uiText(followCeilingText(rule.limits, quote))}
            {uiText(followGuardSummary(rule.limits))}
          </p>
        )}
      </details>
    </article>
  );
}

/** Engine badge: a fresh supervisor heartbeat and a snapshot read that
 * did not fail. A failed command (its message stays on screen until the
 * next one) says nothing about the engine. */
export function engineOnline(
  data: ServicesSnapshot | undefined,
  readError: string | undefined,
  now = Date.now(),
) {
  return (
    !!data?.server.running &&
    !!data.server.heartbeatAt &&
    now - Date.parse(data.server.heartbeatAt) < 30000 &&
    !data.server.error &&
    !readError
  );
}

export function ServicesPanel({
  services,
  wallet,
  pools,
  positions = [],
  hidden,
  onUnlock,
  onOperation,
  onAudit,
}: {
  /** Shared services snapshot (the Terminal's 5 s poll). */
  services: Poll<ServicesSnapshot>;
  wallet?: string;
  pools: Pool[];
  /** The open positions: a TP/SL by level is typed against the token's
   * value at the position's bin. */
  positions?: Position[];
  hidden: boolean;
  onUnlock: () => void;
  onOperation: (id: string) => void;
  onAudit: () => void;
}) {
  const snapshot = usePoll(services);
  const data = snapshot.data;
  const [commandError, setCommandError] = useState("");
  const error = commandError || snapshot.error || "";
  const [busy, setBusy] = useState<string>();
  const [filter, setFilter] = useState("active");
  const epoch = useRef(0);
  const mutation = useRef(false);
  useEffect(() => {
    epoch.current++;
    setBusy(undefined);
    setCommandError("");
    return () => {
      epoch.current++;
    };
  }, [wallet]);
  async function command(id: string, path: string, body: unknown) {
    if (mutation.current) return false;
    const version = epoch.current;
    mutation.current = true;
    setBusy(id);
    setCommandError("");
    try {
      // Reads that answer while the command runs are dropped; a fresh one
      // follows it.
      await services.mutate(() => request(path, body));
      return version === epoch.current;
    } catch (e) {
      if (version === epoch.current)
        setCommandError(
          e instanceof Error
            ? e.message
            : "Não foi possível alterar o serviço.",
        );
      return false;
    } finally {
      mutation.current = false;
      if (version === epoch.current) setBusy(undefined);
    }
  }
  const remove = (rule: { id: string; position: string }, kind: RuleKind) =>
    command(rule.id, "automation-rules", {
      command: "remove",
      kind,
      position: rule.position,
    });
  const ended = [
    ...(data?.endedFollowers || []).map(({ rule }) => ({
      kind: "range-follow" as const,
      rule: rule as RangeFollowRule | PositionExitRule,
    })),
    ...(data?.endedExits || []).map(({ rule }) => ({
      kind: "position-exit" as const,
      rule: rule as RangeFollowRule | PositionExitRule,
    })),
  ].sort((a, b) => (b.rule.endedAt || "").localeCompare(a.rule.endedAt || ""));
  const items = [...(data?.followers || []), ...(data?.exits || [])];
  const waiting = (rule: FeesAboveRule) => {
    const last = data?.feesHealth?.reads[rule.position];
    return (
      rule.ladder?.review ||
      (data?.automationPause?.active
        ? "Pausa global"
        : data?.feesHealth?.reason) ||
      (rule.keepListUnreadable
        ? "Lista de tokens indisponível"
        : !last
          ? "Aguardando leitura"
          : Date.now() - Date.parse(last) > 90000
            ? "Leitura atrasada"
            : undefined)
    );
  };
  const runningFees = (data?.feesAbove ?? []).filter(
    (r) => feesRuleRunning(r) && !r.endedAt,
  );
  const active =
    runningFees.filter((r) => !waiting(r)).length +
    items.filter(
      ({ rule, job }) =>
        activeServiceState(rule.state) && job.attached && data?.vaultUnlocked,
    ).length;
  const paused =
    runningFees.filter((r) => waiting(r)).length +
    items.filter(
      ({ rule, job }) =>
        rule.state === "paused" ||
        (activeServiceState(rule.state) &&
          (!job.attached || !data?.vaultUnlocked)),
    ).length;
  const visible = (state: string) =>
    filter === "all" ||
    (filter === "active"
      ? activeServiceState(state) || state === "paused"
      : ["completed", "entered", "disabled", "stopped"].includes(state));
  // Without a session the page's own notice (page-head.tsx) already says
  // it, with its button: this one only tells what that one cannot (the
  // engine closed under a session, or open for another wallet).
  const notice =
    data?.authenticated &&
    vaultNotice({
      engine: data.engineVault,
      session: true,
      sessionUnlocked: data.vaultUnlocked,
    });
  return (
    <section
      className="services-panel"
      aria-label={uiText("Serviços em background")}
    >
      <div className="panel services-status">
        <div>
          <Stack size={20} className="section-icon" aria-hidden="true" />
          <strong>{uiText("Automações")}</strong>
        </div>
        <div className="service-timing">
          <span>
            {data ? (
              <>
                {uiText(active)} {uiText("monitorando ·")} {uiText(paused)}{" "}
                {uiText("aguardando ou pausados")}
              </>
            ) : snapshot.error ? (
              uiText("Não consegui ler as automações")
            ) : (
              uiText("Lendo as automações…")
            )}
            {uiText(
              rulesNote(pollRules(snapshot), snapshot.checkedAt ?? 0)
                .map((note) => ` · ${note}`)
                .join(""),
            )}
          </span>
        </div>
        <div className="service-actions">
          <button className="button small" onClick={onAudit}>
            <Clock size={16} />
            {uiText("Ver logs")}
          </button>
        </div>
        <details className="review-details">
          <summary>{uiText("Inicialização e segurança")}</summary>
          <p>
            {uiText("Iniciado em")} {time(data?.server.startedAt)}
            {uiText(". Última leitura do supervisor:")}{" "}
            {time(data?.server.heartbeatAt)}.
          </p>
          <p>
            {uiText(
              "Pausar impede novas execuções. Uma transação já enviada ainda pode confirmar na rede.",
            )}
          </p>
        </details>
      </div>
      {(error || data?.server.error) && (
        <div className="error-banner" role="alert">
          <Warning size={18} />
          {uiText(error || data?.server.error)}
        </div>
      )}
      {notice && (
        <div className={`notice ${notice.tone === "warn" ? "amber" : ""}`}>
          {notice.tone === "warn" ? (
            <LockKey size={20} />
          ) : (
            <LockKeyOpen size={20} />
          )}
          <span>{uiText(notice.text)}</span>
          <button onClick={onUnlock}>{uiText(notice.action)}</button>
        </div>
      )}
      {data?.authenticated && (
        <>
          <div
            className="segmented service-filter"
            role="group"
            aria-label={uiText("Filtrar serviços")}
          >
            {[
              ["active", "Ativos e pausados"],
              ["done", "Concluídos e desativados"],
              ["all", "Todos"],
            ].map(([id, label]) => (
              <button
                key={id}
                aria-pressed={filter === id}
                className={filter === id ? "active" : ""}
                onClick={() => setFilter(id)}
              >
                {uiText(label)}
              </button>
            ))}
          </div>
          <h2 className="heading-with-icon">
            <Crosshair size={20} className="section-icon" aria-hidden="true" />
            {uiText("Acompanhar faixa")}
          </h2>
          <div className="services-list">
            {data.followers
              .filter(({ rule }) => visible(rule.state))
              .map(({ rule, job }) => (
                <FollowService
                  key={rule.id}
                  rule={rule}
                  job={job}
                  pools={pools}
                  unlocked={data.vaultUnlocked}
                  authenticated={data.authenticated}
                  busy={!!busy}
                  onChange={(body) => command(rule.id, "range-follow", body)}
                  onRemove={() => remove(rule, "range-follow")}
                  onOperation={onOperation}
                />
              ))}
            {!data.followers.some(({ rule }) => visible(rule.state)) && (
              <p className="service-empty">
                {uiText("Nenhum acompanhamento.")}
              </p>
            )}
          </div>
          <h2 className="heading-with-icon">
            <ShieldCheck
              size={20}
              className="section-icon"
              aria-hidden="true"
            />
            {uiText("Take profit e stop loss")}
          </h2>
          <div className="services-list">
            {data.exits
              .filter(({ rule }) => visible(rule.state))
              .map(({ rule, job }) => {
                const badge = serviceStatus(
                  rule.state,
                  job,
                  data.vaultUnlocked,
                );
                const view =
                  !job.attached && activeServiceState(rule.state)
                    ? { ...rule, state: "paused" as const }
                    : rule;
                return (
                  <article className="panel service-card" key={rule.id}>
                    <div className="section-heading">
                      <Identity rule={rule} pools={pools} />
                      <span className={`badge ${statusBadgeTone(badge.tone)}`}>
                        {uiText(badge.label)}
                      </span>
                    </div>
                    <ServiceTiming job={job} checkedAt={rule.lastCheckedAt} />
                    <PositionExitControl
                      rule={view}
                      levelPosition={positions.find(
                        (p) => p.address === rule.position,
                      )}
                      busy={!!busy}
                      hidden={hidden}
                      onCommand={(action, config) =>
                        command(rule.id, "position-exit", {
                          command: action,
                          pool: rule.pool,
                          position: rule.position,
                          config,
                        })
                      }
                      onOpenOperation={onOperation}
                    />
                    <div className="service-actions">
                      <RemoveRule
                        active={activeServiceState(rule.state)}
                        busy={!data.authenticated || !!busy}
                        onRemove={() => remove(rule, "position-exit")}
                      />
                    </div>
                  </article>
                );
              })}
            {!data.exits.some(({ rule }) => visible(rule.state)) && (
              <p className="service-empty">{uiText("Nenhum TP/SL.")}</p>
            )}
          </div>
          <h2 className="heading-with-icon">
            <Stack size={20} className="section-icon" aria-hidden="true" />
            {uiText("Taxas, TP em escada e troca de forma")}
          </h2>
          <div className="services-list">
            {(data.feesAbove || [])
              .filter((rule) =>
                visible(
                  feesRuleRunning(rule) && !rule.endedAt
                    ? "watching"
                    : "disabled",
                ),
              )
              .map((rule) => (
                <article className="panel service-card" key={rule.id}>
                  <div className="section-heading">
                    <Identity rule={rule} pools={pools} />
                    <span
                      className={`badge ${
                        rule.endedAt || !feesRuleRunning(rule)
                          ? "warn"
                          : rule.state === "watching" && !waiting(rule)
                            ? "info"
                            : "warn"
                      }`}
                    >
                      {rule.endedAt
                        ? uiText("Encerrada")
                        : !feesRuleRunning(rule)
                          ? uiText("Desligada")
                          : rule.state === "collecting"
                            ? rule.collecting?.ladderStep !== undefined
                              ? uiText("Retirando")
                              : uiText("Coletando")
                            : rule.state === "selling"
                              ? uiText("Vendendo")
                              : rule.state === "reshaping"
                                ? uiText("Trocando forma")
                                : waiting(rule)
                                  ? uiText("Aguardando")
                                  : uiText("Ligada")}
                    </span>
                  </div>
                  <p>{uiText(rule.message)}</p>
                  {tpLadderOn(rule) && (
                    <p>
                      {uiText("TP em escada ·")}{" "}
                      {uiText(tpLadderSummary(rule.ladder!))}
                    </p>
                  )}
                  {rule.ladder?.steps.map(
                    (step, i) =>
                      step.decision && (
                        <details key={step.operation ?? i}>
                          <summary>
                            {uiText("Degrau")} {uiText(i + 1)} ·{" "}
                            {step.partialAt
                              ? uiText("Retirada parcial")
                              : step.doneAt
                                ? uiText("Retirada confirmada")
                                : uiText("Decisão registrada")}
                            {step.sale &&
                              uiText(
                                " · " +
                                  {
                                    pending: "Venda pendente",
                                    completed: "Venda concluída",
                                    retained: "Sem venda integral",
                                  }[step.sale.state],
                              )}
                          </summary>
                          <small>
                            {time(step.decision.at)} {uiText("· Bin")}{" "}
                            {uiText(step.decision.bin)} {uiText("· Slot")}{" "}
                            {uiText(step.decision.slot ?? "—")} ·{" "}
                            {uiText(step.decision.removeBps / 100)}
                            {uiText("% da liquidez ·")}
                            {step.operation && (
                              <button
                                type="button"
                                className="button small"
                                title={uiText(step.operation)}
                                onClick={() => onOperation(step.operation!)}
                              >
                                <ArrowSquareOut size={14} />{" "}
                                {uiText("Retirada")} {short(step.operation)}
                              </button>
                            )}
                          </small>
                          {step.withdrawal && (
                            <p>
                              {uiText(step.withdrawal.blocks.length)}/
                              {step.withdrawal.total}{" "}
                              {uiText("blocos confirmados")}
                            </p>
                          )}
                          {step.withdrawal?.blocks.map((b) => (
                            <p key={b.index}>
                              {uiText("Bloco")} {uiText(b.index + 1)}{" "}
                              {uiText("· Slot")} {uiText(b.slot ?? "—")}{" "}
                              {uiText("· Δ SOL da carteira")}{" "}
                              {uiText(b.solDelta ?? "—")}{" "}
                              {b.tokens?.map((t) => (
                                <span key={t.mint}>
                                  {" "}
                                  · {short(t.mint)} {uiText(t.delta)}{" "}
                                  {uiText("(unidades mínimas)")}
                                </span>
                              ))}
                            </p>
                          ))}
                          {step.sale?.id && (
                            <button
                              type="button"
                              className="button small"
                              title={step.sale.id}
                              onClick={() => onOperation(step.sale!.id!)}
                            >
                              <ArrowSquareOut size={14} /> {uiText("Venda")}{" "}
                              {short(step.sale.id)}
                            </button>
                          )}
                        </details>
                      ),
                  )}
                  {edgeFlipOn(rule) && (
                    <p>
                      {uiText("Troca de forma ·")}{" "}
                      {uiText(edgeFlipSummary(rule.edgeFlip!))}
                    </p>
                  )}
                  {feesRuleRunning(rule) && !rule.endedAt && (
                    <small>
                      {waiting(rule) && waiting(rule) !== rule.message
                        ? uiText(waiting(rule) + " · ")
                        : null}
                      {data.feesHealth?.reads[rule.position] &&
                        uiText(
                          "Leitura " +
                            time(data.feesHealth.reads[rule.position]),
                        )}
                      {(rule.ladder?.retryAt || rule.retryAt) &&
                        uiText(
                          " · Nova tentativa " +
                            time((rule.ladder?.retryAt || rule.retryAt)!),
                        )}
                      {(rule.saleOperation || rule.pendingOperation) && (
                        <button
                          className="button small"
                          type="button"
                          onClick={() =>
                            onOperation(
                              (rule.saleOperation || rule.pendingOperation)!,
                            )
                          }
                        >
                          <ArrowSquareOut size={14} />{" "}
                          {uiText("Ver operação em andamento")}
                        </button>
                      )}
                    </small>
                  )}
                  {feesInRangeOn(rule) && (
                    <p>
                      {uiText("Por cima:")}{" "}
                      {rule.enabled ? uiText("ligado") : uiText("desligado")}{" "}
                      {uiText("· Na faixa: a partir de")}{" "}
                      {uiText(rule.inRange!.minSol)} {uiText("SOL")}
                    </p>
                  )}
                  <div className="service-timing">
                    <span>
                      {uiText("Última ação:")}{" "}
                      {rule.last
                        ? uiText(`${time(rule.last.at)} · ${rule.last.text}`)
                        : uiText("nenhuma ainda")}
                    </span>
                  </div>
                </article>
              ))}
            {!(data.feesAbove || []).some((rule) =>
              visible(
                feesRuleRunning(rule) && !rule.endedAt
                  ? "watching"
                  : "disabled",
              ),
            ) && (
              <p className="service-empty">
                {uiText("Nenhuma. Liga pelo bot, no card da posição.")}
              </p>
            )}
          </div>
          {ended.length > 0 && (
            <details className="review-details services-ended">
              <summary>
                {uiText("Encerradas (")}
                {uiText(ended.length)})
              </summary>
              <p>{uiText("Apagadas após 7 dias.")}</p>
              <ul className="services-ended-list">
                {ended.map(({ kind, rule }) => (
                  <li key={`${kind}:${rule.id}`}>
                    <Identity rule={rule} pools={pools} />
                    <span className="services-ended-meta">
                      {kind === "range-follow"
                        ? uiText("Acompanhar faixa")
                        : uiText("TP/SL")}
                      <small>
                        {uiText("Encerrada em")} {time(rule.endedAt)}
                      </small>
                    </span>
                    <RemoveRule
                      active={false}
                      busy={!data.authenticated || !!busy}
                      onRemove={() => remove(rule, kind)}
                    />
                  </li>
                ))}
              </ul>
              <div className="service-actions">
                <button
                  className="button small"
                  disabled={!data.authenticated || !!busy}
                  onClick={() =>
                    void command("clear-ended", "automation-rules", {
                      command: "clear-ended",
                    })
                  }
                >
                  <Trash size={16} />
                  {uiText("Limpar")}
                </button>
              </div>
            </details>
          )}
        </>
      )}
    </section>
  );
}
