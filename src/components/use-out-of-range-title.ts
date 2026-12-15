"use client";

import { useEffect } from "react";

const PREFIX = /^\(\d+ fora\) /;

/** "(2 fora) BinPilot · …": the browser tab counts the positions out of
 * range, on every page. Next sets the page's title on navigation, so a
 * watch on <head> puts the count back whenever the title changes. */
export function titleWithOutOfRange(title: string, outside: number) {
  const base = title.replace(PREFIX, "");
  return outside > 0 ? `(${outside} fora) ${base}` : base;
}

export function useOutOfRangeTitle(positions: readonly { inRange: boolean }[]) {
  const outside = positions.filter((p) => !p.inRange).length;
  useEffect(() => {
    const apply = () => {
      const next = titleWithOutOfRange(document.title, outside);
      if (document.title !== next) document.title = next;
    };
    apply();
    const watch = new MutationObserver(apply);
    watch.observe(document.head, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    return () => watch.disconnect();
  }, [outside]);
}
