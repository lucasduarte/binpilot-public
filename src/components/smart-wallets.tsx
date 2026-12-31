"use client";

import { uiText, uiLocale } from "@/lib/i18n";
import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  ArrowSquareOut,
  ArrowUpRight,
  Copy,
  PencilSimple,
  Plus,
  SignIn,
  SignOut,
  Star,
  Trash,
  X,
} from "@phosphor-icons/react";
import { api } from "@/lib/terminal-api";
import { cardPrice, cardSol } from "@/lib/card-format";
import { compactUsd, signedPercentText } from "@/lib/display-format";
import { binPrice } from "@/lib/math";
import {
  marketCapToken,
  poolMarketCap,
  poolValueScale,
  valueScaleLabel,
  valueScaleText,
} from "@/lib/market-cap-scale";
import { pricedInDollars } from "@/lib/token-side";
import { strategyLabels } from "@/lib/strategies";
import { pollRead } from "@/lib/data-age";
import {
  SMART_WALLET_LIMIT,
  withSmartRangeMarketCaps,
  type SmartHolder,
  type SmartPool,
  type SmartPoolGroup,
  type SmartWalletEvent,
  type SmartWalletsView,
} from "@/lib/smart-wallet-view";
import type { Strategy } from "@/lib/types";
import { ConfirmRemove, removeWalletText } from "./confirm-remove";
import { GmgnLink } from "./gmgn-link";
import { useNarrowScreen } from "./use-narrow-screen";
import { WalletForm, walletSaveBody } from "./wallet-form";
import { createPoll, usePoll, type Poll } from "./shared-poll";
import { BusyButton } from "./busy-button";
import { DataAge, useAgeKind } from "./data-age";
import { TokenPair } from "./token-avatar";
import {
  addClocks,
  dropClock,
  holdAll,
  holdClock,
  nextExpiry,
  pruneClocks,
  releaseAll,
  releaseClock,
  SMART_TOAST_MS,
  startClock,
  type ToastClock,
  type ToastHold,
} from "./toast-clock";
import { useTokenMarketCap } from "./use-token-market-cap";

/** The "Smart" tab's data, read every 15 s from the local API (the engine's
 * monitor writes it); shared by the tab, the toasts and the nav badge. */
export const createSmartWalletsPoll = (): Poll<SmartWalletsView> =>
  createPoll<SmartWalletsView>(
    (signal) => api<SmartWalletsView>("smart-wallets", undefined, signal),
    15000,
  );

/** Four reads without an answer: what is shown says since when. */
const SMART_STALE_MS = 60_000;

/** What "Copiar" opens the wizard with. */
export interface SmartCopyTarget {
  pool: SmartPool;
  label: string;
  minBin?: number;
  maxBin?: number;
  strategy?: Strategy;
}

const short = (s: string) => `${s.slice(0, 4)}…${s.slice(-4)}`;
const pairOf = (pool: SmartPool) => ({
  x: { ...pool.x, decimals: pool.x.decimals ?? 0 },
  y: { ...pool.y, decimals: pool.y.decimals ?? 0 },
});
function ago(iso: string, now: number) {
  const minutes = Math.max(0, Math.floor((now - Date.parse(iso)) / 60000));
  if (minutes < 1) return "agora";
  if (minutes < 60) return `há ${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `há ${hours} h`;
  return new Date(iso).toLocaleDateString(uiLocale());
}
const signedSol = (value?: number) => cardSol(value, true);
/** A figure not read yet, the same in every column. */
const READING = "lendo…";
/** Hidden mode hides the amounts, as in Carteiras; percentages stay. */
const veil = (hidden: boolean, text: string) => (hidden ? "••••••" : text);
const percent = (value?: number) =>
  value === undefined ? "" : signedPercentText(value, 1);
const tone = (value?: number) =>
  !value ? "" : value < 0 ? "negative" : "positive";

/** The pool on Meteora and its token on GMGN, beside the pool's name. */
function PoolLinks({ pool }: { pool: SmartPool }) {
  const token = marketCapToken(pool);
  const symbol = token?.inverted ? pool.y.symbol : pool.x.symbol;
  return (
    <span className="smart-links">
      <a
        className="gmgn-link"
        href={`https://app.meteora.ag/dlmm/${encodeURIComponent(pool.address)}`}
        target="_blank"
        rel="noopener noreferrer"
        title={uiText(`${pool.name} na Meteora`)}
        aria-label={uiText(`Abrir ${pool.name} na Meteora`)}
      >
        {uiText("meteora")}
        <ArrowUpRight size={10} weight="bold" aria-hidden="true" />
      </a>
      {token && <GmgnLink token={{ mint: token.mint, symbol }} />}
    </span>
  );
}

