import { uiText } from "@/lib/i18n";
import { CaretDown } from "@phosphor-icons/react";
import { cardAmount, cardSol } from "@/lib/card-format";
import type { OverallFigure, OverallPnl, OverallRow } from "@/lib/overall-pnl";
import { percentText } from "@/lib/portfolio-pnl-totals";
import { KIND_LABEL } from "@/lib/world-panel";

const VEIL = "••••";

/** The row's tab name, as on the tab bar. */
export function overallRowLabel(id: OverallRow["id"]): string {
  if (id === "all") return "Geral";
  if (id === "manual") return "Manuais";
  const [world, kind] = id.split(":") as [string, keyof typeof KIND_LABEL];
  return `${world === "USDC" ? "Dólar" : "SOL"} · ${KIND_LABEL[kind]}`;
}

const tone = (f: OverallFigure, hidden: boolean) =>
  hidden || !f.usd ? undefined : f.usd < 0 ? "negative" : "positive";

/** "+$12.34", "—"; a sum that misses some position gets "*" (never "≥":
 * a PnL may be negative, a bound would mislead). */
function usd(f: OverallFigure, hidden: boolean) {
  if (hidden) return VEIL;
  return `${cardAmount(f.usd, "usd", true)}${f.partial && f.usd !== undefined ? "*" : ""}`;
}
const sol = (f: OverallFigure, hidden: boolean) =>
  f.sol === undefined || f.sol === 0
    ? undefined
    : hidden
      ? VEIL
      : cardSol(f.sol, true);

function Figure({
  label,
  figure,
  hidden,
  extra,
}: {
  label: string;
  figure: OverallFigure;
  hidden: boolean;
  extra?: string;
}) {
  const inSol = sol(figure, hidden);
  return (
    <span className="overall-pnl-figure">
      <span className="overall-pnl-label">{uiText(label)}</span>{" "}
      <b className={tone(figure, hidden)}>{uiText(usd(figure, hidden))}</b>
      {inSol && <small> ({uiText(inSol)})</small>}
      {extra && <small> {uiText(extra)}</small>}
    </span>
  );
}

function Cell({ figure, hidden }: { figure: OverallFigure; hidden: boolean }) {
  const inSol = sol(figure, hidden);
  return (
    <td>
      <span className={tone(figure, hidden)}>
        {uiText(usd(figure, hidden))}
      </span>
      {inSol && <small>{uiText(inSol)}</small>}
    </td>
  );
}

const TITLE =
  "Resultado total: abertas + fechadas de todas as abas (SOL e dólar, Auto " +
  "Grid, Auto Grid dual e Manuais) somadas em USD: o resultado em $ de cada " +
  "card, com cada aporte e cada saída ao preço do dia. " +
  "Inclui as posições encerradas com histórico disponível. " +
  "* = alguma posição sem o valor ficou de fora da soma. Clique para ver " +
  "abertas, fechadas e por tipo.";

/** "Resultado total +US$ X" beside the tabs: the whole portfolio's PnL,
 * open and closed, in US$ only; a click opens the open and closed figures
 * (with SOL), the per-type table and the lists of closed positions.
 * Nothing is shown before it is read: the closed figures and every percent
 * (closed deposits are in its base) wait for `closedLoaded`, the table for
 * `loaded`. `closedIncomplete`: the wallet's closed history has not answered
 * yet, or not whole, so a closed position may be missing from the sums. */
