import { formatNumber } from "./display-format";
import {
  BIN_ARRAY_RENT_LAMPORTS,
  LIMIT_SALE_DEFAULT_TARGET,
  LIMIT_SALE_SHARES,
  ladderPremiums,
  ladderProceedsAtomic,
  limitOrderIntentOf,
  limitSaleLadder,
  type LimitSaleSide,
} from "./limit-sale";
import { escapeHtml, formatSolAmount, quote } from "./telegram-format-basics";
import type { Review } from "./telegram-format-results";
import { menuData } from "./telegram-menu-codec";
import { button, check, clip, menuButton, pairs } from "./telegram-menu-common";
import type { Screen } from "./telegram-menu";
import type { Operation } from "./types";

/** "📈 Venda na rede" on Telegram (limit-sale.ts): the wallet's tokens, one
 * token's screen (its pool, target and part chips, the ladder it would
 * place), the reviews of a sale and of a redemption, and "📋 Minhas
 * ordens". Pure.
 *
 * The token screen's "👀 Revisar venda" plans (⏳ Preparando first, no
 * button under the thumb), and its review's "✅ Executar" is the generic
 * one of every review. */

export const LIMIT_TITLE = "📈 Venda na rede";
export const LIMIT_EXPLAIN =
  "Vende um token da carteira com uma ordem limite da própria pool, em faixas acima do preço: cada faixa vende quando o preço sobe até ela e fica vendida, mesmo se o preço voltar. A ordem ainda ganha parte da taxa da pool. O que vender fica na ordem até você resgatar.";
export const LIMIT_UNAVAILABLE =
  "A venda na rede não está disponível neste bot.";

/** "1,234.5" for a token amount (UI units). */
export function tokenAmountText(value: number) {
  if (!Number.isFinite(value)) return "—";
  return value >= 1
    ? formatNumber(value, { maximumFractionDigits: 2 })
    : formatNumber(value, { maximumSignificantDigits: 3 });
}
const atomicText = (atomic: string, decimals: number) =>
  tokenAmountText(Number(atomic) / 10 ** decimals);
const percentText = (value: number) =>
  `+${formatNumber(value, { maximumFractionDigits: value < 10 ? 1 : 0 })}%`;
const referenceText = (value: number, symbol: string) =>
  symbol === "SOL"
    ? formatSolAmount(value)
    : `${tokenAmountText(value)} ${escapeHtml(symbol)}`;

export type LimitTokenRow = {
  mint: string;
  symbol: string;
  amount: number;
  /** SOL value, when priced. */
  valueSol?: number;
};
/** The wallet's tokens it may sell (biggest value first). */
export function limitTokensScreen(rows: LimitTokenRow[]): Screen {
  const sorted = [...rows].sort(
    (a, b) => (b.valueSol ?? -1) - (a.valueSol ?? -1),
  );
  return {
    text: [
      `<b>${LIMIT_TITLE}</b>`,
      quote([
        escapeHtml(LIMIT_EXPLAIN),
        ...(sorted.length
          ? ["Escolha o token:"]
          : [
              "Nenhum token para vender na carteira (SOL, USDC, USDT e tokens Token-2022 ficam de fora).",
            ]),
      ]),
    ].join("\n"),
    keyboard: [
      ...pairs(
        sorted
          .slice(0, 12)
          .map((row) =>
            button(
              clip(
                `${row.symbol}${row.valueSol !== undefined ? ` · ${formatSolAmount(row.valueSol, 3)}` : ""}`,
                28,
              ),
              menuData.limitToken(row.mint),
            ),
          ),
      ),
      [button("📋 Minhas ordens", menuData.limitOrders())],
      [button("⬅ Ações", menuData.actions()), menuButton()],
    ],
  };
}

