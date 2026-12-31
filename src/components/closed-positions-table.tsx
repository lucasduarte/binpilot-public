"use client";
import { uiText } from "@/lib/i18n";
import { Fragment, useEffect, useMemo, useState } from "react";
import { CaretDown, CaretUp, MagnifyingGlass } from "@phosphor-icons/react";
import { cardAmount, cardNumber, type CardCurrency } from "@/lib/card-format";
import {
  closedColumns,
  closedSortOn,
  NEWEST_CLOSED,
  closedFigures,
  closedRow,
  filterClosedRows,
  type ClosedResult,
  type ClosedRow,
} from "@/lib/closed-rows";
import {
  walletClosedShareModel,
  type PnlShareModel,
} from "@/lib/pnl-share-card";
import { fmtQuoteAmount } from "@/lib/quote";
import { walletStory } from "@/lib/position-story";
import type { RecentClosed } from "@/lib/recent-closed";
import { sortTable } from "@/lib/table-sort";
import type { Operation, Pool } from "@/lib/types";
import { useCardCurrency } from "./card-currency";
import { ClosedPnlCard, WalletClosedCard } from "./closed-pnl-card";
import {
  closedDate,
  closedDuration,
  shortAddress,
  storedSymbol,
} from "./closed-position-card";
import { QuoteChip } from "./quote-chip";
import { SortHeader, useTableSort } from "./sort-header";
import { loadTokenMetadata, TokenPair, useDisplayPool } from "./token-avatar";
import { useNarrowScreen } from "./use-narrow-screen";
import { quoteSigned } from "./usdc-ui";

/** Closed positions listed per step of "Mostrar mais". */
export const CLOSED_PAGE = 10;

const RESULTS: readonly { id: ClosedResult; label: string }[] = [
  { id: "all", label: "Todas" },
  { id: "gain", label: "Ganhos" },
  { id: "loss", label: "Perdas" },
];
const COLUMNS = [
  ["pool", "Pool", ""],
  ["closedAt", "Encerrada", ""],
  ["duration", "Durou", "num closed-extra"],
  ["fees", "Taxas", "num closed-extra"],
  ["pnl", "PnL", "num"],
  ["percent", "%", "num closed-percent"],
] as const;
const VEIL = "••••••";
const tone = (value?: number) =>
  !value ? "" : value < 0 ? "negative" : "positive";

/** The tickers of the rows' mints, read once the owner starts to search: a
 * record written while the pool index was cold keeps a piece of the mint. */
function useTickers(rows: readonly ClosedRow[], wanted: boolean) {
  const [tickers, setTickers] = useState<ReadonlyMap<string, string>>(
    () => new Map(),
  );
  const mints = [
    ...new Set(rows.flatMap((r) => (r.x && r.y ? [r.x.mint, r.y.mint] : []))),
  ].join(",");
  useEffect(() => {
    if (!wanted || !mints) return;
    let active = true;
    void Promise.all(mints.split(",").map(loadTokenMetadata)).then((all) => {
      if (active)
        setTickers(
          new Map(all.flatMap((t) => (t.symbol ? [[t.mint, t.symbol]] : []))),
        );
    });
    return () => {
      active = false;
    };
  }, [mints, wanted]);
  return (mint: string) => tickers.get(mint);
}

/** Resultado's closed positions: one line each, by date, result or any other
 * column, searched by pool or address; a click opens the position's own card
 * under its line (the share card, the partial data's reason, Detalhes). */
