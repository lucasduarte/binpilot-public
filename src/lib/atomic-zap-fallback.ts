import type { Operation } from "./types";

/** An atomic exit of the position that already failed: reverted on chain,
 * or given up by its TP/SL because it expired without landing
 * (`cancelReason`). Not any other cancel of one (the owner's, a price
 * refusal before the signature, a manual operation taking over): after
 * those the next exit may be atomic again. */
export function atomicExitFailedBefore(
  op: Pick<
    Operation,
    "network" | "input" | "details" | "steps" | "cancelReason"
  >,
  network: string,
) {
  return (
    op.network === network &&
    op.input.action === "close" &&
    op.details.atomicZap === true &&
    (op.steps.some((step) => step.status === "failed") ||
      op.cancelReason === "exit-lapsed")
  );
}
// Persist only these application-owned messages. Provider errors may contain
// RPC URLs, API keys, request bodies or logs and must never become UI details.
export const atomicZapFallbackMessages = {
  preview_unavailable: "Prévia indisponível ou vencida para saída atômica.",
  non_sol_pair: "A saída atômica exige um par com SOL.",
  range_too_wide:
    "Esta posição possui uma faixa inválida ou acima de 1400 bins.",
  pending_rewards:
    "Recompensas pendentes exigem coleta e conversão por etapas.",
  external_fee_owner:
    "As taxas pertencem a outra carteira; a saída será por etapas.",
  token_program_unsupported: "Este programa de token exige a saída por etapas.",
  token_extensions_unsupported:
    "Este token possui extensões (como taxa de transferência ou hook) ainda incompatíveis com a saída atômica.",
  no_token_to_swap: "A posição não possui tokens para converter além de SOL.",
  in_range:
    "Posição dentro da faixa: a composição muda a cada swap; saída por etapas.",
  atomic_reverted: "A saída atômica desta posição já falhou; saída por etapas.",
  token_kept:
    "Há token marcado para não vender: a saída é por etapas e ele fica na carteira.",
  jupiter_configuration: "Chave Jupiter indisponível para saída atômica.",
  jupiter_auth: "A Jupiter recusou a chave configurada para a saída atômica.",
  jupiter_rate_limit: "A Jupiter limitou as consultas da saída atômica.",
  quote_unavailable: "Cotação atômica indisponível na Jupiter.",
  quote_incompatible:
    "A cotação Jupiter não atende aos parâmetros da saída atômica.",
  price_impact_limit:
    "O impacto da rota atômica excede o limite aprovado ou está indisponível.",
  instructions_unavailable: "Instruções atômicas indisponíveis na Jupiter.",
  route_unsupported:
    "A rota Jupiter exige instruções incompatíveis com a saída atômica.",
  dlmm_route_unavailable:
    "A pool desta posição não permite vender o token direto para SOL na saída atômica.",
  dlmm_quote_unavailable:
    "Cotação atômica indisponível na pool Meteora da posição.",
  dlmm_route_unsupported:
    "A rota pela pool Meteora exige contas incompatíveis com a saída atômica.",
  accounts_unavailable:
    "As contas necessárias à saída atômica não puderam ser consultadas.",
  withdrawal_unsupported:
    "As instruções de retirada exigem a saída por etapas.",
  output_below_minimum:
    "A saída atômica ficou abaixo do mínimo em SOL aprovado.",
  transaction_too_large:
    "A saída atômica excede o tamanho permitido pela Solana.",
  simulation_failed: "A saída atômica não passou na simulação completa.",
  compute_limit: "A saída atômica excede o limite de computação disponível.",
  quote_expired: "A cotação atômica expirou durante a preparação.",
  signing_policy:
    "A saída atômica ficou fora da política de assinatura do cofre; a saída será por etapas.",
  composition_failed: "Não foi possível montar a saída atômica com esta rota.",
  final_preparation_failed:
    "Não foi possível concluir a preparação da saída atômica.",
} as const;

