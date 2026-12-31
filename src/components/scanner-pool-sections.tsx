"use client";

import { uiText, uiLocale } from "@/lib/i18n";
import { useEffect, useState, type ReactNode } from "react";
import {
  ArrowClockwise,
  ArrowUpRight,
  ChartLineUp,
  Check,
  Copy,
  Lightning,
  XLogo,
} from "@phosphor-icons/react";
import { api } from "@/lib/terminal-api";
import {
  buyShare,
  feeSurge,
  surgeTitle,
  type PoolQualityFlag,
} from "@/lib/pool-quality";
import {
  DEFAULT_EDGE_WIDTH_PERCENT,
  feeRateDay,
  lpEdge,
  tooYoungForEdge,
} from "@/lib/pool-edge";
import type { PoolVolatility } from "@/lib/pool-volatility";
import { volumeWindowLabel } from "@/lib/pool-volume";
import { phaseLabel } from "@/lib/pool-score";
import { cardPrice } from "@/lib/card-format";
import { compactNumber, compactUsd, numberFormat } from "@/lib/display-format";
import { SOL } from "@/lib/tokens";
import { zapInEligible } from "@/lib/zap-in";
import type { PoolDepth } from "@/lib/pool-depth";
import type { TokenRisk } from "@/lib/scanner-filters";
import type { TokenMarketCap } from "@/lib/token-market";
import type { TokenSentiment } from "@/lib/token-sentiment";
import type { Pool, VolumeWindow } from "@/lib/types";

/** Pieces shared by the scanner card and the expanded table row, so both
 * views show the same values with the same formats. */
export type ScannerPoolData = {
  network: string;
  volumeWindow: VolumeWindow;
  marketCaps: Record<string, TokenMarketCap>;
  risks: Record<string, TokenRisk>;
  riskLoading: boolean;
  /** Latest X analysis per mint run from this scanner. */
  sentiments: Record<string, TokenSentiment>;
  onSentiment: (report: TokenSentiment) => void;
  depthCapitalSol: number;
  /** Total span (W, %) of the range the edge is judged for (default
   * DEFAULT_EDGE_WIDTH_PERCENT). */
  edgeWidthPercent?: number;
  onOpen: (pool: Pool) => void;
  onZapIn: (pool: Pool) => void;
  /** Recent closes per pool address (the Trend column). */
  sparklines?: Record<string, number[]>;
  /** Pools whose closes are still being read (the first read of each). */
  sparklinesPending?: ReadonlySet<string>;
  /** Starred mints and the ★ toggle (no star without it). */
  watchlist?: ReadonlySet<string>;
  onWatch?: (mint: string) => void;
};

export const decimal = (value: number, digits = 2) =>
  Number.isFinite(value)
    ? numberFormat({ maximumFractionDigits: digits }).format(value)
    : "—";
export const signedPercent = (value?: number) => {
  if (value === undefined) return "—";
  const text = decimal(Math.abs(value), 1);
  // What rounds to zero has no side: "0%", never "−0%".
  return `${text === "0" ? "" : value > 0 ? "+" : value < 0 ? "−" : ""}${text}%`;
};
export const tone = (value?: number) =>
  value === undefined || value === 0 ? "" : value > 0 ? "up" : "down";
export const feeTvlText = (value?: number) =>
  value === undefined ? "—" : `${decimal(value, value >= 1000 ? 0 : 2)}%`;
/** Token amounts: K/M above a thousand, subscript zeros for dust. */
export const amountText = (value: number) =>
  Math.abs(value) >= 1000 ? compactNumber(value) : cardPrice(value);
export const momentumLabel = {
  up: phaseLabel.heating,
  down: phaseLabel.cooling,
  steady: phaseLabel.steady,
} as const;
const ZAP_IN_UNAVAILABLE = "Zap In exige pool cotada em SOL";

export function CopyButton({
  value,
  label,
  className,
  children,
}: {
  value: string;
  label: string;
  className?: string;
  children: ReactNode;
}) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  useEffect(() => {
    if (state !== "copied") return;
    const timer = setTimeout(() => setState("idle"), 2000);
    return () => clearTimeout(timer);
  }, [state]);
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setState("copied");
    } catch {
      setState("failed");
    }
  }
  return (
    <button
      type="button"
      className={className}
      onClick={() => void copy()}
      title={value}
      aria-label={uiText(label)}
    >
      {children}
      {state === "copied" ? <Check size={14} /> : <Copy size={14} />}
      <span className="scan-copy-status" role="status">
        {state === "copied"
          ? uiText("Copiado")
          : state === "failed"
            ? uiText("Falha ao copiar")
            : ""}
      </span>
    </button>
  );
}

