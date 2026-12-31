"use client";
import { headroomPercent } from "@/lib/headroom";
import { CommandFailure, useCommand } from "./use-command";
import { uiText, uiLocale } from "@/lib/i18n";
import { cardPrice } from "@/lib/card-format";
import { countOf } from "@/lib/plural";
import { WarnNote } from "./warn-note";
import { useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import Decimal from "decimal.js";
import {
  ArrowsClockwise,
  CurrencyCircleDollar,
  FloppyDisk,
  GridFour,
  Pause,
  Play,
  Stop,
} from "@phosphor-icons/react";
import {
  autoGridBlocksText,
  autoGridTransitWarning,
  autoGridHysteresisBins,
  autoGridRebuildEffective,
  autoGridRebuildText,
  autoGridTriggerLabel,
  autoGridTriggerShort,
  autoGridRisePercent,
  autoGridMinTrigger,
  autoGridNoSmallTrigger,
  autoGridEqualBinsText,
  autoGridTriggerChoices,
  AUTO_GRID_TRIGGER_MIN_BINS,
  autoGridTriggerMode,
  autoGridTriggerSummary,
  cyclesGainOf,
  gridName,
  AUTO_GRID_HYSTERESIS_MAX_BINS,
  AUTO_GRID_REBUILD_MINUTES_MAX,
  AUTO_GRID_REBUILD_PERCENT_MAX,
  AUTO_GRID_REBUILD_PERCENT_MIN,
  AUTO_GRID_SHAPES,
  AUTO_GRID_SHAPE_LABELS,
  AUTO_GRID_SHAPE_NOTES,
  autoGridShapeLabel,
  autoGridStrategy,
  type AutoGridSettings,
  type AutoGridShape,
} from "@/lib/auto-grid-policy";
import type { ExitSellPreview } from "@/lib/exit-and-sell-model";
import type { RebalancePreview } from "@/lib/rebalance-now";
import {
  changedFields,
  conflictingFields,
  closedEditor,
  closeEditor,
  editDraft,
  observeFresh,
  openEditor,
  reloadEditor,
} from "@/lib/draft-editor";
import { FOLLOW_ACTIVE_STATES } from "@/lib/rule-state";
import type { Position, RangeFollowRule } from "@/lib/types";
import { fmtQuoteAmount, type Quote } from "@/lib/quote";
import { isDollarWorld, quoteSigned, quotePriceText } from "./usdc-ui";
import { useDrawerEditing } from "./position-drawer";
import { panelGridWording } from "./auto-grid-wording";
import { ExitSellDialog, type ExitSellDialogState } from "./exit-sell-dialog";
import { TriggerAdviceLine } from "./trigger-advice-line";
import { gridAdviceSettings } from "@/lib/trigger-advice-view";
import {
  RebalanceNowDialog,
  type RebalanceDialogState,
} from "./rebalance-now-dialog";

const GRID_FIELDS = [
  "rebuildAbovePercent",
  "rebuildAboveMinutes",
  "hysteresisBins",
] as const;
/** What Ajustar edits. `trigger`: a price trigger value, or "keep" while a
 * legacy rule (trigger as a share of the distance to the edge) keeps its old
 * one: only choosing a value switches the rule to the price trigger.
 * `shape`: the grid's shape from its next deposit on. */
type GridDraft = Required<
  Pick<AutoGridSettings, (typeof GRID_FIELDS)[number]>
> & {
  trigger: number | "keep";
  shape: AutoGridShape;
};
const GRID_LABELS: Record<keyof GridDraft, string> = {
  shape: "Formato",
  trigger: "Gatilho",
  rebuildAbovePercent: "Refazer acima do topo (%)",
  rebuildAboveMinutes: "minutos acima",
  hysteresisBins: "Histerese",
};
/** What the engine takes: a new trigger always comes with its mode; a new
 * shape by its name ("bidask" switches back to the Bid-Ask). */
type GridPatch = Partial<
  Pick<
    AutoGridSettings,
    (typeof GRID_FIELDS)[number] | "triggerPercent" | "triggerMode"
  > & { shape: AutoGridShape }
>;
export type AutoGridCommand =
  | { command: "pause" }
  | { command: "grid-resume" }
  /** Only the fields the owner changed (the engine keeps the others). */
  | { command: "grid-settings"; grid: GridPatch }
  | { command: "grid-end"; release?: boolean }
  /** "Rebalancear agora" confirmed on the preview that was at this active
   * bin (the engine refuses it if the price moved too far since). */
  | { command: "grid-rebalance-now"; previewActive: number };

const sol = (lamports: string | undefined, signed = false) => {
  const value = new Decimal(lamports || "0").div(1e9);
  const text = value.abs().toDecimalPlaces(4).toString();
  const sign = text === "0" ? "" : value.isNegative() ? "−" : signed ? "+" : "";
  return `${sign}${text} SOL`;
};

/** The dollar world's figures: the book is in USDC atomic units (6 decimals),
 * shown in US$; the transaction costs were paid in SOL and converted at the
 * SOL price of each payment (`txCostsLamports` keeps the SOL). */
function dollarFigures(rule: RangeFollowRule, decimalsX: number) {
  const grid = rule.grid!;
  const usd = (atomic: string | undefined) =>
    new Decimal(atomic || "0").div(1e6).toNumber();
  const tokens = new Decimal(grid.book.tokens || "0");
  const average = tokens.gt(0)
    ? new Decimal(grid.book.cost)
        .div(1e6)
        .div(tokens.div(new Decimal(10).pow(decimalsX)))
        .toNumber()
    : undefined;
  const last = grid.closedCycles.at(-1);
  const gain = last
    ? new Decimal(last.endSol).minus(last.startSol).toFixed(0)
    : undefined;
  const total = cyclesGainOf(grid);
  return {
    average: average === undefined ? "—" : quotePriceText("USDC", average),
    realized: quoteSigned("USDC", usd(grid.book.realized)),
    costs: fmtQuoteAmount("USDC", usd(grid.book.txCosts)),
    costsSol: grid.book.txCostsLamports
      ? sol(grid.book.txCostsLamports)
      : undefined,
    lastCycle: gain === undefined ? "—" : quoteSigned("USDC", usd(gain)),
    cyclesGain: total === undefined ? "—" : quoteSigned("USDC", usd(total)),
  };
}

/** What a card shows of its Auto Grid (sem valores escondidos: `hidden`). In
 * the dollar world (`quote` "USDC") the figures are US$ (`dollarFigures`). */
export function autoGridFigures(
  rule: RangeFollowRule,
  decimalsX: number,
  quote: Quote = "SOL",
) {
  if (quote === "USDC") return dollarFigures(rule, decimalsX);
  const grid = rule.grid!;
  const tokens = new Decimal(grid.book.tokens || "0");
  const average = tokens.gt(0)
    ? new Decimal(grid.book.cost)
        .div(1e9)
        .div(tokens.div(new Decimal(10).pow(decimalsX)))
    : undefined;
  const last = grid.closedCycles.at(-1);
  const gain = last
    ? new Decimal(last.endSol).minus(last.startSol).toFixed(0)
    : undefined;
  return {
    average: average ? `${cardPrice(average.toNumber())} SOL` : "—",
    realized: sol(grid.book.realized, true),
    costs: sol(grid.book.txCosts),
    lastCycle: gain === undefined ? "—" : sol(gain, true),
    cyclesGain: (() => {
      const total = cyclesGainOf(grid);
      return total === undefined ? "—" : sol(total, true);
    })(),
  };
}

/** The dialog goes to the end of <body>: the page behind it is inert while
 * it is open, and the card sits inside that page. */
const inBody = (node: ReactNode) =>
  typeof document === "undefined" ? node : createPortal(node, document.body);

export function AutoGridControl({
  position,
  rule,
  busy,
  hidden,
  onCommand,
  onPreview,
  onExitPreview,
  onExitSell,
  sell = false,
}: {
  position: Position;
  rule: RangeFollowRule;
  busy: boolean;
  hidden: boolean;
  /** The dollar world's `sell` switch is on (usdc-flag.ts): a dollar
   * position offers "Fechar e vender" too, and it sells in USDC. */
  sell?: boolean;
  /** A command of the card. The ones that can be refused after the owner
   * confirmed them (the rebalance now) answer with the refusal's text, or
   * nothing when it went out. */
  onCommand: (
    command: AutoGridCommand,
  ) => void | Promise<string | false | undefined>;
  /** The preview of "Rebalancear agora" (nothing is sent); absent: the
   * button is not offered. */
  onPreview?: () => Promise<RebalancePreview>;
  /** The preview of "Fechar e vender" (the engine reads the position and
   * quotes the sale; nothing is sent); absent: the button is not offered. */
  onExitPreview?: () => Promise<ExitSellPreview>;
  /** "Fechar e vender" confirmed with the token of the preview shown: the
   * refusal's text when nothing was done (or it failed), nothing when it
   * went through. */
  onExitSell?: (previewToken: string) => Promise<string | undefined>;
}) {
  const grid = rule.grid!;
  const running = FOLLOW_ACTIVE_STATES.includes(rule.state);
  const { acting, failure, run } = useCommand();
  const [ending, setEnding] = useState(false);
  const [release, setRelease] = useState(false);
  // "Rebalancear agora": the dialog (preview, then the confirm). `attempt`
  // drops a preview that arrives after the dialog was closed or reopened.
  const [dialog, setDialog] = useState<RebalanceDialogState | null>(null);
  const [sending, setSending] = useState(false);
  const [refused, setRefused] = useState<string | undefined>();
  const attempt = useRef(0);
  // "Fechar e vender": the same shape, its own dialog.
  const [exitDialog, setExitDialog] = useState<ExitSellDialogState | null>(
    null,
  );
  const [exitSending, setExitSending] = useState(false);
  const [exitRefused, setExitRefused] = useState<string | undefined>();
  const exitAttempt = useRef(0);
  const legacy = autoGridTriggerMode(grid.settings) === "edge";
  const minTrigger = autoGridMinTrigger(position.pool.binStep);
  const current = (): GridDraft => ({
    trigger: legacy ? "keep" : grid.settings.triggerPercent,
    shape: autoGridStrategy(grid.settings),
    rebuildAbovePercent: grid.settings.rebuildAbovePercent,
    rebuildAboveMinutes: grid.settings.rebuildAboveMinutes,
    // Off is 0 (a rule without it).
    hysteresisBins: autoGridHysteresisBins(grid.settings),
  });
  // The settings Ajustar opened on (`base`): the draft starts there, and
  // Salvar sends only what differs from them, so a change made elsewhere
  // meanwhile (another tab, Telegram) is never reverted. Closed, the editor
  // follows the settings of the rule as they are now; open, the owner's draft
  // is kept and `form.stale` says the settings changed (draft-editor.ts).
  const [stored, setStored] = useState(() => closedEditor(current()));
  const form = observeFresh(stored, current());
  if (form !== stored) setStored(form);
  const { editing, base, draft } = form;
  const conflicts = conflictingFields(form, [
    ...GRID_FIELDS,
    "trigger",
    "shape",
  ]);
  const setDraft = (next: GridDraft) =>
    setStored((state) => editDraft(state, next));
  // Ajustar holds a draft: a row click of the table keeps this drawer.
  useDrawerEditing(editing);
  const dollar = isDollarWorld(position, rule);
  // The grid's token: the pool's second one in a SOL-TOKEN pool (the rule
  // lives in a mirrored view there: grid-mirror.ts).
  const gridToken = rule.solSide === "x" ? position.pool.y : position.pool.x;
  const figures = autoGridFigures(
    rule,
    gridToken.decimals,
    dollar ? "USDC" : "SOL",
  );
  const veil = (text: string) => (hidden ? "••••" : text);
  // "Desligar" in the middle of a rebalance in blocks: what stays in the
  // wallet, said even in hidden-values mode (without the amounts).
  const transitWarning = autoGridTransitWarning(rule, "end", gridToken.symbol, {
    hideAmounts: hidden,
  });
  const s = grid.settings;
  const name = gridName(grid);
  // The trigger as the bins it really is, in price moves from the last
  // rebalance (a legacy rule only carries it as a share of the distance to
  // the edge).
  const trigger = autoGridTriggerSummary(rule, position.pool.binStep);
  // What the values being edited really give in this pool, when it is not
  // what they read (the engine's minimum shift, the minutes' clock).
  const dirty =
    draft.trigger !== base.trigger ||
    draft.shape !== base.shape ||
    GRID_FIELDS.some((key) => draft[key] !== base[key]);
  const hysteresisValid =
    Number.isSafeInteger(draft.hysteresisBins) &&
    draft.hysteresisBins >= 0 &&
    draft.hysteresisBins <= AUTO_GRID_HYSTERESIS_MAX_BINS;
  const draftRebuild = editing
    ? autoGridRebuildEffective(draft, position.pool.binStep)
    : undefined;
  async function openRebalance() {
    if (!onPreview) return;
    const mine = ++attempt.current;
    setRefused(undefined);
    setDialog({ phase: "loading" });
    try {
      const preview = await onPreview();
      if (attempt.current === mine) setDialog({ phase: "ready", preview });
    } catch (e) {
      if (attempt.current === mine)
        setDialog({
          phase: "error",
          message:
            e instanceof Error
              ? e.message
              : "Não foi possível montar a prévia do rebalanceamento.",
        });
    }
  }
  function closeRebalance() {
    attempt.current++;
    setDialog(null);
    setRefused(undefined);
  }
  async function confirmRebalance(preview: RebalancePreview) {
    setSending(true);
    setRefused(undefined);
    try {
      const error = await onCommand({
        command: "grid-rebalance-now",
        previewActive: preview.activeBin,
      });
      if (error) setRefused(error);
      else closeRebalance();
    } finally {
      setSending(false);
    }
  }
  async function openExit() {
    if (!onExitPreview) return;
    const mine = ++exitAttempt.current;
    setExitRefused(undefined);
    setExitDialog({ phase: "loading" });
    try {
      const preview = await onExitPreview();
      if (exitAttempt.current === mine)
        setExitDialog({ phase: "ready", preview });
    } catch (e) {
      if (exitAttempt.current === mine)
        setExitDialog({
          phase: "error",
          message:
            e instanceof Error
              ? e.message
              : "Não foi possível montar a prévia do fechamento.",
        });
    }
  }
  function closeExit() {
    exitAttempt.current++;
    setExitDialog(null);
    setExitRefused(undefined);
  }
  async function confirmExit(preview: ExitSellPreview) {
    if (!onExitSell || exitSending) return;
    setExitSending(true);
    setExitRefused(undefined);
    try {
      const error = await onExitSell(preview.token);
      if (error) setExitRefused(error);
      else closeExit();
    } finally {
      setExitSending(false);
    }
  }
  return (
    <section
      className="range-follow-control auto-grid-control"
      aria-label={name}
    >
      <div>
        <strong className="automation-title">
          <GridFour size={18} aria-hidden="true" /> {name}
        </strong>
        {/* The state once, short; what it is doing now is the message
            below, and the rest of the settings sit in "Configuração". */}
        <small className="auto-grid-state">
          {rule.state === "moving"
            ? uiText("Rebalanceando")
            : running
              ? uiText("Ativo")
              : uiText("Pausado")}{" "}
          {uiText("· faixa de")} {uiText(s.widthPercent)}%
          {headroomPercent(s) ? uiText(` + ${headroomPercent(s)}% acima`) : ""}{" "}
          ·{" "}
          {legacy
            ? uiText(autoGridTriggerShort(s))
            : uiText(`gatilho: ${autoGridTriggerShort(s)}`)}
          {rule.grid?.episode && autoGridBlocksText(rule, false, veil)
            ? uiText(` · ${autoGridBlocksText(rule, false, veil)}`)
            : ""}
        </small>
      </div>
      <dl className="auto-grid-figures">
        <div>
          <dt>{uiText("Rebalanceamentos")}</dt>
          <dd>{uiText(grid.rebalances)}</dd>
        </div>
        <div>
          <dt>{uiText("Ciclos fechados")}</dt>
          {/* Not a profit: the SOL in the position only. */}
          <dd
            title={uiText(
              `${dollar ? "USDC" : "SOL"} na posição ao fim de cada ciclo menos o do começo. Não conta as taxas coletadas nem os custos das transações.`,
            )}
          >
            {uiText(grid.cycles)} · {dollar ? uiText("USDC") : uiText("SOL")}{" "}
            {uiText("na posição")} {uiText(veil(figures.cyclesGain))}{" "}
            {uiText("· último")} {uiText(veil(figures.lastCycle))}
            <small className="auto-grid-note">
              {uiText("sem taxas coletadas e custos")}
            </small>
          </dd>
        </div>
        <div>
          <dt>{uiText("Custo médio do token")}</dt>
          <dd>{uiText(veil(figures.average))}</dd>
        </div>
        <div>
          <dt>{uiText("Resultado realizado")}</dt>
          <dd>{uiText(veil(figures.realized))}</dd>
        </div>
        <div>
          <dt>{uiText("Custos de transação")}</dt>
          <dd
            title={
              dollar
                ? uiText(
                    "Pagos em SOL (taxas de rede, aluguel, gorjetas) e contados aqui em USD pelo preço do SOL de cada pagamento.",
                  )
                : undefined
            }
          >
            {uiText(veil(figures.costs))}
            {dollar && "costsSol" in figures && figures.costsSol && (
              <small className="auto-grid-note">
                {uiText(veil(`pagos ${figures.costsSol}`))}
              </small>
            )}
          </dd>
        </div>
      </dl>
      {grid.activatedAt && (
        // Ligado com a posição já aberta: the book and the cycles count from
        // that instant only.
        <small className="follow-limits-summary">
          {uiText("Números desde a ativação em")}{" "}
          {new Date(grid.activatedAt).toLocaleString(uiLocale())}
          {uiText(": o")} {name}{" "}
          {uiText(
            "foi ligado com a posição já aberta, e o que ela fez antes não entra.",
          )}
        </small>
      )}
      {grid.bookStoppedAt && (
        <small className="follow-limits-summary" role="status">
          {uiText("Custo médio parado: a liquidez mudou fora do")} {name}{" "}
          {uiText("em")}{" "}
          {new Date(grid.bookStoppedAt).toLocaleString(uiLocale())}
          {uiText(". Os rebalanceamentos continuam.")}
        </small>
      )}
      <small className="follow-limits-summary" role="status">
        {uiText(panelGridWording(rule.message))}
      </small>
      <details className="review-details auto-grid-config">
        <summary>{uiText("Configuração")}</summary>
        <small>
          {s.shape ? uiText(`${autoGridShapeLabel(s)} · `) : ""}
          {uiText("faixa de")} {uiText(s.widthPercent)}
          {headroomPercent(s) ? uiText(`% abaixo e ${headroomPercent(s)}`) : ""}
          {headroomPercent(s)
            ? uiText("% acima do preço · gatilho")
            : uiText("% · gatilho")}{" "}
          {legacy
            ? uiText(
                `${s.triggerPercent}% da distância até a borda (modelo antigo)`,
              )
            : uiText(`em preço: ${autoGridTriggerLabel(s)}`)}
          {trigger ? uiText(` (rebalanceia a ${trigger} do preço)`) : ""}
          {autoGridHysteresisBins(s)
            ? uiText(
                ` · histerese de ${countOf(autoGridHysteresisBins(s), "bin", "bins")}`,
              )
            : ""}{" "}
          · {uiText(autoGridRebuildText(s, position.pool.binStep))}
          {!rule.grid?.episode && autoGridBlocksText(rule, false, veil)
            ? uiText(` · ${autoGridBlocksText(rule, false, veil)}`)
            : ""}
          {uiText(". Para mudar, use Ajustar.")}
        </small>
      </details>
      <TriggerAdviceLine
        position={rule.position}
        currentTrigger={legacy ? undefined : s.triggerPercent}
        currentSettings={gridAdviceSettings(s)}
      />
      <div className="range-follow-actions">
        <button
          type="button"
          className="button small action-violet"
          aria-expanded={editing}
          disabled={busy || rule.state === "moving"}
          onClick={() => {
            setStored((state) =>
              state.editing ? closeEditor(state) : openEditor(current()),
            );
          }}
        >
          {uiText("Ajustar")}
        </button>
        {onPreview && (
          <button
            type="button"
            className="button small action-violet"
            disabled={busy || !running || rule.state !== "watching"}
            title={
              rule.state === "moving"
                ? uiText("Há um rebalanceamento em andamento nesta posição.")
                : !running
                  ? uiText(`Retome o ${name} para rebalancear.`)
                  : uiText(
                      "Redistribui a posição inteira no preço de agora, sem esperar o gatilho: mostra o que muda antes de enviar.",
                    )
            }
            onClick={() => void openRebalance()}
          >
            <ArrowsClockwise size={16} aria-hidden="true" />{" "}
            {uiText("Rebalancear agora")}
          </button>
        )}
        {(!dollar || sell) && onExitPreview && onExitSell && (
          <button
            type="button"
            className="button small danger"
            disabled={busy || rule.state === "moving"}
            title={
              rule.state === "moving"
                ? uiText("Há um rebalanceamento em andamento nesta posição.")
                : uiText(
                    `Desliga o ${name}, fecha a pool e vende o ${gridToken.symbol} por ${dollar ? "USDC" : "SOL"} (mostra tudo antes de enviar).`,
                  )
            }
            onClick={() => void openExit()}
          >
            <CurrencyCircleDollar size={16} aria-hidden="true" />{" "}
            {uiText("Fechar e vender")}
          </button>
        )}
        <button
          type="button"
          className={`button small ${running ? "action-amber" : "action-violet"}`}
          disabled={busy || rule.state === "moving"}
          onClick={() =>
            void run(running ? "pause" : "resume", () =>
              onCommand(
                running ? { command: "pause" } : { command: "grid-resume" },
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
            : acting === "resume"
              ? uiText("Retomando…")
              : running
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
          <Stop size={16} aria-hidden="true" /> {uiText("Desligar")} {name}
        </button>
      </div>
      <CommandFailure text={failure} />
      {/* Why the buttons above are off, in text (no tooltip on the phone). */}
      {!busy && (rule.state === "moving" || (!!onPreview && !running)) && (
        <small className="disabled-reason" role="note">
          {rule.state === "moving"
            ? uiText(
                "Há um rebalanceamento em andamento nesta posição: as ações voltam quando ele terminar.",
              )
            : uiText(`Rebalancear agora volta quando o ${name} for retomado.`)}
        </small>
      )}
      {editing && (
        <div className="form-grid auto-grid-fields">
          {form.stale && (
            <small className="follow-limits-summary" role="alert">
              {conflicts.length
                ? uiText(
                    `Você e outra origem mudaram: ${conflicts.map((key) => GRID_LABELS[key]).join(", ")}; vale o seu valor ao salvar. `,
                  )
                : uiText(
                    "As configurações mudaram desde que você abriu o Ajustar. O que você não mexeu não é enviado. ",
                  )}
              <button
                type="button"
                className="button small"
                onClick={() => setStored(reloadEditor)}
              >
                {uiText("Recarregar")}
              </button>
            </small>
          )}
          <label className="field-label">
            {uiText("Gatilho (em preço)")}
            <select
              value={draft.trigger}
              disabled={busy}
              onChange={(e) =>
                setDraft({
                  ...draft,
                  trigger:
                    e.target.value === "keep" ? "keep" : Number(e.target.value),
                })
              }
            >
              {legacy && (
                <option value="keep">
                  {uiText("Manter o antigo:")} {uiText(s.triggerPercent)}
                  {uiText("% da distância até a borda")}
                </option>
              )}
              {autoGridTriggerChoices(
                s.widthPercent,
                position.pool.binStep,
              ).map((t) => (
                <option key={t} value={t}>
                  {uiText(t)}
                  {uiText("%: cai")} {uiText(t)}
                  {uiText("% / sobe")} {uiText(autoGridRisePercent(t))}%
                </option>
              ))}
            </select>
            {minTrigger !== undefined && minTrigger > 1 && (
              <small role="note">
                {uiText("Neste passo (")}
                {position.pool.binStep}
                {uiText(") o menor gatilho é")} {uiText(minTrigger)}
                {uiText("%: abaixo disso ele valeria menos de")}{" "}
                {uiText(AUTO_GRID_TRIGGER_MIN_BINS)} {uiText("bins.")}
              </small>
            )}
            {autoGridNoSmallTrigger(position.pool.binStep) && (
              <small role="note">
                {uiText("Neste passo (")}
                {position.pool.binStep}
                {uiText(") nenhum gatilho de 1% a 4% vale")}{" "}
                {uiText(AUTO_GRID_TRIGGER_MIN_BINS)}{" "}
                {uiText("bins: a lista começa em 5%.")}
              </small>
            )}
            {typeof draft.trigger === "number" &&
              autoGridEqualBinsText(draft.trigger, position.pool.binStep) && (
                <WarnNote>
                  {uiText(
                    autoGridEqualBinsText(draft.trigger, position.pool.binStep),
                  )}
                </WarnNote>
              )}
          </label>
          <label className="field-label">
            {uiText("Refazer acima do topo (%)")}
            <input
              type="number"
              min={AUTO_GRID_REBUILD_PERCENT_MIN}
              max={AUTO_GRID_REBUILD_PERCENT_MAX}
              step={0.5}
              value={draft.rebuildAbovePercent}
              disabled={busy}
              onChange={(e) =>
                setDraft({
                  ...draft,
                  rebuildAbovePercent: Number(e.target.value),
                })
              }
            />
          </label>
          <label className="field-label">
            {uiText("… ou minutos acima (0 desliga)")}
            <input
              type="number"
              min={0}
              max={AUTO_GRID_REBUILD_MINUTES_MAX}
              step={1}
              value={draft.rebuildAboveMinutes}
              disabled={busy}
              onChange={(e) =>
                setDraft({
                  ...draft,
                  rebuildAboveMinutes: Math.round(Number(e.target.value)),
                })
              }
            />
          </label>
          <label className="field-label">
            {uiText("Histerese (bins)")}
            <input
              type="number"
              min={0}
              max={AUTO_GRID_HYSTERESIS_MAX_BINS}
              step={1}
              aria-invalid={!hysteresisValid}
              value={draft.hysteresisBins}
              disabled={busy}
              onChange={(e) =>
                setDraft({
                  ...draft,
                  hysteresisBins: Number(e.target.value),
                })
              }
            />
          </label>
          <label className="field-label">
            {uiText("Formato")}
            <select
              value={draft.shape}
              disabled={busy}
              onChange={(e) =>
                setDraft({
                  ...draft,
                  shape:
                    e.target.value === "bidask-spot" ? "bidask-spot" : "bidask",
                })
              }
            >
              {AUTO_GRID_SHAPES.map((shape) => (
                <option key={shape} value={shape}>
                  {uiText(AUTO_GRID_SHAPE_LABELS[shape])}
                  {shape === "bidask-spot" ? " (50/50)" : ""}
                </option>
              ))}
            </select>
            <small>
              {uiText(AUTO_GRID_SHAPE_NOTES[draft.shape])}{" "}
              {uiText(
                "Vale a partir do próximo rebalanceamento ou da próxima vez que a faixa for refeita; a posição fica como está até lá.",
              )}
            </small>
          </label>
          <button
            type="button"
            className="button small save-action"
            disabled={busy || !hysteresisValid || !dirty}
            aria-busy={busy}
            onClick={() => {
              const changed: GridPatch = changedFields(
                draft,
                base,
                GRID_FIELDS,
              );
              // Choosing a price value is what moves a legacy rule to the
              // price trigger (the engine writes the mode with it).
              if (draft.trigger !== base.trigger && draft.trigger !== "keep") {
                changed.triggerPercent = draft.trigger;
                changed.triggerMode = "price";
              }
              if (draft.shape !== base.shape) changed.shape = draft.shape;
              // The form closes when the engine took it: refused, what was
              // typed stays to be corrected or sent again.
              if (!Object.keys(changed).length) setStored(closeEditor);
              else
                void run("settings", () =>
                  onCommand({ command: "grid-settings", grid: changed }),
                ).then((saved) => {
                  if (saved) setStored(closeEditor);
                });
            }}
          >
            <FloppyDisk size={16} aria-hidden="true" />{" "}
            {acting === "settings" ? uiText("Salvando…") : uiText("Salvar")}
          </button>
          <small className="follow-limits-summary">
            {legacy
              ? uiText(
                  "Escolher um gatilho em preço troca o gatilho antigo (distância até a borda) por ele; o rebalanceamento seguinte já usa a regra nova a partir do preço do último rebalanceamento. ",
                )
              : uiText(
                  "Cai X% / sobe X/2% do preço do último rebalanceamento; cada rebalanceamento recomeça a conta. ",
                )}
            {uiText("A largura não muda com a posição aberta, por enquanto.")}
          </small>
          <small
            className="follow-limits-summary"
            role={hysteresisValid ? undefined : "alert"}
          >
            {hysteresisValid
              ? draft.hysteresisBins
                ? uiText(
                    `Histerese de ${draft.hysteresisBins} bin${draft.hysteresisBins === 1 ? "" : "s"}: depois de um rebalanceamento, o próximo no sentido contrário só sai com o preço ${draft.hysteresisBins} bin${draft.hysteresisBins === 1 ? "" : "s"} além do gatilho normal; no mesmo sentido, nada muda. Evita o vai e vem quando o preço oscila perto do gatilho (cada rebalanceamento paga taxas).`,
                  )
                : uiText(
                    "Histerese: 0 desliga (os dois gatilhos valem como sempre).",
                  )
              : uiText(
                  `Histerese: um número inteiro de 0 a ${AUTO_GRID_HYSTERESIS_MAX_BINS} bins.`,
                )}
          </small>
          {draftRebuild && (
            <WarnNote className="follow-limits-summary">
              {uiText(
                `${draftRebuild[0].toUpperCase()}${draftRebuild.slice(1)}.`,
              )}
            </WarnNote>
          )}
        </div>
      )}
      {ending && (
        <div className="auto-grid-end">
          <small>
            {uiText("Desligar tira o")} {name}{" "}
            {uiText(
              "desta posição: nada mais é rebalanceado e a posição fica como está (sair continua sendo sacar).",
            )}
          </small>
          {transitWarning && (
            <WarnNote role="alert">{uiText(transitWarning)}</WarnNote>
          )}
          <label className="range-follow-opt-in">
            <input
              type="checkbox"
              checked={release}
              onChange={(e) => setRelease(e.target.checked)}
            />
            <span>
              <small>
                {uiText("Tirar")} {gridToken.symbol}{" "}
                {uiText(
                  "da lista “Não vender” (as rotinas do bot voltam a poder vendê-lo)",
                )}
              </small>
            </span>
          </label>
          <button
            type="button"
            className="button small danger"
            disabled={busy}
            onClick={() =>
              void run("end", () =>
                onCommand({
                  command: "grid-end",
                  ...(release ? { release: true } : {}),
                }),
              ).then((ended) => {
                if (ended) setEnding(false);
              })
            }
          >
            {acting === "end" ? (
              uiText("Desligando…")
            ) : (
              <>
                {uiText("Confirmar: desligar")} {name}
              </>
            )}
          </button>
        </div>
      )}
      {exitDialog &&
        inBody(
          <ExitSellDialog
            name={name}
            state={exitDialog}
            busy={exitSending}
            hidden={hidden}
            failure={exitRefused}
            onConfirm={(preview) => void confirmExit(preview)}
            onRetry={() => void openExit()}
            onClose={closeExit}
          />,
        )}
      {dialog &&
        inBody(
          <RebalanceNowDialog
            name={name}
            state={dialog}
            busy={sending}
            hidden={hidden}
            failure={refused}
            onConfirm={(preview) => void confirmRebalance(preview)}
            onRetry={() => void openRebalance()}
            onClose={closeRebalance}
          />,
        )}
    </section>
  );
}
