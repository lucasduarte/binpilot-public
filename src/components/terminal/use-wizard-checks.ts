"use client";
import { ROOM_NEEDS_BOTH_SIDES, gridRoomRange } from "../opening-range-fields";
import type { OpeningRangeMode } from "@/lib/headroom";
import { scannerFiltersSchema } from "@/lib/scanner-filters";
import { wizardHiddenChoices } from "../wizard-pool-choices";
import { useEffect, type Dispatch, type SetStateAction } from "react";
import {
  autoGridSettingsProblem,
  type AutoGridSettings,
} from "@/lib/auto-grid-policy";
import {
  exitTriggerDraftError,
  type ExitTriggerDraft,
} from "../position-exit-control";
import { defaultExitTriggerLimits } from "@/lib/position-exit-policy";
import { followExpanderError } from "../follow-limits-fields";
import { depositSendProblem } from "../opening-option";
import {
  DOLLAR_ADD_VAULT,
  DOLLAR_OPEN_VAULT,
  dollarAddOf,
  dollarOpeningOf,
  quoteAmountProblem,
  type UsdcWorldLite,
} from "../usdc-ui";
import { quoteStrictOfPool } from "@/lib/quote";
import { activeBinTolerance } from "@/lib/range-follow-policy";
import { zapOutLimits } from "../remaining-exit-review";
import { rangePercentsValid } from "../decimal-field";
import { hookRiskSymbolsOf } from "@/lib/transfer-hook-allowlist";
import { openingTolerance } from "@/lib/opening-tolerance";
import { SOL } from "@/lib/tokens";
import { binPrice, liquidityRange } from "@/lib/math";
import type {
  Action,
  FollowLimits,
  Operation,
  Pool,
  Position,
} from "@/lib/types";
import type { useAutoGridDual } from "../auto-grid-dual-poll";
import type { DualLinkPreset } from "@/lib/auto-grid-dual-link";
import type { DualOpeningResult } from "@/lib/auto-grid-dual-result-view";
import type { DualForm } from "@/lib/auto-grid-dual-view";

/** What the wizard's fields imply for the selected pool: the deposit
 * tolerance, the range, the dollar world's judgment, the transfer-hook
 * review, the Auto Grid dual offer, and what keeps the send from going out. */
