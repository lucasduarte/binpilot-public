"use client";
import type { CommandAnswer } from "./use-command";
import { uiText, uiLocale } from "@/lib/i18n";
import {
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import { CircleNotch, Coins, Copy } from "@phosphor-icons/react";
import { PositionActions, PositionUtilityActions } from "./position-actions";
import { automationLine } from "./position-automation-line";
import { rulesUnread, type RulesRead } from "@/lib/rules-read";
import { positionAges } from "../lib/age-format";
import {
  formatRangeWidth,
  positionPriceRange,
  priceRangeEdges,
  priceRangeTitle,
} from "../lib/position-price-range";
import { BinLiquidityChart } from "./bin-liquidity-chart";
import { LiveFigure } from "./live-figure";
import { PositionPriceChart } from "./position-price-chart";
import { PositionOutcomeCurve } from "./position-outcome-curve";
import { TokenPair, TokenAmount, useDisplayPool } from "./token-avatar";
import { PoolTokenActions } from "./pool-token-actions";
import {
  RangeFollowControl,
  followBlockedReason,
} from "./range-follow-control";
import {
  positionBars,
  positionMetrics,
  positionSplit,
} from "@/lib/position-monitor";
import { positionPnlPercent } from "@/lib/position-pnl-display";
import { pnlSplit, positionCapital } from "@/lib/position-capital";
import { binLevel, levelText, signedPercent } from "@/lib/range-level";
import { calculatedOf, entryLine } from "@/lib/position-entry";
import { positionOutcome } from "@/lib/position-outcome";
import { BREAK_EVEN_NOTE, breakEvenView } from "@/lib/break-even-text";
import {
  capitalAmount,
  capitalParts,
  capitalTitle,
  resultTitle,
} from "./position-capital-view";
import { SOL } from "@/lib/tokens";
import type { AutoGridDualRule } from "@/lib/auto-grid-dual-policy";
import { strategyLabels } from "@/lib/strategies";
import { isExitActive } from "@/lib/rule-state";
import type {
  FeesAboveRule,
  Position,
  Action,
  PositionExitRule,
  RangeFollowRule,
  Strategy,
  FollowLimits,
} from "@/lib/types";
import { useCardCurrency } from "./card-currency";
import { depegWarning } from "@/lib/portfolio-usd-totals";
import { QuoteChip } from "./quote-chip";
import { OutsideSeal } from "./outside-seal";
import { FeeTokenSeal } from "./fee-token-seal";
import { useNearScreen } from "./price-chart-choice";
import { usePoolBins } from "./use-pool-bins";
import { singleTokenFees } from "@/lib/pool-fee-mode";
import { positionWorld, quoteSigned, rowCurrency } from "./usdc-ui";
import { PositionUnitSwitch } from "./position-unit-switch";
import {
  countedUnit,
  positionIn,
  type PositionUnit,
} from "@/lib/position-unit";
import { fmtQuoteAmount } from "@/lib/quote";
import { cardAmount, cardNumber as number } from "@/lib/card-format";
import { PnlAccounting } from "./pnl-accounting";
import { TokenTransferTaxes } from "./token-transfer-tax";
import { PositionPerformance } from "./position-performance";
import { hasClaimable } from "@/lib/claim-sale";
import { poolPriceNote } from "@/lib/pool-price";
import {
  marketCapToken,
  poolMarketCap,
  poolValueScale,
  valueScaleText,
  type PoolMarketCap,
} from "@/lib/market-cap-scale";
import { formatNumber } from "@/lib/display-format";
import { autoGridTriggerMarkers } from "@/lib/auto-grid-policy";
import { openingView, type OpeningMark } from "@/lib/position-opening";
import { averageCostOf, type RebalanceMark } from "@/lib/price-chart-marks";
import { triggerExplanation, triggerLevel } from "@/lib/auto-grid-trigger-view";
import { dualChartView, type DualChartRule } from "@/lib/auto-grid-dual-chart";
import {
  rangeDirectionArrow,
  rangeDirectionTitle,
  tokenRangeDirection,
} from "@/lib/range-direction";
import { pricedInDollars, tokenGauge, tokenIsInverted } from "@/lib/token-side";
import { useAgedMarketCap, useTokenMarketCap } from "./use-token-market-cap";
import { clockText } from "@/lib/data-age";
import { useCardScale, useValueScale, ValueScaleSwitch } from "./value-scale";
import { PanelBlock, PanelErrorBoundary } from "./panel-error-boundary";

/** How deep the range is, top to bottom, in percent: what "−75%" asked in
 * the opening (a price 75% below the top of the range). */
export function rangeDepthPercent(bins: number, binStep: number) {
  return (1 - (1 + binStep / 10000) ** -bins) * 100;
}
const depthLabel = (percent: number) =>
  `${formatNumber(percent, { maximumFractionDigits: percent < 10 ? 1 : 0 })}%`;

export function PositionCard({
  position,
  hidden,
  network,
  updatedAt,
  onAction,
  onCopy,
  onShare,
  onZapOut,
  onClaimSell,
  onNextFloor,
  onFastReshape,
  onConfigureFastReshape,
  fastReshapeLabel,
  fastReshapeDisabled,
  now,
  followRule,
  followBusy,
  onFollow,
  readOnly: viewOnly = false,
  manualSigning = false,
  onEvents,
  exitControl,
  exitRule,
  feesInRangeControl,
  feesInRangeMinSol,
  feesRule,
  entryControl,
  autoGridControl,
  autoGridActivation,
  dualControl,
  dualRule,
  rulesRead,
  movingSince,
  opening,
  rebalances,
  gridRule,
  onUnit,
  showWorldChip = false,
  sell = false,
  exitArmed = false,
  binsSettling = false,
  settling = false,
  aged = false,
  embedded = false,
}: {
  position: Position;
  hidden: boolean;
  network: string;
  updatedAt: string;
  now: number;
  onAction: (action: Action, reposition?: boolean) => void;
  onCopy: () => void;
  onShare: () => void;
  onZapOut?: () => void;
  onClaimSell?: () => void;
  /** "Próximo andar" (next-floor-dialog.tsx), when it is offered. */
  onNextFloor?: () => void;
  onFastReshape?: () => void;
  onConfigureFastReshape?: () => void;
  fastReshapeLabel?: string;
  fastReshapeDisabled?: boolean;
  followRule?: RangeFollowRule;
  followBusy?: boolean;
  onFollow: (
    command: "enable" | "pause",
    strategy: Strategy,
    limits?: FollowLimits,
  ) => CommandAnswer | Promise<CommandAnswer>;
  readOnly?: boolean;
  manualSigning?: boolean;
  onEvents?: () => void;
  exitControl?: ReactNode;
  /** The TP/SL rule of the position, for the line of "Automações". */
  exitRule?: PositionExitRule;
  /** "Coletar taxas na faixa" (fees-in-range-control.tsx). */
  feesInRangeControl?: ReactNode;
  /** That rule is on, from this amount. */
  feesInRangeMinSol?: string;
  /** The same rule whole: its TP em escada and troca de forma na borda, for
   * the line of "Automações". */
  feesRule?: FeesAboveRule;
  /** "Entrada" (position-entry-control.tsx): the money the owner says he
   * put in; the PnL counts from it when set. */
  entryControl?: ReactNode;
  /** An Auto Grid owns this position (auto-grid-control.tsx): its control
   * replaces the others, and only withdrawing is left (no Zap Out, sale
   * after a claim, redistribution or move of the range). */
  autoGridControl?: ReactNode;
  /** "Ativar Auto Grid" for a position that has none (auto-grid-
   * activation.tsx): beside the other automations, never with a grid or a
   * dual on the position. */
  autoGridActivation?: ReactNode;
  /** An Auto Grid dual owns this position (auto-grid-dual-control.tsx): its
   * control replaces the follower's, and the buttons that move or reshape
   * the band by hand are not offered (the dual moves it). Withdrawing,
   * collecting, closing and selling stay as they are. */
  dualControl?: ReactNode;
  /** The rule of that control: the card's automation line says how it is. */
  dualRule?: Pick<AutoGridDualRule, "state"> &
    Partial<DualChartRule> &
    Partial<AutoGridDualRule>;
  /** Where the bot opened this position (position-opening.ts): the chart
   * draws a fixed "Abertura" marker and a line says how far the price is
   * from it. Absent for a position the bot has no record of. */
  opening?: OpeningMark;
  /** The rebalances the bot made of it (price-chart-marks.ts). */
  rebalances?: RebalanceMark[];
  /** The grid rule of this position: its next rebalance bins are drawn on
   * the chart while it watches or moves. */
  gridRule?: RangeFollowRule;
  /** What is known of these rules (rules-read.ts); absent: read. */
  rulesRead?: RulesRead;
  /** When the move a rule makes now was sent (ms). */
  movingSince?: number;
  /** Changes the unit this position counts in (position-unit.ts): with it
   * the card has its "SOL | USD" and is written in that unit. Without it (a
   * watched wallet) the card follows the panel's "Fechadas em". */
  onUnit?: (unit: PositionUnit) => void;
  /** The panel lists both worlds: a SOL card also says "SOL" (a dollar-world
   * card always says "US$"). Absent while there is no dollar position, so a
   * SOL-only panel renders as it always did. */
  showWorldChip?: boolean;
  /** The dollar world's `sell` switch is on (usdc-flag.ts): the controls that
   * sell the token of a dollar position are shown again, selling in USDC.
   * Absent: off, as the dollar card always was. */
  sell?: boolean;
  /** The position has a TP/SL rule: a dollar card shows its control even with
   * the `sell` switch off, so the owner can switch the rule off (an armed
   * rule keeps protecting the position; arming a new one needs the switch). */
  exitArmed?: boolean;
  /** The bot just landed a rebalance or move of this position and the bins
   * read does not show it yet (use-landed-move-refresh.ts): the chart hides
   * the new trigger markers and says it is updating. */
  binsSettling?: boolean;
  /** An operation of this position just ended and its amounts are being read
   * again (use-completed-refresh.ts): what the card shows is from before. */
  settling?: boolean;
  /** Read too long ago to pass for now: its figures are faded (data-age.ts).
   * The owner's own positions are faded together, by the list. */
  aged?: boolean;
  /** Inside the table's open row (board-page.tsx): the row already names the
   * pool, the address and the status, so the card's header is left out. */
  embedded?: boolean;
}) {
  const pool = useDisplayPool(position.pool);
  const p = { ...position, pool };
  // A saved wallet's position (outside-wallet.ts) has no action whatever the
  // caller passed, and says whose it is.
  const { outside: owner } = p;
  const readOnly = viewOnly || !!owner;
  // Range and price read in the token's market cap when it is known, or in
  // its price in US$ when the card's scale says so (value-scale.tsx); a pool
  // quoted in dollars (TOKEN-USDC, SOL-USDC) always in US$.
  const [chosenScale] = useValueScale();
  const valueScale = poolValueScale(p.pool, chosenScale);
  const tokenValue = poolMarketCap(
    p.pool,
    useTokenMarketCap(
      marketCapToken(p.pool)?.mint,
      valueScale === "usd" ? "usdPrice" : "marketCap",
    ),
    valueScale,
  );
  // Or in the pair's own price (BP in SOL), as while the value is unknown.
  const inPair = useCardScale()[0] === "pair" && !pricedInDollars(p.pool);
  const marketCap = inPair ? undefined : tokenValue;
  const marketCapAt = useAgedMarketCap(
    marketCapToken(p.pool)?.mint,
    valueScale === "usd" ? "usdPrice" : "marketCap",
  );
  const [chosenCurrency] = useCardCurrency();
  // The pool's world, which every control goes by.
  const dollarPool = positionWorld(p) === "USDC";
  // The position's figures in the unit it counts in (position-unit.ts), and
  // only them; a watched wallet's follow the panel's "Fechadas em" in
  // Carteiras, and beside the owner's count in their pool's own unit, as the
  // table and the sums there.
  const counted = positionIn(
    p,
    onUnit || owner ? countedUnit(p) : rowCurrency(p, chosenCurrency),
  );
  const dollar = positionWorld(counted) === "USDC";
  // The controls that SELL the token: hidden on a dollar card unless the
  // `sell` switch is on (they sell in USDC then).
  const sellHidden = dollarPool && !sell;
  const currency: PositionUnit = dollar ? "usd" : "sol";
  // What it ends with at each price, in the unit above, and the price where
  // that is zero.
  const outcome = useMemo(
    () => positionOutcome({ ...position, unit: currency }),
    [position, currency],
  );
  // With an Entrada typed, the rules still judge by the calculated result.
  const judged = useMemo(
    () =>
      position.entry
        ? positionOutcome({ ...calculatedOf(position), unit: currency })
        : undefined,
    [position, currency],
  );
  const even =
    outcome && !hidden ? breakEvenView(p, marketCap, outcome) : undefined;
  const m = positionMetrics(p),
    bars = positionBars(p),
    split = positionSplit(p);
  // The marker in the token's price, like the range text (token-side.ts).
  const gauge = tokenGauge(p, m);
  // A part that failed to draw tries again on the next read (and the
  // automations also when a rule changes).
  const dataKey = cardDataKey(p, updatedAt);
  const automationKey = `${dataKey}|${JSON.stringify([exitRule, followRule, gridRule, dualRule])}`;
  const triggers = autoGridTriggerMarkers(
    gridRule ?? {
      minBin: 0,
      maxBin: 0,
    },
    p.pool.binStep,
  );
  const openingShown = opening ? openingView(p, opening, now) : undefined;
  // The Auto Grid dual's automatic rebalance on the chart: only when it is ON
  // (auto-grid-dual-chart.ts returns nothing otherwise).
  const dualMarks =
    dualControl && dualRule && !triggers
      ? dualChartView(dualRule, p.pool)
      : undefined;
  const triggersExplained = triggers
    ? triggerExplanation(
        triggers,
        (bin) => triggerLevel(bin, p.pool, marketCap).text,
      )
    : undefined;
  // The explanation is worded for the SOL grid; the dollar world's quote in
  // the bids is USDC.
  const triggersText = dollarPool
    ? triggersExplained?.replace(
        "o SOL fica em ordens",
        "o USDC fica em ordens",
      )
    : triggersExplained;
  const veil = (s: string) => (hidden ? "••••••" : s);
  // In the token's price: an inverted pool (SOL is X) flips, like the
  // Telegram card's "acima/abaixo".
  const rangeSide = tokenRangeDirection(p);
  const state =
    rangeSide === "below"
      ? "Abaixo da faixa"
      : rangeSide === "above"
        ? "Acima da faixa"
        : "Na faixa";
  const age = p.openedAt
    ? Math.max(0, Math.floor((now - Date.parse(p.openedAt)) / 60000))
    : undefined;
  const held =
    age === undefined
      ? "—"
      : age < 60
        ? `${age} min`
        : age < 1440
          ? `${Math.floor(age / 60)}h ${age % 60}min`
          : `${Math.floor(age / 1440)} ${age < 2880 ? "dia" : "dias"}`;
  const poolAge = positionAges(p.pool.createdAt, undefined, now).pool;
  // The other unit's figures beside them (a USDC pool counted in USD has
  // none: Meteora keeps no SOL history of it).
  const other =
    dollarPool && dollar ? undefined : positionIn(p, dollar ? "sol" : "usd");
  const otherUnit: PositionUnit = dollar ? "sol" : "usd";
  const priceNote = poolPriceNote(p);
  // "Valor agora": the whole sum (pool + pending fees + fees already collected
  // + what already went back to the wallet), so capital - placed = PnL.
  const capital = positionCapital(counted, currency);
  const otherCapital = other && positionCapital(other, otherUnit);
  // "Resultado em $" and "Resultado em SOL", each against what was put in in
  // that unit: the unit it counts in first.
  const results = [
    { unit: currency, view: counted },
    ...(other ? [{ unit: otherUnit, view: other }] : []),
  ];
  const compositionClass = (composition: BinComposition) =>
    binClass(p.pool, composition);
  const outside = !p.inRange;
  const rangeWidth = p.maxBin - p.minBin + 1;
  const pnlTone = (value?: number) =>
    hidden || !value ? "" : value < 0 ? "negative" : "positive";
  // The parts of "Valor agora" in "Detalhes": the pending fees are the tile
  // next to it, one place each.
  const capitalLine = capital
    ? capitalParts(capital, dollar).filter((part) => part.key !== "pending")
    : [];
  // What the block of "Automações" holds, as it always decided: a grid
  // replaces the others, a dual too (its TP/SL only when one is armed, to
  // switch it off), and the TP/SL of a dollar card needs the `sell` switch
  // unless a rule is armed.
  // Not read yet, or the read failed: nothing is said to be off, and no
  // control offers to switch on what may be on already.
  const rulesMissing = rulesUnread(rulesRead);
  const dualMissing = rulesRead?.kind === "partial";
  const exitShown =
    !rulesMissing &&
    !autoGridControl &&
    !((dualControl || sellHidden) && !exitArmed) &&
    !!exitControl;
  // The TP/SL levels the price chart draws: a rule that is on.
  // Only levels that are being watched: a paused rule sells at none.
  const chartLevels = isExitActive(exitRule)
    ? exitRule?.config?.levels
    : undefined;
  const followShown =
    !rulesMissing &&
    !autoGridControl &&
    !dualControl &&
    (!!followRule || (p.pool.y.mint === SOL && !dualMissing));
  const feesShown =
    !rulesMissing &&
    !autoGridControl &&
    !dualControl &&
    !dollarPool &&
    !!feesInRangeControl;
  const activationShown =
    !rulesMissing &&
    !dualMissing &&
    !autoGridControl &&
    !dualControl &&
    !!autoGridActivation;
  const automations = !readOnly && !manualSigning;
  const automationsFilled =
    rulesMissing ||
    !!autoGridControl ||
    !!dualControl ||
    exitShown ||
    followShown ||
    feesShown ||
    activationShown;
  const automation = automationLine({
    exitRule: exitShown ? exitRule : undefined,
    followRule: followShown ? followRule : undefined,
    gridRule: autoGridControl ? gridRule : undefined,
    dualRule: dualControl ? dualRule : undefined,
    feesInRangeMinSol: feesShown ? feesInRangeMinSol : undefined,
    feesRule: feesShown ? feesRule : undefined,
    dollar: dollarPool,
    read: rulesRead,
    now,
    movingSince,
  });
  // The card's tabs: Visão geral (the charts),
  // Automações and Detalhes. Every panel stays mounted (an edit of a TP/SL
  // or of the Entrada in progress stays when another tab is shown). It
  // opens on Visão geral, but on Automações when a rule stopped or waits
  // for the owner: its warning is never behind a click. The owner's own
  // click wins.
  const automationsTab = automations && automationsFilled;
  const [tabChoice, setTabChoice] = useState<CardTab>();
  const tab: CardTab =
    tabChoice === "automations" && !automationsTab
      ? "overview"
      : (tabChoice ??
        (automationsTab && automation.attention ? "automations" : "overview"));
  const tabs = cardTabs(automationsTab);
  const tabId = (id: CardTab) => `position-${id}-${p.address}`;
  const automationsId = tabId("automations");
  const detailsId = tabId("details");
  // The "?" of the automation line: how the Auto Grid (or the dual)
  // rebalances, in words.
  const [helpOpen, setHelpOpen] = useState(false);
  // The pool's liquidity behind the bars: read only for a card on screen (a
  // hidden tab is not), and seldom, since each read costs network requests.
  const binsBox = useRef<HTMLElement>(null);
  const poolBins = usePoolBins(
    p.pool.address,
    useNearScreen(binsBox),
    CARD_POOL_BINS_MS,
  );
  const feesIn = singleTokenFees(p.pool);
  const helpId = `position-automation-help-${p.address}`;
  const helpText = binsSettling ? undefined : (triggersText ?? dualMarks?.note);
  // The next rebalance, nearest to the price now (range-level.ts): said on
  // the automation line, as the chart labels it.
  const nextTrigger =
    binsSettling || rulesMissing || automation.moving
      ? undefined
      : [
          triggers?.down?.bin ?? dualMarks?.down?.bin,
          triggers?.up?.bin ?? dualMarks?.up?.bin,
        ]
          .flatMap((bin) => {
            if (bin === undefined) return [];
            const level = binLevel(p, bin, marketCap);
            return level?.fromNow === undefined ? [] : [level];
          })
          .sort((a, b) => Math.abs(a.fromNow!) - Math.abs(b.fromNow!))[0];
  const nextTriggerText = nextTrigger
    ? ` · rebalanceia se o preço ${nextTrigger.fromNow! < 0 ? "cair" : "subir"} a ${nextTrigger.text} (${signedPercent(nextTrigger.fromNow!)})`
    : "";
  // The status pill: the side, how far, and what it costs in the tooltip.
  const outsideText =
    outside && gauge.outsidePercent !== undefined
      ? ` · ${formatNumber(Math.abs(gauge.outsidePercent), { minimumFractionDigits: 1, maximumFractionDigits: 1 })}%`
      : "";
  const backTo =
    outside && gauge.side
      ? levelText(
          p,
          gauge.side === "below" ? gauge.lowEdge : gauge.highEdge,
          marketCap,
        )
      : undefined;
  const pillTitle = p.inRange
    ? "Preço dentro da faixa: a posição rende taxas"
    : `${rangeDirectionTitle(rangeSide) ?? state}${backTo ? ` · não rende taxas até o preço voltar a ${backTo}` : ""}`;
  const pnlParts = pnlSplit(capital, p.entry?.status === "applied");
  const signedAmount = (value: number) =>
    dollar ? quoteSigned("USDC", value) : cardAmount(value, currency, true);
  const canClaim = hasClaimable(p);
  const utility = (
    <PositionUtilityActions
      onShare={onShare}
      onEvents={onEvents}
      explorerUrl={`https://solscan.io/account/${p.address}${network === "devnet" ? "?cluster=devnet" : ""}`}
    />
  );
  const partialWhy = p.pnl?.reason || p.valuation?.message;
  const [whyOpen, setWhyOpen] = useState(false);
  const whyId = `position-pnl-why-${p.address}`;
  const partial = partialWhy && (
    // The server's explanation is one tap away (a hover has no phone).
    <button
      type="button"
      className="badge amber position-pnl-why"
      aria-expanded={whyOpen}
      aria-controls={whyId}
      title={uiText(partialWhy)}
      onClick={() => setWhyOpen(!whyOpen)}
    >
      {uiText("PnL parcial")}
    </button>
  );
  const unitSwitch = onUnit && !readOnly && (
    <PositionUnitSwitch position={p} onChange={onUnit} />
  );
  return (
    <article
      className={`position-card${embedded ? " is-embedded" : ""}${owner ? " from-outside" : ""}`}
      data-aged={settling || aged ? "" : undefined}
      // Its own read's age, not that of the list around it (the owner's).
      data-fresh={owner && !aged ? "" : undefined}
      aria-label={uiText(`Posição ${p.pool.name} ${p.address}`)}
    >
      {embedded ? (
        (partial || unitSwitch) && (
          <div className="pool-card-controls">
            {partial}
            {unitSwitch}
          </div>
        )
      ) : (
        <header className="position-card-heading">
          <div className="pool-cell">
            <TokenPair pool={p.pool} />
            <div>
              <h3>{p.pool.name}</h3>
              <button
                className="text-button position-address"
                onClick={onCopy}
                title={uiText(`Copiar endereço da posição: ${p.address}`)}
              >
                {p.address.slice(0, 5)}…{p.address.slice(-5)} <Copy size={12} />
              </button>
              {p.openedAt && (
                <span className="position-age">{uiText(held)}</span>
              )}
              {poolAge && (
                <span
                  className="position-age"
                  title={uiText("Há quanto tempo a pool foi criada")}
                >
                  {uiText("pool")} {uiText(poolAge)}
                </span>
              )}
              <FeeTokenSeal pool={p.pool} />
            </div>
          </div>
          <div className="pool-card-controls">
            {owner && <OutsideSeal label={owner.label} />}
            {partial}
            {/* The world chip only while the panel lists both worlds, and
                never beside the switch that already says it. */}
            {unitSwitch ??
              (showWorldChip && <QuoteChip quote={dollar ? "USDC" : "SOL"} />)}
            <span
              className={`range-pill ${p.inRange ? "badge green" : "badge red"}`}
              title={uiText(pillTitle)}
            >
              <span />
              {uiText(state)}
              {uiText(outsideText)}
              {rangeSide && (
                <b aria-hidden="true">
                  {" "}
                  {uiText(rangeDirectionArrow(rangeSide))}
                </b>
              )}
            </span>
          </div>
        </header>
      )}
      {partialWhy && whyOpen && (
        <p className="position-pnl-note" id={whyId} role="status">
          {uiText(partialWhy)}
        </p>
      )}
      <div className="position-token-meta">
        <PanelBlock what="as taxas de transferência" resetKey={dataKey}>
          <TokenTransferTaxes
            tokens={[p.pool.x, p.pool.y]}
            compact
            zero={false}
          />
        </PanelBlock>
      </div>
      <div
        className={`position-card-metrics position-primary-metrics${results.length > 1 ? " has-two-results" : ""}`}
      >
        <div>
          <small>
            {uiText("Valor agora")}
            {priceNote && (
              // Discreet: the value is right, only its price source changed.
              <span className="position-pool-price" title={uiText(priceNote)}>
                {" "}
                {uiText("· ≈ preço da pool")}
              </span>
            )}
          </small>
          <LiveFigure
            title={
              capital
                ? uiText(capitalTitle(capital, dollar, hidden))
                : undefined
            }
            text={uiText(
              veil(
                capital
                  ? dollar
                    ? capitalAmount(capital.total, "usd", true)
                    : cardAmount(capital.total, currency)
                  : "—",
              ),
            )}
          />
          {p.entry && (
            <span className="position-entry-line" role="status">
              {uiText(veil(entryLine(p.entry)))}
            </span>
          )}
          {/* With an "Entrada" applied the base is the entry, which the line
              above says beside the calculated one: no "colocado" here. */}
          <span
            hidden={dollar && !otherCapital && p.entry?.status === "applied"}
          >
            {uiText(
              veil(
                [
                  otherCapital && cardAmount(otherCapital.total, otherUnit),
                  p.entry?.status === "applied"
                    ? undefined
                    : capital?.placed !== undefined &&
                      `colocado ${dollar ? fmtQuoteAmount("USDC", capital.placed) : cardAmount(capital.placed, currency)}`,
                ]
                  .filter(Boolean)
                  .join(" · "),
              ),
            )}
          </span>
          {capital && !capital.complete && (
            <span className="position-capital-parts">
              <span>{uiText("(sem as já coletadas)")}</span>
            </span>
          )}
        </div>
        {results.map(({ unit, view }, i) => {
          const value = view.pnl?.[unit];
          const percent = positionPnlPercent(view, unit);
          return (
            <div key={unit} data-result={unit}>
              <small
                title={uiText(resultTitle(unit, p.pnl?.reason, dollarPool))}
              >
                {uiText(
                  `Resultado em ${unit === "usd" ? "$" : "SOL"}${p.entry?.status === "applied" ? " sobre a Entrada" : ""}`,
                )}
              </small>
              <LiveFigure
                className={pnlTone(value)}
                text={uiText(
                  veil(
                    unit === "usd"
                      ? quoteSigned("USDC", value)
                      : cardAmount(value, "sol", true),
                  ),
                )}
              />
              <span className={`position-pnl-secondary ${pnlTone(percent)}`}>
                {uiText(
                  veil(
                    percent === undefined
                      ? "—%"
                      : `${percent > 0 ? "+" : ""}${number(percent)}%`,
                  ),
                )}
              </span>
              {i === 0 && pnlParts && (
                // What the fees made and the rest (price, rebalances): the
                // closed PnL card's own words.
                <span
                  className="position-pnl-split"
                  title={uiText(
                    "Taxas = a coletar + já coletadas. Liquidez = o resto do resultado: preço e rebalanceamentos.",
                  )}
                >
                  <span>
                    {uiText("taxas")}{" "}
                    <b className={pnlTone(pnlParts.fees)}>
                      {uiText(veil(signedAmount(pnlParts.fees)))}
                    </b>
                  </span>
                  <span>
                    {uiText("liquidez")}{" "}
                    <b className={pnlTone(pnlParts.liquidity)}>
                      {uiText(veil(signedAmount(pnlParts.liquidity)))}
                    </b>
                  </span>
                </span>
              )}
            </div>
          );
        })}
        <div>
          <small>{uiText("Taxas a coletar")}</small>
          <div className="position-fees-value">
            <LiveFigure
              text={uiText(
                veil(
                  dollar
                    ? fmtQuoteAmount("USDC", p.feesUsd ?? NaN)
                    : cardAmount(
                        currency === "sol"
                          ? dollarPool
                            ? counted.feesSol
                            : m.feesSol
                          : p.feesUsd,
                        currency,
                      ),
                ),
              )}
            />
            {canClaim && !readOnly && (
              <button
                type="button"
                className="button small"
                title={uiText("Coletar taxas e recompensas")}
                onClick={() => onAction("claim")}
              >
                <Coins size={15} aria-hidden="true" /> {uiText("Coletar")}
              </button>
            )}
          </div>
          <div className="position-fee-tokens">
            {hidden ? (
              "••••••"
            ) : p.feesOwnedByWallet === false ? (
              uiText("Outro beneficiário")
            ) : (
              <>
                <TokenAmount token={p.pool.x}>
                  {number(Number(p.feeX))} {p.pool.x.symbol}
                </TokenAmount>
                <span className="position-token-separator">+</span>
                <TokenAmount token={p.pool.y}>
                  {number(Number(p.feeY))} {p.pool.y.symbol}
                </TokenAmount>
              </>
            )}
          </div>
        </div>
      </div>
      {even && (
        <p
          className="position-breakeven-line"
          title={uiText(BREAK_EVEN_NOTE)}
          data-testid="breakeven-line"
        >
          <span>
            {uiText(
              // A SOL pool has two results, each with its own break-even.
              dollarPool
                ? "Empate, com as taxas:"
                : `Empate em ${dollar ? "dólar" : "SOL"}, com as taxas:`,
            )}
          </span>{" "}
          {uiText(even.text)}
        </p>
      )}
      {settling && (
        <p className="position-pnl-note" role="status" data-testid="settling">
          {uiText("Operação concluída · lendo os valores novos…")}
        </p>
      )}
      {p.feesOwnedByWallet === false && (
        <p className="position-pnl-note">
          {uiText("Taxas do beneficiário")} {p.feeOwner?.slice(0, 6)}…
        </p>
      )}
      {dollarPool && p.quoteDepeg && (
        <p className="position-pnl-note amber-text" role="status">
          {uiText(depegWarning(p.quoteDepeg))}
        </p>
      )}
      {automations && (
        <div className="position-automation-row">
          <p
            className={`position-automation-line${automation.unprotected ? " is-off" : ""}${automation.warn ? " is-warn" : ""}`}
            role={automation.warn ? "status" : undefined}
          >
            {(automation.moving || rulesRead?.kind === "reading") && (
              <CircleNotch
                size={13}
                className="monitor-spinning"
                aria-hidden="true"
              />
            )}
            {uiText(automation.text)}
            {uiText(nextTriggerText)}
          </p>
          {helpText && (
            <button
              type="button"
              className="position-help"
              aria-expanded={helpOpen}
              aria-controls={helpId}
              aria-label={uiText("Como rebalanceia")}
              title={uiText("Como rebalanceia")}
              onClick={() => setHelpOpen(!helpOpen)}
            >
              ?
            </button>
          )}
        </div>
      )}
      {automations && helpText && (
        <p
          className="position-automation-help"
          id={helpId}
          hidden={!helpOpen}
          data-testid="automation-help"
        >
          {uiText(helpText)}
        </p>
      )}
      <div
        className="segmented position-card-tabs"
        role="tablist"
        aria-label={uiText(`Abas da posição ${p.pool.name}`)}
      >
        {tabs.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            id={`${tabId(item.id)}-tab`}
            aria-selected={tab === item.id}
            aria-controls={tabId(item.id)}
            className={`${tab === item.id ? "active" : ""}${item.id === "automations" && automation.attention ? " is-attention" : ""}`}
            onClick={() => setTabChoice(item.id)}
          >
            {uiText(item.label)}
            {item.id === "automations" && automation.attention && (
              <span
                className="position-tab-flag"
                title={uiText("Uma automação pede atenção")}
              >
                {" "}
                !
              </span>
            )}
          </button>
        ))}
      </div>
      <div
        className="position-card-overview"
        id={tabId("overview")}
        role="tabpanel"
        aria-labelledby={`${tabId("overview")}-tab`}
        hidden={tab !== "overview"}
      >
        <PanelBlock what="o gráfico da faixa" resetKey={dataKey}>
          <section
            ref={binsBox}
            className="position-liquidity-details"
            aria-label={uiText("Liquidez e faixa")}
          >
            <PositionRangeHeading
              position={p}
              metrics={m}
              marketCap={marketCap}
              capAge={
                marketCap && marketCapAt !== undefined
                  ? `${marketCap.scale === "usd" ? "Preço" : "MC"} de ${clockText(marketCapAt, now)}`
                  : undefined
              }
              hidden={hidden}
            />
            <BinLiquidityChart
              position={p}
              bars={bars}
              marker={gauge.marker}
              outside={outside}
              priceSide={outside ? gauge.side : undefined}
              state={state}
              hidden={hidden}
              compositionClass={compositionClass}
              marketCap={marketCap}
              triggers={binsSettling ? undefined : triggers}
              opening={openingShown}
              breakEven={
                even?.bin === undefined || !even.level
                  ? undefined
                  : {
                      bin: even.bin,
                      level: even.level,
                      title: `Empate com as taxas: ${even.text}`,
                    }
              }
              dual={binsSettling ? undefined : dualMarks}
              pool={poolBins}
            />
            {binsSettling && (triggers || dualMarks) && (
              <p
                className="position-trigger-note"
                role="status"
                data-testid="bins-settling-note"
              >
                {uiText("Rebalanceamento concluído · atualizando bins…")}
              </p>
            )}
          </section>
        </PanelBlock>
        <PanelBlock what="o gráfico de preço" resetKey={dataKey}>
          <PositionPriceChart
            position={p}
            marketCap={tokenValue}
            inPair={inPair}
            levels={chartLevels}
            openedAt={opening?.at ?? p.openedAt}
            openedPrice={openingShown?.poolPrice}
            rebalances={rebalances}
            averageCost={hidden ? undefined : averageCostOf(gridRule, p.pool)}
            breakEvenPrice={even?.poolPrice}
          />
        </PanelBlock>
        {outcome && (
          <PanelBlock what="o resultado por preço" resetKey={dataKey}>
            <PositionOutcomeCurve
              outcome={outcome}
              judged={judged}
              pool={p.pool}
              marketCap={marketCap}
              exit={isExitActive(exitRule) ? exitRule?.config : undefined}
              hidden={hidden}
            />
          </PanelBlock>
        )}
      </div>
      {automationsTab && (
        /* Hidden, never unmounted: an edit in progress stays. One row per
             automation, each with its own state and its own Salvar. */
        <section
          className="position-automations-body"
          id={automationsId}
          role="tabpanel"
          aria-labelledby={`${automationsId}-tab`}
          aria-label={uiText("Automações")}
          hidden={tab !== "automations"}
        >
          {rulesMissing && (
            <p className="muted" role="status">
              {rulesRead?.kind === "reading"
                ? uiText("Lendo as automações desta posição…")
                : uiText(
                    "Não consegui ler as automações desta posição: pode haver uma ligada. Leio de novo a cada 5 s.",
                  )}
            </p>
          )}
          {/* The TP/SL apart from the other automations: one that fails
                never hides the protection. */}
          {exitShown && (
            <PanelBlock what="o TP/SL" resetKey={automationKey}>
              {uiText(exitControl)}
            </PanelBlock>
          )}
          <PanelBlock what="as automações" resetKey={automationKey}>
            <div className="position-automation-settings">
              {dualControl ? (
                uiText(dualControl)
              ) : autoGridControl ? (
                uiText(autoGridControl)
              ) : !followShown ? null : followRule ? (
                <RangeFollowControl
                  position={p}
                  rule={followRule}
                  busy={!!followBusy}
                  onChange={onFollow}
                />
              ) : p.pool.y.mint === SOL ? (
                <details className="position-automation-options">
                  <summary>
                    {uiText("Acompanhar faixa")}{" "}
                    <span className="automation-state">
                      {followBlockedReason(p)
                        ? uiText("Indisponível")
                        : uiText("Desligado")}
                    </span>
                  </summary>
                  <RangeFollowControl
                    position={p}
                    busy={!!followBusy}
                    onChange={onFollow}
                  />
                </details>
              ) : null}
              {activationShown && uiText(autoGridActivation)}
              {feesShown && uiText(feesInRangeControl)}
            </div>
          </PanelBlock>
        </section>
      )}
      <div
        className="position-card-details"
        id={detailsId}
        role="tabpanel"
        aria-labelledby={`${detailsId}-tab`}
        aria-label={uiText("Detalhes")}
        hidden={tab !== "details"}
      >
        <PanelBlock what="os detalhes" resetKey={dataKey}>
          {entryControl && !readOnly && (
            <PanelBlock what="a Entrada" resetKey={dataKey}>
              {uiText(entryControl)}
            </PanelBlock>
          )}
          <section
            className="position-details"
            aria-label={uiText("Composição e cálculo do PnL")}
          >
            <h4>{uiText("Composição e cálculo do PnL")}</h4>
            <p>
              {hidden ? (
                "••••••"
              ) : (
                <>
                  <TokenAmount token={p.pool.x}>
                    {number(Number(p.amountX))} {p.pool.x.symbol}
                  </TokenAmount>
                  {" + "}
                  <TokenAmount token={p.pool.y}>
                    {number(Number(p.amountY))} {p.pool.y.symbol}
                  </TokenAmount>
                </>
              )}
            </p>
            {split && (
              <p>
                {uiText("Divisão pelo preço da pool:")}{" "}
                {uiText(
                  veil(
                    split
                      .map(
                        (side) => `${side.text} ${p.pool[side.token].symbol}`,
                      )
                      .join(" · "),
                  ),
                )}
                .
              </p>
            )}
            <p className="position-bin-count">
              {uiText("Bins")} {uiText(p.minBin)} {uiText("a")}{" "}
              {uiText(p.maxBin)} · {uiText(rangeWidth)}{" "}
              {rangeWidth === 1 ? uiText("bin") : uiText("bins")}{" "}
              {uiText("· faixa")}{" "}
              {uiText(
                depthLabel(rangeDepthPercent(rangeWidth, p.pool.binStep)),
              )}{" "}
              {uiText("· bin step")} {p.pool.binStep} {uiText("· bin ativo")}{" "}
              {uiText(p.activeId)}
              {feesIn && ` · ${uiText(`taxa só em ${feesIn.symbol}`)}`}
            </p>
            <p>
              {uiText("Participação no bin ativo:")}{" "}
              {uiText(
                veil(
                  m.activeShare === undefined
                    ? "—"
                    : `${number(m.activeShare)}%`,
                ),
              )}
              .
            </p>
            {capitalLine.length > 0 && (
              <p
                className="position-capital-parts"
                title={
                  capital
                    ? uiText(capitalTitle(capital, dollar, hidden))
                    : undefined
                }
              >
                <span>{uiText("Valor agora, além das taxas a coletar:")}</span>
                {capitalLine.map((part) => (
                  <span key={part.key}>
                    {uiText(part.label)}{" "}
                    <span className="position-capital-value">
                      {uiText(veil(part.value))}
                    </span>
                  </span>
                ))}
              </p>
            )}
          </section>
          <PositionPerformance
            position={dollarPool ? p : counted}
            currency={dollarPool ? "usd" : currency}
            hidden={hidden}
          />
          <div className="position-details">
            <PnlAccounting
              accounting={p.accounting}
              hidden={hidden}
              symbols={[p.pool.x.symbol, p.pool.y.symbol]}
              dollar={dollar || dollarPool}
            />
          </div>
          <footer className="position-card-foot">
            <span>
              {p.strategy
                ? uiText(
                    `${strategyLabels[p.strategy]}${p.reshapeMode === "blocks" ? " por blocos" : ""}`,
                  )
                : uiText(
                    owner ? "Só leitura" : "Posição importada da carteira",
                  )}
              {owner && p.strategy ? uiText(" · só leitura") : ""}
              {updatedAt
                ? uiText(
                    ` · Dados ${new Date(updatedAt).toLocaleTimeString(uiLocale())}`,
                  )
                : ""}
            </span>
            <PoolTokenActions
              pool={p.pool}
              network={network}
              poolAddress={p.pool.address}
            />
          </footer>
        </PanelBlock>
      </div>
      {/* Phone: how much of the card shows before its actions stick to the
          foot of the screen (position.css). */}
      <div className="position-actions-room" aria-hidden="true" />
      <div className="position-card-actions">
        {readOnly ? (
          uiText(utility)
        ) : (
          <PositionActions
            dollar={dollarPool}
            sell={sell}
            onAction={onAction}
            onZapOut={autoGridControl || sellHidden ? undefined : onZapOut}
            onClaimSell={
              autoGridControl || sellHidden ? undefined : onClaimSell
            }
            onNextFloor={
              dollarPool || autoGridControl || dualControl
                ? undefined
                : onNextFloor
            }
            onFastReshape={
              autoGridControl || dollarPool || dualControl
                ? undefined
                : onFastReshape
            }
            onConfigureFastReshape={onConfigureFastReshape}
            fastReshapeLabel={fastReshapeLabel}
            fastReshapeDisabled={fastReshapeDisabled}
            canClaim={canClaim}
            {...(dualControl ? { bandLocked: true } : {})}
            canReshape={
              !autoGridControl &&
              (Number(p.amountX) > 0 || Number(p.amountY) > 0)
            }
            canMoveRange={
              !autoGridControl &&
              p.pool.y.mint === SOL &&
              Number(p.amountX) === 0 &&
              Number(p.amountY) > 0 &&
              // Accrued fees/rewards no longer block a manual move: they are
              // claimed to the wallet in the same transaction.
              p.activeId > p.maxBin + 1
            }
            autoGrid={!!autoGridControl}
            name={p.pool.name}
            utility={utility}
          />
        )}
      </div>
    </article>
  );
}

