import { countOf } from "./plural";
import Decimal from "decimal.js";
import {
  autoGridTransitWarning,
  gridName,
  type AutoGridState,
} from "./auto-grid-policy";
import { rebalanceNowMaxDriftBins } from "./rebalance-now";
import { saleLadderReach } from "./sale-ladder";
import { saleOutputOf } from "./sale-output";
import { fmtUsdProse } from "./quote";
import type { ExitPreview, RangeFollowRule } from "./types";

export type ExitSellActor = "manual_panel" | "manual_bot";
/** The price-impact limit of the sale, bps (the manual Zap Out's 3%). */
export const EXIT_SELL_IMPACT_BPS = 300;
/** The preview is quoted with the widest limit, so it refuses only when there
 * is no route at all (the sale itself widens its tolerance step by step). */
export const EXIT_SELL_PREVIEW_IMPACT_BPS = 9900;
/** The confirm quotes again before the rule ends and refuses when the token's
 * SOL value fell more than this share below the one the owner was shown. */
export const EXIT_SELL_QUOTE_WORSE_PERCENT = 5;
/** The last step of the sale ladder keeps trying for about this long
 * (protective-sale.ts: 1 min at the normal pace, then 10 at a slow one). */
export const EXIT_SELL_LAST_STEP_MINUTES = 11;
export const EXIT_SELL_PREVIEW_MAX_AGE_MS = 10 * 60_000;
export const EXIT_SELL_MAX_DRIFT_PERCENT = 1;
/** How long a confirm waits for the Zap Out to settle before it answers
 * "ainda em andamento" (the owner follows it in Operações). */
export const EXIT_SELL_WAIT_MS = 120_000;
export const EXIT_SELL_NOT_GRID =
  "Esta posição não tem Auto Grid: use o Zap Out normal.";
export const EXIT_SELL_NO_PREVIEW =
  "Não há uma prévia recente deste fechamento. Abra a prévia de novo antes de confirmar.";

export type ExitSellPreview = {
  quote?: "USDC";
  /** Single-use confirm token (10 minutes at most). */
  token: string;
  name: "Auto Grid";
  symbolX: string;
  position: string;
  pool: string;
  activeBin: number;
  binStep: number;
  /** SOL of the pool side (with its SOL fees), as SOL straight to the wallet. */
  solFromPool: string;
  /** Pending fees (SOL value), when the position read knows them. */
  pendingFeesSol?: number;
  /** The grid's token the position holds (units, fees included). */
  tokenAmount: string;
  /** What the sale of that token is worth in SOL (0 when it is not sold). */
  tokenSolValue: string;
  /** The token is sold; false only when the quote did not allow it (the
   * preview refuses then). */
  tokenSold: boolean;
  /** Another live Auto Grid of the wallet holds the same token: this
   * position's part is sold all the same (the Zap Out sells what its own
   * withdrawal received), and the token stays on the 🔒 list for that one,
   * so the wallet sweep never sells what that one has in the wallet. */
  lockedByOther: boolean;
  /** Net of the estimated network fees. */
  expectedOutputSol: string;
  minimumOutputSol: string;
  estimatedNetworkFeeSol: string;
  priceImpactPercent?: number;
  /** The first step of the sale: the owner's tolerance (bps). */
  slippageBps: number;
  /** Other tokens of the position (rewards) the Zap Out cannot sell. */
  otherBlocked: number;
  /** A rebalance in blocks left in the middle: what its blocks handed to the
   * wallet stays there, not sold (autoGridTransitWarning). */
  episodeTransit?: string;
  builtAt: string;
};

const comma = (value: string | number) => String(value);
const num = (value: string | undefined) => new Decimal(value || "0");
const sig = (value: Decimal.Value, digits = 6) =>
  new Decimal(value).toSignificantDigits(digits).toFixed();
const sol = (value: Decimal.Value) =>
  `${new Decimal(value).toDecimalPlaces(5, Decimal.ROUND_DOWN).toFixed()} SOL`;
/** An amount of the sale's output unit: SOL as ever, or US$ (dollar world). */
/** An amount of the sale's output, as the preview's prose writes it. */
const output = (p: Pick<ExitSellPreview, "quote">, value: Decimal.Value) =>
  p.quote === "USDC" ? fmtUsdProse(Number(value)) : comma(sol(value));
const outName = (p: Pick<ExitSellPreview, "quote">) =>
  saleOutputOf(p.quote).name;
const pct = (part: Decimal, whole: Decimal) =>
  whole.gt(0) ? part.div(whole).mul(100).toDecimalPlaces(1).toNumber() : 0;

/** The preview the owner is shown, from the Zap Out's own preview (what the
 * position holds and what the quotes say) and the lock state. Pure. */
