"use client";
import { uiText } from "@/lib/i18n";
import { positionIn } from "@/lib/position-unit";
import { useEffect, useState } from "react";
import { POSITION_SORTS, type PositionSort } from "@/lib/dashboard";
import {
  nextPositionSort,
  positionColumnOf,
  POSITION_COLUMNS,
  POSITION_COLUMN_LABELS,
  type PositionColumn,
} from "@/lib/position-table-sort";
import { parseColumnPreset, type ColumnPreset } from "@/lib/scanner-columns";
import { SortHeader } from "./sort-header";
import { cardAmount, cardSol } from "@/lib/card-format";
import { compactPercent, formatNumber } from "@/lib/display-format";
import { fmtQuoteAmount, type Quote } from "@/lib/quote";
import type { Position } from "@/lib/types";
import { positionCapital } from "@/lib/position-capital";
import { positionAges } from "@/lib/age-format";
import {
  formatCurrentPrice,
  formatCurrentPriceUsd,
  formatPriceRange,
  formatRangeWidth,
  positionPriceRange,
  priceRangeTitle,
} from "@/lib/position-price-range";
import { tokenScale } from "@/lib/token-side";
import { capitalAmount, capitalTitle } from "./position-capital-view";
import { positionWorld, quoteSigned } from "./usdc-ui";

export function PositionSortSelect({
  value,
  onChange,
  mixed = false,
}: {
  value: PositionSort;
  onChange: (sort: PositionSort) => void;
  /** The list holds dollar-world positions too: "Maior valor" is then by the
   * value in US$ (the one measure both worlds have), not by SOL. */
  mixed?: boolean;
}) {
  // A sort set by a table header that no preset names is listed too, so
  // the dropdown always shows the order in use.
  const column = POSITION_SORTS.some(([id]) => id === value)
    ? undefined
    : positionColumnOf(value);
  return (
    <select
      aria-label={uiText("Ordenar posições")}
      value={value}
      onChange={(e) => onChange(e.target.value as PositionSort)}
    >
      {POSITION_SORTS
        // With dollar positions "Maior valor" already orders by US$: the
        // "(USD)" preset would be its twin (kept while it is the one in use).
        .filter(([id]) => !mixed || id !== "value" || value === "value")
        .map(([id, label]) => (
          <option key={id} value={id}>
            {uiText(mixed && id === "sol" ? "Maior valor (USD)" : label)}
          </option>
        ))}
      {column && (
        <option value={value}>
          {uiText(
            `Coluna: ${POSITION_COLUMN_LABELS[column.key]} ${column.dir === "desc" ? "↓" : "↑"}`,
          )}
        </option>
      )}
    </select>
  );
}

const NUMBER_COLUMNS: readonly PositionColumn[] = [
  "fees",
  "capital",
  "pnl",
  "aprTotal",
  "yield",
  "apr",
  "farmed",
];

/** Header row of the positions table: every data column sorts on click,
 * through the same state as the dropdown above (nextPositionSort). `columns`:
 * the ones shown (visiblePositionColumns), all by default. */
