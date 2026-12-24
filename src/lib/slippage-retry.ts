import { createOperation, reconcile } from "./execution";
import { quoteSwap } from "./jupiter";
import { previewPositionExit, attachExitProtection } from "./exit-preview";
import { assertPositionExitAttemptsResolved } from "./position-exit-resolution";
import { isRecoveryActive } from "./operation-recovery";
import { reviewHash } from "./server-execution";
import { network } from "./meteora";
import { get, replaceAndCreate } from "./store";
import { assertSlippageIncrease } from "./slippage-retry-policy";
import type { Operation, OperationInput } from "./types";

const defaults = {
  vaultPlan: false,
  get: (id: string, wallet: string) => get<Operation>("operation", id, wallet),
  active: isRecoveryActive,
  reconcile: (op: Operation) => reconcile(op, false),
  resolve: assertPositionExitAttemptsResolved,
  build: async (
    input: OperationInput,
    wallet: string,
    source?: Operation,
    vaultPlan = false,
  ) => {
    if (input.action === "swap")
      return quoteSwap(input, wallet, undefined, { persist: false });
    const preview = input.zapOut
      ? await previewPositionExit(input, wallet)
      : undefined;
    const op = await createOperation(input, wallet, preview, {
      persist: false,
      vaultPlan,
      delivery: source?.delivery,
    });
    return preview ? attachExitProtection(op, op.exitPreview || preview) : op;
  },
  commit: (before: Operation, replaced: Operation, fresh: Operation) =>
    replaceAndCreate(
      "operation",
      before.id,
      before.wallet,
      before,
      replaced,
      fresh.id,
      fresh,
    ),
};

/** Explicit user-approved increase. Never edit signed bytes or replay a partial
 * deposit; atomically retire the old plan only after every signature resolves. */
export async function retryWithSlippage(
  id: string,
  wallet: string,
  expectedHash: string,
  bps: number,
  deps: Partial<typeof defaults> = {},
) {
  const d = { ...defaults, ...deps };
  let source = await d.get(id, wallet);
  if (!source || source.wallet !== wallet || source.network !== network)
    throw new Error("Operação indisponível para esta carteira e rede.");
  const repeated = async (op: Operation) => {
    if (
      op.details.slippageRetryHash !== expectedHash ||
      op.details.slippageRetryBps !== bps ||
      !op.details.slippageRetryId
    )
      return null;
    return d.get(String(op.details.slippageRetryId), wallet);
  };
  const existing = await repeated(source);
  if (existing) return { operation: existing, replaced: source };
  if (reviewHash(source) !== expectedHash)
    throw new Error(
      "A operação mudou. Atualize o acompanhamento antes de tentar novamente.",
    );
  if (d.active(id))
    throw new Error(
      "A execução anterior ainda está terminando. Aguarde e tente novamente.",
    );
  assertSlippageIncrease(source, bps);
  source = await d.reconcile(source);
  assertSlippageIncrease(source, bps);
  await d.resolve(source);
  const input = { ...structuredClone(source.input), slippageBps: bps };
  const operation = await d.build(input, wallet, source, d.vaultPlan);
  if (
    operation.id === source.id ||
    operation.wallet !== wallet ||
    operation.network !== source.network ||
    JSON.stringify(operation.input) !== JSON.stringify(input) ||
    operation.status !== "review" ||
    operation.steps.some((s) => s.signature || s.status !== "ready") ||
    JSON.stringify(operation.delivery) !== JSON.stringify(source.delivery)
  )
    throw new Error(
      "A nova tentativa alterou a configuração da operação. Nenhuma transação foi enviada.",
    );
  operation.details.slippageRetriedFrom = source.id;
  // The close of an Auto Grid position stays one (panel-summary
  // closedKinds): its rule may be gone by now ("Fechar e vender").
  if (source.details.autoGrid === true) operation.details.autoGrid = true;
  const replaced = structuredClone(source);
  replaced.cancelledAt = new Date().toISOString();
  replaced.status = "cancelled";
  replaced.recovery = {
    state: "stopped",
    renewals: source.recovery?.renewals || 0,
    message:
      source.input.action === "reshape"
        ? "Substituída por redistribuição recalculada, preservando a faixa."
        : `Substituída por tentativa com slippage de ${bps / 100}%.`,
  };
  replaced.details.slippageRetryId = operation.id;
  replaced.details.slippageRetryHash = expectedHash;
  replaced.details.slippageRetryBps = bps;
  if (!(await d.commit(source, replaced, operation))) {
    const current = await d.get(id, wallet);
    const result = current && (await repeated(current));
    if (current && result) return { operation: result, replaced: current };
    throw new Error(
      "A operação mudou durante o cálculo. Nenhuma nova tentativa foi publicada.",
    );
  }
  return { operation, replaced };
}
