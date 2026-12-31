"use client";
import { currentLanguage, uiText } from "@/lib/i18n";
import type { ReactNode } from "react";
import {
  ArrowSquareOut,
  CaretRight,
  Check,
  Copy,
  ImageSquare,
  Info,
} from "@phosphor-icons/react";
import { TokenPair, useDisplayPool } from "./token-avatar";
import { useCardCurrency } from "./card-currency";
import { QuoteChip } from "./quote-chip";
import { cardAmount, cardNumber, type CardCurrency } from "@/lib/card-format";
import { SOL, isMintPrefixSymbol } from "@/lib/tokens";
import { closedResultPnl } from "@/lib/position-unit";
import { fmtQuoteAmount } from "@/lib/quote";
import { quoteSigned } from "./usdc-ui";
import type { ClosedPositionPnl, Pool } from "@/lib/types";

const VEIL = "••••••";
export const shortAddress = (value: string) =>
  `${value.slice(0, 5)}…${value.slice(-5)}`;

/** A stored symbol may be a mint prefix (the pool index was cold when the row
 * was built); fall back to a short mint so metadata can replace it. */
export function storedSymbol(mint: string, value: unknown) {
  if (mint === SOL) return "SOL";
  return typeof value === "string" && !isMintPrefixSymbol(mint, value)
    ? value.trim()
    : mint.slice(0, 4);
}

const pad = (n: number) => String(n).padStart(2, "0");
/** "08/10 02:31" (local time), "10/08 02:31" in English; the year is added
 * outside the current one. */
