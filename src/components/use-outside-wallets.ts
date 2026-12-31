"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "@/lib/terminal-api";
import { tabCoordinator } from "@/lib/tab-leader";
import { walletWatchTopic } from "@/lib/share-topics";
import type { PortfolioSnapshot } from "@/lib/portfolio-sync";
import {
  keepShown,
  OUTSIDE_POLL_MS,
  outsidePositions,
  refreshOutside,
  type OutsideWallet,
} from "@/lib/outside-wallet";
import type { Position, WatchedWallet } from "@/lib/types";

const NONE: Position[] = [];

/** The saved wallets shown on the Painel (outside-wallet.ts), read apart
 * from the owner's: only while `active` (the Painel is open) with a session
 * and the browser's tab is visible. The browser's tabs, and Carteiras with
 * the same wallet open, share each read. */
export function useOutsideWallets({
  session,
  active,
  network,
  own,
}: {
  /** Without one there is nothing of this to show. */
  session: boolean;
  active: boolean;
  network: string;
  /** The owner's own addresses: never shown twice. */
  own: readonly (string | null | undefined)[];
}) {
  const [wallets, setWallets] = useState<OutsideWallet[]>([]);
  const [reading, setReading] = useState(false);
  const shown = useRef(wallets);
  shown.current = wallets;
  const ownKey = own.filter(Boolean).join(",");
  const now = useRef<(() => Promise<void>) | null>(null);
  useEffect(() => {
    if (!session) setWallets((before) => (before.length ? [] : before));
    if (!active || !session) return;
    const controller = new AbortController();
    const stopped = () => controller.signal.aborted;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let running: Promise<void> | undefined;
    let lastAt = 0;
    const round = (asked = false): Promise<void> => {
      if (running) return running;
      clearTimeout(timer);
      setReading(true);
      running = refreshOutside({
        list: async () =>
          (
            await api<{ wallets: WatchedWallet[] }>(
              "watched-wallets",
              undefined,
              controller.signal,
            )
          ).wallets,
        read: (address) =>
          tabCoordinator().sharedRead<PortfolioSnapshot>(
            walletWatchTopic(network, address),
            (signal) =>
              api<PortfolioSnapshot>(`wallet/${address}`, undefined, signal),
            {
              maxAgeMs: asked ? 8_000 : OUTSIDE_POLL_MS - 5_000,
              signal: controller.signal,
            },
          ),
        own: ownKey ? ownKey.split(",") : [],
        previous: shown.current,
        show: setWallets,
        stopped,
      })
        // The list did not answer: what is on screen stays and says its age.
        .catch(() => undefined)
        .finally(() => {
          running = undefined;
          lastAt = Date.now();
          if (stopped()) return;
          setReading(false);
          timer = setTimeout(tick, OUTSIDE_POLL_MS);
        });
      return running;
    };
    // A hidden tab does not read; it catches up when it is shown.
    const tick = () => {
      if (!document.hidden) void round();
    };
    const onVisible = () => {
      if (!document.hidden && Date.now() - lastAt >= OUTSIDE_POLL_MS)
        void round();
    };
    now.current = () => round(true);
    tick();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      controller.abort();
      clearTimeout(timer);
      now.current = null;
      setReading(false);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [session, active, network, ownKey]);
  const positions = useMemo(
    () => (wallets.length ? outsidePositions(wallets) : NONE),
    [wallets],
  );
  /** "Atualizar dados": their reads too. */
  const refresh = useCallback(async () => {
    await now.current?.();
  }, []);
  /** Carteiras changed the saved list: what is shown follows at once. */
  const saved = (list: readonly WatchedWallet[]) =>
    setWallets((before) => keepShown(before, list, ownKey.split(",")));
  return { wallets, positions, reading, refresh, saved };
}
export type OutsideWallets = ReturnType<typeof useOutsideWallets>;
