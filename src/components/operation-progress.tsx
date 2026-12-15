import { uiText } from "@/lib/i18n";
import { formatNumber } from "@/lib/display-format";
import type { Operation } from "@/lib/types";
import { operationStateView, zapConvertedText } from "@/lib/operation-view";
import {
  reshapeEpisodeProgress,
  reshapeEpisodeRunning,
  reshapeEpisodeStateText,
} from "@/lib/reshape-episode-view";

/** What the tokens are sold into: USDC in the dollar world, SOL otherwise. */
const saleName = (op: { quote?: "USDC"; input?: { quote?: "USDC" } }) =>
  (op.quote ?? op.input?.quote) === "USDC" ? "USDC" : "SOL";
export function OperationProgress({ operation: op }: { operation: Operation }) {
  // A reshape in blocks has no transaction of its own: its blocks.
  if (op.reshapeEpisode) return <EpisodeProgress operation={op} />;
  const done = op.steps.filter((step) => step.status === "confirmed").length;
  const next = op.steps.find((step) => step.status !== "confirmed");
  const sentAt = op.steps.flatMap((step) =>
    step.submittedAt ? [Date.parse(step.submittedAt)] : [],
  );
  const confirmedAt = op.steps.flatMap((step) =>
    step.metrics?.confirmedAt ? [Date.parse(step.metrics.confirmedAt)] : [],
  );
  const confirmationSeconds =
    sentAt.length && confirmedAt.length
      ? Math.max(
          0,
          Math.round((Math.max(...confirmedAt) - Math.min(...sentAt)) / 1000),
        )
      : undefined;
  const uncertain = next?.status === "unknown" || next?.status === "submitted";
  const running =
    (!op.cancelledAt && op.recovery?.state === "running") ||
    uncertain ||
    (!op.cancelledAt &&
      !op.recovery &&
      op.openingApproval === "signed" &&
      next?.status === "signed");
  const label = op.cancelledAt
    ? uncertain
      ? "Cancelada · conferindo transação já enviada"
      : "Cancelada · etapas confirmadas preservadas"
    : op.status === "completed" &&
        op.input?.zapOut &&
        op.zapOut?.state !== "completed"
      ? op.recovery?.state === "running"
        ? op.input.action === "claim"
          ? `Coletar + vender · vendendo para ${saleName(op)}`
          : `Zap Out · convertendo para ${saleName(op)}`
        : op.input.action === "claim"
          ? "Venda pausada · tokens na carteira"
          : "Zap Out pausado · tokens preservados"
      : op.status === "completed"
        ? op.verified
          ? "Concluída e verificada"
          : "Confirmada · conferindo conta"
        : uncertain
          ? "Aguardando confirmação da rede"
          : running
            ? "Execução automática em andamento"
            : op.recovery?.state === "paused" ||
                op.recovery?.state === "stopped" ||
                op.status === "partial" ||
                op.status === "failed"
              ? "Requer atenção · progresso preservado"
              : "Pronta para revisão";
  return (
    <div
      className={`operation-progress is-${operationStateView(op).tone}${running ? " is-running" : ""}`}
    >
      <div
        className="operation-progress-heading"
        role="status"
        aria-live="polite"
      >
        <strong title={uiText(label)}>
          {uiText(operationStateView(op).label)}
        </strong>
        <span>
          {uiText(done)}/{uiText(op.steps.length)} {uiText("confirmadas")}
        </span>
      </div>
      <progress
        aria-label={uiText("Transações confirmadas")}
        value={done}
        max={Math.max(1, op.steps.length)}
      />
      {next && (
        <small>
          {uiText(next.label)}
          {uncertain
            ? op.cancelledAt
              ? uiText(" · somente acompanhamento, sem novos envios")
              : uiText(
                  " · verificando a assinatura antes de qualquer nova tentativa",
                )
            : ""}
        </small>
      )}
      {op.zapOut && (
        <small>
          {uiText(zapConvertedText(op))} · {uiText(op.zapOut.message)}
        </small>
      )}
      {op.details?.optimizedExecution && (
        <small>
          {uiText(op.delivery?.transport.toUpperCase() ?? "RPC")} ·{" "}
          {uiText(op.steps.length)} {uiText("transações")}
          {Number(op.details.originalTransactionCount) > op.steps.length
            ? uiText(` (antes: ${op.details.originalTransactionCount})`)
            : ""}
          {next?.metrics?.unitsConsumed
            ? uiText(` · ${formatNumber(next.metrics.unitsConsumed)} CU`)
            : ""}
          {next?.metrics?.bytes ? uiText(` · ${next.metrics.bytes} bytes`) : ""}
          {op.status === "completed" && confirmationSeconds !== undefined
            ? uiText(` · confirmação ${confirmationSeconds}s`)
            : ""}
        </small>
      )}
    </div>
  );
}
/** The progress of a reshape in blocks (reshape-episode.ts): the blocks that
 * landed of the ones its plan has, and its state without amounts (the
 * central shows no privacy toggle of its own). */
function EpisodeProgress({ operation: op }: { operation: Operation }) {
  const episode = op.reshapeEpisode!;
  const { done, total } = reshapeEpisodeProgress(episode);
  const running = reshapeEpisodeRunning(op);
  return (
    <div
      className={`operation-progress is-${operationStateView(op).tone}${running ? " is-running" : ""}`}
    >
      <div
        className="operation-progress-heading"
        role="status"
        aria-live="polite"
      >
        <strong>{uiText(operationStateView(op).label)}</strong>
        <span>
          {uiText(done)}/{total} {uiText("blocos")}
        </span>
      </div>
      <progress
        aria-label={uiText("Blocos que entraram")}
        value={done}
        max={total}
      />
      <small>{uiText(reshapeEpisodeStateText(op, { hidden: true }))}</small>
    </div>
  );
}
