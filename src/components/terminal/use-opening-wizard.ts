"use client";
import type { OpeningRangeMode } from "@/lib/headroom";
import type { SmartCopyTarget } from "../smart-wallets";
import { withListMetrics } from "@/lib/opening-pool";
import { copyRange, type SmartPool } from "@/lib/smart-wallet-view";
import { gridName, type AutoGridSettings } from "@/lib/auto-grid-policy";
import {
  editOpening,
  gridOffNotice,
  stepAfterGridOff,
  toggleAutoGrid,
  type GridToggle,
  type OpeningEdit,
} from "../auto-grid-toggle";
import {
  keepBoundReturn,
  returnPosition,
  type DepositWizard,
  type SwapReturn,
} from "../swap-return";
import {
  createExitTriggerDraft,
  type ExitTriggerDraft,
} from "../position-exit-control";
import { RANGE_TAB, startingRangeNotice } from "../opening-option";
import {
  readLastOpening,
  readLastRange,
  repeatRefusal,
  repeatUnreadable,
  startingRange,
  type LastOpening,
} from "../last-opening";
import { dollarOpeningOf, type UsdcWorldLite } from "../usdc-ui";
import { defaultFollowLimits } from "@/lib/range-follow-budget";
import { api } from "@/lib/terminal-api";
import { SOL, USDC } from "@/lib/tokens";
import { gridSolSide } from "@/lib/grid-mirror";
import { readOpenStrategy, strategyLabels } from "@/lib/strategies";
import { openingOfSim } from "@/lib/opening-bridge";
import type { SimStrategy } from "@/lib/simulator";
import { tokenIsInverted } from "@/lib/token-side";
import type {
  Pool,
  Position,
  OperationInput,
  Operation,
  FollowLimits,
  Strategy,
  Action,
} from "@/lib/types";
import type { DepositFields } from "./terminal-helpers";
import { useState } from "react";
import type { Dispatch, RefObject, SetStateAction } from "react";
import type { DualForm } from "@/lib/auto-grid-dual-view";
import type { DualOpeningResult } from "@/lib/auto-grid-dual-result-view";
import type { MovePlan } from "../move-reopen";

/** Opening and filling the wizard: openWizard, the pool chosen or read fresh
 * (Repetir última abertura, a smart wallet's pool, Copiar), Continuar
 * depósito, and the opening's Auto Grid toggle and the fields it governs. */
