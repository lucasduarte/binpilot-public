import type { Operation } from "./types";
import { dlmmError } from "./dlmm-error";

export const MAX_RETRY_SLIPPAGE_BPS = 500;

export function isSlippageFailure(op: Operation, message = "") {
  const errors = [
    message,
    ...op.steps.filter((s) => s.status === "failed").map((s) => s.error || ""),
  ].join(" ");
  if (
    /slippage(?:ToleranceExceeded|Exceeded| tolerance| exceeded)|exceeded.*slippage|slippage.*(?:exceed|exced|falh)|(?:tolerância|tolerancia).*(?:exced|preço|composição)/i.test(
      errors,
    )
  )
    return true;
  // Custom codes are program-specific. Only interpret them for the builder
  // that produced these instructions, never as a universal Solana error.
  if (
    ["open", "add", "reshape"].includes(op.input.action) &&
    dlmmError(errors, 6004)
  )
    return true;
  // DLMM ExceededAmountSlippageTolerance (6003): minimum withdrawal amounts on
  // remove/close. An atomic close also runs Jupiter (6003 is another error
  // there), so the bare code is trusted only without an atomic swap.
  if (
    (op.input.action === "reshape" ||
      (["remove", "close"].includes(op.input.action) &&
        !op.details.atomicZap)) &&
    dlmmError(errors, 6003)
  )
    return true;
  // A plain swap contains only Jupiter instructions: its JSON status error
  // {"Custom":6001} is SlippageToleranceExceeded.
  if (op.input.action === "swap" && /"Custom"\s*:\s*6001\b/.test(errors))
    return true;
  // Program-qualified logs are unambiguous even inside atomic transactions.
  if (
    ["remove", "close", "reshape"].includes(op.input.action) &&
    /Program LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo failed: custom program error: 0x1773\b/i.test(
      errors,
    )
  )
    return true;
  // Atomic exits contain both DLMM and Jupiter instructions. 6001 is also
  // DLMM InvalidBinId: numeric codes without the failing program are ambiguous.
  return /Program JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4 failed: custom program error: 0x1771\b/i.test(
    errors,
  );
}

export function slippageRetryBlockReason(op: Operation): string | undefined {
  if (op.cancelledAt || ["cancelled", "completed"].includes(op.status))
    return "Esta operação já foi encerrada.";
  if (
    op.input.exitRuleId ||
    op.input.manualReposition ||
    op.details.zapParentId ||
    op.id.includes(":zap:")
  )
    return "Gerencie os limites desta operação pelo controle da posição.";
  if (
    !["open", "add", "reshape", "close", "remove", "swap"].includes(
      op.input.action,
    )
  )
    return "Esta operação não permite ajustar a slippage pelo card.";
  if (op.steps.some((s) => s.status === "confirmed") || op.reshapeContinuation)
    return "Parte da operação já confirmou. Use os detalhes para retomar somente as etapas pendentes.";
  if (
    op.status === "executing" ||
    op.recovery?.state === "running" ||
    op.steps.some((s) => ["submitted", "unknown"].includes(s.status))
  )
    return "Aguardando resolver o envio anterior na rede.";
  if (
    op.input.action !== "reshape" &&
    op.input.slippageBps >= MAX_RETRY_SLIPPAGE_BPS
  )
    return "Limite de slippage de 5% atingido.";
}

export function assertSlippageIncrease(op: Operation, bps: number) {
  // Reshape pins activeId and forbids wallet top-ups. Its generic slippage
  // field is not an instruction tolerance: refresh quantities only.
  const reshapeRefresh =
    op.input.action === "reshape" && bps === op.input.slippageBps;
  if (
    !Number.isInteger(bps) ||
    bps < 1 ||
    (!reshapeRefresh &&
      (op.input.action === "reshape" ||
        bps <= op.input.slippageBps ||
        bps > MAX_RETRY_SLIPPAGE_BPS))
  )
    throw new Error("Escolha uma slippage maior que a atual, até 5%.");
  const reason = slippageRetryBlockReason(op);
  if (reason) throw new Error(reason);
  if (!isSlippageFailure(op))
    throw new Error("A falha registrada não é de slippage.");
}
