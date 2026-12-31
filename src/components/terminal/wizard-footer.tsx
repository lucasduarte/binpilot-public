"use client";
import { uiText } from "@/lib/i18n";
import {
  Wallet,
  ArrowUpRight,
  ArrowLeft,
  ArrowClockwise,
  CaretRight,
} from "@phosphor-icons/react";
import { reshapeEpisodeRunning } from "@/lib/reshape-episode-view";
import { AutoGridDualResultActions } from "../auto-grid-dual-result";
import { openingSendText } from "../opening-option";
import { exitReviewExpired } from "../exit-requote";
import { canRequoteExit } from "@/lib/exit-requote-policy";
import { operationAwaitingNetwork } from "@/lib/operation-view";
import { revealPosition, sendButtonLabel } from "./terminal-helpers";
import type { Action, Operation, Pool, TxStep } from "@/lib/types";
import type { OpeningTolerance } from "@/lib/opening-tolerance";
import type { DualOpeningResult } from "@/lib/auto-grid-dual-result-view";
import type { DualForm } from "@/lib/auto-grid-dual-view";
import type { Dispatch, SetStateAction } from "react";
import type { TerminalTab } from "@/lib/terminal-routes";

/** The wizard's footer: the hook-risk acknowledgement, Voltar and the send,
 * execute and retry buttons. */