export function exitSellPreviewOf(input: {
  token: string;
  grid: AutoGridState;
  /** "x": a SOL-TOKEN grid (its episode's funds are mirrored). */
  solSide?: "x";
  mintX: string;
  symbolX: string;
  found: { activeId?: number; binStep?: number; feesSol?: number };
  position: string;
  exit: ExitPreview;
  lockedByOther: boolean;
  slippageBps: number;
  builtAt?: string;
}): ExitSellPreview {
  const { exit } = input;
  const out = saleOutputOf(exit.quote);
  const row = exit.tokens.find((token) => token.mint === input.mintX);
  const native = exit.tokens
    .filter((token) => token.mint === out.mint)
    .reduce(
      (sum, token) => sum.plus(num(token.expectedOutputSol)),
      new Decimal(0),
    );
  const sold = !!row && row.status === "ready";
  return {
    ...(exit.quote === "USDC" ? { quote: "USDC" as const } : {}),
    token: input.token,
    name: gridName(input.grid),
    symbolX: input.symbolX,
    position: input.position,
    pool: exit.pool,
    activeBin: input.found.activeId ?? 0,
    binStep: input.found.binStep ?? 0,
    solFromPool: native.toFixed(),
    ...(input.found.feesSol !== undefined
      ? { pendingFeesSol: input.found.feesSol }
      : {}),
    tokenAmount: row
      ? sig(num(row.amountAtomic).div(new Decimal(10).pow(row.decimals)))
      : "0",
    tokenSolValue: sold ? num(row!.expectedOutputSol).toFixed() : "0",
    tokenSold: sold,
    lockedByOther: input.lockedByOther,
    expectedOutputSol: exit.expectedOutputSol,
    minimumOutputSol: exit.minimumOutputSol,
    estimatedNetworkFeeSol: exit.estimatedNetworkFeeSol,
    ...(row?.priceImpactPercent !== undefined
      ? { priceImpactPercent: row.priceImpactPercent }
      : {}),
    slippageBps: input.slippageBps,
    otherBlocked: exit.tokens.filter(
      (token) => token.mint !== input.mintX && token.status === "blocked",
    ).length,
    ...(() => {
      const transit = autoGridTransitWarning(
        {
          ...(exit.quote === "USDC" ? { quote: "USDC" as const } : {}),
          solSide: input.solSide,
          grid: input.grid,
        },
        "sell",
        input.symbolX,
      );
      return transit ? { episodeTransit: transit } : {};
    })(),
    builtAt: input.builtAt ?? new Date().toISOString(),
  };
}

/** The three things that happen, in order (pt-BR). */
export function exitSellSteps(p: ExitSellPreview): string[] {
  return [
    `O ${p.name} desta posição é encerrado: a regra sai e nada é reaberto sozinho.`,
    "A pool é fechada: a liquidez e as taxas saem da posição.",
    p.tokenSold
      ? `O ${p.symbolX} é vendido por ${outName(p)} (Zap Out pela Jupiter). É uma saída: a venda começa com a sua tolerância de ${comma((p.slippageBps / 100).toFixed(2))}% e vai aumentando a tolerância de preço até vender (${saleLadderReach(undefined, p.slippageBps)}); no último degrau tenta por cerca de ${EXIT_SELL_LAST_STEP_MINUTES} min e aceita qualquer preço.`
      : `O ${p.symbolX} NÃO é vendido: só o ${outName(p)} e as taxas em ${outName(p)} voltam como ${outName(p)}.`,
  ];
}

/** The note when another live Auto Grid holds the same token, or "". */
export const exitSellLockedWarning = (p: ExitSellPreview) =>
  p.lockedByOther
    ? `Outro Auto Grid ativo usa o mesmo token (${p.symbolX}): só o ${p.symbolX} desta posição é vendido. O que o outro tem fica com ele, e o ${p.symbolX} continua na lista 🔒 Não vender por causa dele.`
    : "";

/** The numbers and limits of the preview (pt-BR, plain lines), after the
 * steps and the note: the panel's dialog and the bot's review card show
 * the same ones. */
