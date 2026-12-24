"use client";
import { uiText } from "@/lib/i18n";
import { formatNumber } from "@/lib/display-format";
import { countOf } from "@/lib/plural";

import { useState } from "react";
import { RpcDiagnostics } from "./rpc-diagnostics";
import type { Operation } from "@/lib/types";
import {
  executionMetrics,
  executionCohorts,
  executionIdentity,
  filterExecutionOperations,
  compareExecutionCohorts,
  EXECUTION_ENGINE_VERSION,
  MIN_P95_SAMPLES,
  UNVERSIONED_ENGINE,
  type ExecutionCohort,
  type ExecutionFilters,
} from "@/lib/execution-metrics";
import type { SortColumns } from "@/lib/table-sort";
import { SortHeader, useTableSort } from "./sort-header";

const duration = (ms: number | undefined) =>
  ms === undefined
    ? "—"
    : ms >= 1000
      ? `${formatNumber(ms / 1000, { maximumFractionDigits: 2 })} s`
      : `${Math.round(ms)} ms`;
const phaseNames = {
  build: "Montagem do plano",
  prepare: "Pré-assinatura",
  walletApproval: "Aprovação na carteira (inclui espera humana)",
  rpcBuildQueue: "Fila RPC acumulada · montagem",
  rpcPrepareQueue: "Fila RPC acumulada · pré-assinatura",
  rpcSendQueue: "Fila RPC acumulada · envio",
  quote: "Cotação",
  sign: "Assinatura local",
  simulation: "Simulação final",
  queue: "Fila do provedor",
  firstAccept: "Primeiro aceite do envio Jito",
  firstAcceptJito: "Jito aceitou primeiro",
  firstAcceptRpc: "RPC paralelo aceitou primeiro",
  send: "Resposta do envio",
  total: "Envio → confirmação da operação",
  workflow: "Zap Out completo, com swaps",
};
const labels: Record<string, string> = {
  unversioned: "Histórico sem versão",
  "dlmm-v2": "Execução v2",
  "dlmm-v3": "Execução v3 · tempos RPC",
  "dlmm-v4": "Execução v4",
  "dlmm-v5": "Execução v5",
  "jupiter-v1": "Jupiter v1",
  "jupiter-v2": "Jupiter v2",
  open: "Abrir posição",
  add: "Adicionar",
  remove: "Retirar",
  claim: "Coletar",
  close: "Fechar",
  "zap-out": "Zap Out",
  "create-pool": "Criar pool",
  reposition: "Reposicionar",
  reshape: "Redistribuir",
  swap: "Swap",
  burn: "Queimar poeira",
  "burn-v1": "Queima v1",
  rpc: "RPC",
  jito: "Jito · uma região",
  "jito-multi": "Jito · multirregião",
  "jito-rpc": "Jito + RPC · uma região",
  "jito-multi-rpc": "Jito + RPC · multirregião",
  "jito-rpc-unknown": "Jito + RPC · regiões sem registro",
  "jito-unknown": "Jito · modo sem registro",
  jupiter: "Jupiter Send",
  sender: "Helius Sender",
  "jupiter-execute": "Jupiter Swap",
  unknown: "Sem registro",
  mixed: "Múltiplos transportes",
  atomic: "Atômico · Jupiter",
  "atomic-meteora": "Atômico · Pool Meteora",
  "withdrawal-recovery": "Retirada e swaps",
  parallel: "Paralelo",
  sequential: "Sequencial",
};
const label = (value: string) => labels[value] || value;
const signedDuration = (value: number) =>
  `${value > 0 ? "+" : value < 0 ? "−" : ""}${duration(Math.abs(value))}`;

type Phases = ReturnType<typeof executionMetrics>["phases"];
type Phase = Phases[keyof Phases];
type PhaseRow = [string, Phase];
type ComparisonRow = {
  comparison: ReturnType<typeof compareExecutionCohorts>[number];
  key: "firstAccept" | "confirmation" | "total" | "workflow";
};
const comparisonValue = (row: ComparisonRow) => row.comparison[row.key];
/** Sortable columns of the diagnostics tables (the three-figure cells sort
 * by their median). Without a click they keep the computed order. */
