import { usdPrice } from "./card-format";
import { tokenValueUsd, type TokenValue } from "./market-cap-scale";
import { ZAP_RESERVE_SOL } from "./operation-defaults";
import { compactPercent, compactUsd, formatNumber } from "./display-format";
import { projectedDailyFeeYield } from "./pool-score";
import { poolFees, poolTvl, poolVolume } from "./pool-volume";
import { portfolioTotals, totalText } from "./dashboard";
import { binPrice, priceBin } from "./math";
import { pricedInDollars, tokenPrice } from "./token-side";
import { zapInRange } from "./zap-in";
import { HEADROOM_CHOICES } from "./headroom";
import {
  FOLLOW_MINUTES_CHOICES,
  FOLLOW_PERCENT_CHOICES,
  percentText,
} from "./range-follow-trigger";
import {
  besideDollars,
  escapeHtml,
  rangeGapAbove,
  formatPrice,
  formatSignedPercent,
  formatSolAmount,
  marketCapLine,
  pairName,
  rangeButtonArrow,
  quote,
  rangeEdges,
  rangeText,
  shortAddress,
} from "./telegram-format";
import { filterWorld } from "./portfolio-world";
import { portfolioUsdTotals, usdText } from "./portfolio-usd-totals";
import { OPEN_AMOUNT_CHOICES } from "./telegram-prefs";
import { FAST_OPEN_LABEL } from "./opening-checks";
import type { Pool, Position, Strategy } from "./types";
import {
  MENU_STRATEGY_LABELS,
  SHORT_STRATEGY,
  WIDTH_CHIPS,
  menuData,
} from "./telegram-menu-codec";
import { button, check } from "./telegram-menu-common";
import type { Screen } from "./telegram-menu";
import { strategyRows } from "./telegram-menu-reshape";
import { type TpSlSelection, selectionEmpty } from "./telegram-menu-tpsl";
import { ageShort } from "./telegram-time-exits";

// ---- 🗓 daily summary --------------------------------------------------------------
export type DailySummary = {
  day: string;
  positions: Position[];
  balanceSol?: number;
  /** Realized PnL of the closes in the last 24 h (SOL), and their count. */
  /** `usd`: the same closes in real dollars, when every one has them. */
  realized?: { sol: number; usd?: number; count: number; pending: number };
  /** Unclaimed fees earned since the previous summary; undefined = unknown. */
  fees24h?: number;
  /** The dollar world's own figures (US$), only for the dollar positions: the
   * realized PnL of its closes in the last 24 h and the fees earned since the
   * previous summary. Never summed with the SOL ones above. */
  realizedUsd?: { usd: number; count: number; pending: number };
  fees24hUsd?: number;
  /** Automatic TP/SL exits in the last 24 h. */
  exits: number;
  /** How the bot itself is doing (botHealthLine). Absent: not said. */
  health?: BotHealth;
  /** When the summary is made (the ages of `health`). */
  now?: number;
};
/** The bot's own state in the daily summary: what runs, for how long, how
 * its link to Telegram held and how old the newest copy of the records is. */
export type BotHealth = {
  /** The version in use (a short commit). */
  version?: string;
  uptimeMs?: number;
  /** The times the bot lost its link to Telegram since the previous summary
   * (or since it started), and for how long in all. */
  drops?: { count: number; ms: number };
  /** The newest daily copy; null: none was made. */
  copyAt?: number | null;
};
/** A daily copy older than this is pointed out. */
export const COPY_OLD_MS = 36 * 3_600_000;
/** "🩺 Bot: versão 1a2b3c4d · no ar há 2 d 3 h · conexão sem quedas · cópia
 * há 5 h". Undefined with nothing known. */
