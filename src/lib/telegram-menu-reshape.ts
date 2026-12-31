import type { TokenValue } from "./market-cap-scale";
import { formatNumber } from "./display-format";
import {
  escapeHtml,
  formatSolAmount,
  pairName,
  positionTrack,
  quote,
  rangeStatus,
  rangeText,
} from "./telegram-format";
import { dualAmountText } from "./telegram-dual";
import { worldOf } from "./portfolio-world";
import { usdText } from "./portfolio-usd-totals";
import { STRATEGY_CHOICES } from "./telegram-prefs";
import type { InlineButton } from "./telegram-api";
import type { Position, Strategy } from "./types";
import { MENU_STRATEGY_LABELS, menuData } from "./telegram-menu-codec";
import { button, check, menuButton, pairs } from "./telegram-menu-common";
import type { Screen } from "./telegram-menu";
import { amountChoices, maxChipSol, spendableSol } from "./telegram-menu-open";
import { sendsOf } from "./telegram-menu-position";
import { FAST_ACTIONS_LINE } from "./telegram-menu-prefs-chips";

/** Way back from a position action (review, error). */
export const positionBack = (ref: string): InlineButton[][] => [
  [button("⬅ Posição", menuData.position(ref)), menuButton()],
];
export const menuOnly = (): InlineButton[][] => [[menuButton()]];

export const strategyRows = (
  selected: Strategy,
  data: (strategy: Strategy) => string,
) =>
  pairs(
    STRATEGY_CHOICES.map((s) =>
      button(check(s === selected, MENU_STRATEGY_LABELS[s]), data(s)),
    ),
  );
/** "💰 Na posição: 1.2M ALFA + 12.4 SOL": what the position holds now, each
 * side it has (the range's shape moves exactly this, nothing from the
 * wallet). One token only says so. */
export function holdsLine(position: Position) {
  const sides = [
    [position.amountX, position.pool.x.symbol],
    [position.amountY, position.pool.y.symbol],
  ].flatMap(([amount, symbol]) => {
    const text = dualAmountText(amount);
    return text === "0"
      ? []
      : [`${text} ${escapeHtml(symbol.replace(/[\s\p{Cc}]+/gu, " ").trim())}`];
  });
  return sides.length
    ? `💰 Na posição: ${sides.join(" + ")}${sides.length === 1 ? " (só um lado)" : ""}`
    : "💰 Na posição: nada (vazia)";
}
export function reshapeScreen(input: {
  position: Position;
  ref: string;
  marketCapUsd?: TokenValue;
  /** ⚡ Modo rápido on: the strategy sends without a review. */
  fast?: boolean;
}) {
  const { position, ref } = input;
  const current = position.strategy ?? "bidask-spot";
  const sends = sendsOf(input.fast);
  return {
    text: [
      `<b>♻️ Reshape</b> · ${escapeHtml(pairName(position.pool))}`,
      quote([
        `📏 Mesma faixa · ${rangeText(position, input.marketCapUsd)}`,
        // Where the price is in it and what there is to spread: the shape
        // picked moves exactly this.
        `📍 Preço ${positionTrack(position, input.marketCapUsd)} · ${rangeStatus(position)}`,
        holdsLine(position),
        `🧩 Atual ${MENU_STRATEGY_LABELS[current]}`,
        ...(input.fast ? [FAST_ACTIONS_LINE] : []),
      ]),
      "Escolha a estratégia:",
    ].join("\n"),
    keyboard: [
      ...strategyRows(current, (s) => sends(menuData.reshapeGo(ref, s))),
      [button("⬅ Posição", menuData.position(ref)), menuButton()],
    ],
  } satisfies Screen;
}
/** The dollar world's add chips (US$, index-stable like `amountChoices`). */
export const USD_ADD_CHOICES = ["5", "10", "25", "50"] as const;
export function usdAddChoices(selected?: string) {
  return USD_ADD_CHOICES.map((amountUsd) => ({
    label: check(selected === amountUsd, `$${amountUsd}`),
    amountUsd,
  }));
}
/** The USDC balance floored to cents ("12.34"); undefined when unknown or
 * under one cent. */
export function spendableUsd(balanceUsd: number | undefined) {
  if (balanceUsd === undefined || !Number.isFinite(balanceUsd)) return;
  const cents = Math.floor(Math.round(balanceUsd * 1e6) / 1e4);
  return cents > 0 ? String(cents / 100) : undefined;
}
/** "Máx" chip of a dollar add: the USDC balance, unless a fixed chip says
 * the same. */