export function OverallPnlBox({
  overall,
  hidden,
  loaded,
  closedLoaded,
  closedIncomplete = false,
  closedFailed = false,
  entryBase = false,
  closedCount,
  onClosedList,
}: {
  /** Closed positions of each world (0 or absent: no link). */
  closedCount?: { SOL: number; USDC: number };
  /** Opens the list of a world's closed positions. */
  onClosedList?: (world: "SOL" | "USDC") => void;
  /** Some summed position counts from its "Entrada" (position-entry.ts). */
  entryBase?: boolean;
  overall: { total: OverallPnl; rows: OverallRow[] };
  hidden: boolean;
  loaded: boolean;
  closedLoaded: boolean;
  closedIncomplete?: boolean;
  /** Its last read failed. */
  closedFailed?: boolean;
}) {
  const { total, rows } = overall;
  const waiting = { usd: undefined, sol: undefined, partial: false };
  /** A figure that holds the closed records, as far as they are read. */
  const withClosed = (f: OverallFigure) =>
    !closedLoaded ? waiting : closedIncomplete ? { ...f, partial: true } : f;
  /** A percent over the total: only over the whole closed list. */
  const percentOf = (row: OverallRow) =>
    closedLoaded && !closedIncomplete ? row.percent : undefined;
  return (
    <details className="overall-pnl">
      <summary title={uiText(TITLE)}>
        <span className="overall-pnl-label">{uiText("Resultado total")}</span>{" "}
        {!loaded ? (
          <span className="overall-pnl-label">…</span>
        ) : (
          <b className={tone(withClosed(total.total), hidden)}>
            {uiText(usd(withClosed(total.total), hidden))}
          </b>
        )}
        <CaretDown size={12} aria-hidden="true" className="overall-pnl-caret" />
      </summary>
      <div className="overall-pnl-pop">
        {!loaded ? (
          <p className="overall-pnl-foot">
            <span>{uiText("Consultando posições…")}</span>
          </p>
        ) : (
          <>
            <p className="overall-pnl-figures">
              <Figure label="Abertas" figure={total.open} hidden={hidden} />
              <Figure
                label="Fechadas"
                figure={withClosed(total.closed)}
                hidden={hidden}
              />
              <Figure
                label="Total"
                figure={withClosed(total.total)}
                hidden={hidden}
                extra={
                  hidden || percentOf(total) === undefined
                    ? undefined
                    : percentText(percentOf(total))
                }
              />
              {entryBase && (
                <small
                  className="overall-pnl-entry"
                  title={uiText(
                    "Alguma posição somada conta o PnL a partir da Entrada informada",
                  )}
                >
                  {uiText("base: entrada")}
                </small>
              )}
            </p>
            <table
              className="overall-pnl-table"
              aria-label={uiText("PnL por tipo, em USD")}
            >
              <thead>
                <tr>
                  <th scope="col">{uiText("Tipo")}</th>
                  <th scope="col">{uiText("Abertas")}</th>
                  <th scope="col">{uiText("Fechadas")}</th>
                  <th scope="col">{uiText("Total")}</th>
                  <th scope="col">{uiText("% colocado")}</th>
                </tr>
              </thead>
              <tbody>
                {[...rows, total].map((row) => (
                  <tr
                    key={row.id}
                    className={row.id === "all" ? "total" : undefined}
                  >
                    <th scope="row">
                      {uiText(overallRowLabel(row.id))}
                      <small>
                        {uiText(row.positions)}{" "}
                        {row.positions === 1
                          ? uiText("aberta")
                          : uiText("abertas")}
                        {closedLoaded &&
                          uiText(
                            ` · ${row.closedCount} ${row.closedCount === 1 ? "fechada" : "fechadas"}`,
                          )}
                      </small>
                    </th>
                    <Cell figure={row.open} hidden={hidden} />
                    <Cell figure={withClosed(row.closed)} hidden={hidden} />
                    <Cell figure={withClosed(row.total)} hidden={hidden} />
                    <td>
                      {hidden
                        ? uiText(VEIL)
                        : uiText(percentText(percentOf(row)))}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="overall-pnl-foot">
              <span>
                {uiText("Na pool + a coletar ≈")}{" "}
                {hidden ? uiText(VEIL) : cardAmount(total.now.usd, "usd")}
                {total.now.partial && !hidden ? "*" : ""}
              </span>
              <span>
                {uiText("Taxas a coletar ≈")}{" "}
                {hidden ? uiText(VEIL) : cardAmount(total.fees.usd, "usd")}
                {total.fees.partial && !hidden ? "*" : ""}
              </span>
              {closedIncomplete && (
                <span role="status">
                  {closedFailed
                    ? uiText(
                        "Histórico da Meteora sem resposta: podem faltar fechadas",
                      )
                    : uiText("Lendo as fechadas…")}
                </span>
              )}
              {!hidden &&
                [total.open, total.closed, total.now, total.fees].some(
                  (figure) => figure.partial,
                ) && <span>{uiText("* falta o valor de alguma posição")}</span>}
              <span>
                {total.inRange.total
                  ? uiText(
                      `${total.inRange.inside}/${total.inRange.total} na faixa`,
                    )
                  : uiText("Sem posições abertas")}
              </span>
            </p>
            {onClosedList &&
              closedLoaded &&
              !!(closedCount?.SOL || closedCount?.USDC) && (
                <p className="overall-pnl-closed">
                  <span>{uiText("Ver as fechadas:")}</span>
                  {(["SOL", "USDC"] as const)
                    .filter((world) => closedCount?.[world])
                    .map((world) => (
                      <button
                        key={world}
                        type="button"
                        className="text-button"
                        onClick={() => onClosedList(world)}
                      >
                        {uiText(world === "SOL" ? "em SOL" : "em dólar")} (
                        {closedCount![world]})
                      </button>
                    ))}
                </p>
              )}
          </>
        )}
      </div>
    </details>
  );
}