export function PositionTableHead({
  sort,
  onSort,
  columns = POSITION_COLUMNS,
}: {
  sort: PositionSort;
  onSort: (sort: PositionSort) => void;
  columns?: readonly PositionColumn[];
}) {
  const shown = positionColumnOf(sort);
  const head = (column: PositionColumn, label: string, title?: string) =>
    columns.includes(column) && (
      <SortHeader
        column={column}
        sort={shown}
        onSort={(key) => onSort(nextPositionSort(sort, key))}
        title={title}
        className={NUMBER_COLUMNS.includes(column) ? "num" : undefined}
      >
        {uiText(label)}
      </SortHeader>
    );
  return (
    <thead>
      <tr>
        {head("pool", "Pool / posição")}
        {head(
          "age",
          "Idade",
          "Há quanto tempo a pool foi criada (e a posição aberta). Ordena pela idade da posição.",
        )}
        {head(
          "range",
          "Faixa",
          "Ordena pela distância do preço atual até a borda mais próxima da faixa, em %; fora da faixa conta como negativa (as que estão saindo vêm primeiro).",
        )}
        {head(
          "composition",
          "Composição",
          "Ordena pela parte do token (o lado que não é SOL/USD) no valor da posição, ao preço da pool.",
        )}
        {head("fees", "Taxas a coletar", "Ordena pelas taxas a coletar em USD")}
        {head(
          "capital",
          "Valor agora",
          "Pool + taxas a coletar + taxas já coletadas + saques/sobras já devolvidos: a mesma soma do Telegram (colocado + PnL). Ordena pelo valor em USD.",
        )}
        {head("pnl", "PnL USD / SOL", "Ordena pelo PnL em USD")}
        {head(
          "aprTotal",
          "APR total",
          "Resultado inteiro desde a abertura, anualizado: taxas + ganho ou perda de preço (o que os reshapes realizaram entra aqui), sobre o capital médio. Em SOL (USD nas pools em dólar).",
        )}
        {head(
          "yield",
          "Rendeu 24h",
          "Quanto o resultado inteiro (taxas + preço) mudou nas últimas 24 h, em % do capital, sem anualizar. Pode ser negativo.",
        )}
        {head(
          "apr",
          "APR taxas",
          "APR só das taxas desde a abertura (ordena pelo de USD)",
        )}
        {head(
          "farmed",
          "Farmou 24h",
          "Taxas que a posição rendeu nas últimas 24 h, em % do capital (sem anualizar). Ordena pelo de USD.",
        )}
        {head("state", "Estado", "Ordena por Fora da faixa / Na faixa")}
        <th />
      </tr>
    </thead>
  );
}

/** "Essencial | Completo" of the table: this browser's last choice. */
const POSITION_COLUMNS_KEY = "binpilot-community:position-columns";
export function usePositionColumnPreset() {
  const [preset, setPreset] = useState<ColumnPreset>("essential");
  useEffect(() => {
    try {
      setPreset(parseColumnPreset(localStorage.getItem(POSITION_COLUMNS_KEY)));
    } catch {
      /* No storage: Essencial. */
    }
  }, []);
  const choose = (next: ColumnPreset) => {
    setPreset(next);
    try {
      localStorage.setItem(POSITION_COLUMNS_KEY, next);
    } catch {
      /* It still changes for this visit. */
    }
  };
  return [preset, choose] as const;
}

export const POSITION_VIEW_KEY = "binpilot-community:position-view";
export type PositionView = "cards" | "table";
export const parsePositionView = (value: unknown): PositionView =>
  value === "table" ? "table" : "cards";
/** The view before the owner picks one: the table from three positions up.
 * A phone or a tablet (`narrow`) starts on the cards: there most of the
 * table's columns are off the screen, to the side. */
export const defaultPositionView = (
  positions: number,
  narrow = false,
): PositionView => (positions >= 3 && !narrow ? "table" : "cards");

// Same threshold as feeEarned24h (kept local: that module pulls decimal.js).
const FULL_DAY_MS = 24 * 3_600_000 - 10 * 60_000;

const tone = (value?: number) =>
  value === undefined ? "" : value < 0 ? "negative" : "positive";

/** "Valor agora" cell of the positions table: the whole sum (pool + pending
 * fees + fees already collected + what went back to the wallet), USD with SOL
 * under it, the dollar world in US$ alone with what was placed under it. The
 * hover text carries the parts. */
export function PositionCapitalCell({
  position,
  hidden,
}: {
  position: Position;
  hidden: boolean;
}) {
  const veil = (value: string) => (hidden ? "••••••" : value);
  const dollar = positionWorld(position) === "USDC";
  // Each unit's own sum (position-unit.ts), as in the position's card.
  const usd = positionCapital(positionIn(position, "usd"), "usd");
  const sol = dollar ? undefined : positionCapital(position, "sol");
  const main = usd ?? sol;
  return (
    <td
      className="mono"
      title={
        main ? uiText(capitalTitle(main, main === usd, hidden)) : undefined
      }
    >
      <span>
        {uiText(veil(usd ? capitalAmount(usd.total, "usd", true) : "—"))}
      </span>
      <small>
        {uiText(
          veil(
            dollar
              ? usd?.placed === undefined
                ? "colocado —"
                : `colocado ${capitalAmount(usd.placed, "usd", true)}`
              : sol
                ? cardSol(sol.total)
                : "— SOL",
          ),
        )}
      </small>
    </td>
  );
}

