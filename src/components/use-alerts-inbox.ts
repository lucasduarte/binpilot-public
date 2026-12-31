"use client";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  alertSignature,
  isRead,
  liveAlertsComplete,
  markRead,
  OPERATION_ALERT_PREFIX,
  parseReadState,
  reconcileReadState,
  serializeReadState,
  type ReadItem,
  type ReadState,
} from "@/lib/alert-read-state";
import {
  parseSinceState,
  reconcileSince,
  SINCE_STEP_MS,
  type SinceEntry,
  type SinceState,
} from "@/lib/alert-since";
import type { ReadState as DataRead } from "@/lib/data-age";
import type { NoticeHistoryEntry } from "@/lib/notification-history";
import { api, TerminalApiError } from "@/lib/terminal-api";
import type { TerminalAlert } from "@/lib/types";

const ALERTS_KEY = "binpilot-community.alerts.read";
const NOTICES_KEY = "binpilot-community.notices.read";
const SINCE_KEY = "binpilot-community.alerts.since";
const NOTICES_POLL_MS = 60_000;

function load(key: string): ReadState {
  try {
    return parseReadState(window.localStorage.getItem(key));
  } catch {
    return {};
  }
}
function save(key: string, state: ReadState) {
  try {
    window.localStorage.setItem(key, serializeReadState(state));
  } catch {
    /* no storage: read marks last for this page only */
  }
}

/** One namespace of read marks, kept in localStorage (and in memory when
 * storage is unavailable), shared with other tabs. */
function useReadState(
  key: string,
  items: ReadItem[],
  options: { complete: boolean | ((key: string) => boolean); rearm: boolean },
) {
  const [state, setState] = useState<ReadState>({});
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    setState(load(key));
    setLoaded(true);
    const onStorage = (event: StorageEvent) => {
      if (event.key === key) setState(parseReadState(event.newValue));
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [key]);
  const signature = items.map((item) => `${item.key}\n${item.sig}`).join("\n");
  const { complete, rearm } = options;
  useEffect(() => {
    if (!loaded) return;
    setState((current) => {
      const next = reconcileReadState(current, items, Date.now(), {
        complete,
        rearm,
      });
      if (next !== current) save(key, next);
      return next;
    });
    // `signature` stands for `items`.
  }, [loaded, signature, complete, rearm, key]);
  const mark = useCallback(
    (marked: ReadItem[]) =>
      setState((current) => {
        const next = markRead(current, marked, Date.now());
        if (next !== current) save(key, next);
        return next;
      }),
    [key],
  );
  return { state, mark };
}

export type InboxNotice = NoticeHistoryEntry & { read: boolean };
/** The open position an alert or a notice is about (use-panel-alerts.ts
 * alertPosition): "Ver posição" when there is one, else "Ver pool". */
export type AlertPositionOf = (
  position?: string,
) => { address: string } | undefined;
/** "Ver posição": true once the card is shown (false: the owner kept an
 * unsaved edit, or the position closed); only then is the alert read. */
export type ViewAlertPosition = (position: string) => boolean;
/** `since`: a position alert's start as this browser saw it (alert-since.ts);
 * none for the operations' alerts, which carry their own time. */
export type InboxAlert = TerminalAlert & { read: boolean; since?: SinceEntry };

const alertItem = (alert: TerminalAlert): ReadItem => ({
  key: alert.id,
  sig: alertSignature(alert),
});
const noticeItem = (notice: NoticeHistoryEntry): ReadItem => ({
  key: notice.id,
  sig: "n",
});

/** "Marcar todos (12) como lidos": the count of what it marks (the bell
 * lists only some of them). */
export const markAllText = (count: number) =>
  `Marcar todos (${count}) como lidos`;

/** What privacy mode shows instead of what carries amounts. */
export const HIDDEN_ALERT_TEXT = "valores ocultos";
/** A SOL or dollar amount inside a title: "0,85 SOL", "+0,0123 SOL",
 * "$1,234.56", "1,5 USDC", and the "−$12.34" of notices kept from
 * before the app wrote only "$". */
