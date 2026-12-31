"use client";
import { useSyncExternalStore } from "react";
import { CircleNotch } from "@phosphor-icons/react";
import { uiText } from "@/lib/i18n";
import {
  ageKind,
  ageText,
  isAged,
  type AgeKind,
  type ReadState,
} from "@/lib/data-age";
import { lastTick, subscribeNow, useNow } from "./use-now";

/** The kind of a read, kept current: what decides whether the numbers of a
 * block are shown faded (`data-aged`). Only a change of kind draws again. */
export const useAgeKind = (read: ReadState, staleMs: number): AgeKind =>
  useSyncExternalStore(
    subscribeNow,
    () => ageKind(read, lastTick(), staleMs),
    () => ageKind(read, 0, staleMs),
  );

/** The attribute that fades a block's numbers (styles/data-age.css). */
export const agedAttr = (kind: AgeKind) => (isAged(kind) ? "" : undefined);

/** When the data beside it was read, and whether it is being read again. The
 * sign keeps its place while still, so a refresh moves nothing. */
export function DataAge({
  read,
  staleMs,
  label,
  every,
  prefix,
  className = "",
  title,
  now: fixed,
}: {
  read: ReadState;
  staleMs: number;
  label?: string;
  every?: string;
  /** What comes before it on the same line ("24 pools nesta busca"). */
  prefix?: string;
  className?: string;
  title?: string;
  /** Tests: the clock. */
  now?: number;
}) {
  const clock = useNow();
  const now = fixed ?? clock;
  const kind = ageKind(read, now, staleMs);
  const text = ageText({ read, now, staleMs, label, every });
  return (
    <span
      className={`data-age is-${kind}${className ? ` ${className}` : ""}`}
      title={
        (kind === "stuck" || kind === "unread") && read.failed
          ? uiText(read.failed)
          : title
      }
    >
      {prefix && `${uiText(prefix)} · `}
      {uiText(text)}
      <CircleNotch
        size={12}
        aria-hidden="true"
        className={`data-age-sign${read.busy ? " spin" : ""}`}
      />
    </span>
  );
}
