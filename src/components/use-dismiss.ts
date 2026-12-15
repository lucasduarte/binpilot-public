"use client";
import { useEffect, type RefObject } from "react";

/** The ways out of an open popover: Escape (`keyboard` true: the caller gives
 * the focus back to its trigger), a press outside it, or the focus leaving it
 * by Tab. An Escape already taken by someone else is left alone, and this one
 * is marked as taken, so the monitor panel behind stays open. Answers the
 * function that removes the listeners. */
export function watchDismiss(
  target: Pick<EventTarget, "addEventListener" | "removeEventListener">,
  inside: (node: EventTarget | null) => boolean,
  close: (keyboard: boolean) => void,
) {
  const outside = (event: Event) => {
    if (!inside(event.target)) close(false);
  };
  const key = (event: Event) => {
    if ((event as KeyboardEvent).key !== "Escape" || event.defaultPrevented)
      return;
    event.preventDefault();
    close(true);
  };
  target.addEventListener("pointerdown", outside);
  target.addEventListener("focusin", outside);
  target.addEventListener("keydown", key);
  return () => {
    target.removeEventListener("pointerdown", outside);
    target.removeEventListener("focusin", outside);
    target.removeEventListener("keydown", key);
  };
}

/** `watchDismiss` for as long as the popover under `root` is open. */
export function useDismiss(
  root: RefObject<HTMLElement | null>,
  open: boolean,
  close: (keyboard: boolean) => void,
) {
  useEffect(() => {
    if (!open) return;
    return watchDismiss(
      document,
      (node) => !!root.current?.contains(node as Node | null),
      close,
    );
  }, [root, open, close]);
}
