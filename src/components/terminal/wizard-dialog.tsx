"use client";
import type { OpeningRangeMode } from "@/lib/headroom";
import type { CommandAnswer } from "../use-command";
import { uiText } from "@/lib/i18n";
import type { SimStrategy } from "@/lib/simulator";
import { panelGridWording } from "../auto-grid-wording";
import { X, Check, Warning } from "@phosphor-icons/react";
import { GuardedBackdrop } from "../panel-error-boundary";
import { PoolTokenActions } from "../pool-token-actions";
import { dualResultTitle } from "@/lib/auto-grid-dual-result-view";
import { DollarRefusal } from "../usd-opening";
import { ExecutionFeedback } from "../execution-feedback";
import { TokenPair } from "../token-avatar";
import { operationErrorMessage } from "@/lib/operation-view";
import {
  actionNames,
  CLAIM_SALE_NAME,
  operationName,
} from "./terminal-helpers";
import { WizardPoolStep } from "./wizard-pool-step";
import { WizardDepositStep } from "./wizard-deposit-step";
import { WizardActionSteps } from "./wizard-action-steps";
import { WizardExecution } from "./wizard-execution";
import { WizardFooter } from "./wizard-footer";
import { SplitLadderChoice, SplitLadderOpening } from "../split-ladder-opening";
import { useEffect, useState } from "react";
import { splitLadderSolSide } from "@/lib/split-ladder-model";
import type { DollarAdd, DollarOpening, UsdcWorldLite } from "../usdc-ui";
import type { ReadState } from "@/lib/data-age";
import type { AutoGridSettings } from "@/lib/auto-grid-policy";
import type {
  Action,
  ExitTriggerConfig,
  FollowLimits,
  Operation,
  Pool,
  Position,
  PositionExitRule,
  Strategy,
  TxStep,
} from "@/lib/types";
import type {
  ExitTriggerCommand,
  ExitTriggerDraft,
} from "../position-exit-control";
import type { OpeningTolerance } from "@/lib/opening-tolerance";
import type { useAutoGridDual } from "../auto-grid-dual-poll";
import type { DualLinkPreset } from "@/lib/auto-grid-dual-link";
import type { DualForm } from "@/lib/auto-grid-dual-view";
import type { DualOpeningResult } from "@/lib/auto-grid-dual-result-view";
import type { GridOpeningFields, GridToggle } from "../auto-grid-toggle";
import type { ExecutionActivity } from "@/lib/execution-feedback";
import type { Dispatch, RefObject, SetStateAction } from "react";
import type { LastOpening } from "../last-opening";
import type { MovePlan } from "../move-reopen";
import type { RequoteMark } from "../exit-requote";
import type { DepositWizard, SwapReturn } from "../swap-return";
import type { DepositFields } from "./terminal-helpers";
import type { TerminalTab } from "@/lib/terminal-routes";
import type { ScannerFilterReason } from "@/lib/scanner-filters";

/** The operation wizard: its heading and steps, the screen of the current
 * step and its footer. */
