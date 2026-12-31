"use client";
import { depositSides, type OpeningRangeMode } from "@/lib/headroom";
import { uiText } from "@/lib/i18n";
import { countOf } from "@/lib/plural";
import { Check, ArrowsLeftRight } from "@phosphor-icons/react";
import {
  AutoGridOpening,
  autoGridSummary,
  autoGridWarnings,
} from "../auto-grid-opening";
import { leaveForSwap } from "../swap-return";
import {
  ExitTriggerFields,
  exitDraftSummary,
  priorityPlaceholder,
} from "../position-exit-control";
import { defaultExitTriggerLimits } from "@/lib/position-exit-policy";
import { FollowLimitsFields } from "../follow-limits-fields";
import { OpeningRangeFields } from "../opening-range-fields";
import {
  GRID_TAB,
  OpeningOption,
  OpeningTabs,
  RANGE_TAB,
  openingFollowText,
  openingRangeText,
} from "../opening-option";
import { DollarCapital } from "../usd-opening";
import { MaxButton } from "../max-button";
import { maxSolAmount, maxSolTitle, maxTokenAmount } from "../max-amount";
import { DOLLAR_ADD_VAULT, DOLLAR_OPEN_VAULT } from "../usdc-ui";
import { PoolWarnings } from "../pool-warnings";
import { OpeningChecks } from "../opening-checks";
import { formatNumber } from "@/lib/display-format";
import { Distribution } from "../terminal-presentation";
import { TransferHookRiskNotice } from "../transfer-hook-risk";
import {
  OPENING_TOLERANCE_BINS,
  toleranceLabel,
} from "@/lib/opening-tolerance";
import { TokenLabel, CurrencyMark } from "../token-avatar";
import { SOL, USDC } from "@/lib/tokens";
import { gridSolSide } from "@/lib/grid-mirror";
import {
  saveOpenStrategy,
  strategies,
  strategyLabels,
  strategyDescriptions,
} from "@/lib/strategies";
import type { Strategy } from "@/lib/types";
import { number } from "./terminal-helpers";
import type { DollarAdd, DollarOpening, UsdcWorldLite } from "../usdc-ui";
import type { AutoGridSettings } from "@/lib/auto-grid-policy";
import type {
  Action,
  FollowLimits,
  Operation,
  Pool,
  Position,
} from "@/lib/types";
import type { OpeningTolerance } from "@/lib/opening-tolerance";
import type { GridOpeningFields, GridToggle } from "../auto-grid-toggle";
import type { ExitTriggerDraft } from "../position-exit-control";
import { createExitTriggerDraft } from "../position-exit-control";
import { SavedStrategiesPicker } from "../saved-strategies-picker";
import { OpeningSummary } from "../opening-summary";
import { OpeningOutcome } from "../opening-outcome";
import { simOfOpening, simulatorHref } from "@/lib/opening-bridge";
import type { SavedExit } from "@/lib/saved-strategies";
import type { SimStrategy } from "@/lib/simulator";
import { tokenIsInverted } from "@/lib/token-side";
import type { Dispatch, RefObject, SetStateAction } from "react";
import type { MovePlan } from "../move-reopen";
import type { SwapReturn } from "../swap-return";
import type { DepositFields } from "./terminal-helpers";

/** The deposit screen of an opening or an add: capital, distribution, range,
 * TP/SL, follower and Auto Grid. */
