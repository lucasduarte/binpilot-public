import type { LedgerEvent, Operation } from "./types";
import { reshapeEpisodeProgressText } from "./reshape-episode-view";
import { leftUnsold } from "./sale-dust";
import { dlmmError } from "./dlmm-error";

/** "1/1 tokens convertidos para SOL · poeira deixada na carteira: 1": how
 * far a Zap Out's sale went. A token left without a sale (dust, or gone
 * from the wallet) is never counted as converted: it is told apart. */
export function zapConvertedText(
  op: Pick<Operation, "zapOut" | "quote"> & {
    input?: Pick<Operation["input"], "quote">;
  },
) {
  const tokens = op.zapOut?.tokens ?? [];
  const left = tokens.filter(leftUnsold);
  const dust = left.filter((token) => token.dust).length;
  const gone = left.length - dust;
  const converted = tokens.filter(
    (token) => token.completed && !leftUnsold(token),
  ).length;
  const out = (op.quote ?? op.input?.quote) === "USDC" ? "USDC" : "SOL";
  const toSell = tokens.length - left.length;
  return `${left.length && !toSell ? `Nada convertido para ${out}` : `${converted}/${toSell} tokens convertidos para ${out}`}${dust ? ` · poeira deixada na carteira: ${dust}` : ""}${gone ? ` · já fora da carteira: ${gone}` : ""}`;
}

export function operationErrorMessage(
  message: string,
  action?: Operation["input"]["action"],
) {
  const deposit = action === "open" || action === "add" || action === "reshape";
  if (dlmmError(message, 6068, deposit))
    return "A liquidez em pelo menos um bin ficaria abaixo do mínimo (Meteora 6068). Reduza a quantidade de bins ou aumente o aporte.";
  if (dlmmError(message, 6009, deposit))
    return "Um bin array necessário não existe (Meteora 6009). Atualize a posição e escolha uma faixa com contas já inicializadas.";
  if ((action === "open" || action === "add") && dlmmError(message, 6004))
    return "O preço mudou além da tolerância enquanto a carteira aguardava aprovação (Meteora 6004). Atualize o cálculo e aprove novamente. Faixa, capital e slippage serão preservados.";
  if (action === "reshape" && dlmmError(message, 6003))
    return "A composição da posição mudou além da tolerância do reshape (Meteora 6003). Recalcule com os saldos atuais; o limite de slippage não foi aumentado.";
  if (action === "reshape" && dlmmError(message, 6004))
    return "O preço mudou de bin durante o reshape (Meteora 6004). Recalcule para manter a faixa escolhida.";
  return message;
}

/** A step was broadcast (or handed to the provider) and its signature can
 * still land: no "execute the remaining steps" action is offered meanwhile.
 * The server refuses to re-sign in this state as well (executeStoredOperation
 * only resumes tracking; prepareOpeningBatch requires an expiry proof). */
export function operationAwaitingNetwork(op: Pick<Operation, "steps">) {
  return op.steps.some(
    (step) =>
      step.status !== "confirmed" &&
      !!step.signature &&
      !!step.submittedAt &&
      ["submitted", "unknown"].includes(step.status),
  );
}

/**
 * Badge tone names (CSS classes). Operational states never use the gain/loss
 * colours: done is neutral, progress is brass, attention is warn.
 */
export type OperationTone = "done" | "progress" | "attention";

/** Map service-status tones (green/amber) to operational badge classes. */
export function statusBadgeTone(tone: string) {
  return tone === "green"
    ? "info"
    : tone === "amber" || tone === "red"
      ? "warn"
      : "";
}

