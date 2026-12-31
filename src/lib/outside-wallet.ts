import type { Position, WatchedWallet } from "./types";

/** A saved wallet shown on the Painel and in Telegram as if it were the
 * owner's ("carteira de fora"): its open positions with every
 * figure, always read only, since there is no key for it here.
 *
 * Its positions are never put among the owner's: they are read apart, and
 * each carries `Position.outside`, the mark every drawing of a position goes
 * by (its colour, its wallet's name and no action). Nothing of the owner's
 * (totals, alerts, automations, typed commands) reads them. Pure: no I/O. */

/** Wallets shown at a time: each one is a whole chain read per minute. */
export const OUTSIDE_WALLET_LIMIT = 3;
/** Twice the owner's own 30 s: about 14 RPC credits a read. */
export const OUTSIDE_POLL_MS = 60_000;
/** Read this long ago (three polls), its figures no longer pass for now. */
export const OUTSIDE_STALE_MS = 3 * OUTSIDE_POLL_MS;

/** One of these wallets and its last read (`positions` absent: none yet). */
export type OutsideWallet = {
  address: string;
  label: string;
  positions?: Position[];
  /** What the wallet itself holds (SOL). */
  sol?: number;
  /** ISO time of that read. */
  updatedAt?: string;
  /** Why the last read failed; the data before it stays. */
  failed?: string;
};

/** The saved wallets to show, by name. Never one of the owner's own
 * addresses: its positions are on the screen already. */
export function shownOutside(
  wallets: readonly WatchedWallet[],
  own: readonly (string | null | undefined)[],
): Pick<OutsideWallet, "address" | "label">[] {
  return wallets
    .filter((w) => w.panel && !own.includes(w.address))
    .sort(
      (a, b) =>
        a.label.localeCompare(b.label) || a.address.localeCompare(b.address),
    )
    .slice(0, OUTSIDE_WALLET_LIMIT)
    .map(({ address, label }) => ({ address, label }));
}

/** The positions of a read with the mark of whose they are. */
export const markOutside = (
  positions: readonly Position[],
  wallet: Pick<OutsideWallet, "address" | "label">,
): Position[] =>
  positions.map((position) => ({
    ...position,
    outside: { wallet: wallet.address, label: wallet.label },
  }));

/** The positions of every wallet shown, as they are listed. */
export const outsidePositions = (wallets: readonly OutsideWallet[]) =>
  wallets.flatMap((wallet) => wallet.positions ?? []);

/** What is known of the wallets, for the ones saved to show now: one switched
 * off or removed leaves, a rename reaches its cards, a new one waits for its
 * first read. */
export function keepShown(
  known: readonly OutsideWallet[],
  saved: readonly WatchedWallet[],
  own: readonly (string | null | undefined)[],
): OutsideWallet[] {
  return shownOutside(saved, own).map((wallet) => {
    const before = known.find((w) => w.address === wallet.address);
    if (!before) return wallet;
    return {
      ...before,
      ...wallet,
      ...(before.positions
        ? { positions: markOutside(before.positions, wallet) }
        : {}),
    };
  });
}

/** One round of the Painel's (and the bot's) reads: which wallets to show, then each one's
 * positions, one after the other. `show` hears each step; what was on the
 * screen stays until its next read answers, and one wallet's failure is that
 * wallet's alone. The list failing leaves everything as it was. */
export async function refreshOutside(input: {
  list: () => Promise<readonly WatchedWallet[]>;
  read: (
    address: string,
  ) => Promise<{ positions: Position[]; sol: number; updatedAt: string }>;
  own: readonly (string | null | undefined)[];
  previous: readonly OutsideWallet[];
  show: (wallets: OutsideWallet[]) => void;
  /** The Painel was left or another round took over: nothing more is said. */
  stopped: () => boolean;
}): Promise<void> {
  const saved = await input.list();
  if (input.stopped()) return;
  let wallets = keepShown(input.previous, saved, input.own);
  input.show(wallets);
  for (const { address, label } of wallets) {
    const wallet = { address, label };
    let next: OutsideWallet;
    try {
      const { positions, sol, updatedAt } = await input.read(wallet.address);
      next = {
        ...wallet,
        positions: markOutside(positions, wallet),
        sol,
        updatedAt,
      };
    } catch (error) {
      const before = wallets.find((w) => w.address === wallet.address)!;
      next = {
        ...before,
        failed: error instanceof Error ? error.message : "Leitura falhou.",
      };
    }
    if (input.stopped()) return;
    wallets = wallets.map((w) => (w.address === wallet.address ? next : w));
    input.show(wallets);
  }
}
