"use client";
import { headroomPercent } from "@/lib/headroom";
import type { CommandAnswer } from "../use-command";
import { uiText } from "@/lib/i18n";
import { WarnNote } from "../warn-note";
import {
  CaretDown,
  ArrowUpRight,
  ArrowSquareOut,
  X,
  Check,
  ArrowsLeftRight,
} from "@phosphor-icons/react";
import { PositionReshapeReview } from "../position-reshape";
import { OperationTransferTaxes } from "../token-transfer-tax";
import {
  autoGridOpeningBudgetWarning,
  autoGridRebuildText,
  autoGridTriggerLabel,
} from "@/lib/auto-grid-policy";
import { swapReturnFor } from "../swap-return";
import {
  PositionExitControl,
  ExitTriggerReview,
} from "../position-exit-control";
import { ExecutionFeedback } from "../execution-feedback";
import { OperationReviewSummary } from "../operation-review-summary";
import { TechnicalDetails } from "../technical-details";
import { ExitPreview } from "../exit-preview";
import { claimSaleReceivedSol, isClaimSale } from "@/lib/claim-sale";
import { RemainingExitReview } from "../remaining-exit-review";
import { ExitRequote, AtomicZapStatus } from "../exit-requote";
import { OperationTiming } from "../execution-diagnostics";
import { api } from "@/lib/terminal-api";
import { ClosedPnlCard } from "../closed-pnl-card";
import { operationErrorMessage } from "@/lib/operation-view";
import type { Pool, Operation } from "@/lib/types";
import { number, short } from "./terminal-helpers";
import type {
  Action,
  ExitTriggerConfig,
  Position,
  PositionExitRule,
} from "@/lib/types";
import type { ExitTriggerCommand } from "../position-exit-control";
import type { ExecutionActivity } from "@/lib/execution-feedback";
import type { Dispatch, RefObject, SetStateAction } from "react";
import type { RequoteMark } from "../exit-requote";
import type { DepositWizard, SwapReturn } from "../swap-return";
import type { DepositFields } from "./terminal-helpers";

/** A plan still in review that never sent a transaction: "Descartar plano".
 * Anything signed, submitted or past "ready" (a re-review after a partial
 * send) keeps "Parar os próximos envios", in red. */
export const nothingSent = (op: Operation) =>
  op.status === "review" &&
  op.steps.every(
    (step) =>
      !step.signature &&
      !step.submittedAt &&
      !step.lastBroadcastAt &&
      !step.bundleId &&
      (step.status === "ready" || step.status === "expired"),
  );

/** The review and execution of the wizard's operation: progress, review
 * summary, quotes, transactions and the result. */
