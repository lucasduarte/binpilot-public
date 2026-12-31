"use client";
import type { CommandAnswer } from "../use-command";
import { uiText } from "@/lib/i18n";
import { isExitActive } from "@/lib/rule-state";
import { Fragment, useEffect, useState } from "react";
import {
  SquaresFour,
  MagnifyingGlass,
  CaretDown,
  CaretUp,
  ArrowClockwise,
  Warning,
  Copy,
  CaretRight,
} from "@phosphor-icons/react";
import { cardDataKey, GuardedPositionCard } from "../position-card";
import {
  OutsideBands,
  OutsidePositionCard,
  PositionRow,
} from "../outside-wallets";
import { OutsideSeal } from "../outside-seal";
import type { OutsideWallets } from "../use-outside-wallets";
import { TokenTransferTaxes } from "../token-transfer-tax";
import { PoolTokenActions } from "../pool-token-actions";
import { AutoGridControl } from "../auto-grid-control";
import { AutoGridDualControl } from "../auto-grid-dual-control";
import { SplitLadderCard } from "../split-ladder-card";
import { automationBadges } from "../position-automation-line";
import { useSplitLadders } from "../use-split-ladders";
import type { RulesRead } from "@/lib/rules-read";
import type { AutomationBadge } from "../position-automation-line";
import { NextFloorDialog } from "../next-floor-dialog";
import { splitLadderSolSide } from "@/lib/split-ladder-model";
import { PositionExitControl } from "../position-exit-control";
import { UsdStrip } from "../usd-strip";
import {
  WorldStripFrame,
  WorldTabs,
  WORLD_PANEL_ID,
  worldTabId,
} from "../world-tabs";
import { summaryLabel } from "@/lib/panel-summary";
import { OverallPnlBox } from "../overall-pnl-box";
import { fmtQuoteAmount } from "@/lib/quote";
import { bothWorldsKind, emptyWorldTitle, worldAttr } from "@/lib/world-panel";
import { Skeleton } from "../skeleton";
import {
  PositionDrawerFrame,
  drawerDiscardText,
  drawerKeptText,
  positionRowClick,
} from "../position-drawer";
import {
  PositionAprCells,
  PositionTotalCells,
  PositionAgeCell,
  PositionCapitalCell,
  PositionRangeCell,
  PositionPnlCell,
  PositionSortSelect,
  PositionTableHead,
  usePositionColumnPreset,
} from "../positions-list";
import { visiblePositionColumns } from "@/lib/position-table-sort";
import { COLUMN_PRESETS } from "@/lib/scanner-columns";
import { ConsolidatedPnlCard } from "../consolidated-pnl-card";
import { SolStrip } from "../sol-strip";
import { TokenPair, TokenAmount } from "../token-avatar";
import {
  rangeDirectionArrow,
  rangeDirectionTitle,
  tokenRangeDirection,
} from "@/lib/range-direction";
import { money, number, short } from "./terminal-helpers";
import { capitalSum } from "@/lib/position-capital";
import { filterWorld } from "@/lib/portfolio-world";
import {
  countedPosition,
  countedQuote,
  resultPnl,
  type PositionUnit,
} from "@/lib/position-unit";
import type { PanelTabId, WorldTabItem } from "@/lib/world-panel";
import type {
  Action,
  ExitTriggerConfig,
  FollowLimits,
  Pool,
  Position,
  FeesAboveRule,
  PositionExitRule,
  RangeFollowRule,
  Strategy,
} from "@/lib/types";
import type { Dispatch, JSX, SetStateAction } from "react";
import type { AutoGridCommand } from "../auto-grid-control";
import type { ExitTriggerCommand } from "../position-exit-control";
import type { PositionFilter, PositionSort } from "@/lib/dashboard";
import type { PositionView } from "../positions-list";
import type { Quote } from "@/lib/quote";
import type { PanelKind } from "@/lib/position-kind";
import type { ClosedPnlCard } from "@/lib/blue-chip-closed-pnl";
import type { ClosedPnlRow } from "@/lib/blue-chip-closed-rows";
import type { UsdStrip as UsdStripData } from "@/lib/portfolio-usd-totals";
import type { useAutoGridDual } from "../auto-grid-dual-poll";
import type { DualRuleView } from "@/lib/auto-grid-dual-control";
import type { FeesCard, PlacedNowCard } from "@/lib/portfolio-pnl-totals";
import type { DrawerEdits } from "../position-drawer";
import type { OpeningMark } from "@/lib/position-opening";
import type { RebalanceMark } from "@/lib/price-chart-marks";
import type { OverallPnl, OverallRow } from "@/lib/overall-pnl";
import type { ExitSellPreview } from "@/lib/exit-and-sell-model";
import type { ReadState } from "@/lib/data-age";
import { PORTFOLIO_STALE_MS } from "@/lib/portfolio-sync";
import { agedAttr, useAgeKind } from "../data-age";
import type { RebalancePreview } from "@/lib/rebalance-now";
import type { PerformanceSummary } from "@/lib/consolidated-pnl";
import type { TerminalTab } from "@/lib/terminal-routes";
import type { UsdcWorldLite } from "../usdc-ui";
import type { useWalletClosedPositions } from "../use-wallet-closed";

