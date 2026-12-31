"use client";
import { uiText } from "@/lib/i18n";
import Link from "next/link";
import { Fragment, useCallback, useRef, useState } from "react";
import {
  ArrowUpRight,
  Bell,
  Check,
  Checks,
  Pulse,
  Warning,
} from "@phosphor-icons/react";
import { terminalRoutes } from "@/lib/terminal-routes";
import { dayLabel, sinceText } from "@/lib/alert-since";
import {
  noAlertsText,
  markAllText,
  type AlertPositionOf,
  type AlertsInbox,
  type ViewAlertPosition,
} from "./use-alerts-inbox";
import { NoticesStuck } from "./notices-stuck";
import { useDismiss } from "./use-dismiss";

/** Alerts listed by the bell: the full list is the /alertas page. */
export const BELL_ALERTS = 5;
const POPOVER_ID = "alerts-popover";

function AlertSymbol({ level }: { level: string }) {
  return (
    <span className={`alert-symbol ${level}`}>
      {level === "info" ? <Pulse size={16} /> : <Warning size={16} />}
    </span>
  );
}

/** The bell of the header: the count of unread alerts (live conditions and
 * the bot's notices; never one the owner silenced on Telegram, which comes
 * read) and a short list of them, each with "Marcar como lido" and "Ver
 * posição" (its card on the Painel, marked read) when it is about an open
 * position, else "Ver pool" when it has one (the pool in the wizard), like
 * the same buttons of the /alertas page. Alerts never execute anything.
 * Privacy mode is the inbox's (use-alerts-inbox.ts inboxView). */
export function AlertsBell({
  inbox,
  alertPosition,
  onViewPool,
  onViewPosition,
  timeText,
}: {
  inbox: AlertsInbox;
  alertPosition: AlertPositionOf;
  onViewPool: (pool: string) => void;
  onViewPosition: ViewAlertPosition;
  timeText: (iso?: string) => string;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const close = useCallback((keyboard: boolean) => {
    setOpen(false);
    if (keyboard) root.current?.querySelector("button")?.focus();
  }, []);
  useDismiss(root, open, close);
  const count = inbox.unread;
  const rows = [
    ...inbox.alerts
      .filter((alert) => !alert.read)
      .map((alert) => ({
        key: `a:${alert.id}`,
        group: "Agora",
        level: alert.level,
        title: alert.title,
        text: alert.text,
        time: alert.since
          ? sinceText(alert.since, Date.now())
          : timeText(alert.time),
        pool: alert.pool,
        position: alert.position,
        mark: () => inbox.markAlertRead(alert),
      })),
    ...inbox.notices
      .filter((notice) => !notice.read)
      .map((notice) => ({
        key: `n:${notice.id}`,
        group: dayLabel(Date.parse(notice.at), Date.now()),
        level: notice.level,
        title: notice.title,
        text: [notice.pair, notice.details[0]].filter(Boolean).join(" · "),
        time: timeText(notice.at),
        pool: notice.pool,
        position: notice.position,
        mark: () => inbox.markNoticeRead(notice),
      })),
  ];
  const listed = rows.slice(0, BELL_ALERTS);
  return (
    <div className="alerts-bell" ref={root}>
      <button
        type="button"
        className="icon-button"
        aria-label={
          count
            ? uiText(`Alertas não lidos: ${count}`)
            : uiText("Alertas: nenhum")
        }
        aria-expanded={open}
        aria-controls={open ? POPOVER_ID : undefined}
        title={uiText("Alertas")}
        onClick={() => setOpen(!open)}
      >
        <Bell size={18} />
        {count > 0 && <i aria-hidden="true">{count > 99 ? "99+" : count}</i>}
      </button>
      {open && (
        <div
          className="alerts-popover"
          id={POPOVER_ID}
          role="group"
          aria-label={uiText("Alertas")}
        >
          {count === 0 && (
            <p className="muted" role="status">
              {uiText(
                noAlertsText(
                  inbox.liveRead,
                  inbox.noticesRead.at === undefined
                    ? inbox.noticesRead.failed
                      ? "Não consegui ler os avisos do bot."
                      : "Lendo os avisos do bot…"
                    : "Sem alertas não lidos.",
                ),
              )}
            </p>
          )}
          <NoticesStuck inbox={inbox} />
          {listed.map((row, i) => {
            const target = alertPosition(row.position);
            return (
              <Fragment key={row.key}>
                {row.group !== listed[i - 1]?.group && (
                  <h4 className="alerts-day">{uiText(row.group)}</h4>
                )}
                <div className="alerts-popover-row">
                  <AlertSymbol level={row.level} />
                  <div>
                    <strong>{uiText(row.title)}</strong>
                    {row.text && <p>{uiText(row.text)}</p>}
                    <small>{uiText(row.time)}</small>
                  </div>
                  <div className="alerts-popover-actions">
                    {target ? (
                      <button
                        type="button"
                        className="button small"
                        onClick={() => {
                          // Not shown (an unsaved edit kept, the position
                          // just closed): the list stays open, unread.
                          if (!onViewPosition(target.address)) return;
                          setOpen(false);
                          row.mark();
                        }}
                      >
                        {uiText("Ver posição")} <ArrowUpRight size={14} />
                      </button>
                    ) : (
                      row.pool && (
                        <button
                          type="button"
                          className="button small"
                          onClick={() => {
                            setOpen(false);
                            onViewPool(row.pool!);
                          }}
                        >
                          {uiText("Ver pool")} <ArrowUpRight size={14} />
                        </button>
                      )
                    )}
                    <button
                      type="button"
                      className="icon-button alerts-mark-read"
                      aria-label={uiText(`Marcar como lido: ${row.title}`)}
                      title={uiText("Marcar como lido")}
                      onClick={row.mark}
                    >
                      <Check size={14} />
                    </button>
                  </div>
                </div>
              </Fragment>
            );
          })}
          {count > 0 && (
            <button
              type="button"
              className="button small alerts-popover-read-all"
              onClick={inbox.markAllRead}
            >
              <Checks size={14} /> {uiText(markAllText(count))}
            </button>
          )}
          <Link
            className="alerts-popover-all"
            href={terminalRoutes.alerts}
            onClick={() => setOpen(false)}
          >
            {count > BELL_ALERTS
              ? uiText(`Ver todos os ${count}`)
              : uiText("Abrir Alertas")}
          </Link>
        </div>
      )}
    </div>
  );
}
