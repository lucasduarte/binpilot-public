"use client";
import { useAlertsInbox } from "../use-alerts-inbox";
import { OPERATION_ALERT_PREFIX } from "@/lib/alert-read-state";
import {
  rangeDirectionArrow,
  tokenRangeDirection,
} from "@/lib/range-direction";
import type {
  TerminalAlert,
  Action,
  Pool,
  Position,
  Operation,
  AlertRule,
} from "@/lib/types";
import { money } from "./terminal-helpers";

/** The panel's alerts (out of range, near the edge, low liquidity, an
 * operation to check), their read marks with the bot's notices, the open
 * position an alert is about, and an alert's pool opened in the wizard. */
export function usePanelAlerts({
  account,
  hidden,
  monitoredAddress,
  openWizard,
  operations,
  operationsLoaded,
  poolList,
  portfolioLoaded,
  positions,
  rules,
  rulesLoaded,
  unread,
  updated,
}: {
  account: { address: string } | null;
  hidden: boolean;
  monitoredAddress: string;
  openWizard: (
    action: Action,
    pool?: Pool | undefined,
    position?: Position | undefined,
    follow?: "reposition" | "sell" | null | undefined,
  ) => boolean;
  operations: Operation[];
  operationsLoaded: boolean;
  poolList: Pool[];
  portfolioLoaded: boolean;
  positions: Position[];
  rules: AlertRule;
  rulesLoaded: boolean;
  /** Why the positions or the operations could not be read, before the
   * first read that worked. */
  unread: string | undefined;
  updated: string;
}) {
  const alerts: TerminalAlert[] = rules.enabled
    ? positions.flatMap((p) => {
        const result: TerminalAlert[] = [];
        const span = Math.max(1, p.maxBin - p.minBin);
        const edge =
          (Math.min(p.activeId - p.minBin, p.maxBin - p.activeId) / span) * 100;
        if (!p.inRange) {
          // The side in the token's price, the same ↑/↓ as the cards: a
          // turn to the other side is a new alert (unread again).
          const direction = tokenRangeDirection(p);
          result.push({
            id: "range-" + p.address,
            level: "warning",
            title: `Fora da faixa ${rangeDirectionArrow(direction)}`.trim(),
            text: `${p.pool.name} · a posição não está contribuindo liquidez ativa.`,
            time: updated,
            pool: p.pool.address,
            position: p.address,
            signature: `out:${direction ?? "?"}`,
          });
        } else if (edge < rules.edgePercent)
          result.push({
            id: "edge-" + p.address,
            level: "warning",
            title: "Perto da borda",
            signature:
              p.activeId - p.minBin <= p.maxBin - p.activeId
                ? "edge:low"
                : "edge:high",
            text: `${p.pool.name} · preço próximo do limite da posição.`,
            time: updated,
            pool: p.pool.address,
            position: p.address,
          });
        if (p.pool.tvl && p.pool.tvl < rules.minLiquidityUsd)
          result.push({
            id: "liquidity-" + p.address,
            level: "warning",
            title: "Liquidez abaixo do limite",
            signature: "tvl",
            text: `${p.pool.name} · liquidez ${money(p.pool.tvl)}.`,
            time: updated,
            pool: p.pool.address,
            position: p.address,
          });
        return result;
      })
    : [];
  for (const op of operations)
    if (
      op.status === "partial" ||
      op.status === "failed" ||
      op.steps.some((s) => s.status === "unknown")
    )
      alerts.push({
        id: OPERATION_ALERT_PREFIX + op.id,
        level: "error",
        title:
          op.status === "partial" ? "Operação parcial" : "Verificar operação",
        text: op.summary,
        time: op.createdAt,
        signature: `op:${op.status}`,
      });
  // Read and empty (or no wallet to read): nothing for the board's numbers,
  // "Card geral" and "Cards/Tabela" to say.
  const boardEmpty =
    !positions.length && (portfolioLoaded || !monitoredAddress);
  const alertPool = (address?: string) =>
    poolList.find((p) => p.address === address) ||
    positions.find((p) => p.pool.address === address)?.pool;
  /** Read/unread of the alerts and the bot's notices (this viewer). */
  const alertsInbox = useAlertsInbox({
    alerts,
    // Each read on its own: the portfolio landing first never ends (and
    // re-arms) a read "Verificar operação" before the operations arrive.
    complete: {
      positions: !!account && portfolioLoaded && rulesLoaded,
      operations: !!account && operationsLoaded,
    },
    account: !!account,
    hidden,
    unread,
  });
  /** The open position an alert or a bot notice is about: its own, while it
   * is still open (never guessed from the pool: a notice about a closed one
   * would open another). None: "Ver pool". */
  const alertPosition = (position?: string): Position | undefined =>
    position ? positions.find((p) => p.address === position) : undefined;
  /** "Ver pool" of an alert with no open position: its pool in the opening
   * wizard. */
  function viewAlertPool(address: string) {
    const pool = alertPool(address);
    if (pool) openWizard("open", pool);
  }
  return { alertPool, alertPosition, alertsInbox, boardEmpty, viewAlertPool };
}