const AMOUNT =
  /[+−-]?(?:US\$|\$)\s?\d[\d.,]*|[+−-]?\d[\d.,]*\s?(?:SOL|USDC)\b/g;
/** The title with its SOL and dollar amounts veiled (the panel's "••••••"):
 * "Varredura automática: 2 tokens vendidos · ≥ •••••• SOL". */
export const hideAmounts = (text: string) =>
  text.replace(AMOUNT, (amount) => {
    const unit = /SOL|USDC/.exec(amount)?.[0];
    return unit ? `•••••• ${unit}` : "$••••••";
  });

/** The start of a position alert, while its record is about the same
 * condition (same signature). */
function sinceOf(state: SinceState, alert: TerminalAlert) {
  const entry = state.entries[alert.id];
  return entry && entry.sig === alertSignature(alert) ? { since: entry } : {};
}

/** Since when the position alerts are on (alert-since.ts), kept in
 * localStorage; read again each minute so a gap with nobody watching is
 * known. */
function useAlertsSince(alerts: TerminalAlert[], complete: boolean) {
  const [state, setState] = useState<SinceState>({ entries: {} });
  const [loaded, setLoaded] = useState(false);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    try {
      setState(parseSinceState(window.localStorage.getItem(SINCE_KEY)));
    } catch {
      /* no storage: kept for this page only */
    }
    setLoaded(true);
    const timer = setInterval(() => setTick((t) => t + 1), SINCE_STEP_MS);
    return () => clearInterval(timer);
  }, []);
  const items = alerts
    .filter((alert) => !alert.id.startsWith(OPERATION_ALERT_PREFIX))
    .map(alertItem);
  const signature = items.map((item) => `${item.key}:${item.sig}`).join("|");
  useEffect(() => {
    if (!loaded) return;
    setState((current) => {
      const next = reconcileSince(current, items, Date.now(), complete);
      if (next !== current)
        try {
          window.localStorage.setItem(SINCE_KEY, JSON.stringify(next));
        } catch {
          /* no storage */
        }
      return next;
    });
    // `signature` stands for `items`; `tick` reads again each minute.
  }, [loaded, signature, complete, tick]);
  return state;
}

/** The inbox as this viewer sees it: each live alert and notice read or
 * unread, and the bell's count. A notice the owner silenced on Telegram (its
 * type, or "🔕 1h" on its position) comes read: /alertas lists it, the bell
 * never counts it. `hidden` (privacy mode): the notices' details (the
 * Telegram text: sales, fees, PnL) and the operations' summaries give way to
 * HIDDEN_ALERT_TEXT, and the SOL and dollar amounts of the notices' titles
 * are veiled; the rest of the titles, pairs and times stay. Pure. */
export function inboxView(
  alerts: TerminalAlert[],
  notices: NoticeHistoryEntry[],
  state: { live: ReadState; history: ReadState },
  hidden: boolean,
  since: SinceState = { entries: {} },
) {
  const liveAlerts: InboxAlert[] = alerts.map((alert) => ({
    ...alert,
    ...sinceOf(since, alert),
    ...(hidden && alert.id.startsWith(OPERATION_ALERT_PREFIX)
      ? { text: HIDDEN_ALERT_TEXT }
      : {}),
    read: isRead(state.live, alertItem(alert)),
  }));
  const noticeList: InboxNotice[] = notices.map((notice) => ({
    ...notice,
    ...(hidden
      ? {
          title: hideAmounts(notice.title),
          ...(notice.details.length ? { details: [HIDDEN_ALERT_TEXT] } : {}),
        }
      : {}),
    read: !!notice.muted || isRead(state.history, noticeItem(notice)),
  }));
  const unread =
    liveAlerts.filter((a) => !a.read).length +
    noticeList.filter((n) => !n.read).length;
  return { alerts: liveAlerts, notices: noticeList, unread };
}

/** The bell's and /alertas' list: the live conditions and the bot's notices
 * (polled from the engine), each read or unread for this viewer. */