export function WizardExecution({
  afterAction,
  autoRequoteOn,
  busy,
  cancelPending,
  cancellingId,
  changePositionExit,
  currentOp,
  dollarSolUsd,
  execute,
  executionActivity,
  executionConnectionError,
  executionUpdatedAt,
  exitBusy,
  exitRules,
  exitWalletRef,
  hidden,
  openShare,
  openWizard,
  operations,
  recalculatePendingReshape,
  recalculateReshape,
  requoteChange,
  requoteExit,
  returnToDeposit,
  reviewClock,
  reviewDollar,
  selected,
  selectedPosition,
  setBusy,
  setCurrentOp,
  setError,
  setOperations,
  setZapMaxImpact,
  setZapMinSol,
  slippage,
  swapReturn,
  wizard,
  zapMaxImpact,
  zapMinSol,
}: {
  afterAction: "reposition" | "sell" | null;
  autoRequoteOn: boolean;
  busy: boolean;
  cancelPending: (op: Operation) => Promise<void>;
  cancellingId: string | null;
  changePositionExit: (
    position: { address: string; pool: { address: string } },
    command: ExitTriggerCommand,
    config?: ExitTriggerConfig | undefined,
  ) => Promise<CommandAnswer>;
  currentOp: Operation | null;
  dollarSolUsd: number | undefined;
  execute: (
    source?: Operation | null,
    existingNoticeKey?: string | undefined,
  ) => Promise<void>;
  executionActivity: ExecutionActivity | null;
  executionConnectionError: boolean;
  executionUpdatedAt: number;
  exitBusy: string | null;
  exitRules: PositionExitRule[];
  exitWalletRef: RefObject<string | undefined>;
  hidden: boolean;
  openShare: (op: Operation) => void;
  openWizard: (
    action: Action,
    pool?: Pool | undefined,
    position?: Position | undefined,
    follow?: "reposition" | "sell" | null | undefined,
  ) => boolean;
  operations: Operation[];
  recalculatePendingReshape: () => Promise<void>;
  recalculateReshape: () => Promise<void>;
  requoteChange: RequoteMark | null;
  requoteExit: (auto?: boolean) => Promise<void>;
  returnToDeposit: (back: DepositWizard<DepositFields>) => Promise<void>;
  reviewClock: number;
  reviewDollar: boolean;
  selected: Pool | null;
  selectedPosition: Position | null;
  setBusy: Dispatch<SetStateAction<boolean>>;
  setCurrentOp: Dispatch<SetStateAction<Operation | null>>;
  setError: Dispatch<SetStateAction<string>>;
  setOperations: Dispatch<SetStateAction<Operation[]>>;
  setZapMaxImpact: Dispatch<SetStateAction<string>>;
  setZapMinSol: Dispatch<SetStateAction<string>>;
  slippage: number;
  swapReturn: SwapReturn<DepositFields> | null;
  wizard: Action | null;
  zapMaxImpact: string;
  zapMinSol: string;
}) {
  return (
    <>
      {currentOp && (
        <>
          <ExecutionFeedback
            operation={currentOp}
            activity={
              executionActivity?.operationId === currentOp.id
                ? executionActivity
                : null
            }
            updatedAt={executionUpdatedAt}
            connectionError={executionConnectionError}
          />
          <details className="review-details" open={isClaimSale(currentOp)}>
            <summary>{uiText("Detalhes da operação")}</summary>
            <OperationReviewSummary
              operation={currentOp}
              hidden={hidden}
              solUsd={reviewDollar ? dollarSolUsd : undefined}
              chosenSlippageBps={slippage}
              received={
                isClaimSale(currentOp)
                  ? claimSaleReceivedSol(currentOp, operations)
                  : undefined
              }
            />
          </details>
          <PositionReshapeReview
            operation={currentOp}
            hidden={hidden}
            onRecalculate={() => void recalculateReshape()}
            onRecalculatePending={() => void recalculatePendingReshape()}
            busy={busy}
          />
          <OperationTransferTaxes operation={currentOp} />
          <ExitTriggerReview config={currentOp.input.exitTrigger} />
          {currentOp.input.exitRuleId &&
            exitRules
              .filter((rule) => rule.id === currentOp.input.exitRuleId)
              .map((rule) => (
                <PositionExitControl
                  key={rule.id}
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
                />
              ))}
          <AtomicZapStatus operation={currentOp} />
          <ExitRequote
            operation={currentOp}
            now={reviewClock || Date.now()}
            busy={busy}
            onRequote={() => void requoteExit()}
            auto={autoRequoteOn}
            hidden={hidden}
            change={
              requoteChange?.opId === currentOp.id
                ? requoteChange.text
                : undefined
            }
          />
          {currentOp.exitPreview && !isClaimSale(currentOp) && (
            <ExitPreview
              preview={currentOp.exitPreview}
              hidden={hidden}
              sellsAnyway={
                currentOp.input.action === "close" &&
                !!currentOp.input.zapOut &&
                currentOp.details.atomicZap !== true &&
                currentOp.exitPreview.scope !== "remaining"
              }
            />
          )}
          {!!currentOp.zapOut?.tokens.length && (
            <div className="zap-token-progress">
              {currentOp.zapOut.tokens.map((token) => (
                <div key={token.mint}>
                  <span className="mono">{short(token.mint)}</span>
                  <span>
                    {token.completed
                      ? uiText("Convertido")
                      : token.paused
                        ? uiText(token.pauseReason || "Pausado")
                        : uiText("Aguardando conversão")}
                  </span>
                  {!token.completed &&
                    !token.paused &&
                    !currentOp.cancelledAt && (
                      <button
                        className="button small"
                        disabled={busy}
                        onClick={async () => {
                          setBusy(true);
                          try {
                            const changed = await api<Operation>(
                              `operation/${currentOp.id}/pause-zap-token`,
                              { mint: token.mint },
                            );
                            setCurrentOp(changed);
                            setOperations((prev) =>
                              prev.map((op) =>
                                op.id === changed.id ? changed : op,
                              ),
                            );
                          } catch (e) {
                            setError(
                              e instanceof Error
                                ? e.message
                                : "Não foi possível pausar.",
                            );
                          } finally {
                            setBusy(false);
                          }
                        }}
                      >
                        {uiText("Pausar token")}
                      </button>
                    )}
                </div>
              ))}
            </div>
          )}
          {currentOp.input.zapOut && currentOp.status !== "review" && (
            <div className="notice">
              <span>
                {uiText(
                  currentOp.zapOut?.message ||
                    (isClaimSale(currentOp)
                      ? "Venda autorizada: automática após a coleta finalizada."
                      : "Zap Out autorizado: conversão automática após a retirada finalizada."),
                )}
              </span>
              {currentOp.status === "completed" &&
                currentOp.zapOut?.state !== "completed" &&
                !currentOp.cancelledAt &&
                currentOp.recovery?.state !== "running" && (
                  <button
                    className="button small primary"
                    disabled={busy || !currentOp.exitPreview}
                    onClick={() => void execute()}
                  >
                    {isClaimSale(currentOp)
                      ? uiText("Retomar venda")
                      : uiText("Retomar Zap Out")}
                  </button>
                )}
            </div>
          )}
          <RemainingExitReview
            operation={currentOp}
            busy={busy}
            maxImpactPercent={zapMaxImpact}
            minimumSol={zapMinSol}
            onImpactChange={setZapMaxImpact}
            onMinimumChange={setZapMinSol}
            onReview={async (limits) => {
              setBusy(true);
              setError("");
              try {
                const revised = await api<Operation>(
                  `operation/${currentOp.id}/review-zap-out`,
                  limits,
                );
                if (exitWalletRef.current !== revised.wallet) return;
                setCurrentOp(revised);
                setOperations((prev) =>
                  prev.map((op) => (op.id === revised.id ? revised : op)),
                );
              } catch (e) {
                setError(
                  e instanceof Error
                    ? e.message
                    : "Não foi possível revisar o Zap Out.",
                );
              } finally {
                setBusy(false);
              }
            }}
          />
          {currentOp.input.followRange && (
            <>
              {currentOp.details.followRangeAdjusted && (
                <div className="notice amber">
                  {uiText("Preço mudou: faixa ajustada para os bins")}{" "}
                  {uiText(currentOp.input.minBin)} {uiText("a")}{" "}
                  {uiText(currentOp.input.maxBin)}
                  {uiText(". Confira antes de executar.")}
                </div>
              )}
              {currentOp.input.autoGrid ? (
                <div className="notice">
                  <span>
                    {uiText("Auto Grid: faixa de")}{" "}
                    {uiText(currentOp.input.autoGrid.widthPercent)}
                    {headroomPercent(currentOp.input.autoGrid)
                      ? uiText(
                          `% abaixo e ${headroomPercent(currentOp.input.autoGrid)}% acima do preço (`,
                        )
                      : uiText("% abaixo do preço (")}
                    {uiText(String(currentOp.details.autoGridBins ?? "—"))}{" "}
                    {uiText(
                      "bins, Bid-Ask). Rebalanceia a posição inteira, sem swap, quando o preço",
                    )}{" "}
                    {uiText(autoGridTriggerLabel(currentOp.input.autoGrid))};{" "}
                    {uiText(
                      autoGridRebuildText(
                        currentOp.input.autoGrid,
                        Number(currentOp.details.binStep),
                      ),
                    )}
                    . {currentOp.details.symbolX ?? uiText("O token")}{" "}
                    {uiText(
                      "entra na lista “Não vender” antes do envio; sem TP/SL e sem Zap Out (sair é só sacar). Pausa com o cofre bloqueado.",
                    )}
                  </span>
                  {/* A wide grid whose one rebalance needs most of
                              the day's budget, at the transport's tip. */}
                  {autoGridOpeningBudgetWarning(currentOp) && (
                    <WarnNote>
                      {uiText(autoGridOpeningBudgetWarning(currentOp))}
                    </WarnNote>
                  )}
                </div>
              ) : (
                <div className="notice">
                  <span>
                    {uiText(
                      "Acompanhamento: reposiciona a 5% acima da faixa. Na faixa, farma e continua ao sair por cima; pausa com o cofre bloqueado.",
                    )}
                  </span>
                </div>
              )}
            </>
          )}
          {(currentOp.status !== "completed" ||
            (currentOp.input.zapOut &&
              currentOp.zapOut?.state !== "completed")) &&
            !currentOp.cancelledAt && (
              <div className="notice">
                <span>
                  {nothingSent(currentOp)
                    ? uiText(
                        "Nada foi enviado: descarta este plano sem executar.",
                      )
                    : uiText(
                        "Interrompe os próximos envios. O que já foi enviado ainda pode confirmar.",
                      )}
                </span>
                {/* A plan nothing was sent from is only discarded (no red);
                    once sending started, stopping the rest is the risky one. */}
                <button
                  className={`button small${nothingSent(currentOp) ? "" : " danger"}`}
                  disabled={!!cancellingId}
                  onClick={() => void cancelPending(currentOp)}
                >
                  <X size={16} />{" "}
                  {nothingSent(currentOp)
                    ? uiText("Descartar plano")
                    : uiText("Parar os próximos envios")}
                </button>
              </div>
            )}
          <details className="review-details">
            <summary>
              {uiText("Detalhes técnicos e endereços")} <CaretDown size={16} />
            </summary>
            <OperationTiming operation={currentOp} />
            <p className="review-technical-note">
              {uiText(currentOp.steps.length)} {uiText("transações · envio")}{" "}
              {uiText(currentOp.delivery?.transport.toUpperCase() || "RPC")}
            </p>
            <TechnicalDetails operation={currentOp} hidden={hidden} />
          </details>
          {
            <details
              className="transaction-details"
              open={
                currentOp.status === "failed" || currentOp.status === "partial"
              }
            >
              <summary>
                {uiText("Transações e confirmações")}{" "}
                <span className="count">{uiText(currentOp.steps.length)}</span>
                <CaretDown size={16} />
              </summary>
              <div className="transaction-steps">
                {currentOp.steps.map((s, i) => (
                  <div className="transaction-row" key={i}>
                    <span
                      className={
                        s.status === "confirmed"
                          ? "step-circle confirmed"
                          : "step-circle"
                      }
                    >
                      {s.status === "confirmed" ? (
                        <Check size={15} />
                      ) : (
                        uiText(i + 1)
                      )}
                    </span>
                    <div>
                      <strong>
                        {uiText("Transação")} {uiText(i + 1)} ·{" "}
                        {uiText(s.label)}
                      </strong>
                      <small>
                        {currentOp.cancelledAt &&
                        !s.submittedAt &&
                        s.status !== "confirmed"
                          ? uiText("Cancelada: não será enviada")
                          : s.status === "confirmed"
                            ? uiText("Confirmada")
                            : s.status === "unknown"
                              ? uiText("Envio incerto: verificando a rede")
                              : s.status === "submitted"
                                ? uiText("Enviada: aguardando confirmação")
                                : s.status === "failed"
                                  ? s.submittedAt
                                    ? uiText("Falhou on-chain")
                                    : uiText(
                                        "Simulação recusada antes do envio",
                                      )
                                  : s.status === "expired"
                                    ? uiText("Blockhash expirado")
                                    : s.status === "signed"
                                      ? currentOp.steps.some((step) =>
                                          ["failed", "expired"].includes(
                                            step.status,
                                          ),
                                        )
                                        ? uiText(
                                            "Assinada: envio bloqueado pela etapa anterior",
                                          )
                                        : uiText(
                                            "Já assinada: aguardando envio automático",
                                          )
                                      : s.simulation === "passed"
                                        ? uiText("Simulação aprovada")
                                        : uiText(
                                            "Será simulada após a etapa anterior",
                                          )}
                      </small>
                      {s.error && (
                        <small className="amber-text">
                          {uiText(
                            operationErrorMessage(
                              s.error,
                              currentOp.input.action,
                            ),
                          )}
                        </small>
                      )}
                    </div>
                    {s.signature && s.submittedAt ? (
                      <a
                        className="text-button"
                        href={`https://solscan.io/tx/${s.signature}${currentOp.network === "devnet" ? "?cluster=devnet" : ""}`}
                        target="_blank"
                        rel="noreferrer"
                      >
                        {uiText("Ver na rede")} <ArrowSquareOut size={15} />
                      </a>
                    ) : (
                      <span className="mono">
                        {number(s.feeLamports / 1e9, 6)} {uiText("SOL")}
                      </span>
                    )}
                  </div>
                ))}
              </div>
            </details>
          }
          {currentOp.status === "completed" && !currentOp.verified && (
            <div className="notice amber">
              {uiText("Transações confirmadas · conferência final pendente.")}
            </div>
          )}
          {currentOp.status === "completed" &&
            currentOp.input.action === "close" && (
              <ClosedPnlCard
                operation={currentOp}
                hidden={hidden}
                onShare={() => openShare(currentOp)}
              />
            )}
          {currentOp.recovery && (
            <div className="notice amber">
              <span>
                {uiText(currentOp.recovery.message)} {uiText("Renovações:")}{" "}
                {uiText(currentOp.recovery.renewals)}/3.
              </span>
            </div>
          )}
          {!!currentOp.previousAttempts?.length && (
            <div className="notice">
              <span>{uiText("Tentativas anteriores:")}</span>
              {currentOp.previousAttempts.map((attempt) => (
                <a
                  key={attempt.signature}
                  className="text-button"
                  target="_blank"
                  rel="noreferrer"
                  href={`https://solscan.io/tx/${attempt.signature}${currentOp.network === "devnet" ? "?cluster=devnet" : ""}`}
                >
                  {uiText("Etapa")} {uiText(attempt.index + 1)} ·{" "}
                  {attempt.status === "failed"
                    ? uiText("Falhou")
                    : uiText("Expirou")}{" "}
                  <ArrowSquareOut size={15} />
                </a>
              ))}
            </div>
          )}
          {currentOp.status === "completed" &&
            (afterAction || swapReturnFor(swapReturn, currentOp)) && (
              <button
                className="button primary full"
                disabled={busy}
                onClick={async () => {
                  const follow = afterAction;
                  const back = swapReturnFor(swapReturn, currentOp);
                  if (back) await returnToDeposit(back);
                  else if (follow === "reposition") {
                    if (selected) openWizard("open", selected);
                  } else if (follow === "sell")
                    openWizard(
                      "swap",
                      selected || undefined,
                      selectedPosition || undefined,
                    );
                }}
              >
                {afterAction === "reposition"
                  ? uiText("Definir a nova faixa")
                  : uiText("Continuar depósito")}{" "}
                <ArrowUpRight size={17} />
              </button>
            )}
          {currentOp.status === "completed" &&
            wizard === "close" &&
            !currentOp.input.zapOut &&
            afterAction !== "reposition" && (
              <button
                className="button full"
                onClick={() =>
                  openWizard(
                    "swap",
                    selected || undefined,
                    selectedPosition || undefined,
                  )
                }
              >
                {uiText("Preparar conversão para SOL")}{" "}
                <ArrowsLeftRight size={17} />
              </button>
            )}
        </>
      )}
    </>
  );
}
