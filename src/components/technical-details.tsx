import { uiText } from "@/lib/i18n";
import { numberFormat } from "@/lib/display-format";
import { strategyLabels } from "@/lib/strategies";
import type { Operation, Strategy } from "@/lib/types";
import { isPrivateReshapeDetail } from "./position-reshape";
import { lamportsToSol } from "./sol-amount-input";

// Internal references and atomic copies of amounts the panel already shows.
const omitted = [
  "requestId",
  "liquidityNext",
  "atomicZapFallbackCode",
  "atomicZapFallbackStage",
  "atomicZapFallbackReason",
  "atomicZapBroadcastSignature",
  "atomicZapBroadcastAt",
  "atomicMinimumLamports",
  "requoteReviewHash",
  "requotedFrom",
  "requotedOperation",
  "inAmountAtomic",
  "minimumOutputAtomic",
];
const labels: Record<string, string> = {
  pool: "Endereço da pool",
  position: "Endereço da posição",
  tokenX: "Mint X",
  tokenY: "Mint Y",
  symbolX: "Token X",
  symbolY: "Token Y",
  router: "Rota",
  name: "Pool",
  minBin: "Bin inferior",
  maxBin: "Bin superior",
  minPrice: "Preço mínimo",
  maxPrice: "Preço máximo",
  bins: "Bins",
  amountX: "Depósito X",
  amountY: "Depósito Y",
  strategy: "Distribuição",
  rentEstimateSol: "Rent estimado (SOL)",
  v1Preview: "Simulação comparativa v1",
  v1Execution: "Agrupamento V1 pelo cofre",
  v1RpcFanout: "Envio simultâneo por RPC",
  v1SavingsLamports: "Economia estimada do grupo",
  v1FeeLamports: "Taxa estimada V1 com gorjeta",
  v1PriorityLamports: "Prioridade total V1",
  v1Accounts: "Contas no pacote v1",
  v1Bytes: "Tamanho v1 (bytes)",
  v1Units: "Consumo simulado v1 (CU)",
  v1Limit: "Limite v1 (CU)",
  v1DataLimit: "Dados carregados v1 (limite em bytes)",
  v1ComparedSteps: "Etapas comparadas com v1",
  tipTotalLamports: "Gorjetas totais",
  tipPerTransactionLamports: "Gorjeta por transação",
  tipMaxLamports: "Teto da gorjeta",
  tipCapped: "Gorjeta limitada ao teto",
  tipSource: "Origem da gorjeta",
  transactionCount: "Transações na rede",
  originalTransactionCount: "Transações antes de agrupar",
  recoveredExistingPool: "Pool existente conferida na rede",
  binStep: "Bin step",
  maxActiveBinSlippage: "Tolerância de bins",
  baseFeePercent: "Taxa base (%)",
  requestedPrice: "Preço solicitado",
  effectivePrice: "Preço efetivo",
  inAmount: "Entrada",
  outAmount: "Saída esperada",
  minimumOutput: "Mínimo recebido",
  priceImpactPercent: "Impacto (%)",
  feeBps: "Taxa (bps)",
  activeId: "Bin ativo",
  price: "Preço atual",
  initialPrice: "Preço inicial",
  inputMint: "Mint de entrada",
  outputMint: "Mint de saída",
  // The opening review's checks (opening-checks.ts).
  marketGapPercent: "Pool × mercado (%)",
  marketPoolPrice: "Preço da pool",
  marketPrice: "Preço de mercado",
  marketPriceUnit: "Unidade do preço",
  marketPriceUnavailable: "Preço de mercado indisponível",
  recentExitAt: "Saída recente do token",
  recentExitKind: "Tipo da saída recente",
  recentExitPnlPercent: "PnL da saída recente (%)",
  newAccountRentSol: "Aluguel de contas novas (SOL)",
  newAccountRentLimitSol: "Limite de aluguel (SOL)",
  recentMovePercent: "Movimento recente do preço (%)",
  recentMoveMinutes: "Janela do movimento (min)",
  depositTransactions: "Transações de depósito",
  // The close of an Auto Grid position (panel-summary closedKinds).
  autoGrid: "Posição em Auto Grid",
};

/** The raw operation details of "Detalhes técnicos e endereços". */
export function TechnicalDetails({
  operation,
  hidden,
}: {
  operation: Operation;
  hidden: boolean;
}) {
  return (
    <div className="review-grid">
      {Object.entries(operation.details)
        .filter(([key]) => !/^token[XY]Tax/.test(key) && !omitted.includes(key))
        .map(([key, value]) => (
          <span key={key}>
            {uiText(labels[key] || key)}
            <strong>
              {isPrivateReshapeDetail(operation, key, hidden)
                ? "••••••"
                : typeof value === "number" && /Lamports$/.test(key)
                  ? uiText(`${lamportsToSol(value)} SOL`)
                  : key === "v1Preview"
                    ? value === "simulated"
                      ? uiText("Simulado, sem envio")
                      : uiText("Simulação indisponível")
                    : typeof value === "number"
                      ? numberFormat({ maximumFractionDigits: 10 }).format(
                          value,
                        )
                      : typeof value === "boolean"
                        ? value
                          ? uiText("Sim")
                          : uiText("Não")
                        : key === "strategy" && value in strategyLabels
                          ? uiText(strategyLabels[value as Strategy])
                          : uiText(String(value))}
            </strong>
          </span>
        ))}
    </div>
  );
}
