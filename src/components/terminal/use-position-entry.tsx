"use client";
import { useState, type Dispatch, type SetStateAction } from "react";
import { api } from "@/lib/terminal-api";
import { entryAmountText, type EntrySuggestion } from "@/lib/position-entry";
import type { PositionEntryView } from "@/lib/position-entry-io";
import type { Position } from "@/lib/types";
import {
  PositionEntryControl,
  type EntryChange,
} from "../position-entry-control";

/** "Entrada" of the card and the table's drawer (position-entry.ts): the
 * save/clear goes to the engine, then the portfolio is read again so every
 * PnL on the page counts from it. */
export function usePositionEntry({
  account,
  hidden,
  notify,
  refresh,
  setError,
}: {
  account: { address: string } | null;
  hidden: boolean;
  notify: (text: string) => void;
  refresh: () => Promise<void>;
  setError: Dispatch<SetStateAction<string>>;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  async function changeEntry(position: Position, entry: EntryChange) {
    if (!account) return;
    setBusy(position.address);
    try {
      await api("position-entry", {
        pool: position.pool.address,
        position: position.address,
        entry,
      });
      await refresh();
      notify(
        entry
          ? `Entrada: ${entryAmountText(Number(entry.amount), entry.currency)}.`
          : "Entrada limpa: PnL pelo colocado calculado.",
      );
    } catch (error) {
      setError(
        error instanceof Error
          ? error.message
          : "Não foi possível salvar a Entrada.",
      );
    } finally {
      setBusy(null);
    }
  }
  const entryControl = (p: Position) => (
    <PositionEntryControl
      position={p}
      busy={busy === p.address}
      disabled={!account}
      hidden={hidden}
      onSave={(entry) => void changeEntry(p, entry)}
      loadSuggestion={async (): Promise<EntrySuggestion | undefined> =>
        (await api<PositionEntryView>(`position-entry?position=${p.address}`))
          .suggestion
      }
    />
  );
  return { entryControl };
}