/** "PnL USD / SOL" cell of the positions table (SOL with the panel's
 * 2/4 decimals, never the raw 9). */
export function PositionPnlCell({
  pnl,
  hidden,
  quote = "SOL",
}: {
  pnl: Position["pnl"];
  hidden: boolean;
  /** The row's world: a dollar-world row is in US$ alone (its percent under
   * it), never a SOL figure or a "— SOL". */
  quote?: Quote;
}) {
  const veil = (value: string) => (hidden ? "••••••" : value);
  if (quote === "USDC")
    return (
      <td
        className="mono"
        title={uiText(
          pnl?.reason ||
            "Em USD: valor atual + taxas e recompensas pendentes + resgates e coletas históricos − aportes históricos, nos preços da época de cada movimento. Exclui custos de rede e aluguel (que são em SOL).",
        )}
      >
        <span className={tone(pnl?.usd)}>
          {uiText(veil(quoteSigned("USDC", pnl?.usd)))}
        </span>
        <small className={tone(pnl?.usd)}>
          {uiText(
            veil(
              pnl?.usdPercent === undefined
                ? "—%"
                : `${pnl.usdPercent > 0 ? "+" : ""}${formatNumber(pnl.usdPercent, { maximumFractionDigits: 2 })}%`,
            ),
          )}
        </small>
      </td>
    );
  return (
    <td
      className="mono"
      title={uiText(
        pnl?.reason ||
          "Em SOL: valor atual + taxas e recompensas pendentes + resgates e coletas históricos − aportes históricos. Em USD: a mesma conta em dólares, cada aporte e cada saída ao preço do dia. Exclui custos de rede e aluguel.",
      )}
    >
      <span className={tone(pnl?.usd)}>
        {uiText(
          veil(pnl?.usd === undefined ? "—" : cardAmount(pnl.usd, "usd", true)),
        )}
      </span>
      <small className={tone(pnl?.sol)}>
        {uiText(
          veil(pnl?.sol === undefined ? "— SOL" : cardSol(pnl.sol, true)),
        )}
      </small>
    </td>
  );
}

/** "Idade" cell: the position's age on top (the focus), the pool's discreet below. A
 * missing age is simply left out (never a loose "—"): with only the pool's
 * age the cell says "pool 40 d"; with neither it says "—". */
export function PositionAgeCell({
  position,
  now,
}: {
  position: Pick<Position, "pool" | "openedAt">;
  now: number;
}) {
  const ages = positionAges(position.pool.createdAt, position.openedAt, now);
  return (
    <td className="age-cell">
      {ages.position && (
        <strong
          className="mono"
          title={uiText("Há quanto tempo a posição foi aberta")}
        >
          {uiText(ages.position)}
        </strong>
      )}
      {ages.pool && (
        <small
          className={ages.position ? "position-age" : "mono"}
          title={uiText("Há quanto tempo a pool foi criada")}
        >
          {uiText("pool")} {uiText(ages.pool)}
        </small>
      )}
      {!ages.pool && !ages.position && <span className="mono">—</span>}
    </td>
  );
}

/** "Faixa" cell: the range in prices of the token (US$ in the dollar world,
 * SOL in the SOL world) with the bar and the marker of the current price, low
 * → high like the text (an inverted pool's bar runs against its bins). The
 * bins stay in the hover only. Without a usable price the bins are shown, as
 * before. */
