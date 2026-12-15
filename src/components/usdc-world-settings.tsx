"use client";
import { uiText } from "@/lib/i18n";
import { HelpLine } from "./help-line";
import { useState } from "react";
import { DecimalTextInput, decimalFieldValue } from "./decimal-field";
import { SettingsCard, useSettingsSection } from "./settings-group";
import {
  DEFAULT_USDC_STRATEGIES,
  type UsdcWorldSave,
  type UsdcWorldView,
} from "@/lib/usdc-world-constants";

/** The form as typed. */
export type UsdcWorldDraft = {
  enabled: boolean;
  grid: boolean;
  /** Phase 3: sell the pool's token into USDC (needs the grid). */
  sell: boolean;
  maxOpen: string;
  maxTotal: string;
  /** The local buy-token command's largest purchase. */
  maxBuy: string;
};

/** The draft a view starts from: what is SAVED (the environment switch is
 * shown apart, it is not something this form changes). */
export function usdcWorldDraft(view: UsdcWorldView): UsdcWorldDraft {
  return {
    enabled: view.saved?.enabled === true,
    grid: view.saved?.gridEnabled === true,
    sell: view.saved?.sellEnabled === true,
    // Empty = no limit (the caps are optional).
    maxOpen: view.saved?.maxOpenUsd ? String(view.saved.maxOpenUsd) : "",
    maxTotal: view.saved?.maxTotalUsd ? String(view.saved.maxTotalUsd) : "",
    maxBuy: view.saved?.maxBuyUsd ? String(view.saved.maxBuyUsd) : "",
  };
}

/** An optional cap as typed: empty = 0 (no limit, removes a saved cap), a
 * number above zero = the cap; anything else is `undefined` (to fix). */
const capOf = (text: string) => {
  if (!text.trim()) return 0;
  const { value, error } = decimalFieldValue(text);
  return !error && value !== undefined && value > 0 ? value : undefined;
};

/** What is posted, or the field to fix (pt-BR, as the other settings forms). */
export function usdcWorldSavePayload(draft: UsdcWorldDraft): UsdcWorldSave {
  const maxOpenUsd = capOf(draft.maxOpen);
  if (maxOpenUsd === undefined)
    throw new Error(
      "Limite por posição: deixe vazio (sem limite) ou informe um valor em US$ maior que zero.",
    );
  const maxTotalUsd = capOf(draft.maxTotal);
  if (maxTotalUsd === undefined)
    throw new Error(
      "Limite total: deixe vazio (sem limite) ou informe um valor em US$ maior que zero.",
    );
  const maxBuyUsd = capOf(draft.maxBuy);
  if (maxBuyUsd === undefined)
    throw new Error(
      "Limite por compra: deixe vazio (sem limite) ou informe um valor em US$ maior que zero.",
    );
  return {
    enabled: draft.enabled,
    gridEnabled: draft.enabled && draft.grid,
    // The sale needs the world and the grid on: never saved on without them.
    sellEnabled: draft.enabled && draft.grid && draft.sell,
    maxOpenUsd,
    maxTotalUsd,
    maxBuyUsd,
    strategies: [...DEFAULT_USDC_STRATEGIES],
  };
}

/** The effective state in one line. */
export function usdcWorldStatusLine(view: UsdcWorldView) {
  const world = !view.enabled
    ? "desligadas"
    : view.envOn
      ? "ligado pelo ambiente (BINPILOT_USDC_WORLD=on)"
      : "ligadas";
  return `Pools em dólar ${world} · Auto Grid ${view.grid ? "ligado" : "desligado"}`;
}

/** "Pools em dólar (USDC)" (Configurações): the owner's switches and caps of
 * the dollar world. Off by default. Presentational: the parent posts the
 * payload (`usdc-world` route) and passes the new view back. */