export type AtomicZapFallbackCode = keyof typeof atomicZapFallbackMessages;
export type AtomicZapFallbackStage =
  | "eligibility"
  | "quote"
  | "instructions"
  | "accounts"
  | "composition"
  | "simulation"
  | "final-preparation";

export class AtomicZapError extends Error {
  /** `cause` is the provider or library error this safe code replaced. It
   * goes to the engine log only, never to the interface or the store. */
  constructor(
    public readonly code: AtomicZapFallbackCode,
    public readonly stage: AtomicZapFallbackStage,
    cause?: unknown,
  ) {
    super(
      atomicZapFallbackMessages[code],
      cause === undefined ? undefined : { cause },
    );
    this.name = "AtomicZapError";
  }
}

export function atomicZapFallbackDetails(
  code: AtomicZapFallbackCode,
  stage: AtomicZapFallbackStage,
) {
  return {
    atomicZap: false,
    atomicZapFallbackCode: code,
    atomicZapFallbackStage: stage,
    atomicZapFallbackReason: atomicZapFallbackMessages[code],
  };
}

export function classifyAtomicZapFallback(
  error: unknown,
  stage: AtomicZapFallbackStage,
) {
  if (error instanceof AtomicZapError)
    return atomicZapFallbackDetails(error.code, error.stage);
  if (error instanceof Error) {
    if (error.name === "AtomicZapQuoteExpired")
      return atomicZapFallbackDetails("quote_expired", stage);
    // web3.js does not return a length above the packet size: serializing an
    // oversized message overruns its buffer.
    if (
      error instanceof RangeError &&
      error.message.includes("encoding overruns")
    )
      return atomicZapFallbackDetails("transaction_too_large", stage);
    // These prefixes are generated by our packing/optimization code. Never
    // retain the suffix, which can include untrusted RPC simulation output.
    if (
      error.message.startsWith("Transação excede 1232 bytes.") ||
      error.message.startsWith("A transação excede 1232 bytes.") ||
      error.message === "O orçamento final excede o tamanho permitido."
    )
      return atomicZapFallbackDetails("transaction_too_large", stage);
    if (error.message.startsWith("Simulação recusada antes da assinatura:"))
      return atomicZapFallbackDetails("simulation_failed", stage);
  }
  return atomicZapFallbackDetails(
    stage === "final-preparation"
      ? "final_preparation_failed"
      : "composition_failed",
    stage,
  );
}

export function atomicZapIneligibility(facts: {
  previewReady: boolean;
  hasSolPair: boolean;
  bins: number;
  hasRewards: boolean;
  ownsFees: boolean;
  standardTokens: boolean;
  hasTokensToSwap: boolean;
  /** Active bin inside the range: swaps change the withdrawn amounts after
   * the quote, and the fixed sale size then reverts the whole transaction. */
  inRange?: boolean;
  /** An earlier atomic exit of this position failed: replan by steps. */
  atomicReverted?: boolean;
  /** The plan keeps a token of this pool (the owner's "🔒 Não vender"):
   * the atomic exit sells in its one transaction, so it is never built. */
  keepsToken?: boolean;
}) {
  const code: AtomicZapFallbackCode | undefined = facts.keepsToken
    ? "token_kept"
    : !facts.previewReady
      ? "preview_unavailable"
      : !facts.hasSolPair
        ? "non_sol_pair"
        : !Number.isSafeInteger(facts.bins) ||
            facts.bins < 1 ||
            facts.bins > 1400
          ? "range_too_wide"
          : facts.hasRewards
            ? "pending_rewards"
            : !facts.ownsFees
              ? "external_fee_owner"
              : !facts.standardTokens
                ? "token_program_unsupported"
                : !facts.hasTokensToSwap
                  ? "no_token_to_swap"
                  : facts.inRange
                    ? "in_range"
                    : facts.atomicReverted
                      ? "atomic_reverted"
                      : undefined;
  return code ? atomicZapFallbackDetails(code, "eligibility") : undefined;
}