export function botHealthLine(health: BotHealth | undefined, now: number) {
  if (!health) return undefined;
  // "2 d 3 h", "5 h 12 min", "8 min": never under a minute.
  const span = (ms: number) =>
    ageShort(new Date(now - Math.max(60_000, ms)).toISOString(), now);
  const copyAge =
    typeof health.copyAt === "number" ? Math.max(0, now - health.copyAt) : 0;
  const parts = [
    health.version ? `versão ${escapeHtml(health.version)}` : "",
    health.uptimeMs !== undefined ? `no ar há ${span(health.uptimeMs)}` : "",
    health.drops
      ? health.drops.count
        ? `conexão caiu ${health.drops.count}× (${span(health.drops.ms)})`
        : "conexão sem quedas"
      : "",
    health.copyAt === null
      ? "⚠️ nenhuma cópia diária"
      : health.copyAt !== undefined
        ? `${copyAge > COPY_OLD_MS ? "⚠️ " : ""}cópia há ${span(copyAge)}`
        : "",
  ].filter(Boolean);
  return parts.length ? `🩺 Bot: ${parts.join(" · ")}` : undefined;
}
export function dailySummaryScreen(data: DailySummary): Screen {
  const totals = portfolioTotals(data.positions);
  const solCount = filterWorld(data.positions, "SOL").length;
  const dollar = filterWorld(data.positions, "USDC");
  const dollarTotals = dollar.length
    ? portfolioUsdTotals(data.positions)
    : undefined;
  const outside = data.positions.filter(
    (p) => p.activeId < p.minBin || p.activeId > p.maxBin,
  );
  // A range glued to the price is out of it by one bin, by construction
  // (telegram-format rangeGapAbove): said as what it is, like on its card.
  const glued = outside.filter((p) => rangeGapAbove(p)?.glued);
  const out = outside.filter((p) => !glued.includes(p));
  const names = (list: Position[]) =>
    list
      .map((p) => `${escapeHtml(pairName(p.pool))}${rangeButtonArrow(p)}`)
      .join(", ");
  const value =
    totals.valueSol.value !== undefined && data.balanceSol !== undefined
      ? `${totals.valueSol.complete ? "" : "≥ "}${formatSolAmount(totals.valueSol.value + data.balanceSol)}`
      : totalText(totals.valueSol, formatSolAmount);
  const realized = data.realized;
  return {
    text: [
      `<b>🗓 Resumo diário</b> · ${escapeHtml(data.day)}`,
      quote([
        // The SOL block (only the SOL positions count in it).
        ...(!dollar.length || solCount || data.balanceSol !== undefined
          ? [
              `💰 ${value} · ${solCount} ${solCount === 1 ? "posição" : "posições"}`,
              realized && (realized.count || realized.pending)
                ? `📈 PnL 24h ${realized.count ? formatSolSigned(realized.sol) : "—"}${realized.count ? besideDollars(realized.usd) : ""} · ${realized.count} ${realized.count === 1 ? "encerrada" : "encerradas"}${realized.pending ? ` (+${realized.pending} sem PnL)` : ""}`
                : "📈 PnL 24h · nenhuma encerrada",
              data.fees24h !== undefined
                ? `💸 Taxas 24h ≈ ${formatSolAmount(data.fees24h)}`
                : `💸 Taxas a coletar ${totalText(totals.feesSol, formatSolAmount)}`,
            ]
          : []),
        // The dollar block: its own figures in US$, only with a USDC position.
        ...(dollarTotals
          ? [
              `💵 ${totalText(dollarTotals.value, (v) => usdText(v))} · ${dollar.length} ${dollar.length === 1 ? "posição" : "posições"} em dólar`,
              data.realizedUsd &&
              (data.realizedUsd.count || data.realizedUsd.pending)
                ? `📈 PnL 24h ${data.realizedUsd.count ? usdText(data.realizedUsd.usd, true) : "—"} em dólar · ${data.realizedUsd.count} ${data.realizedUsd.count === 1 ? "encerrada" : "encerradas"}${data.realizedUsd.pending ? ` (+${data.realizedUsd.pending} sem PnL)` : ""}`
                : "📈 PnL 24h em dólar · nenhuma encerrada",
              data.fees24hUsd !== undefined
                ? `💸 Taxas 24h em dólar ≈ ${usdText(data.fees24hUsd)}`
                : `💸 Taxas a coletar em dólar ${totalText(dollarTotals.fees, (v) => usdText(v))}`,
            ]
          : []),
        out.length ? `🔴 ${out.length} fora da faixa: ${names(out)}` : "",
        glued.length
          ? `🟡 ${glued.length} ${glued.length === 1 ? "colada" : "coladas"} no preço: ${names(glued)}`
          : "",
        outside.length ? "" : "🟢 Todas na faixa",
        `🎯 ${data.exits} ${data.exits === 1 ? "saída" : "saídas"} TP/SL`,
        (data.now !== undefined
          ? botHealthLine(data.health, data.now)
          : undefined) ?? "",
      ]),
    ].join("\n"),
    keyboard: [
      [
        button("📊 Início", menuData.fresh(menuData.home())),
        button("⏳ Operações", menuData.fresh(menuData.ops())),
      ],
    ],
  };
}
const formatSolSigned = (value: number) =>
  `${value > 0 ? "+" : value < 0 ? "−" : ""}${formatSolAmount(Math.abs(value))}`;