/** A position whose PnL counts from its "Entrada" (position-entry.ts). */
const entryApplied = (p: Position) => p.entry?.status === "applied";
/** A summary says when some PnL in it counts from an Entrada. */
const entryNote = (positions: Position[]) =>
  positions.some(entryApplied) ? "base: entrada" : undefined;

/** Painel: the summary strips, the world and type tabs and the open positions
 * (cards or table). */
const BADGE_CLASS: Record<AutomationBadge["tone"], string> = {
  on: "info",
  busy: "is-busy",
  attention: "amber",
  quiet: "is-quiet",
};

export function BoardPage({
  account,
  activeTab,
  autoGridActivationFor,
  binsSettling,
  boardEmpty,
  bothPanels,
  busy,
  changeAutoGrid,
  changeFollower,
  changePositionExit,
  choosePositionSort,
  choosePositionView,
  chooseWorld,
  closedLoaded,
  closedPnlCard,
  closedSolRows,
  closedUsdRows,
  config,
  configureFastReshape,
  displayedPositions,
  dollarStrip,
  dual,
  dualRuleOf,
  exitAutoGridAndSell,
  exitBusy,
  exitRules,
  fastReshape,
  fastReshapeLabel,
  feesCard,
  feesInRangeControl,
  feesInRangeMinSol,
  feesRuleOf,
  changeUnit,
  entryControl,
  followBusy,
  followers,
  hidden,
  inRangeSol,
  monitorClock,
  monitoredAddress,
  newExitFeeLamports,
  notify,
  openDrawerEdits,
  openExitOperation,
  openPositionRow,
  openPositionShare,
  openWizard,
  openingOf,
  outside,
  onOutsideWallet,
  rebalancesOf,
  overall,
  panelKind,
  placedNow,
  placedPnlPercent,
  pnlSummary,
  pnlUsd,
  operationSettling,
  operationStart,
  rulesRead,
  portfolioLoaded,
  portfolioRead,
  portfolioUpdated,
  positionFilter,
  positionQuery,
  positionSort,
  positionView,
  positions,
  previewAutoGridExit,
  previewAutoGridRebalance,
  refresh,
  setClosedListWorld,
  setOpenPositionRow,
  setPositionFilter,
  setPositionQuery,
  setWalletDialog,
  setZapOut,
  signingMode,
  solUsdPrice,
  strips,
  summaryDollar,
  summaryPerformance,
  summarySol,
  tab,
  usdcWorld,
  veil,
  walletClosed,
  world,
  worldPositions,
  worldTabList,
}: {
  account: { address: string } | null;
  activeTab: PanelTabId;
  autoGridActivationFor: (p: Position) => JSX.Element | undefined;
  binsSettling: ReadonlySet<string>;
  boardEmpty: boolean;
  bothPanels: boolean;
  busy: boolean;
  changeAutoGrid: (
    position: Position,
    request: AutoGridCommand,
  ) => Promise<string | false | undefined>;
  changeFollower: (
    position: Position,
    command: "enable" | "pause",
    distribution: Strategy,
    limits?: FollowLimits | undefined,
  ) => Promise<CommandAnswer>;
  changePositionExit: (
    position: { address: string; pool: { address: string } },
    command: ExitTriggerCommand,
    config?: ExitTriggerConfig | undefined,
  ) => Promise<CommandAnswer>;
  choosePositionSort: (next: PositionSort) => void;
  choosePositionView: (next: PositionView) => void;
  chooseWorld: (
    next: Quote,
    ask?: boolean,
    kind?: PanelKind | undefined,
  ) => void;
  closedLoaded: boolean;
  closedPnlCard: ClosedPnlCard;
  closedSolRows: ClosedPnlRow[];
  closedUsdRows: ClosedPnlRow[];
  config: {
    network: string;
    maxInitialBins: number;
    jupiterConfigured: boolean;
    rpcConfigured: boolean;
    storage: string;
  };
  configureFastReshape: () => void;
  displayedPositions: Position[];
  dollarStrip: UsdStripData;
  dual: ReturnType<typeof useAutoGridDual>;
  dualRuleOf: (position: string) => DualRuleView | undefined;
  exitAutoGridAndSell: (
    position: Position,
    previewToken: string,
  ) => Promise<string | undefined>;
  exitBusy: string | null;
  exitRules: PositionExitRule[];
  fastReshape: (position: Position) => Promise<void>;
  fastReshapeLabel: string;
  feesCard: FeesCard;
  feesInRangeControl: (p: Position) => JSX.Element;
  feesInRangeMinSol: (p: Position) => string | undefined;
  /** The position's fees rule (coletar na faixa, TP em escada, troca na
   * borda), for the Tabela's seals. */
  feesRuleOf: (p: Position) => FeesAboveRule | undefined;
  /** "Entrada" of a position (position-entry-control.tsx). */
  /** The unit a position counts in (use-position-unit.ts). */
  changeUnit: (p: Position, unit: PositionUnit) => Promise<void>;
  entryControl: (p: Position) => JSX.Element;
  followBusy: string | null;
  followers: RangeFollowRule[];
  hidden: boolean;
  inRangeSol: { total: number; inside: number; outside: number; line: string };
  monitorClock: number;
  monitoredAddress: string;
  newExitFeeLamports: number | undefined;
  notify: (text: string) => void;
  openDrawerEdits: DrawerEdits;
  openExitOperation: (id: string) => Promise<void>;
  openPositionRow: string | undefined;
  openPositionShare: (position: Position, observedAt?: string) => void;
  openWizard: (
    action: Action,
    pool?: Pool | undefined,
    position?: Position | undefined,
    follow?: "reposition" | "sell" | null | undefined,
  ) => boolean;
  openingOf: (position: string) => OpeningMark | undefined;
  /** The saved wallets shown beside the owner's (outside-wallet.ts). */
  outside: OutsideWallets;
  /** Opens one of them in Carteiras. */
  onOutsideWallet: (address: string) => void;
  rebalancesOf: (position: string) => RebalanceMark[] | undefined;
  overall: { total: OverallPnl; rows: OverallRow[] };
  panelKind: PanelKind;
  placedNow: PlacedNowCard;
  placedPnlPercent: number | undefined;
  pnlSummary: {
    usd: { value: number | undefined; covered: number; complete: boolean };
    sol: { value: number | undefined; covered: number; complete: boolean };
    total: number;
  };
  /** The SOL tab's result in real dollars (position-unit.ts). */
  pnlUsd: number | undefined;
  /** Positions an operation just changed: their next read is on its way. */
  operationSettling: ReadonlySet<string>;
  /** When an operation of the list was created (ms). */
  operationStart: (id: string | undefined) => number | undefined;
  /** What is known of the engine's rules and the dual's (rules-read.ts). */
  rulesRead: RulesRead;
  portfolioLoaded: boolean;
  /** The positions' read: old or unanswered, the figures are faded. */
  portfolioRead: ReadState;
  portfolioUpdated: string;
  positionFilter: PositionFilter;
  positionQuery: string;
  positionSort: PositionSort;
  positionView: PositionView;
  positions: Position[];
  previewAutoGridExit: (position: Position) => Promise<ExitSellPreview>;
  previewAutoGridRebalance: (position: Position) => Promise<RebalancePreview>;
  refresh: () => Promise<void>;
  setClosedListWorld: Dispatch<SetStateAction<"SOL" | "USDC" | null>>;
  setOpenPositionRow: Dispatch<SetStateAction<string | undefined>>;
  setPositionFilter: Dispatch<SetStateAction<PositionFilter>>;
  setPositionQuery: Dispatch<SetStateAction<string>>;
  setWalletDialog: Dispatch<SetStateAction<boolean>>;
  setZapOut: Dispatch<SetStateAction<boolean>>;
  signingMode: "vault" | "external";
  solUsdPrice: number | undefined;
  strips: { sol: boolean; usd: boolean };
  summaryDollar: Position[];
  summaryPerformance: PerformanceSummary;
  summarySol: Position[];
  tab: TerminalTab;
  usdcWorld: UsdcWorldLite;
  veil: (value: string) => string;
  walletClosed: ReturnType<typeof useWalletClosedPositions>;
  world: Quote;
  worldPositions: Position[];
  worldTabList: WorldTabItem[];
}) {
  // Old, or with no answer: the figures of the summary and of the cards are
  // faded until a read works (the page's heading says since when).
  const aged = agedAttr(useAgeKind(portfolioRead, PORTFOLIO_STALE_MS));
  const unread = portfolioLoaded ? undefined : portfolioRead.failed;
  // The ladders ("escada", split-ladder-*.ts): one card each, with tabs;
  // their parts are not loose cards. Only with the vault's session.
  const {
    ladders,
    reload: reloadLadders,
    read: laddersRead,
  } = useSplitLadders(signingMode === "vault" && !!account);
  const ladderParts = new Set(
    ladders.flatMap((rule) =>
      rule.parts.flatMap((p) => (p.position ? [p.position] : [])),
    ),
  );
  // A ladder shows on the world tab of its pool's positions (a SOL pool),
  // or while none of its parts is open.
  const onlyOutside = panelKind === "outside";
  const beside = outside.wallets.length > 0;
  /** The tab's positions that are the owner's own. */
  const ownPositions = worldPositions.filter((p) => !p.outside);
  const shownLadders = onlyOutside
    ? []
    : ladders.filter(
        (rule) =>
          ownPositions.some((p) => p.pool.address === rule.pool) ||
          !rule.parts.some((p) => p.state === "open"),
      );
  const loosePositions = displayedPositions.filter(
    (p) => !ladderParts.has(p.address),
  );
  // What the list shows by its size: Cards / Tabela from one
  // position in the tab, the summary band from two (one position's card
  // already says its numbers), search, filter and sort from four.
  const bandShown = ownPositions.length >= 2;
  const listControls = worldPositions.length >= 1;
  const toolbarShown = worldPositions.length >= 4;
  const view: PositionView = listControls ? positionView : "cards";
  const [columnPreset, chooseColumnPreset] = usePositionColumnPreset();
  const columns = visiblePositionColumns(columnPreset, positionSort);
  // A search or filter left from a longer list never hides a position once
  // its fields are gone.
  useEffect(() => {
    if (toolbarShown || !portfolioLoaded) return;
    if (positionQuery) setPositionQuery("");
    if (positionFilter !== "all") setPositionFilter("all");
  }, [
    toolbarShown,
    portfolioLoaded,
    positionQuery,
    positionFilter,
    setPositionQuery,
    setPositionFilter,
  ]);
  /** When the move a position's rule makes now was sent. */
  const movingSinceOf = (p: Position) => {
    const rule = followers.find((r) => r.position === p.address);
    const started = rule?.grid?.episode?.startedAt;
    return started
      ? Date.parse(started)
      : operationStart(
          rule?.pendingOperation ??
            dualRuleOf(p.address)?.pendingOperation ??
            feesRuleOf(p)?.pendingOperation,
        );
  };
  // "Próximo andar" (next-floor-dialog.tsx): a SOL pool, on the vault, not
  // a ladder's part (its next part opens from the ladder's card).
  const [nextFloorOf, setNextFloorOf] = useState<Position>();
  const nextFloorFor = (p: Position) =>
    signingMode === "vault" &&
    !!account &&
    p.quote !== "USDC" &&
    !ladderParts.has(p.address) &&
    splitLadderSolSide(p.pool) !== null
      ? () => setNextFloorOf(p)
      : undefined;
  // A tab listing both worlds' positions (Manuais, Todas): each card says
  // its world with the SOL / US$ chip.
  const mixedWorlds =
    new Set(worldPositions.map((p) => countedQuote(p))).size > 1;
  const copyAddress = (address: string) => {
    void navigator.clipboard.writeText(address);
    notify("Endereço copiado.");
  };
  const renderCard = (
    p: (typeof displayedPositions)[number],
    embedded = false,
  ) =>
    // A saved wallet's: its own card, that no rule or action reaches.
    p.outside ? (
      <OutsidePositionCard
        key={p.address}
        position={p}
        wallet={outside.wallets.find((w) => w.address === p.outside!.wallet)}
        reading={outside.reading}
        hidden={hidden}
        network={config.network}
        now={monitorClock}
        showWorldChip={mixedWorlds}
        embedded={embedded}
        onCopy={() => copyAddress(p.address)}
        onShare={(observedAt) => openPositionShare(p, observedAt)}
      />
    ) : (
      renderOwnCard(p, embedded)
    );
  const renderOwnCard = (
    p: (typeof displayedPositions)[number],
    embedded: boolean,
  ) => (
    <GuardedPositionCard
      key={p.address}
      embedded={embedded}
      showWorldChip={mixedWorlds}
      position={p}
      manualSigning={signingMode === "external"}
      hidden={hidden}
      network={config.network}
      updatedAt={portfolioUpdated}
      now={monitorClock}
      sell={usdcWorld.sell === true && signingMode === "vault"}
      exitArmed={exitRules.some(
        (r) => r.position === p.address && isExitActive(r),
      )}
      exitRule={exitRules.find((r) => r.position === p.address)}
      onUnit={(unit) => void changeUnit(p, unit)}
      onShare={() => openPositionShare(p)}
      onFastReshape={() => void fastReshape(p)}
      onConfigureFastReshape={configureFastReshape}
      fastReshapeLabel={fastReshapeLabel}
      fastReshapeDisabled={busy}
      exitControl={
        <PositionExitControl
          dollar={p.quote === "USDC"}
          entrySet={!!p.entry}
          levelPosition={p}
          pnlNow={
            p.pnl?.status === "ready"
              ? p.quote === "USDC"
                ? (p.pnl.usdHistoricalPercent ?? p.pnl.usdPercent)
                : p.pnl.solPercent
              : undefined
          }
          rule={exitRules.find((r) => r.position === p.address)}
          poolFeePercent={p.pool.fee}
          newRuleFeeLamports={newExitFeeLamports}
          busy={exitBusy === p.address}
          hidden={hidden}
          disabled={!account || signingMode === "external"}
          onCommand={(command, config) =>
            changePositionExit(p, command, config)
          }
          onOpenOperation={(id) => void openExitOperation(id)}
        />
      }
      feesInRangeControl={feesInRangeControl(p)}
      feesInRangeMinSol={feesInRangeMinSol(p)}
      feesRule={feesRuleOf(p)}
      entryControl={entryControl(p)}
      rulesRead={rulesRead}
      movingSince={movingSinceOf(p)}
      gridRule={followers.find((r) => r.position === p.address && !!r.grid)}
      dualRule={dualRuleOf(p.address)}
      binsSettling={binsSettling.has(p.address)}
      settling={operationSettling.has(p.address)}
      opening={openingOf(p.address)}
      rebalances={rebalancesOf(p.address)}
      dualControl={(() => {
        const rule = dualRuleOf(p.address);
        return rule && signingMode === "vault" ? (
          <AutoGridDualControl
            position={p}
            rule={rule}
            hidden={hidden}
            run={dual.run}
          />
        ) : undefined;
      })()}
      autoGridActivation={autoGridActivationFor(p)}
      autoGridControl={(() => {
        const grid = followers.find(
          (r) => r.position === p.address && !!r.grid,
        );
        return grid && signingMode === "vault" ? (
          <AutoGridControl
            position={p}
            rule={grid}
            busy={followBusy === p.address}
            hidden={hidden}
            onCommand={(request) => changeAutoGrid(p, request)}
            onPreview={() => previewAutoGridRebalance(p)}
            onExitPreview={() => previewAutoGridExit(p)}
            onExitSell={(token) => exitAutoGridAndSell(p, token)}
            sell={usdcWorld.sell === true && signingMode === "vault"}
          />
        ) : undefined;
      })()}
      onZapOut={() => {
        if (!account) {
          setWalletDialog(true);
          return;
        }
        openWizard("close", p.pool, p);
        setZapOut(true);
      }}
      onNextFloor={nextFloorFor(p)}
      onClaimSell={
        signingMode === "external"
          ? undefined
          : () => {
              if (!account) {
                setWalletDialog(true);
                return;
              }
              openWizard("claim", p.pool, p);
              setZapOut(true);
            }
      }
      followRule={followers.find((r) => r.position === p.address)}
      followBusy={followBusy === p.address}
      onFollow={(command, distribution, limits) =>
        changeFollower(p, command, distribution, limits)
      }
      onCopy={() => copyAddress(p.address)}
      onAction={(action, reposition) => {
        if (!account) {
          setWalletDialog(true);
          return;
        }
        openWizard(action, p.pool, p, reposition ? "reposition" : undefined);
      }}
    />
  );
  return (
    <>
      {nextFloorOf && (
        <NextFloorDialog
          source={nextFloorOf.address}
          sourceWidth={nextFloorOf.maxBin - nextFloorOf.minBin + 1}
          name={nextFloorOf.pool.name}
          hidden={hidden}
          onClose={() => setNextFloorOf(undefined)}
          onOpened={() => void refresh()}
        />
      )}
      {tab === "board" && (
        <>
          <div className="board-top-row" data-aged={aged}>
            <WorldTabs
              tabs={worldTabList}
              active={activeTab}
              onSelect={(tab) =>
                chooseWorld(tab.world ?? world, true, tab.kind)
              }
            />
            <div className="board-top-actions">
              {!boardEmpty && (
                <OverallPnlBox
                  overall={overall}
                  hidden={hidden}
                  loaded={portfolioLoaded}
                  closedLoaded={closedLoaded}
                  closedIncomplete={
                    !!walletClosed.error || !walletClosed.answered
                  }
                  closedFailed={!!walletClosed.error}
                  entryBase={
                    positions.some(entryApplied) ||
                    walletClosed.positions.some(
                      (c) => c.pnl.entry?.status === "applied",
                    )
                  }
                  closedCount={{
                    SOL: closedSolRows.length,
                    USDC: closedUsdRows.length,
                  }}
                  onClosedList={(next) => setClosedListWorld(next)}
                />
              )}
              {positions.length > 0 && (
                <ConsolidatedPnlCard
                  wallet={monitoredAddress}
                  network={config.network}
                  positions={positions}
                  observedAt={portfolioUpdated}
                  hidden={hidden}
                  loading={!portfolioLoaded}
                />
              )}
            </div>
          </div>
          {/* The summary band only with two positions or more in the tab:
              one position's card is its own summary. */}
          {!boardEmpty && bandShown && (
            <>
              <WorldStripFrame
                world="SOL"
                active={strips.sol}
                framed
                label={summaryLabel("SOL", panelKind, beside)}
                note={entryNote(summarySol)}
              >
                <SolStrip
                  label={`Resumo das posições abertas · ${summaryLabel("SOL", panelKind, beside)}`}
                  hidden={hidden}
                  loaded={portfolioLoaded}
                  more={false}
                  positionCount={summarySol.length}
                  placedNow={placedNow}
                  fees={feesCard}
                  pnl={pnlSummary.sol}
                  pnlTotal={pnlSummary.total}
                  pnlUsd={pnlUsd}
                  pnlPercent={placedPnlPercent}
                  pnlSplit={
                    capitalSum(filterWorld(summarySol, "SOL"), "sol")?.split
                  }
                  closed={closedPnlCard}
                  closedCount={closedLoaded ? closedSolRows.length : 0}
                  onClosedList={() => setClosedListWorld("SOL")}
                  performance={summaryPerformance}
                  inRange={inRangeSol}
                />
              </WorldStripFrame>
              <WorldStripFrame
                world="USDC"
                active={
                  strips.usd &&
                  (!bothWorldsKind(panelKind) || summaryDollar.length > 0)
                }
                framed
                label={summaryLabel("USDC", panelKind, beside)}
                note={entryNote(summaryDollar)}
              >
                <UsdStrip
                  strip={dollarStrip}
                  hidden={hidden}
                  loaded={portfolioLoaded}
                  positionCount={summaryDollar.length}
                  more={false}
                  pnlSplit={
                    capitalSum(filterWorld(summaryDollar, "USDC"), "usd")?.split
                  }
                />
              </WorldStripFrame>
            </>
          )}
          {(onlyOutside || panelKind === "all") && (
            <OutsideBands
              wallets={outside.wallets}
              reading={outside.reading}
              hidden={hidden}
              solUsd={solUsdPrice}
              onOpen={onOutsideWallet}
              onCopy={copyAddress}
            />
          )}
          <section
            className="panel positions-panel"
            data-world={worldAttr(world)}
            data-aged={aged}
            {...(bothPanels
              ? {
                  role: "tabpanel",
                  id: WORLD_PANEL_ID,
                  "aria-labelledby": worldTabId(activeTab),
                }
              : {})}
          >
            {/* Cards / Tabela from one position; search, filter and sort
                from four (a short list needs none). */}
            {listControls && (
              <div className="section-heading">
                <h2>
                  {uiText("Posições")}{" "}
                  <span className="count">{uiText(worldPositions.length)}</span>
                </h2>
                <div className="position-view-controls">
                  <div
                    className="segmented"
                    role="group"
                    aria-label={uiText("Visualização das posições")}
                  >
                    <button
                      className={view === "cards" ? "active" : ""}
                      aria-pressed={view === "cards"}
                      onClick={() => choosePositionView("cards")}
                    >
                      {uiText("Cards")}
                    </button>
                    <button
                      className={view === "table" ? "active" : ""}
                      aria-pressed={view === "table"}
                      onClick={() => choosePositionView("table")}
                    >
                      {uiText("Tabela")}
                    </button>
                  </div>
                  {view === "table" && loosePositions.length > 0 && (
                    <div
                      className="segmented"
                      role="group"
                      aria-label={uiText("Colunas da tabela")}
                    >
                      {COLUMN_PRESETS.map((preset) => (
                        <button
                          key={preset.id}
                          type="button"
                          className={
                            columnPreset === preset.id ? "active" : undefined
                          }
                          aria-pressed={columnPreset === preset.id}
                          onClick={() => chooseColumnPreset(preset.id)}
                        >
                          {uiText(preset.label)}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}
            {toolbarShown && (
              <div className="portfolio-toolbar">
                <label className="search-field">
                  <MagnifyingGlass size={18} />
                  <input
                    aria-label={uiText("Buscar nas posições")}
                    placeholder={uiText("Token, pool ou posição")}
                    value={positionQuery}
                    onChange={(e) => setPositionQuery(e.target.value)}
                  />
                </label>
                <div
                  className="filter-tabs"
                  role="group"
                  aria-label={uiText("Filtrar posições por faixa")}
                >
                  {(
                    [
                      ["all", "Todas"],
                      ["in-range", "Na faixa"],
                      ["out-range", "Fora da faixa"],
                    ] as const
                  ).map(([id, label]) => (
                    <button
                      key={id}
                      className={positionFilter === id ? "active" : ""}
                      aria-pressed={positionFilter === id}
                      onClick={() => setPositionFilter(id)}
                    >
                      {uiText(label)}
                    </button>
                  ))}
                </div>
                <PositionSortSelect
                  value={positionSort}
                  onChange={choosePositionSort}
                  mixed={worldPositions.some((p) => countedQuote(p) === "USDC")}
                />
              </div>
            )}
            {worldPositions.length > 0 && displayedPositions.length === 0 && (
              <div className="compact-empty">
                <p>{uiText("Nenhuma posição corresponde ao filtro.")}</p>
                <button
                  className="text-button"
                  onClick={() => {
                    setPositionQuery("");
                    setPositionFilter("all");
                  }}
                >
                  {uiText("Limpar filtros")}
                </button>
              </div>
            )}
            {ownPositions.length > 0 &&
              laddersRead.at === undefined &&
              laddersRead.failed && (
                <p className="read-failed-line" role="status">
                  <Warning size={14} weight="fill" aria-hidden="true" />
                  <span>
                    {uiText(
                      "Não consegui ler as escadas: as partes de uma podem aparecer soltas aqui.",
                    )}
                  </span>
                </p>
              )}
            {/* The ladders are one card each in both views: their parts
                are not table rows (the Tabela lists the loose positions). */}
            {worldPositions.length > 0 &&
              (view === "cards" || shownLadders.length > 0) && (
                <div className="position-card-list">
                  {shownLadders.map((rule) => (
                    <SplitLadderCard
                      key={rule.id}
                      rule={rule}
                      positions={ownPositions}
                      hidden={hidden}
                      onChanged={() => {
                        reloadLadders();
                        // A part that opened or closed is a position too.
                        void refresh();
                      }}
                      since={operationStart(rule.pendingOperation)}
                      read={laddersRead}
                      renderPart={(p) => renderCard(p)}
                      focus={openPositionRow}
                    />
                  ))}
                  {view === "cards" && loosePositions.map((p) => renderCard(p))}
                </div>
              )}
            {view === "table" && loosePositions.length > 0 && (
              <div className="table-scroll">
                <table
                  className={`positions-table${columnPreset === "essential" ? " is-essential" : ""}`}
                >
                  <PositionTableHead
                    sort={positionSort}
                    onSort={choosePositionSort}
                    columns={columns}
                  />
                  <tbody>
                    {loosePositions.map((p) => {
                      const exitRule = exitRules.find(
                        (r) => r.position === p.address,
                      );
                      const follower = followers.find(
                        (r) => r.position === p.address,
                      );
                      const rowOpen = openPositionRow === p.address;
                      const drawerId = `position-controls-${p.address}`;
                      // Each control of the drawer in its own boundary; one
                      // that failed tries again on the next read or rule.
                      const drawerKey = rowOpen
                        ? `${cardDataKey(p, portfolioUpdated)}|${JSON.stringify([exitRule, follower, dualRuleOf(p.address)])}`
                        : "";
                      // A TOKEN-USDC pool has no add (its seals say which
                      // automations run); the figures are in the unit the
                      // position counts in.
                      const dollarPool = p.quote === "USDC";
                      const counted = countedPosition(p);
                      const dollar = counted.quote === "USDC";
                      // Valor agora and PnL say $ and SOL, each its own result,
                      // whatever a SOL pool counts in.
                      const bothUnits = dollarPool ? counted : p;
                      return (
                        <Fragment key={p.address}>
                          <PositionRow
                            className={`position-row-clickable${rowOpen ? " is-expanded" : ""}${p.outside ? " from-outside" : ""}`}
                            owner={p.outside}
                            wallets={outside.wallets}
                            reading={outside.reading}
                            onClick={(event) => {
                              // The whole row opens the controls, like the
                              // "Controles" button; a click on a button, link
                              // or field inside it keeps doing its own thing,
                              // and selecting text is not a click. Neither is
                              // the second click of a double click, and a
                              // drawer with an unsaved edit stays open.
                              const decision = positionRowClick(
                                {
                                  detail: event.detail,
                                  interactive: !!(
                                    event.target as HTMLElement
                                  ).closest(
                                    "button, a, input, select, textarea, label, [role='button']",
                                  ),
                                  selecting: !!window
                                    .getSelection()
                                    ?.toString(),
                                },
                                p.address,
                                openPositionRow,
                                openDrawerEdits.any(),
                              );
                              if (decision.kind === "kept")
                                notify(
                                  drawerKeptText(
                                    positions.find(
                                      (x) => x.address === decision.open,
                                    )?.pool.name ?? "a posição aberta",
                                  ),
                                );
                              else if (decision.kind === "set")
                                setOpenPositionRow(decision.open);
                            }}
                          >
                            <td>
                              <div className="pool-cell">
                                <TokenPair pool={p.pool} />
                                <div>
                                  <strong>{p.pool.name}</strong>
                                  <small>
                                    <button
                                      className="text-button"
                                      onClick={() => {
                                        void navigator.clipboard.writeText(
                                          p.address,
                                        );
                                        notify("Endereço copiado.");
                                      }}
                                    >
                                      {short(p.address)} <Copy size={11} />
                                    </button>
                                    {p.imported && !p.outside && (
                                      <span className="imported">
                                        {uiText("Importada")}
                                      </span>
                                    )}
                                  </small>
                                </div>
                              </div>
                              {p.outside && (
                                <OutsideSeal label={p.outside.label} />
                              )}
                              <PoolTokenActions
                                pool={p.pool}
                                network={config.network}
                                poolAddress={p.pool.address}
                                compact
                              />
                              <TokenTransferTaxes
                                tokens={[p.pool.x, p.pool.y]}
                                compact
                                zero={false}
                              />
                            </td>
                            {columns.includes("age") && (
                              <PositionAgeCell
                                position={p}
                                now={monitorClock}
                              />
                            )}
                            <PositionRangeCell
                              position={p}
                              solUsd={solUsdPrice}
                            />
                            {columns.includes("composition") && (
                              <td>
                                <span>
                                  <TokenAmount token={p.pool.x}>
                                    {uiText(
                                      veil(
                                        `${number(Number(p.amountX), 3)} ${p.pool.x.symbol}`,
                                      ),
                                    )}
                                  </TokenAmount>
                                </span>
                                <small>
                                  <TokenAmount token={p.pool.y}>
                                    {uiText(
                                      veil(
                                        `${number(Number(p.amountY), 3)} ${p.pool.y.symbol}`,
                                      ),
                                    )}
                                  </TokenAmount>
                                </small>
                              </td>
                            )}
                            <td className="mono">
                              {uiText(
                                veil(
                                  dollar
                                    ? fmtQuoteAmount("USDC", p.feesUsd ?? NaN)
                                    : money(p.feesUsd),
                                ),
                              )}
                            </td>
                            <PositionCapitalCell
                              position={bothUnits}
                              hidden={hidden}
                            />
                            <PositionPnlCell
                              pnl={resultPnl(bothUnits)}
                              hidden={hidden}
                              quote={bothUnits.quote}
                            />
                            <PositionTotalCells
                              position={counted}
                              hidden={hidden}
                              columns={columns}
                            />
                            <PositionAprCells
                              position={counted}
                              hidden={hidden}
                              columns={columns}
                            />
                            <td>
                              <span
                                className={
                                  p.inRange ? "badge green" : "badge red"
                                }
                                title={
                                  p.inRange
                                    ? undefined
                                    : uiText(
                                        rangeDirectionTitle(
                                          tokenRangeDirection(p),
                                        ),
                                      )
                                }
                              >
                                <span />
                                {p.inRange
                                  ? uiText("Na faixa")
                                  : uiText("Fora da faixa")}
                                {!p.inRange && tokenRangeDirection(p) && (
                                  <b aria-hidden="true">
                                    {" "}
                                    {uiText(
                                      rangeDirectionArrow(
                                        tokenRangeDirection(p),
                                      ),
                                    )}
                                  </b>
                                )}
                              </span>
                            </td>
                            <td className="position-row-actions">
                              <div className="position-row-summary">
                                {(p.outside
                                  ? []
                                  : automationBadges({
                                      exitRule,
                                      followRule: follower,
                                      dualRule: dualRuleOf(p.address),
                                      feesRule: feesRuleOf(p),
                                      dollar: dollarPool,
                                      read: rulesRead,
                                      now: monitorClock,
                                    })
                                ).map((badge) => (
                                  <span
                                    key={badge.key}
                                    className={`badge automation-badge ${BADGE_CLASS[badge.tone]}`}
                                    title={uiText(badge.title)}
                                  >
                                    {uiText(badge.label)}
                                  </span>
                                ))}
                              </div>
                              <div className="position-row-buttons">
                                {!dollarPool && !p.outside && (
                                  <button
                                    className="button small"
                                    onClick={() =>
                                      account
                                        ? openWizard("add", p.pool, p)
                                        : setWalletDialog(true)
                                    }
                                  >
                                    {uiText("Gerenciar")}{" "}
                                    <CaretRight size={13} />
                                  </button>
                                )}
                                <button
                                  type="button"
                                  className="button small position-row-toggle"
                                  aria-expanded={rowOpen}
                                  aria-controls={drawerId}
                                  onClick={(event) => {
                                    if (event.detail > 1) return;
                                    // Closing a drawer with an unsaved edit
                                    // (this one's, or another's): asked.
                                    if (
                                      openPositionRow &&
                                      openDrawerEdits.any() &&
                                      !window.confirm(
                                        uiText(
                                          drawerDiscardText(
                                            positions.find(
                                              (x) =>
                                                x.address === openPositionRow,
                                            )?.pool.name ?? "a posição aberta",
                                          ),
                                        ),
                                      )
                                    )
                                      return;
                                    setOpenPositionRow(
                                      rowOpen ? undefined : p.address,
                                    );
                                  }}
                                >
                                  {uiText("Card")}
                                  {rowOpen ? (
                                    <CaretUp size={13} />
                                  ) : (
                                    <CaretDown size={13} />
                                  )}
                                </button>
                              </div>
                            </td>
                          </PositionRow>
                          {rowOpen && (
                            <tr
                              className={`position-row-drawer${p.outside ? " from-outside" : ""}`}
                              id={drawerId}
                            >
                              {/* The actions' column has no key. */}
                              <td colSpan={columns.length + 1}>
                                <PositionDrawerFrame
                                  name={p.pool.name}
                                  address={p.address}
                                  edits={openDrawerEdits}
                                  resetKey={drawerKey}
                                >
                                  {/* The position's own card, as in
                                      Cards: its chart, the
                                      automations, Detalhes and every
                                      action; the row already says the
                                      pool, the address and the status. */}
                                  {uiText(renderCard(p, true))}
                                </PositionDrawerFrame>
                              </td>
                            </tr>
                          )}
                        </Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
            {exitRules
              .filter(
                (rule) =>
                  rule.pendingOperation &&
                  !positions.some((p) => p.address === rule.position) &&
                  rule.state !== "completed",
              )
              .map((rule) => (
                <div className="panel" key={rule.id}>
                  <h3>
                    {uiText("Saída automática ·")} {short(rule.position)}
                  </h3>
                  <PositionExitControl
                    rule={rule}
                    busy={exitBusy === rule.position}
                    hidden={hidden}
                    onCommand={(command, config) =>
                      changePositionExit(
                        {
                          address: rule.position,
                          pool: { address: rule.pool },
                        },
                        command,
                        config,
                      )
                    }
                    onOpenOperation={(id) => void openExitOperation(id)}
                  />
                </div>
              ))}
            {!onlyOutside &&
              positions.length === 0 &&
              monitoredAddress &&
              !portfolioLoaded &&
              !!unread && (
                <div className="empty-state is-error" role="alert">
                  <Warning size={38} />
                  <h3>{uiText("Não foi possível consultar suas posições")}</h3>
                  <p>{uiText(unread)}</p>
                  <button
                    className="button"
                    disabled={!!portfolioRead.busy}
                    onClick={() => void refresh()}
                  >
                    <ArrowClockwise size={16} /> {uiText("Tentar novamente")}
                  </button>
                </div>
              )}
            {/* A saved wallet's cards never pass for the whole list while
                the owner's own are still being read. */}
            {onlyOutside
              ? worldPositions.length === 0 &&
                // One wallet that answered "none" says nothing of the others.
                (outside.wallets.some((w) => !w.positions && !w.failed) ? (
                  <Skeleton
                    label="Consultando posições…"
                    shape="card"
                    count={2}
                  />
                ) : (
                  <div className="empty-state">
                    <SquaresFour size={38} />
                    <h3>
                      {uiText(
                        outside.wallets.every((w) => w.positions)
                          ? "Sem posições abertas"
                          : "Não consegui ler as posições dela",
                      )}
                    </h3>
                  </div>
                ))
              : ownPositions.length === 0 &&
                (worldPositions.length === 0 ||
                  (!!monitoredAddress && !portfolioLoaded)) &&
                !(
                  positions.length === 0 &&
                  monitoredAddress &&
                  !portfolioLoaded &&
                  !!unread
                ) &&
                (monitoredAddress && !portfolioLoaded ? (
                  <Skeleton
                    label="Consultando posições…"
                    shape="card"
                    count={2}
                  />
                ) : (
                  <div className="empty-state">
                    <SquaresFour size={38} />
                    <h3>
                      {uiText(
                        emptyWorldTitle(
                          world,
                          bothPanels,
                          {
                            monitored: !!monitoredAddress,
                            loaded: portfolioLoaded,
                          },
                          panelKind,
                        ),
                      )}
                    </h3>
                    <button
                      className="button primary"
                      onClick={() =>
                        account ? openWizard("open") : setWalletDialog(true)
                      }
                    >
                      {account
                        ? uiText("Nova posição")
                        : uiText("Conectar carteira")}
                    </button>
                  </div>
                ))}
          </section>
        </>
      )}
    </>
  );
}
