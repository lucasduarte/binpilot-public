import type { NotificationEvent } from "./notify";
import type { Position } from "./types";

/** "⏰ Posição aberta há mais de X h": the owner's own history shows that
 * positions left open for many hours are where the large losses come from,
 * so the bot says once when a position passes the age he picked. A notice
 * only: nothing is closed, paused or changed. Off by default.
 *
 * Positions held by an automation that is meant to stay (an Auto Grid, an
 * Auto Grid dual) are left out: staying open is their job. */
export const HOLD_ALERT_KIND = "hold-time-alert";
/** Position address -> the hours it was told at (a higher setting later
 * tells it again when that age is reached). */
export type HoldAlertState = Record<string, number>;

export type HoldAlertDependencies = {
  wallet: () => string | null;
  /** The open positions (the cached portfolio read: no read of its own). */
  portfolio: (wallet: string) => Promise<{ positions: Position[] }>;
  /** The owner's choice in hours; undefined = off. */
  hours: () => Promise<number | undefined>;
  /** Positions an automation holds on purpose (grid, dual). */
  held?: (wallet: string) => Promise<ReadonlySet<string>>;
  enabled?: () => boolean;
  now?: () => number;
  notify: (event: NotificationEvent) => void;
  get: <T>(kind: string, id: string, wallet: string) => Promise<T | null>;
  put: <T>(kind: string, id: string, wallet: string, value: T) => Promise<void>;
};

/** "13 h", "2 d 3 h". */
export function heldForText(ms: number) {
  const hours = Math.floor(ms / 3_600_000);
  if (hours < 48) return `${hours} h`;
  const days = Math.floor(hours / 24);
  const rest = hours % 24;
  return rest ? `${days} d ${rest} h` : `${days} d`;
}

export function createHoldAlerts(d: HoldAlertDependencies) {
  return {
    async tick() {
      if (d.enabled && !d.enabled()) return;
      const wallet = d.wallet();
      if (!wallet) return;
      const hours = await d.hours().catch(() => undefined);
      if (hours === undefined || !(hours > 0)) return;
      const [{ positions }, saved, held] = await Promise.all([
        d.portfolio(wallet),
        d.get<HoldAlertState>(HOLD_ALERT_KIND, wallet, wallet),
        d.held?.(wallet).catch(() => new Set<string>()) ??
          Promise.resolve(new Set<string>()),
      ]);
      const now = (d.now ?? Date.now)();
      const state = saved ?? {};
      const next: HoldAlertState = {};
      for (const position of positions) {
        const told = state[position.address];
        if (told !== undefined) next[position.address] = told;
        if (held.has(position.address)) continue;
        const opened = Date.parse(position.openedAt ?? "");
        if (!Number.isFinite(opened)) continue;
        const age = now - opened;
        if (age < hours * 3_600_000) continue;
        // Told already at this setting or a longer one.
        if (told !== undefined && told >= hours) continue;
        next[position.address] = hours;
        d.notify({
          type: "hold-time",
          level: "warning",
          wallet,
          pool: position.pool.address,
          pair: position.pool.name,
          position: position.address,
          subject: `${position.address}:hold:${hours}`,
          title: `Posição aberta há ${heldForText(age)}`,
          details: [
            `Passou das ${hours} h que você escolheu para o aviso (${position.inRange ? "na faixa" : "fora da faixa"} agora).`,
            "É só um aviso: nada foi fechado nem mudado.",
          ],
        });
      }
      // Closed positions leave the state; nothing changed = nothing written.
      if (JSON.stringify(next) !== JSON.stringify(state))
        await d.put(HOLD_ALERT_KIND, wallet, wallet, next);
    },
  };
}