const COHORT_COLUMNS = {
  group: {
    value: (c: ExecutionCohort) =>
      `${label(c.engine)} ${label(c.action)} ${label(c.path)}`,
    first: "asc",
  },
  operations: { value: (c: ExecutionCohort) => c.operations, first: "desc" },
  firstAccept: {
    value: (c: ExecutionCohort) => c.phases.firstAccept.p50Ms,
    first: "desc",
  },
  confirmation: {
    value: (c: ExecutionCohort) => c.confirmation.p50Ms,
    first: "desc",
  },
  total: { value: (c: ExecutionCohort) => c.phases.total.p50Ms, first: "desc" },
  workflow: {
    value: (c: ExecutionCohort) => c.phases.workflow.p50Ms,
    first: "desc",
  },
} satisfies SortColumns<ExecutionCohort>;
const COMPARISON_COLUMNS = {
  group: {
    value: ({ comparison: { current } }: ComparisonRow) =>
      `${label(current.action)} ${label(current.path)} ${label(current.transport)} ${current.network}`,
    first: "asc",
  },
  samples: {
    value: (r: ComparisonRow) => comparisonValue(r)?.currentSamples,
    first: "desc",
  },
  p50: {
    value: (r: ComparisonRow) => comparisonValue(r)?.p50DeltaMs,
    first: "desc",
  },
  p95: {
    value: (r: ComparisonRow) => comparisonValue(r)?.p95DeltaMs,
    first: "desc",
  },
} satisfies SortColumns<ComparisonRow>;
const PHASE_COLUMNS = {
  phase: {
    value: ([key]: PhaseRow) => phaseNames[key as keyof typeof phaseNames],
    first: "asc",
  },
  samples: { value: ([, p]: PhaseRow) => p.samples, first: "desc" },
  missing: { value: ([, p]: PhaseRow) => p.missing, first: "desc" },
  p50: { value: ([, p]: PhaseRow) => p.p50Ms, first: "desc" },
  p95: { value: ([, p]: PhaseRow) => p.p95Ms, first: "desc" },
} satisfies SortColumns<PhaseRow>;

export function OperationTiming({ operation }: { operation: Operation }) {
  const metrics = executionMetrics([operation]);
  const identity = executionIdentity(operation);
  return (
    <details
      className="execution-diagnostics"
      aria-label={uiText("Tempos desta operação")}
    >
      <summary>
        {uiText("Tempos desta operação ·")} {uiText(label(identity.engine))}
      </summary>
      <p className="muted">
        {uiText(label(identity.path))} · {uiText(label(identity.transport))} ·{" "}
        {uiText(metrics.samples)} {uiText("confirmações")}
      </p>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>{uiText("Etapa")}</th>
              <th>{uiText("Amostras")}</th>
              <th>{uiText("Mediana")}</th>
              <th>{uiText("P95")}</th>
            </tr>
          </thead>
          <tbody>
            {Object.entries(metrics.phases)
              .filter(
                ([key, phase]) =>
                  (key !== "workflow" || operation.input.zapOut) &&
                  (!key.startsWith("firstAccept") || phase.samples > 0),
              )
              .map(([key, phase]) => (
                <tr key={key}>
                  <td>{uiText(phaseNames[key as keyof typeof phaseNames])}</td>
                  <td>{uiText(phase.samples)}</td>
                  <td>{uiText(duration(phase.p50Ms))}</td>
                  <td>{uiText(duration(phase.p95Ms))}</td>
                </tr>
              ))}
            <tr>
              <td>{uiText("Confirmação por transação")}</td>
              <td>{uiText(metrics.samples)}</td>
              <td>{uiText(duration(metrics.p50Ms))}</td>
              <td>{uiText(duration(metrics.p95Ms))}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </details>
  );
}

