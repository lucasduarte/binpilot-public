import { createOperation } from "./execution";
import {
  previewPositionExit,
  attachExitProtection,
  assertExitProtection,
} from "./exit-preview";
import { canRequoteExit } from "./exit-requote-policy";
import { reviewHash } from "./server-execution";
import { network } from "./meteora";
import { get, replaceAndCreate } from "./store";
import type { Operation, OperationInput, ExitPreview } from "./types";

type Dependencies = {
  get: typeof get<Operation>;
  commit: typeof replaceAndCreate<Operation>;
  preview: (input: OperationInput, wallet: string) => Promise<ExitPreview>;
  build: (
    input: OperationInput,
    wallet: string,
    preview: ExitPreview,
  ) => Promise<Operation>;
};
const defaults: Dependencies = {
  get,
  commit: replaceAndCreate,
  preview: previewPositionExit,
  build: (input, wallet, preview) =>
    createOperation(input, wallet, preview, { persist: false }),
};

// A requote only prepares unsigned instructions. Submission still requires the
// replacement's own review hash and the existing unlocked-vault authorization.
export async function recalculateExit(
  id: string,
  wallet: string,
  expectedHash: string,
  deps: Partial<Dependencies> = {},
) {
  const d = { ...defaults, ...deps };
  const source = await d.get("operation", id, wallet);
  if (!source || source.wallet !== wallet || source.network !== network)
    throw new Error("Operação indisponível para esta carteira e rede.");
  if (source.input.exitRuleId)
    throw new Error(
      "Recotação desta saída TP/SL indisponível. Cancele a operação, aguarde a resolução das assinaturas e prepare uma nova saída pela posição. Para retomar com os mesmos limites, use o controle TP/SL.",
    );
  const previousResult = async (current: Operation) => {
    if (
      current.details.requoteReviewHash !== expectedHash ||
      !current.details.requotedOperation
    )
      return null;
    return d.get(
      "operation",
      String(current.details.requotedOperation),
      wallet,
    );
  };
  const repeated = await previousResult(source);
  if (repeated) return { operation: repeated, replaced: source };
  if (reviewHash(source) !== expectedHash)
    throw new Error(
      "A revisão mudou. Atualize a operação antes de recalcular.",
    );
  if (!canRequoteExit(source))
    throw new Error(
      "Só é possível recalcular uma saída ainda não assinada. Assinaturas anteriores precisam ser resolvidas no histórico.",
    );
  assertExitProtection(source);
  const input = structuredClone(source.input);
  const preview = await d.preview(input, wallet);
  const operation = await d.build(input, wallet, preview);
  // The atomic builder may obtain a newer compatible route. Use that exact
  // preview and guard rather than binding its instructions to the older quote.
  attachExitProtection(operation, operation.exitPreview || preview);
  if (
    operation.wallet !== wallet ||
    operation.network !== source.network ||
    operation.input.pool !== source.input.pool ||
    operation.input.position !== source.input.position ||
    operation.input.action !== "close" ||
    !operation.input.zapOut ||
    operation.input.slippageBps !== source.input.slippageBps ||
    operation.input.priorityFeeLamports !== source.input.priorityFeeLamports ||
    operation.input.zapMaxPriceImpactBps !==
      source.input.zapMaxPriceImpactBps ||
    operation.input.zapMinOutputSol !== source.input.zapMinOutputSol ||
    !canRequoteExit(operation)
  )
    throw new Error("A nova revisão não preservou os limites da saída.");
  operation.details.requotedFrom = source.id;
  // The close of an Auto Grid position stays one (panel-summary
  // closedKinds): its rule may be gone by now ("Fechar e vender").
  if (source.details.autoGrid === true) operation.details.autoGrid = true;
  const replaced = structuredClone(source);
  replaced.cancelledAt = new Date().toISOString();
  replaced.status = "cancelled";
  replaced.recovery = {
    state: "stopped",
    renewals: source.recovery?.renewals || 0,
    message: "Substituída por uma nova cotação. Esta revisão não será enviada.",
  };
  replaced.details.requotedOperation = operation.id;
  replaced.details.requoteReviewHash = expectedHash;
  if (
    !(await d.commit(
      "operation",
      id,
      wallet,
      source,
      replaced,
      operation.id,
      operation,
    ))
  ) {
    const current = await d.get("operation", id, wallet);
    const result = current && (await previousResult(current));
    if (current && result) return { operation: result, replaced: current };
    throw new Error(
      "A operação mudou durante a cotação. Nenhuma nova revisão foi publicada.",
    );
  }
  return { operation, replaced };
}
