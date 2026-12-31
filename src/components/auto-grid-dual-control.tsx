"use client";
import { currentLanguage, uiText } from "@/lib/i18n";
import { countOf } from "@/lib/plural";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  ArrowsClockwise,
  FloppyDisk,
  GridFour,
  Pause,
  Play,
  Stop,
  X,
} from "@phosphor-icons/react";
import {
  dualAutoRebalanceOf,
  dualAutoRebalanceText,
} from "@/lib/auto-grid-dual-auto-rebalance";
import {
  dualDailyBudgetProblem,
  dualShapeProblem,
  dualShapeText,
  dualSettingsProblem,
  dualSideBins,
  type DualShape,
} from "@/lib/auto-grid-dual-policy";
import type {
  DualRebalancePreview,
  DualRuleView,
} from "@/lib/auto-grid-dual-control";
import {
  dualAdjustChange,
  dualBinPriceText,
  dualFieldsShown,
  dualFocusAfterToggle,
  dualFormAutoNotice,
  dualFormBudget,
  dualFormCurrentShape,
  dualFormFrom,
  dualFormSettings,
  dualFormShape,
  dualLastAutoLine,
  dualOneSideAutoWarning,
  dualRebalanceForm,
  dualSettingsLine,
  dualStateView,
  type DualForm,
} from "@/lib/auto-grid-dual-view";
import { dualRebalanceLines } from "@/lib/auto-grid-dual-rebalance-view";
import { dualLastRebalanceLine } from "@/lib/auto-grid-dual-chart";
import { autoGridHysteresisBins } from "@/lib/auto-grid-policy";
import {
  formatPriceRange,
  positionPriceRange,
  priceRangeTitle,
} from "@/lib/position-price-range";
import type { Position } from "@/lib/types";
import type { DualRun } from "./auto-grid-dual-poll";
import {
  DualAutoFields,
  DualBudgetField,
  DualCurrentShapeFields,
  DualDirectionFields,
  DualShapeFields,
  DualSideFields,
} from "./auto-grid-dual-fields";
import { Modal } from "./modal";
import { useDrawerEditing } from "./position-drawer";
import { TriggerAdviceLine } from "./trigger-advice-line";
import { dualAdviceSettings } from "@/lib/trigger-advice-view";

/** The control of a position under an Auto Grid dual (cards and table): its
 * state in words, the band as prices, "Ajustar", "Rebalancear agora" with the
 * shape of the owner's pick, pause / resume / end and the two direction
 * switches. The panel never talks to the chain from here: every button is a
 * request of the engine (`run`, auto-grid-dual-poll.ts). Withdrawing, closing,
 * collecting and selling stay the position's own buttons, as with every
 * position. */

const inBody = (node: ReactNode) =>
  typeof document === "undefined" ? node : createPortal(node, document.body);

type Dialog =
  | { phase: "loading" }
  | { phase: "ready"; preview: DualRebalancePreview }
  | { phase: "error"; message: string };

const pct = (n: number | undefined) =>
  n === undefined ? "—" : `${n.toFixed(1)}%`;

