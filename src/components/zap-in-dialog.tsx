"use client";

import { uiText } from "@/lib/i18n";
import { useEffect, useRef, useState } from "react";
import { Lightning, Warning, X } from "@phosphor-icons/react";
import { strategies, strategyLabels } from "@/lib/strategies";
import { cardPrice } from "@/lib/card-format";
import { formatNumber } from "@/lib/display-format";
import { defaultZapInPreset, zapInRange, type ZapInPreset } from "@/lib/zap-in";
import { FAST_OPEN_LABEL, type OpeningSettings } from "@/lib/opening-checks";
import { api } from "@/lib/terminal-api";
import {
  HOOK_RISK_TEXT,
  HOOK_RISK_TITLE,
  hookRiskSymbolsOf,
} from "@/lib/transfer-hook-allowlist";
import type { Pool } from "@/lib/types";
import { TokenPair } from "./token-avatar";
import { PoolWarnings } from "./pool-warnings";
import { OpeningChecks } from "./opening-checks";
import { useLateRead } from "./use-late-read";
import { Modal } from "./modal";
import { DecimalField } from "./decimal-field";

/** Enter in the amount field only moves focus to "Executar · X SOL"; it
 * never executes (the button itself does, on a second Enter or a click).
 * With ⚡ Modo rápido on, Enter executes: `run`, given only while the
 * button itself could. */
export function amountKeyDown(
  event: { key: string; preventDefault: () => void },
  execute: { focus: () => void } | null,
  run?: () => void,
) {
  if (event.key !== "Enter") return;
  event.preventDefault();
  if (run) run();
  else execute?.focus();
}

/** Zap In: the preset editor, or (with a saved preset) the SOL amount and a
 * one-screen review before executing. */
