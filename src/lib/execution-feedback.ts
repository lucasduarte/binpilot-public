import type { Operation, TxStep } from "./types";

export type ExecutionPhase =
  | "building"
  | "preparing"
  | "approval"
  | "submitting"
  | "vault";
export interface ExecutionActivity {
  phase: ExecutionPhase;
  wallet: string;
  operationId?: string;
  startedAt: number;
}
export function executionFeedback(
  op?: Operation | null,
  phase?: ExecutionPhase,
) {
  const done = op?.steps.filter((s) => s.status === "confirmed").length || 0;
  const total = op?.steps.length || 0;
  const next = op?.steps.find((s) => s.status !== "confirmed");
  const uncertain = op?.steps.some((s) =>
    ["submitted", "unknown"].includes(s.status),
  );
  const result = (
    title: string,
    detail: string,
    running: boolean,
    tone = "active",
  ) => ({ title, detail, running, tone, done, total });
  if (op?.cancelledAt || op?.status === "cancelled")
    return uncertain
      ? result(
          "Conferindo envio anterior",
          "Cancelamento solicitado. Uma transação já enviada ainda pode confirmar.",
          true,
        )
      : result(
          "Operação cancelada",
          "As etapas já confirmadas foram preservadas.",
          false,
          "warning",
        );
  if (phase) {
    const copy: Record<ExecutionPhase, [string, string]> = {
      building: [
        "Preparando operação",
        "Consultando a pool, calculando os valores e montando as transações.",
      ],
      preparing: [
        "Atualizando e simulando",
        "Conferindo os dados atuais antes de solicitar sua assinatura.",
      ],
      approval: [
        "Aprove na sua carteira",
        "Abra a extensão e confirme o lote. Aguardando sua aprovação.",
      ],
      submitting: [
        "Enviando lote assinado",
        "Validando as assinaturas e iniciando o envio à rede.",
      ],
      vault: [
        "Executando pelo cofre",
        "Preparando, assinando e enviando as transações no servidor local.",
      ],
    };
    return result(...copy[phase], true);
  }
  if (uncertain)
    return result(
      "Aguardando confirmação",
      "Consultando a rede. Nenhuma nova assinatura é necessária neste momento.",
      true,
    );
  if (op?.status === "completed") {
    if (op.input.zapOut && op.zapOut?.state !== "completed")
      return result(
        op.recovery?.state === "running"
          ? `Convertendo para ${(op.quote ?? op.input.quote) === "USDC" ? "USDC" : "SOL"}`
          : "Conversão pendente",
        op.zapOut?.message ||
          (op.input.action === "claim"
            ? "A coleta confirmou; aguardando a venda dos tokens."
            : "A retirada confirmou; aguardando a conversão dos tokens."),
        op.recovery?.state === "running",
        "warning",
      );
    return op.verified
      ? result(
          "Operação concluída",
          "Transações confirmadas e resultado verificado.",
          false,
          "success",
        )
      : result(
          "Confirmada na rede",
          "Conferindo os recibos e os saldos finais.",
          true,
        );
  }
  if (next && ["failed", "expired"].includes(next.status))
    return result(
      next.status === "expired"
        ? "Assinatura expirada"
        : "Execução interrompida",
      "Os próximos envios estão bloqueados. Confira o motivo antes de retomar.",
      false,
      "warning",
    );
  if (op?.recovery?.state === "paused" || op?.recovery?.state === "stopped")
    return result("Execução pausada", op.recovery.message, false, "warning");
  if (next?.status === "signed" || op?.recovery?.state === "running")
    return result(
      "Executando transações",
      "Enviando as etapas aprovadas em ordem e acompanhando a confirmação.",
      true,
    );
  return result(
    "Pronta para executar",
    "Acompanhe aqui o envio e a confirmação de cada transação.",
    false,
  );
}
export function executionStepLabel(step: TxStep, index: number, op: Operation) {
  if (step.status === "confirmed") return "Confirmada";
  if (step.status === "submitted") return "Enviada · aguardando confirmação";
  if (step.status === "unknown") return "Conferindo envio na rede";
  if (step.status === "failed")
    return step.submittedAt ? "Falhou na rede" : "Recusada antes do envio";
  if (step.status === "expired") return "Expirada";
  if (
    op.cancelledAt ||
    op.steps
      .slice(0, index)
      .some((s) => ["failed", "expired"].includes(s.status))
  )
    return "Envio bloqueado";
  if (step.status === "signed") return "Assinada · na fila de envio";
  return step.simulation === "passed"
    ? "Simulada · aguardando assinatura"
    : "Aguardando preparação";
}
