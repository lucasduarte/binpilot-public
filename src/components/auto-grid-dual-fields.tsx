"use client";
import { uiText } from "@/lib/i18n";
import {
  DUAL_DAILY_BUDGET_DEFAULT_SOL,
  DUAL_DAILY_BUDGET_MAX_SOL,
  DUAL_HYSTERESIS_MAX_BINS,
  DUAL_REBUILD_MINUTES_MAX,
  DUAL_REBUILD_PERCENT_MAX,
  DUAL_REBUILD_PERCENT_MIN,
  DUAL_TRIGGER_MAX_PERCENT_DOWN,
  DUAL_TRIGGER_MAX_PERCENT_UP,
  DUAL_TRIGGER_MIN_PERCENT,
  dualSolReserveSol,
} from "@/lib/auto-grid-dual-policy";
import {
  DUAL_AUTO_TRIGGER_MAX_PERCENT,
  DUAL_AUTO_TRIGGER_MIN_PERCENT,
  dualAutoTriggerNotes,
  type DualAutoNotice,
} from "@/lib/auto-grid-dual-auto-rebalance";
import {
  DUAL_AUTO_EXPLAIN,
  DUAL_ONE_SIDE_AUTO_OFF_NOTE,
  dualHysteresisText,
  dualNumber,
  DUAL_SHAPE_CHOICES,
  dualFieldsShown,
  dualFormAutoNotice,
  dualEmptySide,
  dualMaxWidthsNote,
  dualSideNote,
  type DualBalances,
  type DualForm,
  type DualShapeKind,
} from "@/lib/auto-grid-dual-view";
import { DUAL_FOLLOW_BLOCK_REMEMBER } from "@/lib/auto-grid-dual-result-view";
import { SOL_MINT } from "@/lib/quote";
import { DecimalTextInput } from "./decimal-field";

/** The fields of the Auto Grid dual, shared by the opening and by the
 * "Ajustar" of a running position. The token X is ALWAYS on top and the
 * token Y always below, as they are in the pool (X above the price, Y below
 * it), each with its name beside the field. Nothing here validates: the
 * problems come from auto-grid-dual-view.ts / the policy and are shown by the
 * caller. */

type Symbols = { x: string; y: string };
type PoolLike = {
  binStep: number;
  x: { symbol: string; mint?: string };
  y: { symbol: string; mint?: string };
};
export type DualFieldsChange = (patch: Partial<DualForm>) => void;

/** The two sides, X on top and Y below: each with its percent (and, in the
 * opening, the amount of the token with the wallet's balance and a "máx"). */