// ---- Abrir pool wizard -------------------------------------------------------
/** Pools offered for a pasted token mint (best TVL first). */
export const TOKEN_POOL_LIMIT = 5;
export function openPromptScreen(wizard: string): Screen {
  return {
    text: [
      "<b>➕ Abrir pool</b>",
      "Cole o endereço do token ou o link da pool.",
      "Entra em SOL, abaixo do preço.",
    ].join("\n"),
    // Nothing chosen yet: going back is the home (runMenu, "cancel").
    keyboard: [[button("⬅ Início", menuData.cancel(wizard))]],
  };
}
const positive = (value: number | undefined) =>
  value !== undefined && Number.isFinite(value) && value > 0;
/** "prev. 24h 42%": the scanner's projected fees/TVL, when positive. */
function projectedText(pool: Pool) {
  const value = projectedDailyFeeYield(pool);
  return positive(value) ? `prev. 24h ${compactPercent(value)}` : undefined;
}
export const maxZapAmountSol = (balanceSol: number) =>
  Math.max(0, Math.floor((balanceSol - ZAP_RESERVE_SOL) * 1e9) / 1e9);
/** null when the amount fits the balance minus the reserve. */
export function zapAmountError(
  amountSol: string,
  balanceSol: number | undefined,
) {
  if (balanceSol === undefined || !Number.isFinite(balanceSol))
    return "Saldo indisponível. Tente de novo.";
  const lamports = Math.round(Number(amountSol) * 1e9);
  const available =
    Math.round(balanceSol * 1e9) - Math.round(ZAP_RESERVE_SOL * 1e9);
  if (lamports > available)
    return `Saldo insuficiente: máximo ${formatSolAmount(maxZapAmountSol(balanceSol))} (reserva de ${ZAP_RESERVE_SOL} SOL para taxas).`;
  return null;
}
/** Amount chips, index-stable: fixed SOL values, the Ajustes default marked
 * ✓. A value above the balance (minus the reserve) is refused at the tap with
 * the available maximum. */
export function amountChoices(selected?: string) {
  return OPEN_AMOUNT_CHOICES.map((amountSol) => ({
    label: check(selected === amountSol, `${amountSol} SOL`),
    amountSol,
  }));
}
/** The spendable balance floored to 2 decimals ("1.75"); undefined when the
 * balance is unknown or nothing is spendable. */
export function spendableSol(balanceSol: number | undefined) {
  if (balanceSol === undefined || !Number.isFinite(balanceSol)) return;
  const lamports =
    Math.round(balanceSol * 1e9) - Math.round(ZAP_RESERVE_SOL * 1e9);
  const cents = Math.floor(lamports / 1e7);
  return cents > 0 ? String(cents / 100) : undefined;
}
/** "Máx X" chip: only when the largest fixed chip no longer fits, and X is
 * not one of the fixed chips. */
export function maxChipSol(balanceSol: number | undefined) {
  const max = spendableSol(balanceSol);
  const largest = Number(OPEN_AMOUNT_CHOICES.at(-1));
  return max !== undefined &&
    Number(max) < largest &&
    !OPEN_AMOUNT_CHOICES.some((chip) => Number(chip) === Number(max))
    ? max
    : undefined;
}
/** "50", "50%", "12,5" → 1–99; anything else undefined. */
export function parseWidthPercent(text: string) {
  const value = text.trim().replace(",", ".").replace(/%$/, "");
  if (!/^\d{1,2}(\.\d{1,2})?$/.test(value)) return undefined;
  const number = Number(value);
  return number >= 1 && number <= 99 ? number : undefined;
}
type WidthPool = Parameters<typeof zapInRange>[0];
const widthFits = (pool: WidthPool, widthPercent: number) => {
  try {
    zapInRange(pool, { strategy: "spot", widthPercent, followRange: false });
    return true;
  } catch {
    return false;
  }
};
/** Widest integer % below the price this pool's bin step allows (the Zap In
 * bin limit): ~13% with bin step 1. 0 when not even 1% fits. */
