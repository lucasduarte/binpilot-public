import { z } from "zod";
import { cardPrice } from "./card-format";
import { formatNumber } from "./display-format";
import { POOL_PRICE_OPENING_NOTICE_PERCENT } from "./pool-price";
import { hookRiskLine } from "./transfer-hook-allowlist";
import type { Operation, PositionExitTriggerKind } from "./types";

/** What the review of an opening (open or add) says besides the plan: the
 * pool's active price against the market, a recent protective exit of the
 * same token, and the owner's optional limit on the rent of new pool
 * accounts. Computed when the plan is built (opening-checks-io.ts) and kept
 * in its details (hashed with the review), so the panel and the bot say the
 * same thing. Pure: shared by the panel and the engine. */

export const RECENT_EXIT_DEFAULT_HOURS = 24;
/** An archived TP/SL rule is purged 7 days after its position closed. */
export const RECENT_EXIT_MAX_HOURS = 168;
/** "⚙️ Ajustes → ➕ Abertura" chips (past the last one: off). */
export const RECENT_EXIT_HOUR_CHOICES = [1, 6, 24, 72] as const;
/** What took the place of the old "Limite de aluguel" setting, in both
 * settings (panel and bot): the owner's rule (bin-array-rule.ts) is fixed,
 * no plan creates a bin array whatever is set. */
export const BIN_ARRAY_RULE_LINE =
  "🏦 Partes novas da pool (bin arrays): o bot nunca cria, porque o aluguel delas não volta";

const HOURS_RANGE = `Saída recente: de 0 a ${RECENT_EXIT_MAX_HOURS} h, em horas inteiras.`;
const TVL_RANGE = "TVL mínimo: acima de 0 e até $1B.";
const HOLDERS_RANGE = "Concentração máxima: acima de 0 e até 100%.";
/** "🛡 Limites de entrada" chips in the bot (past the last one: off). */
export const ENTRY_TVL_CHOICES = [5_000, 10_000, 25_000, 50_000] as const;
export const ENTRY_HOLDERS_CHOICES = [30, 50, 70] as const;
export const openingSettingsSchema = z
  .object({
    /** Window of the recent exit warning, in hours; 0 = off. */
    recentExitHours: z
      .number({ message: HOURS_RANGE })
      .int(HOURS_RANGE)
      .min(0, HOURS_RANGE)
      .max(RECENT_EXIT_MAX_HOURS, HOURS_RANGE),
    /** "⚡ Modo rápido": a button of the bot drawn on a screen that says
     * so goes out on the tap, without the review card (typed commands, the
     * bulk Zap Out / close and a plan with a warning still stop at it); in
     * the panel, "Coletar + vender" skips its review and Enter in the Zap
     * In amount executes. Absent = off. (Named for the opening, where it
     * began.) */
    fastOpen: z.boolean().optional(),
    // "🛡 Limites de entrada": each one refuses an opening or an add (never
    // an exit, never a follower's move) with its reason. All off by default.
    /** The pool's TVL (Meteora index) below this, in USD. */
    minTvlUsd: z
      .number({ message: TVL_RANGE })
      .positive(TVL_RANGE)
      .max(1e9, TVL_RANGE)
      .optional(),
    /** A pool off the Meteora index, on its blacklist or flagged suspect. */
    blockFlagged: z.boolean().optional(),
    /** A token of the pair whose mint or freeze authority is still on. */
    blockAuthorities: z.boolean().optional(),
    /** The token's top holders above this share of supply, in percent. */
    maxTopHoldersPercent: z
      .number({ message: HOLDERS_RANGE })
      .positive(HOLDERS_RANGE)
      .max(100, HOLDERS_RANGE)
      .optional(),
    /** A limit that could not be checked (data unavailable) refuses too;
     * off: it is only said on the review. */
    blockUnknown: z.boolean().optional(),
    /** The pool's price against the market (Jupiter) and its recent move
     * (DexScreener) are not looked up nor said on the review. Absent = on. */
    marketPriceOff: z.boolean().optional(),
  })
  .strict();
