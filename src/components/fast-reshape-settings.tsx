"use client";
import { uiText } from "@/lib/i18n";
import { useState } from "react";
import { Lightning, X } from "@phosphor-icons/react";
import {
  strategies,
  strategyLabels,
  strategyDescriptions,
} from "@/lib/strategies";
import type { FastReshapePreset } from "@/lib/fast-reshape";

export function FastReshapeSettings({
  preset,
  onSave,
  onClose,
}: {
  preset: FastReshapePreset | null;
  onSave: (preset: FastReshapePreset) => void;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState<FastReshapePreset>(
    preset || { strategy: "spot", mode: "full" },
  );
  const [error, setError] = useState("");
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <section
        className="dialog fast-reshape-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="fast-reshape-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="dialog-heading">
          <div>
            <span className="eyebrow">{uiText("Preset padrão")}</span>
            <h2 id="fast-reshape-title">
              <Lightning size={25} /> {uiText("Fast reshape")}
            </h2>
          </div>
          <button
            type="button"
            className="icon-button"
            aria-label={uiText("Fechar preset de Fast reshape")}
            onClick={onClose}
          >
            <X size={22} />
          </button>
        </div>
        <label className="field-label">
          {uiText("Distribuição")}
          <select
            value={draft.strategy}
            onChange={(e) =>
              setDraft({
                ...draft,
                strategy: e.target.value as FastReshapePreset["strategy"],
              })
            }
          >
            {strategies.map((strategy) => (
              <option key={strategy} value={strategy}>
                {uiText(strategyLabels[strategy])}
              </option>
            ))}
          </select>
          <small>{uiText(strategyDescriptions[draft.strategy])}</small>
        </label>
        <label className="field-label">
          {uiText("Aplicar preset")}
          <select
            value={draft.mode}
            onChange={(e) =>
              setDraft({
                ...draft,
                mode: e.target.value as FastReshapePreset["mode"],
              })
            }
          >
            <option value="full">{uiText("Faixa inteira · atômico")}</option>
            <option value="blocks">
              {uiText("Por blocos · uma rampa só")}
            </option>
          </select>
          {draft.mode === "blocks" && (
            <small>
              {uiText(
                "Uma rampa só na faixa inteira, em várias transações; se um bloco falhar, tento de novo sozinho. Com token de taxa de transferência, cada bloco tem a sua rampa.",
              )}
            </small>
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
            try {
              onSave(draft);
            } catch {
              setError("Não foi possível salvar o preset neste navegador.");
            }
          }}
        >
          {uiText("Salvar preset padrão")}
        </button>
      </section>
    </div>
  );
}