export function maxWidthPercent(pool: WidthPool) {
  if (widthFits(pool, 99)) return 99;
  let low = 0;
  let high = 99;
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (widthFits(pool, middle)) low = middle;
    else high = middle;
  }
  return low;
}
/** The width chips valid for this pool; the maximum is added when it cuts
 * the set. */
export function widthChoices(max: number) {
  const valid = WIDTH_CHIPS.filter((v) => v <= max);
  return max > 0 &&
    max < WIDTH_CHIPS[WIDTH_CHIPS.length - 1] &&
    !valid.includes(max as never)
    ? [...valid, max]
    : [...valid];
}
const wizardControls = (wizard: string) => [
  button("⬅ Voltar", menuData.back(wizard)),
  button("✖ Cancelar", menuData.cancel(wizard)),
];
const feeText = (pool: Pool) =>
  `${formatNumber(pool.fee, { maximumFractionDigits: 2 })}%`;

/** "📏 Faixa MC $640K – $1.2M (−47%)": the Zap In range this width gives on
 * the pool, in its token's market cap (prices without it); empty when the
 * width does not fit the pool. */
export function openRangeLine(
  pool: Pool,
  widthPercent: number,
  marketCapUsd?: TokenValue,
  abovePercent?: number,
) {
  let range: { minBin: number; maxBin: number };
  try {
    range = zapInRange(pool, {
      strategy: "spot",
      widthPercent,
      followRange: false,
      ...(abovePercent ? { abovePercent } : {}),
    });
  } catch {
    return "";
  }
  // The active bin zapInRange used.
  const active =
    pool.activeId ??
    priceBin(
      pool.price,
      pool.binStep,
      pool.x.decimals,
      pool.y.decimals,
      "down",
    );
  const at = {
    minBin: range.minBin,
    maxBin: range.maxBin,
    activeId: active,
    pool,
  };
  const now = binPrice(active, pool.binStep, pool.x.decimals, pool.y.decimals);
  // How far the range reaches from the price, in the token's price.
  const drop =
    ((tokenPrice(pool, rangeEdges(at).min) ?? NaN) /
      (tokenPrice(pool, now) ?? NaN) -
      1) *
    100;
  return `📏 Faixa ${rangeText(at, marketCapUsd)}${Number.isFinite(drop) ? ` (${formatSignedPercent(drop)})` : ""}`;
}
export type TokenCard = {
  mint: string;
  symbol?: string;
  priceUsd?: number;
  /** Token price in SOL (from its best pool). */
  priceSol?: number;
  marketCap?: number;
};
/** A pasted token: header plus its SOL-quoted DLMM pools as buttons (the
 * pools themselves stay server-side; buttons carry an index). */
export function tokenPoolsScreen(input: {
  token: TokenCard;
  pools: Pool[];
  /** Informational warnings of each pool (same order). */
  warnings?: string[][];
  wizard: string;
}): Screen {
  const { token, wizard } = input;
  const pools = input.pools.slice(0, TOKEN_POOL_LIMIT);
  const price = positive(token.priceUsd)
    ? usdPrice(token.priceUsd)
    : positive(token.priceSol)
      ? `${formatPrice(token.priceSol)} SOL`
      : "—";
  const head = [
    `<b>➕ ${escapeHtml(token.symbol || shortAddress(token.mint))}</b> · <code>${escapeHtml(shortAddress(token.mint))}</code>`,
    quote([
      positive(token.marketCap)
        ? `💎 MC ${compactUsd(token.marketCap)}`
        : `💲 Preço ${price}`,
    ]),
  ];
  if (!pools.length)
    return {
      text: [...head, "Nenhuma pool DLMM em SOL para este token."].join("\n"),
      keyboard: [wizardControls(wizard)],
    };
  return {
    text: [
      ...head,
      "<b>Pools DLMM em SOL</b> (por TVL)",
      ...pools.map((pool, i) =>
        quote([
          `<b>${i + 1}</b> · bin ${pool.binStep} · taxa ${feeText(pool)}`,
          // An unknown figure is "—", never a $0 placeholder.
          [
            `🏦 TVL ${compactUsd(poolTvl(pool))}`,
            `📊 24h ${compactUsd(poolVolume(pool, "24h"))}`,
            projectedText(pool),
          ]
            .filter(Boolean)
            .join(" · "),
          ...(input.warnings?.[i] ?? []).map(escapeHtml),
        ]),
      ),
      "Escolha a pool:",
    ].join("\n"),
    keyboard: [
      ...pools.map((pool, i) => [
        button(
          `${i + 1} · bin ${pool.binStep} · ${feeText(pool)} · ${compactUsd(poolTvl(pool))}`,
          menuData.pickPool(wizard, i),
        ),
      ]),
      wizardControls(wizard),
    ],
  };
}