export function DualSideFields({
  form,
  onChange,
  pool,
  disabled,
  hidden,
  amounts,
}: {
  form: DualForm;
  onChange: DualFieldsChange;
  pool: PoolLike;
  disabled?: boolean;
  /** The panel's hidden-values mode: balances are not shown. */
  hidden?: boolean;
  /** Present in the opening only. `balances`: undefined while reading, null
   * when unreadable. */
  amounts?: {
    balances: DualBalances | null | undefined;
    max: { x: string; y: string } | undefined;
  };
}) {
  const side = (which: "x" | "y") => {
    const up = which === "x";
    const symbol = pool[which].symbol;
    const field = up ? "abovePercent" : "belowPercent";
    const note = dualSideNote(up ? "up" : "down", form[field], pool.binStep);
    const balance = amounts?.balances?.[which];
    // Opening only: this side was left at 0 (a dual of a single token).
    const emptied = !!amounts && dualEmptySide(form) === which;
    return (
      <fieldset className={`dual-side dual-side-${which}`} key={which}>
        <legend>
          <strong>{symbol}</strong>{" "}
          <span>
            {up ? uiText("acima do preço") : uiText("abaixo do preço")}
          </span>
        </legend>
        <div className="dual-side-fields">
          {amounts && (
            <label className="field-label">
              {uiText("Quantidade de")} {symbol}
              <span className="dual-amount">
                <DecimalTextInput
                  value={up ? form.amountX : form.amountY}
                  onChange={(text) =>
                    onChange(up ? { amountX: text } : { amountY: text })
                  }
                  disabled={disabled}
                  placeholder="0.00"
                  aria-label={uiText(`Quantidade de ${symbol}`)}
                />
                <button
                  type="button"
                  className="button small"
                  disabled={disabled || hidden || !amounts.max}
                  title={
                    hidden
                      ? uiText(
                          "Desligue o modo oculto para usar o máx (ele escreve o saldo no campo)",
                        )
                      : pool[which].mint === SOL_MINT
                        ? uiText(
                            `Saldo menos a reserva de ${dualSolReserveSol()} SOL e uma estimativa de aluguel e taxas: o motor confere a reserva depois do plano`,
                          )
                        : uiText("Todo o saldo")
                  }
                  onClick={() =>
                    amounts.max &&
                    onChange(
                      up
                        ? { amountX: amounts.max.x }
                        : { amountY: amounts.max.y },
                    )
                  }
                >
                  {uiText("máx")}
                </button>
              </span>
              <small>
                {uiText("Saldo na carteira:")}{" "}
                {amounts.balances === undefined
                  ? uiText("lendo…")
                  : amounts.balances === null || balance === undefined
                    ? uiText("indisponível")
                    : hidden
                      ? "••••••"
                      : uiText(`${balance} ${symbol}`)}
              </small>
            </label>
          )}
          <label className="field-label">
            {up ? uiText("% acima do preço") : uiText("% abaixo do preço")} (
            {symbol})
            <input
              type="text"
              inputMode="decimal"
              autoComplete="off"
              value={form[field]}
              onChange={(e) => onChange({ [field]: e.target.value })}
              disabled={disabled}
              aria-label={uiText(
                `${up ? "% acima do preço" : "% abaixo do preço"} (${symbol})`,
              )}
              aria-invalid={note.problem ? true : undefined}
            />
            <small>
              {note.bins !== undefined
                ? uiText(`${note.bins} bins`)
                : uiText("Informe a largura deste lado.")}
              {emptied && note.bins !== undefined
                ? uiText(" · lado vazio: só define até onde a faixa vai")
                : ""}
            </small>
            {note.problem && (
              <small className="field-error" role="alert">
                {uiText(note.problem)}
              </small>
            )}
          </label>
        </div>
      </fieldset>
    );
  };
  return (
    <div className="dual-sides">
      {uiText(side("x"))}
      {uiText(side("y"))}
      <small className="dual-max" role="note">
        {uiText("Faixa máxima desta pool:")}{" "}
        {uiText(dualMaxWidthsNote(form, pool.binStep))}
      </small>
    </div>
  );
}

/** One shape for both sides. */
export function DualShapeFields({
  form,
  onChange,
  disabled,
  label = "Forma (a mesma nos dois lados)",
}: {
  form: DualForm;
  onChange: DualFieldsChange;
  disabled?: boolean;
  label?: string;
}) {
  const percent = Number(form.bidaskPercent.replace(",", "."));
  const mixOk = Number.isInteger(percent) && percent >= 1 && percent <= 99;
  return (
    <div className="dual-shape">
      <label className="field-label">
        {uiText(label)}
        <select
          value={form.shape}
          disabled={disabled}
          onChange={(e) => onChange({ shape: e.target.value as DualShapeKind })}
        >
          {DUAL_SHAPE_CHOICES.map(([value, label]) => (
            <option key={value} value={value}>
              {uiText(label)}
            </option>
          ))}
        </select>
      </label>
      {form.shape === "mix" && (
        <label className="field-label">
          {uiText("% do Bid-Ask (o resto vai no Spot)")}
          <input
            type="number"
            inputMode="numeric"
            min={1}
            max={99}
            step={1}
            value={form.bidaskPercent}
            disabled={disabled}
            aria-invalid={mixOk ? undefined : true}
            onChange={(e) => onChange({ bidaskPercent: e.target.value })}
          />
          <small>
            {mixOk
              ? uiText(
                  `Bid-Ask ${percent}% + Spot ${100 - percent}% de cada token`,
                )
              : uiText("Um número inteiro de 1 a 99.")}
          </small>
        </label>
      )}
    </div>
  );
}

