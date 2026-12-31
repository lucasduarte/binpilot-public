"use client";
import { useEffect, useRef } from "react";
import { figureTrend, type Drawn } from "@/lib/figure-trend";

/** A figure that is read again and again: when it changes, a light behind
 * it says for a moment which way it went (globals.css `figure-up`,
 * `figure-down`). The text never moves. Not on the first draw, nor when what
 * changed is what is shown (`of`: another tab, another set of positions;
 * another unit is told by the text), nor with the values hidden. The global
 * reduced-motion rule takes it away. */
export function LiveFigure({
  text,
  of = "",
  className,
  title,
}: {
  text: string;
  of?: string;
  className?: string;
  title?: string;
}) {
  const box = useRef<HTMLElement>(null);
  const last = useRef<Drawn | null>(null);
  useEffect(() => {
    const trend = figureTrend(last.current, { text, of });
    last.current = { text, of };
    const element = box.current;
    if (!element || !trend) return;
    element.classList.remove("figure-up", "figure-down");
    // Reading its size here makes the same light start over.
    void element.offsetWidth;
    element.classList.add(`figure-${trend}`);
  }, [text, of]);
  return (
    <strong ref={box} className={className} title={title}>
      {text}
    </strong>
  );
}
