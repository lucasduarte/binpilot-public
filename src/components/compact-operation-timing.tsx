import { uiText } from "@/lib/i18n";
import { formatNumber } from "@/lib/display-format";
import type { Operation } from "@/lib/types";
import { executionMetrics } from "@/lib/execution-metrics";

const time = (ms: number) =>
  `${formatNumber(ms / 1000, { maximumFractionDigits: 2 })} s`;
export function CompactOperationTiming({
  operation,
}: {
  operation: Operation;
}) {
  const metrics = executionMetrics([operation]);
  const rows = [
    ["Montagem", metrics.phases.build.p50Ms],
    ["Pré-assinatura", metrics.phases.prepare.p50Ms],
    ["Assinatura no cofre", metrics.phases.sign.p50Ms],
    ["Aprovação na carteira", metrics.phases.walletApproval.p50Ms],
    ["Resposta do envio · mediana", metrics.phases.send.p50Ms],
    ["Confirmação · mediana", metrics.p50Ms],
    ["Fila RPC na montagem · acumulada", metrics.phases.rpcBuildQueue.p50Ms],
    [
      "Fila RPC na pré-assinatura · acumulada",
      metrics.phases.rpcPrepareQueue.p50Ms,
    ],
    ["Fila RPC por envio · mediana", metrics.phases.rpcSendQueue.p50Ms],
  ] as const;
  if (!rows.some(([, ms]) => ms !== undefined)) return null;
  return (
    <details className="transaction-timing">
      <summary>{uiText("Tempos da execução")}</summary>
      <dl>
        {rows
          .filter(([, ms]) => ms !== undefined)
          .map(([label, ms]) => (
            <div key={label}>
              <dt>{uiText(label)}</dt>
              <dd>{time(ms!)}</dd>
            </div>
          ))}
      </dl>
    </details>
  );
}