/** The shape the automatic rebalance redeposits in now ("forma atual"), apart
 * from the opening's: Ajustar changes it WITHOUT rebalancing, and it counts
 * from the next rebalance (automatic or by hand). */
export function DualCurrentShapeFields({
  form,
  onChange,
  disabled,
}: {
  form: DualForm;
  onChange: DualFieldsChange;
  disabled?: boolean;
}) {
  return (
    <DualShapeFields
      label="Forma atual (a dos próximos rebalanceamentos)"
      form={{
        ...form,
        shape: form.currentShape,
        bidaskPercent: form.currentBidaskPercent,
      }}
      onChange={(patch) =>
        onChange({
          ...(patch.shape !== undefined ? { currentShape: patch.shape } : {}),
          ...(patch.bidaskPercent !== undefined
            ? { currentBidaskPercent: patch.bidaskPercent }
            : {}),
        })
      }
      disabled={disabled}
    />
  );
}

/** The automatic rebalance inside the band: the box (ON by default) and its
 * ONE trigger, % of the price, for both ways; the trigger only while it is ON
 * (hidden, its value is kept). Ajustar has no box (`toggle` false): the
 * card's button turns it on and off, and `form.autoRebalance` is that
 * button's state. The engine's own notice (never
 * blocking): a trigger that lets one side pass 130 bins does not fit one
 * transaction there (the third time in a row pauses the rule), with the
 * widest trigger that fits; and the Curve shape, that tends to be deferred
 * for dust. */
export function DualAutoFields({
  form,
  onChange,
  pool,
  disabled,
  notice,
  toggle = true,
  oneSideWarning,
}: {
  form: DualForm;
  onChange: DualFieldsChange;
  pool: PoolLike;
  disabled?: boolean;
  /** The on/off box (the opening's). */
  toggle?: boolean;
  /** The engine's notice for the band in force (Ajustar passes the running
   * rule's own); by default the one for the band the form would open. */
  notice?: DualAutoNotice;
  /** A dual of a single token: the warning said while it is ON
   * (`dualOneSideAutoWarning`); while OFF the box says why it came off. */
  oneSideWarning?: string;
}) {
  const shown = notice ?? dualFormAutoNotice(form, pool.binStep);
  if (!toggle && !form.autoRebalance) return null;
  // The pool's smallest trigger and the bins of the one typed, said ahead of
  // time (the Auto Grid's notes), only while the trigger is shown.
  const triggerNotes = form.autoRebalance
    ? dualAutoTriggerNotes(dualNumber(form.autoTrigger), pool.binStep)
    : [];
  return (
    <div className="dual-auto">
      {toggle ? (
        <label className="range-follow-opt-in">
          <input
            type="checkbox"
            checked={form.autoRebalance}
            disabled={disabled}
            onChange={(e) => onChange({ autoRebalance: e.target.checked })}
          />
          <span>
            <strong>{uiText("Rebalancear automático")}</strong>
            <small>{uiText(DUAL_AUTO_EXPLAIN)}</small>
          </span>
        </label>
      ) : (
        <strong>{uiText("Rebalancear automático")}</strong>
      )}
      {form.autoRebalance && (
        <label className="field-label" data-dual-focus="auto">
          {uiText("Gatilho (% do preço)")}
          <DecimalTextInput
            value={form.autoTrigger}
            onChange={(text) => onChange({ autoTrigger: text })}
            disabled={disabled}
            min={DUAL_AUTO_TRIGGER_MIN_PERCENT}
            max={DUAL_AUTO_TRIGGER_MAX_PERCENT}
          />
          <small>
            {uiText(
              "Um só, para cima e para baixo, contado do último rebalanceamento (ou da abertura). Não pode passar do lado mais estreito da faixa.",
            )}
          </small>
          {triggerNotes.map((line) => (
            <small key={line} role="note" data-testid="dual-auto-trigger-note">
              {uiText(line)}
            </small>
          ))}
        </label>
      )}
      {oneSideWarning &&
        (form.autoRebalance ? (
          <p
            className="dual-auto-defer"
            role="alert"
            data-testid="dual-one-side-auto-warning"
          >
            {uiText(oneSideWarning)}
          </p>
        ) : (
          toggle && (
            <small
              className="follow-limits-summary"
              role="note"
              data-testid="dual-one-side-auto-off"
            >
              {uiText(DUAL_ONE_SIDE_AUTO_OFF_NOTE)}
            </small>
          )
        ))}
      {form.autoRebalance && shown.warning && (
        <p
          className="dual-auto-defer"
          role="note"
          data-max-trigger={shown.maxTriggerPercent}
        >
          {uiText(shown.warning)}
        </p>
      )}
    </div>
  );
}

