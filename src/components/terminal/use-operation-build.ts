"use client";
import type { OpeningRangeMode } from "@/lib/headroom";
import { removePartRange } from "@/lib/remove-part";
import {
  FAST_RESHAPE_BLOCKS_KEY,
  fastReshapeBlocksRetry,
  fastReshapeInput,
  knownFastReshapeBlocks,
  rememberFastReshapeBlocks,
  fastReshapeOneRamp,
  pendingPositionOperation,
  type FastReshapePreset,
} from "@/lib/fast-reshape";
import { bindSwapReturn, type SwapReturn } from "../swap-return";
import {
  carriesAutomation,
  hookMoveRefusal,
  moveStartRefusal,
  movePlanFor,
  readAutomationPause,
  reopenInput,
  reopenWithoutAutomations,
  type MovePlan,
} from "../move-reopen";
import {
  exitTriggerDraftConfig,
  type ExitTriggerDraft,
} from "../position-exit-control";
import { defaultExitTriggerLimits } from "@/lib/position-exit-policy";
import { saveLastOpening, saveLastRange } from "../last-opening";
import {
  DOLLAR_ADD_VAULT,
  DOLLAR_OPEN_VAULT,
  dollarAddOf,
  dollarOpeningOf,
  quoteAmountProblem,
  USDC_PANEL_TEXTS,
  type UsdcWorldLite,
} from "../usdc-ui";
import type { TransactionNotice } from "../transaction-dock";
import type { OpeningSettings } from "@/lib/opening-checks";
import { zapOutLimits } from "../remaining-exit-review";
import { api } from "@/lib/terminal-api";
import { decimalAmount } from "@/lib/decimal-input";
import {
  HOOK_RISK_TITLE,
  hookRiskSymbolsOf,
} from "@/lib/transfer-hook-allowlist";
import { zapInInput, type ZapInPreset } from "@/lib/zap-in";
import { SOL } from "@/lib/tokens";
import { gridSolSide } from "@/lib/grid-mirror";
import { strategyLabels } from "@/lib/strategies";
import { toAtomic, priceBin } from "@/lib/math";
import { isComputeLimitError } from "@/lib/compute-limit";
import type {
  Pool,
  Position,
  Operation,
  OperationInput,
  AutomationSafetyStatus,
  PositionExitRule,
  FollowLimits,
  RangeFollowRule,
  Action,
  Strategy,
} from "@/lib/types";
import {
  actionNames,
  walletSigning,
  type DepositFields,
} from "./terminal-helpers";
import type { AutoGridSettings } from "@/lib/auto-grid-policy";
import type { Dispatch, RefObject, SetStateAction } from "react";
import type { OpeningTolerance } from "@/lib/opening-tolerance";
import type { ExecutionActivity } from "@/lib/execution-feedback";

/** The global pause of the automations (kill switch), read now. */
const readGlobalPause = () =>
  api<AutomationSafetyStatus>("automation-safety").then(
    (status) => status.killSwitch.active,
  );

/** Planning an operation and sending it on: the wizard's buildPlan, Zap In,
 * Fast reshape (and its retry in blocks), and the reopen of a move that
 * closes first. */
