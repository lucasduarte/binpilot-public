"use client";
import { BusyButton } from "../busy-button";
import { Skeleton } from "../skeleton";
import type { ReadState } from "@/lib/data-age";
import { uiText, uiLocale } from "@/lib/i18n";
import { Fragment, useState } from "react";
import { SortHeader } from "../sort-header";
import { terminalFetch } from "@/lib/browser-key";
import {
  MagnifyingGlass,
  ChartLineUp,
  X,
  DownloadSimple,
  CaretDown,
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
import {
  ledgerPoolName,
  number,
  operationName,
  short,
  time,
} from "./terminal-helpers";
import {
  ledgerNetworkCost,
  ledgerSolFlow,
  type LedgerRow,
} from "@/lib/ledger-rows";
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

/** What the "Rede" column adds up. */
export const LEDGER_COST_HELP =
  "Taxas da rede e gorjetas das transações da operação. O aluguel das " +
  "contas fica de fora: ele volta.";
/** Lines listed per step of "Mostrar mais". */
export const LEDGER_PAGE = 50;

/** "0.000034 SOL": what the network took. */
export const networkCostText = (value: number | undefined) =>
  value === undefined ? "—" : `${number(value, 6)} SOL`;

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
  if (cancellingId === op.id)
    return (
      <button className="button small danger" disabled aria-busy="true">
        <X size={16} /> {uiText("Cancelando…")}
      </button>
    );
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
  hidden,
  ledgerIncomplete,
  ledgerPending,
  ledgerPeriod,
  ledgerSearch,
  ledgerSort,
  ledgerWindow,
  notify,
  operations,
  poolList,
  operationsRead,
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
  hidden: boolean;
  ledgerIncomplete: boolean;
  ledgerPending: LedgerRow[];
  ledgerPeriod: LedgerRow[];
  ledgerSearch: string;
  ledgerSort: {
    sort: TableSort<string> | undefined;
    toggle: (key: string) => void;
    apply: (rows: readonly LedgerRow[]) => LedgerRow[];
  };
  ledgerWindow: string;
  notify: (text: string) => void;
  operations: Operation[];
  poolList: Pool[];
  /** The operations' first read (nothing is "0" before it). */
  operationsRead: ReadState;
  positions: Position[];
  resume: (op: Operation) => void;
  setLedgerSearch: Dispatch<SetStateAction<string>>;
  setLedgerWindow: Dispatch<SetStateAction<string>>;
  sortedLedger: LedgerRow[];
  tab: TerminalTab;
  veil: (value: string) => string;
}) {
  const [flowHelp, setFlowHelp] = useState(false);
  const [shown, setShown] = useState(LEDGER_PAGE);
  const [open, setOpen] = useState<readonly string[]>([]);
  const more = sortedLedger.length - shown;
  const tokenPools = [...poolList, ...positions.map((p) => p.pool)];
  const periodCost = ledgerNetworkCost(ledgerPeriod.flatMap(({ ops }) => ops));
  /** One line: an operation, a rebalance in blocks (`row`) or, under it, one
   * of its blocks (`block`, from 1). */
  const line = (
    op: Operation,
    ops: readonly Operation[],
    { row, block }: { row?: LedgerRow; block?: number } = {},
  ) => {
    const flow = ledgerSolFlow(ops);
    const state = operationStateView(op);
    const expanded = !!row && open.includes(row.key);
    const received =
      isClaimSale(op) && op.zapOut?.state === "completed"
        ? claimSaleReceivedSol(op, operations)
        : undefined;
    return (
      <tr className={block ? "ledger-block" : undefined}>
        <td className="mono ledger-time">
          {new Date(op.createdAt).toLocaleDateString(uiLocale())}
          <small>{time(op.createdAt)}</small>
        </td>
        <td className="ledger-operation">
          {uiText(block ? `Bloco ${block}` : operationName(op))}
          {!!row?.blocks.length && (
            <button
              type="button"
              className="ledger-blocks"
              aria-expanded={expanded}
              onClick={() =>
                setOpen(
                  expanded
                    ? open.filter((key) => key !== row.key)
                    : [...open, row.key],
                )
              }
            >
              {uiText(
                row.blocks.length === 1
                  ? "1 bloco"
                  : `${row.blocks.length} blocos`,
              )}
              {expanded ? <CaretDown size={11} /> : <CaretRight size={11} />}
            </button>
          )}
        </td>
        <td className="ledger-pool">
          <div className="pool-cell">
            {!block && <OperationTokens op={op} pools={tokenPools} />}
            <div>
              {!block && <strong>{uiText(ledgerPoolName(op))}</strong>}
              <small>{short(op.id)}</small>
            </div>
          </div>
        </td>
        <td className="mono num ledger-flow">
          {uiText(veil(flow === undefined ? "—" : solFlowText(flow)))}
          {ops.some(hasMissingLedgerEvents) && (
            <small>{uiText("Parcial")}</small>
          )}
          {received !== undefined && (
            <small>
              {uiText(
                veil(
                  (op.quote ?? op.input.quote) === "USDC"
                    ? `Com as vendas: ${fmtQuoteAmount("USDC", received)}`
                    : `Com as vendas: ${number(received, 6)} SOL`,
                ),
              )}
            </small>
          )}
        </td>
        <td className="mono num ledger-cost" data-label={uiText("Rede")}>
          {uiText(veil(networkCostText(ledgerNetworkCost(ops))))}
        </td>
        <td className="ledger-state">
          <span className={`badge ${state.tone}`}>{uiText(state.label)}</span>
        </td>
        <td className="ledger-actions">
          <button className="button small" onClick={() => resume(op)}>
            {uiText("Detalhes")} <CaretRight size={13} />
          </button>
          {(op.status !== "completed" ||
            (op.input.zapOut && op.zapOut?.state !== "completed")) &&
            !op.cancelledAt && (
              <CancelOperationButton
                op={op}
                cancellingId={cancellingId}
                cancelPending={cancelPending}
              />
            )}
        </td>
      </tr>
    );
  };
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
                  <OperationTokens op={op} pools={tokenPools} />
                  {/* The summary says the amounts. */}
                  {uiText(
                    hidden
                      ? `${operationName(op)} · ${ledgerPoolName(op)}`
                      : op.summary,
                  )}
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
                account && operationsRead.at !== undefined
                  ? String(ledgerPeriod.length)
                  : "—"
              }
            />
            <Instrument
              label="Não concluídas"
              tone={ledgerPending.length ? "warning" : undefined}
              value={
                account && operationsRead.at !== undefined
                  ? String(ledgerPending.length)
                  : "—"
              }
            />
            <Instrument
              label="Custos de rede"
              value={veil(
                account && operationsRead.at !== undefined
                  ? networkCostText(periodCost ?? 0)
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
                    onClick={() => {
                      setLedgerWindow(w);
                      setShown(LEDGER_PAGE);
                    }}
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
                  onChange={(e) => {
                    setLedgerSearch(e.target.value);
                    setShown(LEDGER_PAGE);
                  }}
                />
              </label>
              <BusyButton
                className="button small"
                disabled={!account}
                busyText="Exportando…"
                title={uiText(
                  "Exporta o que a tabela mostra: o período e a busca.",
                )}
                onPress={async () => {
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
              </BusyButton>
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
                        ["cost", "Rede"],
                        ["state", "Estado"],
                      ] as const
                    ).map(([key, label]) => (
                      <SortHeader
                        key={key}
                        column={key}
                        className={
                          key === "flow" || key === "cost" ? "num" : undefined
                        }
                        title={key === "cost" ? LEDGER_COST_HELP : undefined}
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
                  {sortedLedger.slice(0, shown).map((row) => (
                    <Fragment key={row.key}>
                      {line(row.op, row.ops, { row })}
                      {open.includes(row.key) &&
                        row.blocks.map((op, i) => (
                          <Fragment key={op.id}>
                            {line(op, [op], { block: i + 1 })}
                          </Fragment>
                        ))}
                    </Fragment>
                  ))}
                </tbody>
              </table>
            </div>
            {more > 0 && (
              <button
                type="button"
                className="button small closed-pnl-more"
                onClick={() => setShown(shown + LEDGER_PAGE)}
              >
                {uiText(
                  `Mostrar mais ${Math.min(more, LEDGER_PAGE)} · faltam ${more}`,
                )}
              </button>
            )}
            {!sortedLedger.length &&
              (account && operationsRead.at === undefined ? (
                operationsRead.failed ? (
                  <div className="empty-state">
                    <ChartLineUp size={34} />
                    <h3>{uiText("Não consegui ler as operações")}</h3>
                  </div>
                ) : (
                  <Skeleton label="Lendo as operações…" count={6} />
                )
              ) : (
                <div className="empty-state">
                  <ChartLineUp size={34} />
                  <h3>
                    {account
                      ? uiText("Sem operações")
                      : uiText("Carteira bloqueada")}
                  </h3>
                </div>
              ))}
          </section>
        </>
      )}
    </>
  );
}
