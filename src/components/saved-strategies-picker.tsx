"use client";

import { uiText } from "@/lib/i18n";
import { useEffect, useState } from "react";
import {
  readSavedStrategies,
  withSavedStrategy,
  withoutSavedStrategy,
  writeSavedStrategies,
  type SavedStrategy,
} from "@/lib/saved-strategies";

/** "Estratégias salvas" (saved-strategies.ts): pick one to fill the form,
 * save what is on screen under a name, delete the one picked. Used by the
 * Nova posição and the Simulador; each turns the entry into its fields. */
export function SavedStrategiesPicker({
  current,
  describe,
  onPick,
  disabled,
}: {
  /** What "Salvar" keeps, or a reason it cannot. */
  current: () => Omit<SavedStrategy, "name"> | string;
  /** A one-line text of an entry (the option's tooltip). */
  describe: (entry: SavedStrategy) => string;
  /** Fills the form; may return a note (what could not be carried). */
  onPick: (entry: SavedStrategy) => string | void;
  disabled?: boolean;
}) {
  const [list, setList] = useState<SavedStrategy[]>([]);
  const [picked, setPicked] = useState("");
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState("");
  const [problem, setProblem] = useState("");
  const [note, setNote] = useState("");
  // Read after mounting: the server render has no storage.
  useEffect(() => setList(readSavedStrategies(() => localStorage)), []);
  const store = (next: SavedStrategy[]) => {
    setList(next);
    writeSavedStrategies(() => localStorage, next);
  };
  const save = () => {
    const now = current();
    if (typeof now === "string") {
      setProblem(now);
      return;
    }
    if (!name.trim()) {
      setProblem("Dê um nome.");
      return;
    }
    store(withSavedStrategy(list, { ...now, name }));
    setPicked(name.trim());
    setNaming(false);
    setName("");
    setProblem("");
  };
  return (
    <div className="saved-strategies">
      <label className="saved-strategies-pick">
        <span>{uiText("Estratégias salvas")}</span>
        <select
          value=""
          disabled={disabled || !list.length}
          onChange={(e) => {
            const entry = list.find((s) => s.name === e.target.value);
            if (!entry) return;
            setPicked(entry.name);
            setProblem("");
            setNote(onPick(entry) || "");
          }}
        >
          <option value="">
            {list.length ? uiText("Escolher…") : uiText("Nenhuma ainda")}
          </option>
          {list.map((entry) => (
            <option
              key={entry.name}
              value={entry.name}
              title={uiText(describe(entry))}
            >
              {entry.name}
            </option>
          ))}
        </select>
      </label>
      {naming ? (
        <span className="saved-strategies-name">
          <input
            autoFocus
            value={name}
            maxLength={40}
            placeholder={uiText("Nome da estratégia")}
            aria-label={uiText("Nome da estratégia")}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                save();
              }
              if (e.key === "Escape") setNaming(false);
            }}
          />
          <button type="button" className="button small" onClick={save}>
            {uiText("Salvar")}
          </button>
          <button
            type="button"
            className="text-button"
            onClick={() => {
              setNaming(false);
              setProblem("");
            }}
          >
            {uiText("Cancelar")}
          </button>
        </span>
      ) : (
        <button
          type="button"
          className="button small"
          disabled={disabled}
          onClick={() => {
            setNaming(true);
            setName(picked);
          }}
          title={uiText(
            "Guarda lado, faixa, formato e rebalanceamento com um nome, neste navegador",
          )}
        >
          {uiText("Salvar atual")}
        </button>
      )}
      {picked && !naming && list.some((s) => s.name === picked) && (
        <button
          type="button"
          className="text-button"
          onClick={() => {
            store(withoutSavedStrategy(list, picked));
            setPicked("");
          }}
        >
          {uiText("Apagar “")}
          {uiText(picked)}”
        </button>
      )}
      {problem && (
        <small className="field-error" role="alert">
          {uiText(problem)}
        </small>
      )}
      {note && !problem && (
        <small className="muted" role="status">
          {uiText(note)}
        </small>
      )}
    </div>
  );
}