export type LimitTokenView = {
  mint: string;
  pool: {
    pair: string;
    side: LimitSaleSide;
    tokenSymbol: string;
    tokenDecimals: number;
    referenceSymbol: string;
    referenceDecimals: number;
    binStep: number;
  };
  balanceAtomic: string;
  activeId: number;
  targets: number[];
  /** Targets left out: they would pass through a part of the pool (a bin
   * array) that does not exist, never created (its rent never comes back). */
  withoutNewArrays?: number[];
  refusal?: string;
};
/** One token's screen: the ladder `target` and `share` would place now. */
export function limitTokenScreen(
  view: LimitTokenView,
  chosen: { target?: number; share?: number } = {},
): Screen {
  const { pool } = view;
  const target =
    chosen.target !== undefined && view.targets.includes(chosen.target)
      ? chosen.target
      : view.targets.includes(LIMIT_SALE_DEFAULT_TARGET)
        ? LIMIT_SALE_DEFAULT_TARGET
        : view.targets[0];
  const share =
    chosen.share !== undefined &&
    (LIMIT_SALE_SHARES as readonly number[]).includes(chosen.share)
      ? chosen.share
      : 100;
  const balance = BigInt(view.balanceAtomic);
  const amount = (balance * BigInt(share)) / 100n;
  const lines = [
    `🏊 Pool ${escapeHtml(pool.pair)} · passo ${pool.binStep}`,
    `💰 Saldo ${atomicText(view.balanceAtomic, pool.tokenDecimals)} ${escapeHtml(pool.tokenSymbol)}`,
  ];
  let ladderOk = false;
  const left = view.withoutNewArrays ?? [];
  if (target === undefined)
    lines.push(
      left.length
        ? "⚠️ Toda escada daqui passaria por uma parte da pool que ainda não existe: venda na rede indisponível agora."
        : "⚠️ O passo desta pool é pequeno demais para uma escada: venda na rede indisponível aqui.",
    );
  else if (amount <= 0n) lines.push("⚠️ Nada para vender.");
  else
    try {
      const bins = limitSaleLadder({
        activeId: view.activeId,
        binStep: pool.binStep,
        side: pool.side,
        targetPercent: target,
        amountAtomic: amount,
      });
      const place = {
        bins,
        activeId: view.activeId,
        binStep: pool.binStep,
        side: pool.side,
      };
      const premiums = ladderPremiums(place);
      const proceeds =
        ladderProceedsAtomic(place) / 10 ** pool.referenceDecimals;
      lines.push(
        `🎯 Alvo ${percentText(target)} · vende ${share}% (${atomicText(amount.toString(), pool.tokenDecimals)})`,
        `🪜 ${bins.length} faixas de ${percentText(premiums.first)} a ${percentText(premiums.last)} · média ${percentText(premiums.average)}`,
        `💸 Se tudo vender: ~${referenceText(proceeds, pool.referenceSymbol)} + parte da taxa da pool`,
      );
      ladderOk = true;
    } catch (error) {
      lines.push(
        `⚠️ ${escapeHtml(error instanceof Error ? error.message : String(error))}`,
      );
    }
  if (left.length)
    lines.push(
      `🚫 ${left.map(percentText).join(", ")} ${left.length === 1 ? "fica" : "ficam"} de fora: ${left.length === 1 ? "passaria" : "passariam"} por uma parte da pool que ainda não existe, e criá-la custa ~${lamportsSol(BIN_ARRAY_RENT_LAMPORTS)} que não voltam.`,
    );
  if (view.refusal) lines.push(`🔒 ${escapeHtml(view.refusal)}`);
  const can = ladderOk && !view.refusal && target !== undefined;
  return {
    text: [
      `<b>${LIMIT_TITLE} · ${escapeHtml(pool.tokenSymbol)}</b>`,
      quote(lines),
    ].join("\n"),
    keyboard: [
      // The chips first: "👀 Revisar venda" is never where the token's
      // button was (it plans, with ⏳ Preparando in between anyway).
      view.targets.map((t) =>
        button(
          check(t === target, percentText(t)),
          menuData.limitToken(view.mint, t, share),
        ),
      ),
      LIMIT_SALE_SHARES.map((s) =>
        button(
          check(s === share, `${s}% do saldo`),
          menuData.limitToken(
            view.mint,
            target ?? LIMIT_SALE_DEFAULT_TARGET,
            s,
          ),
        ),
      ),
      ...(can
        ? [
            [
              button(
                "👀 Revisar venda",
                menuData.limitPlan(view.mint, target!, share),
              ),
            ],
          ]
        : []),
      [
        button("⬅ Tokens", menuData.limitTokens()),
        button("📋 Minhas ordens", menuData.limitOrders()),
      ],
    ],
  };
}
/** The token screen could not be drawn (no pool with limit orders, a read
 * that failed). `html`: the reason, already escaped (bot.failure). */
export function limitProblemScreen(html: string): Screen {
  return {
    text: [`<b>${LIMIT_TITLE}</b>`, quote([`❌ ${html}`])].join("\n"),
    keyboard: [
      [
        button("⬅ Tokens", menuData.limitTokens()),
        button("📋 Minhas ordens", menuData.limitOrders()),
      ],
    ],
  };
}

type Described = {
  pair: string;
  tokenSymbol: string;
  tokenDecimals: number;
  referenceSymbol: string;
  referenceDecimals: number;
};
function describedOf(op: Operation): Described | undefined {
  try {
    const value = JSON.parse(String(op.details.limitSale)) as Described;
    return typeof value?.pair === "string" &&
      typeof value.tokenSymbol === "string" &&
      Number.isInteger(value.tokenDecimals) &&
      Number.isInteger(value.referenceDecimals)
      ? value
      : undefined;
  } catch {
    return undefined;
  }
}
const lamportsSol = (value: unknown) => formatSolAmount(Number(value) / 1e9, 5);
/** The review of a planned sale or redemption (plain text lines: the
 * review card escapes them). */
