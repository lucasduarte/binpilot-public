"use client";
import { uiText, uiLocale } from "@/lib/i18n";
import { useState } from "react";
import { SortHeader } from "../sort-header";
import { terminalFetch } from "@/lib/browser-key";
import {
  MagnifyingGlass,
  ChartLineUp,
  X,
  DownloadSimple,
  CaretRight,
} from "@phosphor-icons/react";
import { fmtQuoteAmount } from "@/lib/quote";
import { OperationProgress } from "../operation-progress";
import { claimSaleReceivedSol, isClaimSale } from "@/lib/claim-sale";
import {
  Instrument,
  InstrumentStrip,
  OperationTokens,
} from "../terminal-presentation";
import {
  hasMissingLedgerEvents,
  operationStateView,
} from "@/lib/operation-view";
import { number, operationName, short, time } from "./terminal-helpers";
import {
  LEDGER_WINDOWS,
  ledgerPeriodText,
  ledgerWindowLabel,
} from "@/lib/ledger-filter";
import type { Operation, Pool, Position } from "@/lib/types";
import type { TableSort } from "@/lib/table-sort";
import type { Dispatch, SetStateAction } from "react";
import type { TerminalTab } from "@/lib/terminal-routes";

/** The "?" of the "Fluxo SOL" column. */
export const LEDGER_FLOW_HELP =
  "Fluxo SOL: o quanto o saldo de SOL da carteira mudou em cada operação, " +
  "com as taxas de rede. Não é lucro: abrir uma posição tira SOL da " +
  "carteira e fechar devolve.";

/** "+1.25 SOL", "−0.000034 SOL": which way the wallet's SOL moved. */
export function solFlowText(value: number) {
  const text = number(Math.abs(value), 6);
  const sign = text === "0" ? "" : value < 0 ? "−" : "+";
  return `${sign}${text} SOL`;
}

/** The CSV of what the table shows (the period and the search). */
export const ledgerExportPath = (window: string, search: string) =>
  `/api/terminal/export?window=${encodeURIComponent(window)}${search ? `&q=${encodeURIComponent(search)}` : ""}`;

/** What "Cancelar" asks before it runs (operation-recovery.ts
 * cancelOperation): the steps still to go stop, nothing confirmed is undone. */
export const cancelConfirmText = (op: Operation) =>
  "Cancelar as etapas que faltam? Nada novo é enviado; o que já foi " +
  "enviado ainda pode confirmar e as etapas confirmadas não são desfeitas." +
  (op.input.zapOut
    ? " Tokens já retirados e ainda não vendidos ficam na carteira."
    : "");

/** "Cancelar" of an unfinished operation: asks first, in place. */
export function CancelOperationButton({
  op,
  cancellingId,
  cancelPending,
}: {
  op: Operation;
  cancellingId: string | null;
  cancelPending: (op: Operation) => Promise<void>;
}) {
  const [asking, setAsking] = useState(false);
  if (!asking)
    return (
      <button
        className="button small danger"
        disabled={!!cancellingId}
        onClick={() => setAsking(true)}
      >
        <X size={16} /> {uiText("Cancelar")}
      </button>
    );
  return (
    <span
      className="cancel-confirm"
      role="group"
      aria-label={uiText("Confirmar o cancelamento")}
    >
      <small>{uiText(cancelConfirmText(op))}</small>
      <button
        className="button small danger"
        disabled={!!cancellingId}
        onClick={() => {
          setAsking(false);
          void cancelPending(op);
        }}
      >
        {uiText("Sim, cancelar")}
      </button>
      <button className="button small" onClick={() => setAsking(false)}>
        {uiText("Voltar")}
      </button>
    </span>
  );
}

/** Histórico: the queue of unfinished operations, the period's numbers and
 * the operations table. */
