"use client";
import { uiText, uiLocale } from "@/lib/i18n";
import { dollarResultSum } from "@/lib/position-unit";
import { Skeleton } from "./skeleton";
import { useAskedRead } from "./use-late-read";
import { terminalFetch } from "@/lib/browser-key";
import { numberFormat } from "@/lib/display-format";
import { performanceSummary } from "@/lib/consolidated-pnl";
import { SolStrip } from "./sol-strip";
import { ConfirmRemove, removeWalletText } from "./confirm-remove";
import { WalletForm, walletSaveBody } from "./wallet-form";
import { portfolioTotals } from "@/lib/dashboard";
import {
  feesToCollectCard,
  portfolioPnlTotals,
  solPriceUsd,
} from "@/lib/portfolio-pnl-totals";
import { valueNowCard } from "@/lib/value-now-card";
import { inRangeCard } from "@/lib/portfolio-world";
import { capitalSum } from "@/lib/position-capital";
import { blueChipClosedCard } from "@/lib/blue-chip-closed-pnl";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ArrowClockwise,
  ArrowSquareOut,
  Copy,
  Eye,
  MagnifyingGlass,
  PencilSimple,
  Star,
  Plus,
  Trash,
  Wallet,
  X,
} from "@phosphor-icons/react";
import { GuardedPositionCard } from "./position-card";
import { tabCoordinator } from "@/lib/tab-leader";
import { walletWatchTopic } from "@/lib/share-topics";
import { cardAmount } from "@/lib/card-format";
import { WalletClosedCard } from "./closed-pnl-card";
import { UsdStrip } from "./usd-strip";
import { filterWorld, usdStrip } from "@/lib/portfolio-usd-totals";
import { ClosedPoolHeading } from "./closed-position-card";
import { TokenPair, TokenAmount } from "./token-avatar";
import { SortHeader, useTableSort } from "./sort-header";
import type { SortColumns } from "@/lib/table-sort";
import { NO_OPS, PnlShareDialog } from "./pnl-share-dialog";
import { ConsolidatedPnlCard } from "./consolidated-pnl-card";
import { portfolioPnl, visiblePositions } from "@/lib/dashboard";
import {
  walletClosedShareModel,
  type PnlShareModel,
} from "@/lib/pnl-share-card";
import { withOwnClose } from "@/lib/recent-closed";
import type {
  Operation,
  Position,
  WatchedWallet,
  WalletHistoryPage,
  WalletHistoryPool,
  WalletClosedPosition,
  WalletPositionEvent,
} from "@/lib/types";

const short = (s: string) => `${s.slice(0, 5)}…${s.slice(-5)}`;
const number = (n: number, digits = 2) =>
  numberFormat({ maximumFractionDigits: digits }).format(n);
const money = (n?: number) => cardAmount(n, "usd");
const sol = (n?: number) => cardAmount(n, "sol");
const color = (n?: number) => (!n ? "" : n < 0 ? "negative" : "positive");
const date = (s?: string) => (s ? new Date(s).toLocaleString(uiLocale()) : "—");
/** "atualizado há 2 min · a cada 30 s": how old the read on screen is, and
 * how often it is read again. */
export function updatedAgoText(at: string, now: number) {
  const minutes = Math.max(0, Math.floor((now - Date.parse(at)) / 60_000));
  const when =
    minutes < 1
      ? "agora"
      : minutes < 60
        ? `há ${minutes} min`
        : `há ${Math.floor(minutes / 60)} h`;
  return `atualizado ${when} · a cada 30 s`;
}
/** updatedAgoText kept current (a failed read leaves the age growing). */
function UpdatedAgo({ at }: { at: string }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [at]);
  return (
    <span title={uiText(date(at))}>{uiText(updatedAgoText(at, now))}</span>
  );
}

/** The right side with no wallet open: none saved yet ("Salvar uma
 * carteira" takes the cursor to the form's name field), or none chosen. */
export function WatchEmpty({
  none,
  unread = false,
  onRead,
  onSave,
}: {
  none: boolean;
  /** The list could not be read. */
  unread?: boolean;
  onRead?: () => void;
  onSave: () => void;
}) {
  return (
    <section className="panel empty-state wallet-watch-empty">
      <Wallet size={38} />
      <h2>
        {unread
          ? uiText("Não consegui ler as carteiras salvas")
          : none
            ? uiText("Nenhuma carteira salva")
            : uiText("Escolha uma carteira na lista")}
      </h2>
      {unread && onRead && (
        <button type="button" className="button" onClick={onRead}>
          {uiText("Tentar novamente")}
        </button>
      )}
      {/* The form beside it holds the one brass "Salvar carteira": this one
          only takes you there. */}
      {none && (
        <button type="button" className="button" onClick={onSave}>
          <Plus size={17} /> {uiText("Salvar uma carteira")}
        </button>
      )}
    </section>
  );
}

/** The Painel's SOL strip (sol-strip.tsx: Valor agora, PnL, Taxas a coletar,
 * Na faixa) over a saved wallet's positions, the same card computations as
 * the board's. The SOL price is read from its own positions, else the
 * panel's. */