export function useWizardChecks({
  afterAction,
  amountX,
  amountY,
  autoGrid,
  config,
  currentOp,
  depositMinBins,
  dual,
  dualLink,
  dualMode,
  dualResult,
  exitDraft,
  followLimits,
  hookAck,
  lower,
  newExitFeeLamports,
  poolList,
  query,
  rangeMode,
  scannerFilters,
  scannerHidden,
  selected,
  selectedPosition,
  setDualLink,
  setDualMode,
  setDualRestore,
  setDualResult,
  setHookAck,
  setHookDialog,
  setStep,
  signingMode,
  slippage,
  step,
  upper,
  usdcWorld,
  wizard,
  zapMaxImpact,
  zapMinSol,
  zapOut,
}: {
  afterAction: "reposition" | "sell" | null;
  amountX: string;
  amountY: string;
  autoGrid: AutoGridSettings | null;
  config: {
    network: string;
    maxInitialBins: number;
    jupiterConfigured: boolean;
    rpcConfigured: boolean;
    storage: string;
  };
  currentOp: Operation | null;
  depositMinBins: boolean;
  dual: ReturnType<typeof useAutoGridDual>;
  dualLink: DualLinkPreset | null;
  dualMode: boolean;
  dualResult: DualOpeningResult | null;
  exitDraft: ExitTriggerDraft;
  followLimits: FollowLimits;
  hookAck: string | null;
  lower: number;
  newExitFeeLamports: number | undefined;
  poolList: Pool[];
  query: string;
  rangeMode: OpeningRangeMode;
  scannerFilters: string;
  scannerHidden: Pool[];
  selected: Pool | null;
  selectedPosition: Position | null;
  setDualLink: Dispatch<SetStateAction<DualLinkPreset | null>>;
  setDualMode: Dispatch<SetStateAction<boolean>>;
  setDualRestore: Dispatch<SetStateAction<DualForm | undefined>>;
  setDualResult: Dispatch<SetStateAction<DualOpeningResult | null>>;
  setHookAck: Dispatch<SetStateAction<string | null>>;
  setHookDialog: Dispatch<SetStateAction<boolean>>;
  setStep: Dispatch<SetStateAction<number>>;
  signingMode: "vault" | "external";
  slippage: number;
  step: number;
  upper: number;
  usdcWorld: UsdcWorldLite;
  wizard: Action | null;
  zapMaxImpact: string;
  zapMinSol: string;
  zapOut: boolean;
}) {
  /** The tolerance of a deposit in a pool of this bin step: the slippage
   * above, raised to the default bins when it gives fewer there (unless
   * that was switched off in the settings). */
  const depositTolerance = (binStep: number) =>
    openingTolerance(slippage, binStep, { floor: depositMinBins });
  // Bins the active bin may move in this pool's deposit: the engine
  // reserves the position that much wider, and the SOL Máx leaves room.
  const maxToleranceBins = selected
    ? activeBinTolerance(
        depositTolerance(selected.binStep).bps,
        selected.binStep,
      )
    : 0;
  let range: {
    minBin: number;
    maxBin: number;
    minPrice: number;
    maxPrice: number;
  } | null = null;
  // A typed search also offers the pools the scanner's filters hid.
  const wizardHidden = (() => {
    try {
      return wizardHiddenChoices(
        query,
        scannerHidden,
        poolList,
        scannerFiltersSchema.parse(JSON.parse(scannerFilters)),
      );
    } catch {
      return [];
    }
  })();
  // Fallback of an emptied range field: the wizard's opening width.
  const defaultRangePercent = selected
    ? Math.min(5, (selected.binStep * (config.maxInitialBins - 2)) / 200)
    : 5;
  // "Coletar + vender": claim, then sell the collected tokens for SOL.
  const claimSale = wizard === "claim" && zapOut;
  // The Auto Grid fields of the opening: a setting the engine would
  // refuse (a width that needs more than one transaction can hold, a trigger
  // wider than the range...) must stop the send here, with the same text the
  // fields show, instead of reaching the engine and coming back as a 400.
  const gridProblem =
    wizard === "open" && autoGrid && selected
      ? autoGridSettingsProblem(autoGrid, selected.binStep)
      : undefined;
  const opening = dollarOpeningOf(selected, usdcWorld);
  // A dollar pool opens an Auto Grid (USDC only, below the price: the
  // dollar opening's own screen) or, with Auto Grid off, a plain position
  // with both tokens through the plain screen.
  const dollarReady = wizard === "open" && opening.kind === "ready";
  const dollarFlow = dollarReady && !!autoGrid;
  const dollarPlain = dollarReady && !autoGrid;
  const addJudged =
    wizard === "add" ? dollarAddOf(selected, usdcWorld) : undefined;
  const dollarAddFlow = addJudged?.kind === "ready";
  const dollarRefusal =
    wizard === "open" && opening.kind !== "sol" && opening.kind !== "ready"
      ? opening.message
      : addJudged && addJudged.kind !== "sol" && addJudged.kind !== "ready"
        ? addJudged.message
        : undefined;
  // What stops the dollar opening at the capital step (pt-BR): not an Auto Grid
  // yet, no amount, or an amount outside the limits.
  const dollarProblem =
    dollarRefusal ??
    (dollarReady && step === 3 && signingMode !== "vault"
      ? DOLLAR_OPEN_VAULT
      : dollarFlow && step === 3
        ? !amountY.trim()
          ? "Informe o valor em USD."
          : quoteAmountProblem(amountY, usdcWorld.maxOpenUsd)
        : addJudged?.kind === "ready"
          ? signingMode !== "vault"
            ? DOLLAR_ADD_VAULT
            : !amountY.trim()
              ? "Informe o valor em USD."
              : quoteAmountProblem(amountY, addJudged.maxOpenUsd)
          : undefined);
  // Distribution and range are lines of the capital screen: nothing stops
  // at the old steps 1 and 2 (the Auto Grid of a link, turned off, asks for
  // step 2 to show the range: that line opens).
  useEffect(() => {
    if (wizard === "open" && (step === 1 || step === 2)) setStep(3);
  }, [wizard, step]);
  // A token whose issuer could switch on a transfer hook (the owner's
  // allowlist, transfer-hook-allowlist.ts): the deposit is sent only after
  // "Entendi o risco", kept for THIS review (this wizard and pool) only. The
  // server refuses the deposit without it too (acceptHookRisk).
  const hookSymbols =
    (wizard === "open" || wizard === "add") && selected
      ? hookRiskSymbolsOf([selected.x, selected.y])
      : [];
  const hookKey = `${wizard}:${selected?.address}`;
  const hookAcknowledged = hookSymbols.length > 0 && hookAck === hookKey;
  const hookPending = hookSymbols.length > 0 && !hookAcknowledged;
  const hookReview =
    !currentOp && ((wizard === "open" && step === 3) || wizard === "add");
  useEffect(() => {
    if (!wizard) setHookAck(null);
  }, [wizard]);
  const dualOffer =
    dual.enabled &&
    wizard === "open" &&
    step === 3 &&
    !currentOp &&
    signingMode === "vault" &&
    !!selected &&
    (selected.y.mint === SOL || quoteStrictOfPool(selected) === "USDC");
  const dualActive = dualOffer && dualMode;
  // The Execução step of an Auto Grid dual opening (no operation of the
  // ordinary flow behind it).
  const dualShown =
    wizard === "open" && step === 4 && !currentOp ? dualResult : null;
  // Changing wizard or pool starts the box unticked, with no result and no
  // form to go back to; only a `?dual=` link ticks it, and only for the pool
  // it opened.
  useEffect(() => {
    setDualMode(
      !!dualLink && wizard === "open" && selected?.address === dualLink.pool,
    );
    setDualResult(null);
    setDualRestore(undefined);
  }, [wizard, selected?.address, dualLink]);
  useEffect(() => {
    if (!wizard) setDualLink(null);
  }, [wizard]);
  useEffect(() => {
    if (hookPending && hookReview) setHookDialog(true);
    else setHookDialog(false);
  }, [hookPending, hookReview, hookKey]);
  const zapLimitError =
    (wizard === "close" && zapOut && afterAction !== "reposition") || claimSale
      ? zapOutLimits(zapMaxImpact, zapMinSol).error
      : undefined;
  try {
    const priced = (pool: Pool, bins: { minBin: number; maxBin: number }) => ({
      minBin: bins.minBin,
      maxBin: bins.maxBin,
      minPrice: binPrice(
        bins.minBin,
        pool.binStep,
        pool.x.decimals,
        pool.y.decimals,
      ),
      maxPrice: binPrice(
        bins.maxBin,
        pool.binStep,
        pool.x.decimals,
        pool.y.decimals,
      ),
    });
    // A grid with room above the price: the range the engine draws for it.
    const room =
      wizard === "open" && !gridProblem
        ? gridRoomRange(selected, autoGrid)
        : undefined;
    if (selected)
      range =
        selectedPosition && (wizard === "add" || wizard === "reshape")
          ? priced(selected, selectedPosition)
          : room
            ? priced(selected, room)
            : rangePercentsValid(rangeMode, lower, upper)
              ? liquidityRange(
                  selected.price,
                  lower,
                  upper,
                  selected.binStep,
                  selected.x.decimals,
                  selected.y.decimals,
                  rangeMode,
                  selected.activeId,
                )
              : null;
  } catch {
    /* Show validation in the wizard. */
  }
  // The range of a plain opening, checked where its step used to check it.
  const openingRangeWidth = range ? range.maxBin - range.minBin + 1 : undefined;
  const openingRangeProblem =
    wizard !== "open" || dollarFlow || !selected || step !== 3
      ? undefined
      : openingRangeWidth === undefined
        ? rangeMode === "room"
          ? ROOM_NEEDS_BOTH_SIDES
          : "A faixa precisa conter pelo menos um bin."
        : openingRangeWidth > config.maxInitialBins
          ? `Reduza a faixa para até ${config.maxInitialBins} bins por posição.`
          : undefined;
  // What the closed lines of the second screen still have to say.
  const exitDraftWarnings = (() => {
    const problem = exitTriggerDraftError(
      exitDraft,
      {},
      { poolFeePercent: selected?.fee },
    );
    return problem ? [problem] : [];
  })();
  // What keeps a deposit's "Revisar" from going out, judged before
  // the wizard closes (buildPlan) so nothing typed is lost: no amount, or
  // the TP/SL the opening carries, with the limits it is sent with.
  const depositProblem = depositSendProblem({
    wizard,
    amountX,
    amountY,
    // A dollar pool sends no TP/SL with the opening (its tab is hidden).
    exitProblem:
      wizard === "open" && signingMode === "vault" && !autoGrid && !dollarPlain
        ? exitTriggerDraftError(
            exitDraft,
            {
              slippageBps: slippage,
              priorityFeeLamports:
                newExitFeeLamports ??
                defaultExitTriggerLimits.priorityFeeLamports,
            },
            { poolFeePercent: selected?.fee },
          )
        : undefined,
  });
  const followWarnings = [
    "Cofre desbloqueado; cada movimento paga taxas de rede e contas de bins.",
    followExpanderError(followLimits, openingRangeWidth),
  ].filter((text): text is string => !!text);
  return {
    addJudged,
    claimSale,
    defaultRangePercent,
    depositProblem,
    depositTolerance,
    dollarAddFlow,
    dollarFlow,
    dollarPlain,
    dollarProblem,
    dollarRefusal,
    dualActive,
    dualOffer,
    dualShown,
    exitDraftWarnings,
    followWarnings,
    gridProblem,
    hookAcknowledged,
    hookKey,
    hookPending,
    hookReview,
    hookSymbols,
    maxToleranceBins,
    opening,
    openingRangeProblem,
    range,
    wizardHidden,
    zapLimitError,
  };
}