export type OpeningSettings = z.infer<typeof openingSettingsSchema>;
/** A stored record, field by field: an unreadable field is its default. */
export function parseOpeningSettings(raw: unknown): OpeningSettings {
  const value = (raw && typeof raw === "object" ? raw : {}) as Record<
    string,
    unknown
  >;
  const hours = openingSettingsSchema.shape.recentExitHours.safeParse(
    value.recentExitHours,
  );
  return {
    recentExitHours: hours.success ? hours.data : RECENT_EXIT_DEFAULT_HOURS,
    // Only an explicit true turns it on.
    ...(value.fastOpen === true ? { fastOpen: true } : {}),
    ...optionalField("minTvlUsd", value.minTvlUsd),
    ...(value.blockFlagged === true ? { blockFlagged: true } : {}),
    ...(value.blockAuthorities === true ? { blockAuthorities: true } : {}),
    ...optionalField("maxTopHoldersPercent", value.maxTopHoldersPercent),
    ...(value.blockUnknown === true ? { blockUnknown: true } : {}),
    // Only an explicit true turns the check off.
    ...(value.marketPriceOff === true ? { marketPriceOff: true } : {}),
  };
}
function optionalField(
  name: "minTvlUsd" | "maxTopHoldersPercent",
  raw: unknown,
) {
  const parsed = openingSettingsSchema.shape[name].safeParse(raw);
  return parsed.success && parsed.data !== undefined
    ? { [name]: parsed.data }
    : {};
}
/** The market price switch's name in both settings (panel and bot). */
export const MARKET_PRICE_CHECK_LABEL = "💹 Comparar preço com o mercado";
export const MARKET_PRICE_CHECK_HELP =
  "Compara o preço da pool com o da Jupiter na revisão e pergunta à DexScreener quanto ela andou nos últimos 5 min (o endereço da pool vai junto). Desligado, nenhuma das duas é consultada. Nunca segura a abertura: se a Jupiter demorar, a revisão diz que o preço de mercado está indisponível.";
/** The switch's name in both settings (panel and bot). */
export const FAST_OPEN_LABEL = "⚡ Modo rápido";
export const FAST_OPEN_HELP =
  "Sai direto, sem revisão: no bot, os botões das telas que mostram o modo (abrir pelo valor de SOL, encerrar, Zap Out, coletar, adicionar, reshape, varredura) enviam no toque; comandos digitados, Zap Out todas e Encerrar todas mostram a revisão. No painel, a venda das taxas sai sem a revisão e Enter no valor do Zap In já executa. Uma abertura ou um depósito com aviso da pool, de preço longe do mercado ou de saída recente do mesmo token mostra a revisão.";

/** The panel's form: texts as typed, and the checkboxes. */
export type OpeningSettingsDraft = {
  hours: string;
  fast?: boolean;
  /** Empty: off. */
  minTvl?: string;
  maxHolders?: string;
  flagged?: boolean;
  authorities?: boolean;
  unknown?: boolean;
  /** The market price check; absent = on. */
  marketPrice?: boolean;
};
export const openingSettingsDraft = (
  settings: OpeningSettings,
): OpeningSettingsDraft => ({
  hours: String(settings.recentExitHours),
  fast: !!settings.fastOpen,
  minTvl: settings.minTvlUsd === undefined ? "" : String(settings.minTvlUsd),
  maxHolders:
    settings.maxTopHoldersPercent === undefined
      ? ""
      : String(settings.maxTopHoldersPercent),
  flagged: !!settings.blockFlagged,
  authorities: !!settings.blockAuthorities,
  unknown: !!settings.blockUnknown,
  marketPrice: !settings.marketPriceOff,
});
/** Throws the schema's pt-BR message. */
export function openingSettingsFromDraft(
  draft: OpeningSettingsDraft,
): OpeningSettings {
  const decimal = (text: string) =>
    /^\d+([.,]\d+)?$/.test(text.trim())
      ? Number(text.trim().replace(",", "."))
      : Number.NaN;
  // Empty (or 0): that limit off.
  const optional = (text: string | undefined) =>
    text?.trim() ? decimal(text) : 0;
  const tvl = optional(draft.minTvl);
  const holders = optional(draft.maxHolders);
  return openingSettingsSchema.parse({
    recentExitHours: decimal(draft.hours),
    ...(draft.fast ? { fastOpen: true } : {}),
    ...(tvl === 0 ? {} : { minTvlUsd: tvl }),
    ...(draft.flagged ? { blockFlagged: true } : {}),
    ...(draft.authorities ? { blockAuthorities: true } : {}),
    ...(holders === 0 ? {} : { maxTopHoldersPercent: holders }),
    ...(draft.unknown ? { blockUnknown: true } : {}),
    ...(draft.marketPrice === false ? { marketPriceOff: true } : {}),
  });
}