/** A range as the card reads it: market cap edges when the cap is known,
 * else prices; "—" before the position was read on chain. */
/** The token's value when an event was seen: "MC $1.2M", or "Preço $0.0123"
 * for a pool quoted in dollars (its price then already is in US$);
 * undefined when unknown. */
export function eventValueText(
  event: Pick<SmartWalletEvent, "pool" | "price" | "marketCapUsd">,
) {
  if (pricedInDollars(event.pool))
    return event.price !== undefined && event.price > 0
      ? `Preço ${valueScaleText(event.price, "usd")}`
      : undefined;
  return event.marketCapUsd !== undefined
    ? `MC ${compactUsd(event.marketCapUsd)}`
    : undefined;
}
function rangeText(
  pool: SmartPool,
  range: { minBin?: number; maxBin?: number },
  price: number | undefined,
  capUsd: number | undefined,
) {
  const { minBin, maxBin } = range;
  if (
    minBin === undefined ||
    maxBin === undefined ||
    pool.x.decimals === undefined ||
    pool.y.decimals === undefined
  )
    return undefined;
  const at = (bin: number) =>
    binPrice(bin, pool.binStep, pool.x.decimals!, pool.y.decimals!);
  const low = at(minBin);
  const high = at(maxBin + 1);
  if (pricedInDollars(pool))
    return `${valueScaleText(low, "usd")} – ${valueScaleText(high, "usd")}`;
  const cap =
    price !== undefined
      ? poolMarketCap({ x: pool.x, y: pool.y, price }, capUsd)
      : undefined;
  if (cap) {
    const a = cap.at(low);
    const b = cap.at(high);
    if (a !== undefined && b !== undefined)
      return `MC ${compactUsd(Math.min(a, b))} – ${compactUsd(Math.max(a, b))}`;
  }
  return `${cardPrice(low)} – ${cardPrice(high)}`;
}

function EventRow({
  event,
  now,
  hidden,
  onCopy,
}: {
  event: SmartWalletEvent;
  now: number;
  hidden: boolean;
  onCopy: (target: SmartCopyTarget) => unknown;
}) {
  const opened = event.kind === "opened";
  const historicalCap =
    event.kind === "closed" ? event.rangeMarketCap : undefined;
  const range = rangeText(
    event.pool,
    event,
    historicalCap?.price ?? event.price,
    historicalCap?.usd ?? event.marketCapUsd,
  );
  const facts = [
    event.valueSol !== undefined && (
      <span key="value">{uiText(veil(hidden, cardSol(event.valueSol)))}</span>
    ),
    opened && eventValueText(event) && (
      <span key="mc">{uiText(eventValueText(event))}</span>
    ),
    range && (
      <span
        key="range"
        title={
          historicalCap
            ? uiText(
                "Faixa em market cap pela cotação salva na abertura da posição.",
              )
            : undefined
        }
      >
        {uiText("Faixa")} {uiText(range)}
      </span>
    ),
    event.strategy && (
      <span
        key="strategy"
        title={uiText("Estimada pela distribuição da liquidez")}
      >
        {uiText(strategyLabels[event.strategy])} {uiText("(estimada)")}
      </span>
    ),
    !opened && event.pnlSol !== undefined && (
      <span key="pnl" className={tone(event.pnlSol)}>
        {uiText("PnL")} {uiText(veil(hidden, signedSol(event.pnlSol)))}{" "}
        {percent(event.pnlSolPercent)}
      </span>
    ),
  ].filter(Boolean);
  return (
    <li className={`smart-event is-${event.kind}`}>
      <span className="smart-event-kind">
        {opened ? (
          <SignIn size={14} aria-hidden="true" />
        ) : (
          <SignOut size={14} aria-hidden="true" />
        )}
        {opened ? uiText("abriu") : uiText("fechou")}
      </span>
      <div className="smart-event-body">
        <div className="smart-event-head">
          <TokenPair pool={pairOf(event.pool)} />
          <strong className="smart-event-pool">{event.pool.name}</strong>
          <PoolLinks pool={event.pool} />
          <time
            dateTime={event.at}
            title={new Date(event.at).toLocaleString(uiLocale())}
          >
            {uiText(ago(event.at, now))}
          </time>
        </div>
        <div className="smart-event-who">
          <Star size={12} weight="fill" aria-hidden="true" />
          {event.label}
        </div>
        {facts.length > 0 && <div className="smart-facts">{facts}</div>}
      </div>
      {opened && (
        <BusyButton
          className="button small"
          busyText="Lendo a pool…"
          onPress={() =>
            onCopy({
              pool: event.pool,
              label: event.label,
              minBin: event.minBin,
              maxBin: event.maxBin,
              strategy: event.strategy,
            })
          }
        >
          <Copy size={14} aria-hidden="true" /> {uiText("Copiar")}
        </BusyButton>
      )}
    </li>
  );
}