type BinComposition = "x" | "y" | "mixed" | "unknown";

/** How often the card reads the pool's liquidity per bin again. */
const CARD_POOL_BINS_MS = 15 * 60_000;
export type CardTab = "overview" | "automations" | "details";
/** The card's tabs, in order: Automações only where the card has any to
 * offer (never on a watched wallet or an external one). */
export const cardTabs = (automations: boolean) =>
  [
    { id: "overview", label: "Visão geral" },
    ...(automations ? [{ id: "automations", label: "Automações" }] : []),
    { id: "details", label: "Detalhes" },
  ] as { id: CardTab; label: string }[];
/** The colour class of a bar by what it holds: SOL (or, in a pool with no
 * SOL, its Y token) violet, the token sky, both split. */
export function binClass(
  pool: Pick<Position["pool"], "x" | "y">,
  composition: BinComposition,
) {
  return composition === "x" || composition === "y"
    ? pool[composition].mint === SOL ||
      (pool.x.mint !== SOL && pool.y.mint !== SOL && composition === "y")
      ? "bin-sol"
      : "bin-token"
    : `bin-${composition}`;
}

/** The title of the card's chart ("Faixa"): the range's width and bins, how
 * much of it the price already went through and the MC | USD | SOL switch when the
 * token has a market cap; under it the range itself as a bar, its floor and
 * its top at the ends in the card's scale (market cap or US$ price when
 * known, else the token's price), each with its distance from the price now.
 * All in the token's direction (an inverted pool reads against its bins). */