export function ClosedPositionsTable({
  rows: closed,
  operations,
  hidden,
  onCopy,
  onDetails,
  onShareOperation,
  onShare,
}: {
  rows: readonly RecentClosed[];
  /** What the bot did, for each position's story. */
  operations?: Operation[];
  hidden: boolean;
  onCopy: (address: string) => void;
  onDetails: (op: Operation) => void;
  onShareOperation: (op: Operation) => void;
  onShare: (model: PnlShareModel) => void;
}) {
  const [currency] = useCardCurrency();
  const [query, setQuery] = useState("");
  const [chosen, setChosen] = useState<ClosedResult>("all");
  const [open, setOpen] = useState<string>();
  const [shown, setShown] = useState(CLOSED_PAGE);
  // Privacy mode never says which ones gained.
  const result = hidden ? "all" : chosen;
  const rows = useMemo(() => closed.map(closedRow), [closed]);
  const order = useTableSort(
    "closed-positions",
    closedColumns(currency),
    NEWEST_CLOSED,
  );
  const phone = useNarrowScreen();
  const narrow = useNarrowScreen("(max-width: 900px)");
  const sort = closedSortOn(
    order.sort,
    phone ? "phone" : narrow ? "narrow" : "wide",
  );
  const ticker = useTickers(rows, !!query.trim() || sort?.key === "pool");
  const found = sortTable(
    filterClosedRows(rows, query, result, currency, ticker),
    closedColumns(currency, ticker),
    sort,
  );
  const listed = found.slice(0, shown);
  const more = found.length - listed.length;
  return (
    <>
      <div className="scanner-toolbar closed-toolbar">
        <div
          className="segmented"
          role="group"
          aria-label={uiText("Filtrar por resultado")}
        >
          {RESULTS.map(({ id, label }) => (
            <button
              key={id}
              type="button"
              className={result === id ? "active" : undefined}
              aria-pressed={result === id}
              disabled={hidden && id !== "all"}
              title={
                hidden && id !== "all" ? uiText("Valores ocultos") : undefined
              }
              onClick={() => {
                setChosen(id);
                setShown(CLOSED_PAGE);
              }}
            >
              {uiText(label)}
            </button>
          ))}
        </div>
        <label className="search-field small-search">
          <MagnifyingGlass size={17} />
          <input
            placeholder={uiText("Buscar pool ou posição")}
            aria-label={uiText("Buscar nas posições encerradas")}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setShown(CLOSED_PAGE);
            }}
          />
        </label>
      </div>
      {found.length === 0 ? (
        <p className="closed-pnl-source-note closed-none" role="status">
          {uiText("Nenhuma posição com esse filtro.")}
        </p>
      ) : (
        <div className="table-scroll closed-scroll">
          <table className="closed-table">
            <thead>
              <tr>
                {COLUMNS.map(([key, label, className]) => (
                  <SortHeader
                    key={key}
                    column={key}
                    sort={sort}
                    onSort={order.toggle}
                    className={className || undefined}
                  >
                    {uiText(label)}
                  </SortHeader>
                ))}
                <th />
              </tr>
            </thead>
            <tbody>
              {listed.map((row) => {
                const drawer = `closed-card-${row.key}`;
                const { source } = row;
                return (
                  <Fragment key={row.key}>
                    <ClosedLine
                      row={row}
                      currency={currency}
                      hidden={hidden}
                      open={open === row.key}
                      drawer={drawer}
                      onToggle={() =>
                        setOpen(open === row.key ? undefined : row.key)
                      }
                    />
                    {open === row.key && (
                      <tr className="position-row-drawer" id={drawer}>
                        <td colSpan={COLUMNS.length + 1}>
                          {source.kind === "operation" ? (
                            <ClosedPnlCard
                              operation={source.operation}
                              operations={operations}
                              hidden={hidden}
                              onCopy={onCopy}
                              onDetails={() => onDetails(source.operation)}
                              onShare={() => onShareOperation(source.operation)}
                            />
                          ) : (
                            <WalletClosedCard
                              position={source.position}
                              operations={operations}
                              hidden={hidden}
                              external
                              onCopy={onCopy}
                              onShare={() =>
                                onShare({
                                  ...walletClosedShareModel(source.position),
                                  story:
                                    operations &&
                                    walletStory(source.position, operations),
                                })
                              }
                            />
                          )}
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {more > 0 && (
        <button
          type="button"
          className="button small closed-pnl-more"
          onClick={() => setShown(shown + CLOSED_PAGE)}
        >
          {uiText(
            `Mostrar mais ${Math.min(more, CLOSED_PAGE)} · faltam ${more}`,
          )}
        </button>
      )}
    </>
  );
}

function ClosedLine({
  row,
  currency,
  hidden,
  open,
  drawer,
  onToggle,
}: {
  row: ClosedRow;
  currency: CardCurrency;
  hidden: boolean;
  open: boolean;
  drawer: string;
  onToggle: () => void;
}) {
  const side = (token?: { mint: string; symbol?: unknown }) => ({
    mint: token?.mint ?? "",
    symbol: token ? storedSymbol(token.mint, token.symbol) : "",
    decimals: 0,
  });
  const display = useDisplayPool({ x: side(row.x), y: side(row.y) } as Pool);
  const paired = !!row.x && !!row.y;
  const name = paired
    ? display.name
    : row.name === "Posição"
      ? uiText(row.name)
      : row.name;
  const { pnl, fees, percent } = closedFigures(row, currency);
  const money = (value: number | undefined, signed = false) => {
    if (value === undefined) return "—";
    if (hidden) return VEIL;
    if (row.dollar)
      return signed
        ? quoteSigned("USDC", value)
        : fmtQuoteAmount("USDC", value);
    return cardAmount(value, currency, signed);
  };
  return (
    <tr
      className={open ? "closed-row is-expanded" : "closed-row"}
      onClick={(event) => {
        // The whole line opens the card; a click on the button does its own
        // thing, and selecting text is not a click.
        if (
          (event.target as HTMLElement).closest("button, a, input, label") ||
          window.getSelection()?.toString()
        )
          return;
        onToggle();
      }}
    >
      <td className="closed-pool">
        <div className="pool-cell">
          {paired && <TokenPair pool={display} />}
          <div>
            <strong>{name}</strong>
            <small>
              {row.position ? shortAddress(row.position) : uiText("Posição")}
              {row.external && uiText(" · fora do terminal")}
              {row.dollar && (
                <>
                  {" "}
                  <QuoteChip quote="USDC" />
                </>
              )}
            </small>
          </div>
        </div>
      </td>
      <td className="closed-date">{closedDate(row.closedAt) ?? "—"}</td>
      <td className="mono closed-extra">
        {uiText(closedDuration(row.openedAt, row.closedAt) ?? "—")}
      </td>
      <td className="mono closed-extra">{money(fees)}</td>
      <td className={`mono closed-result ${hidden ? "" : tone(pnl)}`}>
        {pnl === undefined ? (
          <span
            className="closed-pending"
            title={uiText(
              row.pnl?.reason ?? "Aguardando histórico da Meteora.",
            )}
          >
            {uiText("pendente")}
          </span>
        ) : (
          money(pnl, true)
        )}
      </td>
      <td className={`mono closed-percent ${hidden ? "" : tone(percent)}`}>
        {percent === undefined || hidden
          ? "—"
          : `${percent > 0 ? "+" : ""}${cardNumber(percent)}%`}
      </td>
      <td className="closed-toggle">
        <button
          type="button"
          className="button small position-row-toggle"
          aria-expanded={open}
          aria-controls={open ? drawer : undefined}
          aria-label={uiText(`${open ? "Fechar" : "Abrir"} o card de ${name}`)}
          onClick={onToggle}
        >
          {uiText("Card")}{" "}
          {open ? <CaretUp size={13} /> : <CaretDown size={13} />}
        </button>
      </td>
    </tr>
  );
}