export function useAlertsInbox({
  alerts,
  complete,
  account,
  hidden,
  unread,
}: {
  alerts: TerminalAlert[];
  /** The live alerts were computed from loaded data, per read: the
   * positions' (with the alert rules) and the operations'. */
  complete: { positions: boolean; operations: boolean };
  /** A wallet is open: the notices are read from the engine. */
  account: boolean;
  /** Privacy mode ("ocultar valores"). */
  hidden: boolean;
  /** Why the positions or the operations were never read. */
  unread?: string;
}) {
  const [notices, setNotices] = useState<NoticeHistoryEntry[]>([]);
  /** The notices' read: "no notice" is only said once they were read. */
  const [noticesRead, setNoticesRead] = useState<DataRead>({});
  const [noticesLoaded, setNoticesLoaded] = useState(false);
  useEffect(() => {
    if (!account) {
      setNotices([]);
      setNoticesRead({});
      setNoticesLoaded(false);
      return;
    }
    let stop = false;
    let expired = false;
    const read = () =>
      api<{ notices: NoticeHistoryEntry[] }>("notices")
        .then((body) => {
          expired = false;
          if (stop || !Array.isArray(body?.notices)) return;
          setNotices(body.notices);
          setNoticesRead({ at: Date.now() });
          setNoticesLoaded(true);
        })
        .catch((error) => {
          if (error instanceof TerminalApiError && error.status === 401)
            expired = true;
          if (!stop)
            setNoticesRead(({ at }) => ({
              at,
              failed:
                error instanceof Error ? error.message : "Falha na consulta.",
            }));
        });
    void read();
    const timer = setInterval(() => {
      if (!expired || !document.hidden) void read();
    }, NOTICES_POLL_MS);
    const onVisible = () => {
      if (expired && !document.hidden) void read();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      stop = true;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [account]);

  const alertItems = useMemo(() => alerts.map(alertItem), [alerts]);
  const noticeItems = useMemo(() => notices.map(noticeItem), [notices]);
  const { positions, operations } = complete;
  const liveComplete = useMemo(
    () => liveAlertsComplete(positions, operations),
    [positions, operations],
  );
  const live = useReadState(ALERTS_KEY, alertItems, {
    complete: liveComplete,
    rearm: true,
  });
  const history = useReadState(NOTICES_KEY, noticeItems, {
    complete: noticesLoaded,
    rearm: false,
  });

  const since = useAlertsSince(alerts, positions);
  const view = inboxView(
    alerts,
    notices,
    { live: live.state, history: history.state },
    hidden,
    since,
  );

  const { mark: markLive } = live;
  const { mark: markHistory } = history;
  const markAlertRead = useCallback(
    (alert: TerminalAlert) => markLive([alertItem(alert)]),
    [markLive],
  );
  const markNoticeRead = useCallback(
    (notice: NoticeHistoryEntry) => markHistory([noticeItem(notice)]),
    [markHistory],
  );
  const markAllRead = () => {
    markLive(alertItems);
    markHistory(noticeItems);
  };
  return {
    ...view,
    /** Where the live alerts come from was not read yet, or could not be;
     * "closed": no wallet is open, so nothing is being read. */
    liveRead: (!account
      ? "closed"
      : positions && operations
        ? "ready"
        : unread
          ? "failed"
          : "reading") as "closed" | "ready" | "failed" | "reading",
    noticesRead,
    markAlertRead,
    markNoticeRead,
    markAllRead,
  };
}
export type AlertsInbox = ReturnType<typeof useAlertsInbox>;
/** The bot's notices are read each minute: two misses are a silence. */
export const NOTICES_STALE_MS = 3 * 60_000;
/** What an empty list of live alerts means. */
export const noAlertsText = (
  read: AlertsInbox["liveRead"],
  empty: string,
): string =>
  ({
    closed:
      "Entre com uma carteira para ver os alertas das posições e os avisos do bot.",
    reading: "Lendo as posições…",
    failed: "Não consegui ler as posições: podem faltar alertas.",
    ready: empty,
  })[read];