function HolderRow({
  holder,
  group,
  capUsd,
  hidden,
  onCopy,
}: {
  holder: SmartHolder;
  group: SmartPoolGroup;
  capUsd?: number;
  hidden: boolean;
  onCopy: (target: SmartCopyTarget) => unknown;
}) {
  const detail = holder.details[0];
  const range = detail
    ? rangeText(detail.pool, detail, group.price, capUsd)
    : undefined;
  const count = holder.positions.length;
  return (
    <li className="smart-holder">
      <span className="smart-holder-who">
        <strong title={holder.label}>{holder.label}</strong>
        {count > 1 && (
          <small>
            {count} {uiText("posições")}
          </small>
        )}
      </span>
      <span className="smart-holder-value" data-label={uiText("Valor")}>
        {!detail && !holder.valueSol
          ? uiText(READING)
          : uiText(veil(hidden, cardSol(holder.valueSol)))}
      </span>
      <span
        className={`smart-holder-pnl ${tone(holder.pnlSol)}`}
        data-label={uiText("PnL")}
      >
        {holder.pnlSol === undefined ? (
          detail ? (
            "—"
          ) : (
            uiText(READING)
          )
        ) : (
          <>
            {uiText(veil(hidden, signedSol(holder.pnlSol)))}{" "}
            <small>{percent(holder.pnlSolPercent)}</small>
          </>
        )}
      </span>
      <span className="smart-holder-range" data-label={uiText("Faixa")}>
        {uiText(range ?? READING)}
        {detail?.strategy && (
          <small>{uiText(strategyLabels[detail.strategy])}</small>
        )}
      </span>
      <span
        className={`smart-holder-status ${holder.outOfRange ? "is-out" : "is-in"}`}
      >
        <span aria-hidden="true" />
        {holder.outOfRange ? uiText("Fora da faixa") : uiText("Na faixa")}
      </span>
      <BusyButton
        className="button small"
        disabled={!detail}
        title={
          detail
            ? undefined
            : uiText("A faixa desta posição ainda está sendo lida.")
        }
        busyText="Lendo a pool…"
        onPress={() =>
          detail &&
          onCopy({
            pool: detail.pool,
            label: holder.label,
            minBin: detail.minBin,
            maxBin: detail.maxBin,
            strategy: detail.strategy,
          })
        }
      >
        <Copy size={14} aria-hidden="true" /> {uiText("Copiar")}
      </BusyButton>
    </li>
  );
}