// ---- 🛡 Limites de entrada -------------------------------------------------------
export const ENTRY_LIMITS_LABEL = "🛡 Limites de entrada";
export const ENTRY_LIMITS_HELP =
  "Recusam a abertura e o Adicionar (painel, bot e ⚡ Modo rápido) com o motivo. Nunca uma saída nem um movimento do Acompanhar.";
/** Any limit on (blockUnknown alone limits nothing). */
export const entryLimitsOn = (settings: OpeningSettings) =>
  settings.minTvlUsd !== undefined ||
  !!settings.blockFlagged ||
  !!settings.blockAuthorities ||
  settings.maxTopHoldersPercent !== undefined;
/** What the limits are judged on. `index`: the pool's Meteora index record,
 * null when the index does not list it, undefined when it could not be
 * read. `tokens`: the pair's non-major tokens, undefined when their data
 * could not be read; each field absent = unknown, never "off". */
export type EntryFacts = {
  index:
    | { tvl?: number; blacklisted?: boolean; suspect: string[] }
    | null
    | undefined;
  tokens:
    | {
        symbol: string;
        mintActive?: boolean;
        freezeActive?: boolean;
        /** A Token-2022 permanent delegate is set (mint account read). */
        delegateActive?: boolean;
        /** A Token-2022 pause authority is set, or the mint is paused. */
        pauseActive?: boolean;
        /** New token accounts start frozen (Token-2022 DefaultAccountState). */
        defaultFrozen?: boolean;
        /** The mint account was read but its Token-2022 extensions could
         * not be decoded: delegate, pause and frozen accounts unknown. */
        extensionsUnknown?: boolean;
        topHoldersPercent?: number;
      }[]
    | undefined;
};
const usdShort = (value: number) =>
  `$${formatNumber(value, { notation: "compact", maximumFractionDigits: 1 })}`;
/** Which limits refuse the plan, and which could not be checked. */
export function entryLimitVerdict(
  settings: OpeningSettings,
  facts: EntryFacts,
): { blocked: string[]; unknown: string[] } {
  const blocked: string[] = [];
  const unknown: string[] = [];
  const { index, tokens } = facts;
  if (settings.minTvlUsd !== undefined) {
    const tvl = index?.tvl;
    if (typeof tvl !== "number" || !Number.isFinite(tvl) || tvl < 0)
      unknown.push("TVL");
    else if (tvl < settings.minTvlUsd)
      blocked.push(
        `TVL ${usdShort(tvl)} abaixo de ${usdShort(settings.minTvlUsd)}`,
      );
  }
  if (settings.blockFlagged) {
    if (index === undefined) unknown.push("situação da pool no índice");
    else if (index === null) blocked.push("pool fora do índice da Meteora");
    else {
      if (index.blacklisted) blocked.push("pool na blacklist da Meteora");
      if (index.suspect.length)
        blocked.push(`pool suspeita (${index.suspect.join(", ")})`);
    }
  }
  if (settings.blockAuthorities) {
    if (!tokens) unknown.push("autoridades do token");
    else
      for (const token of tokens) {
        if (token.mintActive) blocked.push(`mint ativo · ${token.symbol}`);
        if (token.freezeActive) blocked.push(`freeze ativo · ${token.symbol}`);
        if (token.delegateActive)
          blocked.push(`delegado permanente · ${token.symbol}`);
        if (token.pauseActive) blocked.push(`pausável · ${token.symbol}`);
        // Only the freeze authority can thaw them: a frozen account as soon
        // as the token arrives.
        if (token.defaultFrozen)
          blocked.push(`contas nascem congeladas · ${token.symbol}`);
        // One authority on already refuses: the other one unknown adds
        // nothing then.
        if (
          !token.mintActive &&
          !token.freezeActive &&
          !token.delegateActive &&
          !token.pauseActive &&
          !token.defaultFrozen &&
          (token.mintActive === undefined ||
            token.freezeActive === undefined ||
            token.extensionsUnknown)
        )
          unknown.push(`autoridades de ${token.symbol}`);
      }
  }
  if (settings.maxTopHoldersPercent !== undefined) {
    if (!tokens) unknown.push("concentração dos holders");
    else
      for (const token of tokens) {
        const share = token.topHoldersPercent;
        if (share === undefined)
          unknown.push(`concentração dos holders de ${token.symbol}`);
        else if (share > settings.maxTopHoldersPercent)
          blocked.push(
            `maiores holders com ${formatNumber(share, { maximumFractionDigits: 1 })}% de ${token.symbol} (máx. ${formatNumber(settings.maxTopHoldersPercent)}%)`,
          );
      }
  }
  if (settings.blockUnknown && unknown.length)
    blocked.push(`sem dado para conferir: ${unknown.join(", ")}`);
  return { blocked, unknown };
}
export const entryLimitRefusal = (blocked: string[]) =>
  `Bloqueado pelos seus limites de entrada: ${blocked.join("; ")}. Ajuste em ${ENTRY_LIMITS_LABEL}.`;
