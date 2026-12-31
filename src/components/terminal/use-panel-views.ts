"use client";
import { uiText } from "@/lib/i18n";
import {
  useEffect,
  useMemo,
  useRef,
  type RefObject,
  type Dispatch,
  type SetStateAction,
} from "react";
import { filterWorld, usdStrip } from "@/lib/portfolio-usd-totals";
import {
  closedKinds,
  inRangeCard,
  summaryClosed,
  summaryPositions,
  summaryStrips,
} from "@/lib/panel-summary";
import { overallPnl } from "@/lib/overall-pnl";
import type { Quote } from "@/lib/quote";
import {
  activeKind,
  activeWorld as resolveActiveWorld,
  dollarTabVisible,
  panelTabId,
  dollarSwitchAfterRead,
  kindToRemember,
  worldListing,
  saveWorldTab,
  tabShowing,
  worldTabs,
  type DollarOpeningMark,
} from "@/lib/world-panel";
import {
  listedKinds,
  positionKinds,
  savePositionKind,
  type PanelKind,
} from "@/lib/position-kind";
import { drawerDiscardText, type DrawerEdits } from "../position-drawer";
import { executionMetrics } from "@/lib/execution-metrics";
import {
  blueChipClosedCard,
  partialClosedCard,
} from "@/lib/blue-chip-closed-pnl";
import { valueNowCard } from "@/lib/value-now-card";
import {
  feesToCollectCard,
  portfolioPnlTotals,
} from "@/lib/portfolio-pnl-totals";
import {
  portfolioPnl,
  portfolioTotals,
  type PositionFilter,
  type PositionSort,
} from "@/lib/dashboard";
import { closedOperationName, closedPoolName } from "../closed-pnl-list-dialog";
import { blueChipClosedRows } from "@/lib/blue-chip-closed-rows";
import { recentClosedPositions } from "@/lib/recent-closed";
import { performanceSummary } from "@/lib/consolidated-pnl";
import { hasMissingLedgerEvents } from "@/lib/operation-view";
import { inLedgerWindow, matchesLedgerSearch } from "@/lib/ledger-filter";
import { ledgerRows, type LedgerRow } from "@/lib/ledger-rows";
import { countedPosition, dollarResultSum } from "@/lib/position-unit";
import type { OutsideWallets } from "../use-outside-wallets";
import type { Operation, Position, RangeFollowRule } from "@/lib/types";
import type { useAutoGridDual } from "../auto-grid-dual-poll";
import type { TableSort } from "@/lib/table-sort";
import type { UsdcWorldLite } from "../usdc-ui";
import type { useWalletClosedPositions } from "../use-wallet-closed";

/** What the pages show from the wallet's positions, operations and closed
 * history: the closed records, Histórico's period, the SOL and dollar panels
 * with their type tabs, the summary cards, Geral, and the open tab's
 * positions listing (with the automatic switch to the dollar panel). */