export function WizardDialog({
  account,
  addJudged,
  afterAction,
  amountX,
  amountY,
  autoGrid,
  autoRequoteOn,
  buildPlan,
  busy,
  cancelPending,
  cancellingId,
  changePositionExit,
  choosePool,
  claimSale,
  closeWizard,
  closedPnlError,
  config,
  currentOp,
  defaultRangePercent,
  depositProblem,
  depositTolerance,
  dollarAddFlow,
  dollarFlow,
  dollarPlain,
  dollarProblem,
  dollarRefusal,
  dollarSolUsd,
  dual,
  dualActive,
  dualLink,
  dualMode,
  dualOffer,
  dualRestore,
  dualShown,
  applyStrategy,
  editOpeningFields,
  error,
  execute,
  executionActivity,
  executionConnectionError,
  executionUpdatedAt,
  exitBusy,
  exitDraft,
  exitDraftWarnings,
  exitRules,
  exitWalletRef,
  followLimits,
  followRange,
  followWarnings,
  gridFitNotice,
  gridNotice,
  gridProblem,
  gridState,
  hidden,
  hookAcknowledged,
  hookPending,
  hookSymbols,
  lastOpening,
  lower,
  maxToleranceBins,
  movePlan,
  newExitFeeLamports,
  nextStep,
  openShare,
  openWizard,
  opening,
  openingRangeProblem,
  openingTab,
  operations,
  parallelOpening,
  poolList,
  poolRead,
  poolsLoading,
  poolsAnswered,
  prepare,
  priority,
  query,
  range,
  rangeMode,
  rangeNotice,
  recalculatePendingReshape,
  recalculateReshape,
  refresh,
  removePct,
  removePart,
  priceReading,
  readPriceNow,
  repeatLastOpening,
  requoteChange,
  requoteExit,
  reshapeMode,
  returnToDeposit,
  reviewClock,
  reviewDollar,
  saleName,
  searchError,
  selected,
  selectedPosition,
  positionNow,
  portfolioRead,
  setAfterAction,
  setAmountX,
  setAmountY,
  setAutoGrid,
  setBusy,
  setCurrentOp,
  setDualMode,
  setDualRestore,
  setDualResult,
  setError,
  setExitDraft,
  setFollowLimits,
  setFollowRange,
  setHookDialog,
  setMovePlan,
  setOpeningTab,
  setOperations,
  setParallelOpening,
  setQuery,
  setRemovePct,
  setRemovePart,
  setReshapeMode,
  setStep,
  setStrategy,
  setSwapReturn,
  setTab,
  setTokenX,
  setTokenY,
  setWalletDialog,
  setWizard,
  setZapMaxImpact,
  setZapMinSol,
  setZapOut,
  signingMode,
  slippage,
  step,
  stepAt,
  stepLabels,
  strategy,
  swapReturn,
  tokenX,
  tokenY,
  upper,
  tokenBalances,
  usdcBalance,
  usdcWorld,
  veil,
  walletDialog,
  walletSol,
  wizard,
  wizardHidden,
  zapLimitError,
  zapMaxImpact,
  zapMinSol,
  zapOut,
}: {
  account: { address: string } | null;
  addJudged: DollarAdd | undefined;
  afterAction: "reposition" | "sell" | null;
  amountX: string;
  amountY: string;
  autoGrid: AutoGridSettings | null;
  autoRequoteOn: boolean;
  buildPlan: () => Promise<void>;
  busy: boolean;
  cancelPending: (op: Operation) => Promise<void>;
  cancellingId: string | null;
  changePositionExit: (
    position: { address: string; pool: { address: string } },
    command: ExitTriggerCommand,
    config?: ExitTriggerConfig | undefined,
  ) => Promise<CommandAnswer>;
  choosePool: (pool: Pool) => Promise<void>;
  claimSale: boolean;
  closeWizard: () => void;
  closedPnlError: string;
  config: {
    network: string;
    maxInitialBins: number;
    jupiterConfigured: boolean;
    rpcConfigured: boolean;
    storage: string;
  };
  currentOp: Operation | null;
  defaultRangePercent: number;
  depositProblem: string | undefined;
  depositTolerance: (binStep: number) => OpeningTolerance;
  dollarAddFlow: boolean;
  dollarFlow: boolean;
  dollarPlain: boolean;
  dollarProblem: string | undefined;
  dollarRefusal: string | undefined;
  dollarSolUsd: number | undefined;
  dual: ReturnType<typeof useAutoGridDual>;
  dualActive: boolean;
  dualLink: DualLinkPreset | null;
  dualMode: boolean;
  dualOffer: boolean;
  dualRestore: DualForm | undefined;
  dualShown: DualOpeningResult | null;
  applyStrategy: (pool: Pool, strategy: SimStrategy) => string[];
  editOpeningFields: (
    edit: Partial<
      Pick<
        GridOpeningFields<unknown>,
        "strategy" | "rangeMode" | "lower" | "upper"
      >
    >,
  ) => void;
  error: string;
  execute: (
    source?: Operation | null,
    existingNoticeKey?: string | undefined,
  ) => Promise<void>;
  executionActivity: ExecutionActivity | null;
  executionConnectionError: boolean;
  executionUpdatedAt: number;
  exitBusy: string | null;
  exitDraft: ExitTriggerDraft;
  exitDraftWarnings: string[];
  exitRules: PositionExitRule[];
  exitWalletRef: RefObject<string | undefined>;
  followLimits: FollowLimits;
  followRange: boolean;
  followWarnings: string[];
  gridFitNotice: string;
  gridNotice: string;
  gridProblem: string | undefined;
  gridState: RefObject<GridToggle<ExitTriggerDraft> | null>;
  hidden: boolean;
  hookAcknowledged: boolean;
  hookPending: boolean;
  hookSymbols: string[];
  lastOpening: LastOpening | undefined;
  lower: number;
  maxToleranceBins: number;
  movePlan: MovePlan | null;
  newExitFeeLamports: number | undefined;
  nextStep: TxStep | undefined;
  openShare: (op: Operation) => void;
  openWizard: (
    action: Action,
    pool?: Pool | undefined,
    position?: Position | undefined,
    follow?: "reposition" | "sell" | null | undefined,
  ) => boolean;
  opening: DollarOpening;
  openingRangeProblem: string | undefined;
  openingTab: string | undefined;
  operations: Operation[];
  parallelOpening: boolean;
  poolList: Pool[];
  poolRead: RefObject<AbortController | null>;
  poolsLoading: boolean;
  poolsAnswered: string | undefined;
  prepare: () => Promise<void>;
  priority: number;
  query: string;
  range: {
    minBin: number;
    maxBin: number;
    minPrice: number;
    maxPrice: number;
  } | null;
  rangeMode: OpeningRangeMode;
  rangeNotice: string;
  recalculatePendingReshape: () => Promise<void>;
  recalculateReshape: () => Promise<void>;
  refresh: () => Promise<void>;
  removePct: number;
  removePart: "all" | "above" | "below";
  /** "Atualizar preço" is reading. */
  priceReading: boolean;
  readPriceNow: () => Promise<void>;
  repeatLastOpening: () => Promise<void>;
  requoteChange: RequoteMark | null;
  requoteExit: (auto?: boolean) => Promise<void>;
  reshapeMode: "full" | "blocks";
  returnToDeposit: (back: DepositWizard<DepositFields>) => Promise<void>;
  reviewClock: number;
  reviewDollar: boolean;
  saleName: "SOL" | "USDC";
  searchError: string;
  selected: Pool | null;
  selectedPosition: Position | null;
  /** That position as of the last read, for what is only shown. */
  positionNow: Position | null;
  portfolioRead: ReadState;
  setAfterAction: Dispatch<SetStateAction<"reposition" | "sell" | null>>;
  setAmountX: Dispatch<SetStateAction<string>>;
  setAmountY: Dispatch<SetStateAction<string>>;
  setAutoGrid: (
    value: AutoGridSettings | null,
    options?: { linked?: boolean | undefined },
  ) => void;
  setBusy: Dispatch<SetStateAction<boolean>>;
  setCurrentOp: Dispatch<SetStateAction<Operation | null>>;
  setDualMode: Dispatch<SetStateAction<boolean>>;
  setDualRestore: Dispatch<SetStateAction<DualForm | undefined>>;
  setDualResult: Dispatch<SetStateAction<DualOpeningResult | null>>;
  setError: Dispatch<SetStateAction<string>>;
  setExitDraft: Dispatch<SetStateAction<ExitTriggerDraft>>;
  setFollowLimits: Dispatch<SetStateAction<FollowLimits>>;
  setFollowRange: Dispatch<SetStateAction<boolean>>;
  setHookDialog: Dispatch<SetStateAction<boolean>>;
  setMovePlan: Dispatch<SetStateAction<MovePlan | null>>;
  setOpeningTab: Dispatch<SetStateAction<string | undefined>>;
  setOperations: Dispatch<SetStateAction<Operation[]>>;
  setParallelOpening: Dispatch<SetStateAction<boolean>>;
  setQuery: Dispatch<SetStateAction<string>>;
  setRemovePct: Dispatch<SetStateAction<number>>;
  setRemovePart: Dispatch<SetStateAction<"all" | "above" | "below">>;
  setReshapeMode: Dispatch<SetStateAction<"full" | "blocks">>;
  setStep: Dispatch<SetStateAction<number>>;
  setStrategy: Dispatch<SetStateAction<Strategy>>;
  setSwapReturn: Dispatch<SetStateAction<SwapReturn<DepositFields> | null>>;
  setTab: (next: TerminalTab) => void;
  setTokenX: Dispatch<SetStateAction<string>>;
  setTokenY: Dispatch<SetStateAction<string>>;
  setWalletDialog: Dispatch<SetStateAction<boolean>>;
  setWizard: Dispatch<SetStateAction<Action | null>>;
  setZapMaxImpact: Dispatch<SetStateAction<string>>;
  setZapMinSol: Dispatch<SetStateAction<string>>;
  setZapOut: Dispatch<SetStateAction<boolean>>;
  signingMode: "vault" | "external";
  slippage: number;
  step: number;
  stepAt: (index: number) => number;
  stepLabels: string[];
  strategy: Strategy;
  swapReturn: SwapReturn<DepositFields> | null;
  tokenX: string;
  tokenY: string;
  upper: number;
  tokenBalances: Record<string, number | null> | undefined;
  usdcBalance: number | null | undefined;
  usdcWorld: UsdcWorldLite;
  veil: (value: string) => string;
  walletDialog: boolean;
  walletSol: number | undefined;
  wizard: Action | null;
  wizardHidden: { pool: Pool; reasons: ScannerFilterReason[] }[];
  zapLimitError: string | undefined;
  zapMaxImpact: string;
  zapMinSol: string;
  zapOut: boolean;
}) {
  const [ladderMode, setLadderMode] = useState(false);
  useEffect(() => {
    setLadderMode(false);
  }, [wizard, selected?.address]);
  const ladderOffer =
    wizard === "open" &&
    step === 3 &&
    !currentOp &&
    signingMode === "vault" &&
    !!selected &&
    splitLadderSolSide(selected) !== null &&
    !dualActive;
  const ladderActive = ladderOffer && ladderMode;
  const ownForm = dualActive || ladderActive;
  return (
    <>
      {wizard && !walletDialog && (
        <GuardedBackdrop
          className="modal-backdrop wizard-backdrop"
          onClose={closeWizard}
          what="o assistente"
        >
          <section
            className="dialog wizard"
            role="dialog"
            aria-modal="true"
            aria-labelledby="wizard-title"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="dialog-heading">
              <div>
                <span className="eyebrow">
                  {config.network === "devnet"
                    ? uiText("Solana Devnet")
                    : uiText("Solana Mainnet")}
                </span>
                <h2 id="wizard-title">
                  {/* What it is; how it went is the first line below. */}
                  {currentOp
                    ? uiText(operationName(currentOp))
                    : dualShown
                      ? uiText(dualResultTitle(dualShown.phase))
                      : wizard === "claim" && zapOut
                        ? uiText(CLAIM_SALE_NAME)
                        : uiText(actionNames[wizard])}
                </h2>
              </div>
              <button
                className="icon-button"
                aria-label={uiText("Fechar assistente")}
                onClick={closeWizard}
                disabled={busy && !poolRead.current && !executionActivity}
              >
                <X size={22} />
              </button>
            </div>
            <div className="wizard-progress">
              {stepLabels.map((label, i) => (
                <div
                  key={label}
                  className={
                    stepAt(i) < step
                      ? "done"
                      : stepAt(i) === step
                        ? "current"
                        : ""
                  }
                >
                  <span>
                    {stepAt(i) < step ? <Check size={12} /> : uiText(i + 1)}
                  </span>
                  <small>{uiText(label)}</small>
                </div>
              ))}
            </div>
            <div className="wizard-body">
              {!currentOp && executionActivity && (
                <ExecutionFeedback activity={executionActivity} />
              )}
              {selected &&
                wizard !== "swap" &&
                !(wizard === "open" && step === 0) && (
                  <div className="selected-token-pair">
                    <TokenPair pool={selected} />
                    <strong>{selected.name}</strong>
                    <PoolTokenActions
                      pool={selected}
                      network={config.network}
                    />
                  </div>
                )}
              {!currentOp && dollarRefusal && (
                <DollarRefusal message={dollarRefusal} />
              )}
              <WizardPoolStep
                autoGrid={autoGrid}
                busy={busy}
                choosePool={choosePool}
                currentOp={currentOp}
                dual={dual}
                dualActive={dualActive}
                dualLink={dualLink}
                dualMode={dualMode}
                dualOffer={dualOffer && !ladderActive}
                dualRestore={dualRestore}
                dualShown={dualShown}
                gridFitNotice={gridFitNotice}
                gridNotice={gridNotice}
                hidden={hidden}
                hookAcknowledged={hookAcknowledged}
                hookPending={hookPending}
                hookSymbols={hookSymbols}
                lastOpening={lastOpening}
                openWizard={openWizard}
                poolList={poolList}
                poolsLoading={poolsLoading}
                poolsAnswered={poolsAnswered}
                query={query}
                refresh={refresh}
                repeatLastOpening={repeatLastOpening}
                reshapeMode={reshapeMode}
                searchError={searchError}
                selected={selected}
                selectedPosition={selectedPosition}
                setBusy={setBusy}
                setDualMode={setDualMode}
                setDualRestore={setDualRestore}
                setDualResult={setDualResult}
                setHookDialog={setHookDialog}
                setQuery={setQuery}
                setReshapeMode={setReshapeMode}
                setStep={setStep}
                setStrategy={setStrategy}
                step={step}
                strategy={strategy}
                wizard={wizard}
                wizardHidden={wizardHidden}
              />
              {ladderOffer && selected && (
                <>
                  <SplitLadderChoice
                    checked={ladderMode}
                    onChange={setLadderMode}
                    disabled={busy}
                  />
                  {ladderActive && (
                    <SplitLadderOpening
                      key={selected.address}
                      pool={{ address: selected.address, name: selected.name }}
                      hidden={hidden}
                      onCreated={() => void refresh()}
                    />
                  )}
                </>
              )}
              <WizardDepositStep
                addJudged={addJudged}
                amountX={amountX}
                amountY={amountY}
                autoGrid={autoGrid}
                busy={busy}
                config={config}
                currentOp={currentOp}
                defaultRangePercent={defaultRangePercent}
                depositTolerance={depositTolerance}
                dollarAddFlow={dollarAddFlow}
                dollarFlow={dollarFlow}
                dollarPlain={dollarPlain}
                dollarSolUsd={dollarSolUsd}
                dualActive={ownForm}
                applyStrategy={applyStrategy}
                editOpeningFields={editOpeningFields}
                exitDraft={exitDraft}
                exitDraftWarnings={exitDraftWarnings}
                followLimits={followLimits}
                followRange={followRange}
                followWarnings={followWarnings}
                gridState={gridState}
                hidden={hidden}
                hookAcknowledged={hookAcknowledged}
                hookSymbols={hookSymbols}
                lower={lower}
                maxToleranceBins={maxToleranceBins}
                newExitFeeLamports={newExitFeeLamports}
                opening={opening}
                openingRangeProblem={openingRangeProblem}
                openingTab={openingTab}
                parallelOpening={parallelOpening}
                priority={priority}
                range={range}
                rangeMode={rangeMode}
                rangeNotice={rangeNotice}
                readPriceNow={readPriceNow}
                selected={selected}
                selectedPosition={selectedPosition}
                setAfterAction={setAfterAction}
                setAmountX={setAmountX}
                setAmountY={setAmountY}
                setAutoGrid={setAutoGrid}
                setExitDraft={setExitDraft}
                setFollowLimits={setFollowLimits}
                setFollowRange={setFollowRange}
                setHookDialog={setHookDialog}
                setMovePlan={setMovePlan}
                setOpeningTab={setOpeningTab}
                setParallelOpening={setParallelOpening}
                setStep={setStep}
                setStrategy={setStrategy}
                setSwapReturn={setSwapReturn}
                setTokenX={setTokenX}
                setTokenY={setTokenY}
                setWizard={setWizard}
                signingMode={signingMode}
                slippage={slippage}
                step={step}
                strategy={strategy}
                upper={upper}
                tokenBalances={tokenBalances}
                usdcBalance={usdcBalance}
                usdcWorld={usdcWorld}
                walletSol={walletSol}
                wizard={wizard}
              />
              <WizardActionSteps
                positionNow={positionNow}
                portfolioRead={portfolioRead}
                afterAction={afterAction}
                amountX={amountX}
                claimSale={claimSale}
                config={config}
                currentOp={currentOp}
                movePlan={movePlan}
                removePct={removePct}
                removePart={removePart}
                saleName={saleName}
                selected={selected}
                selectedPosition={selectedPosition}
                setAmountX={setAmountX}
                setRemovePct={setRemovePct}
                setRemovePart={setRemovePart}
                setStrategy={setStrategy}
                setTokenX={setTokenX}
                setTokenY={setTokenY}
                setZapMaxImpact={setZapMaxImpact}
                setZapMinSol={setZapMinSol}
                setZapOut={setZapOut}
                signingMode={signingMode}
                strategy={strategy}
                swapReturn={swapReturn}
                tokenX={tokenX}
                tokenY={tokenY}
                usdcWorld={usdcWorld}
                veil={veil}
                wizard={wizard}
                zapMaxImpact={zapMaxImpact}
                zapMinSol={zapMinSol}
                zapOut={zapOut}
              />
              <WizardExecution
                afterAction={afterAction}
                autoRequoteOn={autoRequoteOn}
                busy={busy}
                cancelPending={cancelPending}
                cancellingId={cancellingId}
                changePositionExit={changePositionExit}
                currentOp={currentOp}
                dollarSolUsd={dollarSolUsd}
                execute={execute}
                executionActivity={executionActivity}
                executionConnectionError={executionConnectionError}
                executionUpdatedAt={executionUpdatedAt}
                exitBusy={exitBusy}
                exitRules={exitRules}
                exitWalletRef={exitWalletRef}
                hidden={hidden}
                openShare={openShare}
                openWizard={openWizard}
                operations={operations}
                recalculatePendingReshape={recalculatePendingReshape}
                recalculateReshape={recalculateReshape}
                requoteChange={requoteChange}
                requoteExit={requoteExit}
                returnToDeposit={returnToDeposit}
                reviewClock={reviewClock}
                reviewDollar={reviewDollar}
                selected={selected}
                selectedPosition={selectedPosition}
                setBusy={setBusy}
                setCurrentOp={setCurrentOp}
                setError={setError}
                setOperations={setOperations}
                setZapMaxImpact={setZapMaxImpact}
                setZapMinSol={setZapMinSol}
                slippage={slippage}
                swapReturn={swapReturn}
                wizard={wizard}
                zapMaxImpact={zapMaxImpact}
                zapMinSol={zapMinSol}
              />
              {currentOp?.input.action === "close" &&
                currentOp.status === "completed" &&
                closedPnlError && (
                  <div className="error-banner" role="alert">
                    {uiText(closedPnlError)}
                  </div>
                )}
              {error && (
                <div className="error-banner" role="alert">
                  <Warning size={18} />
                  <span>
                    {uiText(
                      panelGridWording(
                        operationErrorMessage(
                          error,
                          currentOp?.input.action || wizard,
                        ),
                      ),
                    )}
                  </span>
                </div>
              )}
            </div>
            <WizardFooter
              account={account}
              poolReading={priceReading || (busy && !!poolRead.current)}
              buildPlan={buildPlan}
              busy={busy || priceReading}
              claimSale={claimSale}
              currentOp={currentOp}
              depositProblem={depositProblem}
              depositTolerance={depositTolerance}
              dollarProblem={dollarProblem}
              dollarRefusal={dollarRefusal}
              dualActive={ownForm}
              dualShown={dualShown}
              execute={execute}
              gridProblem={gridProblem}
              hookPending={hookPending}
              nextStep={nextStep}
              openingRangeProblem={openingRangeProblem}
              prepare={prepare}
              priority={priority}
              requoteExit={requoteExit}
              reviewClock={reviewClock}
              selected={selected}
              setDualRestore={setDualRestore}
              setDualResult={setDualResult}
              setStep={setStep}
              setTab={setTab}
              setWalletDialog={setWalletDialog}
              setWizard={setWizard}
              signingMode={signingMode}
              step={step}
              wizard={wizard}
              zapLimitError={zapLimitError}
            />
          </section>
        </GuardedBackdrop>
      )}
    </>
  );
}