export function operationStateView(op: Operation): {
  label: string;
  tone: OperationTone;
  complete: boolean;
} {
  const uncertain = op.steps.some((s) =>
    ["submitted", "unknown"].includes(s.status),
  );
  if (op.cancelledAt || op.status === "cancelled")
    return {
      label: uncertain ? "Cancelada · conferindo envio" : "Cancelada",
      tone: "attention",
      complete: false,
    };
  if (
    op.status === "completed" &&
    op.input?.zapOut &&
    op.zapOut?.state !== "completed"
  )
    return {
      label:
        op.input.action === "claim"
          ? op.recovery?.state === "running"
            ? "Coletado · vendendo"
            : "Coletado · venda pendente"
          : op.recovery?.state === "running"
            ? "Retirada feita · convertendo"
            : "Retirada feita · Zap Out pendente",
      tone: "attention",
      complete: false,
    };
  // A reshape in blocks (reshape-episode.ts): how far its blocks got.
  if (op.reshapeEpisode && op.status !== "completed") {
    const progress = reshapeEpisodeProgressText(op.reshapeEpisode);
    if (op.reshapeEpisode.state === "running")
      return {
        label: `Redistribuindo em blocos · ${progress}`,
        tone: "progress",
        complete: false,
      };
    if (op.reshapeEpisode.state === "paused")
      return {
        label: `Parada · ${progress} · Retomar o resto`,
        tone: "attention",
        complete: false,
      };
  }
  if (op.status === "completed")
    return {
      label: op.verified
        ? "Concluída e verificada"
        : "Confirmada · verificando",
      tone: op.verified ? "done" : "progress",
      complete: !!op.verified,
    };
  if (uncertain)
    return {
      label: "Aguardando confirmação",
      tone: "progress",
      complete: false,
    };
  if (op.recovery?.state === "running" || op.status === "executing")
    return { label: "Em execução", tone: "progress", complete: false };
  if (op.status === "failed")
    return { label: "Falha na execução", tone: "attention", complete: false };
  if (
    op.recovery?.state === "paused" ||
    op.recovery?.state === "stopped" ||
    op.status === "partial"
  )
    return {
      label: "Pausada · progresso preservado",
      tone: "attention",
      complete: false,
    };
  return { label: "Pronta para enviar", tone: "progress", complete: false };
}

/** A receipt that holds: verified, and not one of a rebuild's block read
 * before the rent its shrinking position gets back was counted
 * (positionRentRead): that one is read again once, so the PnL that waits for
 * it adds up (receipt-costs.ts). Only a rebuild's blocks shrink the position
 * (reshape-block-build.ts). */
export function ledgerEventCurrent(
  op: Pick<Operation, "details">,
  event: Pick<LedgerEvent, "receiptVerified" | "positionRentRead">,
) {
  return (
    !!event.receiptVerified &&
    (op.details.gridBlockKind !== "rebuild" || event.positionRentRead === true)
  );
}

const lacksReceipt = (
  op: Operation,
  holds: (event: LedgerEvent) => boolean | undefined,
) =>
  [...op.steps, ...(op.previousAttempts || [])].some(
    (step) =>
      !!step.signature &&
      (step.status === "confirmed" || step.status === "failed") &&
      (!op.openingApproval || !!step.submittedAt) &&
      !op.events?.some(
        (event) => event.signature === step.signature && holds(event),
      ),
  );

/** A landed transaction without its verified receipt: the panel's
 * "Parcial". */
export const hasMissingLedgerEvents = (op: Operation): boolean =>
  lacksReceipt(op, (event) => event.receiptVerified);

/** What the receipt reader reads: the missing receipts and, once, a
 * rebuild block's read before the position's rent refund was counted
 * (ledgerEventCurrent). That one stays out of the panel's "Parcial": a
 * transaction no longer served only keeps its old receipt. */
export const needsLedgerRead = (op: Operation): boolean =>
  lacksReceipt(op, (event) => ledgerEventCurrent(op, event));

// List responses enrich only a bounded set of closed positions. Keep a result
// loaded individually when that list omits it, but respect explicit new data.
export function mergeOperationView(
  incoming: Operation,
  previous?: Operation,
): Operation {
  const sameOperation =
    previous &&
    incoming.id === previous.id &&
    incoming.wallet === previous.wallet &&
    incoming.network === previous.network &&
    incoming.input.action === previous.input.action &&
    incoming.input.pool === previous.input.pool &&
    incoming.input.position === previous.input.position &&
    incoming.details.tokenX === previous.details.tokenX &&
    incoming.details.tokenY === previous.details.tokenY;
  // A slower list response can predate an individual confirmation response.
  if (sameOperation && previous.cancelledAt && !incoming.cancelledAt)
    return previous;
  if (
    sameOperation &&
    previous.status === "completed" &&
    incoming.status !== "completed"
  )
    return previous;
  if (
    sameOperation &&
    previous.zapOut?.state === "completed" &&
    incoming.zapOut?.state !== "completed"
  )
    return previous;
  if (
    (incoming.closedPnl === undefined || incoming.cyclePnl === undefined) &&
    (previous?.closedPnl || previous?.cyclePnl) &&
    sameOperation &&
    incoming.status === "completed" &&
    previous.status === "completed" &&
    incoming.input.action === "close"
  )
    return {
      ...incoming,
      closedPnl: incoming.closedPnl ?? previous.closedPnl,
      cyclePnl: incoming.cyclePnl ?? previous.cyclePnl,
    };
  return incoming;
}