export function ZapInDialog({
  pool: listed,
  preset,
  canFollow,
  busy,
  onSavePreset,
  onConfirm,
  onClose,
}: {
  pool: Pool | null;
  preset: ZapInPreset | null;
  /** Range follow needs the local vault signer. */
  canFollow: boolean;
  busy: boolean;
  onSavePreset: (preset: ZapInPreset) => void;
  /** `widthPercent` may differ from the preset for this execution only.
   * `hookAccepted`: the owner acknowledged the transfer-hook warning of a
   * token of the allowlist (the planner refuses that deposit without it). */
  onConfirm: (
    amountSol: string,
    widthPercent: number,
    hookAccepted?: boolean,
  ) => void;
  onClose: () => void;
}) {
  // The list's price may be minutes old: the range shown is the one of now,
  // as the execution (which reads the pool again) will place it.
  const fresh = useLateRead<{ pool: Pool }>(
    listed ? `pool/${listed.address}` : undefined,
  );
  const pool = listed && (fresh.data?.pool ?? listed);
  const [editing, setEditing] = useState(!preset);
  const [draft, setDraft] = useState<ZapInPreset>(preset || defaultZapInPreset);
  const [amount, setAmount] = useState("");
  // Per-execution range below the price; the preset keeps its own value.
  // Starts from the preset, and again from it each time it is saved.
  const [width, setWidth] = useState(
    String(preset?.widthPercent ?? defaultZapInPreset.widthPercent),
  );
  const widthValue = Number(width.replace(",", "."));
  const widthValid =
    Number.isFinite(widthValue) && widthValue > 0 && widthValue < 100;
  const [error, setError] = useState("");
  let range: ReturnType<typeof zapInRange> | undefined;
  let rangeError = "";
  if (pool && preset && !editing)
    try {
      if (!widthValid) throw new Error("Faixa entre 0 e 100%.");
      range = zapInRange(pool, { ...preset, widthPercent: widthValue });
    } catch (e) {
      rangeError = e instanceof Error ? e.message : "Faixa inválida.";
    }
  const valid = /^\d+(\.\d{1,9})?$/.test(amount.trim()) && Number(amount) > 0;
  const executeButton = useRef<HTMLButtonElement>(null);
  // ⚡ Modo rápido of the connected wallet (opening-checks.ts); unreadable:
  // off, so Enter only moves the focus.
  const [fast, setFast] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    api<OpeningSettings>("opening-settings", undefined, controller.signal)
      .then((settings) => setFast(!!settings.fastOpen))
      .catch(() => undefined);
    return () => controller.abort();
  }, []);
  // A token whose issuer could switch on a transfer hook: no execution (the
  // ⚡ Enter included) before "Entendi o risco", asked again at every Zap In.
  const hookSymbols = pool ? hookRiskSymbolsOf([pool.x, pool.y]) : [];
  // For these tokens only: the read of now may add one to the list's.
  const [hookAcceptedFor, setHookAcceptedFor] = useState("");
  const hookAccepted = hookAcceptedFor === hookSymbols.join(",");
  const hookPending = hookSymbols.length > 0 && !hookAccepted;
  const canExecute = valid && !!range && !busy && !hookPending;
  return (
    <Modal
      className="zap-in-dialog"
      labelledBy="zap-in-title"
      onClose={onClose}
      closable={!busy}
    >
      <div className="dialog-heading">
        <div>
          <span className="eyebrow">
            {editing ? uiText("Preset padrão") : pool?.name}
          </span>
          <h2 id="zap-in-title">
            <Lightning size={24} /> {uiText("Zap In")}
          </h2>
        </div>
        <button
          type="button"
          className="icon-button"
          aria-label={uiText("Fechar Zap In")}
          // Not mid-send: Escape and the backdrop wait as well (closable).
          disabled={busy}
          title={busy ? uiText("Aguarde o envio terminar") : undefined}
          onClick={onClose}
        >
          <X size={22} />
        </button>
      </div>
      {editing ? (
        <>
          <label className="field-label">
            {uiText("Distribuição")}
            <select
              data-autofocus
              value={draft.strategy}
              onChange={(e) =>
                setDraft({
                  ...draft,
                  strategy: e.target.value as ZapInPreset["strategy"],
                })
              }
            >
              {strategies.map((s) => (
                <option key={s} value={s}>
                  {uiText(strategyLabels[s])}
                </option>
              ))}
            </select>
          </label>
          <label className="field-label">
            {uiText("Largura abaixo do preço (%)")}
            <DecimalField
              min={0.1}
              max={99}
              value={draft.widthPercent}
              fallback={defaultZapInPreset.widthPercent}
              onChange={(widthPercent) => setDraft({ ...draft, widthPercent })}
            />
          </label>
          <label className="checkbox-label">
            <input
              type="checkbox"
              checked={draft.followRange}
              onChange={(e) =>
                setDraft({ ...draft, followRange: e.target.checked })
              }
            />
            {uiText(
              "Acompanhar faixa (limites padrão: 10 movimentos, 0.1 SOL/dia, 24 h)",
            )}
          </label>
          {error && (
            <p className="error-banner" role="alert">
              {uiText(error)}
            </p>
          )}
          <button
            type="button"
            className="button primary full"
            onClick={() => {
              if (
                !Number.isFinite(draft.widthPercent) ||
                draft.widthPercent <= 0 ||
                draft.widthPercent >= 100
              )
                return setError("Largura entre 0 e 100%.");
              try {
                onSavePreset(draft);
                // The review that follows executes the preset just saved.
                setWidth(String(draft.widthPercent));
                setEditing(false);
              } catch {
                setError("Não foi possível salvar o preset neste navegador.");
              }
            }}
          >
            {uiText("Salvar preset")}
          </button>
        </>
      ) : (
        pool &&
        preset && (
          <>
            <div className="zap-in-pool">
              <TokenPair pool={pool} />
              <strong>{pool.name}</strong>
              <span>
                {uiText("bs")} {pool.binStep} ·{" "}
                {formatNumber(pool.fee, { maximumFractionDigits: 3 })}%
              </span>
            </div>
            <PoolWarnings address={pool.address} />
            <OpeningChecks address={pool.address} />
            {hookSymbols.length > 0 && (
              <div className="notice amber" role="alert">
                <Warning size={20} aria-hidden="true" />
                <span>
                  <strong>
                    {uiText(`${HOOK_RISK_TITLE} · ${hookSymbols.join(", ")}`)}
                  </strong>{" "}
                  {uiText(HOOK_RISK_TEXT.join(" "))}
                </span>
                <button
                  type="button"
                  disabled={hookAccepted}
                  onClick={() => setHookAcceptedFor(hookSymbols.join(","))}
                >
                  {hookAccepted
                    ? uiText("Risco aceito")
                    : uiText("Entendi o risco")}
                </button>
              </div>
            )}
            <label className="field-label">
              {uiText("Quantidade de SOL")}
              <input
                data-autofocus
                // Also after "Salvar preset" switches to this screen.
                autoFocus
                inputMode="decimal"
                autoComplete="off"
                placeholder="0.0"
                value={amount}
                onChange={(e) => setAmount(e.target.value.replace(",", "."))}
                onKeyDown={(e) =>
                  amountKeyDown(
                    e,
                    executeButton.current,
                    fast && canExecute
                      ? () =>
                          onConfirm(
                            amount.trim(),
                            widthValue,
                            hookSymbols.length > 0,
                          )
                      : undefined,
                  )
                }
              />
              {fast && (
                <small className="muted">
                  {uiText(`${FAST_OPEN_LABEL}: Enter já executa.`)}
                </small>
              )}
            </label>
            <div className="field-label">
              {uiText("Faixa abaixo do preço (%)")}
              <div className="zap-in-width">
                <input
                  inputMode="decimal"
                  aria-label={uiText("Faixa abaixo do preço em %")}
                  value={width}
                  onChange={(e) => setWidth(e.target.value)}
                />
                {[20, 50, 70, 80].map((value) => (
                  <button
                    key={value}
                    type="button"
                    className={widthValue === value ? "chip selected" : "chip"}
                    onClick={() => setWidth(String(value))}
                  >
                    {value}%
                  </button>
                ))}
                {widthValid && widthValue !== preset.widthPercent && (
                  <button
                    type="button"
                    className="text-button"
                    onClick={() =>
                      onSavePreset({ ...preset, widthPercent: widthValue })
                    }
                  >
                    {uiText("Salvar como padrão")}
                  </button>
                )}
              </div>
            </div>
            <dl className="zap-in-review">
              <div>
                <dt>{uiText("Distribuição")}</dt>
                <dd>{uiText(strategyLabels[preset.strategy])}</dd>
              </div>
              <div>
                <dt>{uiText("Faixa")}</dt>
                <dd>
                  {range
                    ? uiText(
                        `−${formatNumber(widthValue, { maximumFractionDigits: 2 })}% · ${range.bins} bins`,
                      )
                    : "—"}
                </dd>
              </div>
              <div>
                <dt>{uiText("Preço")}</dt>
                <dd>
                  {!range
                    ? "—"
                    : fresh.data
                      ? uiText(
                          `${cardPrice(range.minPrice)} – ${cardPrice(range.maxPrice)}`,
                        )
                      : fresh.failed
                        ? uiText(
                            `${cardPrice(range.minPrice)} – ${cardPrice(range.maxPrice)} · preço da lista`,
                          )
                        : uiText("Lendo o preço…")}
                </dd>
              </div>
              <div>
                <dt>{uiText("Acompanhar faixa")}</dt>
                <dd>
                  {preset.followRange
                    ? canFollow
                      ? uiText("Sim")
                      : uiText("Não (exige o cofre local)")
                    : uiText("Não")}
                </dd>
              </div>
            </dl>
            {rangeError && (
              <p className="error-banner" role="alert">
                {uiText(rangeError)}
              </p>
            )}
            <div className="zap-in-actions">
              <button
                type="button"
                className="text-button"
                onClick={() => {
                  setDraft(preset);
                  setEditing(true);
                }}
              >
                {uiText("Editar preset")}
              </button>
              <button
                ref={executeButton}
                type="button"
                className="button primary"
                disabled={!canExecute}
                onClick={() =>
                  onConfirm(amount.trim(), widthValue, hookSymbols.length > 0)
                }
              >
                {busy
                  ? uiText("Preparando…")
                  : uiText(`Executar · ${valid ? amount.trim() : "—"} SOL`)}
              </button>
            </div>
          </>
        )
      )}
    </Modal>
  );
}