export function WatchedSolStrip({
  positions,
  loaded,
  hidden,
  solUsd,
}: {
  positions: Position[];
  loaded: boolean;
  hidden: boolean;
  solUsd?: number;
}) {
  const price = solPriceUsd(positions) ?? solUsd;
  const totals = portfolioTotals(positions);
  const pnl = portfolioPnl(positions, loaded);
  const solPositions = filterWorld(positions, "SOL");
  return (
    <SolStrip
      label="Resumo da carteira"
      hidden={hidden}
      loaded={loaded}
      more={false}
      positionCount={solPositions.length}
      placedNow={valueNowCard(positions, "SOL", loaded, true)}
      fees={feesToCollectCard(
        { sol: totals.feesSol, usd: totals.feesUsd },
        price,
        loaded,
      )}
      pnl={pnl.sol}
      pnlTotal={pnl.total}
      pnlUsd={dollarResultSum(solPositions).value}
      pnlPercent={portfolioPnlTotals(positions).percent}
      pnlSplit={capitalSum(solPositions, "sol")?.split}
      closed={blueChipClosedCard([], false)}
      closedCount={0}
      onClosedList={() => {}}
      performance={performanceSummary(positions)}
      inRange={inRangeCard(positions, "SOL")}
    />
  );
}
async function request<T>(
  path: string,
  signal?: AbortSignal,
  body?: unknown,
): Promise<T> {
  const response = await terminalFetch(`/api/terminal/${path}`, {
    signal,
    method: body === undefined ? "GET" : "POST",
    headers:
      body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok || data.error)
    throw new Error(data.error || "Falha ao consultar a carteira.");
  return data as T;
}
type Portfolio = { positions: Position[]; sol: number; updatedAt: string };
const pair = (p: WalletHistoryPool) => ({
  x: { mint: p.tokenX, symbol: p.symbolX, decimals: 0 },
  y: { mint: p.tokenY, symbol: p.symbolY, decimals: 0 },
});
const EVENT_LABELS = {
  add: "Aporte",
  remove: "Retirada",
  claim_fee: "Coleta de taxas",
  claim_reward: "Coleta de recompensas",
};
/** Sortable columns of a position's movements (Tokens and Transação are
 * not: two amounts of different tokens, a signature). */
const EVENT_COLUMNS = {
  date: {
    value: (e: WalletPositionEvent) =>
      e.timestamp ? new Date(e.timestamp) : undefined,
    first: "desc",
  },
  action: {
    value: (e: WalletPositionEvent) => EVENT_LABELS[e.action],
    first: "asc",
  },
  usd: { value: (e: WalletPositionEvent) => e.usd, first: "desc" },
} satisfies SortColumns<WalletPositionEvent>;
function Events({
  wallet,
  target,
  hidden,
  onClose,
}: {
  wallet: string;
  target: { address: string; pool: WalletHistoryPool };
  hidden: boolean;
  onClose: () => void;
}) {
  const [events, setEvents] = useState<WalletPositionEvent[]>([]);
  const [busy, setBusy] = useState(true),
    [error, setError] = useState("");
  const [limit, setLimit] = useState(50);
  useEffect(() => {
    const controller = new AbortController();
    void request<{ events: WalletPositionEvent[] }>(
      `wallet/${wallet}/history/${target.pool.address}/${target.address}`,
      controller.signal,
    )
      .then((data) => {
        if (!controller.signal.aborted) setEvents(data.events);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message);
      })
      .finally(() => {
        if (!controller.signal.aborted) setBusy(false);
      });
    return () => controller.abort();
  }, [wallet, target.address, target.pool.address]);
  const labels = EVENT_LABELS;
  // Latest first (the read's order) until a header is clicked; remembered.
  const table = useTableSort("wallet-events", EVENT_COLUMNS);
  const shown = table.apply(events);
  const symbol = (mint: string) =>
    mint === target.pool.tokenX
      ? target.pool.symbolX
      : mint === target.pool.tokenY
        ? target.pool.symbolY
        : short(mint);
  return (
    <section
      className="panel watch-events"
      aria-label={uiText(`Movimentações da posição ${target.address}`)}
    >
      <div className="section-header">
        <div>
          <h2 className="heading-with-icon">
            <TokenPair pool={pair(target.pool)} />
            {uiText("Movimentações ·")} {target.pool.name}
          </h2>
          <p>
            {uiText("Posição")} {short(target.address)}
          </p>
        </div>
        <button
          className="icon-button"
          aria-label={uiText("Fechar movimentações")}
          onClick={onClose}
        >
          <X size={20} />
        </button>
      </div>
      {busy ? (
        <p role="status">{uiText("Consultando histórico da Meteora…")}</p>
      ) : error ? (
        <p className="error-banner" role="alert">
          {uiText(error)}
        </p>
      ) : !events.length ? (
        <p className="muted">{uiText("Sem movimentações.")}</p>
      ) : (
        <>
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <SortHeader
                    column="date"
                    sort={table.sort}
                    onSort={table.toggle}
                  >
                    {uiText("Data")}
                  </SortHeader>
                  <SortHeader
                    column="action"
                    sort={table.sort}
                    onSort={table.toggle}
                  >
                    {uiText("Movimento")}
                  </SortHeader>
                  <th>{uiText("Tokens")}</th>
                  <SortHeader
                    column="usd"
                    sort={table.sort}
                    onSort={table.toggle}
                  >
                    {uiText("Valor histórico")}
                  </SortHeader>
                  <th>{uiText("Transação")}</th>
                </tr>
              </thead>
              <tbody>
                {shown.slice(0, limit).map((e) => (
                  <tr key={`${e.signature}:${e.ixIndex}:${e.action}`}>
                    <td>{uiText(date(e.timestamp))}</td>
                    <td>{uiText(labels[e.action])}</td>
                    <td>
                      {hidden ? (
                        "••••••"
                      ) : (
                        <>
                          <TokenAmount
                            token={{ mint: e.tokenX, symbol: symbol(e.tokenX) }}
                          >
                            {number(Number(e.amountX))} {symbol(e.tokenX)}
                          </TokenAmount>
                          {" + "}
                          <TokenAmount
                            token={{ mint: e.tokenY, symbol: symbol(e.tokenY) }}
                          >
                            {number(Number(e.amountY))} {symbol(e.tokenY)}
                          </TokenAmount>
                        </>
                      )}
                    </td>
                    <td>{hidden ? "••••••" : money(e.usd)}</td>
                    <td>
                      <a
                        className="text-button"
                        href={`https://solscan.io/tx/${e.signature}`}
                        target="_blank"
                        rel="noreferrer"
                      >
                        {short(e.signature)} <ArrowSquareOut size={14} />
                      </a>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {events.length > limit && (
            <button
              className="button small"
              onClick={() => setLimit((n) => n + 50)}
            >
              {uiText("Mostrar mais movimentações")}
            </button>
          )}
        </>
      )}
    </section>
  );
}
export function WalletWatch({
  hidden,
  network,
  seedAddress,
  notify,
  operations,
  onShareOperation,
  solUsd,
  focus,
  onFocused,
  onShownOnBoard,
  onSaved,
}: {
  hidden: boolean;
  network: string;
  seedAddress: string;
  /** The header search's wallet: selected when saved, else put in the
   * form with the name field focused (a wallet is viewed once saved). */
  focus?: { address: string; at: number };
  /** That wallet was selected (or put in the form). */
  onFocused?: () => void;
  /** A wallet was just switched on for the Painel and Telegram. */
  onShownOnBoard?: () => void;
  /** The list as it is after each change made here. */
  onSaved?: (wallets: WatchedWallet[]) => void;
  /** The panel's SOL price (US$), for a wallet with no SOL position. */
  solUsd?: number;
  notify: (text: string) => void;
  /** This terminal's operations (the panel's list, closes enriched). */
  operations?: readonly Operation[];
  /** Opens the card of a close this terminal made. */
  onShareOperation?: (op: Operation) => void;
}) {
  const [wallets, setWallets] = useState<WatchedWallet[]>([]),
    [selected, setSelected] = useState("");
  const [loaded, setLoaded] = useState(false),
    [saving, setSaving] = useState(false),
    [listError, setListError] = useState(""),
    // The switch "Mostrar no Painel e no Telegram": said beside it.
    [panelError, setPanelError] = useState(""),
    // The list itself could not be read: not "nenhuma carteira salva".
    [listUnread, setListUnread] = useState(false),
    [listTurn, setListTurn] = useState(0);
  const [input, setInput] = useState(seedAddress),
    [label, setLabel] = useState("");
  const [view, setView] = useState<"open" | "history">("open");
  const [portfolioData, setPortfolio] = useState<Portfolio | null>(null),
    [portfolioBusy, setPortfolioBusy] = useState(false),
    [portfolioError, setPortfolioError] = useState("");
  const [historyData, setHistory] = useState<WalletHistoryPage | null>(null),
    [page, setPage] = useState(1),
    [historyBusy, setHistoryBusy] = useState(false),
    [historyError, setHistoryError] = useState("");
  const [closedPool, setClosedPool] = useState<WalletHistoryPool | null>(null),
    [closedData, setClosed] = useState<WalletClosedPosition[]>([]),
    [closedBusy, setClosedBusy] = useState(false),
    [closedError, setClosedError] = useState("");
  const [portfolioSource, setPortfolioSource] = useState("");
  const [historySource, setHistorySource] = useState("");
  const [closedSource, setClosedSource] = useState("");
  const [closedLimit, setClosedLimit] = useState(20);
  const portfolio = portfolioSource === selected ? portfolioData : null;
  const history =
    historySource === selected && historyData?.page === page
      ? historyData
      : null;
  const closed =
    closedSource === `${selected}:${closedPool?.address}` ? closedData : [];
  const revisionSeen = useRef(0);
  const [revision, setRevision] = useState(0),
    [query, setQuery] = useState("");
  const [eventsTarget, setEventsTarget] = useState<{
    address: string;
    pool: WalletHistoryPool;
  } | null>(null);
  const [share, setShare] = useState<
    { position: Position; observedAt: string } | { model: PnlShareModel } | null
  >(null);
  const [now, setNow] = useState(Date.now());
  /** The saved wallet whose removal is being asked. */
  const [removing, setRemoving] = useState("");
  const labelField = useRef<HTMLInputElement>(null);
  /** The saved wallet the form is about, and its star: as saved, unless the
   * owner changes it. */
  const existing = wallets.find((w) => w.address === input.trim());
  const [starChoice, setStarChoice] = useState<boolean>();
  const star = starChoice ?? !!existing?.smart;
  const focusDone = useRef(0);
  useEffect(() => {
    if (!focus || !loaded || focusDone.current === focus.at) return;
    focusDone.current = focus.at;
    // Used once: coming back to Carteiras keeps the wallet chosen there.
    onFocused?.();
    if (wallets.some((w) => w.address === focus.address)) {
      setSelected(focus.address);
      return;
    }
    setInput(focus.address);
    labelField.current?.focus();
    notify("Dê um nome à carteira e salve para ver as posições dela.");
  }, [focus, loaded, wallets, notify, onFocused]);
  const closeShare = useCallback(() => setShare(null), []);
  const active = wallets.find((w) => w.address === selected);
  const selection = useRef(selected);
  selection.current = selected;
  useEffect(() => {
    const controller = new AbortController();
    void request<{ wallets: WatchedWallet[] }>(
      "watched-wallets",
      controller.signal,
    )
      .then((data) => {
        if (controller.signal.aborted) return;
        setListUnread(false);
        setListError("");
        setWallets(data.wallets);
        if (data.wallets.length) setInput("");
        let previous = "";
        try {
          previous =
            localStorage.getItem(
              `binpilot-community-watch-selected:${network}`,
            ) || "";
        } catch {
          /* storage optional */
        }
        setSelected(
          data.wallets.find((w) => w.address === previous)?.address ||
            data.wallets[0]?.address ||
            "",
        );
      })
      .catch((e) => {
        if (controller.signal.aborted) return;
        setListUnread(true);
        setListError(e.message);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoaded(true);
      });
    return () => controller.abort();
  }, [network, listTurn]);
  useEffect(() => {
    if (selected)
      try {
        localStorage.setItem(
          `binpilot-community-watch-selected:${network}`,
          selected,
        );
      } catch {
        /* storage optional */
      }
    setPortfolio(null);
    setPortfolioError("");
    setHistory(null);
    setHistoryError("");
    setPage(1);
    setClosedPool(null);
    setClosed([]);
    setEventsTarget(null);
    setShare(null);
    setQuery("");
  }, [selected, network]);
  useEffect(() => {
    if (!selected) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let running = false;
    // Only the first read of a run started by the refresh button is forced.
    let forced = revisionSeen.current !== revision;
    revisionSeen.current = revision;
    async function poll() {
      if (controller.signal.aborted) return;
      // A hidden tab does not read the watched wallet; it catches up on return.
      if (document.hidden) {
        timer = setTimeout(() => void poll(), 30000);
        return;
      }
      running = true;
      setPortfolioBusy(true);
      try {
        // Tabs of this browser share one read of the watched wallet; the
        // refresh button accepts only a very recent one.
        const force = forced;
        forced = false;
        const data = await tabCoordinator().sharedRead<Portfolio>(
          walletWatchTopic(network, selected),
          (signal) => request<Portfolio>(`wallet/${selected}`, signal),
          {
            maxAgeMs: force ? 8_000 : 25_000,
            signal: controller.signal,
          },
        );
        if (controller.signal.aborted) return;
        setPortfolio(data);
        setPortfolioSource(selected);
        setPortfolioError("");
        setNow(Date.now());
      } catch (e) {
        if (!controller.signal.aborted)
          setPortfolioError(
            e instanceof Error ? e.message : "Falha ao consultar posições.",
          );
      } finally {
        running = false;
        if (!controller.signal.aborted) {
          setPortfolioBusy(false);
          timer = setTimeout(() => void poll(), 30000);
        }
      }
    }
    void poll();
    const onVisible = () => {
      if (document.hidden || running || controller.signal.aborted) return;
      clearTimeout(timer);
      void poll();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      controller.abort();
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [selected, revision, network]);
  useEffect(() => {
    if (!selected || view !== "history") return;
    const controller = new AbortController();
    setHistoryBusy(true);
    setHistoryError("");
    setHistory(null);
    void request<WalletHistoryPage>(
      `wallet/${selected}/history?page=${page}`,
      controller.signal,
    )
      .then((data) => {
        if (!controller.signal.aborted) {
          setHistory(data);
          setHistorySource(selected);
        }
      })
      .catch((e) => {
        if (!controller.signal.aborted) setHistoryError(e.message);
      })
      .finally(() => {
        if (!controller.signal.aborted) setHistoryBusy(false);
      });
    return () => controller.abort();
  }, [selected, view, page, revision]);
  useEffect(() => {
    if (!selected || !closedPool || view !== "history") return;
    const controller = new AbortController();
    setClosedBusy(true);
    setClosedError("");
    setClosed([]);
    setClosedLimit(20);
    void request<{ positions: WalletClosedPosition[] }>(
      `wallet/${selected}/history/${closedPool.address}`,
      controller.signal,
    )
      .then((data) => {
        if (!controller.signal.aborted) {
          setClosed(data.positions);
          setClosedSource(`${selected}:${closedPool.address}`);
        }
      })
      .catch((e) => {
        if (!controller.signal.aborted) setClosedError(e.message);
      })
      .finally(() => {
        if (!controller.signal.aborted) setClosedBusy(false);
      });
    return () => controller.abort();
  }, [selected, closedPool, view, revision]);
  const reading = portfolioBusy || historyBusy || closedBusy;
  /** The owner tapped "Atualizar carteira" and its reads run. */
  const { asked, ask } = useAskedRead(reading);
  const keepList = (list: WatchedWallet[]) => {
    setWallets(list);
    onSaved?.(list);
  };
  async function save(e: React.FormEvent) {
    e.preventDefault();
    setListError("");
    const asked = walletSaveBody({ address: input, label, star, existing });
    if ("error" in asked) {
      setListError(asked.error);
      return;
    }
    setSaving(true);
    try {
      const data = await request<{ wallets: WatchedWallet[] }>(
        "watched-wallets",
        undefined,
        asked.body,
      );
      keepList(data.wallets);
      setSelected(asked.body.address);
      setInput("");
      setLabel("");
      setStarChoice(undefined);
      notify(
        star && !existing?.smart
          ? "Carteira salva e seguida em Smart."
          : "Carteira salva.",
      );
    } catch (e) {
      setListError(e instanceof Error ? e.message : "Não foi possível salvar.");
    } finally {
      setSaving(false);
    }
  }
  /** ⭐ Smart wallet: the engine follows its openings ("Smart" tab). */
  async function toggleSmart(w: WatchedWallet) {
    setSaving(true);
    setListError("");
    try {
      const data = await request<{ wallets: WatchedWallet[] }>(
        "watched-wallets",
        undefined,
        {
          command: "save",
          address: w.address,
          label: w.label,
          smart: !w.smart,
        },
      );
      keepList(data.wallets);
      notify(
        w.smart
          ? `${w.label} não é mais smart.`
          : `${w.label} agora é smart: aberturas e fechamentos na aba Smart.`,
      );
    } catch (e) {
      setListError(e instanceof Error ? e.message : "Não foi possível salvar.");
    } finally {
      setSaving(false);
    }
  }
  /** Shown on the Painel and in Telegram beside the owner's own
   * (outside-wallet.ts), or taken from there. */
  async function togglePanel(w: WatchedWallet) {
    setSaving(true);
    setPanelError("");
    try {
      const data = await request<{ wallets: WatchedWallet[] }>(
        "watched-wallets",
        undefined,
        {
          command: "save",
          address: w.address,
          label: w.label,
          panel: !w.panel,
        },
      );
      keepList(data.wallets);
      if (!w.panel) onShownOnBoard?.();
      notify(
        w.panel
          ? `${w.label} saiu do Painel e do Telegram.`
          : `${w.label} agora aparece no Painel e no Telegram, só leitura.`,
      );
    } catch (e) {
      setPanelError(
        e instanceof Error ? e.message : "Não foi possível salvar.",
      );
    } finally {
      setSaving(false);
    }
  }
  async function unsave(w: WatchedWallet) {
    setSaving(true);
    setListError("");
    try {
      const data = await request<{ wallets: WatchedWallet[] }>(
        "watched-wallets",
        undefined,
        { command: "remove", address: w.address },
      );
      keepList(data.wallets);
      if (selection.current === w.address)
        setSelected(data.wallets[0]?.address || "");
      setRemoving("");
      notify("Carteira removida da lista.");
    } catch (e) {
      setListError(
        e instanceof Error ? e.message : "Não foi possível remover.",
      );
    } finally {
      setSaving(false);
    }
  }
  const veil = (s: string) => (hidden ? "••••••" : s);
  const showEvents = (p: Position) =>
    setEventsTarget({
      address: p.address,
      pool: {
        address: p.pool.address,
        name: p.pool.name,
        tokenX: p.pool.x.mint,
        tokenY: p.pool.y.mint,
        symbolX: p.pool.x.symbol,
        symbolY: p.pool.y.symbol,
        binStep: p.pool.binStep,
        baseFee: p.pool.fee,
      },
    });
  const copy = (value: string) => {
    void navigator.clipboard
      .writeText(value)
      .then(() => notify("Endereço copiado."))
      .catch(() => notify("Não foi possível copiar o endereço."));
  };
  return (
    <>
      <div className="wallet-watch-layout">
        <aside
          className="panel wallet-watch-sidebar"
          aria-label={uiText("Salvas")}
        >
          <div className="section-header">
            <h2>
              {uiText("Salvas")} {/* A list not read is no "0". */}
              {!listUnread && (
                <span className="count">{uiText(wallets.length)}</span>
              )}
            </h2>
          </div>
          <WalletForm
            className="wallet-watch-form"
            address={input}
            label={label}
            star={star}
            existing={existing}
            smartCount={wallets.filter((w) => w.smart).length}
            saving={saving}
            disabled={!loaded}
            labelRef={labelField}
            onAddress={setInput}
            onLabel={setLabel}
            onStar={setStarChoice}
            onSubmit={(e) => void save(e)}
          />
          {listError && (
            <p className="error-banner" role="alert">
              {uiText(listError)}
            </p>
          )}
          {!loaded && <Skeleton label="Carregando carteiras…" count={3} />}
          <div className="wallet-watch-list">
            {wallets.map((w) => (
              <div
                className={`wallet-watch-item${w.address === selected ? " selected" : ""}`}
                key={w.address}
              >
                <button
                  className="wallet-watch-select"
                  aria-pressed={w.address === selected}
                  onClick={() => setSelected(w.address)}
                >
                  <Wallet size={19} />
                  <span>
                    <strong>{w.label}</strong>
                    <small>
                      {short(w.address)}
                      {w.panel && (
                        <span
                          className="outside-mark"
                          role="img"
                          aria-label={uiText("No Painel e no Telegram")}
                          title={uiText("No Painel e no Telegram")}
                        >
                          <Eye size={14} weight="fill" aria-hidden="true" />
                        </span>
                      )}
                    </small>
                  </span>
                </button>
                <button
                  className={`icon-button smart-toggle${w.smart ? " is-smart" : ""}`}
                  aria-pressed={!!w.smart}
                  aria-label={uiText(`Smart wallet: ${w.label}`)}
                  title={
                    w.smart
                      ? uiText("Smart wallet (clique para desmarcar)")
                      : uiText("Marcar como smart wallet")
                  }
                  onClick={() => void toggleSmart(w)}
                  disabled={saving}
                >
                  <Star size={16} weight={w.smart ? "fill" : "regular"} />
                </button>
                <button
                  className="icon-button"
                  aria-label={uiText(`Renomear ${w.label}`)}
                  title={uiText("Renomear")}
                  onClick={() => {
                    setInput(w.address);
                    setLabel(w.label);
                    setStarChoice(undefined);
                    labelField.current?.focus();
                  }}
                  disabled={saving}
                >
                  <PencilSimple size={16} />
                </button>
                <button
                  className="icon-button"
                  aria-label={uiText(`Remover ${w.label} da lista`)}
                  title={uiText("Remover da lista")}
                  aria-expanded={removing === w.address}
                  onClick={() => setRemoving(w.address)}
                  disabled={saving}
                >
                  <Trash size={16} />
                </button>
                {removing === w.address && (
                  <ConfirmRemove
                    text={removeWalletText(w.label, !!w.smart)}
                    busy={saving}
                    onCancel={() => setRemoving("")}
                    onConfirm={() => void unsave(w)}
                  />
                )}
              </div>
            ))}
          </div>
        </aside>
        <div className="wallet-watch-content">
          {!active ? (
            <WatchEmpty
              none={loaded && !listUnread && !wallets.length}
              unread={listUnread}
              onRead={() => {
                setLoaded(false);
                setListTurn((n) => n + 1);
              }}
              onSave={() => labelField.current?.focus()}
            />
          ) : (
            <>
              <section className="panel wallet-watch-heading">
                <div>
                  <span className="eyebrow">
                    {active.smart ? uiText("Salvas · Smart") : uiText("Salvas")}
                  </span>
                  <h2>
                    {active.label}{" "}
                    <small className="watch-balance">
                      {portfolio
                        ? uiText(`${veil(sol(portfolio.sol))} na carteira`)
                        : portfolioError
                          ? uiText("saldo não lido")
                          : uiText("lendo o saldo…")}
                    </small>
                  </h2>
                  <button
                    className="text-button watch-address"
                    title={active.address}
                    onClick={() => copy(active.address)}
                  >
                    {active.address} <Copy size={15} />
                  </button>
                  <p className="muted">
                    {portfolio ? (
                      <UpdatedAgo at={portfolio.updatedAt} />
                    ) : portfolioError ? (
                      uiText("Tento de novo a cada 30 s.")
                    ) : portfolioBusy ? (
                      uiText("Consultando Solana…")
                    ) : (
                      "—"
                    )}
                  </p>
                </div>
                <div className="wallet-watch-actions">
                  {/* His own wallet is on the Painel already. */}
                  {active.address !== seedAddress && (
                    <button
                      type="button"
                      className={`button small outside-switch${active.panel ? " is-on" : ""}`}
                      aria-pressed={!!active.panel}
                      title={uiText(
                        active.panel
                          ? "Tirar do Painel e do Telegram"
                          : "As posições dela aparecem junto das suas, em outra cor e só leitura",
                      )}
                      onClick={() => void togglePanel(active)}
                      disabled={saving}
                    >
                      <Eye
                        size={17}
                        weight={active.panel ? "fill" : "regular"}
                      />
                      {uiText(
                        active.panel
                          ? "No Painel e no Telegram"
                          : "Mostrar no Painel e no Telegram",
                      )}
                    </button>
                  )}
                  <button
                    className="button small"
                    onClick={() => {
                      ask();
                      setRevision((n) => n + 1);
                    }}
                    // Only for the read asked here: the one each 30 s neither
                    // greys it nor changes its words.
                    disabled={asked}
                    aria-busy={asked || undefined}
                  >
                    <ArrowClockwise
                      size={17}
                      className={asked ? "monitor-spinning" : undefined}
                    />
                    {asked
                      ? uiText("Atualizando…")
                      : uiText("Atualizar carteira")}
                  </button>
                </div>
                {panelError && (
                  <p className="error-banner" role="alert">
                    {uiText(panelError)}
                  </p>
                )}
              </section>
              <WatchedSolStrip
                positions={portfolio?.positions || []}
                loaded={!!portfolio}
                hidden={hidden}
                solUsd={solUsd}
              />
              {/* The dollar world (TOKEN-USDC pools) of this wallet, in US$
                  and apart: nothing above sums it. Hidden without one. */}
              {filterWorld(portfolio?.positions || [], "USDC").length > 0 && (
                <UsdStrip
                  strip={usdStrip(
                    portfolio?.positions || [],
                    [],
                    !!portfolio,
                    true,
                    portfolioBusy,
                  )}
                  hidden={hidden}
                  positionCount={
                    filterWorld(portfolio?.positions || [], "USDC").length
                  }
                />
              )}
              <div
                className="wallet-watch-tabs"
                role="group"
                aria-label={uiText("Dados da carteira")}
              >
                <ConsolidatedPnlCard
                  wallet={selected}
                  network={network}
                  positions={portfolio?.positions || []}
                  observedAt={portfolio?.updatedAt || ""}
                  hidden={hidden}
                  loading={!portfolio}
                />
                <div className="segmented">
                  <button
                    className={view === "open" ? "active" : ""}
                    aria-pressed={view === "open"}
                    onClick={() => {
                      setView("open");
                      setEventsTarget(null);
                    }}
                  >
                    {uiText("Posições abertas")}
                  </button>
                  <button
                    className={view === "history" ? "active" : ""}
                    aria-pressed={view === "history"}
                    onClick={() => {
                      setView("history");
                      setEventsTarget(null);
                    }}
                  >
                    {uiText("Histórico de posições")}
                  </button>
                </div>
              </div>
              {portfolioError && (
                <p className="error-banner" role="alert">
                  {uiText(portfolioError)}
                  {portfolio && uiText(" Última leitura exibida.")}
                </p>
              )}
              {view === "open" && (
                <>
                  <label className="search-field watch-position-search">
                    <MagnifyingGlass size={16} aria-hidden="true" />
                    <input
                      aria-label={uiText("Buscar posições da carteira")}
                      placeholder={uiText("Token, pool ou posição")}
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                    />
                  </label>
                  {!portfolio && portfolioBusy && !portfolioError && (
                    <Skeleton
                      label="Carregando posições e bins…"
                      shape="card"
                      count={2}
                    />
                  )}
                  {portfolio && !portfolio.positions.length && (
                    <section className="panel empty-state">
                      <h3>{uiText("Sem posições abertas")}</h3>
                    </section>
                  )}
                  {portfolio &&
                    !!portfolio.positions.length &&
                    !visiblePositions(
                      portfolio.positions,
                      query,
                      "all",
                      "recent",
                    ).length && (
                      <p className="muted">
                        {uiText("Nenhuma posição corresponde à busca.")}
                      </p>
                    )}
                  <div className="position-card-list">
                    {visiblePositions(
                      portfolio?.positions || [],
                      query,
                      "all",
                      "recent",
                    ).map((p) => (
                      <GuardedPositionCard
                        key={p.address}
                        position={p}
                        showWorldChip={(portfolio?.positions || []).some(
                          (q) => q.quote === "USDC",
                        )}
                        hidden={hidden}
                        network={network}
                        updatedAt={portfolio!.updatedAt}
                        now={now}
                        readOnly
                        onAction={() => {}}
                        onFollow={() => {}}
                        onCopy={() => copy(p.address)}
                        onShare={() =>
                          setShare({
                            position: p,
                            observedAt: portfolio!.updatedAt,
                          })
                        }
                        onEvents={() => showEvents(p)}
                      />
                    ))}
                  </div>
                </>
              )}
              {view === "history" && (
                <section className="panel wallet-watch-history">
                  <div className="section-header">
                    <div>
                      <h2>{uiText("Posições encerradas")}</h2>
                      <p>{uiText("Últimos 365 dias")}</p>
                    </div>
                    {closedPool && (
                      <button
                        className="button small"
                        onClick={() => {
                          setClosedPool(null);
                          setEventsTarget(null);
                        }}
                      >
                        {uiText("Trocar pool")}
                      </button>
                    )}
                  </div>
                  {historyBusy && (
                    <p role="status">
                      {uiText("Consultando histórico público…")}
                    </p>
                  )}
                  {historyError && (
                    <p className="error-banner" role="alert">
                      {uiText(historyError)}
                    </p>
                  )}
                  {history && !history.pools.length && (
                    <p className="muted">
                      {uiText("Sem posições encerradas.")}
                    </p>
                  )}
                  {history && (
                    <>
                      <div className="wallet-history-pools">
                        {(closedPool
                          ? history.pools.filter(
                              (p) => p.address === closedPool.address,
                            )
                          : history.pools
                        ).map((p) => (
                          <button
                            key={p.address}
                            className={`wallet-history-pool${closedPool?.address === p.address ? " selected" : ""}`}
                            aria-pressed={closedPool?.address === p.address}
                            onClick={() => {
                              setClosedPool(p);
                              setEventsTarget(null);
                            }}
                          >
                            <span className="pool-cell">
                              <TokenPair pool={pair(p)} />
                              <span>
                                <strong>{p.name}</strong>
                                <small>
                                  {short(p.address)} {uiText("· bs")}
                                  {p.binStep}
                                </small>
                              </span>
                            </span>
                            <span>
                              <strong className={color(p.pnlUsd)}>
                                {uiText(veil(money(p.pnlUsd)))}
                              </strong>
                              <small className={color(p.pnlSol)}>
                                {uiText(veil(sol(p.pnlSol)))}
                              </small>
                              <small>
                                {uiText("Último fechamento")}{" "}
                                {uiText(date(p.lastClosedAt))}
                              </small>
                            </span>
                          </button>
                        ))}
                      </div>
                      <div className="wallet-watch-pagination">
                        <button
                          className="button small"
                          disabled={page === 1 || historyBusy}
                          onClick={() => {
                            setPage((n) => n - 1);
                            setClosedPool(null);
                            setEventsTarget(null);
                          }}
                        >
                          {uiText("Anterior")}
                        </button>
                        <span>
                          {uiText("Página")} {uiText(page)} ·{" "}
                          {uiText(history.totalPools)} {uiText("pools")}
                        </span>
                        <button
                          className="button small"
                          disabled={!history.hasNext || historyBusy}
                          onClick={() => {
                            setPage((n) => n + 1);
                            setClosedPool(null);
                            setEventsTarget(null);
                          }}
                        >
                          {uiText("Próxima")}
                        </button>
                      </div>
                    </>
                  )}
                  {closedPool && (
                    <div className="wallet-closed-section">
                      <ClosedPoolHeading
                        pool={closedPool}
                        count={
                          closedBusy || closedError ? undefined : closed.length
                        }
                      />
                      {closedBusy && (
                        <Skeleton
                          label="Carregando posições encerradas…"
                          count={4}
                        />
                      )}
                      {closedError && (
                        <p className="error-banner" role="alert">
                          {uiText(closedError)}
                        </p>
                      )}
                      {!closedBusy && !closedError && !closed.length && (
                        <p className="muted">
                          {uiText("Nenhuma posição encerrada indexada.")}
                        </p>
                      )}
                      <div className="closed-pnl-list">
                        {closed.slice(0, closedLimit).map((p) => {
                          // A close this terminal made, with its result
                          // computed: that result (deposits, withdrawals,
                          // percent), where the history row has only the
                          // gross aggregate; its card is its own too.
                          const { position, own } = withOwnClose(p, operations);
                          return (
                            <WalletClosedCard
                              key={p.address}
                              position={position}
                              hidden={hidden}
                              titleMode="position"
                              onCopy={copy}
                              onShare={() =>
                                own && onShareOperation
                                  ? onShareOperation(own)
                                  : setShare({
                                      model: walletClosedShareModel(p),
                                    })
                              }
                              onEvents={() =>
                                setEventsTarget({
                                  address: p.address,
                                  pool: p.pool,
                                })
                              }
                            />
                          );
                        })}
                      </div>
                      {closed.length > closedLimit && (
                        <button
                          className="button small"
                          onClick={() => setClosedLimit((n) => n + 20)}
                        >
                          {uiText("Mostrar mais posições encerradas")}
                        </button>
                      )}
                    </div>
                  )}
                </section>
              )}
              {eventsTarget && (
                <Events
                  key={`${selected}:${eventsTarget.address}`}
                  wallet={selected}
                  target={eventsTarget}
                  hidden={hidden}
                  onClose={() => setEventsTarget(null)}
                />
              )}
            </>
          )}
        </div>
      </div>
      {share &&
        createPortal(
          "model" in share ? (
            <PnlShareDialog
              shareModel={share.model}
              operations={NO_OPS}
              hidden={hidden}
              onClose={closeShare}
            />
          ) : (
            <PnlShareDialog
              position={share.position}
              observedAt={share.observedAt}
              operations={NO_OPS}
              hidden={hidden}
              onClose={closeShare}
            />
          ),
          document.body,
        )}
    </>
  );
}