export function UsdcWorldSettings({
  state,
  onSave,
  busy = false,
  canEdit = true,
  error = "",
  message = "",
}: {
  state: UsdcWorldView;
  /** Called with the checked payload; the parent saves it. */
  onSave: (payload: UsdcWorldSave) => Promise<void> | void;
  busy?: boolean;
  /** Only the vault's owner session changes it. */
  canEdit?: boolean;
  /** Server refusal or save result to show under the form. */
  error?: string;
  message?: string;
}) {
  const [draft, setDraft] = useState(() => usdcWorldDraft(state));
  const [problem, setProblem] = useState("");
  const locked = busy || !canEdit;
  const worldOn = state.envOn || draft.enabled;
  async function submit() {
    if (locked) return;
    let payload: UsdcWorldSave;
    try {
      payload = usdcWorldSavePayload(draft);
      setProblem("");
    } catch (cause) {
      const text =
        cause instanceof Error ? cause.message : "Valores inválidos.";
      setProblem(text);
      throw new Error(text);
    }
    await onSave(payload);
  }
  useSettingsSection({
    label: "Pools em dólar",
    dirty: () =>
      !locked &&
      JSON.stringify(draft) !== JSON.stringify(usdcWorldDraft(state)),
    save: submit,
  });
  return (
    <SettingsCard
      title={uiText("Pools em dólar (USDC)")}
      status={state.enabled ? "Ligadas" : "Desligadas"}
    >
      <form
        className="connection-settings"
        onSubmit={(event) => event.preventDefault()}
      >
        <p className="muted">
          {uiText(
            "Pools TOKEN-USDC, só Auto Grid, tudo em US$ e separado do mundo SOL (taxas e aluguel continuam em SOL). Desligadas por padrão e fica em teste: 5 a 10 dólares primeiro.",
          )}
        </p>
        <label className="checkbox-label">
          <input
            type="checkbox"
            checked={worldOn}
            disabled={locked || state.envOn}
            onChange={(e) =>
              setDraft({
                ...draft,
                enabled: e.target.checked,
                grid: e.target.checked && draft.grid,
                sell: e.target.checked && draft.grid && draft.sell,
              })
            }
          />
          {uiText("Pools em dólar (USDC)")}
        </label>
        <label className="checkbox-label">
          <input
            type="checkbox"
            checked={worldOn && draft.grid}
            disabled={locked || !worldOn}
            onChange={(e) =>
              setDraft({
                ...draft,
                grid: e.target.checked,
                sell: e.target.checked && draft.sell,
              })
            }
          />
          {uiText("Auto Grid nas pools em dólar (fase 2)")}
        </label>
        <div className="form-grid">
          <label className="field-label">
            {uiText("Limite por posição (US$, opcional)")}
            <DecimalTextInput
              value={draft.maxOpen}
              min={0}
              placeholder={uiText("sem limite")}
              disabled={locked}
              onChange={(maxOpen) => setDraft({ ...draft, maxOpen })}
            />
          </label>
          <label className="field-label">
            {uiText("Limite total (US$, opcional)")}
            <DecimalTextInput
              value={draft.maxTotal}
              min={0}
              placeholder={uiText("sem limite")}
              disabled={locked}
              onChange={(maxTotal) => setDraft({ ...draft, maxTotal })}
            />
          </label>
          <label className="field-label">
            {uiText("Limite por compra no comando buy-token (US$, opcional)")}
            <DecimalTextInput
              value={draft.maxBuy}
              min={0}
              placeholder={uiText("sem limite")}
              disabled={locked}
              onChange={(maxBuy) => setDraft({ ...draft, maxBuy })}
            />
          </label>
        </div>
        <label className="checkbox-label">
          <input
            type="checkbox"
            checked={worldOn && draft.grid && draft.sell}
            disabled={locked || !worldOn || !draft.grid}
            onChange={(e) => setDraft({ ...draft, sell: e.target.checked })}
          />
          {uiText("Venda em USDC nas pools em dólar (fase 3)")}
        </label>
        <HelpLine line="Vende o token dessas pools em USDC, nunca em SOL. Em teste: comece com 5 a 10 dólares.">
          {uiText(
            "Liga o Zap Out, o Coletar + vender, o TP/SL e a varredura da carteira para o token dessas pools: vendem em USDC, nunca em SOL. Desligada por padrão e fica em teste: começar com 5 a 10 dólares. Sem ela, os botões de venda não aparecem nas pools em dólar (o comando explícito de emergência continua valendo).",
          )}
        </HelpLine>
        <p className="muted" role="status">
          {uiText("Agora:")} {uiText(usdcWorldStatusLine(state))}{" "}
          {uiText("· limite por posição")}{" "}
          {state.maxOpenUsd
            ? uiText(`US$ ${state.maxOpenUsd}`)
            : uiText("sem limite")}{" "}
          {uiText("· total")}{" "}
          {state.maxTotalUsd
            ? uiText(`US$ ${state.maxTotalUsd}`)
            : uiText("sem limite")}{" "}
          {uiText("· por compra")}{" "}
          {state.maxBuyUsd
            ? uiText(`US$ ${state.maxBuyUsd}`)
            : uiText("sem limite")}{" "}
          {uiText("· estratégia: Auto Grid · venda em USDC")}{" "}
          {state.sell ? uiText("ligada") : uiText("desligada")}
        </p>
        {state.envOn && (
          <p className="muted">
            {uiText(
              "Ligado pelo ambiente (BINPILOT_USDC_WORLD=on): a chave acima não desliga; só reiniciar sem a variável.",
            )}
          </p>
        )}
        {!canEdit && <p className="muted">{uiText("Cofre bloqueado.")}</p>}
        {(problem || error) && (
          <div className="error-banner" role="alert">
            {uiText(problem || error)}
          </div>
        )}
        {message && (
          <p className="muted" role="status">
            {uiText(message)}
          </p>
        )}
      </form>
    </SettingsCard>
  );
}