export function ExecutionDiagnostics({
  operations,
}: {
  operations: Operation[];
}) {
  const [expanded, setExpanded] = useState(false);
  const [filters, setFilters] = useState<ExecutionFilters>({});
  const [baseline, setBaseline] = useState("dlmm-v4");
  const [current, setCurrent] = useState(EXECUTION_ENGINE_VERSION);
  const identities = operations.map(executionIdentity);
  const versions = [
    ...new Set([
      UNVERSIONED_ENGINE,
      "dlmm-v2",
      "dlmm-v4",
      EXECUTION_ENGINE_VERSION,
      ...identities.map((item) => item.engine),
    ]),
  ];
  const selected = filterExecutionOperations(operations, filters);
  const metrics = executionMetrics(selected);
  const cohorts = executionCohorts(selected);
  const comparisons = compareExecutionCohorts(cohorts, baseline, current);
  const cohortTable = useTableSort("diagnostics-cohorts", COHORT_COLUMNS);
  const comparisonTable = useTableSort(
    "diagnostics-comparisons",
    COMPARISON_COLUMNS,
  );
  const phaseTable = useTableSort("diagnostics-phases", PHASE_COLUMNS);
  const comparisonRows: ComparisonRow[] = comparisons.flatMap((comparison) =>
    (["firstAccept", "confirmation", "total", "workflow"] as const)
      .filter((key) =>
        key === "firstAccept"
          ? !!comparison.current.phases.firstAccept.samples
          : key !== "workflow" || comparison.current.action === "zap-out",
      )
      .map((key) => ({ comparison, key })),
  );
  const compute = selected
    .flatMap((op) => op.steps)
    .filter(
      (step) =>
        Number.isFinite(step.metrics?.unitsConsumed) &&
        Number.isFinite(step.metrics?.unitsRequested) &&
        step.metrics!.unitsConsumed! >= 0 &&
        step.metrics!.unitsRequested! > 0,
    );
  const consumed = compute.reduce(
    (sum, step) => sum + step.metrics!.unitsConsumed!,
    0,
  );
  const requested = compute.reduce(
    (sum, step) => sum + step.metrics!.unitsRequested!,
    0,
  );
  return (
    <details
      className="panel execution-diagnostics"
      aria-label={uiText("Diagnóstico das execuções")}
      onToggle={(event) => setExpanded(event.currentTarget.open)}
    >
      <summary className="section-heading">
        <h3>{uiText("Diagnóstico das execuções")}</h3>
        <span className="badge">
          {uiText(metrics.samples)} {uiText("confirmações medidas")}
        </span>
      </summary>
      {expanded && <RpcDiagnostics />}
      <div className="form-grid">
        {(["action", "transport", "network"] as const).map((key) => (
          <label className="field-label" key={key}>
            <span>
              {uiText(
                { action: "Ação", transport: "Transporte", network: "Rede" }[
                  key
                ],
              )}
            </span>
            <select
              value={filters[key] || ""}
              onChange={(event) =>
                setFilters({
                  ...filters,
                  [key]: event.target.value || undefined,
                })
              }
            >
              <option value="">{uiText("Todos")}</option>
              {[...new Set(identities.map((identity) => identity[key]))]
                .sort()
                .map((value) => (
                  <option key={value} value={value}>
                    {uiText(label(value))}
                  </option>
                ))}
            </select>
          </label>
        ))}
        <label className="field-label">
          <span>{uiText("Referência")}</span>
          <select
            value={baseline}
            onChange={(event) => setBaseline(event.target.value)}
          >
            {versions.map((version) => (
              <option key={version} value={version}>
                {uiText(label(version))}
              </option>
            ))}
          </select>
        </label>
        <label className="field-label">
          <span>{uiText("Comparar com")}</span>
          <select
            value={current}
            onChange={(event) => setCurrent(event.target.value)}
          >
            {versions.map((version) => (
              <option key={version} value={version}>
                {uiText(label(version))}
              </option>
            ))}
          </select>
        </label>
      </div>
      {metrics.phases.firstAccept.samples > 0 && (
        <p className="muted">
          {uiText(
            "Primeiro aceite por envio, incluindo a fila. A resposta do provedor não identifica quem incluiu a transação na rede.",
          )}
        </p>
      )}
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              {(
                [
                  ["group", "Versão / grupo"],
                  ["operations", "Operações"],
                  ["firstAccept", "Aceite: n · mediana · P95"],
                  ["confirmation", "Confirmação: n · mediana · P95"],
                  ["total", "Operação: n · mediana · P95"],
                  ["workflow", "Zap completo: n · mediana · P95"],
                ] as const
              ).map(([key, text]) => (
                <SortHeader
                  key={key}
                  column={key}
                  sort={cohortTable.sort}
                  onSort={cohortTable.toggle}
                  title={
                    text.includes("mediana")
                      ? uiText("Ordena pela mediana")
                      : undefined
                  }
                >
                  {uiText(text)}
                </SortHeader>
              ))}
            </tr>
          </thead>
          <tbody>
            {cohortTable.apply(cohorts).map((cohort) => (
              <tr key={cohort.key}>
                <td>
                  {uiText(label(cohort.engine))}
                  <br />
                  <small>
                    {uiText(label(cohort.action))} ·{" "}
                    {uiText(label(cohort.path))} ·{" "}
                    {uiText(label(cohort.transport))} · {uiText(cohort.network)}
                  </small>
                </td>
                <td>
                  {uiText(cohort.operations)} ({uiText(cohort.completed)}{" "}
                  {uiText("concluídas)")}
                  <br />
                  <small>
                    {uiText(cohort.attempts)} {uiText("transações enviadas")}
                  </small>
                </td>
                {[
                  cohort.phases.firstAccept,
                  cohort.confirmation,
                  cohort.phases.total,
                  cohort.phases.workflow,
                ].map((sample, index) => (
                  <td key={index}>
                    {uiText(sample.samples)} · {uiText(duration(sample.p50Ms))}{" "}
                    · {uiText(duration(sample.p95Ms))}
                    {sample.missing > 0 && (
                      <>
                        <br />
                        <small>
                          {uiText(sample.missing)} {uiText("sem tempo válido")}
                        </small>
                      </>
                    )}
                  </td>
                ))}
              </tr>
            ))}
            {!cohorts.length && (
              <tr>
                <td colSpan={6}>{uiText("Sem operações.")}</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              {(
                [
                  ["group", "Grupo / medida", undefined],
                  [
                    "samples",
                    "Amostras: referência / atual",
                    "Ordena pelas amostras atuais",
                  ],
                  ["p50", "Diferença da mediana", undefined],
                  ["p95", "Diferença do P95", undefined],
                ] as const
              ).map(([key, text, title]) => (
                <SortHeader
                  key={key}
                  column={key}
                  sort={comparisonTable.sort}
                  onSort={comparisonTable.toggle}
                  title={uiText(title)}
                >
                  {uiText(text)}
                </SortHeader>
              ))}
            </tr>
          </thead>
          <tbody>
            {comparisonTable
              .apply(comparisonRows)
              .map(({ comparison, key }) => {
                const value = comparison[key];
                const sparse =
                  value &&
                  Math.min(value.baselineSamples, value.currentSamples) <
                    MIN_P95_SAMPLES;
                return (
                  <tr key={`${comparison.current.key}:${key}`}>
                    <td>
                      {uiText(label(comparison.current.action))} ·{" "}
                      {uiText(label(comparison.current.path))} ·{" "}
                      {uiText(label(comparison.current.transport))} ·{" "}
                      {uiText(comparison.current.network)}
                      <br />
                      <small>
                        {key === "confirmation"
                          ? uiText("Confirmação por transação")
                          : uiText(phaseNames[key])}
                      </small>
                    </td>
                    <td>
                      {value
                        ? uiText(
                            `${value.baselineSamples} / ${value.currentSamples}`,
                          )
                        : uiText("Sem base comparável")}
                      {sparse && (
                        <>
                          <br />
                          <small>
                            {uiText(
                              `Amostra insuficiente para P95 · mínimo de ${MIN_P95_SAMPLES} por grupo`,
                            )}
                          </small>
                        </>
                      )}
                    </td>
                    <td>
                      {value ? uiText(signedDuration(value.p50DeltaMs)) : "—"}
                    </td>
                    <td>
                      {value && !sparse
                        ? uiText(signedDuration(value.p95DeltaMs))
                        : "—"}
                    </td>
                  </tr>
                );
              })}
            {!comparisons.length && (
              <tr>
                <td colSpan={4}>{uiText("Sem medições.")}</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              {(
                [
                  ["phase", "Etapa no filtro"],
                  ["samples", "Amostras"],
                  ["missing", "Sem tempo válido"],
                  ["p50", "Mediana"],
                  ["p95", "P95"],
                ] as const
              ).map(([key, text]) => (
                <SortHeader
                  key={key}
                  column={key}
                  sort={phaseTable.sort}
                  onSort={phaseTable.toggle}
                >
                  {uiText(text)}
                </SortHeader>
              ))}
            </tr>
          </thead>
          <tbody>
            {phaseTable
              .apply(
                Object.entries(metrics.phases).filter(
                  ([key, phase]) =>
                    !key.startsWith("firstAccept") ||
                    phase.samples + phase.missing > 0,
                ),
              )
              .map(([key, phase]) => (
                <tr key={key}>
                  <td>{uiText(phaseNames[key as keyof typeof phaseNames])}</td>
                  <td>{uiText(phase.samples)}</td>
                  <td>{uiText(phase.missing)}</td>
                  <td>{uiText(duration(phase.p50Ms))}</td>
                  <td>{uiText(duration(phase.p95Ms))}</td>
                </tr>
              ))}
          </tbody>
        </table>
      </div>
      <p>
        {uiText(metrics.savedTransactions)} {uiText("transações agrupadas ·")}{" "}
        {uiText(countOf(metrics.rebroadcasts, "reenvio", "reenvios"))} ·{" "}
        {uiText(countOf(metrics.failedAttempts, "falha", "falhas"))}
      </p>
      {requested > 0 && (
        <p>
          {uiText("Compute consumido / solicitado:")} {formatNumber(consumed)} /{" "}
          {formatNumber(requested)} {uiText("CU (")}
          {formatNumber((100 * consumed) / requested, {
            maximumFractionDigits: 1,
          })}
          %).
        </p>
      )}
    </details>
  );
}