export function closedDate(value?: string, now = new Date()) {
  const date = value ? new Date(value) : undefined;
  if (!date || !Number.isFinite(date.getTime())) return undefined;
  const year =
    date.getFullYear() === now.getFullYear()
      ? ""
      : `/${String(date.getFullYear()).slice(-2)}`;
  const day = [pad(date.getDate()), pad(date.getMonth() + 1)];
  if (currentLanguage() === "en") day.reverse();
  return `${day.join("/")}${year} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
/** "21 h 59 min", "3 d 4 h", "47 min". */
export function closedDuration(openedAt?: string, closedAt?: string) {
  const start = openedAt ? Date.parse(openedAt) : NaN,
    end = closedAt ? Date.parse(closedAt) : NaN;
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start)
    return undefined;
  const minutes = Math.floor((end - start) / 60000);
  const days = Math.floor(minutes / 1440),
    hours = Math.floor(minutes / 60) % 24,
    rest = minutes % 60;
  if (days) return hours ? `${days} d ${hours} h` : `${days} d`;
  if (hours) return rest ? `${hours} h ${rest} min` : `${hours} h`;
  return `${Math.max(1, rest)} min`;
}

const tone = (value?: number) =>
  value === undefined || !Number.isFinite(value) || value === 0
    ? ""
    : value < 0
      ? "negative"
      : "positive";
const percent = (value?: number) =>
  value === undefined || !Number.isFinite(value)
    ? undefined
    : `${value > 0 ? "+" : ""}${cardNumber(value)}%`;

function Figure({
  value,
  hidden,
}: {
  value: string | undefined;
  hidden: boolean;
}) {
  if (value === undefined || value === "—")
    return (
      <span className="closed-card-missing" title={uiText("Não disponível")}>
        —
      </span>
    );
  return <>{hidden ? uiText(VEIL) : value}</>;
}

export interface ClosedPositionCardProps {
  /** Mints and stored symbols; tickers are resolved from token metadata. */
  tokens?: {
    x: { mint: string; symbol?: unknown };
    y: { mint: string; symbol?: unknown };
  };
  /** Name used when the mints are unknown. */
  fallbackName: string;
  position?: string;
  pnl?: ClosedPositionPnl;
  bins?: number;
  hidden: boolean;
  /** "pair" (Painel): pair is the title. "position" (a pool's history): the
   * section already names the pool, so the position address is the title. */
  titleMode?: "pair" | "position";
  /** Closed outside the terminal (indexed Meteora history). */
  external?: boolean;
  notes?: string[];
  ariaLabel?: string;
  devnet?: boolean;
  onCopy?: (address: string) => void;
  onShare?: () => void;
  onDetails?: () => void;
  detailsLabel?: string;
  children?: ReactNode;
}

export function ClosedPositionCard({
  tokens,
  fallbackName,
  position,
  pnl: recorded,
  bins,
  hidden,
  titleMode = "pair",
  external = false,
  notes = [],
  ariaLabel,
  devnet = false,
  onCopy,
  onShare,
  onDetails,
  detailsLabel = "Detalhes",
  children,
}: ClosedPositionCardProps) {
  const [chosenCurrency] = useCardCurrency();
  const pnl = recorded && closedResultPnl(recorded);
  // A closed dollar-world record (TOKEN-USDC pool) is in US$ alone: the SOL
  // choice never converts it and there is no SOL side to show.
  const dollar = pnl?.quote === "USDC";
  const currency: CardCurrency = dollar ? "usd" : chosenCurrency;
  const display = useDisplayPool({
    x: {
      mint: tokens?.x.mint || "",
      symbol: tokens ? storedSymbol(tokens.x.mint, tokens.x.symbol) : "",
      decimals: 0,
    },
    y: {
      mint: tokens?.y.mint || "",
      symbol: tokens ? storedSymbol(tokens.y.mint, tokens.y.symbol) : "",
      decimals: 0,
    },
  } as Pool);
  const pairName =
    tokens?.x.mint && tokens.y.mint
      ? display.name
      : fallbackName === "Posição"
        ? uiText(fallbackName)
        : fallbackName.replace(/^([^\s/-]+)-([^\s/-]+)$/, "$1/$2");
  const other: CardCurrency = currency === "usd" ? "sol" : "usd";
  const value = (unit: CardCurrency) => pnl?.[unit];
  const pct = (unit: CardCurrency) =>
    percent(unit === "usd" ? pnl?.usdPercent : pnl?.solPercent);
  const amount = (usd?: number, sol?: number) =>
    dollar
      ? fmtQuoteAmount("USDC", usd ?? NaN)
      : cardAmount(currency === "sol" ? sol : usd, currency);
  const signed = (value: number | undefined, unit: CardCurrency) =>
    dollar ? quoteSigned("USDC", value) : cardAmount(value, unit, true);
  const opened = closedDate(pnl?.openedAt),
    closed = closedDate(pnl?.closedAt),
    duration = closedDuration(pnl?.openedAt, pnl?.closedAt);
  const facts: [string, string][] = [
    ["Colocado", amount(pnl?.depositsUsd, pnl?.depositsSol)],
    ["Retirado", amount(pnl?.withdrawalsUsd, pnl?.withdrawalsSol)],
    ["Taxas coletadas", amount(pnl?.feesUsd, pnl?.feesSol)],
  ];
  if (bins !== undefined && Number.isFinite(bins) && bins > 0)
    facts.push(["Bins", cardNumber(bins)]);
  // With a note saying why, a line of "—" only makes the card longer.
  const shownFacts = notes.length
    ? facts.filter(([, text]) => text !== "—")
    : facts;
  const positionTitle = titleMode === "position" && !!position;
  const main = value(currency);
  const mainPct = pct(currency);
  const otherAmount = dollar ? "—" : cardAmount(value(other), other, true);
  const otherPct = pct(other);
  return (
    <article
      className="closed-card"
      aria-label={uiText(ariaLabel || `PnL da posição encerrada ${pairName}`)}
    >
      <header className="closed-card-head">
        <div className="closed-card-identity">
          {!positionTitle && tokens?.x.mint && tokens.y.mint && (
            <TokenPair pool={display} />
          )}
          <div>
            {positionTitle ? (
              <h3 className="closed-card-title">
                <span className="closed-card-title-label">
                  {uiText("Posição")}
                </span>{" "}
                <span className="closed-card-address-title">
                  {shortAddress(position)}
                </span>
                {onCopy && (
                  <button
                    className="icon-button closed-card-copy"
                    onClick={() => onCopy(position)}
                    aria-label={uiText(
                      `Copiar endereço da posição ${position}`,
                    )}
                    title={uiText("Copiar endereço")}
                  >
                    <Copy size={14} />
                  </button>
                )}
              </h3>
            ) : (
              <>
                <h3 className="closed-card-title">{pairName}</h3>
                {position &&
                  (onCopy ? (
                    <button
                      className="text-button closed-card-address"
                      onClick={() => onCopy(position)}
                      title={uiText(`Copiar endereço da posição: ${position}`)}
                    >
                      {shortAddress(position)} <Copy size={12} />
                    </button>
                  ) : (
                    <small className="closed-card-address">
                      {uiText("Posição")} {shortAddress(position)}
                    </small>
                  ))}
              </>
            )}
          </div>
        </div>
        <div className="closed-card-controls">
          <span className="badge neutral">
            <Check size={13} /> {uiText("Encerrada")}
          </span>
          {dollar && <QuoteChip quote="USDC" />}
        </div>
      </header>
      <div className="closed-card-body">
        <p className="closed-card-meta">
          {closed ? (
            <>
              {opened && (
                <>
                  <span className="closed-card-nowrap">
                    {currentLanguage() === "en" ? "Opened" : "Aberta"}{" "}
                    <time dateTime={pnl?.openedAt}>{uiText(opened)}</time>
                  </span>
                  <span aria-hidden="true"> → </span>
                </>
              )}
              <span className="closed-card-nowrap">
                {uiText("Encerrada")}{" "}
                <time dateTime={pnl?.closedAt}>{uiText(closed)}</time>
              </span>
              {duration && (
                <>
                  {" · "}
                  <span className="closed-card-nowrap">{uiText(duration)}</span>
                </>
              )}
            </>
          ) : (
            uiText("Fechamento confirmado na rede")
          )}
          {external && (
            <>
              {" · "}
              <span className="closed-card-origin closed-card-nowrap">
                {uiText("fechada fora do terminal")}
              </span>
            </>
          )}
        </p>
        <div className="closed-card-hero" role="status" aria-live="polite">
          <span className="closed-card-label">
            {uiText(
              `PnL realizado em ${dollar ? "USD" : currency.toUpperCase()}`,
            )}
          </span>
          <div className="closed-card-hero-row">
            <strong className={`closed-card-pnl ${hidden ? "" : tone(main)}`}>
              {signed(main, currency) === "—" ? (
                <span className="closed-card-unavailable">
                  {pnl?.status === "unavailable" || !pnl
                    ? uiText("Aguardando histórico")
                    : uiText("Indisponível")}
                </span>
              ) : (
                <Figure value={signed(main, currency)} hidden={hidden} />
              )}
            </strong>
            {mainPct && !hidden && (
              <span className={`closed-card-pct ${tone(main)}`}>
                {uiText(mainPct)}
              </span>
            )}
          </div>
          {otherAmount !== "—" && (
            <span className="closed-card-alt">
              {hidden ? uiText(VEIL) : uiText(otherAmount)}
              {otherPct && !hidden && <> · {uiText(otherPct)}</>}
            </span>
          )}
        </div>
        <dl className="closed-card-facts">
          {shownFacts.map(([label, text]) => (
            <div key={label}>
              <dt>{uiText(label)}</dt>
              <dd>
                <Figure value={text} hidden={hidden} />
              </dd>
            </div>
          ))}
        </dl>
        {notes.map((note) => (
          <details className="closed-card-note" key={note}>
            <summary>
              <Info size={14} aria-hidden="true" />{" "}
              {uiText("Dados parciais: por quê")}
            </summary>
            <p>{uiText(note)}</p>
          </details>
        ))}
        {children}
      </div>
      <footer className="closed-card-foot">
        {onShare && (
          <button className="button small" onClick={onShare}>
            <ImageSquare size={16} />
            {uiText("Card de PnL")}
          </button>
        )}
        {onDetails && (
          <button className="text-button closed-card-link" onClick={onDetails}>
            {uiText(detailsLabel)} <CaretRight size={13} />
          </button>
        )}
        {position && (
          <a
            className="text-button closed-card-link closed-card-solscan"
            href={`https://solscan.io/account/${position}${devnet ? "?cluster=devnet" : ""}`}
            target="_blank"
            rel="noreferrer"
            aria-label={uiText(
              `Abrir posição ${shortAddress(position)} no Solscan`,
            )}
          >
            {uiText("Solscan")} <ArrowSquareOut size={13} />
          </a>
        )}
      </footer>
    </article>
  );
}

/** Heading for one pool's closed positions; the ticker comes from metadata. */
export function ClosedPoolHeading({
  pool,
  count,
}: {
  pool: {
    tokenX: string;
    tokenY: string;
    symbolX: string;
    symbolY: string;
    name: string;
  };
  count?: number;
}) {
  const display = useDisplayPool({
    x: {
      mint: pool.tokenX,
      symbol: storedSymbol(pool.tokenX, pool.symbolX),
      decimals: 0,
    },
    y: {
      mint: pool.tokenY,
      symbol: storedSymbol(pool.tokenY, pool.symbolY),
      decimals: 0,
    },
  } as Pool);
  return (
    <h3 className="closed-pool-heading">
      <TokenPair pool={display} />
      <span>
        {display.name}
        <small>
          {uiText("Posições encerradas")}
          {count !== undefined && count > 0 ? uiText(` · ${count}`) : ""}
        </small>
      </span>
    </h3>
  );
}
