/** The clocks of timed toasts (the smart wallets' notices): each toast leaves
 * on its own after SMART_TOAST_MS, and is held while the pointer is over it
 * or the focus is inside it (time to read it or reach its buttons), and all
 * of them while a dialog hides them. Pure:
 * the component keeps the list in its state, prunes what ran out and asks
 * when to look again. */

/** How long a toast stays, running. */
export const SMART_TOAST_MS = 8_000;
/** Toasts on screen at once: a new one pushes the oldest out. */
export const SMART_TOAST_MAX = 3;

export type ToastHold = "hover" | "focus" | "dialog";
export type ToastClock = {
  id: string;
  /** Time left (ms) when it last started running. */
  left: number;
  /** When it last started running; absent while held. */
  since?: number;
  /** What holds it now. */
  holds: readonly ToastHold[];
};

/** A new toast's clock; `holds` given, it starts held (a dialog is open). */
export const startClock = (
  id: string,
  now: number,
  ms = SMART_TOAST_MS,
  holds: readonly ToastHold[] = [],
): ToastClock => ({
  id,
  left: ms,
  ...(holds.length ? {} : { since: now }),
  holds,
});

/** The time it still has (never below 0). */
export const timeLeft = (clock: ToastClock, now: number): number =>
  Math.max(
    0,
    clock.since === undefined ? clock.left : clock.left - (now - clock.since),
  );

/** New toasts join the newest end (an id already shown starts over there);
 * past `max` the oldest go. */
export function addClocks<C extends ToastClock>(
  clocks: readonly C[],
  fresh: readonly C[],
  max = SMART_TOAST_MAX,
): C[] {
  const ids = new Set(fresh.map((c) => c.id));
  return [...clocks.filter((c) => !ids.has(c.id)), ...fresh].slice(-max);
}

/** The pointer is over it, or the focus inside it: it stops where it is. */
export function holdClock<C extends ToastClock>(
  clocks: readonly C[],
  id: string,
  hold: ToastHold,
  now: number,
): C[] {
  return clocks.map((c) =>
    c.id !== id || c.holds.includes(hold)
      ? c
      : {
          ...c,
          left: timeLeft(c, now),
          since: undefined,
          holds: [...c.holds, hold],
        },
  );
}

/** That hold ends; with none left it runs again from where it stopped. */
export function releaseClock<C extends ToastClock>(
  clocks: readonly C[],
  id: string,
  hold: ToastHold,
  now: number,
): C[] {
  return clocks.map((c) => {
    if (c.id !== id || !c.holds.includes(hold)) return c;
    const holds = c.holds.filter((h) => h !== hold);
    return { ...c, holds, since: holds.length ? undefined : now };
  });
}

/** A dialog opened (or closed): every toast is held (or let go) by it. The
 * list itself when nothing changed. */
export function holdAll<C extends ToastClock>(
  clocks: C[],
  hold: ToastHold,
  now: number,
): C[] {
  const next = clocks.map((c) => holdClock([c], c.id, hold, now)[0]);
  return next.some((c, i) => c !== clocks[i]) ? next : clocks;
}
export function releaseAll<C extends ToastClock>(
  clocks: C[],
  hold: ToastHold,
  now: number,
): C[] {
  const next = clocks.map((c) => releaseClock([c], c.id, hold, now)[0]);
  return next.some((c, i) => c !== clocks[i]) ? next : clocks;
}

/** × or Copiar: it goes at once. */
export const dropClock = <C extends ToastClock>(
  clocks: readonly C[],
  id: string,
): C[] => clocks.filter((c) => c.id !== id);

/** The ones that still have time: held, or running with time left. Always
 * a new list, so the component looks again even when a timer fired early. */
export const pruneClocks = <C extends ToastClock>(
  clocks: readonly C[],
  now: number,
): C[] => clocks.filter((c) => c.since === undefined || timeLeft(c, now) > 0);

/** In how many ms the next running toast runs out; undefined when none runs
 * (all held, or none). */
export function nextExpiry(
  clocks: readonly ToastClock[],
  now: number,
): number | undefined {
  const running = clocks
    .filter((c) => c.since !== undefined)
    .map((c) => timeLeft(c, now));
  return running.length ? Math.min(...running) : undefined;
}