export function AutoGridDualControl({
  position,
  rule,
  hidden,
  run,
}: {
  position: Position;
  rule: DualRuleView;
  hidden: boolean;
  run: DualRun;
}) {
  const symbols = { x: position.pool.x.symbol, y: position.pool.y.symbol };
  const state = dualStateView(rule);
  const s = rule.settings;
  const range = positionPriceRange(position);
  const [busy, setBusy] = useState(false);
  /** The action sent and not answered: its button says so. */
  const [acting, setActing] = useState<Parameters<DualRun>[0]["action"]>();
  const [error, setError] = useState<string>();
  const [note, setNote] = useState<string>();
  const [ending, setEnding] = useState(false);
  // Ajustar: the draft starts from the settings as they are when it opens;
  // Salvar sends only what differs from them.
  const [editing, setEditing] = useState<{
    base: DualForm;
    draft: DualForm;
  } | null>(null);
  useDrawerEditing(!!editing);
  // Rebalancear agora: the shape (the opening's by default), the preview of
  // it and the confirm.
  const [rebalance, setRebalance] = useState<{ form: DualForm } | null>(null);
  // The shape the automatic rebalance (and "Rebalancear agora") uses now.
  const currentShape: DualShape = rule.currentShape ?? s.shape;
  const [dialog, setDialog] = useState<Dialog>({ phase: "loading" });
  const [sending, setSending] = useState(false);
  const [refused, setRefused] = useState<string>();
  const [nonce, setNonce] = useState(0);
  // A switch just turned ON: the Ajustar field to scroll to and focus once it
  // shows (the field appears when the polled state says ON).
  const [focusField, setFocusField] = useState<"up" | "down" | "auto">();
  const sectionRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!focusField) return;
    const input = sectionRef.current?.querySelector<HTMLInputElement>(
      `[data-dual-focus="${focusField}"] input`,
    );
    if (!input) return;
    input.scrollIntoView({ block: "center", behavior: "smooth" });
    input.focus({ preventScroll: true });
    setFocusField(undefined);
  });

  const shape = rebalance ? dualFormShape(rebalance.form) : undefined;
  const shapeKey = JSON.stringify(shape ?? null);
  useEffect(() => {
    if (!rebalance) return;
    if (!shape) {
      setDialog({
        phase: "error",
        message:
          "Bid-Ask + Spot: a % do Bid-Ask é um número inteiro de 1 a 99.",
      });
      return;
    }
    let live = true;
    setDialog({ phase: "loading" });
    setRefused(undefined);
    const timer = setTimeout(async () => {
      const result = await run<{ preview: DualRebalancePreview }>({
        action: "rebalance-preview",
        position: position.address,
        shape,
      });
      if (!live) return;
      setDialog(
        result.ok
          ? { phase: "ready", preview: result.data.preview }
          : { phase: "error", message: result.message },
      );
    }, 300);
    return () => {
      live = false;
      clearTimeout(timer);
    };
    // `run` changes at every render; the shape and the retry drive the preview.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [!!rebalance, shapeKey, nonce]);

  async function command(
    request: Parameters<DualRun>[0],
    done: string,
  ): Promise<boolean> {
    setBusy(true);
    setActing(request.action);
    setError(undefined);
    setNote(undefined);
    try {
      const result = await run(request);
      if (!result.ok) {
        setError(result.message);
        return false;
      }
      setNote(done);
      return true;
    } finally {
      setBusy(false);
      setActing(undefined);
    }
  }

  async function confirmRebalance(preview: DualRebalancePreview) {
    setSending(true);
    setRefused(undefined);
    try {
      const result = await run({
        action: "rebalance",
        position: position.address,
        previewActive: preview.activeBin,
        shape: preview.shape,
      });
      if (!result.ok) {
        setRefused(result.message);
        return;
      }
      setRebalance(null);
      setNote(
        `Rebalanceamento enviado a pedido seu, em ${preview.shapeText}: essa passa a ser a forma atual. Falta a confirmação na rede; o card mostra “Rebalanceando” até lá.`,
      );
    } finally {
      setSending(false);
    }
  }

  const triggers = rule.triggers;
  const binStep = rule.binStep ?? position.pool.binStep;
  const sides = dualSideBins(s, binStep);
  const direction = (side: "up" | "down") => {
    const on = s[side].follow;
    const bin = side === "up" ? triggers?.upBin : triggers?.downBin;
    const percent = side === "up" ? triggers?.upPercent : triggers?.downPercent;
    const at =
      bin !== undefined ? dualBinPriceText(position.pool, bin) : undefined;
    return { on, percent, at };
  };
  const up = direction("up"),
    down = direction("down");
  // The automatic rebalance: its trigger prices (when the pool is readable),
  // the shape it uses now and what its last look did.
  const auto: DualRuleView["autoRebalance"] = rule.autoRebalance ?? {
    ...dualAutoRebalanceOf(s),
    text: dualAutoRebalanceText(s),
  };
  const autoPrice = (bin: number | undefined) =>
    bin !== undefined ? dualBinPriceText(position.pool, bin) : undefined;
  const lastAuto = dualLastAutoLine(
    rule.lastAuto,
    Date.now(),
    autoPrice(rule.lastAuto?.bin),
  );
  // The last rebalance or move that landed, the owner's own included.
  const lastRebalance = dualLastRebalanceLine(
    rule,
    Date.now(),
    autoPrice(rule.referenceBin),
  );
  const shapeChanged = JSON.stringify(currentShape) !== JSON.stringify(s.shape);
  // A dual opened with one side empty: the automatic rebalance spreads the
  // token into that side too, said while it is ON.
  const oneSideWarning = rule.openedEmptySide
    ? dualOneSideAutoWarning(rule.openedEmptySide, position.pool)
    : undefined;
  // Ajustar's switches are the card's buttons (they act at once): the draft
  // always carries their state NOW, so the fields shown follow a button the
  // moment it is pressed, and Salvar never sends them back.
  const draft: DualForm | undefined = editing
    ? {
        ...editing.draft,
        upFollow: up.on,
        downFollow: down.on,
        autoRebalance: auto.enabled,
      }
    : undefined;
  const shown = draft ? dualFieldsShown(draft, "adjust") : undefined;
  const editorProblem = draft
    ? (() => {
        const next = dualFormSettings(draft);
        if (!next) return "Confira os números: eles precisam ser válidos.";
        const shape = dualFormCurrentShape(draft);
        return (
          dualSettingsProblem(next, binStep) ??
          (dualFormBudget(draft)
            ? undefined
            : dualDailyBudgetProblem(draft.dailyBudgetSol)) ??
          (shape ? dualShapeProblem(shape) : undefined) ??
          (shape
            ? undefined
            : "Forma atual, Bid-Ask + Spot: a % do Bid-Ask é um número inteiro de 1 a 99.")
        );
      })()
    : undefined;
  // While the current shape is the opening's, changing the opening's shape in
  // Ajustar brings the current one with it (as the engine does).
  const adjust = (patch: Partial<DualForm>) =>
    setEditing((cur) => {
      if (!cur) return cur;
      const draft = { ...cur.draft, ...patch };
      const together =
        cur.draft.shape === cur.draft.currentShape &&
        cur.draft.bidaskPercent === cur.draft.currentBidaskPercent;
      if (together && ("shape" in patch || "bidaskPercent" in patch)) {
        draft.currentShape = draft.shape;
        draft.currentBidaskPercent = draft.bidaskPercent;
      }
      return { ...cur, draft };
    });
  const locked = busy || !state.idle;
  // Ajustar and the switches also work on a PAUSED rule (the engine takes
  // them): raising the daily budget is how a rule the budget paused resumes
  // for good.
  const adjustLocked = locked && rule.state !== "paused";
  // Turning a switch ON opens Ajustar (if closed) on that switch's trigger.
  const openOn = (target: "up" | "down" | "auto" | undefined) => {
    if (!target) return;
    if (!editing) {
      const form = dualFormFrom(s, {}, currentShape, rule.dailyBudgetSol);
      setEditing({ base: form, draft: form });
    }
    setFocusField(target);
  };

  return (
    <section
      ref={sectionRef}
      className="range-follow-control auto-grid-control auto-grid-dual-control"
      aria-label={uiText("Auto Grid dual")}
    >
      <div>
        <strong className="automation-title">
          <GridFour size={18} aria-hidden="true" /> {uiText("Auto Grid dual")}
        </strong>
        <small title={uiText(rule.message)}>
          {uiText(state.label)}
          {range ? uiText(` · faixa ${formatPriceRange(range)}`) : ""} ·{" "}
          {uiText(dualSettingsLine(s, symbols))}
          {autoGridHysteresisBins(s)
            ? uiText(
                ` · histerese de ${countOf(autoGridHysteresisBins(s), "bin", "bins")}`,
              )
            : ""}
        </small>
        <small className="dual-auto-line" data-testid="dual-auto-line">
          {uiText(auto.text)}
        </small>
      </div>
      <dl className="auto-grid-figures dual-figures">
        <div>
          <dt>{uiText("Faixa")}</dt>
          <dd title={uiText(priceRangeTitle(position, range))}>
            {range
              ? uiText(formatPriceRange(range))
              : uiText(`bins ${rule.minBin} a ${rule.maxBin}`)}
          </dd>
        </div>
        <div>
          <dt>
            {uiText("Em cima (")}
            {symbols.x}
            {uiText(") / embaixo (")}
            {symbols.y})
          </dt>
          <dd>
            {sides.ok
              ? uiText(`${sides.aboveBins} / ${sides.belowBins} bins`)
              : "—"}
            <small className="auto-grid-note">
              {uiText(dualShapeText(s.shape))}
            </small>
          </dd>
        </div>
        <div>
          <dt>{uiText("Gatilho para cima")}</dt>
          <dd>
            {up.on
              ? uiText(`+${pct(up.percent ?? s.up.triggerPercent)}`)
              : uiText("desligado")}
            {up.on && up.at && (
              <small className="auto-grid-note">
                {uiText("preço")} {uiText(up.at)}
              </small>
            )}
          </dd>
        </div>
        <div>
          <dt>{uiText("Gatilho para baixo")}</dt>
          <dd>
            {down.on
              ? uiText(`−${pct(down.percent ?? s.down.triggerPercent)}`)
              : uiText("desligado")}
            {down.on && down.at && (
              <small className="auto-grid-note">
                {uiText("preço")} {uiText(down.at)}
              </small>
            )}
          </dd>
        </div>
        <div>
          <dt>{uiText("Rebalancear ao cair")}</dt>
          <dd>
            {auto.enabled && auto.downOutside
              ? uiText("fora da faixa")
              : auto.enabled && auto.downPercent !== undefined
                ? uiText(`−${pct(auto.downPercent)}`)
                : auto.enabled
                  ? uiText(`−${pct(auto.triggerPercent)}`)
                  : uiText("desligado")}
            {auto.enabled && autoPrice(auto.downBin) && (
              <small className="auto-grid-note">
                {uiText("preço")} {uiText(autoPrice(auto.downBin))}
              </small>
            )}
          </dd>
        </div>
        <div>
          <dt>{uiText("Rebalancear ao subir")}</dt>
          <dd>
            {auto.enabled && auto.upOutside
              ? uiText("fora da faixa")
              : auto.enabled && auto.upPercent !== undefined
                ? uiText(`+${pct(auto.upPercent)}`)
                : auto.enabled
                  ? uiText(`+${pct(auto.triggerPercent)}`)
                  : uiText("desligado")}
            {auto.enabled && autoPrice(auto.upBin) && (
              <small className="auto-grid-note">
                {uiText("preço")} {uiText(autoPrice(auto.upBin))}
              </small>
            )}
          </dd>
        </div>
        <div>
          <dt>{uiText("Forma atual")}</dt>
          <dd data-testid="dual-current-shape">
            {uiText(rule.currentShapeText ?? dualShapeText(currentShape))}
            {shapeChanged && (
              <small className="auto-grid-note">
                {uiText("abertura:")} {uiText(dualShapeText(s.shape))}
              </small>
            )}
          </dd>
        </div>
        <div>
          <dt>{uiText("Faixas movidas / rebalanceamentos")}</dt>
          <dd>
            {uiText(rule.moves)} / {uiText(rule.rebalances)}
            <small className="auto-grid-note">
              {uiText(rule.autoRebalances ?? 0)} {uiText("automáticos")}
            </small>
          </dd>
        </div>
        <div>
          <dt>{uiText("Orçamento diário")}</dt>
          <dd data-testid="dual-daily-budget">
            {uiText(rule.dailyBudgetSol)} {uiText("SOL")}
            <small className="auto-grid-note">
              {uiText("muda em Ajustar")}
            </small>
          </dd>
        </div>
      </dl>
      {auto.enabled && auto.warning && (
        <small
          className="dual-auto-defer"
          role="note"
          data-testid="dual-auto-warning"
          data-max-trigger={auto.maxTriggerPercent}
        >
          {uiText(auto.warning)}
        </small>
      )}
      {auto.enabled && oneSideWarning && (
        <small
          className="dual-auto-defer"
          role="note"
          data-testid="dual-one-side-auto-warning"
        >
          {uiText(oneSideWarning)}
        </small>
      )}
      {lastRebalance && (
        <small
          className="follow-limits-summary"
          role="status"
          data-testid="dual-last-rebalance"
        >
          {uiText(lastRebalance)}
        </small>
      )}
      {lastAuto && (
        <small
          className={`follow-limits-summary${lastAuto.tone === "warn" ? " amber-text" : ""}`}
          role="status"
          data-testid="dual-last-auto"
        >
          {uiText(lastAuto.text)}
        </small>
      )}
      <small
        className={`follow-limits-summary${state.tone === "warn" ? " amber-text" : ""}`}
        role={state.tone === "warn" ? "alert" : "status"}
      >
        {uiText(state.reason)}
      </small>
      <TriggerAdviceLine
        position={rule.position}
        currentTrigger={
          rule.settings.autoRebalance?.enabled
            ? rule.settings.autoRebalance.triggerPercent
            : undefined
        }
        currentSettings={dualAdviceSettings(rule.settings, rule.currentShape)}
      />
      <small className="follow-limits-summary" role="note">
        {uiText(
          "Auto Grid dual: TP/SL e coleta de taxas ao sair por cima não valem nesta posição. Sair é sacar, coletar ou encerrar a posição, como sempre; o dual para antes e nunca trava a saída.",
        )}
      </small>
      {error && (
        <p className="error-banner" role="alert">
          {uiText(error)}
        </p>
      )}
      {note && (
        <small className="follow-limits-summary" role="status">
          {uiText(note)}
        </small>
      )}
      <div className="range-follow-actions">
        <button
          type="button"
          className="button small action-violet"
          aria-expanded={!!editing}
          disabled={adjustLocked}
          onClick={() => {
            if (editing) return setEditing(null);
            const form = dualFormFrom(s, {}, currentShape, rule.dailyBudgetSol);
            setEditing({ base: form, draft: form });
          }}
        >
          {uiText("Ajustar")}
        </button>
        <button
          type="button"
          className="button small action-violet"
          disabled={locked || rule.state !== "watching"}
          title={
            rule.state === "moving"
              ? uiText("Há uma operação em andamento nesta posição.")
              : rule.state !== "watching"
                ? uiText("Retome o Auto Grid dual para rebalancear.")
                : uiText(
                    "Tira os tokens e deposita de novo na mesma faixa, na forma que você escolher: mostra o que muda antes de enviar.",
                  )
          }
          onClick={() => {
            setNonce((n) => n + 1);
            setRebalance({ form: dualRebalanceForm(s, currentShape) });
          }}
        >
          <ArrowsClockwise size={16} aria-hidden="true" />{" "}
          {uiText("Rebalancear agora")}
        </button>
        <button
          type="button"
          className={`button small ${state.running ? "action-amber" : "action-violet"}`}
          disabled={busy || rule.state === "moving" || rule.state === "arming"}
          onClick={() =>
            void command(
              {
                action: state.running ? "pause" : "resume",
                position: position.address,
              },
              state.running
                ? "Auto Grid dual pausado. Uma transação já enviada ainda pode confirmar."
                : "Auto Grid dual retomado.",
            )
          }
        >
          {state.running ? (
            <Pause size={16} aria-hidden="true" />
          ) : (
            <Play size={16} aria-hidden="true" />
          )}
          {acting === "pause"
            ? uiText("Pausando…")
            : acting === "resume"
              ? uiText("Retomando…")
              : state.running
                ? uiText("Pausar")
                : uiText("Retomar")}
        </button>
        <button
          type="button"
          className="button small danger"
          aria-expanded={ending}
          disabled={busy || rule.state === "moving"}
          onClick={() => setEnding(!ending)}
        >
          <Stop size={16} aria-hidden="true" />{" "}
          {/* Ends the rule; the position stays open. "Close" is for positions. */}
          {currentLanguage() === "en" ? "End" : "Encerrar"}
        </button>
      </div>
      <div
        className="dual-switches"
        role="group"
        aria-label={uiText("Acompanhar o preço e rebalancear")}
      >
        {(
          [
            ["up", "para cima", up.on],
            ["down", "para baixo", down.on],
          ] as const
        ).map(([side, label, on]) => (
          <button
            key={side}
            type="button"
            className="button small"
            aria-pressed={on}
            disabled={adjustLocked}
            title={
              on
                ? uiText(
                    `Desligar: nada acontece quando o preço sai ${label}; a posição não é fechada.`,
                  )
                : uiText(
                    `Ligar: age no gatilho ${label}. Se o preço já estiver fora desse lado, a faixa fica parada até uma mudança real (rebalanceamento, Ajustar ou Retomar).`,
                  )
            }
            onClick={() =>
              void command(
                {
                  action: "direction",
                  position: position.address,
                  side,
                  follow: !on,
                },
                `Acompanhar ${label}: ${on ? "desligado" : "ligado"}.${on ? "" : " Com o preço já fora desse lado, a faixa fica parada até uma mudança real."}`,
              ).then((ok) => ok && openOn(dualFocusAfterToggle(side, on)))
            }
          >
            {uiText("Acompanhar")} {uiText(label)}:{" "}
            {on ? uiText("ligado") : uiText("desligado")}
          </button>
        ))}
        <button
          type="button"
          className="button small"
          aria-pressed={auto.enabled}
          disabled={adjustLocked}
          title={
            auto.enabled
              ? uiText(
                  "Desligar: a posição deixa de ser rebalanceada sozinha dentro da faixa; nada é fechado nem movido.",
                )
              : oneSideWarning
                ? uiText(
                    `Ligar: espera o preço andar o gatilho a partir de agora. ${oneSideWarning}`,
                  )
                : uiText(
                    "Ligar: espera o preço andar o gatilho a partir de agora.",
                  )
          }
          onClick={() =>
            void command(
              {
                action: "auto-rebalance",
                position: position.address,
                enabled: !auto.enabled,
              },
              `Rebalanceamento automático: ${auto.enabled ? "desligado" : "ligado"}.${auto.enabled ? "" : " Espera o preço andar o gatilho a partir de agora."}`,
            ).then(
              (ok) => ok && openOn(dualFocusAfterToggle("auto", auto.enabled)),
            )
          }
        >
          {uiText("Rebalancear automático:")}{" "}
          {auto.enabled ? uiText("ligado") : uiText("desligado")}
        </button>
      </div>
      {editing && draft && shown && (
        <div className="auto-grid-fields dual-editor">
          {shown.widths && (
            <>
              <small className="follow-limits-summary">
                {uiText(
                  "Vale para as próximas mudanças de faixa: a faixa que está aberta fica como está até a próxima.",
                )}
              </small>
              <DualSideFields
                form={draft}
                onChange={adjust}
                pool={position.pool}
                disabled={busy}
              />
            </>
          )}
          <DualShapeFields
            form={draft}
            onChange={adjust}
            disabled={busy}
            label="Forma da abertura (a mesma nos dois lados)"
          />
          <DualCurrentShapeFields
            form={draft}
            onChange={adjust}
            disabled={busy}
          />
          <small className="follow-limits-summary">
            {uiText(
              "A forma atual muda sem rebalancear: vale para o próximo rebalanceamento, automático ou pelo botão. Enquanto for igual à da abertura, mudar uma muda a outra.",
            )}
          </small>
          <DualDirectionFields
            form={draft}
            onChange={adjust}
            symbols={symbols}
            disabled={busy}
            followSwitches={false}
          />
          <DualAutoFields
            form={draft}
            onChange={adjust}
            pool={position.pool}
            disabled={busy}
            toggle={false}
            oneSideWarning={oneSideWarning}
            notice={dualFormAutoNotice(draft, binStep, {
              band: {
                minBin: rule.minBin,
                maxBin: rule.maxBin,
                referenceBin: rule.referenceBin,
              },
              shape: dualFormCurrentShape(draft),
            })}
          />
          <DualBudgetField form={draft} onChange={adjust} disabled={busy} />
          {editorProblem && (
            <p className="auto-grid-problem" role="alert">
              {uiText(editorProblem)}
            </p>
          )}
          <button
            type="button"
            className="button small save-action"
            disabled={busy || !!editorProblem}
            onClick={() => {
              const change = dualAdjustChange(editing.base, draft, s);
              if (!change) {
                setEditing(null);
                return;
              }
              // Refused, the form stays with what was typed.
              void command(
                {
                  action: "settings",
                  position: position.address,
                  settings: change,
                },
                "Auto Grid dual ajustado: vale nas próximas mudanças de faixa e nos próximos rebalanceamentos.",
              ).then((saved) => {
                if (saved) setEditing(null);
              });
            }}
          >
            <FloppyDisk size={16} aria-hidden="true" />{" "}
            {acting === "settings" ? uiText("Salvando…") : uiText("Salvar")}
          </button>
        </div>
      )}
      {ending && (
        <div className="auto-grid-end">
          <small>
            {uiText(
              "Encerrar tira o Auto Grid dual desta posição: a faixa para de acompanhar o preço e a posição fica como está (sair continua sendo sacar ou encerrar a posição).",
            )}
          </small>
          <button
            type="button"
            className="button small danger"
            disabled={busy}
            onClick={() => {
              void command(
                { action: "end", position: position.address },
                "Auto Grid dual encerrado. A posição ficou como estava.",
              ).then((ended) => {
                if (ended) setEnding(false);
              });
            }}
          >
            {acting === "end"
              ? uiText("Encerrando…")
              : uiText("Confirmar encerramento")}
          </button>
        </div>
      )}
      {rebalance &&
        inBody(
          <DualRebalanceDialog
            form={rebalance.form}
            onForm={(form) => setRebalance({ form })}
            dialog={dialog}
            position={position}
            busy={sending}
            hidden={hidden}
            failure={refused}
            onConfirm={(preview) => void confirmRebalance(preview)}
            onRetry={() => setNonce((n) => n + 1)}
            onClose={() => {
              setRebalance(null);
              setRefused(undefined);
            }}
          />,
        )}
    </section>
  );
}