export function useOpeningWizard({
  signingMode,
  account,
  afterAction,
  buildingOperation,
  config,
  executingOperation,
  gridState,
  lastOpening,
  notify,
  poolRead,
  positions,
  selected,
  setAfterAction,
  setAmountX,
  setAmountY,
  setAutoGridState,
  setBusy,
  setCurrentOp,
  setDualRestore,
  setDualResult,
  setError,
  setExecutionConnectionError,
  setExecutionUpdatedAt,
  setExitDraft,
  setFollowLimits,
  setFollowRange,
  setGridFitNotice,
  setGridNotice,
  setLastOpening,
  setLower,
  setMovePlan,
  setOpeningTab,
  setParallelOpening,
  setRangeMode,
  setRangeNotice,
  setRemovePct,
  setRemovePart,
  setReshapeMode,
  setSelected,
  setSelectedPosition,
  setStep,
  setStrategy,
  setSwapReturn,
  setTokenX,
  setTokenY,
  setUpper,
  setWalletDialog,
  setWizard,
  setZapMaxImpact,
  setZapMinSol,
  setZapOut,
  upper,
  usdcWorld,
}: {
  signingMode: "vault" | "external";
  account: { address: string } | null;
  afterAction: "reposition" | "sell" | null;
  buildingOperation: RefObject<boolean>;
  config: {
    network: string;
    maxInitialBins: number;
    jupiterConfigured: boolean;
    rpcConfigured: boolean;
    storage: string;
  };
  executingOperation: RefObject<boolean>;
  gridState: RefObject<GridToggle<ExitTriggerDraft> | null>;
  lastOpening: LastOpening | undefined;
  notify: (text: string) => void;
  poolRead: RefObject<AbortController | null>;
  positions: Position[];
  selected: Pool | null;
  setAfterAction: Dispatch<SetStateAction<"reposition" | "sell" | null>>;
  setAmountX: Dispatch<SetStateAction<string>>;
  setAmountY: Dispatch<SetStateAction<string>>;
  setAutoGridState: Dispatch<SetStateAction<AutoGridSettings | null>>;
  setBusy: Dispatch<SetStateAction<boolean>>;
  setCurrentOp: Dispatch<SetStateAction<Operation | null>>;
  setDualRestore: Dispatch<SetStateAction<DualForm | undefined>>;
  setDualResult: Dispatch<SetStateAction<DualOpeningResult | null>>;
  setError: Dispatch<SetStateAction<string>>;
  setExecutionConnectionError: Dispatch<SetStateAction<boolean>>;
  setExecutionUpdatedAt: Dispatch<SetStateAction<number>>;
  setExitDraft: Dispatch<SetStateAction<ExitTriggerDraft>>;
  setFollowLimits: Dispatch<SetStateAction<FollowLimits>>;
  setFollowRange: Dispatch<SetStateAction<boolean>>;
  setGridFitNotice: Dispatch<SetStateAction<string>>;
  setGridNotice: Dispatch<SetStateAction<string>>;
  setLastOpening: Dispatch<SetStateAction<LastOpening | undefined>>;
  setLower: Dispatch<SetStateAction<number>>;
  setMovePlan: Dispatch<SetStateAction<MovePlan | null>>;
  setOpeningTab: Dispatch<SetStateAction<string | undefined>>;
  setParallelOpening: Dispatch<SetStateAction<boolean>>;
  setRangeMode: Dispatch<SetStateAction<OpeningRangeMode>>;
  setRangeNotice: Dispatch<SetStateAction<string>>;
  setRemovePct: Dispatch<SetStateAction<number>>;
  setRemovePart: Dispatch<SetStateAction<"all" | "above" | "below">>;
  setReshapeMode: Dispatch<SetStateAction<"full" | "blocks">>;
  setSelected: Dispatch<SetStateAction<Pool | null>>;
  setSelectedPosition: Dispatch<SetStateAction<Position | null>>;
  setStep: Dispatch<SetStateAction<number>>;
  setStrategy: Dispatch<SetStateAction<Strategy>>;
  setSwapReturn: Dispatch<SetStateAction<SwapReturn<DepositFields> | null>>;
  setTokenX: Dispatch<SetStateAction<string>>;
  setTokenY: Dispatch<SetStateAction<string>>;
  setUpper: Dispatch<SetStateAction<number>>;
  setWalletDialog: Dispatch<SetStateAction<boolean>>;
  setWizard: Dispatch<SetStateAction<Action | null>>;
  setZapMaxImpact: Dispatch<SetStateAction<string>>;
  setZapMinSol: Dispatch<SetStateAction<string>>;
  setZapOut: Dispatch<SetStateAction<boolean>>;
  upper: number;
  usdcWorld: UsdcWorldLite;
}) {
  /** Sets the opening's Auto Grid and the fields it governs. */
  function applyGrid(
    next: GridToggle<ReturnType<typeof createExitTriggerDraft>>,
  ) {
    gridState.current = next;
    setAutoGridState(next.grid);
    setRangeMode(next.fields.rangeMode);
    setLower(next.fields.lower);
    setStrategy(next.fields.strategy);
    setFollowRange(next.fields.followRange);
    setExitDraft(next.fields.exitDraft);
    setParallelOpening(next.fields.parallelOpening);
    setAmountX(next.fields.amountX);
    if (next.fields.upper !== undefined) setUpper(next.fields.upper);
    if (next.fields.amountY !== undefined) setAmountY(next.fields.amountY);
  }
  /** Turning the opening's Auto Grid on sets what it implies: SOL only below
   * the price, its width, Bid-Ask, its follower, and no TP/SL. Turning it
   * off gives back the fields as they were before (auto-grid-toggle.ts);
   * one a link turned on goes back to the range step to show them. */
  function setAutoGrid(
    value: AutoGridSettings | null,
    options: { linked?: boolean } = {},
  ) {
    const state = gridState.current;
    if (!state) return;
    applyGrid(
      toggleAutoGrid(state, value, createExitTriggerDraft(), {
        ...options,
        // SOL as token X: the grid sits above the price (grid-mirror.ts).
        solFirst:
          !!selected &&
          gridSolSide({ mintX: selected.x.mint, mintY: selected.y.mint }) ===
            "x",
      }),
    );
    if (value) setGridNotice("");
    else setGridFitNotice("");
    if (!value && state.grid && state.linked) {
      setStep((current) => stepAfterGridOff(state, current));
      setOpeningTab(RANGE_TAB);
      setGridNotice(
        gridOffNotice("link", gridName(state.grid && { settings: state.grid })),
      );
    }
  }
  /** An edit of the distribution or the range (steps 1–2): with the Auto
   * Grid on, one that changes them turns it off first and says so. */
  function editOpeningFields(edit: OpeningEdit) {
    const state = gridState.current;
    if (!state) return;
    const next = editOpening(state, edit, createExitTriggerDraft());
    applyGrid(next.state);
    if (next.notice) setGridNotice(next.notice);
  }
  /** "Atualizar preço" is reading. */
  const [priceReading, setPriceReading] = useState(false);
  async function choosePool(pool: Pool) {
    poolRead.current?.abort();
    const controller = new AbortController();
    poolRead.current = controller;
    // The pool this wizard had before (back from the amount screen).
    const previous = selected;
    setSelected(pool);
    // Another pool: an Auto Grid chosen for the previous one goes off first.
    if (gridState.current?.grid) {
      setAutoGrid(null);
      setGridNotice(
        gridOffNotice("pool", gridName({ settings: gridState.current.grid })),
      );
    }
    // A second pool in the same wizard keeps the range chosen here (the
    // fields on screen, the ones from before the Auto Grid if it just went
    // off), still judged against the new pool; the first one starts from the
    // range stored in the browser. The amounts typed in the previous pool's
    // tokens go: they mean other tokens now.
    const shown = gridState.current?.fields;
    const lastRange =
      previous && shown
        ? { rangeMode: shown.rangeMode, lower: shown.lower, upper }
        : readLastRange(() => localStorage);
    if (previous && previous.x.mint !== pool.x.mint) setAmountX("");
    if (previous && previous.y.mint !== pool.y.mint) setAmountY("");
    const start = startingRange(
      lastRange,
      pool,
      config.maxInitialBins,
      Math.min(5, (pool.binStep * (config.maxInitialBins - 2)) / 200),
    );
    setRangeNotice(startingRangeNotice(lastRange, start));
    setLower(start.lower);
    setUpper(start.upper);
    setRangeMode(start.rangeMode);
    setError("");
    {
      setBusy(true);
      try {
        const d = await api<{
          pool: Pool;
        }>(`pool/${pool.address}`, undefined, controller.signal);
        if (controller.signal.aborted) return;
        setSelected(withListMetrics(d.pool, pool));
        // Straight to the amount; a pool the dollar world refuses stays on
        // the first screen, with the reason.
        const judged = dollarOpeningOf(d.pool, usdcWorld).kind;
        setStep(judged === "sol" || judged === "ready" ? 3 : 0);
      } catch (e) {
        if (controller.signal.aborted) return;
        setSelected(null);
        setStep(0);
        setError(e instanceof Error ? e.message : "Falha na leitura on-chain.");
      } finally {
        if (poolRead.current === controller) {
          poolRead.current = null;
          setBusy(false);
        }
      }
    }
  }
  /** "Atualizar preço" of the deposit step: the pool read again under the
   * fields as they are. The percentages stay, the range follows the price;
   * nothing is reviewed from the old one meanwhile. */
  async function readPriceNow() {
    const pool = selected;
    if (!pool || poolRead.current) return;
    const controller = new AbortController();
    poolRead.current = controller;
    setPriceReading(true);
    setError("");
    try {
      const read = await api<{ pool: Pool }>(
        `pool/${pool.address}`,
        undefined,
        controller.signal,
      );
      if (controller.signal.aborted) return;
      setSelected((now) =>
        now?.address === pool.address ? withListMetrics(read.pool, now) : now,
      );
    } catch (e) {
      if (controller.signal.aborted) return;
      setError(
        `Preço não atualizado: ${e instanceof Error ? e.message : "falha na leitura on-chain."}`,
      );
    } finally {
      setPriceReading(false);
      if (poolRead.current === controller) poolRead.current = null;
    }
  }
  /** "Repetir última abertura": the pool read fresh, then the last opening's
   * fields on the second screen. It fills the form and nothing else: no plan
   * is asked for here, sending stays with "Revisar" and then "Executar operação". */
  async function repeatLastOpening() {
    const last = lastOpening;
    if (!last) return;
    poolRead.current?.abort();
    const controller = new AbortController();
    poolRead.current = controller;
    setError("");
    setBusy(true);
    try {
      const { pool } = await api<{ pool: Pool }>(
        `pool/${last.pool}`,
        undefined,
        controller.signal,
      );
      if (controller.signal.aborted) return;
      const judged = dollarOpeningOf(pool, usdcWorld);
      const refusal = repeatRefusal(
        last,
        pool,
        config.maxInitialBins,
        judged.kind === "sol" || judged.kind === "ready"
          ? undefined
          : judged.message,
      );
      if (refusal) {
        setError(refusal);
        return;
      }
      if (gridState.current?.grid) setAutoGrid(null);
      setSelected(pool);
      setStrategy(last.strategy);
      setRangeMode(last.rangeMode);
      setLower(last.lower);
      setUpper(last.upper);
      setAmountX(last.amountX);
      setAmountY(last.amountY);
      setStep(3);
    } catch (e) {
      if (controller.signal.aborted) return;
      setError(
        repeatUnreadable(
          last,
          e instanceof Error ? e.message : "falha na leitura on-chain.",
        ),
      );
    } finally {
      if (poolRead.current === controller) {
        poolRead.current = null;
        setBusy(false);
      }
    }
  }
  function openWizard(
    action: OperationInput["action"],
    pool?: Pool,
    position?: Position,
    follow?: typeof afterAction,
  ): boolean {
    if (buildingOperation.current || executingOperation.current) return false;
    // A saved wallet's position (outside-wallet.ts): no key for it here. Its
    // card has no action to get this far; this is the second lock.
    if (position?.outside) return false;
    // A new wizard starts without the last dual opening's result or form.
    setDualResult(null);
    setDualRestore(undefined);
    setZapOut(false);
    setZapMaxImpact("");
    setZapMinSol("");
    setReshapeMode("full");
    setFollowLimits(defaultFollowLimits);
    const width = pool
      ? Math.min(5, (pool.binStep * (config.maxInitialBins - 2)) / 200)
      : 5;
    setLastOpening(
      action === "open" ? readLastOpening(() => localStorage) : undefined,
    );
    setOpeningTab(undefined);
    // An opening starts from the last range used, when this pool can take it.
    const lastRange =
      action === "open" ? readLastRange(() => localStorage) : undefined;
    const start = startingRange(lastRange, pool, config.maxInitialBins, width);
    setRangeNotice(startingRangeNotice(lastRange, start));
    // A fresh wizard: no Auto Grid and nothing saved for one, written to
    // gridState at once (the `?autogrid=` link turns it on right after).
    applyGrid({
      grid: null,
      saved: null,
      fields: {
        rangeMode: start.rangeMode,
        lower: start.lower,
        strategy:
          action === "add" || action === "reshape" || action === "reposition"
            ? position?.strategy || "spot"
            : action === "open"
              ? (readOpenStrategy(() => localStorage) ?? "spot")
              : "spot",
        followRange: true,
        exitDraft: createExitTriggerDraft(),
        parallelOpening: false,
        amountX: "",
      },
    });
    setGridNotice("");
    setGridFitNotice("");
    setWizard(action);
    setStep(action === "open" ? (pool ? 3 : 0) : 0);
    setSelected(pool || null);
    setSelectedPosition(position || null);
    setCurrentOp(null);
    setExecutionUpdatedAt(0);
    setExecutionConnectionError(false);
    setError("");
    setAmountY("");
    setUpper(start.upper);
    setRemovePct(100);
    setRemovePart("all");
    setAfterAction(follow || null);
    setMovePlan(null);
    setSwapReturn(keepBoundReturn);
    if (action === "swap") {
      setTokenX(
        pool ? (pool.x.mint === SOL ? pool.y.mint : pool.x.mint) : USDC,
      );
      setTokenY(SOL);
      setAmountX("");
    }
    return true;
  }
  /** "Continuar depósito": back to the deposit wizard the swap was started
   * from, exactly as it was (its action and position, range, TP/SL,
   * follower limits, Auto Grid and amounts), over a fresh read of the pool
   * (the price moved meanwhile). */
  async function returnToDeposit(back: DepositWizard<DepositFields>) {
    setBusy(true);
    let pool = back.pool;
    try {
      pool = (await api<{ pool: Pool }>(`pool/${back.pool.address}`)).pool;
    } catch {
      /* The pool as the wizard had it. */
    } finally {
      setBusy(false);
    }
    const position = returnPosition(back, positions);
    if (!openWizard(back.action, pool, position ?? undefined)) return;
    setSwapReturn(null);
    applyGrid(back.fields.grid);
    setUpper(back.fields.upper);
    setFollowLimits(back.fields.followLimits);
    setAmountY(back.fields.amountY);
    setStep(back.step);
  }
  /** A smart wallet's pool in the opening wizard, read fresh. */
  async function smartPoolWizard(address: string) {
    if (!account) {
      setWalletDialog(true);
      return undefined;
    }
    try {
      const { pool } = await api<{ pool: Pool }>(`pool/${address}`);
      if (!openWizard("open", pool)) {
        notify("Uma operação está sendo preparada. Tente de novo ao terminar.");
        return undefined;
      }
      return pool;
    } catch (e) {
      notify(e instanceof Error ? e.message : "Não foi possível abrir a pool.");
      return undefined;
    }
  }
  async function openSmartPool(pool: SmartPool) {
    await smartPoolWizard(pool.address);
  }
  /** "Copiar": the same pool, range (as % of the price now) and estimated
   * distribution; the amount, review and signature stay with the owner. */
  async function copySmart(target: SmartCopyTarget) {
    const pool = await smartPoolWizard(target.pool.address);
    if (!pool) return;
    const range =
      target.minBin !== undefined && target.maxBin !== undefined
        ? copyRange(
            { minBin: target.minBin, maxBin: target.maxBin },
            {
              binStep: pool.binStep,
              xDecimals: pool.x.decimals,
              yDecimals: pool.y.decimals,
            },
            pool.price,
          )
        : undefined;
    if (range) {
      setRangeMode(range.mode);
      if (range.mode !== "ask") setLower(range.lower);
      if (range.mode !== "bid") setUpper(range.upper);
    }
    if (target.strategy) setStrategy(target.strategy);
    notify(
      range
        ? `Copiando ${target.label}: mesma faixa${range.gap > 0 ? ` (a original ficava a ${range.gap}% do preço; a cópia começa nele)` : ""}${target.strategy ? `, ${strategyLabels[target.strategy]} estimada` : ""}. Defina o valor e revise.`
        : `Pool de ${target.label} aberta; a faixa dela ainda não foi lida. Defina a faixa e o valor.`,
    );
  }
  /** The wizard's fields from a strategy in the owner's terms (the
   * Simulador's, a saved one): side, range, shape and follower, converted
   * for this pool (opening-bridge.ts). Returns what could not be carried. */
  function applyStrategy(pool: Pool, chosen: SimStrategy) {
    const { fields, notes } = openingOfSim(
      chosen,
      tokenIsInverted(pool),
      signingMode === "vault" &&
        pool.y.mint === SOL &&
        !gridState.current?.grid,
    );
    editOpeningFields({
      rangeMode: fields.rangeMode,
      lower: fields.lower,
      strategy: fields.strategy,
    });
    setUpper(fields.upper);
    setFollowRange(fields.followRange);
    return notes;
  }
  /** "Abrir com esta" (Simulador): the pool's Nova posição filled with the
   * strategy; the amount, review and signature stay with the owner. */
  async function openWithStrategy(address: string, chosen: SimStrategy) {
    const pool = await smartPoolWizard(address);
    if (!pool) return;
    const notes = applyStrategy(pool, chosen);
    notify(
      `Estratégia do Simulador aplicada em ${pool.name}: ${strategyLabels[chosen.shape]}, faixa convertida para a pool. Defina o valor e revise.${notes.length ? ` Atenção: ${notes.join("; ")}.` : ""}`,
    );
  }
  return {
    applyGrid,
    applyStrategy,
    choosePool,
    copySmart,
    openWithStrategy,
    editOpeningFields,
    openSmartPool,
    openWizard,
    priceReading,
    readPriceNow,
    repeatLastOpening,
    returnToDeposit,
    setAutoGrid,
    smartPoolWizard,
  };
}
