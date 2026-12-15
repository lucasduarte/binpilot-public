import type { Operation, OperationInput } from "./types";

export function assertManualWalletInput(input: OperationInput) {
  if (
    input.followRange ||
    input.exitTrigger ||
    input.exitRuleId ||
    input.followRuleId ||
    // The Auto Grid dual (opening, move, rebalance) arms and runs on the
    // local vault.
    input.autoGridDual ||
    // A ladder part is opened by the ladder on the local vault.
    input.splitLadderPart ||
    // A "próximo andar" is planned and sent by the engine on the local vault
    // (engine-next-floor.ts).
    input.nextFloor ||
    (input.action === "reposition" && !input.manualReposition)
  )
    throw new Error(
      "Automações exigem o cofre local. Na carteira externa, aprove cada operação manualmente.",
    );
}
export function assertManualWalletOperation(op: Operation) {
  assertManualWalletInput(op.input);
  // A dollar-world opening (an Auto Grid, or a plain position with both
  // tokens since 12/12) is planned and sent on the local vault, as the
  // panel says.
  if (op.input.action === "open" && (op.quote ?? op.input.quote) === "USDC")
    throw new Error(
      "As pools em dólar (USDC) só abrem com o cofre local desbloqueado.",
    );
  if (op.recovery?.state === "running")
    throw new Error(
      "Interrompa a recuperação automática antes de assumir esta operação na carteira.",
    );
  if (op.input.zapOut && !op.details.atomicZap)
    throw new Error(
      op.input.action === "claim"
        ? "Coletar + vender exige o cofre local. Na carteira externa, colete e aprove os swaps para SOL manualmente."
        : "Este Zap Out exige swaps posteriores. Na carteira externa, retire a liquidez e aprove os swaps para SOL manualmente, ou utilize o cofre local.",
    );
}
