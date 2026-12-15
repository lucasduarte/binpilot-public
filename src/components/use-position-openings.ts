"use client";
import { useEffect, useRef, useState } from "react";
import { api } from "@/lib/terminal-api";
import type { OpeningMark } from "@/lib/position-opening";

/** The opening marks of the wallet's positions (the bin and price the bot
 * opened them at, position-opening-read.ts), asked ONCE per position from the
 * engine's saved operations: a mark found is final and a miss (opened outside
 * the bot) is asked again only after MISS_MS. Without a wallet nothing is
 * asked. A failed read leaves the card without the marker; it never invents
 * one. */
const MISS_MS = 30 * 60_000;
const CHUNK = 50;

export function usePositionOpenings(
  wallet: string | undefined,
  addresses: string[],
): Record<string, OpeningMark | undefined> {
  const [marks, setMarks] = useState<Record<string, OpeningMark | undefined>>(
    {},
  );
  const asked = useRef(new Map<string, number>());
  const owner = useRef<string | undefined>(undefined);
  const key = [...new Set(addresses)].sort().join(",");
  useEffect(() => {
    if (owner.current !== wallet) {
      owner.current = wallet;
      asked.current.clear();
      setMarks({});
    }
    if (!wallet || !key) return;
    const now = Date.now();
    const todo = key
      .split(",")
      .filter(
        (address) => now - (asked.current.get(address) ?? -Infinity) > MISS_MS,
      );
    if (!todo.length) return;
    for (const address of todo) asked.current.set(address, now);
    void (async () => {
      for (let at = 0; at < todo.length; at += CHUNK) {
        const chunk = todo.slice(at, at + CHUNK);
        try {
          const answer = await api<{
            marks?: Record<string, OpeningMark | null>;
          }>(
            `position-openings?positions=${encodeURIComponent(chunk.join(","))}`,
          );
          if (owner.current !== wallet) return;
          const found: Record<string, OpeningMark> = {};
          for (const address of chunk) {
            const mark = answer.marks?.[address];
            if (!mark) continue;
            found[address] = mark;
            // Final: an opening never changes, so it is not asked again.
            asked.current.set(address, Infinity);
          }
          setMarks((current) => ({ ...current, ...found }));
        } catch {
          // Asked again after MISS_MS; the card shows no marker meanwhile.
        }
      }
    })();
  }, [wallet, key]);
  return marks;
}
