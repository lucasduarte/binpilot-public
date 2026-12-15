"use client";
import { uiText } from "@/lib/i18n";
import { useEffect, useState } from "react";
import { api } from "@/lib/terminal-api";
import type { UsdcWorldSave, UsdcWorldView } from "@/lib/usdc-world-constants";
import { UsdcWorldSettings } from "./usdc-world-settings";

/** "Pools em dólar (USDC)" in the settings dialog: reads the switch from the
 * `usdc-world` route and saves through it (a recent password is asked for, as
 * for the other sensitive settings: `api` retries once after it). The parent
 * is told the new state, so the wizard and the lists follow at once. */
export function UsdcWorldSection({
  canEdit,
  onState,
}: {
  canEdit: boolean;
  onState: (view: UsdcWorldView) => void;
}) {
  const [view, setView] = useState<UsdcWorldView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  useEffect(() => {
    let live = true;
    api<UsdcWorldView>("usdc-world")
      .then((next) => live && setView(next))
      .catch((cause) =>
        live
          ? setError(
              cause instanceof Error
                ? cause.message
                : "Não foi possível ler as pools em dólar.",
            )
          : undefined,
      );
    return () => {
      live = false;
    };
  }, []);
  async function save(payload: UsdcWorldSave) {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const next = await api<UsdcWorldView>("usdc-world", payload);
      setView(next);
      onState(next);
      setMessage("Pools em dólar salvas.");
    } catch (cause) {
      const text =
        cause instanceof Error
          ? cause.message
          : "Não foi possível salvar as pools em dólar.";
      setError(text);
      throw new Error(text);
    } finally {
      setBusy(false);
    }
  }
  if (!view)
    return error ? (
      <p className="muted" role="alert">
        {uiText("Pools em dólar (USDC):")} {uiText(error)}
      </p>
    ) : null;
  return (
    <UsdcWorldSettings
      // A new draft after each save (what is stored, not what was typed).
      key={JSON.stringify(view.saved ?? null)}
      state={view}
      onSave={save}
      busy={busy}
      canEdit={canEdit}
      error={error}
      message={message}
    />
  );
}