export function PositionRangeCell({
  position,
  solUsd,
}: {
  position: Position;
  /** SOL price in US$ (solPriceUsd): adds "($1,312)" after a SOL price. */
  solUsd?: number;
}) {
  const range = positionPriceRange(position);
  const current = range ? formatCurrentPrice(position) : undefined;
  const currentUsd = current
    ? formatCurrentPriceUsd(position, solUsd)
    : undefined;
  const p = position;
  const marker = tokenScale(
    p.pool,
    Math.max(
      0,
      Math.min(
        100,
        ((p.activeId - p.minBin) / Math.max(1, p.maxBin - p.minBin)) * 100,
      ),
    ),
  );
  return (
    <td title={uiText(priceRangeTitle(p, range))}>
      <span className="mono">
        {range
          ? uiText(formatPriceRange(range))
          : uiText(`${p.minBin} a ${p.maxBin}`)}
      </span>
      {range && formatRangeWidth(p, range) && (
        <small className="range-width">
          {" "}
          {uiText(formatRangeWidth(p, range))}
        </small>
      )}
      <div className="range-track">
        <span className={p.inRange ? "range-fill" : "range-fill outside"} />
        <i style={{ left: `${marker}%` }} />
      </div>
      {current && (
        <small className="range-current">
          {uiText("atual")} {uiText(current)}
          {currentUsd && uiText(` (${currentUsd})`)}
        </small>
      )}
      {!range && (
        <small>
          {uiText(p.maxBin - p.minBin + 1)} {uiText("bins · bin step")}{" "}
          {p.pool.binStep}
        </small>
      )}
    </td>
  );
}

/** Plain percent of capital for a short window: two decimals so 0.10% does
 * not read as 0%, "<0.01%" for dust, one decimal from 100% up. */
export function farmedPercent(value?: number) {
  if (value === undefined || !Number.isFinite(value)) return "—";
  const abs = Math.abs(value);
  if (abs > 0 && abs < 0.01) return `${value < 0 ? "−" : ""}<0.01%`;
  const text = formatNumber(abs, {
    minimumFractionDigits: abs >= 100 ? 0 : 2,
    maximumFractionDigits: abs >= 100 ? 1 : 2,
  });
  return `${value < 0 && /[1-9]/.test(text) ? "−" : ""}${text}%`;
}

/** Signed plain percent for the 24 h yield: "+0.42%", "−1.10%". */
export function yieldPercent(value?: number) {
  const text = farmedPercent(value);
  return value !== undefined && value > 0 && /[1-9]/.test(text)
    ? `+${text}`
    : text;
}

/** "APR total" and "Rendeu 24h" cells: the whole result (fees + price/IL)
 * annualized since the opening and its plain move in the last 24 h, in the
 * position's own basis (SOL, or US$ in the dollar world), "—" with the reason
 * in the tooltip when there is no number. */
export function PositionTotalCells({
  position: p,
  hidden,
  columns = POSITION_COLUMNS,
}: {
  position: Position;
  hidden: boolean;
  columns?: readonly PositionColumn[];
}) {
  const total = p.performance?.totalApr,
    day = p.performance?.totalEarned24h;
  const dollar = p.quote === "USDC";
  const veil = (value: string) => (hidden ? "••••" : value);
  const apr = dollar ? total?.usd : total?.sol;
  const pct = dollar ? day?.usd : day?.sol;
  const gain = dollar ? day?.gainUsd : day?.gainSol;
  const short =
    day?.spanMs !== undefined && day.spanMs < FULL_DAY_MS
      ? ` em ${Math.round(day.spanMs / 3_600_000)} h`
      : "";
  const noApr =
    apr === undefined
      ? total?.reason || "APR total indisponível para esta posição."
      : total?.status === "estimated"
        ? total.reason
        : undefined;
  const noDay =
    pct === undefined
      ? day?.reason ||
        "Rendimento de 24 h ainda indisponível para esta posição."
      : day?.reason;
  return (
    <>
      {columns.includes("aprTotal") && (
        <td className="mono" title={uiText(noApr)}>
          <span className={hidden ? "" : tone(apr)}>
            {uiText(veil(compactPercent(apr)))}
          </span>
          {apr !== undefined && (
            <small>{uiText(dollar ? "em USD" : "em SOL")}</small>
          )}
        </td>
      )}
      {columns.includes("yield") && (
        <td className="mono" title={uiText(noDay)}>
          <span className={hidden ? "" : tone(pct)}>
            {uiText(veil(yieldPercent(pct)))}
          </span>
          {gain !== undefined && (
            <small>
              {uiText(
                veil(
                  `${dollar ? quoteSigned("USDC", gain) : cardSol(gain, true)}${short}`,
                ),
              )}
            </small>
          )}
        </td>
      )}
    </>
  );
}