export type WizardStep = "preset" | "width" | "amount";
/** `glued`: 1 bin under the price at every move; off: the distance the
 * opening's own range has to the price. */
export type OpenFollowTrigger = {
  thresholdPercent: number;
  outMinutes: number;
  glued: boolean;
};
export const DEFAULT_OPEN_FOLLOW: OpenFollowTrigger = {
  thresholdPercent: 5,
  outMinutes: 0,
  glued: false,
};
/** The next chip value after `current` (a value typed elsewhere goes to
 * the first one). */
const nextOf = <T>(values: readonly T[], current: T) =>
  values[(values.indexOf(current) + 1) % values.length];
export const nextOpenFollow = (
  trigger: OpenFollowTrigger,
  field: "followPct" | "followMin" | "followGlue",
): OpenFollowTrigger =>
  field === "followPct"
    ? {
        ...trigger,
        thresholdPercent: nextOf(
          FOLLOW_PERCENT_CHOICES as readonly number[],
          trigger.thresholdPercent,
        ),
      }
    : field === "followMin"
      ? {
          ...trigger,
          outMinutes: nextOf(
            [0, ...FOLLOW_MINUTES_CHOICES] as readonly number[],
            trigger.outMinutes,
          ),
        }
      : { ...trigger, glued: !trigger.glued };
const STEPS: WizardStep[] = ["preset", "width", "amount"];
export type OpenSelection = {
  amountSol?: string;
  widthPercent: number;
  strategy: Strategy;
  follow: boolean;
  /** The follower of this opening (starts from Ajustes; the chips next to
   * the toggle change it for this opening alone). */
  followTrigger?: OpenFollowTrigger;
  /** TP/SL armed with the opening (the Ajustes default). */
  tpsl: boolean;
  /** "Taxas ao sair por cima" armed with the opening: it starts from the
   * Ajustes setting and the toggle changes it for this opening alone. */
  feesAbove?: boolean;
  /** Room above the price, in percent, for this opening alone (headroom.ts);
   * absent: the range stops under the price. */
  abovePercent?: number;
};
/** The review's line of an opening with room above the price. */
export const ROOM_ABOVE_REVIEW =
  "⬆️ Entra só SOL: acima do preço os bins nascem vazios. Depois de uma queda, o ♻️ Reshape espalha o que você comprou até o topo.";
const aboveFits = (
  pool: WidthPool,
  widthPercent: number,
  abovePercent: number,
) => {
  try {
    zapInRange(pool, {
      strategy: "spot",
      widthPercent,
      followRange: false,
      abovePercent,
    });
    return true;
  } catch {
    return false;
  }
};
/** The next choice of "⬆️ Espaço acima": off, then each percent this pool
 * can hold with that width, then off again. */
export const nextAbove = (
  pool: WidthPool,
  widthPercent: number,
  current: number | undefined,
) =>
  HEADROOM_CHOICES.find(
    (percent) =>
      percent > (current ?? 0) && aboveFits(pool, widthPercent, percent),
  );
/** The room above a selection keeps in this pool with that width: the one it
 * has, or the largest choice under it the pool can hold (none when not even
 * the smallest fits), as the width itself is capped (maxWidthPercent). */
export const fittingAbove = (
  pool: WidthPool,
  widthPercent: number,
  current: number | undefined,
) =>
  !current || aboveFits(pool, widthPercent, current)
    ? current || undefined
    : [...HEADROOM_CHOICES]
        .reverse()
        .find(
          (percent) =>
            percent < current && aboveFits(pool, widthPercent, percent),
        );
/** "📊 24h $9K · taxas $90 · prev. 24h 42%" (nothing without activity; an
 * unknown figure is "—", never $0). */
