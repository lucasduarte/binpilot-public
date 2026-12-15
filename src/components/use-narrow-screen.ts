"use client";
import { useEffect, useState } from "react";

/** The phone width of the app's CSS (the 640 px breakpoint). */
export const PHONE_QUERY = "(max-width: 640px)";

/** Whether the screen matches `query` now (false on the server and before
 * the first effect), following later changes (a rotated phone). */
export function useNarrowScreen(query = PHONE_QUERY) {
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    const media = globalThis.matchMedia?.(query);
    if (!media) return;
    const update = () => setNarrow(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, [query]);
  return narrow;
}