export function maxChipUsd(balanceUsd: number | undefined) {
  const max = spendableUsd(balanceUsd);
  return max !== undefined &&
    !USD_ADD_CHOICES.some((chip) => Number(chip) === Number(max))
    ? max
    : undefined;
}
/** "➕ Adicionar": the distribution (starting from the one on record for
 * the position) and the SOL amount of a deposit into its range. The amount
 * opens the review; nothing is planned or signed here. In the dollar world
 * (`dollar`) the amount is US$ (USDC, below the price), never sent from a
 * ⚡ tap. */
export function addScreen(input: {
  position: Position;
  ref: string;
  strategy: Strategy;
  /** No distribution on record for the position: `strategy` is a default. */
  strategyUnknown?: boolean;
  balanceSol?: number;
  /** Dollar world: the wallet's USDC (undefined while unknown). */
  balanceUsdc?: number;
  /** The position belongs to the dollar world: US$ chips and texts. */
  dollar?: boolean;
  marketCapUsd?: TokenValue;
  /** Automations on this position now ("📈 Acompanhar", "🎯 TP/SL"). */
  automations?: string[];
  /** Why SOL cannot be added to this position now (no amount chips). */
  blocked?: string;
  /** ⚡ Modo rápido on: the amount chips send without a review (a typed
   * amount, "✏️ Outro", still shows it). Never in the dollar world. */
  fast?: boolean;
}): Screen {
  const { position, ref } = input;
  const dollar = !!input.dollar;
  const sends = sendsOf(dollar ? false : input.fast);
  const balance = dollar
    ? `💳 ${
        input.balanceUsdc !== undefined && Number.isFinite(input.balanceUsdc)
          ? `${usdText(input.balanceUsdc)} em USDC`
          : "—"
      }${
        input.balanceSol !== undefined && Number.isFinite(input.balanceSol)
          ? ` · ${formatNumber(input.balanceSol, { maximumFractionDigits: 4 })} SOL (reserva de 0.05 SOL para taxas)`
          : ""
      }`
    : input.balanceSol !== undefined && Number.isFinite(input.balanceSol)
      ? `💳 ${formatNumber(input.balanceSol, { maximumFractionDigits: 2 })} · máx. ${spendableSol(input.balanceSol) ?? "0"}`
      : "💳 —";
  const max = dollar
    ? maxChipUsd(input.balanceUsdc)
    : maxChipSol(input.balanceSol);
  const shownUsd = dollar
    ? usdAddChoices().flatMap((choice, i) =>
        input.balanceUsdc === undefined ||
        !Number.isFinite(input.balanceUsdc) ||
        Number(choice.amountUsd) <= input.balanceUsdc
          ? [button(choice.label, sends(menuData.addAmount(ref, i)))]
          : [],
      )
    : [];
  return {
    text: [
      `<b>➕ Adicionar</b> · ${escapeHtml(pairName(position.pool))}`,
      quote([
        `📏 Mesma faixa · ${rangeText(position, input.marketCapUsd)}`,
        `💰 Na posição ${worldOf(position) === "USDC" ? usdText(position.valueUsd) : formatSolAmount(position.valueSol)}`,
        `🧩 ${MENU_STRATEGY_LABELS[input.strategy]}${input.strategyUnknown ? " (padrão: a distribuição desta posição não está registrada)" : ""}`,
        balance,
        ...(input.automations?.length
          ? [
              `⏸ ${input.automations.join(" e ")}: ${input.automations.length > 1 ? "pausam" : "pausa"} durante o depósito e ${input.automations.length > 1 ? "voltam" : "volta"} ao concluir.`,
            ]
          : []),
        ...(input.blocked ? [`⛔ ${escapeHtml(input.blocked)}`] : []),
        ...(input.fast && !input.blocked && !dollar ? [FAST_ACTIONS_LINE] : []),
      ]),
      input.blocked
        ? `Não dá para adicionar ${dollar ? "USDC" : "SOL"} agora.`
        : dollar
          ? "Escolha a distribuição e quanto em USD (USDC, entra abaixo do preço). O valor já abre a revisão."
          : "Escolha a distribuição e quanto SOL. O valor já abre a revisão.",
    ].join("\n"),
    keyboard: [
      ...(input.blocked
        ? []
        : [
            ...strategyRows(input.strategy, (s) =>
              menuData.addStrategy(ref, s),
            ),
            dollar
              ? shownUsd
              : amountChoices().map((choice, i) =>
                  button(choice.label, sends(menuData.addAmount(ref, i))),
                ),
            [
              ...(max
                ? [
                    button(
                      dollar ? `Máx $${max}` : `Máx ${max}`,
                      sends(menuData.addMax(ref)),
                    ),
                  ]
                : []),
              button("✏️ Outro", menuData.addType(ref)),
            ],
          ].filter((row) => row.length > 0)),
      [button("⬅ Posição", menuData.position(ref)), menuButton()],
    ],
  } satisfies Screen;
}