export function PositionRangeHeading({
  position: p,
  metrics: m,
  marketCap,
  capAge,
  hidden = false,
}: {
  position: Position;
  metrics: ReturnType<typeof positionMetrics>;
  marketCap?: PoolMarketCap;
  /** "MC de 14:02": the cap is old and nobody answered since. */
  capAge?: string;
  hidden?: boolean;
}) {
  const outside = !p.inRange;
  const gauge = tokenGauge(p, m);
  const priceRange = positionPriceRange(p);
  const capLow = marketCap?.at(gauge.lowEdge);
  const capHigh = marketCap?.at(gauge.highEdge);
  const capped =
    marketCap && capLow !== undefined && capHigh !== undefined
      ? marketCap.scale
      : undefined;
  const ends = capped
    ? [
        valueScaleText(Math.min(capLow!, capHigh!), capped),
        valueScaleText(Math.max(capLow!, capHigh!), capped),
      ]
    : priceRange && priceRangeEdges(priceRange);
  const unit =
    capped === "mc"
      ? "MC"
      : !capped && priceRange && priceRange.kind !== "usd"
        ? priceRange.unit
        : undefined;
  const about = [
    priceRange && formatRangeWidth(p, priceRange),
    `bin ativo ${p.activeId}`.replace("-", "−"),
  ].filter(Boolean);
  // The pool's tokens in the token's direction: what is above the price is
  // in the token, what is below it in SOL or USDC.
  const [token, quote] = tokenIsInverted(p.pool)
    ? (["y", "x"] as const)
    : (["x", "y"] as const);
  const used = 100 - gauge.marker;
  const usedText = `${formatNumber(used, { maximumFractionDigits: 0 })}%`;
  const [floorBin, topBin] = tokenIsInverted(p.pool)
    ? [p.maxBin, p.minBin]
    : [p.minBin, p.maxBin];
  // One token only (out of the range): "tudo em ZEC · 6.09 ZEC".
  const held =
    Number(p.amountX) > 0 && !(Number(p.amountY) > 0)
      ? "x"
      : Number(p.amountY) > 0 && !(Number(p.amountX) > 0)
        ? "y"
        : undefined;
  const end = (name: string, text: string, away?: number, bin?: number) => (
    <span title={uiText(`${name} da faixa: bin ${bin}`)}>
      {uiText(name)} <b>{text}</b>
      {unit && ` ${unit}`}
      {away !== undefined && <small>{signedPercent(away)}</small>}
    </span>
  );
  return (
    <>
      <div className="position-liquidity-heading">
        <h4>{uiText("Faixa")}</h4>
        <span
          className="position-range-text"
          title={uiText(priceRangeTitle(p, priceRange))}
        >
          {uiText(about.join(" · "))}
        </span>
        <span className="position-range-side">
          {outside && held ? (
            <>
              <i className={binClass(p.pool, held)} aria-hidden="true" />
              {uiText("tudo em")} {p.pool[held].symbol}
              {!hidden &&
                ` · ${number(Number(held === "x" ? p.amountX : p.amountY))} ${p.pool[held].symbol}`}
            </>
          ) : !outside ? (
            <span
              title={uiText(
                `Quanto da faixa ficou acima do preço, contando do teto: esses bins estão em ${p.pool[token].symbol}, os de baixo em ${p.pool[quote].symbol}.`,
              )}
            >
              <b>{usedText}</b> {uiText("usada")}
            </span>
          ) : null}
        </span>
        {capAge && (
          <span
            className="data-age is-stuck"
            role="status"
            title={uiText(
              "O valor em dólar do token não é lido desde então: a faixa em MC pode ter mudado.",
            )}
          >
            {uiText(capAge)}
          </span>
        )}
        {marketCapToken(p.pool) && !pricedInDollars(p.pool) && (
          <ValueScaleSwitch pool={p.pool} />
        )}
      </div>
      {ends && (
        <div className="position-range-gauge">
          <div className="range-gauge-ends">
            {end(
              "Mín.",
              ends[0],
              gauge.toLower === undefined ? undefined : -gauge.toLower,
              floorBin,
            )}
            {end("Máx.", ends[1], gauge.toUpper, topBin)}
          </div>
          <div
            className="range-gauge-track"
            role="img"
            aria-label={uiText(
              outside
                ? `Preço ${gauge.side === "below" ? "abaixo" : "acima"} da faixa`
                : `Preço dentro da faixa, ${usedText} dela usada`,
            )}
          >
            <span
              className={binClass(p.pool, quote)}
              style={{ width: `${gauge.marker}%` }}
            />
            <span className={`${binClass(p.pool, token)} is-used`} />
            <i style={{ left: `${gauge.marker}%` }} aria-hidden="true" />
          </div>
        </div>
      )}
    </>
  );
}

/** What a card draws from a position's read: a new value tries a part
 * that failed to draw again (panel-error-boundary.tsx). */
export const cardDataKey = (position: Position, updatedAt?: string) =>
  [
    updatedAt ?? "",
    position.activeId,
    position.minBin,
    position.maxBin,
    position.amountX,
    position.amountY,
    position.feeX,
    position.feeY,
    position.pool.price,
  ].join(":");

/** A position card in its own boundary (same props): one that fails to draw
 * stays a card with its name, address and a retry, and the other cards, with
 * their exit controls, keep working. */
export function GuardedPositionCard(
  props: ComponentProps<typeof PositionCard>,
) {
  return (
    <PanelErrorBoundary
      what="esta posição"
      name={
        props.position.outside
          ? `${props.position.pool.name} · ${props.position.outside.label}`
          : props.position.pool.name
      }
      address={props.position.address}
      resetKey={cardDataKey(props.position, props.updatedAt)}
    >
      <PositionCard {...props} />
    </PanelErrorBoundary>
  );
}
