import {
  aboutMoves,
  FUEL_LOW_LAMPORTS,
  FUEL_LOW_MOVES,
  fuelCleared,
  moveFuel,
} from "./move-fuel";
import type { NotificationEvent } from "./notify";
import type { Operation } from "./types";
import { formatNumber } from "./display-format";

/** "SOL da carteira acabando": every automatic move and every exit pays in
 * SOL, and until now the owner only learned it was missing when one failed.
 * Told once when it runs low, and again only after it recovered. Nothing is
 * paused, sold or moved. */
export const SOL_FUEL_KIND = "sol-fuel-alert";
export type SolFuelState = { lowSince?: number; told?: boolean };
/** An opening or a sale in progress holds SOL for a moment: only what lasts
 * is told. */
export const FUEL_LOW_FOR_MS = 5 * 60_000;
/** With this much there is no shortage to look for: the operations (their
 * whole records) are not even read. */
const PLENTY_SOL = 1;

export type SolFuelDependencies = {
  wallet: () => string | null;
  /** The cached portfolio read (no read of its own): the wallet's SOL and
   * how many positions are open. */
  portfolio: (wallet: string) => Promise<{ sol: number; positions: unknown[] }>;
  operations: (wallet: string) => Promise<Operation[]>;
  enabled?: () => boolean;
  now?: () => number;
  notify: (event: NotificationEvent) => void;
  get: <T>(kind: string, id: string, wallet: string) => Promise<T | null>;
  put: <T>(kind: string, id: string, wallet: string, value: T) => Promise<void>;
};

const sol = (value: number) =>
  `${formatNumber(value, { maximumFractionDigits: 3 })} SOL`;

export function createSolFuelAlert(d: SolFuelDependencies) {
  return {
    async tick() {
      if (d.enabled && !d.enabled()) return;
      const wallet = d.wallet();
      if (!wallet) return;
      const [read, saved] = await Promise.all([
        d.portfolio(wallet),
        d.get<SolFuelState>(SOL_FUEL_KIND, wallet, wallet),
      ]);
      const state = saved ?? {};
      const keep = async (next: SolFuelState) => {
        if (JSON.stringify(next) !== JSON.stringify(state))
          await d.put(SOL_FUEL_KIND, wallet, wallet, next);
      };
      if (!Number.isFinite(read.sol) || read.sol < 0) return;
      if (read.sol >= PLENTY_SOL) return keep({});
      const now = (d.now ?? Date.now)();
      const fuel = moveFuel(read.sol, await d.operations(wallet), now);
      if (!fuel) return;
      if (state.told) return fuelCleared(fuel) ? keep({}) : undefined;
      // Nothing open: nothing to move nor to protect.
      if (!fuel.low || !read.positions.length) return keep({});
      const lowSince = state.lowSince ?? now;
      if (now - lowSince < FUEL_LOW_FOR_MS) return keep({ lowSince });
      await keep({ told: true });
      d.notify({
        type: "sol-low",
        level: "warning",
        wallet,
        subject: `${wallet}:sol-low:${lowSince}`,
        title: "SOL da carteira acabando",
        details: [
          fuel.moves === undefined
            ? `Só ${sol(read.sol)} na carteira para as taxas.`
            : `${sol(read.sol)} na carteira: cobre cerca de ${aboutMoves(fuel.moves)} ${fuel.moves === 1 ? "movimento automático" : "movimentos automáticos"}.`,
          "Acompanhar, Auto Grid, TP/SL e Zap Out pagam taxas em SOL. Ponha mais na carteira.",
        ],
      });
    },
  };
}
export { FUEL_LOW_LAMPORTS, FUEL_LOW_MOVES };
