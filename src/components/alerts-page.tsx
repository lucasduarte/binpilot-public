"use client";
import { uiText } from "@/lib/i18n";
import { useState, type ReactNode } from "react";
import {
  ArrowUpRight,
  Bell,
  BellSlash,
  Check,
  Checks,
  Gear,
  LockKey,
  Pulse,
  Warning,
} from "@phosphor-icons/react";
import { byDay, sinceText, sinceTitle } from "@/lib/alert-since";
import { NOTICE_KINDS } from "@/lib/notification-history";
import type { Pool } from "@/lib/types";
import { TokenPair } from "./token-avatar";
import { NoticesStuck } from "./notices-stuck";
import {
  markAllText,
  noAlertsText,
  type AlertPositionOf,
  type AlertsInbox,
  type InboxAlert,
  type InboxNotice,
  type ViewAlertPosition,
} from "./use-alerts-inbox";

function AlertSymbol({ level }: { level: string }) {
  return (
    <span className={"alert-symbol " + level}>
      {level === "info" ? <Pulse size={22} /> : <Warning size={22} />}
    </span>
  );
}
function MarkRead({ title, onClick }: { title: string; onClick: () => void }) {
  return (
    <button
      type="button"
      className="button small"
      aria-label={uiText(`Marcar como lido: ${title}`)}
      onClick={onClick}
    >
      <Check size={14} /> {uiText("Marcar como lido")}
    </button>
  );
}

/** What the wallet button would do, for the locked page's one message. */
export type AlertsVault = "none" | "locked" | "engine-open";
const LOCKED: Record<
  AlertsVault,
  { title: string; text: string; action: string }
> = {
  none: {
    title: "Nenhuma carteira conectada",
    text: "Conecte uma carteira para ver os alertas das posições e o histórico do bot.",
    action: "Conectar carteira",
  },
  locked: {
    title: "Carteira bloqueada",
    text: "Abra o cofre para ver os alertas das posições e o histórico do bot.",
    action: "Abrir cofre",
  },
  "engine-open": {
    title: "Este navegador ainda não entrou",
    text: "O cofre está aberto no servidor. Entre neste navegador para ver os alertas das posições e o histórico do bot.",
    action: "Entrar neste navegador",
  },
};
/** The live filter's choices: shown only when both kinds are listed. */
const LEVELS = [
  ["all", "Todos"],
  ["warning", "Posições"],
  ["error", "Operações"],
] as const;

/** The /alertas page: the live conditions at the top (unread first, read
 * ones dimmed under "Lidos"; a position alert says since when it is on),
 * then the bot's notices (what goes to
 * Telegram, silenced ones too, which come read), by day, newest first and
 * the unread ones at the top of each. Read marks
 * and privacy mode are the inbox's (use-alerts-inbox.ts). "Ver posição"
 * (about an open position: its card on the Painel, marked read) or "Ver
 * pool" (the pool in the wizard). Alerts never execute anything. */
