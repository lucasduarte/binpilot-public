"use client";
import { useEffect, useRef, type ReactNode } from "react";
import { lockPageScroll } from "@/lib/scroll-lock";

export const FOCUSABLE =
  'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href], summary, [tabindex="0"]';

export type ModalKeyAction =
  | { type: "close" }
  | { type: "block" }
  | { type: "focus"; index: number }
  | null;

/** Keyboard of the topmost modal. Escape closes it unless `closable` is
 * false (an execution in progress), and is never passed to what is below;
 * Tab cycles inside it. `index` is the focused element among the `count`
 * focusables (-1 when focus is outside them). */
export function modalKeyAction(
  key: string,
  shiftKey: boolean,
  state: { top: boolean; closable: boolean; count: number; index: number },
): ModalKeyAction {
  if (!state.top) return null;
  if (key === "Escape")
    return state.closable ? { type: "close" } : { type: "block" };
  if (key !== "Tab") return null;
  if (!state.count) return { type: "focus", index: -1 };
  if (shiftKey)
    return state.index <= 0 ? { type: "focus", index: state.count - 1 } : null;
  return state.index === -1 || state.index === state.count - 1
    ? { type: "focus", index: 0 }
    : null;
}

// Open modals, the topmost last: only it answers the keyboard.
const stack: symbol[] = [];

/** Dialog shell shared by the panel's modals: backdrop click and Escape
 * close it (not while `closable` is false), focus starts on the element
 * marked `data-autofocus` (else the first control), stays inside and
 * returns where it was on close; the page behind (<main>, <header>) is
 * inert, so render it outside them (or in a portal). */
export function Modal({
  className,
  labelledBy,
  onClose,
  closable = true,
  backdropClassName,
  children,
}: {
  className: string;
  labelledBy: string;
  onClose: () => void;
  closable?: boolean;
  backdropClassName?: string;
  children: ReactNode;
}) {
  const dialog = useRef<HTMLElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  const canClose = useRef(closable);
  canClose.current = closable;
  useEffect(() => {
    const node = dialog.current;
    if (!node) return;
    const id = Symbol("modal");
    stack.push(id);
    const previous = document.activeElement as HTMLElement | null;
    // Only undo what this modal set: an open wizard below keeps its own.
    const background = [
      document.querySelector("main"),
      document.querySelector("header"),
    ].filter((el): el is HTMLElement => !!el && !el.hasAttribute("inert"));
    background.forEach((el) => el.setAttribute("inert", ""));
    const unlockScroll = lockPageScroll();
    const focusables = () =>
      Array.from(node.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
        (el) => el.getClientRects().length > 0,
      );
    node.tabIndex = -1;
    (
      node.querySelector<HTMLElement>("[data-autofocus]") ||
      focusables()[0] ||
      node
    ).focus();
    const onKey = (event: KeyboardEvent) => {
      const items = focusables();
      const action = modalKeyAction(event.key, event.shiftKey, {
        top: stack.at(-1) === id,
        closable: canClose.current,
        count: items.length,
        index: items.indexOf(document.activeElement as HTMLElement),
      });
      if (!action) return;
      event.preventDefault();
      event.stopPropagation();
      if (action.type === "close") close.current();
      if (action.type === "focus") (items[action.index] ?? node).focus();
    };
    // Capture: runs before the wizard's own Escape handler below it.
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      const at = stack.indexOf(id);
      if (at >= 0) stack.splice(at, 1);
      background.forEach((el) => el.removeAttribute("inert"));
      unlockScroll();
      if (previous?.isConnected) previous.focus();
    };
  }, []);
  return (
    <div
      className={`modal-backdrop${backdropClassName ? ` ${backdropClassName}` : ""}`}
      onClick={() => canClose.current && close.current()}
    >
      <section
        ref={dialog}
        className={`dialog ${className}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={labelledBy}
        onClick={(event) => event.stopPropagation()}
      >
        {children}
      </section>
    </div>
  );
}