function PoolGroup({
  group,
  hidden,
  onCopy,
  onOpenPool,
}: {
  group: SmartPoolGroup;
  hidden: boolean;
  onCopy: (target: SmartCopyTarget) => unknown;
  onOpenPool: (pool: SmartPool) => unknown;
}) {
  const scale = poolValueScale(group.pool, "mc");
  const capUsd = useTokenMarketCap(
    marketCapToken(group.pool)?.mint,
    scale === "usd" ? "usdPrice" : "marketCap",
  );
  const count = group.holders.length;
  return (
    <article
      className="smart-pool"
      aria-label={uiText(`Pool ${group.pool.name}`)}
    >
      <header>
        <div className="smart-pool-title">
          <TokenPair pool={pairOf(group.pool)} />
          <h3>{group.pool.name}</h3>
          {/* Two pools of one pair differ by it. */}
          <small className="smart-pool-step">
            {uiText("bin step")} {group.pool.binStep}
          </small>
          <PoolLinks pool={group.pool} />
        </div>
        <div className="smart-pool-stats">
          <span className={count > 1 ? "badge brass" : "badge"}>
            <Star size={12} weight="fill" aria-hidden="true" />
            {count} {uiText("smart")}{" "}
            {count === 1 ? uiText("wallet") : uiText("wallets")}
          </span>
          {capUsd !== undefined && (
            <span>
              {uiText(valueScaleLabel(scale))}{" "}
              {uiText(valueScaleText(capUsd, scale))}
            </span>
          )}
          <span>{uiText(veil(hidden, cardSol(group.valueSol)))}</span>
          <BusyButton
            className="button small"
            title={uiText("Abrir uma posição sua nesta pool")}
            busyText="Lendo a pool…"
            onPress={() => onOpenPool(group.pool)}
          >
            <Plus size={14} aria-hidden="true" /> {uiText("Abrir posição")}
          </BusyButton>
        </div>
      </header>
      <ul className="smart-holders">
        <li className="smart-holder smart-holder-head" aria-hidden="true">
          <span>{uiText("Carteira")}</span>
          <span>{uiText("Valor")}</span>
          <span>{uiText("PnL")}</span>
          <span>{uiText("Faixa")}</span>
          <span>{uiText("Status")}</span>
          <span />
        </li>
        {group.holders.map((holder) => (
          <HolderRow
            key={holder.wallet}
            holder={holder}
            group={group}
            capUsd={capUsd}
            hidden={hidden}
            onCopy={onCopy}
          />
        ))}
      </ul>
    </article>
  );
}

/** Live moves a phone shows at first, and how many each "Ver mais" adds. */
const PHONE_EVENTS = 5;
const MORE_EVENTS = 10;