function activityLine(pool: Pool) {
  const volume = poolVolume(pool, "24h"),
    fees = poolFees(pool, "24h");
  const parts = [
    ...(positive(volume) || positive(fees)
      ? [`24h ${compactUsd(volume)} · taxas ${compactUsd(fees)}`]
      : []),
    projectedText(pool),
  ].filter(Boolean);
  return parts.length ? [`📊 ${parts.join(" · ")}`] : [];
}
export function wizardTrail(
  name: string,
  selection: OpenSelection,
  step: WizardStep,
) {
  const at = STEPS.indexOf(step);
  return [
    name,
    ...(at >= 1 ? [MENU_STRATEGY_LABELS[selection.strategy]] : []),
    ...(at >= 2
      ? [
          `${formatNumber(selection.widthPercent)}% abaixo${selection.abovePercent ? ` e ${selection.abovePercent}% acima` : ""}`,
        ]
      : []),
  ].join(" · ");
}
type OpenChoice = {
  strategy: Strategy;
  widthPercent: number;
  amountSol: string;
  abovePercent?: number;
};
const choiceText = (choice: OpenChoice) =>
  `${SHORT_STRATEGY[choice.strategy]} · ${formatNumber(choice.widthPercent)}%${choice.abovePercent ? ` +${choice.abovePercent}%` : ""} · ${choice.amountSol} SOL`;
/** "⚡ Repetir: BA-Spot · 50% · 0.5 SOL". */
export const repeatLabel = (choice: OpenChoice) =>
  `⚡ Repetir: ${choiceText(choice)}`;
/** "⚡ Padrão: BA-Spot · 20% · 2 SOL" (the Ajustes opening defaults). */
export const defaultLabel = (choice: OpenChoice) =>
  `⚡ Padrão: ${choiceText(choice)}`;
const STEP_TITLES: Record<WizardStep, string> = {
  preset: "Preset",
  width: "% abaixo do preço",
  amount: "Quantidade de SOL",
};
/** One guided step of the open wizard (the same message is edited). The
 * amount chips plan the review directly. */