export function AlertsPage({
  inbox,
  account,
  alertPool,
  alertPosition,
  onViewPool,
  onViewPosition,
  onRules,
  onUnlock,
  vault = "locked",
  timeText,
  dateTimeText,
}: {
  inbox: AlertsInbox;
  account: boolean;
  /** Opens the wallet dialog (the locked page's button). */
  onUnlock?: () => void;
  vault?: AlertsVault;
  alertPool: (address?: string) => Pool | undefined;
  alertPosition: AlertPositionOf;
  onViewPool: (pool: string) => void;
  onViewPosition: ViewAlertPosition;
  onRules: () => void;
  timeText: (iso?: string) => string;
  dateTimeText: (iso: string) => string;
}) {
  const [levelFilter, setLevelFilter] = useState("all");
  const [showRead, setShowRead] = useState(false);
  const [noticeFilter, setNoticeFilter] = useState<"all" | "unread">("all");
  const [kind, setKind] = useState("all");
  // Marked read on this visit: they dim where they are.
  const [justRead, setJustRead] = useState<ReadonlySet<string>>(new Set());
  const markNotices = (ids: readonly string[]) =>
    setJustRead((old) => new Set([...old, ...ids]));
  const markNotice = (n: InboxNotice) => {
    markNotices([n.id]);
    inbox.markNoticeRead(n);
  };

  // The filter only when there is something to split; else everything.
  const splits =
    inbox.alerts.some((a) => a.level === "warning") &&
    inbox.alerts.some((a) => a.level === "error");
  const level = splits ? levelFilter : "all";
  const live = inbox.alerts.filter((a) => level === "all" || a.level === level);
  const now = Date.now();
  const liveUnread = live.filter((a) => !a.read);
  const liveRead = live.filter((a) => a.read);
  const kindMatch = NOTICE_KINDS.find((k) => k.key === kind)?.match;
  const notices = inbox.notices.filter(
    (n) => (noticeFilter === "all" || !n.read) && (!kindMatch || kindMatch(n)),
  );

  const pool = (address?: string) => {
    const found = alertPool(address);
    return found ? <TokenPair pool={found} /> : null;
  };
  const view = (
    item: { pool?: string; position?: string; read: boolean },
    mark: () => void,
  ) => {
    const target = alertPosition(item.position);
    if (target)
      return (
        <button
          className="button small"
          onClick={() => {
            if (onViewPosition(target.address) && !item.read) mark();
          }}
        >
          {uiText("Ver posição")} <ArrowUpRight size={14} />
        </button>
      );
    const pool = item.pool;
    return pool ? (
      <button className="button small" onClick={() => onViewPool(pool)}>
        {uiText("Ver pool")} <ArrowUpRight size={14} />
      </button>
    ) : null;
  };
  const liveRow = (a: InboxAlert) => (
    <div className={"alert-row" + (a.read ? " is-read" : "")} key={a.id}>
      <AlertSymbol level={a.level} />
      <div>
        <strong>{uiText(a.title)}</strong>
        {pool(a.pool)}
        <p>{uiText(a.text)}</p>
      </div>
      {a.since ? (
        <span className="small-label" title={uiText(sinceTitle(a.since.exact))}>
          {uiText(sinceText(a.since, now))}
        </span>
      ) : (
        <span className="small-label">{uiText(timeText(a.time))}</span>
      )}
      {view(a, () => inbox.markAlertRead(a))}
      {!a.read && (
        <MarkRead title={a.title} onClick={() => inbox.markAlertRead(a)} />
      )}
    </div>
  );
  const noticeRow = (n: InboxNotice) => (
    <div className={"alert-row" + (n.read ? " is-read" : "")} key={n.id}>
      <AlertSymbol level={n.level} />
      <div>
        <strong>{uiText(n.title)}</strong>
        {pool(n.pool) ??
          (n.pair ? <span className="small-label">{n.pair}</span> : null)}
        {n.details.length > 0 && (
          <p className="alert-details">{uiText(n.details.join("\n"))}</p>
        )}
        {n.muted && (
          <p className="alert-muted">
            <BellSlash size={12} /> {uiText("silenciado no Telegram")}
          </p>
        )}
      </div>
      <span
        className="small-label alert-time"
        title={uiText(dateTimeText(n.at))}
      >
        {uiText(timeText(n.at))}
      </span>
      {view(n, () => markNotice(n))}
      {!n.read && <MarkRead title={n.title} onClick={() => markNotice(n)} />}
    </div>
  );
  const empty = (text: string, icon: ReactNode = <Bell size={34} />) => (
    <div className="empty-state">
      {icon}
      <h3>{uiText(text)}</h3>
    </div>
  );

  if (!account) {
    const locked = LOCKED[vault];
    return (
      <section className="panel">
        <div className="empty-state alerts-locked">
          <LockKey size={34} />
          <h3>{uiText(locked.title)}</h3>
          <p className="muted">{uiText(locked.text)}</p>
          {onUnlock && (
            <button type="button" className="button primary" onClick={onUnlock}>
              {uiText(locked.action)}
            </button>
          )}
        </div>
      </section>
    );
  }
  return (
    <section className="panel">
      <div className="section-heading alerts-now-heading">
        <h3 className="alerts-section-title">{uiText("Agora")}</h3>
        {splits && (
          <div
            className="filter-tabs"
            role="group"
            aria-label={uiText("Tipo de alerta")}
          >
            {LEVELS.map(([id, label]) => (
              <button
                key={id}
                type="button"
                className={level === id ? "active" : ""}
                aria-pressed={level === id}
                onClick={() => setLevelFilter(id)}
              >
                {uiText(label)}
              </button>
            ))}
          </div>
        )}
        <div className="alerts-actions">
          {inbox.unread > 0 && (
            <button
              className="button small"
              onClick={() => {
                markNotices(
                  inbox.notices.filter((n) => !n.read).map((n) => n.id),
                );
                inbox.markAllRead();
              }}
            >
              <Checks size={16} />
              {uiText(markAllText(inbox.unread))}
            </button>
          )}
          <button className="button small" onClick={onRules}>
            <Gear size={16} />
            {uiText("Regras de alerta")}
          </button>
        </div>
      </div>
      <div className="alerts-list">
        {liveUnread.map(liveRow)}
        {!liveUnread.length &&
          empty(
            noAlertsText(
              inbox.liveRead,
              liveRead.length ? "Sem alertas não lidos" : "Sem alertas",
            ),
          )}
      </div>
      {liveRead.length > 0 && (
        <>
          <button
            type="button"
            className="text-button alerts-show-read"
            aria-expanded={showRead}
            onClick={() => setShowRead(!showRead)}
          >
            {showRead
              ? uiText("Ocultar lidos")
              : uiText(`Mostrar lidos (${liveRead.length})`)}
          </button>
          {showRead && (
            <div className="alerts-list alerts-read">
              {liveRead.map(liveRow)}
            </div>
          )}
        </>
      )}
      <div className="section-heading alerts-history-heading">
        <h3 className="alerts-section-title">{uiText("Histórico do bot")}</h3>
        <div
          className="filter-tabs"
          role="group"
          aria-label={uiText("Avisos do bot")}
        >
          {(
            [
              ["all", "Todos"],
              ["unread", "Não lidos"],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              className={noticeFilter === id ? "active" : ""}
              aria-pressed={noticeFilter === id}
              onClick={() => setNoticeFilter(id)}
            >
              {uiText(label)}
            </button>
          ))}
        </div>
        <select
          aria-label={uiText("Tipo de aviso")}
          value={kind}
          onChange={(event) => setKind(event.target.value)}
        >
          <option value="all">{uiText("Todos os tipos")}</option>
          {NOTICE_KINDS.map((k) => (
            <option key={k.key} value={k.key}>
              {uiText(k.label)}
            </option>
          ))}
        </select>
      </div>
      <NoticesStuck inbox={inbox} />
      <div className="alerts-list">
        {byDay(
          notices,
          (n) => Date.parse(n.at),
          (n) => !n.read || justRead.has(n.id),
          now,
        ).flatMap((group) => [
          <h4 className="alerts-day" key={`day:${group.label}`}>
            {uiText(group.label)}
          </h4>,
          ...group.items.map(noticeRow),
        ])}
        {!notices.length &&
          empty(
            inbox.noticesRead.at === undefined
              ? inbox.noticesRead.failed
                ? "Não consegui ler os avisos do bot"
                : "Lendo os avisos do bot…"
              : noticeFilter === "unread"
                ? "Nada não lido"
                : "Sem avisos do bot",
          )}
      </div>
      <div className="table-footnote">
        {uiText(
          "Alertas não executam operações. O histórico mostra os avisos que o bot envia ao Telegram (últimos 30 dias, até 500), inclusive os silenciados, que não contam no sino.",
        )}
      </div>
    </section>
  );
}