/** The confirmation of "Rebalancear agora" of the dual: the shape (the
 * opening's by default, any other if the owner picks it), the engine's
 * preview of it, and a button that sends only what the preview shows. */
export function DualRebalanceDialog({
  form,
  onForm,
  dialog,
  position,
  busy,
  hidden,
  failure,
  onConfirm,
  onRetry,
  onClose,
}: {
  form: DualForm;
  onForm: (form: DualForm) => void;
  dialog: Dialog;
  position: Pick<Position, "pool">;
  busy: boolean;
  hidden: boolean;
  failure?: string;
  onConfirm: (preview: DualRebalancePreview) => void;
  onRetry: () => void;
  onClose: () => void;
}) {
  const preview = dialog.phase === "ready" ? dialog.preview : undefined;
  const shape: DualShape | undefined = dualFormShape(form);
  return (
    <Modal
      className="rebalance-now-dialog dual-rebalance-dialog"
      labelledBy="dual-rebalance-title"
      onClose={onClose}
      closable={!busy}
    >
      <div className="dialog-heading">
        <div>
          <span className="eyebrow">
            {uiText("Auto Grid dual ·")} {position.pool.name}
          </span>
          <h2 id="dual-rebalance-title">
            <ArrowsClockwise size={25} aria-hidden="true" />{" "}
            {uiText("Rebalancear agora")}
          </h2>
        </div>
        <button
          type="button"
          className="icon-button"
          aria-label={uiText("Fechar")}
          disabled={busy}
          onClick={onClose}
        >
          <X size={22} />
        </button>
      </div>
      <DualShapeFields
        form={form}
        onChange={(patch) => onForm({ ...form, ...patch })}
        disabled={busy}
      />
      <small className="muted">
        {uiText(
          "A forma atual vem escolhida. Se escolher outra, ela passa a ser a forma atual: os próximos rebalanceamentos, automáticos também, usam ela.",
        )}
        {shape && dualShapeProblem(shape)
          ? uiText(` ${dualShapeProblem(shape)}`)
          : ""}
      </small>
      {dialog.phase === "loading" && (
        <p className="muted" role="status">
          {uiText(
            "Lendo a posição e simulando o rebalanceamento no preço de agora. Nada é enviado nem assinado nesta etapa.",
          )}
        </p>
      )}
      {dialog.phase === "error" && (
        <p className="error-banner" role="alert">
          {uiText(dialog.message)}
        </p>
      )}
      {preview && (
        <>
          <p className="muted">
            {uiText(
              "Confira o que muda. Nada foi enviado: só o botão abaixo envia, e o preço é conferido de novo antes (se andar muito desde esta prévia, nada sai e você vê a prévia de novo).",
            )}
          </p>
          <ul className="rebalance-now-lines">
            {dualRebalanceLines(preview, position.pool, {
              hideAmounts: hidden,
            }).map((line) => (
              <li key={line}>{uiText(line)}</li>
            ))}
          </ul>
        </>
      )}
      {failure && (
        <p className="error-banner" role="alert">
          {uiText(failure)}
        </p>
      )}
      <div className="rebalance-now-actions">
        <button
          type="button"
          className="button small"
          data-autofocus
          disabled={busy}
          onClick={onClose}
        >
          {uiText("Cancelar")}
        </button>
        {dialog.phase === "error" || failure ? (
          <button
            type="button"
            className="button small action-violet"
            disabled={busy}
            onClick={onRetry}
          >
            {uiText("Ver a prévia de novo")}
          </button>
        ) : (
          <button
            type="button"
            className="button small action-violet"
            disabled={busy || !preview}
            onClick={() => preview && onConfirm(preview)}
          >
            {busy ? uiText("Enviando…") : uiText("Rebalancear")}
          </button>
        )}
      </div>
    </Modal>
  );
}