export function wizardScreen(input: {
  step: WizardStep;
  pool: Pool;
  wizard: string;
  selection: OpenSelection;
  balanceSol?: number;
  /** Informational warnings of the chosen pool (preset step). */
  warnings?: string[];
  /** Last opening, for "⚡ Repetir" (preset step), already fitted to this
   * pool. */
  last?: OpenChoice;
  /** The Ajustes defaults with an amount, for "⚡ Padrão" (preset step),
   * fitted to this pool; hidden when it equals "⚡ Repetir". */
  defaults?: OpenChoice;
  /** Widest width this pool allows (maxWidthPercent). */
  maxWidth?: number;
  /** The Ajustes TP/SL default; absent = no chip (or no Jupiter key). */
  tpsl?: TpSlSelection;
  /** The pool token's market cap now (USD), or its price in US$
   * (TokenValue); undefined: prices. */
  marketCapUsd?: TokenValue;
  /** "💸 Taxas ao sair por cima" can be armed with the opening. */
  feesAbove?: boolean;
  /** ⚡ Modo rápido: the amount (and ⚡ Repetir / ⚡ Padrão) sends the
   * opening without the review. */
  fast?: boolean;
}): Screen {
  const { step, pool, wizard, selection } = input;
  const trail = `🪙 ${escapeHtml(wizardTrail(pairName(pool), selection, step))}`;
  const range = openRangeLine(
    pool,
    selection.widthPercent,
    input.marketCapUsd,
    step === "amount" ? selection.abovePercent : undefined,
  );
  const head = (lines: string[] = []) => [
    `<b>➕ ${STEP_TITLES[step]}</b>`,
    quote([trail, ...lines]),
  ];
  if (step === "preset") {
    const shortcuts = [
      ...(input.last
        ? [button(repeatLabel(input.last), menuData.repeat(wizard))]
        : []),
      ...(input.defaults &&
      (!input.last || choiceText(input.defaults) !== choiceText(input.last))
        ? [button(defaultLabel(input.defaults), menuData.useDefault(wizard))]
        : []),
    ];
    return {
      text: [
        ...head([
          positive(tokenValueUsd(input.marketCapUsd))
            ? marketCapLine(pool.price, input.marketCapUsd)
            : pricedInDollars(pool)
              ? `💲 Preço ${usdPrice(pool.price)}`
              : `💲 Preço ${formatPrice(pool.price)} SOL`,
          range,
          `🏦 TVL ${compactUsd(poolTvl(pool))}`,
          ...activityLine(pool),
          `🧱 Bin step ${pool.binStep} · taxa ${feeText(pool)}`,
          ...(input.warnings ?? []).map(escapeHtml),
        ]),
        ...(input.fast && shortcuts.length
          ? [`${FAST_OPEN_LABEL}: o atalho ⚡ já abre a posição, sem revisão.`]
          : []),
        "Escolha o preset:",
      ].join("\n"),
      keyboard: [
        ...shortcuts.map((shortcut) => [shortcut]),
        ...strategyRows(selection.strategy, (s) =>
          menuData.strategy(wizard, s),
        ),
        wizardControls(wizard),
      ],
    };
  }
  if (step === "width") {
    const max = input.maxWidth ?? 99;
    const choices = widthChoices(max);
    return {
      text: [
        ...head([range, max < 99 ? `📏 máx. ${max}% nesta pool` : ""]),
        "Quanto abaixo do preço a faixa vai?",
      ].join("\n"),
      keyboard: [
        ...(choices.length
          ? [
              choices.map((value) =>
                button(
                  check(selection.widthPercent === value, `${value}%`),
                  menuData.width(wizard, value),
                ),
              ),
            ]
          : []),
        [button("✏️ Outro", menuData.widthType(wizard))],
        wizardControls(wizard),
      ],
    };
  }
  const balance =
    input.balanceSol !== undefined && Number.isFinite(input.balanceSol)
      ? `💳 ${formatNumber(input.balanceSol, { maximumFractionDigits: 2 })} · máx. ${spendableSol(input.balanceSol) ?? "0"}`
      : "💳 —";
  const choices = amountChoices(selection.amountSol);
  const max = maxChipSol(input.balanceSol);
  const toggles = [
    button(
      `📈 Acompanhar: ${selection.follow ? "on" : "off"}`,
      menuData.followToggle(wizard),
    ),
    ...(input.tpsl && !selectionEmpty(input.tpsl)
      ? [
          button(
            check(
              selection.tpsl,
              `🎯 TP/SL: ${input.tpsl.takeProfitPercent !== undefined ? `+${formatNumber(input.tpsl.takeProfitPercent)}` : "—"}/${input.tpsl.stopLossPercent !== undefined ? `−${formatNumber(input.tpsl.stopLossPercent)}` : "—"}${input.tpsl.trailing ? " · trailing" : ""}`,
            ),
            menuData.tpslToggle(wizard),
          ),
        ]
      : []),
  ];
  return {
    text: [
      ...head([range, balance]),
      input.fast
        ? `Quanto SOL? ${FAST_OPEN_LABEL}: o valor já abre a posição, sem revisão.`
        : "Quanto SOL? O valor já abre a revisão.",
    ].join("\n"),
    keyboard: [
      choices.map((choice, i) =>
        button(choice.label, menuData.amount(wizard, i)),
      ),
      [
        ...(max ? [button(`Máx ${max}`, menuData.amountMax(wizard))] : []),
        button("✏️ Outro", menuData.amountType(wizard)),
      ],
      toggles,
      // The follower of this opening: each tap takes the next choice; the
      // review says what it does in this pool, in bins.
      ...(selection.follow
        ? [
            ((follow) => [
              button(
                `📏 alta ${percentText(follow.thresholdPercent)}`,
                menuData.followPct(wizard),
              ),
              button(
                `⏱ ${follow.outMinutes ? `${follow.outMinutes} min fora` : "tempo off"}`,
                menuData.followMin(wizard),
              ),
              button(
                `📎 colada: ${follow.glued ? "on" : "off"}`,
                menuData.followGlue(wizard),
              ),
            ])(selection.followTrigger ?? DEFAULT_OPEN_FOLLOW),
          ]
        : []),
      [
        button(
          `⬆️ Espaço acima: ${selection.abovePercent ? `+${selection.abovePercent}%` : "off"}`,
          menuData.aboveNext(wizard),
        ),
      ],
      ...(input.feesAbove
        ? [
            [
              button(
                `💸 Taxas ao sair por cima: ${selection.feesAbove ? "on" : "off"}`,
                menuData.feesToggle(wizard),
              ),
            ],
          ]
        : []),
      wizardControls(wizard),
    ],
  };
}