const flagLevelLabel: Record<PoolQualityFlag["level"], string> = {
  suspect: "Suspeita",
  caution: "Atenção",
  info: "Info",
  unknown: "Sem dados",
};
/** Every quality flag with its label, level and full explanation. */
export function QualityFlagList({
  flags,
  id,
}: {
  flags: PoolQualityFlag[];
  id?: string;
}) {
  return (
    <ul
      className="scan-quality-list"
      id={id}
      aria-label={uiText("Riscos da pool")}
    >
      {flags.map((f) => (
        <li key={`${f.id}-${f.label}`} className={f.level}>
          <span className="scan-flag-level">
            {uiText(flagLevelLabel[f.level])}
          </span>
          <b>{uiText(f.label)}</b> {uiText(f.detail)}
        </li>
      ))}
    </ul>
  );
}

/** Price, buy pressure and holder data of a market token (Jupiter read;
 * without the Jupiter key the row is omitted unless `complete`). */
export function TokenFlow({
  token,
  insight,
  complete = false,
}: {
  token: Pool["x"];
  insight?: TokenMarketCap["insight"];
  complete?: boolean;
}) {
  if (!insight && !complete) return null;
  const buys1h = buyShare(insight, "1h");
  const buys24h = buyShare(insight, "24h");
  const holders = insight?.holders ?? token.holders;
  return (
    <dl className="scan-token-flow">
      <div
        title={uiText(
          `Variação de preço de ${token.symbol} em 1 h e 24 h (Jupiter).`,
        )}
      >
        <dt>{uiText("Preço 1h · 24h")}</dt>
        <dd>
          <b className={tone(insight?.priceChange1h)}>
            {uiText(signedPercent(insight?.priceChange1h))}
          </b>{" "}
          ·{" "}
          <b className={tone(insight?.priceChange24h)}>
            {uiText(signedPercent(insight?.priceChange24h))}
          </b>
        </dd>
      </div>
      <div
        title={uiText(
          "Participação das compras no volume negociado do token. Abaixo de 50%: mais vendas, pressão para o preço cair.",
        )}
      >
        <dt>{uiText("Compras 1h · 24h")}</dt>
        <dd>
          {buys1h === undefined ? "—" : uiText(`${decimal(buys1h, 0)}%`)} ·{" "}
          {buys24h === undefined ? "—" : uiText(`${decimal(buys24h, 0)}%`)}
        </dd>
      </div>
      <div
        title={uiText(
          "Organic score da Jupiter (0–100): quanto do volume vem de carteiras reais.",
        )}
      >
        <dt>{uiText("Orgânico")}</dt>
        <dd>
          {insight?.organicScore === undefined
            ? "—"
            : uiText(`${decimal(insight.organicScore, 0)}/100`)}
        </dd>
      </div>
      <div
        title={uiText("Participação dos maiores holders na oferta (Jupiter).")}
      >
        <dt>{uiText("Top holders")}</dt>
        <dd>
          {insight?.topHoldersPercent === undefined
            ? "—"
            : uiText(`${decimal(insight.topHoldersPercent, 1)}%`)}
        </dd>
      </div>
      <div>
        <dt>{uiText("Holders")}</dt>
        <dd>{holders === undefined ? "—" : uiText(compactNumber(holders))}</dd>
      </div>
    </dl>
  );
}

/** Solana Tracker concentration of a token. */
export function TokenRiskFigures({ risk }: { risk?: TokenRisk }) {
  const percent = (value?: number) =>
    value === undefined ? "—" : `${decimal(value)}%`;
  return (
    <dl>
      <div>
        <dt>{uiText("Top 10")}</dt>
        <dd>{percent(risk?.top10)}</dd>
      </div>
      <div
        title={uiText(
          "Porcentagem inicial da oferta atribuída a bundlers pelo Solana Tracker",
        )}
      >
        <dt>{uiText("Bundles iniciais")}</dt>
        <dd>{percent(risk?.bundles)}</dd>
      </div>
      {risk?.bundlesCurrent !== undefined && (
        <div>
          <dt>{uiText("Bundles atuais")}</dt>
          <dd>{percent(risk.bundlesCurrent)}</dd>
        </div>
      )}
    </dl>
  );
}