export function exitSellDetailLines(
  p: ExitSellPreview,
  /** The panel's hidden-values mode: percentages only, no amounts. */
  options: { hideAmounts?: boolean } = {},
): string[] {
  const total = num(p.expectedOutputSol);
  const tokenValue = num(p.tokenSolValue);
  const impact =
    p.priceImpactPercent !== undefined
      ? ` Impacto de preço estimado da venda: ${comma(new Decimal(p.priceImpactPercent).toDecimalPlaces(2).toFixed())}%.`
      : "";
  const truth =
    "O valor é a estimativa da cotação de agora, não uma garantia: não há preço mínimo, e a venda pode render menos (em pool rasa, bem menos) do que o mostrado.";
  return [
    ...(options.hideAmounts
      ? [
          `Do que volta em ${outName(p)}, ${comma(pct(tokenValue, total))}% vem da venda do ${p.symbolX}.${impact}`,
        ]
      : [
          p.quote === "USDC"
            ? `Volta em USDC: ≈ ${output(p, total)}, ao preço de agora (as taxas de rede, ≈ ${comma(sol(num(p.estimatedNetworkFeeSol)))}, são pagas à parte, em SOL).`
            : `Volta em SOL: ≈ ${comma(sol(total))} (já sem taxas de rede ≈ ${comma(sol(num(p.estimatedNetworkFeeSol)))}), ao preço de agora.`,
          `${p.symbolX} na posição: ${comma(p.tokenAmount)}${p.tokenSold ? `, vale ≈ ${output(p, tokenValue)} na venda` : ", não vendido"}. ${outName(p)} da pool: ${output(p, num(p.solFromPool))}${
            p.pendingFeesSol !== undefined && p.quote !== "USDC"
              ? `; taxas pendentes ≈ ${comma(sol(new Decimal(p.pendingFeesSol)))}`
              : ""
          }.${impact}`,
        ]),
    truth,
    ...(p.otherBlocked
      ? [
          `${countOf(p.otherBlocked, "outro token", "outros tokens")} da posição (recompensas) sem cotação agora: ${p.otherBlocked === 1 ? "fica" : "ficam"} na carteira.`,
        ]
      : []),
    `Cada tentativa de venda usa uma cotação nova. Antes de encerrar a regra o motor cota de novo e recusa se não houver rota ou se o valor do token caiu mais de ${EXIT_SELL_QUOTE_WORSE_PERCENT}% desde esta prévia. Se algo falhar depois de a regra terminar, a posição fica aberta SEM regra; nada é reaberto automaticamente e o aviso diz isso.`,
  ];
}

/** The bot's review of "Fechar e vender": what ends, what is sold and how,
 * what comes back and what stays if it fails. The panel's dialog keeps the
 * whole explanation (`exitSellPreviewLines`). */
export function exitSellReviewLines(p: ExitSellPreview): string[] {
  const total = num(p.expectedOutputSol);
  const warning = exitSellLockedWarning(p);
  return [
    `⏹ Encerra o ${p.name} e fecha a pool: nada é reaberto sozinho.`,
    ...(p.episodeTransit ? [`⚠️ ${p.episodeTransit}`] : []),
    ...(p.tokenSold
      ? [
          `💱 Vende o ${p.symbolX}: começa em ${comma((p.slippageBps / 100).toFixed(2))}% e aumenta até vender (${saleLadderReach(undefined, p.slippageBps)}).`,
        ]
      : [`O ${p.symbolX} NÃO é vendido.`]),
    ...(warning ? [`🔒 ${warning}`] : []),
    `💰 Volta ≈ ${comma(p.quote === "USDC" ? output(p, total) : sol(total))}: estimativa, sem preço mínimo.${
      p.priceImpactPercent !== undefined
        ? ` Impacto ≈ ${comma(new Decimal(p.priceImpactPercent).toDecimalPlaces(2).toFixed())}%.`
        : ""
    }`,
    ...(p.otherBlocked
      ? [
          `${countOf(p.otherBlocked, "outro token sem cotação fica", "outros tokens sem cotação ficam")} na carteira.`,
        ]
      : []),
    "⚠️ Se falhar depois de encerrar a regra, a posição fica aberta sem regra.",
  ];
}
/** Everything the owner reads before confirming: the steps, the note when
 * another Auto Grid holds the same token, then the numbers. */
export function exitSellPreviewLines(
  p: ExitSellPreview,
  options: { hideAmounts?: boolean } = {},
): string[] {
  const warning = exitSellLockedWarning(p);
  return [
    ...exitSellSteps(p).map((line, i) => `${i + 1}) ${line}`),
    ...(warning ? [warning] : []),
    ...(p.episodeTransit ? [`⚠️ ${p.episodeTransit}`] : []),
    ...exitSellDetailLines(p, options),
  ];
}

/** The owner confirmed a preview made at `previewActive` and the price is now
 * at `activeId`: a message when it moved more than EXIT_SELL_MAX_DRIFT_PERCENT
 * (at least one bin), else undefined. */
export function exitSellDriftRefusal(
  previewActive: number,
  activeId: number,
  binStep: number,
): string | undefined {
  const max = rebalanceNowMaxDriftBins(binStep);
  const moved = Math.abs(activeId - previewActive);
  return moved > max
    ? `O preço andou ${moved} bins desde a prévia (limite ${max}, cerca de ${EXIT_SELL_MAX_DRIFT_PERCENT}%). Nada foi feito; abra a prévia de novo.`
    : undefined;
}

/** What the rule says about whether the position can leave now (pt-BR). */
export function exitSellRuleRefusal(
  rule: Pick<RangeFollowRule, "state" | "pendingOperation" | "grid"> | null,
): string | undefined {
  if (!rule?.grid) return EXIT_SELL_NOT_GRID;
  if (rule.state === "moving" || rule.pendingOperation)
    return `Há um rebalanceamento ou refazer a faixa em andamento nesta posição. Tente de novo quando o ${gridName(rule.grid)} terminar.`;
  return undefined;
}