/** The rule's daily budget in SOL: what its own moves and rebalances may
 * spend in fees, tips and new pool accounts in a day (Brasília); past it the
 * rule pauses until the day turns. The opening's and Ajustar's. */
export function DualBudgetField({
  form,
  onChange,
  disabled,
}: {
  form: DualForm;
  onChange: DualFieldsChange;
  disabled?: boolean;
}) {
  return (
    <label className="field-label dual-budget">
      {uiText("Orçamento diário (SOL)")}
      <DecimalTextInput
        value={form.dailyBudgetSol}
        onChange={(text) => onChange({ dailyBudgetSol: text })}
        disabled={disabled}
        min={0}
        max={DUAL_DAILY_BUDGET_MAX_SOL}
      />
      <small>
        {uiText(
          "Taxas dos movimentos e rebalanceamentos, por dia (meia-noite de Brasília). Sem orçamento, o Auto Grid dual pausa até o dia virar. Padrão",
        )}{" "}
        {uiText(DUAL_DAILY_BUDGET_DEFAULT_SOL)} {uiText("SOL, até")}{" "}
        {uiText(DUAL_DAILY_BUDGET_MAX_SOL)}.
      </small>
    </label>
  );
}

/** For each direction: follow or not, and the trigger; out the top: percent
 * or minutes; hysteresis. A direction's fields show only while it follows
 * (`dualFieldsShown`; hidden, their values are kept). Ajustar has no switches:
 * `form.upFollow` / `form.downFollow` are then the card's buttons' state. */