/** The review's muted line when a limit could not be checked (and the owner
 * did not ask for that to refuse). */
export function entryUnknownLine(d: Details): CheckLine | undefined {
  const unknown = d.entryLimitsUnknown;
  if (typeof unknown !== "string" || !unknown) return undefined;
  return {
    text: `${ENTRY_LIMITS_LABEL}: sem dado para conferir ${unknown}`,
    muted: true,
  };
}

type Details = Operation["details"];
export type CheckLine = { text: string; muted?: true };

export const MARKET_PRICE_UNAVAILABLE = "Preço de mercado indisponível";
const EXIT_KIND: Record<PositionExitTriggerKind, string> = {
  "take-profit": "take profit",
  "stop-loss": "stop loss",
  "trailing-take-profit": "trailing take profit",
  "out-of-range": "fora da faixa",
  "max-age": "idade máxima",
  "fee-decay": "taxas esfriando",
  "level-take-profit": "take profit por nível",
  "level-stop-loss": "stop loss por nível",
};
const finite = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);
/** The panel's price notation: below 0.01 the leading zeros in subscript,
 * dollars from 1 up in cents. */
const priceText = (value: number, unit: string) =>
  Math.abs(value) < 0.01
    ? cardPrice(value)
    : formatNumber(
        value,
        Math.abs(value) >= 1
          ? { maximumFractionDigits: unit === "SOL" ? 4 : 2 }
          : { maximumSignificantDigits: 4 },
      );
const signedPercent = (value: number) =>
  `${value < 0 ? "−" : "+"}${formatNumber(Math.abs(value), { maximumFractionDigits: 1 })}%`;