export function LedgerPage({
  account,
  cancelPending,
  cancellingId,
  executionQueue,
  filteredLedger,
  ledgerIncomplete,
  ledgerPending,
  ledgerPeriod,
  ledgerSearch,
  ledgerSort,
  ledgerWindow,
  notify,
  operations,
  poolList,
  portfolioLoaded,
  positions,
  resume,
  setLedgerSearch,
  setLedgerWindow,
  sortedLedger,
  tab,
  veil,
}: {
  account: { address: string } | null;
  cancelPending: (op: Operation) => Promise<void>;
  cancellingId: string | null;
  executionQueue: Operation[];
  filteredLedger: Operation[];
  ledgerIncomplete: boolean;
  ledgerPending: Operation[];
  ledgerPeriod: Operation[];
  ledgerSearch: string;
  ledgerSort: {
    sort: TableSort<string> | undefined;
    toggle: (key: string) => void;
    apply: (rows: readonly Operation[]) => Operation[];
  };
  ledgerWindow: string;
  notify: (text: string) => void;
  operations: Operation[];
  poolList: Pool[];
  portfolioLoaded: boolean;
  positions: Position[];
  resume: (op: Operation) => void;
  setLedgerSearch: Dispatch<SetStateAction<string>>;
  setLedgerWindow: Dispatch<SetStateAction<string>>;
  sortedLedger: Operation[];
  tab: TerminalTab;
  veil: (value: string) => string;
}) {
  const [flowHelp, setFlowHelp] = useState(false);
  return (
    <>
      {tab === "ledger" && executionQueue.length > 0 && (
        <section
          className="panel execution-queue"
          aria-label={uiText("Operações em acompanhamento")}
        >
          <div className="section-heading">
            <div>
              <h2>
                {uiText("Central de execução")}{" "}
                <span className="count">{uiText(executionQueue.length)}</span>
              </h2>
            </div>
          </div>
          {executionQueue.slice(0, 4).map((op) => (
            <div className="execution-queue-item" key={op.id}>
              <div className="execution-queue-heading">
                <strong className="token-amount">
                  <OperationTokens
                    op={op}
                    pools={[...poolList, ...positions.map((p) => p.pool)]}
                  />
                  {uiText(op.summary)}
                </strong>
                <button className="button small" onClick={() => resume(op)}>
                  {uiText("Acompanhar")} <CaretRight size={16} />
                </button>
                {!op.cancelledAt && (
                  <CancelOperationButton
                    op={op}
                    cancellingId={cancellingId}
                    cancelPending={cancelPending}
                  />
                )}
              </div>
              <OperationProgress operation={op} />
            </div>
          ))}
        </section>
      )}
      {tab === "ledger" && (
        <>
          <InstrumentStrip label="Resumo do histórico">
            <Instrument
              label={`Operações · ${ledgerPeriodText(ledgerWindow)}`}
              value={
                account && portfolioLoaded ? String(ledgerPeriod.length) : "—"
              }
            />
            <Instrument
              label="Não concluídas"
              tone={ledgerPending.length ? "warning" : undefined}
              value={
                account && portfolioLoaded ? String(ledgerPending.length) : "—"
              }
            />
            <Instrument
              label="Custos de rede"
              value={veil(
                account && portfolioLoaded
                  ? `${number(ledgerPeriod.flatMap((o) => o.events || []).reduce((s, e) => s + e.feeLamports, 0) / 1e9, 6)} SOL`
                  : "—",
              )}
              sub={ledgerIncomplete ? "Parcial" : undefined}
            />
          </InstrumentStrip>
          <section className="panel ledger-panel">
            <div className="scanner-toolbar">
              <div className="filter-tabs">
                {LEDGER_WINDOWS.map((w) => (
                  <button
                    className={ledgerWindow === w ? "active" : ""}
                    aria-pressed={ledgerWindow === w}
                    key={w}
                    onClick={() => setLedgerWindow(w)}
                  >
                    {uiText(ledgerWindowLabel(w))}
                  </button>
                ))}
              </div>
              <label className="search-field small-search">
                <MagnifyingGlass size={17} />
                <input
                  placeholder={uiText("Buscar operação")}
                  aria-label={uiText("Buscar no histórico")}
                  value={ledgerSearch}
                  onChange={(e) => setLedgerSearch(e.target.value)}
                />
              </label>
              <button
                className="button small"
                disabled={!account}
                title={uiText(
                  "Exporta o que a tabela mostra: o período e a busca.",
                )}
                onClick={async () => {
                  // A plain navigation cannot carry the browser binding
                  // key, so the CSV is fetched and saved from a blob. It
                  // follows the period and the search (ledger-filter.ts).
                  try {
                    const response = await terminalFetch(
                      ledgerExportPath(ledgerWindow, ledgerSearch),
                    );
                    if (!response.ok) throw new Error();
                    const url = URL.createObjectURL(await response.blob());
                    const link = document.createElement("a");
                    link.href = url;
                    link.download = `meteora-historico-${ledgerWindow}.csv`;
                    link.click();
                    setTimeout(() => URL.revokeObjectURL(url), 1000);
                  } catch {
                    notify("Não foi possível exportar o histórico.");
                  }
                }}
              >
                <DownloadSimple size={17} />
                {uiText("Exportar CSV")}
              </button>
            </div>
            {flowHelp && (
              <p id="ledger-flow-help" className="ledger-flow-help">
                {uiText(LEDGER_FLOW_HELP)}
              </p>
            )}
            <div className="table-scroll">
              <table>
                <thead>
                  <tr>
                    {(
                      [
                        ["time", "Horário"],
                        ["operation", "Operação"],
                        ["pool", "Pool"],
                        ["flow", "Fluxo SOL"],
                        ["state", "Estado"],
                      ] as const
                    ).map(([key, label]) => (
                      <SortHeader
                        key={key}
                        column={key}
                        sort={ledgerSort.sort}
                        onSort={ledgerSort.toggle}
                        after={
                          key === "flow" ? (
                            <button
                              type="button"
                              className="position-help"
                              aria-expanded={flowHelp}
                              aria-controls="ledger-flow-help"
                              aria-label={uiText("O que é o Fluxo SOL")}
                              title={uiText("O que é o Fluxo SOL")}
                              onClick={() => setFlowHelp(!flowHelp)}
                            >
                              ?
                            </button>
                          ) : undefined
                        }
                      >
                        {uiText(label)}
                      </SortHeader>
                    ))}
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {sortedLedger.map((op) => (
                    <tr key={op.id}>
                      <td className="mono ledger-time">
                        {new Date(op.createdAt).toLocaleDateString(uiLocale())}
                        <small>{time(op.createdAt)}</small>
                      </td>
                      <td className="ledger-operation">
                        {uiText(operationName(op))}
                      </td>
                      <td className="ledger-pool">
                        <div className="pool-cell">
                          <OperationTokens
                            op={op}
                            pools={[
                              ...poolList,
                              ...positions.map((p) => p.pool),
                            ]}
                          />
                          <div>
                            <strong>
                              {uiText(
                                String(
                                  op.details.name ||
                                    short(
                                      op.input.pool ||
                                        String(op.details.pool || ""),
                                    ),
                                ),
                              )}
                            </strong>
                            <small>{short(op.id)}</small>
                          </div>
                        </div>
                      </td>
                      <td className="mono ledger-flow">
                        {uiText(
                          veil(
                            op.events?.length
                              ? solFlowText(
                                  op.events.reduce(
                                    (s, e) => s + Number(e.solDelta),
                                    0,
                                  ),
                                )
                              : "—",
                          ),
                        )}
                        {hasMissingLedgerEvents(op) && (
                          <small>{uiText("Parcial")}</small>
                        )}
                        {isClaimSale(op) &&
                          op.zapOut?.state === "completed" &&
                          claimSaleReceivedSol(op, operations) !==
                            undefined && (
                            <small>
                              {uiText(
                                veil(
                                  (op.quote ?? op.input.quote) === "USDC"
                                    ? `Com as vendas: ${fmtQuoteAmount("USDC", claimSaleReceivedSol(op, operations)!)}`
                                    : `Com as vendas: ${number(claimSaleReceivedSol(op, operations)!, 6)} SOL`,
                                ),
                              )}
                            </small>
                          )}
                      </td>
                      <td className="ledger-state">
                        <span
                          className={`badge ${operationStateView(op).tone}`}
                        >
                          {uiText(operationStateView(op).label)}
                        </span>
                      </td>
                      <td className="ledger-actions">
                        <button
                          className="button small"
                          onClick={() => resume(op)}
                        >
                          {uiText("Detalhes")} <CaretRight size={13} />
                        </button>
                        {(op.status !== "completed" ||
                          (op.input.zapOut &&
                            op.zapOut?.state !== "completed")) &&
                          !op.cancelledAt && (
                            <CancelOperationButton
                              op={op}
                              cancellingId={cancellingId}
                              cancelPending={cancelPending}
                            />
                          )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {!filteredLedger.length && (
              <div className="empty-state">
                <ChartLineUp size={34} />
                <h3>
                  {account
                    ? uiText("Sem operações")
                    : uiText("Carteira bloqueada")}
                </h3>
              </div>
            )}
          </section>
        </>
      )}
    </>
  );
}