export function useOperationBuild({
  account,
  afterAction,
  amountX,
  amountY,
  autoGrid,
  buildingOperation,
  busy,
  cancelPending,
  claimReviewBuild,
  claimSale,
  config,
  configureFastReshape,
  connectedAddress,
  depositProblem,
  depositTolerance,
  execute,
  executingOperation,
  exitDraft,
  exitRules,
  exitWalletRef,
  fastReshapeLabel,
  fastReshapePreset,
  followLimits,
  followRange,
  followers,
  hookPending,
  hookSymbols,
  lower,
  movePlan,
  newExitFeeLamports,
  notify,
  operations,
  parallelOpening,
  priority,
  range,
  rangeMode,
  removePct,
  removePart,
  reshapeMode,
  resume,
  selected,
  selectedPosition,
  setAfterAction,
  setBusy,
  setCurrentOp,
  setError,
  setExecutionActivity,
  setExecutionConnectionError,
  setExecutionUpdatedAt,
  setMovePlan,
  setOperations,
  setStep,
  setSwapReturn,
  setTransactionNotices,
  setWalletDialog,
  setWizard,
  setZapInPool,
  signingModeRef,
  slippage,
  strategy,
  tokenX,
  tokenY,
  updateTransactionNotice,
  upper,
  usdcWorld,
  wizard,
  zapInPreset,
  zapLimitError,
  zapMaxImpact,
  zapMinSol,
  zapOut,
}: {
  account: { address: string } | null;
  afterAction: "reposition" | "sell" | null;
  amountX: string;
  amountY: string;
  autoGrid: AutoGridSettings | null;
  buildingOperation: RefObject<boolean>;
  busy: boolean;
  cancelPending: (op: Operation) => Promise<void>;
  claimReviewBuild: RefObject<{ discarded: boolean } | null>;
  claimSale: boolean;
  config: {
    network: string;
    maxInitialBins: number;
    jupiterConfigured: boolean;
    rpcConfigured: boolean;
    storage: string;
  };
  configureFastReshape: () => void;
  connectedAddress: RefObject<string | null>;
  depositProblem: string | undefined;
  depositTolerance: (binStep: number) => OpeningTolerance;
  execute: (
    source?: Operation | null,
    existingNoticeKey?: string | undefined,
  ) => Promise<void>;
  executingOperation: RefObject<boolean>;
  exitDraft: ExitTriggerDraft;
  exitRules: PositionExitRule[];
  exitWalletRef: RefObject<string | undefined>;
  fastReshapeLabel: string;
  fastReshapePreset: FastReshapePreset | null;
  followLimits: FollowLimits;
  followRange: boolean;
  followers: RangeFollowRule[];
  hookPending: boolean;
  hookSymbols: string[];
  lower: number;
  movePlan: MovePlan | null;
  newExitFeeLamports: number | undefined;
  notify: (text: string) => void;
  operations: Operation[];
  parallelOpening: boolean;
  priority: number;
  range: {
    minBin: number;
    maxBin: number;
    minPrice: number;
    maxPrice: number;
  } | null;
  rangeMode: OpeningRangeMode;
  removePct: number;
  removePart: "all" | "above" | "below";
  reshapeMode: "full" | "blocks";
  resume: (op: Operation) => void;
  selected: Pool | null;
  selectedPosition: Position | null;
  setAfterAction: Dispatch<SetStateAction<"reposition" | "sell" | null>>;
  setBusy: Dispatch<SetStateAction<boolean>>;
  setCurrentOp: Dispatch<SetStateAction<Operation | null>>;
  setError: Dispatch<SetStateAction<string>>;
  setExecutionActivity: Dispatch<SetStateAction<ExecutionActivity | null>>;
  setExecutionConnectionError: Dispatch<SetStateAction<boolean>>;
  setExecutionUpdatedAt: Dispatch<SetStateAction<number>>;
  setMovePlan: Dispatch<SetStateAction<MovePlan | null>>;
  setOperations: Dispatch<SetStateAction<Operation[]>>;
  setStep: Dispatch<SetStateAction<number>>;
  setSwapReturn: Dispatch<SetStateAction<SwapReturn<DepositFields> | null>>;
  setTransactionNotices: Dispatch<SetStateAction<TransactionNotice[]>>;
  setWalletDialog: Dispatch<SetStateAction<boolean>>;
  setWizard: Dispatch<SetStateAction<Action | null>>;
  setZapInPool: Dispatch<SetStateAction<Pool | null>>;
  signingModeRef: RefObject<"vault" | "external">;
  slippage: number;
  strategy: Strategy;
  tokenX: string;
  tokenY: string;
  updateTransactionNotice: (
    key: string,
    update: Partial<TransactionNotice>,
  ) => void;
  upper: number;
  usdcWorld: UsdcWorldLite;
  wizard: Action | null;
  zapInPreset: ZapInPreset | null;
  zapLimitError: string | undefined;
  zapMaxImpact: string;
  zapMinSol: string;
  zapOut: boolean;
}) {
  // Zap In from the scanner: SOL-only opening right below the price from the
  // saved preset. The range is rebuilt from a fresh pool read (active bin)
  // when executing, never from the scanner's list price.
  async function zapIn(
    pool: Pool,
    amountSol: string,
    widthPercent: number,
    hookAccepted?: boolean,
  ) {
    if (buildingOperation.current || executingOperation.current || busy) return;
    if (!account || !zapInPreset) return;
    buildingOperation.current = true;
    const wallet = account.address;
    const noticeKey = crypto.randomUUID();
    setTransactionNotices((items) => [
      ...items,
      {
        key: noticeKey,
        wallet,
        label: `Zap In · ${pool.name} · ${amountSol} SOL`,
      },
    ]);
    setZapInPool(null);
    setExecutionActivity({ phase: "building", wallet, startedAt: Date.now() });
    setExecutionUpdatedAt(0);
    setExecutionConnectionError(false);
    setBusy(true);
    try {
      const fresh = await api<{ pool: Pool }>(`pool/${pool.address}`);
      const input = zapInInput(
        fresh.pool,
        { ...zapInPreset, widthPercent },
        amountSol,
        {
          slippageBps: depositTolerance(fresh.pool.binStep).bps,
          priorityFeeLamports: priority,
        },
        { follow: signingModeRef.current === "vault" },
      );
      if (signingModeRef.current === "external")
        input.position = (await walletSigning()).newExternalPosition(wallet);
      // Acknowledged in the Zap In dialog (the server refuses without it).
      if (
        hookAccepted &&
        hookRiskSymbolsOf([fresh.pool.x, fresh.pool.y]).length
      )
        input.acceptHookRisk = true;
      const op = await api<Operation>("plans", input);
      if (connectedAddress.current !== wallet || op.wallet !== wallet) return;
      setCurrentOp(op);
      setOperations((prev) => [
        op,
        ...prev.filter((item) => item.id !== op.id),
      ]);
      await execute(op, noticeKey);
    } catch (error) {
      updateTransactionNotice(noticeKey, {
        error:
          error instanceof Error ? error.message : "Falha ao preparar Zap In.",
      });
    } finally {
      buildingOperation.current = false;
      setExecutionActivity(null);
      setBusy(false);
    }
  }
  async function fastReshape(position: Position) {
    if (buildingOperation.current || executingOperation.current || busy) return;
    if (!fastReshapePreset) {
      configureFastReshape();
      return;
    }
    if (!account) {
      setWalletDialog(true);
      return;
    }
    const pending = pendingPositionOperation(
      operations,
      account.address,
      position.address,
    );
    if (pending) {
      resume(pending);
      notify(
        "Esta posição já tem uma operação pendente. Retome ou cancele pelos detalhes.",
      );
      return;
    }
    buildingOperation.current = true;
    const wallet = account.address;
    const noticeKey = crypto.randomUUID();
    setTransactionNotices((items) => [
      ...items,
      {
        key: noticeKey,
        wallet,
        label: `Fast reshape · ${position.pool.name} · ${fastReshapeLabel}`,
      },
    ]);
    setWizard(null);
    setAfterAction(null);
    setMovePlan(null);
    setExecutionActivity({ phase: "building", wallet, startedAt: Date.now() });
    setExecutionUpdatedAt(0);
    setExecutionConnectionError(false);
    setBusy(true);
    setError("");
    try {
      const input = fastReshapeInput(position, fastReshapePreset, {
        slippageBps: slippage,
        priorityFeeLamports: priority,
      });
      updateTransactionNotice(noticeKey, { retryInput: { ...input } });
      const readBlocksMemory = () => {
        try {
          return localStorage.getItem(FAST_RESHAPE_BLOCKS_KEY);
        } catch {
          return null;
        }
      };
      // A range already refused for the compute limit goes straight in
      // blocks: no build spent on a single transaction that cannot fit.
      const known = knownFastReshapeBlocks(
        input,
        readBlocksMemory(),
        Date.now(),
      );
      let op: Operation | undefined;
      let blocks: OperationInput | null = known;
      if (!known) {
        try {
          op = await api<Operation>("plans", input);
        } catch (error) {
          // The whole range does not fit in one transaction (nothing was
          // signed): the same profile goes in blocks, with no second click.
          blocks = fastReshapeBlocksRetry(input, error);
          if (!blocks || connectedAddress.current !== wallet) throw error;
          try {
            localStorage.setItem(
              FAST_RESHAPE_BLOCKS_KEY,
              rememberFastReshapeBlocks(readBlocksMemory(), input, Date.now()),
            );
          } catch {
            /* storage off: the next Fast reshape tries one transaction again */
          }
        }
      }
      if (!op && blocks) {
        updateTransactionNotice(noticeKey, {
          retryInput: { ...blocks },
          label: `Fast reshape · ${position.pool.name} · ${strategyLabels[fastReshapePreset.strategy]} · Por blocos`,
        });
        const inBlocks = await api<Operation>("plans", blocks);
        if (connectedAddress.current !== wallet || inBlocks.wallet !== wallet)
          return;
        op = inBlocks;
        if (!fastReshapeOneRamp(inBlocks)) {
          // Separate ramps (a token with a transfer fee): another result
          // than the one asked, so its review decides, not the Fast reshape.
          setOperations((prev) => [
            inBlocks,
            ...prev.filter((item) => item.id !== inBlocks.id),
          ]);
          setTransactionNotices((items) =>
            items.filter((item) => item.key !== noticeKey),
          );
          resume(inBlocks);
          notify(
            "A faixa inteira não cabe em uma transação, e este par só vai em blocos com uma rampa em cada bloco. Revise antes de executar.",
          );
          return;
        }
      }
      if (!op) return;
      const planned = op;
      if (connectedAddress.current !== wallet || planned.wallet !== wallet)
        return;
      setCurrentOp(planned);
      setOperations((prev) => [
        planned,
        ...prev.filter((item) => item.id !== planned.id),
      ]);
      await execute(planned, noticeKey);
    } catch (error) {
      updateTransactionNotice(noticeKey, {
        error:
          error instanceof Error
            ? error.message
            : "Falha ao preparar Fast reshape.",
      });
    } finally {
      buildingOperation.current = false;
      setExecutionActivity(null);
      setBusy(false);
    }
  }
  // `blocks`: explicit switch from a full-range reshape that does not fit in
  // one transaction to the block mode (the same profile, block by block).
  async function retryReshapeBuild(
    notice: TransactionNotice,
    options: { blocks?: boolean } = {},
  ) {
    if (
      buildingOperation.current ||
      executingOperation.current ||
      busy ||
      !account ||
      account.address !== notice.wallet ||
      notice.operationId ||
      !notice.error ||
      notice.retryInput?.action !== "reshape"
    )
      return;
    const pending = pendingPositionOperation(
      operations,
      notice.wallet,
      notice.retryInput.position || "",
    );
    if (pending) {
      updateTransactionNotice(notice.key, {
        operationId: pending.id,
        error: undefined,
      });
      resume(pending);
      return;
    }
    buildingOperation.current = true;
    setBusy(true);
    const retryInput: OperationInput = options.blocks
      ? { ...notice.retryInput, reshapeMode: "blocks" }
      : { ...notice.retryInput };
    updateTransactionNotice(notice.key, {
      error: undefined,
      retryInput,
      ...(options.blocks
        ? { label: notice.label.replace("Faixa inteira", "Por blocos") }
        : {}),
    });
    setExecutionActivity({
      phase: "building",
      wallet: notice.wallet,
      startedAt: Date.now(),
    });
    setExecutionUpdatedAt(0);
    setExecutionConnectionError(false);
    try {
      const op = await api<Operation>("plans", retryInput);
      if (
        connectedAddress.current !== notice.wallet ||
        op.wallet !== notice.wallet
      )
        return;
      setCurrentOp(op);
      setOperations((items) => [
        op,
        ...items.filter((item) => item.id !== op.id),
      ]);
      await execute(op, notice.key);
    } catch (error) {
      updateTransactionNotice(notice.key, {
        error:
          error instanceof Error
            ? error.message
            : "Falha ao recalcular reshape.",
      });
    } finally {
      buildingOperation.current = false;
      setExecutionActivity(null);
      setBusy(false);
    }
  }
  async function buildPlan() {
    if (buildingOperation.current || executingOperation.current) return;
    // The wizard stays open with the reason: nothing typed is lost.
    if (depositProblem) {
      setError(depositProblem);
      return;
    }
    buildingOperation.current = true;
    // "Coletar + vender" stops at its review (each sale and its minimum in
    // SOL): only "Executar operação" sends it. With ⚡ Modo rápido on it goes
    // out like every other operation (unreadable setting: the review).
    const fast =
      claimSale &&
      (await api<OpeningSettings>("opening-settings").then(
        (settings) => !!settings.fastOpen,
        () => false,
      ));
    const reviewFirst = claimSale && !fast;
    const reviewBuild = reviewFirst ? { discarded: false } : null;
    claimReviewBuild.current = reviewBuild;
    const noticeKey = crypto.randomUUID();
    if (!reviewFirst) {
      setTransactionNotices((items) => [
        ...items,
        {
          key: noticeKey,
          wallet: account?.address || "",
          label: `${actionNames[wizard || ""] || "Operação"}${selected ? ` · ${selected.name}` : ""}`,
        },
      ]);
      setWizard(null);
    }
    setExecutionActivity({
      phase: "building",
      wallet: account?.address || "",
      startedAt: Date.now(),
    });
    setExecutionUpdatedAt(0);
    setExecutionConnectionError(false);
    setBusy(true);
    setError("");
    try {
      if (!account)
        throw new Error(
          "Conecte uma carteira ou abra o cofre antes de operar.",
        );
      if (!wizard) throw new Error("Selecione uma operação.");
      if (zapLimitError) throw new Error(zapLimitError);
      // The close of a move that reopens with automations starts only when
      // the global pause can be read (move-reopen.ts): nothing planned yet.
      if (wizard === "close" && afterAction === "reposition" && movePlan) {
        const refusal = moveStartRefusal(
          movePlan,
          carriesAutomation(movePlan)
            ? await readAutomationPause(readGlobalPause)
            : false,
          // The reopen would be an opening of an allowlisted token, which
          // needs the risk notice read: refused before anything is closed.
          selectedPosition
            ? hookRiskSymbolsOf([
                selectedPosition.pool.x,
                selectedPosition.pool.y,
              ])
            : [],
        );
        if (refusal) throw new Error(refusal);
      }
      const input: OperationInput = {
        action: wizard,
        zapOut:
          (wizard === "close" && zapOut && afterAction !== "reposition") ||
          claimSale,
        ...(zapOut ? zapOutLimits(zapMaxImpact, zapMinSol).request : {}),
        slippageBps: slippage,
        priorityFeeLamports: priority,
      };
      if (wizard === "swap") {
        const depositX = decimalAmount(amountX);
        if (!tokenX || !tokenY || tokenX === tokenY || !(Number(depositX) > 0))
          throw new Error("Informe os mints e uma quantidade positiva.");
        Object.assign(input, {
          inputMint: tokenX,
          outputMint: tokenY,
          swapAmount: depositX,
          pool: selected?.address,
          position: selectedPosition?.address,
        });
      } else {
        if (!selected) throw new Error("Escolha uma pool.");
        input.pool = selected.address;
        if (selectedPosition) input.position = selectedPosition.address;
        if (wizard === "reposition") {
          input.manualReposition = true;
          input.strategy = strategy;
        }
        if (wizard === "reshape") {
          if (!selectedPosition)
            throw new Error("Escolha uma posição existente.");
          Object.assign(input, {
            strategy,
            reshapeMode,
            minBin: selectedPosition.minBin,
            maxBin: selectedPosition.maxBin,
          });
        }
        if (wizard === "open" || wizard === "add") {
          const depositX = decimalAmount(amountX);
          const depositY = decimalAmount(amountY);
          if (!range)
            throw new Error("A faixa precisa conter pelo menos um bin.");
          if (
            wizard === "open" &&
            range.maxBin - range.minBin + 1 > config.maxInitialBins
          )
            throw new Error(
              `Reduza a faixa para até ${config.maxInitialBins} bins por posição.`,
            );
          toAtomic(depositX, selected.x.decimals);
          toAtomic(depositY, selected.y.decimals);
          const active =
            selected.activeId ??
            selectedPosition?.activeId ??
            priceBin(
              selected.price,
              selected.binStep,
              selected.x.decimals,
              selected.y.decimals,
              "down",
            );
          if (range.maxBin < active && Number(depositX) > 0)
            throw new Error(
              `Abaixo do bin ativo, deposite somente ${selected.y.symbol}.`,
            );
          if (range.minBin > active && Number(depositY) > 0)
            throw new Error(
              dollarAddOf(selected, usdcWorld).kind === "sol"
                ? `Acima do bin ativo, deposite somente ${selected.x.symbol}.`
                : "A faixa da posição está toda acima do preço: ali só entra o token, e nas pools em dólar (USDC) o depósito é só USDC, abaixo do preço. Espere o preço voltar para a faixa.",
            );
          if (!(Number(depositX) > 0 || Number(depositY) > 0))
            throw new Error("Informe capital em pelo menos um token.");
          if (hookPending)
            throw new Error(
              `${HOOK_RISK_TITLE}: leia o aviso e toque em "Entendi o risco" antes de enviar.`,
            );
          const dollarJudged = dollarOpeningOf(selected, usdcWorld);
          if (dollarJudged.kind !== "sol") {
            if (wizard === "add") {
              // USDC only, below the price, in the position's own range,
              // signed by the vault (the server judges it again).
              const addNow = dollarAddOf(selected, usdcWorld);
              if (addNow.kind !== "ready")
                throw new Error(
                  addNow.kind === "sol" ? USDC_PANEL_TEXTS.add : addNow.message,
                );
              if (signingModeRef.current !== "vault")
                throw new Error(DOLLAR_ADD_VAULT);
              if (Number(depositX) > 0) throw new Error(USDC_PANEL_TEXTS.add);
              const addProblem = quoteAmountProblem(amountY, addNow.maxOpenUsd);
              if (addProblem) throw new Error(addProblem);
            }
            if (wizard === "open") {
              if (dollarJudged.kind !== "ready")
                throw new Error(dollarJudged.message);
              if (signingModeRef.current !== "vault")
                throw new Error(DOLLAR_OPEN_VAULT);
              const amountProblem = autoGrid
                ? quoteAmountProblem(amountY, dollarJudged.maxOpenUsd)
                : Number(depositY) > 0
                  ? quoteAmountProblem(depositY)
                  : undefined;
              if (amountProblem) throw new Error(amountProblem);
            }
          }
          // A SOL-TOKEN pool's Auto Grid: SOL (token X) only above the
          // price, the grid mirrored (grid-mirror.ts). Only the grid there.
          const solFirstGrid =
            !!autoGrid &&
            (rangeMode === "ask" || rangeMode === "room") &&
            gridSolSide({ mintX: selected.x.mint, mintY: selected.y.mint }) ===
              "x";
          if (
            wizard === "open" &&
            rangeMode === "room" &&
            !autoGrid &&
            (range.minBin >= active || range.maxBin <= active)
          )
            throw new Error(
              "O preço saiu da faixa. Atualize o preço e confira a faixa.",
            );
          const followOpening =
            wizard === "open" &&
            signingModeRef.current === "vault" &&
            followRange &&
            (solFirstGrid ||
              ((rangeMode === "bid" || (!!autoGrid && rangeMode === "room")) &&
                (selected.y.mint === SOL ||
                  // The dollar grid's own follower; a plain dollar
                  // position carries none.
                  (!!autoGrid &&
                    dollarOpeningOf(selected, usdcWorld).kind === "ready"))));
          Object.assign(input, {
            // The tolerance the wizard showed for this pool.
            slippageBps: depositTolerance(selected.binStep).bps,
            strategy,
            minBin: range.minBin,
            maxBin: range.maxBin,
            amountX: depositX,
            amountY: depositY,
            ...(wizard === "open" &&
            parallelOpening &&
            range.maxBin - range.minBin + 1 > 70 &&
            range.maxBin - range.minBin + 1 <= 525
              ? { openingMode: "parallel" }
              : {}),
            ...(followOpening && !autoGrid
              ? { followLimits, followAnchorBin: active }
              : {}),
            followRange: followOpening,
            // Its own range, Bid-Ask and follower (execution.ts).
            ...(followOpening && autoGrid ? { autoGrid } : {}),
            // One token alone in a range that goes past the price; a grid
            // says it with its own setting (headroom.ts).
            ...(wizard === "open" && rangeMode === "room" && !followOpening
              ? { headroom: true, openingMode: undefined }
              : {}),
            ...(hookSymbols.length ? { acceptHookRisk: true } : {}),
          });
        }
        if (wizard === "remove") {
          input.removeBps = Math.round(removePct * 100);
          if (removePart !== "all") {
            const part = selectedPosition
              ? removePartRange(selectedPosition, removePart)
              : undefined;
            if (!part)
              throw new Error(
                removePart === "above"
                  ? "Não há bins acima do preço nesta posição agora."
                  : "Não há bins abaixo do preço nesta posição agora.",
              );
            input.removeFromBin = part.from;
            input.removeToBin = part.to;
          }
        }
      }
      {
        if (
          wizard === "open" &&
          signingModeRef.current === "vault" &&
          !input.autoGrid &&
          // A dollar pool arms its TP/SL later, on the position.
          dollarOpeningOf(selected, usdcWorld).kind === "sol"
        )
          input.exitTrigger = exitTriggerDraftConfig(
            exitDraft,
            {
              slippageBps: slippage,
              // A new TP/SL: the fee the bot's Ajustes give new rules (the
              // engine's default when unknown), as the field's placeholder
              // says.
              priorityFeeLamports:
                newExitFeeLamports ??
                defaultExitTriggerLimits.priorityFeeLamports,
            },
            { poolFeePercent: selected?.fee },
          );
        if (wizard === "open" && signingModeRef.current === "external")
          input.position = (await walletSigning()).newExternalPosition(
            account.address,
          );
        if (input.action === "reshape")
          updateTransactionNotice(noticeKey, { retryInput: { ...input } });
        const op = await api<Operation>("plans", input);
        if (exitWalletRef.current !== op.wallet) return;
        if (wizard === "open" && selected)
          saveLastRange(() => localStorage, { rangeMode, lower, upper });
        if (wizard === "open" && selected && !input.autoGrid)
          saveLastOpening(() => localStorage, {
            pool: selected.address,
            name: selected.name,
            strategy,
            rangeMode,
            lower,
            upper,
            amountX,
            amountY,
          });
        // A swap started from a deposit wizard leads back to it.
        setSwapReturn((back) => bindSwapReturn(back, op));
        // Closed while it was planned: released now, never left pausing the
        // TP/SL and follower until its expiry.
        if (reviewBuild?.discarded) {
          void cancelPending(op);
          return;
        }
        setCurrentOp(op);
        setOperations((prev) => [op, ...prev]);
        setStep(wizard === "open" ? 4 : 1);
        if (reviewFirst) return;
        const reopen =
          wizard === "close" && afterAction === "reposition" && movePlan
            ? movePlan
            : null;
        await execute(op, noticeKey);
        if (reopen)
          void reopenAfterClose(
            op,
            String(op.details.name || selected?.name || "posição"),
            reopen,
          );
      }
    } catch (e) {
      let message =
        e instanceof Error ? e.message : "Falha ao preparar operação.";
      // Closing and reopening cannot ask for the risk notice of an
      // allowlisted token after the close: that move does not start (the
      // error is reported like any build failure, nothing was signed).
      const hookMove =
        wizard === "reposition" &&
        selectedPosition &&
        isComputeLimitError(message)
          ? hookRiskSymbolsOf([
              selectedPosition.pool.x,
              selectedPosition.pool.y,
            ])
          : [];
      if (hookMove.length) message = hookMoveRefusal(hookMove);
      // Nothing was signed. A range too wide for one atomic rebalance moves
      // by closing and reopening: open the close review with the new range
      // planned (same width right below the price, same preset, its SOL).
      if (
        !hookMove.length &&
        wizard === "reposition" &&
        selectedPosition &&
        isComputeLimitError(message)
      ) {
        setTransactionNotices((items) =>
          items.filter((item) => item.key !== noticeKey),
        );
        setCurrentOp(null);
        setWizard("close");
        setAfterAction("reposition");
        setMovePlan(
          movePlanFor(
            selectedPosition,
            strategy,
            {
              exit: exitRules.find(
                (r) => r.position === selectedPosition.address,
              ),
              follower: followers.find(
                (r) => r.position === selectedPosition.address,
              ),
            },
            config.network === "mainnet-beta" && config.jupiterConfigured,
          ),
        );
        setStep(0);
        return;
      }
      if (reviewFirst) setError(message);
      else updateTransactionNotice(noticeKey, { error: message });
    } finally {
      if (claimReviewBuild.current === reviewBuild)
        claimReviewBuild.current = null;
      buildingOperation.current = false;
      setExecutionActivity(null);
      setBusy(false);
    }
  }
  // Second half of "Mover faixa" for a range too wide to move atomically:
  // once the reviewed close confirms, open the planned position (same width
  // right below the then-current price, same preset, the SOL it held), with
  // the slippage and priority limits approved for the close. Nothing opens if
  // the close is cancelled, the wallet changes or it does not finish.
  async function reopenAfterClose(
    close: Operation,
    name: string,
    plan: NonNullable<typeof movePlan>,
  ) {
    const wallet = close.wallet;
    const noticeKey = crypto.randomUUID();
    setTransactionNotices((items) => [
      ...items,
      { key: noticeKey, wallet, label: `Reabrir faixa · ${name}` },
    ]);
    const stop = (error: string) =>
      updateTransactionNotice(noticeKey, { error });
    const pause = (ms: number) =>
      new Promise((resolve) => setTimeout(resolve, ms));
    const deadline = Date.now() + 15 * 60 * 1000;
    for (;;) {
      if (exitWalletRef.current !== wallet)
        return stop("A carteira mudou; a nova posição não foi aberta.");
      const current = await api<Operation>(`operation/${close.id}`).catch(
        () => null,
      );
      if (current?.status === "completed") break;
      if (current?.status === "cancelled" || current?.cancelledAt)
        return stop(
          "O encerramento foi cancelado; a nova posição não foi aberta.",
        );
      if (Date.now() > deadline)
        return stop(
          "O encerramento não foi concluído a tempo; a nova posição não foi aberta. Confira o histórico e abra a posição manualmente.",
        );
      await pause(3000);
    }
    if (signingModeRef.current !== "vault")
      return stop(
        "Encerramento concluído. Com carteira externa, abra a nova posição manualmente.",
      );
    while (buildingOperation.current || executingOperation.current)
      await pause(500);
    buildingOperation.current = true;
    let op: Operation;
    try {
      const { pool } = await api<{ pool: Pool }>(`pool/${close.input.pool}`);
      if (pool.activeId === undefined)
        throw new Error(
          "Bin ativo indisponível; abra a nova posição manualmente.",
        );
      // With the global pause on (or unreadable: the engine counts it as
      // on), an opening that arms automations is refused: the position
      // reopens without them, and says so.
      const pause = carriesAutomation(plan)
        ? await readAutomationPause(readGlobalPause)
        : false;
      const paused = carriesAutomation(plan) && reopenWithoutAutomations(pause);
      if (exitWalletRef.current !== wallet)
        return stop("A carteira mudou; a nova posição não foi aberta.");
      if (paused)
        updateTransactionNotice(noticeKey, {
          label: `Reabrir faixa · ${name} · sem TP/SL e acompanhamento (${pause === undefined ? "estado das automações ilegível" : "pausa global das automações"})`,
        });
      const input = reopenInput(
        plan,
        { address: pool.address, activeId: pool.activeId },
        close.input,
        paused,
      );
      op = await api<Operation>("plans", input);
      if (exitWalletRef.current !== op.wallet) return;
      setOperations((prev) => [op, ...prev]);
      setCurrentOp(op);
    } catch (e) {
      return stop(
        e instanceof Error ? e.message : "Falha ao preparar a nova posição.",
      );
    } finally {
      buildingOperation.current = false;
    }
    await execute(op, noticeKey);
  }
  return { buildPlan, fastReshape, retryReshapeBuild, zapIn };
}