/** "APR taxas" and "Farmou 24h" cells of the positions table: USD with SOL
 * under it, "—" with the reason in the tooltip when there is no number. The
 * second cell is the plain (not annualized) 24 h percent with the gained
 * income in gray. */
export function PositionAprCells({
  position: p,
  hidden,
  columns = POSITION_COLUMNS,
}: {
  position: Position;
  hidden: boolean;
  columns?: readonly PositionColumn[];
}) {
  const showApr = columns.includes("apr"),
    showFarmed = columns.includes("farmed");
  const total = p.performance?.feeApr,
    day = p.performance?.feeEarned24h;
  const veil = (value: string) => (hidden ? "••••" : value);
  if (p.quote === "USDC") {
    // The dollar world: the US$ side is the figure; there is no SOL side.
    const noTotalUsd =
      total?.usd === undefined
        ? total?.reason || "APR de taxas indisponível para esta posição."
        : total?.status === "estimated"
          ? total.reason
          : undefined;
    const noDayUsd =
      day?.usd === undefined
        ? day?.reason ||
          total?.reason ||
          "Ganho de 24 h ainda indisponível para esta posição."
        : day?.reason;
    const shortUsd =
      day?.spanMs !== undefined && day.spanMs < FULL_DAY_MS
        ? ` em ${Math.round(day.spanMs / 3_600_000)} h`
        : "";
    return (
      <>
        {showApr && (
          <td className="mono" title={uiText(noTotalUsd)}>
            <span>{uiText(veil(compactPercent(total?.usd)))}</span>
          </td>
        )}
        {showFarmed && (
          <td className="mono" title={uiText(noDayUsd)}>
            <span>{uiText(veil(farmedPercent(day?.usd)))}</span>
            {day?.incomeUsd !== undefined && (
              <small>
                {uiText(
                  veil(`${fmtQuoteAmount("USDC", day.incomeUsd)}${shortUsd}`),
                )}
              </small>
            )}
          </td>
        )}
      </>
    );
  }
  const noTotal =
    total?.usd === undefined && total?.sol === undefined
      ? total?.reason || "APR de taxas indisponível para esta posição."
      : total?.status === "estimated"
        ? total.reason
        : undefined;
  const noDay =
    day?.usd === undefined && day?.sol === undefined
      ? // No 24 h figure without the position's income: its own reason (the
        // PnL's, when the history does not reconcile) beats a generic text.
        day?.reason ||
        (total?.usd === undefined && total?.sol === undefined
          ? total?.reason
          : undefined) ||
        "Ganho de 24 h ainda indisponível para esta posição."
      : day?.reason;
  const short =
    day?.spanMs !== undefined && day.spanMs < FULL_DAY_MS
      ? ` em ${Math.round(day.spanMs / 3_600_000)} h`
      : "";
  const gained =
    day?.incomeUsd === undefined && day?.incomeSol === undefined
      ? undefined
      : `${cardAmount(day?.incomeUsd, "usd")} · ${cardSol(day?.incomeSol)}${short}`;
  return (
    <>
      {showApr && (
        <td className="mono" title={uiText(noTotal)}>
          <span>{uiText(veil(compactPercent(total?.usd)))}</span>
          <small>
            {uiText(
              veil(
                total?.sol === undefined
                  ? "— SOL"
                  : `${compactPercent(total.sol)} SOL`,
              ),
            )}
          </small>
        </td>
      )}
      {showFarmed && (
        <td className="mono" title={uiText(noDay)}>
          <span>{uiText(veil(farmedPercent(day?.usd)))}</span>
          <small>
            {uiText(
              veil(
                day?.sol === undefined
                  ? "— SOL"
                  : `${farmedPercent(day.sol)} SOL`,
              ),
            )}
          </small>
          {gained && <small>{uiText(veil(gained))}</small>}
        </td>
      )}
    </>
  );
}