export function WizardFooter({
  account,
  buildPlan,
  busy,
  claimSale,
  currentOp,
  depositProblem,
  depositTolerance,
  dollarProblem,
  dollarRefusal,
  dualActive,
  dualShown,
  execute,
  gridProblem,
  hookPending,
  nextStep,
  openingRangeProblem,
  poolReading,
  prepare,
  priority,
  requoteExit,
  reviewClock,
  selected,
  setDualRestore,
  setDualResult,
  setStep,
  setTab,
  setWalletDialog,
  setWizard,
  signingMode,
  step,
  wizard,
  zapLimitError,
}: {
  account: { address: string } | null;
  buildPlan: () => Promise<void>;
  busy: boolean;
  claimSale: boolean;
  currentOp: Operation | null;
  depositProblem: string | undefined;
  depositTolerance: (binStep: number) => OpeningTolerance;
  dollarProblem: string | undefined;
  dollarRefusal: string | undefined;
  dualActive: boolean;
  dualShown: DualOpeningResult | null;
  execute: (
    source?: Operation | null,
    existingNoticeKey?: string | undefined,
  ) => Promise<void>;
  gridProblem: string | undefined;
  hookPending: boolean;
  /** Busy with nothing but the read of the pool just chosen. */
  poolReading: boolean;
  nextStep: TxStep | undefined;
  openingRangeProblem: string | undefined;
  prepare: () => Promise<void>;
  priority: number;
  requoteExit: (auto?: boolean) => Promise<void>;
  reviewClock: number;
  selected: Pool | null;
  setDualRestore: Dispatch<SetStateAction<DualForm | undefined>>;
  setDualResult: Dispatch<SetStateAction<DualOpeningResult | null>>;
  setStep: Dispatch<SetStateAction<number>>;
  setTab: (next: TerminalTab) => void;
  setWalletDialog: Dispatch<SetStateAction<boolean>>;
  setWizard: Dispatch<SetStateAction<Action | null>>;
  signingMode: "vault" | "external";
  step: number;
  wizard: Action | null;
  zapLimitError: string | undefined;
}) {
  // Why the send button (or "Continuar") is off, written under the buttons: a
  // tooltip alone never shows on the phone.
  const reviewReason = hookPending
    ? 'Leia o aviso e toque em "Entendi o risco".'
    : (zapLimitError ??
      gridProblem ??
      dollarProblem ??
      openingRangeProblem ??
      (account ? depositProblem : undefined));
  // The notice at the top of the step already says it whole.
  const continueReason = dollarRefusal && "Escolha outra pool para continuar.";
  const disabledReason = busy
    ? undefined
    : !currentOp && wizard === "open" && step < 3
      ? selected
        ? continueReason
        : "Escolha uma pool para continuar."
      : !currentOp && !(dualActive || dualShown)
        ? reviewReason
        : currentOp?.reshapeEpisode && signingMode === "external"
          ? "A redistribuição em blocos é assinada pelo cofre."
          : undefined;
  return (
    <div className="wizard-footer">
      {!currentOp &&
        wizard === "open" &&
        step === 3 &&
        !dualActive &&
        selected && (
          <p className="wizard-send-note" role="note">
            {uiText(
              openingSendText(
                depositTolerance(selected.binStep).bps,
                selected.binStep,
                priority,
              ),
            )}
          </p>
        )}
      {/* Nothing left to sign once it is over. */}
      <span className="wizard-security">
        {currentOp?.status !== "completed" && !currentOp?.cancelledAt && (
          <>
            <Wallet size={15} />
            {signingMode === "external"
              ? uiText("Assinatura na sua carteira")
              : uiText("Assinatura no servidor local")}
          </>
        )}
      </span>
      <div>
        {!currentOp && step > 0 && wizard === "open" && !dualShown && (
          <button
            className="button"
            onClick={() => setStep(step === 3 ? 0 : step - 1)}
            disabled={busy}
          >
            <ArrowLeft size={16} />
            {uiText("Voltar")}
          </button>
        )}
        {dualShown && (
          <AutoGridDualResultActions
            result={dualShown}
            onBoard={() => {
              setWizard(null);
              setTab("board");
            }}
            onView={() => {
              setWizard(null);
              setTab("board");
              if (dualShown.position) revealPosition(dualShown.position);
            }}
            onAdjust={() => {
              // Back to the dual form, as it was sent.
              setDualRestore(dualShown.form);
              setDualResult(null);
              setStep(3);
            }}
          />
        )}
        {!currentOp && wizard === "open" && step < 3 ? (
          <button
            className="button primary"
            disabled={busy || !selected || !!dollarRefusal}
            onClick={() => setStep(3)}
          >
            {uiText("Continuar")} <CaretRight size={16} />
          </button>
        ) : !currentOp && (dualActive || dualShown) ? null : !currentOp ? (
          <button
            className="button primary"
            disabled={
              busy ||
              !!zapLimitError ||
              !!gridProblem ||
              !!dollarProblem ||
              !!openingRangeProblem ||
              hookPending ||
              (!!account && !!depositProblem)
            }
            title={uiText(reviewReason)}
            onClick={() => (account ? void buildPlan() : setWalletDialog(true))}
          >
            {busy
              ? uiText(poolReading ? "Lendo a pool…" : "Preparando…")
              : !account
                ? uiText("Conectar para enviar")
                : claimSale
                  ? uiText("Revisar venda")
                  : uiText(sendButtonLabel(wizard))}{" "}
            <ArrowUpRight size={16} />
          </button>
        ) : currentOp.status === "completed" || currentOp.cancelledAt ? (
          <button
            className="button primary"
            onClick={() => {
              setWizard(null);
              setTab("board");
            }}
          >
            {uiText("Voltar ao painel")}
          </button>
        ) : canRequoteExit(currentOp) &&
          exitReviewExpired(currentOp, reviewClock || Date.now()) ? (
          <button
            className="button primary"
            disabled={busy}
            onClick={() => void requoteExit()}
          >
            {busy ? uiText("Recalculando…") : uiText("Recalcular cotação")}{" "}
            <ArrowClockwise size={17} />
          </button>
        ) : currentOp.reshapeEpisode ? (
          // A reshape in blocks: the vault signs each block after the
          // one before it landed (reshape-episode.ts).
          <button
            className="button primary"
            disabled={
              busy ||
              reshapeEpisodeRunning(currentOp) ||
              signingMode === "external"
            }
            title={
              signingMode === "external"
                ? uiText("A redistribuição em blocos é assinada pelo cofre.")
                : undefined
            }
            onClick={() => void execute()}
          >
            {busy
              ? uiText("Preparando execução…")
              : reshapeEpisodeRunning(currentOp)
                ? uiText("Redistribuindo em blocos…")
                : currentOp.reshapeEpisode.state === "paused"
                  ? uiText("Retomar o resto")
                  : uiText("Executar operação")}
            <Wallet size={17} />
          </button>
        ) : currentOp.input.action !== "swap" ? (
          <button
            className="button primary"
            disabled={
              busy ||
              currentOp.recovery?.state === "running" ||
              operationAwaitingNetwork(currentOp) ||
              (signingMode === "external" &&
                !!nextStep?.signature &&
                ["signed", "submitted", "unknown"].includes(nextStep.status)) ||
              (nextStep?.status === "failed" && !!nextStep.submittedAt)
            }
            onClick={() => void execute()}
          >
            {busy
              ? uiText("Preparando execução…")
              : currentOp.recovery?.state === "running"
                ? uiText("Execução automática em andamento")
                : operationAwaitingNetwork(currentOp)
                  ? signingMode === "external"
                    ? uiText("Acompanhando lote assinado…")
                    : uiText("Aguardando confirmação da rede…")
                  : signingMode === "external" &&
                      !!nextStep?.signature &&
                      ["signed", "submitted", "unknown"].includes(
                        nextStep.status,
                      )
                    ? uiText("Acompanhando lote assinado…")
                    : signingMode === "external" &&
                        nextStep?.status === "expired"
                      ? uiText("Assinar somente o restante")
                      : signingMode === "external" &&
                          currentOp.input.action === "open" &&
                          !currentOp.steps.some(
                            (step) => step.status === "confirmed",
                          ) &&
                          ["failed", "expired"].includes(nextStep?.status || "")
                        ? uiText("Atualizar e assinar novamente")
                        : currentOp.steps.some(
                              (s) => s.status === "confirmed",
                            ) ||
                            nextStep?.status === "expired" ||
                            (nextStep?.status === "failed" &&
                              !nextStep.submittedAt)
                          ? uiText("Executar somente o restante")
                          : nextStep?.status === "failed"
                            ? uiText("Confira a posição no painel")
                            : nextStep?.signature
                              ? nextStep.submittedAt
                                ? uiText("Retomar acompanhamento")
                                : uiText("Retomar execução")
                              : uiText("Executar operação")}
            <Wallet size={17} />
          </button>
        ) : nextStep &&
          (nextStep.simulation === "pending" ||
            nextStep.status === "expired" ||
            (new Date(currentOp.expiresAt).getTime() <
              (reviewClock || Date.now()) &&
              !nextStep.signature)) ? (
          <button
            className="button primary"
            disabled={busy}
            onClick={() => void prepare()}
          >
            {busy ? uiText("Simulando…") : uiText("Atualizar revisão")}
          </button>
        ) : (
          <button
            className="button primary"
            disabled={busy || !!nextStep?.signature}
            onClick={() => void execute()}
          >
            {busy
              ? uiText("Aguarde…")
              : nextStep?.signature
                ? uiText("Verificando na rede")
                : uiText("Executar operação")}{" "}
            <Wallet size={17} />
          </button>
        )}
      </div>
      {disabledReason && (
        <p className="wizard-disabled-reason" role="note">
          {uiText(disabledReason)}
        </p>
      )}
    </div>
  );
}