/** When the Solana Tracker data of a token was read, or why it is missing. */
export const riskStatusText = (
  risk: TokenRisk | undefined,
  loading: boolean,
) =>
  risk?.updatedAt
    ? new Date(risk.updatedAt).toLocaleTimeString(uiLocale())
    : loading
      ? "Carregando dados…"
      : "Dados indisponíveis";

export function TokenRiskStatus({
  token,
  risk,
  loading,
}: {
  token: Pool["x"];
  risk?: TokenRisk;
  loading: boolean;
}) {
  return (
    <small>
      {token.symbol} · {uiText(riskStatusText(risk, loading))}
    </small>
  );
}

/** "Analisar no X" plus the summary of the last analysis of the token. */
export function SentimentControl({
  token,
  network,
  report,
  onSentiment,
}: {
  token: Pool["x"];
  network: string;
  report?: TokenSentiment;
  onSentiment: (report: TokenSentiment) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function analyze() {
    setBusy(true);
    setError("");
    try {
      onSentiment(
        await api<TokenSentiment>("sentiments", {
          mint: token.mint,
          symbol: token.symbol.replace(/[^A-Za-z0-9_]/g, "").slice(0, 24),
        }),
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : "Falha na consulta.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <button
        type="button"
        className="button small scan-sentiment-button"
        disabled={busy || network === "devnet"}
        onClick={() => void analyze()}
      >
        {busy ? (
          <ArrowClockwise size={15} className="spin" />
        ) : (
          <XLogo size={15} />
        )}{" "}
        {busy
          ? uiText("Analisando posts…")
          : uiText(`Analisar ${token.symbol} no X`)}
      </button>
      {report && (
        <small className="scan-sentiment-summary">
          {uiText("X ·")} <b>{uiText(report.label)}</b> ·{" "}
          {uiText(report.sample)} {uiText("posts ·")} {uiText(report.positive)}{" "}
          {uiText("positivos ·")} {uiText(report.neutral)} {uiText("neutros ·")}{" "}
          {uiText(report.negative)} {uiText("negativos ·")}{" "}
          {uiText(report.exactMatches)} {uiText("citam o CA ·")}{" "}
          {new Date(report.at).toLocaleTimeString(uiLocale())}
        </small>
      )}
      {error && (
        <p role="alert" className="amber-text">
          {uiText(error)}
        </p>
      )}
    </>
  );
}

/** On-demand liquidity depth (RPC read of the bins, cached 60 s on the
 * server): nothing is read until the button is pressed. */
export function PoolDepthPanel({
  pool,
  capitalSol,
}: {
  pool: Pool;
  capitalSol: number;
}) {
  const [depth, setDepth] = useState<PoolDepth>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function load() {
    setBusy(true);
    setError("");
    try {
      const data = await api<{ depth: PoolDepth }>(
        `pool/${pool.address}/depth`,
      );
      setDepth(data.depth);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Falha ao ler a profundidade.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="scan-depth">
      <div className="scan-depth-head">
        <span>{uiText("Profundidade de liquidez")}</span>
        <button
          type="button"
          className="button small"
          disabled={busy}
          onClick={() => void load()}
        >
          {busy ? (
            <ArrowClockwise size={14} className="spin" />
          ) : depth ? (
            <ArrowClockwise size={14} />
          ) : (
            <ChartLineUp size={14} />
          )}{" "}
          {busy
            ? uiText("Lendo bins…")
            : depth
              ? uiText("Atualizar")
              : uiText("Calcular")}
        </button>
      </div>
      {error && (
        <p role="alert" className="amber-text">
          {uiText(error)}
        </p>
      )}
      {depth && (
        <DepthTable pool={pool} depth={depth} capitalSol={capitalSol} />
      )}
    </div>
  );
}

/** "Surge" next to the current fee when the dynamic part is at least half
 * the base fee (pool-quality.ts). Nothing otherwise. */
export function SurgeBadge({ pool }: { pool: Pool }) {
  const share = feeSurge(pool);
  if (share === undefined) return null;
  return (
    <span className="scan-surge" title={uiText(surgeTitle(share))}>
      {uiText("Surge")}
    </span>
  );
}

const EDGE_HELP =
  "Heurística, não previsão de lucro: compara as taxas recentes da pool com a perda impermanente esperada de uma faixa dessa largura (≈ σ²/8W por dia). Edge ≥ 1: as taxas pagariam a perda esperada se a volatilidade e o volume continuarem iguais.";
const sourceLabel = {
  ewma: "EWMA de retornos de 5 min",
  parkinson: "Parkinson (máx./mín.), pool jovem",
} as const;
/** σ and edge, read on demand ("Calcular": one OHLCV read of the index),
 * like the depth: a closed card or row makes no request. */
export function PoolEdgePanel({
  pool,
  widthPercent = DEFAULT_EDGE_WIDTH_PERCENT,
}: {
  pool: Pool;
  widthPercent?: number;
}) {
  const [volatility, setVolatility] = useState<PoolVolatility>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function load() {
    setBusy(true);
    setError("");
    try {
      const data = await api<{ volatility: PoolVolatility }>(
        `pool/${pool.address}/volatility`,
      );
      setVolatility(data.volatility);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Falha ao ler a volatilidade.");
    } finally {
      setBusy(false);
    }
  }
  const sigma = volatility?.sigmaDayPercent;
  const readAt = volatility ? Date.parse(volatility.readAt) : undefined;
  const fees = feeRateDay(pool, readAt);
  // Under an hour old there is no fee rate, so no edge (pool-edge.ts).
  const young = tooYoungForEdge(pool, readAt);
  const edge = lpEdge(sigma, widthPercent, fees?.percent);
  // σ from a few candles' high/low: the edge is an estimate.
  const estimate = volatility?.source === "parkinson";
  return (
    <div className="scan-depth scan-edge">
      <div className="scan-depth-head">
        <span title={uiText(EDGE_HELP)}>{uiText("Volatilidade e edge")}</span>
        <button
          type="button"
          className="button small"
          disabled={busy}
          onClick={() => void load()}
        >
          {busy ? (
            <ArrowClockwise size={14} className="spin" />
          ) : volatility ? (
            <ArrowClockwise size={14} />
          ) : (
            <ChartLineUp size={14} />
          )}{" "}
          {busy
            ? uiText("Lendo candles…")
            : volatility
              ? uiText("Atualizar")
              : uiText("Calcular")}
        </button>
      </div>
      {error && (
        <p role="alert" className="amber-text">
          {uiText(error)}
        </p>
      )}
      {volatility && (
        <>
          <dl>
            <div>
              <dt>{uiText("σ (volatilidade/dia)")}</dt>
              <dd>
                {sigma === undefined
                  ? uiText("Indisponível")
                  : uiText(`${decimal(sigma, 1)}%`)}
              </dd>
            </div>
            <div>
              <dt>{uiText("Taxas/TVL por dia")}</dt>
              <dd>
                {fees
                  ? uiText(
                      `${decimal(fees.percent, 2)}% · janela ${volumeWindowLabel(fees.window)}`,
                    )
                  : young
                    ? uiText("Indisponível · pool com menos de 1 h")
                    : uiText("Indisponível")}
              </dd>
            </div>
            <div>
              <dt>
                {uiText("Perda esperada/dia (±")}
                {uiText(decimal(widthPercent / 2, 1))}%)
              </dt>
              <dd>
                {edge
                  ? uiText(`${decimal(edge.ilDayPercent, 2)}%`)
                  : uiText("Indisponível")}
              </dd>
            </div>
            <div>
              <dt>{uiText("Edge")}</dt>
              <dd
                className={
                  edge?.edge === undefined
                    ? ""
                    : edge.edge >= 1
                      ? "scan-momentum up"
                      : "scan-momentum down"
                }
              >
                {edge?.edge !== undefined
                  ? uiText(
                      `${estimate ? "≈ " : ""}${decimal(edge.edge, 2)}×${estimate ? " (estimativa)" : ""}`,
                    )
                  : uiText("Indisponível")}
              </dd>
            </div>
          </dl>
          <small>
            {young &&
              uiText(
                "Pool com menos de 1 h: as taxas dos primeiros minutos projetadas para um dia não dão um edge confiável. ",
              )}
            {volatility.unexpectedSpacing
              ? uiText(
                  "Candles com espaçamento inesperado para 5 min (formato do índice, ou pool quase sem negociação): σ não calculado. ",
                )
              : sigma === undefined
                ? uiText(
                    `Candles insuficientes (${volatility.candles} de 5 min nas últimas ${volatility.hours} h): σ precisa de 6 retornos ou 3 candles.`,
                  )
                : uiText(
                    `σ por ${sourceLabel[volatility.source!]} · ${volatility.candles} candles em ${volatility.hours} h · `,
                  )}
            {uiText(EDGE_HELP)}{" "}
            {new Date(volatility.readAt).toLocaleTimeString(uiLocale())}
          </small>
        </>
      )}
    </div>
  );
}

/** Bid/ask liquidity per level, with the token amounts as visible text, and
 * the share `capitalSol` would hold on the SOL side. */
export function DepthTable({
  pool,
  depth,
  capitalSol,
}: {
  pool: Pool;
  depth: PoolDepth;
  capitalSol: number;
}) {
  const usdY = pool.y.usd;
  const priced = usdY !== undefined && Number.isFinite(usdY);
  const value = (amountY: number) =>
    priced
      ? compactUsd(amountY * usdY!)
      : `${amountText(amountY)} ${pool.y.symbol}`;
  // SOL as quote (Y) is deposited below the price; SOL as base (X) above.
  const solSide =
    pool.y.mint === SOL ? "bid" : pool.x.mint === SOL ? "ask" : undefined;
  const five = depth.levels.find((l) => l.percent === 5);
  // SOL on that side, in SOL: Y below the price when SOL is the quote, X
  // above it when SOL is the base token.
  const sideSol =
    five && solSide ? (solSide === "bid" ? five.bidY : five.askX) : undefined;
  const share =
    sideSol !== undefined
      ? (capitalSol / (sideSol + capitalSol)) * 100
      : undefined;
  return (
    <>
      <table>
        <thead>
          <tr>
            <th scope="col">{uiText("Faixa")}</th>
            <th
              scope="col"
              title={uiText(
                `${pool.y.symbol} abaixo do preço: compradores; quem divide taxas com SOL abaixo do preço.`,
              )}
            >
              {uiText("Compra (abaixo)")}
            </th>
            <th
              scope="col"
              title={uiText(
                `${pool.x.symbol} acima do preço: quanto o preço aguenta numa venda.`,
              )}
            >
              {uiText("Venda (acima)")}
            </th>
          </tr>
        </thead>
        <tbody>
          {depth.levels.map((l) => (
            <tr key={l.percent}>
              <th scope="row">±{l.percent}%</th>
              <td title={uiText(`${decimal(l.bidY, 4)} ${pool.y.symbol}`)}>
                {uiText(value(l.bidY))}
                {priced && (
                  <small>
                    {uiText(amountText(l.bidY))} {pool.y.symbol}
                  </small>
                )}
              </td>
              <td
                title={uiText(
                  `${decimal(l.askX, 2)} ${pool.x.symbol} ≈ ${decimal(l.askInY, 4)} ${pool.y.symbol}`,
                )}
              >
                {uiText(value(l.askInY))}
                <small>
                  {uiText(amountText(l.askX))} {pool.x.symbol}
                  {priced &&
                    uiText(` ≈ ${amountText(l.askInY)} ${pool.y.symbol}`)}
                </small>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <small>
        {share !== undefined
          ? uiText(
              `Sua fatia (${decimal(capitalSol, 2)} SOL, ${solSide === "bid" ? "−" : "+"}5%): ~${decimal(share, share < 1 ? 2 : 1)}% · `,
            )
          : ""}
        {new Date(depth.readAt).toLocaleTimeString(uiLocale())}
      </small>
    </>
  );
}

/** Zap In and open: compact buttons for the table row, full buttons (with
 * the reason a Zap In is unavailable) for the card and the row detail. */
export function PoolActions({
  pool,
  onOpen,
  onZapIn,
}: {
  pool: Pool;
  onOpen: (pool: Pool) => void;
  onZapIn: (pool: Pool) => void;
}) {
  const eligible = zapInEligible(pool);
  return (
    <>
      {!eligible && (
        <small className="scan-zap-note">{uiText(ZAP_IN_UNAVAILABLE)}</small>
      )}
      <div className="scan-open-actions">
        <button
          type="button"
          className="button scan-open"
          disabled={!eligible}
          title={
            eligible
              ? uiText("Zap In com o preset padrão")
              : uiText(ZAP_IN_UNAVAILABLE)
          }
          onClick={() => onZapIn(pool)}
        >
          <Lightning size={15} /> {uiText("Zap In")}
        </button>
        <button
          type="button"
          className="button scan-open"
          onClick={() => onOpen(pool)}
        >
          {uiText("Abrir posição")} <ArrowUpRight size={15} />
        </button>
      </div>
    </>
  );
}
