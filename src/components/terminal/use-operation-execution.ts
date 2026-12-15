"use client";
import { executeExternalOperation } from "@/lib/external-execution";
import { submitPreparedOperation } from "@/lib/direct-execution";
import {
  canRecalculateReshape,
  canRecalculatePendingReshape,
} from "../position-reshape";
import { rebindSwapReturn, type SwapReturn } from "../swap-return";
import {
  isDollarOpening,
  markDollarOpening,
  openingKind,
  type DollarOpeningMark,
} from "@/lib/world-panel";
import type {
  ExecutionPhase,
  ExecutionActivity,
} from "@/lib/execution-feedback";
import {
  AUTO_REQUOTE_MAX,
  nextRequoteMark,
  requoteChangeText,
  type RequoteMark,
} from "../exit-requote";
import { canRequoteExit } from "@/lib/exit-requote-policy";
import { api, TerminalConnectionError } from "@/lib/terminal-api";
import { mergeOperationView } from "@/lib/operation-view";
import type { Operation, Action, Pool, Position, Strategy } from "@/lib/types";
import {
  operationName,
  walletSigning,
  type DepositFields,
} from "./terminal-helpers";
import type { Dispatch, RefObject, SetStateAction } from "react";
import type { Account, TerminalWallet } from "@/lib/wallet-connection";
import type { DualForm } from "@/lib/auto-grid-dual-view";
import type { DualOpeningResult } from "@/lib/auto-grid-dual-result-view";
import type { MovePlan } from "../move-reopen";
import type { TransactionNotice } from "@/lib/transaction-notices";

/** Executing and reviewing an operation: execute (vault or external wallet),
 * the slippage retry, the Zap Out requote, prepare, the reshape
 * recalculations, cancel and resume. */