export function SmartWallets({
  poll,
  hidden,
  notify,
  onCopy,
  onOpenPool,
}: {
  poll: Poll<SmartWalletsView>;
  hidden: boolean;
  notify: (text: string) => void;
  onCopy: (target: SmartCopyTarget) => unknown;
  onOpenPool: (pool: SmartPool) => unknown;
}) {
  const state = usePoll(poll);
  const { data, error, loading } = state;
  const read = pollRead(state);
  const age = useAgeKind(read, SMART_STALE_MS);
  const [address, setAddress] = useState("");
  const [label, setLabel] = useState("");
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState("");
  /** The wallet whose removal is being asked. */
  const [removing, setRemoving] = useState("");
  const labelInput = useRef<HTMLInputElement>(null);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30000);
    return () => clearInterval(timer);
  }, []);
  const wallets = data?.wallets ?? [];
  /** The address is already a smart wallet: the form saves its name. */
  const existing = wallets.find((w) => w.address === address.trim());
  /** The star of the form: on here, unless the owner turns it off. */
  const [starChoice, setStarChoice] = useState<boolean>();
  const star = starChoice ?? true;
  const narrow = useNarrowScreen();
  const [shown, setShown] = useState(PHONE_EVENTS);
  async function save(body: Record<string, unknown>, done: string) {
    setSaving(true);
    setFormError("");
    try {
      await poll.mutate(() => api("watched-wallets", body));
      notify(done);
      return true;
    } catch (cause) {
      setFormError(
        cause instanceof Error ? cause.message : "Não foi possível salvar.",
      );
      return false;
    } finally {
      setSaving(false);
    }
  }
  async function add(event: FormEvent) {
    event.preventDefault();
    const asked = walletSaveBody({
      address,
      label,
      star,
      existing: existing && { smart: true },
    });
    if ("error" in asked) {
      setFormError(asked.error);
      return;
    }
    if (
      await save(
        asked.body,
        !star
          ? "Carteira salva em Salvas, fora de Smart."
          : existing
            ? "Nome salvo."
            : "Smart wallet adicionada. A primeira leitura sai em até 30 s.",
      )
    ) {
      setAddress("");
      setLabel("");
      setStarChoice(undefined);
    }
  }
  // Sliced after the pairing: a close finds its opening in the whole list.
  const allEvents = withSmartRangeMarketCaps(data?.events ?? []);
  const events = narrow ? allEvents.slice(0, shown) : allEvents;
  // On a phone what they hold now comes first, then the last moves; the list
  // of wallets and the form wait under them (with no wallet yet, they are all
  // there is to do).
  const poolsFirst = narrow && wallets.length > 0;
  const walletsPanel = (
    <div key="wallets" className="smart-wallets-top panel">
      <header className="smart-section-head">
        <div>
          <h2>{uiText("Smart")}</h2>
          <p>
            {uiText(
              "O engine lê as posições abertas de cada uma a cada 30 s e avisa quando abrem ou fecham.",
            )}
          </p>
        </div>
        <span className="smart-count">
          {wallets.length}/{SMART_WALLET_LIMIT}
        </span>
      </header>
      {wallets.length > 0 ? (
        <ul className="smart-wallet-list">
          {wallets.map((wallet) => (
            <li key={wallet.address} className="smart-wallet-card">
              <div className="smart-wallet-name">
                {/* The same star as in Salvas: filled is smart; a click
                      takes the wallet out of Smart (it stays in Salvas). */}
                <button
                  type="button"
                  className="icon-button smart-star"
                  aria-pressed="true"
                  aria-label={uiText(`Smart wallet: ${wallet.label}`)}
                  title={uiText(
                    "Smart (clique para deixar de ser smart; continua em Salvas)",
                  )}
                  disabled={saving}
                  onClick={() =>
                    void save(
                      {
                        command: "save",
                        address: wallet.address,
                        label: wallet.label,
                        smart: false,
                      },
                      `${wallet.label} não é mais smart.`,
                    )
                  }
                >
                  <Star size={14} weight="fill" />
                </button>
                <strong title={wallet.label}>{wallet.label}</strong>
              </div>
              <div className="smart-wallet-actions">
                <button
                  type="button"
                  className="icon-button"
                  aria-label={uiText(`Renomear ${wallet.label}`)}
                  title={uiText("Renomear")}
                  disabled={saving}
                  onClick={() => {
                    setAddress(wallet.address);
                    setLabel(wallet.label);
                    setStarChoice(undefined);
                    setFormError("");
                    labelInput.current?.focus();
                  }}
                >
                  <PencilSimple size={15} />
                </button>
                <button
                  type="button"
                  className="icon-button"
                  aria-label={uiText(`Remover ${wallet.label}`)}
                  aria-expanded={removing === wallet.address}
                  title={uiText("Remover a carteira (de Smart e de Salvas)")}
                  disabled={saving}
                  onClick={() => setRemoving(wallet.address)}
                >
                  <Trash size={15} />
                </button>
              </div>
              {removing === wallet.address && (
                <ConfirmRemove
                  text={removeWalletText(wallet.label, true)}
                  busy={saving}
                  onCancel={() => setRemoving("")}
                  onConfirm={() =>
                    void save(
                      { command: "remove", address: wallet.address },
                      `${wallet.label} removida.`,
                    ).then(() => setRemoving(""))
                  }
                />
              )}
              <div className="smart-wallet-meta">
                <a
                  href={`https://solscan.io/account/${wallet.address}`}
                  target="_blank"
                  rel="noreferrer"
                  title={wallet.address}
                >
                  {short(wallet.address)}
                  <ArrowSquareOut size={12} aria-hidden="true" />
                </a>
                <span>
                  {!wallet.checkedAt
                    ? uiText(READING)
                    : uiText(
                        `${wallet.openPositions} ${wallet.openPositions === 1 ? "posição" : "posições"}`,
                      )}
                </span>
              </div>
              <span
                className={`smart-wallet-status ${wallet.error ? "is-error" : wallet.checkedAt ? "is-ok" : "is-wait"}`}
                title={uiText(wallet.error)}
              >
                <span aria-hidden="true" />
                {wallet.error
                  ? uiText("Falha na última leitura")
                  : wallet.checkedAt
                    ? uiText(`lida ${ago(wallet.checkedAt, now)}`)
                    : uiText("aguardando a 1ª leitura")}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="smart-empty">
          {loading && !data
            ? uiText("Carregando…")
            : error && !data
              ? uiText(error)
              : uiText(
                  `Nenhuma smart wallet ainda. Adicione até ${SMART_WALLET_LIMIT} abaixo.`,
                )}
        </p>
      )}
      <WalletForm
        className="smart-add"
        address={address}
        label={label}
        star={star}
        existing={existing && { smart: true }}
        smartCount={wallets.length}
        saving={saving}
        labelRef={labelInput}
        onAddress={setAddress}
        onLabel={setLabel}
        onStar={setStarChoice}
        onSubmit={(e) => void add(e)}
      />
      {formError && (
        <p className="field-error" role="alert">
          {uiText(formError)}
        </p>
      )}
    </div>
  );
  const feed = (
    <section key="feed" className="smart-feed" aria-label={uiText("Ao vivo")}>
      <h2>{uiText("Ao vivo")}</h2>
      {events.length ? (
        <ul className="panel">
          {events.map((event) => (
            <EventRow
              key={event.id}
              event={event}
              now={now}
              hidden={hidden}
              onCopy={onCopy}
            />
          ))}
        </ul>
      ) : (
        <p className="smart-empty">
          {uiText(
            !data
              ? error
                ? "Não consegui ler as carteiras agora."
                : "Lendo as carteiras…"
              : "Nenhuma abertura ou fechamento desde que as carteiras foram adicionadas. O que já estava aberto aparece em Posições abertas.",
          )}
        </p>
      )}
      {events.length < allEvents.length && (
        <button
          type="button"
          className="button small"
          onClick={() => setShown(shown + MORE_EVENTS)}
        >
          {uiText(`Ver mais · faltam ${allEvents.length - events.length}`)}
        </button>
      )}
    </section>
  );
  const pools = (
    <section
      key="pools"
      className="smart-pools"
      aria-label={uiText("Posições abertas por pool")}
    >
      <h2>{uiText("Posições abertas por pool")}</h2>
      {data?.pools.length ? (
        data.pools.map((group) => (
          <PoolGroup
            key={group.pool.address}
            group={group}
            hidden={hidden}
            onCopy={onCopy}
            onOpenPool={onOpenPool}
          />
        ))
      ) : (
        <p className="smart-empty panel">
          {uiText(
            !data
              ? error
                ? "Não consegui ler as posições das smart wallets agora."
                : "Lendo as posições…"
              : "Nenhuma posição aberta nas smart wallets.",
          )}
        </p>
      )}
    </section>
  );
  return (
    <section className="smart-wallets" aria-label={uiText("Smart wallets")}>
      {!poolsFirst && walletsPanel}
      {age === "stuck" && (
        <DataAge read={read} staleMs={SMART_STALE_MS} every="15 s" />
      )}
      <div key="columns" className="smart-columns">
        {poolsFirst ? [pools, feed] : [feed, pools]}
      </div>
      {poolsFirst && walletsPanel}
    </section>
  );
}

const SEEN_KEY = "binpilot-community.smart-wallets.seen";
const readSeen = () => {
  try {
    return localStorage.getItem(SEEN_KEY) ?? "";
  } catch {
    return "";
  }
};
const writeSeen = (value: string) => {
  try {
    localStorage.setItem(SEEN_KEY, value);
  } catch {
    /* private window: the badge resets on reload */
  }
};

/** Events not seen yet (newer than the last time the tab was open): the
 * nav badge. Opening the tab marks everything as seen. */
export function useSmartUnread(poll: Poll<SmartWalletsView>, open: boolean) {
  const { data } = usePoll(poll);
  const [seen, setSeen] = useState("");
  useEffect(() => setSeen(readSeen()), []);
  const newest = data?.events[0]?.at ?? "";
  useEffect(() => {
    if (!open || !newest || newest <= seen) return;
    writeSeen(newest);
    setSeen(newest);
  }, [open, newest, seen]);
  return open ? 0 : (data?.events.filter((e) => e.at > seen).length ?? 0);
}

/** A dialog of the panel is open: a `.modal-backdrop` on the page, which
 * hides the toasts (smart-wallets.css). Watched only while there is one. */
function useDialogOpen(watch: boolean) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (
      !watch ||
      typeof document === "undefined" ||
      typeof MutationObserver === "undefined"
    )
      return;
    const read = () => setOpen(!!document.querySelector(".modal-backdrop"));
    read();
    const observer = new MutationObserver(read);
    observer.observe(document.body, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [watch]);
  return watch && open;
}

/** A toast for each event that arrives while the panel is open (the ones
 * from before it opened are only in the feed and the badge), at the bottom
 * of the screen. Each leaves on its own after SMART_TOAST_MS, a thin bar
 * showing the time left; the pointer over it or the focus inside it holds
 * it; × closes it at once; at most SMART_TOAST_MAX, the newest at the
 * bottom (toast-clock.ts). While a dialog hides them every clock is held,
 * so none runs out unseen. */
export function SmartWalletToasts({
  poll,
  hidden,
  onCopy,
  onOpenTab,
}: {
  poll: Poll<SmartWalletsView>;
  hidden: boolean;
  onCopy: (target: SmartCopyTarget) => unknown;
  onOpenTab: () => void;
}) {
  const { data } = usePoll(poll);
  const since = useRef<string | undefined>(undefined);
  const [toasts, setToasts] = useState<
    (ToastClock & { event: SmartWalletEvent })[]
  >([]);
  const dialog = useDialogOpen(toasts.length > 0);
  const dialogOpen = useRef(dialog);
  dialogOpen.current = dialog;
  useEffect(() => {
    setToasts((list) =>
      dialog
        ? holdAll(list, "dialog", Date.now())
        : releaseAll(list, "dialog", Date.now()),
    );
  }, [dialog]);
  useEffect(() => {
    if (!data) return;
    const newest = data.events[0]?.at ?? new Date(0).toISOString();
    if (since.current === undefined) {
      since.current = newest;
      return;
    }
    const fresh = data.events.filter((e) => e.at > since.current!);
    if (!fresh.length) return;
    since.current = newest;
    const now = Date.now();
    // The feed is newest first; the stack's newest end is the bottom.
    setToasts((list) =>
      addClocks(
        list,
        [...fresh].reverse().map((event) => ({
          ...startClock(
            event.id,
            now,
            SMART_TOAST_MS,
            dialogOpen.current ? ["dialog"] : [],
          ),
          event,
        })),
      ),
    );
  }, [data]);
  // One timer, for the next toast to run out; a hold, a release or a new
  // toast sets it again.
  useEffect(() => {
    const wait = nextExpiry(toasts, Date.now());
    if (wait === undefined) return;
    const timer = setTimeout(
      () => setToasts((list) => pruneClocks(list, Date.now())),
      wait + 50,
    );
    return () => clearTimeout(timer);
  }, [toasts]);
  if (!toasts.length) return null;
  const dismiss = (id: string) => setToasts((list) => dropClock(list, id));
  const hold = (id: string, by: ToastHold) =>
    setToasts((list) => holdClock(list, id, by, Date.now()));
  const release = (id: string, by: ToastHold) =>
    setToasts((list) => releaseClock(list, id, by, Date.now()));
  return (
    <div className="smart-toasts" aria-live="polite">
      {toasts.map(({ event, holds, left, since }) => (
        <div
          key={event.id}
          className={`smart-toast is-${event.kind}${holds.length ? " is-held" : ""}`}
          role="status"
          onMouseEnter={() => hold(event.id, "hover")}
          onMouseLeave={() => release(event.id, "hover")}
          // The keyboard's focus holds it (a mouse click on its buttons
          // focuses them too, and the pointer already holds it).
          onFocus={(e) => {
            if ((e.target as HTMLElement).matches?.(":focus-visible"))
              hold(event.id, "focus");
          }}
          onBlur={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null))
              release(event.id, "focus");
          }}
        >
          <Star size={16} weight="fill" aria-hidden="true" />
          <button
            type="button"
            className="smart-toast-text"
            onClick={onOpenTab}
          >
            <strong>{event.label}</strong>{" "}
            {event.kind === "opened" ? uiText("abriu") : uiText("fechou")}{" "}
            {event.pool.name}
            {event.valueSol !== undefined
              ? uiText(` · ${veil(hidden, cardSol(event.valueSol))}`)
              : ""}
            {event.kind === "opened" && eventValueText(event)
              ? uiText(` · ${eventValueText(event)}`)
              : ""}
          </button>
          {event.kind === "opened" && (
            <BusyButton
              className="button small"
              busyText="Lendo a pool…"
              onPress={async () => {
                await onCopy({
                  pool: event.pool,
                  label: event.label,
                  minBin: event.minBin,
                  maxBin: event.maxBin,
                  strategy: event.strategy,
                });
                dismiss(event.id);
              }}
            >
              <Copy size={14} aria-hidden="true" /> {uiText("Copiar")}
            </BusyButton>
          )}
          <button
            type="button"
            className="icon-button"
            aria-label={uiText("Fechar aviso")}
            onClick={() => dismiss(event.id)}
          >
            <X size={15} />
          </button>
          {/* The time left: drawn again from the clock each time it starts
              or stops (a dialog that hid it included), so it shows the real
              time left; it stops with the clock (hidden where motion is
              reduced). */}
          <span
            key={`${left}:${since ?? "held"}`}
            className="smart-toast-timer"
            style={{
              animationDuration: `${SMART_TOAST_MS}ms`,
              animationDelay: `${left - SMART_TOAST_MS}ms`,
            }}
            aria-hidden="true"
          />
        </div>
      ))}
    </div>
  );
}