export function WizardDepositStep({
  addJudged,
  amountX,
  amountY,
  autoGrid,
  busy,
  config,
  currentOp,
  defaultRangePercent,
  depositTolerance,
  dollarAddFlow,
  dollarFlow,
  dollarPlain,
  dollarSolUsd,
  dualActive,
  applyStrategy,
  editOpeningFields,
  exitDraft,
  exitDraftWarnings,
  followLimits,
  followRange,
  followWarnings,
  gridState,
  hidden,
  hookAcknowledged,
  hookSymbols,
  lower,
  maxToleranceBins,
  newExitFeeLamports,
  opening,
  openingRangeProblem,
  openingTab,
  parallelOpening,
  priority,
  range,
  rangeMode,
  rangeNotice,
  selected,
  readPriceNow,
  selectedPosition,
  setAfterAction,
  setAmountX,
  setAmountY,
  setAutoGrid,
  setExitDraft,
  setFollowLimits,
  setFollowRange,
  setHookDialog,
  setMovePlan,
  setOpeningTab,
  setParallelOpening,
  setStep,
  setStrategy,
  setSwapReturn,
  setTokenX,
  setTokenY,
  setWizard,
  signingMode,
  slippage,
  step,
  strategy,
  upper,
  tokenBalances,
  usdcBalance,
  usdcWorld,
  walletSol,
  wizard,
}: {
  addJudged: DollarAdd | undefined;
  amountX: string;
  amountY: string;
  autoGrid: AutoGridSettings | null;
  busy: boolean;
  config: {
    network: string;
    maxInitialBins: number;
    jupiterConfigured: boolean;
    rpcConfigured: boolean;
    storage: string;
  };
  currentOp: Operation | null;
  defaultRangePercent: number;
  depositTolerance: (binStep: number) => OpeningTolerance;
  dollarAddFlow: boolean;
  dollarFlow: boolean;
  /** A dollar pool with Auto Grid off: a plain position with both tokens
   * (no swap, no TP/SL or follower at the opening). */
  dollarPlain: boolean;
  dollarSolUsd: number | undefined;
  dualActive: boolean;
  /** A strategy in the owner's terms into the fields (use-opening-wizard);
   * returns what could not be carried. */
  applyStrategy: (pool: Pool, strategy: SimStrategy) => string[];
  editOpeningFields: (
    edit: Partial<
      Pick<
        GridOpeningFields<unknown>,
        "strategy" | "rangeMode" | "lower" | "upper"
      >
    >,
  ) => void;
  exitDraft: ExitTriggerDraft;
  exitDraftWarnings: string[];
  followLimits: FollowLimits;
  followRange: boolean;
  followWarnings: string[];
  gridState: RefObject<GridToggle<ExitTriggerDraft> | null>;
  hidden: boolean;
  hookAcknowledged: boolean;
  hookSymbols: string[];
  lower: number;
  maxToleranceBins: number;
  newExitFeeLamports: number | undefined;
  opening: DollarOpening;
  openingRangeProblem: string | undefined;
  openingTab: string | undefined;
  parallelOpening: boolean;
  priority: number;
  range: {
    minBin: number;
    maxBin: number;
    minPrice: number;
    maxPrice: number;
  } | null;
  rangeMode: OpeningRangeMode;
  rangeNotice: string;
  selected: Pool | null;
  selectedPosition: Position | null;
  setAfterAction: Dispatch<SetStateAction<"reposition" | "sell" | null>>;
  setAmountX: Dispatch<SetStateAction<string>>;
  setAmountY: Dispatch<SetStateAction<string>>;
  setAutoGrid: (
    value: AutoGridSettings | null,
    options?: { linked?: boolean | undefined },
  ) => void;
  setExitDraft: Dispatch<SetStateAction<ExitTriggerDraft>>;
  setFollowLimits: Dispatch<SetStateAction<FollowLimits>>;
  setFollowRange: Dispatch<SetStateAction<boolean>>;
  /** Reads the pool again, keeping every field (use-opening-wizard.ts). */
  readPriceNow: () => Promise<void>;
  setHookDialog: Dispatch<SetStateAction<boolean>>;
  setMovePlan: Dispatch<SetStateAction<MovePlan | null>>;
  setOpeningTab: Dispatch<SetStateAction<string | undefined>>;
  setParallelOpening: Dispatch<SetStateAction<boolean>>;
  setStep: Dispatch<SetStateAction<number>>;
  setStrategy: Dispatch<SetStateAction<Strategy>>;
  setSwapReturn: Dispatch<SetStateAction<SwapReturn<DepositFields> | null>>;
  setTokenX: Dispatch<SetStateAction<string>>;
  setTokenY: Dispatch<SetStateAction<string>>;
  setWizard: Dispatch<SetStateAction<Action | null>>;
  signingMode: "vault" | "external";
  slippage: number;
  step: number;
  strategy: Strategy;
  upper: number;
  /** The wallet's balances of the pool's tokens other than SOL (undefined
   * while reading; null for one that could not be read). */
  tokenBalances: Record<string, number | null> | undefined;
  usdcBalance: number | null | undefined;
  usdcWorld: UsdcWorldLite;
  walletSol: number | undefined;
  wizard: Action | null;
}) {
  // "Acompanhar faixa" and the TP/SL of the opening, where they are offered
  // (the same conditions as their tabs below).
  const followApplies =
    signingMode === "vault" &&
    rangeMode === "bid" &&
    !autoGrid &&
    selected?.y.mint === SOL;
  const exitApplies = signingMode === "vault" && !autoGrid && !dollarPlain;
  // The amounts this range takes: with one token alone the other field is off.
  const typed = depositSides(rangeMode, selected);
  return (
    <>
      {!currentOp &&
        ((wizard === "open" && step === 3) || wizard === "add") &&
        !dualActive && (
          <>
            <div className="wizard-capital-heading">
              <h3>{uiText("Quanto deseja depositar?")}</h3>
              {!dollarFlow && !dollarPlain && !dollarAddFlow && (
                <button
                  className="text-button wizard-swap"
                  onClick={() => {
                    setSwapReturn(
                      leaveForSwap(wizard, selected, selectedPosition, step, {
                        grid: gridState.current!,
                        upper,
                        followLimits,
                        amountY,
                      }),
                    );
                    setAfterAction(null);
                    setMovePlan(null);
                    setWizard("swap");
                    setStep(0);
                    setTokenX(SOL);
                    setTokenY(
                      selected?.x.mint === SOL
                        ? selected?.y.mint || USDC
                        : selected?.x.mint || USDC,
                    );
                    setAmountX("");
                  }}
                >
                  {uiText("Trocar tokens antes do depósito")}{" "}
                  <ArrowsLeftRight size={16} />
                </button>
              )}
            </div>
            {/* The pair is right above, in the opening. */}
            {wizard === "add" && (
              <p>
                {selected?.name} {uiText("· faixa existente")}
              </p>
            )}
            <PoolWarnings address={selected?.address} />
            <TransferHookRiskNotice
              symbols={hookSymbols}
              acknowledged={hookAcknowledged}
              onRead={() => setHookDialog(true)}
            />
            <OpeningChecks address={selected?.address} />
            {wizard === "add" && (
              <label className="field-label">
                {uiText("Distribuição deste aporte")}
                <select
                  value={strategy}
                  onChange={(e) => setStrategy(e.target.value as Strategy)}
                >
                  {strategies.map((s) => (
                    <option key={s} value={s}>
                      {uiText(strategyLabels[s])}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {dollarFlow || dollarAddFlow ? (
              <DollarCapital
                amount={amountY}
                onAmount={setAmountY}
                mode={dollarAddFlow ? "add" : "open"}
                maxUsd={
                  addJudged?.kind === "ready"
                    ? addJudged.maxOpenUsd
                    : usdcWorld.maxOpenUsd
                }
                balance={usdcBalance ?? undefined}
                walletSol={walletSol}
                solUsd={dollarSolUsd}
                disabled={busy}
                hidden={hidden}
              />
            ) : (
              <div className="form-grid">
                <label className="field-label">
                  {selected && <TokenLabel token={selected.x} />}
                  <span className="amount-max">
                    <input
                      autoFocus
                      type="text"
                      inputMode="decimal"
                      autoComplete="off"
                      placeholder="0.00"
                      disabled={wizard === "open" && !typed.x}
                      value={amountX}
                      onChange={(e) => setAmountX(e.target.value)}
                    />
                    {selected &&
                      (selected.x.mint === SOL ? (
                        <MaxButton
                          max={maxSolAmount(
                            walletSol,
                            wizard === "add" ? "add" : "open",
                            range,
                            maxToleranceBins,
                          )}
                          value={amountX}
                          onChange={setAmountX}
                          disabled={busy || (wizard === "open" && !typed.x)}
                          hidden={hidden}
                          half={selected.x.decimals}
                          title={uiText(
                            maxSolTitle(
                              wizard === "add" ? "add" : "open",
                              range,
                              maxToleranceBins,
                            ),
                          )}
                        />
                      ) : (
                        <MaxButton
                          max={maxTokenAmount(
                            tokenBalances?.[selected.x.mint],
                            selected.x.decimals,
                          )}
                          value={amountX}
                          onChange={setAmountX}
                          disabled={busy || (wizard === "open" && !typed.x)}
                          hidden={hidden}
                          half={selected.x.decimals}
                          title={uiText(
                            `Todo o saldo de ${selected.x.symbol} da carteira`,
                          )}
                        />
                      ))}
                  </span>
                  {selected && (
                    <BalanceLine
                      amount={
                        selected.x.mint === SOL
                          ? walletSol
                          : tokenBalances?.[selected.x.mint]
                      }
                      symbol={selected.x.symbol}
                      hidden={hidden}
                    />
                  )}
                </label>
                <label className="field-label">
                  {selected && <TokenLabel token={selected.y} />}
                  <span className="amount-max">
                    <input
                      type="text"
                      inputMode="decimal"
                      autoComplete="off"
                      placeholder="0.00"
                      autoFocus={wizard === "open" && !typed.x}
                      disabled={wizard === "open" && !typed.y}
                      value={amountY}
                      onChange={(e) => setAmountY(e.target.value)}
                    />
                    {selected &&
                      (selected.y.mint === SOL ? (
                        <MaxButton
                          max={maxSolAmount(
                            walletSol,
                            wizard === "add" ? "add" : "open",
                            range,
                            maxToleranceBins,
                          )}
                          value={amountY}
                          onChange={setAmountY}
                          disabled={busy || (wizard === "open" && !typed.y)}
                          hidden={hidden}
                          half={selected.y.decimals}
                          title={uiText(
                            maxSolTitle(
                              wizard === "add" ? "add" : "open",
                              range,
                              maxToleranceBins,
                            ),
                          )}
                        />
                      ) : (
                        <MaxButton
                          max={maxTokenAmount(
                            tokenBalances?.[selected.y.mint],
                            selected.y.decimals,
                          )}
                          value={amountY}
                          onChange={setAmountY}
                          disabled={busy || (wizard === "open" && !typed.y)}
                          hidden={hidden}
                          half={selected.y.decimals}
                          title={uiText(
                            `Todo o saldo de ${selected.y.symbol} da carteira`,
                          )}
                        />
                      ))}
                  </span>
                  {selected && (
                    <BalanceLine
                      amount={
                        selected.y.mint === SOL
                          ? walletSol
                          : tokenBalances?.[selected.y.mint]
                      }
                      symbol={selected.y.symbol}
                      hidden={hidden}
                    />
                  )}
                </label>
              </div>
            )}
            {wizard === "open" && !dollarFlow && selected && (
              <SavedStrategiesPicker
                disabled={busy || !!autoGrid}
                current={() =>
                  autoGrid
                    ? "Desligue o Auto Grid: a estratégia salva é a da posição comum."
                    : rangeMode === "room"
                      ? "A estratégia salva ainda não guarda um token só com faixa dos dois lados."
                      : {
                          strategy: simOfOpening(
                            { rangeMode, lower, upper, strategy, followRange },
                            tokenIsInverted(selected),
                            followApplies,
                          ),
                          ...(exitApplies
                            ? { exit: exitDraft as unknown as SavedExit }
                            : {}),
                        }
                }
                describe={(entry) =>
                  `${strategyLabels[entry.strategy.shape]} · ${entry.strategy.side === "both" ? "os dois tokens" : entry.strategy.side === "quote" ? "só SOL/USD abaixo" : "só o token acima"}`
                }
                onPick={(entry) => {
                  const notes = applyStrategy(selected, entry.strategy);
                  if (entry.exit && exitApplies)
                    setExitDraft({
                      ...createExitTriggerDraft(),
                      ...(entry.exit as Partial<ExitTriggerDraft>),
                      // Confirmed for the cost of another pool: this one's
                      // warning asks again.
                      stopBelowCostConfirmed: false,
                    });
                  return notes.length ? `Atenção: ${notes.join("; ")}.` : "";
                }}
              />
            )}
            {wizard === "open" && !dollarFlow && (
              <OpeningTabs
                active={openingTab ?? (autoGrid ? GRID_TAB : RANGE_TAB)}
                onSelect={setOpeningTab}
              >
                <OpeningOption
                  title={uiText(RANGE_TAB)}
                  state={openingRangeText(
                    { rangeMode, lower, upper },
                    range ? range.maxBin - range.minBin + 1 : undefined,
                  )}
                  warnings={openingRangeProblem ? [openingRangeProblem] : []}
                >
                  <OpeningRangeFields
                    pool={selected}
                    strategy={strategy}
                    rangeMode={rangeMode}
                    lower={lower}
                    upper={upper}
                    range={range}
                    maxBins={config.maxInitialBins}
                    // The openings the engine puts at the price of the
                    // moment (Acompanhar, Auto Grid) need no newer one here.
                    onReadPrice={
                      autoGrid || (followApplies && followRange)
                        ? undefined
                        : readPriceNow
                    }
                    fallback={defaultRangePercent}
                    notice={rangeNotice}
                    onMode={(value) => {
                      editOpeningFields({ rangeMode: value });
                      const takes = depositSides(value, selected);
                      if (!takes.x) setAmountX("0");
                      if (!takes.y) setAmountY("0");
                    }}
                    onLower={(n) => editOpeningFields({ lower: n })}
                    onUpper={(n) => editOpeningFields({ upper: n })}
                    onPreset={(n) => editOpeningFields({ lower: n, upper: n })}
                    onEdges={editOpeningFields}
                  />
                </OpeningOption>
                <OpeningOption
                  title={uiText("Distribuição")}
                  state={strategyLabels[strategy]}
                >
                  <div className="strategy-grid">
                    {strategies.map((s) => (
                      <button
                        key={s}
                        className={
                          strategy === s ? "strategy selected" : "strategy"
                        }
                        title={uiText(strategyDescriptions[s])}
                        onClick={() => {
                          editOpeningFields({ strategy: s });
                          // The next opening starts from it.
                          saveOpenStrategy(() => localStorage, s);
                        }}
                        aria-pressed={strategy === s}
                      >
                        <Distribution strategy={s} count={15} />
                        <strong>{uiText(strategyLabels[s])}</strong>
                        <small>{uiText(strategyDescriptions[s])}</small>
                        {strategy === s && (
                          <span className="selected-check">
                            <Check size={12} />
                          </span>
                        )}
                      </button>
                    ))}
                  </div>
                  {strategy === "bidask-spot" && (
                    <div className="notice">
                      {uiText(
                        "Metade de cada ativo em Spot e metade em Bid-Ask, na mesma posição.",
                      )}
                    </div>
                  )}
                </OpeningOption>
                {signingMode === "vault" && !autoGrid && !dollarPlain && (
                  <OpeningOption
                    title={uiText("TP/SL")}
                    state={exitDraftSummary(exitDraft, slippage)}
                    warnings={exitDraftWarnings}
                  >
                    <ExitTriggerFields
                      value={exitDraft}
                      onChange={setExitDraft}
                      disabled={busy}
                      cost={{ poolFeePercent: selected?.fee }}
                      priorityFeePlaceholder={priorityPlaceholder(
                        newExitFeeLamports ??
                          defaultExitTriggerLimits.priorityFeeLamports,
                      )}
                      limitDefaults={{
                        slippageBps: slippage,
                        priorityFeeLamports:
                          newExitFeeLamports ??
                          defaultExitTriggerLimits.priorityFeeLamports,
                      }}
                      slippagePlaceholder={`Padrão ${formatNumber(slippage / 100)}%`}
                    />
                  </OpeningOption>
                )}
                {signingMode === "vault" &&
                  rangeMode === "bid" &&
                  !autoGrid &&
                  selected?.y.mint === SOL && (
                    <OpeningOption
                      title={uiText("Acompanhar faixa")}
                      state={
                        followRange
                          ? openingFollowText(followLimits)
                          : "Desligado"
                      }
                      warnings={followRange ? followWarnings : []}
                    >
                      <label className="range-follow-opt-in">
                        <input
                          type="checkbox"
                          checked={followRange}
                          onChange={(e) => setFollowRange(e.target.checked)}
                        />
                        <span>
                          <strong>{uiText("Acompanhar faixa")}</strong>
                          <small>
                            {uiText(
                              "Autoriza mover a faixa automaticamente quando o preço subir 5% acima dela (largura e",
                            )}{" "}
                            {uiText(strategyLabels[strategy])}{" "}
                            {uiText(
                              "mantidos). Na faixa, farma e continua ao sair por cima.",
                            )}
                          </small>
                          <small>
                            {uiText(
                              "Cofre desbloqueado; cada movimento paga taxas de rede e contas de bins.",
                            )}
                          </small>
                        </span>
                      </label>
                      {followRange && (
                        <FollowLimitsFields
                          value={followLimits}
                          onChange={setFollowLimits}
                          width={
                            range ? range.maxBin - range.minBin + 1 : undefined
                          }
                        />
                      )}
                    </OpeningOption>
                  )}
                {!autoGrid &&
                  // One token alone always goes in independent packets.
                  rangeMode !== "room" &&
                  range &&
                  range.maxBin - range.minBin + 1 > 70 &&
                  range.maxBin - range.minBin + 1 <= 525 && (
                    <OpeningOption
                      title={uiText("Depósito paralelo")}
                      state={
                        parallelOpening
                          ? "Ligado · até 3 envios independentes"
                          : "Desligado"
                      }
                    >
                      <label className="range-follow-opt-in">
                        <input
                          type="checkbox"
                          checked={parallelOpening}
                          onChange={(e) => setParallelOpening(e.target.checked)}
                        />
                        <span>
                          <strong>{uiText("Depósito paralelo")}</strong>
                          <small>
                            {uiText(
                              "Até 3 envios independentes · 71–525 bins.",
                            )}
                          </small>
                        </span>
                      </label>
                    </OpeningOption>
                  )}
                {/* The last tab: on, it replaces the options above. */}
                {/* SOL-TOKEN too: the grid is mirrored there (grid-mirror.ts). */}
                {signingMode === "vault" &&
                  !!selected &&
                  (dollarPlain ||
                    selected.y.mint === SOL ||
                    gridSolSide({
                      mintX: selected.x.mint,
                      mintY: selected.y.mint,
                    }) === "x") && (
                    <OpeningOption
                      title={uiText(GRID_TAB)}
                      state={autoGridSummary(autoGrid)}
                      warnings={autoGridWarnings(autoGrid, selected.binStep)}
                    >
                      {/* Turned on, a dollar pool goes to the dollar
                          opening (USDC only, below the price). */}
                      <AutoGridOpening
                        value={autoGrid}
                        onChange={setAutoGrid}
                        binStep={selected.binStep}
                        disabled={busy}
                        priorityFeeLamports={priority}
                        {...(dollarPlain
                          ? {
                              quote: "USDC" as const,
                              strategies:
                                opening.kind === "ready"
                                  ? opening.strategies
                                  : undefined,
                            }
                          : {})}
                      />
                    </OpeningOption>
                  )}
              </OpeningTabs>
            )}
            {wizard === "open" && !dollarFlow && selected && (
              <OpeningOutcome
                pool={selected}
                range={range}
                rangeMode={rangeMode}
                strategy={strategy}
                amountX={amountX}
                amountY={amountY}
                exit={exitApplies ? exitDraft : undefined}
                hidden={hidden}
              />
            )}
            {wizard === "open" && !dollarFlow && selected && (
              <OpeningSummary
                pool={selected}
                bins={range ? range.maxBin - range.minBin + 1 : undefined}
                amountX={amountX}
                amountY={amountY}
                rangeMode={rangeMode}
                simulatorHref={
                  // The Simulador has no opening of one token with bins on
                  // both sides: it would run another strategy.
                  range && !autoGrid && rangeMode !== "room"
                    ? simulatorHref(
                        selected.address,
                        simOfOpening(
                          { rangeMode, lower, upper, strategy, followRange },
                          tokenIsInverted(selected),
                          followApplies,
                        ),
                      )
                    : undefined
                }
              />
            )}
            {/* The dollar opening has nothing else: always in view. */}
            {dollarFlow && signingMode === "vault" && (
              <AutoGridOpening
                value={autoGrid}
                onChange={setAutoGrid}
                binStep={selected!.binStep}
                disabled={busy}
                priorityFeeLamports={priority}
                quote="USDC"
                strategies={
                  opening.kind === "ready" ? opening.strategies : undefined
                }
              />
            )}
            {dollarAddFlow && signingMode !== "vault" && (
              <div className="notice" role="status">
                {uiText(DOLLAR_ADD_VAULT)}
              </div>
            )}
            {(dollarFlow || dollarPlain) && signingMode !== "vault" && (
              <div className="notice" role="status">
                {uiText(DOLLAR_OPEN_VAULT)}
              </div>
            )}

            {wizard !== "open" && (
              <div className="plan-note">
                <span>
                  {uiText("Tolerância de preço")}
                  <strong>
                    {selected
                      ? uiText(
                          toleranceLabel(
                            depositTolerance(selected.binStep).bps,
                            selected.binStep,
                            (bps) => `${formatNumber(bps / 100)}%`,
                          ),
                        )
                      : uiText(`${formatNumber(slippage / 100)}%`)}
                  </strong>
                </span>
                <span>
                  {uiText("Taxa de prioridade máx.")}
                  <strong>
                    <CurrencyMark currency="sol" /> {number(priority / 1e9, 6)}{" "}
                    {uiText("SOL")}
                  </strong>
                </span>
              </div>
            )}
            {selected && depositTolerance(selected.binStep).raised && (
              <small className="muted">
                {uiText(
                  `Sua tolerância de ${formatNumber(slippage / 100)}% daria ${countOf(depositTolerance(selected.binStep).chosenBins, "bin", "bins")} de tolerância neste bin step (${selected.binStep}): o depósito usa o mínimo de ${OPENING_TOLERANCE_BINS} bins. Mude em Sistema → Configurações.`,
                )}
              </small>
            )}
            {selected && depositTolerance(selected.binStep).short && (
              <small className="amber-text">
                {uiText("Menos de")} {uiText(OPENING_TOLERANCE_BINS)}{" "}
                {uiText(
                  "bins de tolerância: em pool volátil o depósito pode ser recusado (o preço anda antes de a transação chegar).",
                )}
              </small>
            )}
          </>
        )}
    </>
  );
}

/** "Saldo" under an amount: the wallet's balance of that side's token
 * (masked in the hidden mode). */
export function BalanceLine({
  amount,
  symbol,
  hidden,
}: {
  amount: number | null | undefined;
  symbol: string;
  hidden: boolean;
}) {
  return (
    <small className="amount-balance">
      {uiText("Saldo:")}{" "}
      {amount === undefined
        ? uiText("lendo…")
        : amount === null
          ? uiText("indisponível agora")
          : hidden
            ? "•••"
            : uiText(`${number(amount, 6)} ${symbol}`)}
    </small>
  );
}