function ago(ms: number) {
  const minutes = Math.max(1, Math.floor(ms / 60_000) || 0);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours} h` : `${Math.floor(hours / 24)} dias`;
}

/** "⚠️ Preço da pool 14% acima do mercado (pool 0.0₂123 · mercado 0.0₂108
 * SOL)"; nothing within the notice percent or without a comparison. */
export function marketPriceLine(d: Details): CheckLine | undefined {
  if (d.marketPriceUnavailable === true)
    return { text: MARKET_PRICE_UNAVAILABLE, muted: true };
  const percent = d.marketGapPercent;
  if (
    !finite(percent) ||
    Math.abs(percent) < POOL_PRICE_OPENING_NOTICE_PERCENT ||
    !finite(d.marketPoolPrice) ||
    !finite(d.marketPrice) ||
    typeof d.marketPriceUnit !== "string"
  )
    return undefined;
  return {
    text: `⚠️ Preço da pool ${formatNumber(Math.round(Math.abs(percent)))}% ${percent > 0 ? "acima" : "abaixo"} do mercado (pool ${priceText(d.marketPoolPrice, d.marketPriceUnit)} · mercado ${priceText(d.marketPrice, d.marketPriceUnit)} ${d.marketPriceUnit})`,
  };
}
/** "⚠️ Você saiu deste token há 40 min (stop loss −12%)". */
export function recentExitLine(d: Details, now: number): CheckLine | undefined {
  const at = Date.parse(String(d.recentExitAt ?? ""));
  const kind = EXIT_KIND[d.recentExitKind as PositionExitTriggerKind];
  if (!Number.isFinite(at) || !kind) return undefined;
  const pnl = finite(d.recentExitPnlPercent)
    ? ` ${signedPercent(d.recentExitPnlPercent)}`
    : "";
  return {
    text: `⚠️ Você saiu deste token há ${ago(now - at)} (${kind}${pnl})`,
  };
}
/** "⚠️ Token-2022 de risco: delegado permanente · MEME", from the mint
 * accounts the plan read (`tokenExtensionRisks`, opening-checks-io.ts). A
 * warning, never a refusal (that is the owner's 🛡 limit). */
export function tokenExtensionLine(d: Details): CheckLine | undefined {
  const risks = d.tokenExtensionRisks;
  if (typeof risks !== "string" || !risks) return undefined;
  return { text: `⚠️ Token-2022 de risco: ${risks}` };
}
/** "⚠️ Freeze ativo · MEME: …", from the mint accounts the plan read
 * (`tokenFreezeRisks`, opening-checks-io.ts): the same warning as the
 * scanner's freeze flag. A warning, never a refusal (that is the owner's 🛡
 * limit). */
export function tokenFreezeLine(d: Details): CheckLine | undefined {
  const risks = d.tokenFreezeRisks;
  if (typeof risks !== "string" || !risks) return undefined;
  return {
    text: `⚠️ Freeze ativo · ${risks}: o emissor ainda pode congelar contas desse token, inclusive a sua`,
  };
}
export function tokenHookLine(d: Details): CheckLine | undefined {
  const risks = d.tokenHookRisks;
  if (typeof risks !== "string" || !risks) return undefined;
  return { text: hookRiskLine(risks) };
}
/** The review's lines of an opening, in order. */
export function openingCheckLines(d: Details, now: number): CheckLine[] {
  return [
    tokenHookLine(d),
    tokenExtensionLine(d),
    tokenFreezeLine(d),
    marketPriceLine(d),
    recentExitLine(d, now),
    entryUnknownLine(d),
  ].filter((line): line is CheckLine => !!line);
}
/** A warning of those (not the muted "unavailable"): the fast mode stops
 * at the review for the owner to read it. */
export const openingNeedsReview = (d: Details, now: number) =>
  openingCheckLines(d, now).some((line) => !line.muted);
// ---- risk notes of the review ----------------------------------------------------
// Short lines on what the plan itself does not change: a pool moving fast,
// a deposit in several transactions, a target smaller than the stop. Never
// a refusal and never a stop of the ⚡ Modo rápido (openingNeedsReview does
// not count them); without their data, nothing is said.

/** A move of the pool's price at least this large in the window
 * (`recentMoveMinutes`, 5 min from DexScreener) is said on the review: the
 * follower and the stop judge every few seconds and land a few bins late,
 * so a pool that moves 10% in 5 min (2%/min on average, much more in its
 * bursts) can leave them several percent behind their levels. */
export const RECENT_MOVE_NOTICE_PERCENT = 10;
/** A deposit in several transactions is said when the pool moved at least
 * its tolerance (and never less than this) in the same window: a pool that
 * walks the whole tolerance in minutes can walk it in a burst between two
 * of them. Below 2% in 5 min a pool is calm by these pools' standards. */
export const SPLIT_DEPOSIT_FLOOR_PERCENT = 2;
const plainPercent = (value: number) =>
  `${formatNumber(Math.round(Math.abs(value)))}%`;
/** The pool's recent move on the plan, when it was read. */
function recentMove(d: Details) {
  const percent = d.recentMovePercent;
  const minutes = d.recentMoveMinutes;
  return finite(percent) && finite(minutes) && minutes > 0
    ? { percent: Math.abs(percent), minutes }
    : undefined;
}
/** "⚠️ Preço andou 12% nos últimos 5 min: acompanhamento e stop podem
 * ficar para trás". */
export function recentMoveLine(d: Details): CheckLine | undefined {
  const move = recentMove(d);
  if (!move || move.percent < RECENT_MOVE_NOTICE_PERCENT) return undefined;
  return {
    text: `⚠️ Preço andou ${plainPercent(move.percent)} nos últimos ${formatNumber(move.minutes)} min: acompanhamento e stop podem ficar para trás`,
  };
}
/** Most transactions a Jito bundle carries (execution.ts sends up to five
 * of them at once, all or nothing). */
export const JITO_BUNDLE_MAX_TRANSACTIONS = 5;
/** "⚠️ Abertura com 3 transações de depósito: se o preço andar mais que a
 * tolerância entre elas, pode entrar só parte", when the pool moved at
 * least the deposit's tolerance (`slippageBps`) in the recent window. Only
 * the transactions that deposit count (`depositTransactions`, set by the
 * plan): a setup one deposits nothing. When the whole plan may go as one
 * Jito bundle (Jito, at most five transactions; decided only at the send,
 * where it may fall back to separate sends), it may fail as a whole or
 * enter in part, and the note says both. */
export function splitDepositLine(
  op: Pick<Operation, "input" | "details" | "steps" | "delivery">,
): CheckLine | undefined {
  const count = op.details.depositTransactions;
  const move = recentMove(op.details);
  if (!finite(count) || count < 2 || !move) return undefined;
  const tolerance = op.input.slippageBps / 100;
  const fast = Math.max(
    SPLIT_DEPOSIT_FLOOR_PERCENT,
    finite(tolerance) ? tolerance : 0,
  );
  if (move.percent < fast) return undefined;
  const what = op.input.action === "add" ? "Adição" : "Abertura";
  const bundle =
    (op.delivery?.transport ?? op.details.transport) === "jito" &&
    op.steps.length <= JITO_BUNDLE_MAX_TRANSACTIONS;
  return {
    text: bundle
      ? `⚠️ ${what} com ${count} transações de depósito: se o preço andar mais que a tolerância, pode falhar por inteiro (bundle Jito, tudo ou nada) ou entrar só parte (envio separado)`
      : `⚠️ ${what} com ${count} transações de depósito: se o preço andar mais que a tolerância entre elas, pode entrar só parte`,
  };
}
/** Share of exits that must hit the target for a take profit of `tp`% and a
 * stop loss of `sl`% to break even: sl / (tp + sl), costs left out. */
export const breakEvenWinRate = (tp: number, sl: number) => sl / (tp + sl);
/** "⚠️ Alvo +10% menor que o stop −15%: precisa acertar mais de 60% das
 * vezes para lucrar", for an opening whose TP is below its SL. The rate is
 * rounded down, so "mais de" stays true (61.5% says 61%). */
export function tpslBalanceLine(
  input: Pick<Operation["input"], "exitTrigger">,
): CheckLine | undefined {
  const tp = input.exitTrigger?.takeProfitPercent;
  const sl = input.exitTrigger?.stopLossPercent;
  if (!finite(tp) || !finite(sl) || !(tp > 0) || !(sl > tp)) return undefined;
  // The epsilon keeps an exact rate (15/25 = 60%) from a float's 59.999….
  const rate = Math.floor(breakEvenWinRate(tp, sl) * 100 + 1e-9);
  const pct = (value: number) =>
    `${formatNumber(value, { maximumFractionDigits: 1 })}%`;
  return {
    text: `⚠️ Alvo +${pct(tp)} menor que o stop −${pct(sl)}: precisa acertar mais de ${rate}% das vezes para lucrar`,
  };
}
/** "⚠️ 1 carteira tem 72% do SOL comprador até −30%: se ela tirar a
 * liquidez, vender o token fica caro", from the plan's reading of who
 * holds the depth below the price (lp-concentration.ts). */
export function depthConcentrationLine(d: Details): CheckLine | undefined {
  const wallets = d.depthTopWallets;
  const percent = d.depthTopPercent;
  const window = d.depthWindowPercent;
  const reference = d.depthReference;
  if (
    (wallets !== 1 && wallets !== 3) ||
    !finite(percent) ||
    !finite(window) ||
    typeof reference !== "string" ||
    !reference
  )
    return undefined;
  const who = wallets === 1 ? "1 carteira tem" : "3 carteiras têm";
  const them = wallets === 1 ? "ela tirar" : "elas tirarem";
  return {
    text: `⚠️ ${who} ${formatNumber(percent)}% do ${reference} comprador até −${formatNumber(window)}%: se ${them} a liquidez, vender o token fica caro`,
  };
}
/** The risk notes of an opening's (or an add's) plan, in order. */
export function openingRiskLines(
  op: Pick<Operation, "input" | "details" | "steps" | "delivery">,
): CheckLine[] {
  return [
    recentMoveLine(op.details),
    splitDepositLine(op),
    tpslBalanceLine(op.input),
    depthConcentrationLine(op.details),
  ].filter((line): line is CheckLine => !!line);
}