export function limitReview(op: Operation): Review {
  const intent = limitOrderIntentOf(op.input.limitOrder);
  const described = describedOf(op);
  const fee = `⛽ Taxa de prioridade: ${formatSolAmount(op.input.priorityFeeLamports / 1e9, 6)}`;
  if (!intent || !described)
    return { title: "Venda na rede", emoji: "📈", lines: [op.summary, fee] };
  const reference = (atomic: number) =>
    described.referenceSymbol === "SOL"
      ? formatSolAmount(atomic / 10 ** described.referenceDecimals)
      : `${tokenAmountText(atomic / 10 ** described.referenceDecimals)} ${described.referenceSymbol}`;
  if (intent.kind === "redeem") {
    const back = (value: unknown) => tokenAmountText(Number(value) || 0);
    return {
      title: "Resgatar venda na rede",
      emoji: "↩",
      pair: described.pair,
      lines: [
        `📥 Volta para a carteira: ${back(op.details.limitWithdrawToken)} ${described.tokenSymbol} (não vendido) + ${
          described.referenceSymbol === "SOL"
            ? formatSolAmount(Number(op.details.limitWithdrawReference) || 0)
            : `${back(op.details.limitWithdrawReference)} ${described.referenceSymbol}`
        } (vendido e taxa)`,
        `🏦 A ordem fecha e o aluguel volta: ${lamportsSol(op.details.limitOrderRentLamports)}`,
        fee,
      ],
    };
  }
  const premiums = ladderPremiums(intent);
  return {
    title: "Venda na rede",
    emoji: "📈",
    pair: described.pair,
    lines: [
      `🪙 Vende ${atomicText(intent.amountAtomic, described.tokenDecimals)} ${described.tokenSymbol}, alvo ${percentText(intent.targetPercent)}`,
      `🪜 ${intent.bins.length} faixas de ${percentText(premiums.first)} a ${percentText(premiums.last)} · média ${percentText(premiums.average)}`,
      `💸 Se tudo vender: ~${reference(Number(op.details.limitProceedsAtomic) || 0)} + parte da taxa da pool`,
      "🔁 Cada faixa vende quando o preço passa por ela e fica vendida, mesmo se o preço voltar. Nunca vende abaixo da faixa.",
      "📥 O que vender fica na ordem: resgate em 📋 Minhas ordens.",
      `🏦 Aluguel da ordem: ${lamportsSol(op.details.limitOrderRentLamports)} (volta no resgate)`,
      fee,
    ],
  };
}

export type LimitOrderRow = {
  order: string;
  pair: string;
  tokenSymbol: string;
  referenceSymbol: string;
  placed: number;
  sold: number;
  withdrawToken: number;
  withdrawReference: number;
  /** Its pool could not be read now. */
  unreadable?: true;
};
/** "📋 Minhas ordens": each order, how much sold, what a redemption takes
 * back, and its "↩ Resgatar". */
export function limitOrdersScreen(rows: LimitOrderRow[]): Screen {
  const lines = rows.length
    ? rows.slice(0, 10).map((row) => {
        if (row.unreadable)
          return `• ${escapeHtml(row.pair)}: não deu para ler esta ordem agora (🔄 Atualizar)`;
        const soldPercent = row.placed > 0 ? (row.sold / row.placed) * 100 : 0;
        return `• ${escapeHtml(row.pair)}: vendeu ${formatNumber(soldPercent, { maximumFractionDigits: 0 })}% de ${tokenAmountText(row.placed)} ${escapeHtml(row.tokenSymbol)} · resgate: ${tokenAmountText(row.withdrawToken)} ${escapeHtml(row.tokenSymbol)} + ${referenceText(row.withdrawReference, row.referenceSymbol)}`;
      })
    : ["Nenhuma ordem aberta."];
  return {
    text: [`<b>📋 Minhas ordens</b>`, quote(lines)].join("\n"),
    keyboard: [
      ...pairs(
        rows
          .slice(0, 10)
          .map((row) =>
            button(
              clip(`↩ Resgatar ${row.tokenSymbol}`, 24),
              menuData.limitRedeem(row.order),
            ),
          ),
      ),
      [
        button(LIMIT_TITLE, menuData.limitTokens()),
        button("🔄 Atualizar", menuData.limitOrders()),
      ],
      [button("⬅ Ações", menuData.actions()), menuButton()],
    ],
  };
}