export function usePanelViews({
  currentOp,
  dollarOpening,
  dollarOrder,
  dual,
  followers,
  kindChoice,
  kindStored,
  ledgerSearch,
  ledgerSort,
  ledgerWindow,
  manualOrder,
  allOrder,
  monitoredAddress,
  openDrawerEdits,
  openPositionRow,
  operations,
  outside,
  portfolioLoaded,
  positionFilter,
  positionQuery,
  positionSort,
  positions: readPositions,
  setKindChoice,
  setKindStored,
  setOpenPositionRow,
  setWorldChoice,
  solOrder,
  solUsdPrice,
  usdcWorld,
  walletClosed,
  worldChoice,
}: {
  currentOp: Operation | null;
  dollarOpening: RefObject<DollarOpeningMark | undefined>;
  dollarOrder: RefObject<readonly string[]>;
  dual: ReturnType<typeof useAutoGridDual>;
  followers: RangeFollowRule[];
  kindChoice: PanelKind | undefined;
  kindStored: boolean;
  ledgerSearch: string;
  ledgerSort: {
    sort: TableSort<string> | undefined;
    toggle: (key: string) => void;
    apply: (rows: readonly LedgerRow[]) => LedgerRow[];
  };
  ledgerWindow: string;
  manualOrder: RefObject<readonly string[]>;
  allOrder: RefObject<readonly string[]>;
  monitoredAddress: string;
  openDrawerEdits: DrawerEdits;
  openPositionRow: string | undefined;
  operations: Operation[];
  /** The saved wallets shown beside the owner's (outside-wallet.ts): only the
   * tabs' counts and the list below know them. Every sum here is over the
   * owner's own `positions`. */
  outside: OutsideWallets;
  portfolioLoaded: boolean;
  positionFilter: PositionFilter;
  positionQuery: string;
  positionSort: PositionSort;
  positions: Position[];
  setKindChoice: Dispatch<SetStateAction<PanelKind | undefined>>;
  setKindStored: Dispatch<SetStateAction<boolean>>;
  setOpenPositionRow: Dispatch<SetStateAction<string | undefined>>;
  setWorldChoice: Dispatch<SetStateAction<Quote | undefined>>;
  solOrder: RefObject<readonly string[]>;
  solUsdPrice: number | undefined;
  usdcWorld: UsdcWorldLite;
  walletClosed: ReturnType<typeof useWalletClosedPositions>;
  worldChoice: Quote | undefined;
}) {
  // Every sum, tab and list below goes by the unit the owner counts each
  // position in (position-unit.ts); what is drawn is the position as read.
  const positions = useMemo(
    () => readPositions.map(countedPosition),
    [readPositions],
  );
  const outsideCounted = useMemo(
    () => outside.positions.map(countedPosition),
    [outside.positions],
  );
  const outsideOrder = useRef<readonly string[]>([]);
  // Every closed position the panel knows (terminal closes + wallet history):
  // Resultado lists them 10 at a time; the card applies its own cutoff.
  const allClosed = recentClosedPositions(
    operations,
    walletClosed.positions,
    Infinity,
  );
  const recentClosed = allClosed;
  // The same records feed the two "PnL fechadas" cards and their boxes.
  const closedRecords = allClosed.map((row) =>
    row.kind === "operation"
      ? {
          key: row.key,
          name: closedOperationName(row.operation),
          pnl: row.operation.closedPnl,
          closedAt: row.closedAt,
        }
      : {
          key: row.key,
          name: closedPoolName(row.position.pool),
          pnl: row.position.pnl,
          closedAt: row.closedAt,
        },
  );
  const closedLoaded =
    portfolioLoaded && (walletClosed.answered || allClosed.length > 0);
  // What the bot closed is known before the wallet's history answers (and
  // when it does not): the sum says that it may still grow.
  const closedPartial = !walletClosed.answered || !!walletClosed.error;
  // The dollar world (TOKEN-USDC pools) has its own strip, over its own
  // positions and closed records; the SOL strip above never sees them.
  const solPositions = filterWorld(positions, "SOL");
  const dollarPositions = filterWorld(positions, "USDC");
  // The SOL price that puts "≈ US$" beside a SOL network cost in the dollar
  // world (a cost-only price; absent: the SOL text alone).
  const dollarSolUsd =
    positions.find((p) => p.costSolUsd !== undefined)?.costSolUsd ??
    solUsdPrice;
  // The period chosen in Histórico: its numbers follow it; the table, also
  // the search.
  const ledgerNow = Date.now();
  const ledgerPeriodOperations = operations.filter((o) =>
    inLedgerWindow(o, ledgerWindow, ledgerNow),
  );
  // A rebalance in blocks is one operation of the period and one line.
  const ledgerPeriod = ledgerRows(ledgerPeriodOperations);
  const filteredLedger = ledgerRows(
    ledgerPeriodOperations.filter((o) => matchesLedgerSearch(o, ledgerSearch)),
  );
  // The table in the order of its clicked header (latest first by default).
  const sortedLedger = ledgerSort.apply(filteredLedger);
  const ledgerPending = ledgerPeriod.filter(
    ({ op }) => op.status !== "completed",
  );
  const ledgerIncomplete = ledgerPeriodOperations.some(hasMissingLedgerEvents);
  const nextStep = currentOp?.steps.find((s) => s.status !== "confirmed");
  const performanceMetrics = executionMetrics(operations);
  // Two panels: the SOL positions and the dollar positions are never in one
  // list. The dollar panel exists when its world has a position or a closed
  // record, or is turned on (then with 0).
  const dollarPanel = dollarTabVisible(
    positions,
    allClosed.map((row) =>
      row.kind === "operation"
        ? { pnl: row.operation.closedPnl }
        : { pnl: row.position.pnl },
    ),
    usdcWorld.enabled,
  );
  const world = resolveActiveWorld({
    choice: worldChoice,
    solCount: solPositions.length,
    dollarCount: dollarPositions.length,
    dollarVisible: dollarPanel,
  });
  // Each position's type, from the same rules behind its "Auto Grid" /
  // "Auto Grid dual" badges (no extra reading).
  const kindOf = useMemo(
    () => positionKinds(followers, dual.rules),
    [followers, dual.rules],
  );
  const listedKindOf = useMemo(
    () => listedKinds(kindOf, outsideCounted),
    [kindOf, outsideCounted],
  );
  // The dual's tabs only while it is on (or still lists a position).
  const worldTabList = worldTabs(
    positions,
    dollarPanel,
    portfolioLoaded,
    kindOf,
    dual.enabled,
    outside.wallets.length
      ? {
          positions: outsideCounted,
          loaded: outside.wallets.some((w) => !!w.positions),
        }
      : undefined,
  );
  // The open tab: the world and the type, for the list below and the
  // summary cards above. "Manuais" and "Todas" keep the last world for the
  // list (they list both worlds).
  const panelKind = activeKind({
    choice: kindChoice,
    world,
    tabs: worldTabList,
    stored: kindStored,
  });
  const activeTab = panelTabId(world, panelKind);
  // The summary cards follow the open tab: the same card computations, over
  // the tab's type only (each card still filters its own world). A closed
  // position's type is the one its saved opening asked for, or Auto Grid
  // when the bot closed it as one; none: Manuais.
  const closedKindOf = useMemo(() => closedKinds(operations), [operations]);
  const summaryOpen = summaryPositions(positions, panelKind, kindOf);
  const summaryClosedRecords = summaryClosed(
    closedRecords,
    panelKind,
    closedKindOf,
  );
  const summarySol = filterWorld(summaryOpen, "SOL");
  const summaryDollar = filterWorld(summaryOpen, "USDC");
  const strips = summaryStrips({
    world,
    kind: panelKind,
    positions: summaryOpen,
    closed: summaryClosedRecords,
  });
  // Shared with the Telegram bot: a missing value is "—" or "≥ X", never 0.
  const totals = portfolioTotals(summaryOpen);
  // "Valor agora": the sum of the cards' own figure (value-now-card.ts), so
  // the band and the cards never disagree.
  const placedNow = valueNowCard(
    summaryOpen,
    "SOL",
    portfolioLoaded,
    !!monitoredAddress,
  );
  const feesCard = feesToCollectCard(
    { sol: totals.feesSol, usd: totals.feesUsd },
    solUsdPrice,
    portfolioLoaded,
  );
  const pnlSummary = portfolioPnl(summaryOpen, portfolioLoaded);
  const placedPnlPercent = portfolioPnlTotals(summaryOpen).percent;
  // Beside it in dollars: the sum of the cards' own "Resultado em $", never
  // the SOL result converted (position-unit.ts resultPnl).
  const pnlUsd = dollarResultSum(summarySol).value;
  // APR de taxas and Dentro da faixa: the open tab's positions only (the
  // dollar tabs' twins come with usdStrip below, over the same set).
  const summaryPerformance = performanceSummary(summaryOpen);
  const inRangeSol = inRangeCard(summaryOpen, "SOL");
  // The "PnL fechadas" cards and their boxes: the tab's closed records.
  const closedSolRows = blueChipClosedRows(summaryClosedRecords, "SOL");
  const closedUsdRows = blueChipClosedRows(summaryClosedRecords, "USDC");
  const closedPnlCard = partialClosedCard(
    blueChipClosedCard(summaryClosedRecords, closedLoaded),
    closedLoaded && closedPartial,
  );
  const usdStripRead = usdStrip(
    summaryOpen,
    summaryClosedRecords,
    portfolioLoaded,
    closedLoaded,
    !!monitoredAddress,
  );
  // Its "Valor agora" is the cards' sum too (its visibility and depeg
  // warning stay the strip's own).
  const dollarStrip = {
    ...usdStripRead,
    closed: partialClosedCard(
      usdStripRead.closed,
      closedLoaded && closedPartial,
    ),
    placedNow: {
      ...usdStripRead.placedNow,
      ...valueNowCard(summaryOpen, "USDC", portfolioLoaded, !!monitoredAddress),
    },
  };
  // "Geral": every type tab of both worlds summed in US$ (the same card
  // computations per tab, added; overall-pnl.ts). No extra reading.
  const overall = overallPnl({
    positions,
    closed: closedRecords,
    kindOf,
    closedKindOf,
    solUsd: solUsdPrice,
    tabs: worldTabList.map((t) => t.id).filter((id) => id !== "outside"),
  });
  const bothPanels = worldTabList.length > 1;
  /** Opens a panel and remembers it. `ask`: the owner's own click, which asks
   * before leaving a drawer with an unsaved edit; a switch the board makes
   * itself (an opening link, a new position) never throws an edit away.
   * `kind`: the type tab too (none: the type stays). `confirmed`: the owner
   * already chose to leave an unsaved edit (showPosition asked). */
  function chooseWorld(
    next: Quote,
    ask = true,
    kind?: PanelKind,
    confirmed = false,
  ) {
    // The owner's own click settles the panel: no automatic switch after it.
    if (ask) dollarOpening.current = undefined;
    if (next === world && (kind ?? panelKind) === panelKind) return;
    if (openPositionRow && openDrawerEdits.any() && !confirmed) {
      if (
        !ask ||
        !window.confirm(
          uiText(
            drawerDiscardText(
              positions.find((x) => x.address === openPositionRow)?.pool.name ??
                "a posição aberta",
            ),
          ),
        )
      )
        return;
    }
    setOpenPositionRow(undefined);
    setWorldChoice(next);
    saveWorldTab(next);
    if (kind) {
      setKindChoice(kind);
      setKindStored(false);
      const remembered = kindToRemember(kind, ask);
      if (remembered) savePositionKind(remembered);
    }
  }
  /** "Ver posição" of an alert: a tab that lists the position (the open tab
   * when it does) and its row opened, for the Tabela. The owner's own click:
   * an unsaved edit in another open row is asked about first. False: he
   * kept the edit, or the position is no longer open. */
  function showPosition(address: string): boolean {
    const position = [...positions, ...outsideCounted].find(
      (p) => p.address === address,
    );
    if (!position) return false;
    if (
      openPositionRow &&
      openPositionRow !== address &&
      openDrawerEdits.any() &&
      !window.confirm(
        uiText(
          drawerDiscardText(
            positions.find((x) => x.address === openPositionRow)?.pool.name ??
              "a posição aberta",
          ),
        ),
      )
    )
      return false;
    // The owner's own click settles the panel, as a tab click does.
    dollarOpening.current = undefined;
    const next = tabShowing(position, { world, kind: panelKind }, listedKindOf);
    chooseWorld(next.world, false, next.kind, true);
    setOpenPositionRow(address);
    return true;
  }
  const worldOrder =
    panelKind === "all"
      ? allOrder
      : panelKind === "manual"
        ? manualOrder
        : panelKind === "outside"
          ? outsideOrder
          : world === "USDC"
            ? dollarOrder
            : solOrder;
  const positionListing = useMemo(
    () =>
      worldListing(
        [...positions, ...outsideCounted],
        world,
        positionQuery,
        positionFilter,
        positionSort,
        worldOrder.current,
        { kind: panelKind, kindOf: listedKindOf },
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      positions,
      outsideCounted,
      world,
      positionQuery,
      positionFilter,
      positionSort,
      panelKind,
      listedKindOf,
    ],
  );
  useEffect(() => {
    worldOrder.current = positionListing.order;
  }, [positionListing]); // eslint-disable-line react-hooks/exhaustive-deps
  // The open tab's positions (its world and type; "Manuais", "Todas": both
  // worlds').
  const [worldPositions, displayedPositions] = useMemo(() => {
    const read = new Map(
      [...readPositions, ...outside.positions].map((p) => [p.address, p]),
    );
    const asRead = (p: Position) => read.get(p.address) ?? p;
    return [
      positionListing.own.map(asRead),
      positionListing.visible.map(asRead),
    ];
  }, [readPositions, outside.positions, positionListing]);
  // The dollar position of an opening the owner just sent opens the dollar
  // panel, once: only an address that was not there when he confirmed it (an
  // Auto Grid rebuild, an older mark, a wallet change or his own click on a
  // tab never switches).
  useEffect(() => {
    dollarOpening.current = undefined;
  }, [monitoredAddress]);
  useEffect(() => {
    if (!portfolioLoaded) return;
    const next = dollarSwitchAfterRead(
      dollarOpening.current,
      positions,
      Date.now(),
    );
    dollarOpening.current = next.mark;
    // Lands on the type tab the opening asked for (its rule is read later).
    if (next.switchToDollar) chooseWorld("USDC", false, next.kind);
    // chooseWorld reads the render's state; this runs on each new reading.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [positions, portfolioLoaded]);
  return {
    activeTab,
    bothPanels,
    chooseWorld,
    closedLoaded,
    closedPnlCard,
    closedSolRows,
    closedUsdRows,
    displayedPositions,
    dollarSolUsd,
    dollarStrip,
    feesCard,
    inRangeSol,
    kindOf,
    ledgerIncomplete,
    ledgerPending,
    ledgerPeriod,
    nextStep,
    overall,
    panelKind,
    performanceMetrics,
    placedNow,
    placedPnlPercent,
    pnlSummary,
    pnlUsd,
    recentClosed,
    showPosition,
    sortedLedger,
    strips,
    summaryDollar,
    summaryPerformance,
    summarySol,
    world,
    worldPositions,
    worldTabList,
  };
}