export function useOperationExecution({
  account,
  autoRequotes,
  buildingOperation,
  busy,
  connectedAddress,
  currentOp,
  currentOpRef,
  dollarOpening,
  executingOperation,
  externalSigner,
  notify,
  openWizard,
  poolList,
  positions,
  selected,
  selectedPosition,
  setAfterAction,
  setBusy,
  setCancellingId,
  setCurrentOp,
  setDualRestore,
  setDualResult,
  setError,
  setExecutionActivity,
  setExecutionConnectionError,
  setExecutionUpdatedAt,
  setMovePlan,
  setOperations,
  setPriority,
  setRequoteChange,
  setReshapeMode,
  setReviewClock,
  setSelected,
  setSelectedPosition,
  setSlippage,
  setStep,
  setStrategy,
  setSwapReturn,
  setTransactionNotices,
  setWizard,
  setZapMaxImpact,
  setZapMinSol,
  signingModeRef,
  updateTransactionNotice,
}: {
  account: { address: string } | null;
  autoRequotes: RefObject<number>;
  buildingOperation: RefObject<boolean>;
  busy: boolean;
  connectedAddress: RefObject<string | null>;
  currentOp: Operation | null;
  currentOpRef: RefObject<Operation | null>;
  dollarOpening: RefObject<DollarOpeningMark | undefined>;
  executingOperation: RefObject<boolean>;
  externalSigner: RefObject<{
    wallet: TerminalWallet;
    account: Account;
  } | null>;
  notify: (text: string) => void;
  openWizard: (
    action: Action,
    pool?: Pool | undefined,
    position?: Position | undefined,
    follow?: "reposition" | "sell" | null | undefined,
  ) => boolean;
  poolList: Pool[];
  positions: Position[];
  selected: Pool | null;
  selectedPosition: Position | null;
  setAfterAction: Dispatch<SetStateAction<"reposition" | "sell" | null>>;
  setBusy: Dispatch<SetStateAction<boolean>>;
  setCancellingId: Dispatch<SetStateAction<string | null>>;
  setCurrentOp: Dispatch<SetStateAction<Operation | null>>;
  setDualRestore: Dispatch<SetStateAction<DualForm | undefined>>;
  setDualResult: Dispatch<SetStateAction<DualOpeningResult | null>>;
  setError: Dispatch<SetStateAction<string>>;
  setExecutionActivity: Dispatch<SetStateAction<ExecutionActivity | null>>;
  setExecutionConnectionError: Dispatch<SetStateAction<boolean>>;
  setExecutionUpdatedAt: Dispatch<SetStateAction<number>>;
  setMovePlan: Dispatch<SetStateAction<MovePlan | null>>;
  setOperations: Dispatch<SetStateAction<Operation[]>>;
  setPriority: Dispatch<SetStateAction<number>>;
  setRequoteChange: Dispatch<SetStateAction<RequoteMark | null>>;
  setReshapeMode: Dispatch<SetStateAction<"full" | "blocks">>;
  setReviewClock: Dispatch<SetStateAction<number>>;
  setSelected: Dispatch<SetStateAction<Pool | null>>;
  setSelectedPosition: Dispatch<SetStateAction<Position | null>>;
  setSlippage: Dispatch<SetStateAction<number>>;
  setStep: Dispatch<SetStateAction<number>>;
  setStrategy: Dispatch<SetStateAction<Strategy>>;
  setSwapReturn: Dispatch<SetStateAction<SwapReturn<DepositFields> | null>>;
  setTransactionNotices: Dispatch<SetStateAction<TransactionNotice[]>>;
  setWizard: Dispatch<SetStateAction<Action | null>>;
  setZapMaxImpact: Dispatch<SetStateAction<string>>;
  setZapMinSol: Dispatch<SetStateAction<string>>;
  signingModeRef: RefObject<"vault" | "external">;
  updateTransactionNotice: (
    key: string,
    update: Partial<TransactionNotice>,
  ) => void;
}) {
  async function execute(source = currentOp, existingNoticeKey?: string) {
    if (!source || executingOperation.current) return;
    executingOperation.current = true;
    if (isDollarOpening(source))
      dollarOpening.current = markDollarOpening(
        positions,
        Date.now(),
        openingKind(source.input),
      );
    const noticeKey = existingNoticeKey || source.id;
    if (existingNoticeKey)
      updateTransactionNotice(noticeKey, {
        operationId: source.id,
        error: undefined,
      });
    else
      setTransactionNotices((items) => [
        ...items.filter((item) => item.operationId !== source.id),
        {
          key: noticeKey,
          wallet: source.wallet,
          operationId: source.id,
          label: `${operationName(source)} · ${String(source.details.name || selected?.name || "Transação")}`,
        },
      ]);
    setWizard(null);
    setExecutionActivity((previous) => ({
      phase: signingModeRef.current === "external" ? "preparing" : "vault",
      wallet: source.wallet,
      operationId: source.id,
      startedAt: previous?.startedAt || Date.now(),
    }));
    setExecutionConnectionError(false);
    setExecutionUpdatedAt(Date.now());
    const reportProgress = (phase: ExecutionPhase, prepared?: Operation) => {
      if (connectedAddress.current !== source.wallet) return;
      setExecutionActivity((previous) => ({
        phase,
        wallet: source.wallet,
        operationId: source.id,
        startedAt: previous?.startedAt || Date.now(),
      }));
      if (prepared) {
        setCurrentOp((prev) => mergeOperationView(prepared, prev || undefined));
        setOperations((prev) => [
          mergeOperationView(
            prepared,
            prev.find((op) => op.id === prepared.id),
          ),
          ...prev.filter((op) => op.id !== prepared.id),
        ]);
        setExecutionUpdatedAt(Date.now());
      }
    };
    setBusy(true);
    setError("");
    try {
      {
        if (!account)
          throw new Error(
            "Conecte uma carteira ou abra o cofre para executar.",
          );
        const signer = externalSigner.current;
        const external = signingModeRef.current === "external";
        const op = external
          ? await executeExternalOperation(
              source,
              () =>
                externalSigner.current === signer
                  ? connectedAddress.current
                  : null,
              (path, body) => api<Operation>(path, body),
              async (transactions, prepared) => {
                if (!signer)
                  throw new Error("Reconecte a carteira externa para assinar.");
                const signing = await walletSigning();
                return signing.signTransactions(
                  signer.wallet,
                  signer.account,
                  transactions,
                  prepared.network,
                  signing.externalPositionSigner(
                    prepared.wallet,
                    prepared.input.position,
                  ),
                );
              },
              reportProgress,
            )
          : await submitPreparedOperation(
              source,
              () =>
                signingModeRef.current === "vault"
                  ? connectedAddress.current
                  : null,
              (path, body) => api<Operation>(path, body),
            );
        if (connectedAddress.current !== op.wallet) return;
        setExecutionUpdatedAt(Date.now());
        setCurrentOp((prev) => mergeOperationView(op, prev || undefined));
        setOperations((prev) => [
          mergeOperationView(
            op,
            prev.find((o) => o.id === op.id),
          ),
          ...prev.filter((o) => o.id !== op.id),
        ]);
      }
    } catch (e) {
      updateTransactionNotice(noticeKey, {
        error: e instanceof Error ? e.message : "Falha ao executar.",
      });
      // A lost HTTP response must not invite another approval of an accepted batch.
      {
        try {
          const op = await api<Operation>(`operation/${source.id}`);
          if (connectedAddress.current === op.wallet) {
            if (
              e instanceof TerminalConnectionError &&
              op.steps.some((step) => step.signature)
            ) {
              updateTransactionNotice(noticeKey, { error: undefined });
              setExecutionUpdatedAt(Date.now());
              setExecutionConnectionError(false);
            }
            setCurrentOp((prev) => mergeOperationView(op, prev || undefined));
            setOperations((prev) => [
              mergeOperationView(
                op,
                prev.find((o) => o.id === op.id),
              ),
              ...prev.filter((o) => o.id !== op.id),
            ]);
          }
        } catch {
          /* Keep the error; the server still reconciles accepted signatures. */
        }
      }
    } finally {
      executingOperation.current = false;
      setExecutionActivity(null);
      setBusy(false);
    }
  }
  async function retrySlippage(
    source: Operation,
    noticeKey: string,
    slippageBps: number,
  ) {
    if (
      !source.reviewHash ||
      busy ||
      buildingOperation.current ||
      executingOperation.current
    )
      return;
    buildingOperation.current = true;
    setBusy(true);
    setWizard(null);
    updateTransactionNotice(noticeKey, { error: undefined });
    setExecutionActivity({
      phase: "building",
      wallet: source.wallet,
      operationId: source.id,
      startedAt: Date.now(),
    });
    try {
      const result = await api<{ operation: Operation; replaced: Operation }>(
        `operation/${source.id}/retry-slippage`,
        { reviewHash: source.reviewHash, slippageBps },
      );
      if (connectedAddress.current !== result.operation.wallet) return;
      setOperations((prev) => [
        result.operation,
        result.replaced,
        ...prev.filter(
          (op) => op.id !== result.operation.id && op.id !== result.replaced.id,
        ),
      ]);
      setCurrentOp(result.operation);
      setSwapReturn((back) =>
        rebindSwapReturn(back, result.replaced, result.operation),
      );
      updateTransactionNotice(noticeKey, { operationId: result.operation.id });
      buildingOperation.current = false;
      await execute(result.operation, noticeKey);
    } catch (error) {
      updateTransactionNotice(noticeKey, {
        error:
          error instanceof Error
            ? error.message
            : "Não foi possível atualizar a slippage.",
      });
    } finally {
      buildingOperation.current = false;
      setExecutionActivity(null);
      setBusy(false);
    }
  }
  /** `auto`: the review renewing itself (no toast; a manual tap restarts
   * the renewals in a row). */
  async function requoteExit(auto = false) {
    const source = currentOp;
    if (!source?.reviewHash || !canRequoteExit(source) || busy) return;
    if (auto) autoRequotes.current += 1;
    else autoRequotes.current = 0;
    setBusy(true);
    setError("");
    try {
      const result = await api<{ operation: Operation; replaced: Operation }>(
        `operation/${source.id}/requote-exit`,
        { reviewHash: source.reviewHash },
      );
      if (connectedAddress.current !== result.operation.wallet) return;
      // The screen moved on meanwhile (closed, another operation): the
      // answer is not its review anymore.
      if (currentOpRef.current?.id !== source.id) return;
      // A renewal that left the estimate as it was keeps the last mark (its
      // value is still the one on screen).
      const change = requoteChangeText(
        source.exitPreview,
        result.operation.exitPreview,
      );
      setRequoteChange((last) =>
        nextRequoteMark(last, source.id, result.operation.id, change),
      );
      setCurrentOp(result.operation);
      setReviewClock(Date.now());
      setOperations((prev) => [
        result.operation,
        result.replaced,
        ...prev.filter(
          (op) => op.id !== result.operation.id && op.id !== result.replaced.id,
        ),
      ]);
      if (!auto)
        notify(
          "Cotação atualizada. Confira os valores e execute quando estiver pronto.",
        );
    } catch (e) {
      // A renewal that failed stops renewing: the button is there.
      if (auto) autoRequotes.current = AUTO_REQUOTE_MAX;
      setError(
        e instanceof Error
          ? e.message
          : "Não foi possível recalcular a cotação.",
      );
    } finally {
      setBusy(false);
    }
  }
  async function prepare() {
    if (!currentOp) return;
    setBusy(true);
    setError("");
    try {
      const op = await api<Operation>(`operation/${currentOp.id}/prepare`, {});
      setCurrentOp(op);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Falha ao atualizar revisão.");
    } finally {
      setBusy(false);
    }
  }
  async function recalculatePendingReshape() {
    const source = currentOp;
    if (!source?.reviewHash || busy || !canRecalculatePendingReshape(source))
      return;
    setBusy(true);
    setError("");
    try {
      const result = await api<{ operation: Operation; replaced: Operation }>(
        `operation/${source.id}/requote-reshape`,
        { reviewHash: source.reviewHash },
      );
      if (connectedAddress.current !== result.operation.wallet) return;
      setCurrentOp(result.operation);
      setReviewClock(Date.now());
      setOperations((previous) => [
        result.operation,
        result.replaced,
        ...previous.filter(
          (op) => op.id !== result.operation.id && op.id !== result.replaced.id,
        ),
      ]);
      notify(
        "Blocos pendentes recalculados. Confira a nova distribuição antes de executar.",
      );
    } catch (error) {
      setError(
        error instanceof Error
          ? error.message
          : "Não foi possível recalcular os blocos pendentes.",
      );
    } finally {
      setBusy(false);
    }
  }
  async function recalculateReshape() {
    const source = currentOp;
    if (!source || busy || !canRecalculateReshape(source)) return;
    const position =
      positions.find((p) => p.address === source.input.position) ||
      (selectedPosition?.address === source.input.position
        ? selectedPosition
        : null);
    if (!position) {
      setError("Atualize as posições antes de recalcular a redistribuição.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const cancelled = await api<Operation>(
        `operation/${source.id}/cancel`,
        {},
      );
      if (connectedAddress.current !== cancelled.wallet) return;
      setOperations((previous) => [
        cancelled,
        ...previous.filter((op) => op.id !== cancelled.id),
      ]);
      if (!cancelled.cancelledAt || !canRecalculateReshape(cancelled)) {
        setCurrentOp(cancelled);
        throw new Error(
          "A operação mudou. Confira as assinaturas antes de preparar outra redistribuição.",
        );
      }
      openWizard("reshape", position.pool, position);
      setStrategy(source.input.strategy || "spot");
      setReshapeMode(source.input.reshapeMode === "blocks" ? "blocks" : "full");
      setSlippage(source.input.slippageBps);
      setPriority(source.input.priorityFeeLamports);
    } catch (error) {
      setError(
        error instanceof Error
          ? error.message
          : "Não foi possível cancelar a revisão anterior.",
      );
    } finally {
      setBusy(false);
    }
  }
  async function cancelPending(op: Operation) {
    setCancellingId(op.id);
    setError("");
    try {
      const cancelled = await api<Operation>(`operation/${op.id}/cancel`, {});
      if (connectedAddress.current !== cancelled.wallet) return;
      setCurrentOp((prev) => (prev?.id === cancelled.id ? cancelled : prev));
      setOperations((prev) => [
        cancelled,
        ...prev.filter((o) => o.id !== cancelled.id),
      ]);
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : "Não foi possível cancelar a operação.",
      );
    } finally {
      setCancellingId(null);
    }
  }
  function resume(op: Operation) {
    setDualResult(null);
    setDualRestore(undefined);
    setZapMaxImpact(
      op.input.zapMaxPriceImpactBps === undefined
        ? ""
        : String(op.input.zapMaxPriceImpactBps / 100),
    );
    setZapMinSol("");
    setAfterAction(null);
    setMovePlan(null);
    setCurrentOp(op);
    setWizard(op.input.action);
    setStep(op.input.action === "open" ? 4 : 1);
    setSelected(
      poolList.find((p) => p.address === op.input.pool) ||
        positions.find((p) => p.pool.address === op.input.pool)?.pool ||
        null,
    );
    setSelectedPosition(
      positions.find((p) => p.address === op.input.position) || null,
    );
    setError("");
  }
  return {
    cancelPending,
    execute,
    prepare,
    recalculatePendingReshape,
    recalculateReshape,
    requoteExit,
    resume,
    retrySlippage,
  };
}
