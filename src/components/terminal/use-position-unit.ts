"use client";
import { useEffect, useMemo, useState } from "react";
import type { Dispatch, SetStateAction } from "react";
import { api } from "@/lib/terminal-api";
import type { PositionUnit } from "@/lib/position-unit";
import type { Position } from "@/lib/types";
import { KIND_LABEL } from "@/lib/world-panel";
import type { KindOf, PanelKind } from "@/lib/position-kind";
import { drawerDiscardText, type DrawerEdits } from "../position-drawer";

type Choices = Record<string, PositionUnit>;

/** The positions as read, with the units chosen in this visit laid over
 * until a read brings them: a choice shows at once, and a read that left
 * before it never takes it back. */
export function useUnitChoices(read: Position[]) {
  const [choices, setChoices] = useState<Choices>({});
  const positions = useMemo(
    () =>
      read.map((p) =>
        choices[p.address] ? { ...p, unit: choices[p.address] } : p,
      ),
    [read, choices],
  );
  useEffect(() => {
    setChoices((before) => {
      const waiting = Object.entries(before).filter(
        ([address, unit]) =>
          read.find((p) => p.address === address)?.unit !== unit,
      );
      return waiting.length === Object.keys(before).length
        ? before
        : Object.fromEntries(waiting);
    });
  }, [read]);
  return { positions, setChoices };
}

/** "SOL | USD" of a card (position-unit.ts): the panel counts the position
 * in the new unit at once and saves the choice in the engine; one that is not
 * saved goes back. */
export function positionUnitChange({
  account,
  kindOf,
  notify,
  openDrawerEdits,
  panelKind,
  setChoices,
  setError,
}: {
  account: { address: string } | null;
  kindOf: KindOf;
  notify: (text: string) => void;
  openDrawerEdits: DrawerEdits;
  /** The open tab's type: one of a single world stops listing the position
   * that left it, and the notice says where it went. */
  panelKind: PanelKind;
  setChoices: Dispatch<SetStateAction<Choices>>;
  setError: Dispatch<SetStateAction<string>>;
}) {
  return async function changeUnit(position: Position, unit: PositionUnit) {
    if (!account) return;
    const kind = kindOf(position.address);
    const label = kind === "manual" ? undefined : KIND_LABEL[kind];
    const leaves = !!label && panelKind !== "all";
    if (
      leaves &&
      openDrawerEdits.any() &&
      !window.confirm(drawerDiscardText(position.pool.name))
    )
      return;
    const word = unit === "usd" ? "dólar" : "SOL";
    setChoices((before) => ({ ...before, [position.address]: unit }));
    try {
      await api("position-unit", {
        pool: position.pool.address,
        position: position.address,
        unit,
      });
      notify(
        `${position.pool.name} agora conta em ${word}.${
          leaves
            ? ` Está na aba ${unit === "usd" ? "Dólar" : "SOL"} · ${label}.`
            : ""
        }`,
      );
    } catch (error) {
      setChoices((before) => {
        const rest = { ...before };
        delete rest[position.address];
        return rest;
      });
      setError(
        error instanceof Error
          ? error.message
          : "Não foi possível salvar a escolha.",
      );
    }
  };
}
