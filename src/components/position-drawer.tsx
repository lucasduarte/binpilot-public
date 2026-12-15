"use client";
import { uiText } from "@/lib/i18n";
import {
  createContext,
  useContext,
  useEffect,
  useId,
  useState,
  type ReactNode,
} from "react";
import { PanelErrorBoundary } from "./panel-error-boundary";

/** The open positions table: a click on a row opens its controls (the
 * drawer under it), one drawer at a time. Opening another row's drawer
 * closes the open one, and the row clicked moves up by that drawer's
 * height: the second click of a double click lands where the new drawer
 * now is, and the drafts of the closed one (TP/SL, the follower's limits,
 * Ajustar of an Auto Grid, Coletar na faixa) are gone. */
export const DRAWER_SETTLE_MS = 600;

/** The controls of the open drawer that have an edit in progress. */
export type DrawerEdits = {
  set(id: string, editing: boolean): void;
  any(): boolean;
};
export function drawerEdits(): DrawerEdits {
  const open = new Set<string>();
  return {
    set: (id, editing) => void (editing ? open.add(id) : open.delete(id)),
    any: () => open.size > 0,
  };
}
const DrawerEditsContext = createContext<DrawerEdits | null>(null);
/** A control of the drawer says while its editor is open (it holds a draft
 * that a row switch would drop). Outside a drawer: nothing. */
export function useDrawerEditing(editing: boolean) {
  const edits = useContext(DrawerEditsContext);
  const id = useId();
  useEffect(() => {
    if (!edits) return;
    edits.set(id, editing);
    return () => edits.set(id, false);
  }, [edits, id, editing]);
}

export type RowClickDecision =
  | { kind: "ignore" }
  /** The open drawer has an edit in progress: it stays open. */
  | { kind: "kept"; open: string }
  | { kind: "set"; open: string | undefined };
/** What a click on a row does. A click on a button, link or field inside
 * it, or one that ends a text selection, is not the row's. The second (or
 * third) click of a multi-click is ignored: the first already opened or
 * closed a drawer, and the layout moved under the pointer. A drawer with an
 * edit in progress is never closed by a row (its own or another): the owner
 * saves or cancels first. */
export function positionRowClick(
  click: { detail: number; interactive: boolean; selecting: boolean },
  row: string,
  open: string | undefined,
  editing: boolean,
): RowClickDecision {
  if (click.interactive || click.selecting || click.detail > 1)
    return { kind: "ignore" };
  if (open && editing) return { kind: "kept", open };
  return { kind: "set", open: open === row ? undefined : row };
}
/** Said when a row click kept the open drawer. */
export const drawerKeptText = (name: string) =>
  `Os controles de ${name} têm uma edição não salva: salve ou cancele antes de abrir outra posição.`;
/** Asked when "Controles" would close a drawer with an edit in progress. */
export const drawerDiscardText = (name: string) =>
  `Os controles de ${name} têm uma edição não salva. Descartar?`;

/** The drawer's content: which position it is (it opens where another
 * one's was), and nothing in it takes a click for DRAWER_SETTLE_MS after it
 * opens (inert), so the second click of a double click on a row never acts
 * on the drawer that opened under it. Mounted on each open. */
export function PositionDrawerFrame({
  name,
  address,
  edits,
  resetKey,
  children,
}: {
  name: string;
  /** Shown short, after the name. */
  address: string;
  edits: DrawerEdits;
  /** The position's last read: controls that failed try again on a new one. */
  resetKey?: string;
  children: ReactNode;
}) {
  const [settling, setSettling] = useState(true);
  useEffect(() => {
    const timer = setTimeout(() => setSettling(false), DRAWER_SETTLE_MS);
    return () => clearTimeout(timer);
  }, []);
  return (
    <DrawerEditsContext.Provider value={edits}>
      <div
        className="position-row-drawer-body"
        role="region"
        inert={settling}
        aria-busy={settling}
        aria-label={uiText(`Controles de ${name}`)}
      >
        <div className="position-row-drawer-head">
          <strong>{name}</strong>
          <small className="mono">
            {address.slice(0, 4)}…{address.slice(-4)}
          </small>
        </div>
        {/* Controls that fail to draw stay in this drawer, with a retry. */}
        <PanelErrorBoundary
          what="os controles desta posição"
          name={name}
          address={address}
          variant="drawer"
          resetKey={resetKey}
        >
          {children}
        </PanelErrorBoundary>
      </div>
    </DrawerEditsContext.Provider>
  );
}