export function DualDirectionFields({
  form,
  onChange,
  symbols,
  disabled,
  followSwitches = true,
  followBlock,
}: {
  form: DualForm;
  onChange: DualFieldsChange;
  symbols: Symbols;
  disabled?: boolean;
  /** The "Acompanhar" switches (the opening's). A running position changes
   * them with its own buttons, which act at once. */
  followSwitches?: boolean;
  /** The band is too wide to follow (the text says why and what to reduce
   * to): both switches are off and cannot be turned on. */
  followBlock?: string;
}) {
  const blocked = followSwitches && !!followBlock;
  const shown = dualFieldsShown(
    {
      upFollow: form.upFollow && !blocked,
      downFollow: form.downFollow && !blocked,
      autoRebalance: form.autoRebalance,
    },
    followSwitches ? "opening" : "adjust",
  );
  // What the hysteresis typed does (the Auto Grid's explanation).
  const hysteresis = dualHysteresisText(form.hysteresisBins);
  return (
    <div className="dual-directions">
      {blocked && (
        <p className="dual-follow-block" role="note" id="dual-follow-block">
          {uiText(followBlock)}
          <br />
          {uiText(DUAL_FOLLOW_BLOCK_REMEMBER)}
        </p>
      )}
      <div className="dual-direction">
        {followSwitches && (
          <label className="range-follow-opt-in">
            <input
              type="checkbox"
              checked={form.upFollow && !blocked}
              disabled={disabled || blocked}
              aria-describedby={blocked ? "dual-follow-block" : undefined}
              onChange={(e) => onChange({ upFollow: e.target.checked })}
            />
            <span>
              <strong>{uiText("Acompanhar para cima")}</strong>
              <small>
                {uiText(
                  "Quando o preço sobe, a faixa inteira se recentra no preço novo, com as mesmas % e a mesma forma. Sem swap: ao sair por cima a posição está toda em",
                )}{" "}
                {symbols.y} {uiText("e o lado de")} {symbols.x}{" "}
                {uiText(
                  "fica vazio até o preço andar. Desligado: nada acontece ao sair por cima.",
                )}
              </small>
            </span>
          </label>
        )}
        {shown.up && (
          <div className="form-grid">
            <label className="field-label" data-dual-focus="up">
              {uiText("Gatilho para cima (% do preço)")}
              <DecimalTextInput
                value={form.upTrigger}
                onChange={(text) => onChange({ upTrigger: text })}
                disabled={disabled}
                min={DUAL_TRIGGER_MIN_PERCENT}
                max={DUAL_TRIGGER_MAX_PERCENT_UP}
              />
              <small>
                {uiText(
                  "Mexe quando o preço sobe esta % desde a última faixa.",
                )}
              </small>
            </label>
            <label className="field-label">
              {uiText("Para fora por cima: mover a (%)")}
              <DecimalTextInput
                value={form.rebuildAbovePercent}
                onChange={(text) => onChange({ rebuildAbovePercent: text })}
                disabled={disabled}
                min={DUAL_REBUILD_PERCENT_MIN}
                max={DUAL_REBUILD_PERCENT_MAX}
              />
              <small>{uiText("% acima do topo da faixa.")}</small>
            </label>
            <label className="field-label">
              {uiText("… ou após (minutos)")}
              <input
                type="number"
                inputMode="numeric"
                min={0}
                max={DUAL_REBUILD_MINUTES_MAX}
                step={1}
                value={form.rebuildAboveMinutes}
                disabled={disabled}
                onChange={(e) =>
                  onChange({ rebuildAboveMinutes: e.target.value })
                }
              />
              <small>{uiText("acima do topo (0 desliga os minutos)")}</small>
            </label>
          </div>
        )}
      </div>
      <div className="dual-direction">
        {followSwitches && (
          <label className="range-follow-opt-in">
            <input
              type="checkbox"
              checked={form.downFollow && !blocked}
              disabled={disabled || blocked}
              aria-describedby={blocked ? "dual-follow-block" : undefined}
              onChange={(e) => onChange({ downFollow: e.target.checked })}
            />
            <span>
              <strong>{uiText("Acompanhar para baixo")}</strong>
              <small>
                {uiText(
                  "Quando o preço cai, a faixa inteira se recentra no preço novo. Sem swap: ao sair por baixo a posição está toda em",
                )}{" "}
                {symbols.x} {uiText("e o lado de")} {symbols.y}{" "}
                {uiText(
                  "fica vazio até o preço andar. Desligado: nada acontece ao sair por baixo.",
                )}
              </small>
            </span>
          </label>
        )}
        {shown.down && (
          <div className="form-grid">
            <label className="field-label" data-dual-focus="down">
              {uiText("Gatilho para baixo (% do preço)")}
              <DecimalTextInput
                value={form.downTrigger}
                onChange={(text) => onChange({ downTrigger: text })}
                disabled={disabled}
                min={DUAL_TRIGGER_MIN_PERCENT}
                max={DUAL_TRIGGER_MAX_PERCENT_DOWN}
              />
              <small>
                {uiText("Mexe quando o preço cai esta % desde a última faixa.")}
              </small>
            </label>
          </div>
        )}
      </div>
      {shown.hysteresis && (
        <div className="form-grid">
          <label className="field-label">
            {uiText("Histerese (bins, opcional)")}
            <input
              type="number"
              inputMode="numeric"
              min={0}
              max={DUAL_HYSTERESIS_MAX_BINS}
              step={1}
              value={form.hysteresisBins}
              disabled={disabled}
              onChange={(e) => onChange({ hysteresisBins: e.target.value })}
            />
            <small role={hysteresis.valid ? undefined : "alert"}>
              {uiText(hysteresis.text)}
            </small>
          </label>
        </div>
      )}
      {shown.followOffNote && !blocked && (
        <small className="follow-limits-summary" role="note">
          {uiText(shown.followOffNote)}
        </small>
      )}
    </div>
  );
}
