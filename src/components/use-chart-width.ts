"use client";

import { useLayoutEffect, useRef, useState } from "react";

/** The figure's width in pixels, so a chart's SVG draws 1:1 and its 11 px
 * text stays 11 px on any screen (720 until measured). */
export function useChartWidth() {
  const figure = useRef<HTMLElement>(null);
  const [width, setWidth] = useState(720);
  useLayoutEffect(() => {
    const element = figure.current;
    if (!element) return;
    const update = () => {
      const measured = Math.round(element.getBoundingClientRect().width);
      if (measured > 0) setWidth(Math.max(260, measured));
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [figure, width] as const;
}
