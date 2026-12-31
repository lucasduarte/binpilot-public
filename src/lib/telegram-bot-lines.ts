import { countOf } from "./plural";
import { isExitActive } from "./rule-state";
import type { CardAbout } from "./telegram-log";
import {
  defaultExitTriggerLimits,
  exitTriggerConfigSchema,
} from "./position-exit-policy";
import { MAX_RETRY_SLIPPAGE_BPS } from "./slippage-retry-policy";
import { holdsTokenX } from "./range-follow-policy";
import {
  parseSolAmount,
  parseUsdAmount,
  type PositionRef,
  type WriteCommand,
} from "./telegram-commands";
import { keptLines } from "./kept-tokens";
import {
  escapeHtml,
  exitRuleBase,
  formatSolAmount,
  pairName,
  shortAddress,
  solCostText,
} from "./telegram-format";
import {
  expiredScreen,
  maxWidthPercent,
  operationAction,
  ZAP_SELLS_ANYWAY,
  ZAP_SELLS_ANYWAY_USDC,
  type TpSlSelection,
  reshapeEpisodeCostLine,
} from "./telegram-menu";
import { trailingDefault, type TelegramPrefs } from "./telegram-prefs";
import { tpslFeeText } from "./telegram-menu";
import { fittingAbove } from "./telegram-menu-open";
import { trailingError, type TrailingChoice } from "./telegram-trailing";
import { tokenHookLine } from "./opening-checks";
import { SOL } from "./tokens";
import { worldOf } from "./portfolio-world";
import { usdText } from "./portfolio-usd-totals";
import { USDC_REFUSALS } from "./auto-grid-guard";
import type { SplitLadderRule } from "./split-ladder-policy";
import Decimal from "decimal.js";
import { formatNumber } from "./display-format";
import {
  REALIZABLE_STOP_BIRTH_GRACE_MS,
  stopBelowExitCost,
} from "./realizable-pnl";
import {
  isLadderSale,
  isProtectiveSale,
  PROTECTIVE_RESUME_KEEPS_STEP_MS,
} from "./protective-sale";
import type {
  ExitTriggerConfig,
  Operation,
  Pool,
  Position,
  PositionExitRule,
} from "./types";
import type { TelegramBotDependencies } from "./telegram-bot";
import {
  type Pending,
  type Wizard,
  UserError,
  type MenuContext,
} from "./telegram-bot-types";
import {
  TELEGRAM_DEFAULTS,
  QUOTE_MAX,
  TPSL_FEE_MAX_LAMPORTS,
  DOLLAR_ADD_UNIT,
  FIRED,
} from "./telegram-bot-texts";

/** Pure pieces of the Telegram bot (telegram-bot.ts): lines of its reviews
 * and cards, the exit configuration a TP/SL starts from and small helpers.
 * Nothing here reads the bot's state (telegram-bot-context.ts). */

export function quoted(text: string) {
  const flat = text.replace(/\s+/g, " ").trim();
  // By code point: half an emoji (a lone surrogate) is text Telegram refuses.
  const points = [...flat];
  const shown =
    points.length > QUOTE_MAX
      ? `${points.slice(0, 40).join("")}…${points.slice(-12).join("")}`
      : flat;
  return `<code>${escapeHtml(shown)}</code>`;
}
export function parseTpslFee(text: string): number | undefined {
  const match = /^(\d{1,3}(?:[.,]\d{1,9})?)\s*(?:sol)?$/i.exec(text.trim());
  if (!match) return undefined;
  const lamports = new Decimal(match[1].replace(",", ".")).mul(1e9);
  if (!lamports.isInteger() || lamports.gt(TPSL_FEE_MAX_LAMPORTS))
    return undefined;
  return lamports.toNumber();
}
/** The toast of "🔁 Aplicar às regras abertas". */
export function tpslFeeAppliedText(
  fee: number,
  counts: {
    changed: number;
    same: number;
    exiting: number;
    failed: number;
    /** Paused rules (by the owner or the global pause): not changed. */
    paused?: number;
    /** Switched off, position still open: not changed. */
    off?: number;
  },
) {
  const { changed, same, exiting, failed, paused = 0, off = 0 } = counts;
  const left = [
    ...(paused
      ? [
          `${paused} pausada${paused === 1 ? "" : "s"} (aplique de novo ao retomar)`,
        ]
      : []),
    ...(off ? [`${off} desligada${off === 1 ? "" : "s"}`] : []),
  ];
  if (!changed && !same && !exiting && !failed)
    return [
      `Nenhum TP/SL ligado agora: nada a atualizar. Os novos já nascem com ${tpslFeeText(fee)}.`,
      ...left,
    ].join(" · ");
  const plural = (n: number, one: string, many: string) =>
    `${n} ${n === 1 ? one : many}`;
  return [
    `⛽ ${tpslFeeText(fee)}: ${plural(changed, "regra atualizada", "regras atualizadas")}`,
    ...(same ? [`${same} já tinha${same === 1 ? "" : "m"}`] : []),
    ...(exiting ? [`${exiting} saindo agora`] : []),
    ...(failed
      ? [`${plural(failed, "mudou", "mudaram")} ao mesmo tempo, toque de novo`]
      : []),
    ...left,
  ].join(" · ");
}
/** TP/SL saved from Telegram: starts from the position's rule, so what the
 * panel set (unit, slippage, priority, impact, out of range, max age) is
 * kept and only TP and SL change (absent = off). The trailing is kept too
 * unless `values` states it (the TP/SL screen does: its numbers, or null
 * for off; a typed /tpsl does not). Without a rule, the bot's defaults. */
export function telegramExitConfig(
  rule: PositionExitRule | undefined,
  values: TpSlSelection,
  priorityFeeLamports: number = defaultExitTriggerLimits.priorityFeeLamports,
  /** The unit a NEW rule measures in: "usd" for a dollar-world position
   * (its PnL is in US$), SOL otherwise. */
  unit: "sol" | "usd" = "sol",
): ExitTriggerConfig {
  const base = exitRuleBase(rule)?.config ?? {
    unit,
    slippageBps: TELEGRAM_DEFAULTS.exitSlippageBps,
    priorityFeeLamports,
    maxPriceImpactBps: TELEGRAM_DEFAULTS.exitMaxPriceImpactBps,
  };
  const {
    takeProfitPercent: _tp,
    stopLossPercent: _sl,
    realizablePnl: keptRealizable,
    stopBelowCostConfirmed: _confirmed,
    trailing: keptTrailing,
    outOfRange: keptOutOfRange,
    maxAgeHours: keptMaxAge,
    ...kept
  } = structuredClone(base);
  // The exits by time the same way: the TP/SL screen states each one (its
  // numbers, or null for off); anything else keeps what the rule has.
  const outOfRange =
    values.outOfRange === undefined
      ? keptOutOfRange
      : (values.outOfRange ?? undefined);
  const maxAgeHours =
    values.maxAgeHours === undefined
      ? keptMaxAge
      : (values.maxAgeHours ?? undefined);
  const trailing =
    values.trailing === undefined
      ? keptTrailing
      : (values.trailing ?? undefined);
  // A trailing chosen here that the engine refuses: its own message.
  const refused = values.trailing ? trailingError(values.trailing) : undefined;
  if (refused) throw new UserError(refused);
  // The menu states the option (on or off); a typed command leaves it as
  // the rule has it.
  const realizablePnl = values.realizablePnl ?? keptRealizable;
  const parsed = exitTriggerConfigSchema.safeParse({
    ...kept,
    ...(trailing ? { trailing } : {}),
    ...(outOfRange ? { outOfRange } : {}),
    ...(maxAgeHours !== undefined ? { maxAgeHours } : {}),
    ...(realizablePnl ? { realizablePnl: true } : {}),
    // A confirmation is of the stop loss saved with it, never inherited.
    ...(realizablePnl &&
    values.stopBelowCostConfirmed &&
    values.stopLossPercent !== undefined
      ? { stopBelowCostConfirmed: true }
      : {}),
    ...(values.takeProfitPercent !== undefined
      ? { takeProfitPercent: values.takeProfitPercent }
      : {}),
    ...(values.stopLossPercent !== undefined
      ? { stopLossPercent: values.stopLossPercent }
      : {}),
  });
  if (!parsed.success)
    throw new UserError(
      "A configuração de TP/SL desta posição não pôde ser mantida. Ajuste pelo painel.",
    );
  return parsed.data;
}
/** How a TP/SL rule made from the bot starts: as the position's rule has the
 * option; only without a rule to build on (a new rule), as "⚙️ Ajustes" says
 * new rules are born. Switching Ajustes never reaches an existing rule. */
export const realizableStart = (
  rule: PositionExitRule | undefined,
  prefs: Pick<TelegramPrefs, "tpsl"> | undefined,
) => {
  const base = exitRuleBase(rule)?.config;
  return base ? !!base.realizablePnl : !!prefs?.tpsl.realizablePnl;
};
/** Whether the rule a TP/SL card was drawn from is no longer the stored
 * one: another configuration to build on, or switched on or off. */
export const ruleMoved = (
  drawn: PositionExitRule | undefined,
  stored: PositionExitRule | undefined,
) =>
  isExitActive(drawn) !== isExitActive(stored) ||
  stableJson(exitRuleBase(drawn)?.config ?? null) !==
    stableJson(exitRuleBase(stored)?.config ?? null);
/** The trailing a TP/SL made from the bot starts with, the same way: as
 * the position's rule has it (its numbers, or none); only without a rule to
 * build on, as "⚙️ Ajustes" says new rules are born. */
export const trailingStart = (
  rule: PositionExitRule | undefined,
  prefs: Pick<TelegramPrefs, "tpsl"> | undefined,
): TrailingChoice | null => {
  const base = exitRuleBase(rule)?.config;
  return (base ? base.trailing : trailingDefault(prefs)) ?? null;
};
/** Opening review: no position exists to quote yet, so the exit cost is
 * stated by what is known, the pool fee (the least a sale of the tokens
 * costs, before price impact), with the warning when it alone takes more
 * than half of the stop loss. */
export function openingExitCostLines(
  pool: Pick<Pool, "fee" | "dynamicFee">,
  tpsl: { stopLossPercent?: number; realizablePnl?: boolean },
) {
  const fee =
    [pool.fee, pool.dynamicFee]
      .filter((v): v is number => typeof v === "number" && Number.isFinite(v))
      .reduce((sum, v) => sum + Math.max(0, v), 0) || undefined;
  if (fee === undefined) return [];
  const text = formatNumber(fee, { maximumFractionDigits: 2 });
  const lines = [
    `💸 Custo de saída estimado: ao menos ${text}% do valor em tokens (taxa da pool), mais o impacto de preço.`,
  ];
  if (tpsl.stopLossPercent !== undefined && fee > tpsl.stopLossPercent / 2)
    lines.push(
      tpsl.realizablePnl
        ? `⚠️ A taxa da pool passa de metade do SL de ${formatNumber(tpsl.stopLossPercent)}%: pelo valor realizável o stop pode disparar logo depois de a posição receber tokens.`
        : `⚠️ A taxa da pool passa de metade do SL de ${formatNumber(tpsl.stopLossPercent)}%: quando o stop disparar, a perda real será maior que ele.`,
    );
  const below = stopBelowExitCost({
    realizablePnl: tpsl.realizablePnl,
    stopLossPercent: tpsl.stopLossPercent,
    poolFeePercent: fee,
  });
  if (below)
    lines.push(
      `⛔ O SL de ${formatNumber(tpsl.stopLossPercent!)}% é menor ou igual ao custo de saída estimado (~${formatNumber(below.costPercent, { maximumFractionDigits: 1 })}%). Confirmar esta abertura não confirma esse stop: nos primeiros ${REALIZABLE_STOP_BIRTH_GRACE_MS / 60_000} min o disparo pelo valor realizável fica segurado e você é avisado (pelo preço de referência o stop vale desde o início). Para ele valer logo, salve o TP/SL na tela da posição e confirme.`,
    );
  return lines;
}
/** What a bulk list that sells says about the dollar-world rows it left out. */
export const dollarOutLine = (rows: Position[], sell = false) =>
  `${rows.length} ${rows.length === 1 ? "posição em dólar (USDC) ficou" : "posições em dólar (USDC) ficaram"} de fora (${rows.map((p) => pairName(p.pool)).join(", ")}): ${
    sell
      ? "a venda delas é em USDC e uma por uma, na posição."
      : "elas nunca vendem o token."
  }`;
export function dollarCommandRefusal(command: WriteCommand, sell = false) {
  switch (command.name) {
    // The sales of a dollar position (into USDC) exist with the `sell`
    // switch on; the engine's guard judges them again.
    case "zapout":
    case "fecharvender":
      return sell ? undefined : USDC_REFUSALS.sale;
    case "coletar":
      return command.sell && !sell ? USDC_REFUSALS.sale : undefined;
    case "tpsl":
      // Switching a rule OFF is always possible (an armed dollar TP/SL keeps
      // protecting its position when the switch is turned off later; turning
      // the rule off is how the owner stops it). Arming needs the switch.
      return sell || command.off ? undefined : USDC_REFUSALS.tpslArm;
    case "adicionar":
      // A deposit into a dollar position is USDC with its explicit unit;
      // an amount without it is never read as dollars.
      return command.amountUsd !== undefined ? undefined : DOLLAR_ADD_UNIT;
    case "reshape":
    case "mover":
      return USDC_REFUSALS.ownerRange;
    case "seguir":
      return USDC_REFUSALS.follower;
    default:
      return undefined;
  }
}
/** A provider's ticker on one line: a symbol with line breaks or control
 * characters could fake a line of a review card. */
export const ticker = (symbol: string) =>
  symbol.replace(/[\s\p{Cc}]+/gu, " ").trim();
const approxSol = (value: number) =>
  `~${formatSolAmount(value, Math.abs(value) >= 1 ? 2 : 4)}`;
export const mutePrune = (mutes: Record<string, number>, now: number) =>
  Object.fromEntries(Object.entries(mutes).filter(([, until]) => until > now));
export const holdsX = (position: Pick<Position, "amountX">) => {
  try {
    return !!position.amountX && holdsTokenX(position.amountX);
  } catch {
    return false;
  }
};
/** In range or holding token X: the follower farms and "on" is refused
 * until the price exits above with SOL only. */
// The engine's own test (assertSolOnly): the active bin at or below the
// range's top, or any token X.
export const farmingPosition = (
  position: Pick<Position, "amountX" | "activeId" | "maxBin">,
) => holdsX(position) || position.activeId <= position.maxBin;
/** A signature that may still land (not confirmed, failed or expired; a
 * cancelled operation's too), its recovery renewing it, or a Zap Out still
 * converting: nothing else may be planned for its position. */
export function inFlight(op: Operation) {
  if (op.status === "review") return false;
  const live = [...op.steps, ...(op.previousAttempts ?? [])].some(
    (step) =>
      !!step.signature &&
      !["confirmed", "failed", "expired"].includes(step.status),
  );
  if (op.cancelledAt || op.status === "cancelled") return live;
  if (op.status === "completed")
    return (
      !!op.input.zapOut &&
      op.zapOut?.state !== "completed" &&
      op.zapOut?.state !== "paused"
    );
  return live || op.recovery?.state === "running";
}
/** Same JSON regardless of key order (rule configs). */
export const stableJson = (value: unknown): string =>
  JSON.stringify(value, (_key, item) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(
          Object.entries(item).sort(([a], [b]) => a.localeCompare(b)),
        )
      : item,
  );
/** Why a TP/SL change cannot be undone: it fired, or it changed since. */
export function undoBlocked(rule: PositionExitRule | undefined) {
  if (
    rule &&
    (rule.state === "exiting" ||
      rule.state === "completed" ||
      rule.pendingOperation ||
      rule.trigger)
  )
    return `Não dá para desfazer: ${rule.trigger ? (FIRED[rule.trigger.kind] ?? "a saída") : "o TP/SL"} já disparou.`;
  return "Não dá para desfazer: o TP/SL mudou.";
}
const percentOf = (bps: number) => `${formatNumber(bps / 100)}%`;
/** "💱 Revisar conversões" on the engine. The unlocked vault first (nothing
 * is touched without it). A manual Zap Out is quoted and nothing is stored
 * or stopped: its `commit` (✅ Executar, the vault checked again) stores the
 * review only if the operation and its conversions are still as reviewed. A
 * sale the TP/SL owns follows the panel's "review-zap-out" route, in this
 * order: the TP/SL paused before its sale is taken over; the recovery
 * stopped; only then the new quote, with the default limits, stored at
 * once. Either way only when every token has a quote and a minimum. */
export function remainingExitReviewer(d: {
  assertVaultUnlocked: (grant: string, owner: string) => unknown;
  getOperation: (id: string, owner: string) => Promise<Operation | null>;
  pauseExit: (owner: string, position: string) => Promise<unknown>;
  stopRecovery: (id: string, owner: string) => Promise<unknown>;
  /** The takeover of a TP/SL sale: quoted and stored. */
  quote: (
    id: string,
    owner: string,
    limits: { takeManualControl: true },
  ) => Promise<Operation>;
  /** A manual Zap Out: quoted, stored only by its `commit`. */
  plan: (
    id: string,
    owner: string,
  ) => Promise<{ review: Operation; commit: () => Promise<Operation> }>;
}): NonNullable<TelegramBotDependencies["reviewRemainingExit"]> {
  return async (id, owner, grant, takeManualControl) => {
    d.assertVaultUnlocked(grant, owner);
    const source = await d.getOperation(id, owner);
    if (!source) throw new Error("Operação não encontrada.");
    if (!source.input.exitRuleId) {
      const plan = await d.plan(id, owner);
      return {
        review: plan.review,
        commit: async () => {
          d.assertVaultUnlocked(grant, owner);
          return plan.commit();
        },
      };
    }
    if (!takeManualControl)
      throw new Error(
        "Confirme Assumir conversão manual para revisar esta saída TP/SL.",
      );
    if (!source.input.position)
      throw new Error("Posição vinculada ao TP/SL não encontrada.");
    await d.pauseExit(owner, source.input.position);
    await d.stopRecovery(id, owner);
    return { review: await d.quote(id, owner, { takeManualControl: true }) };
  };
}
/** What "💱 Revisar conversões" is about to sell, token by token, and the
 * impact limit it sells under. undefined: some token has no quote or no
 * minimum, so there is nothing to confirm. */
export function remainingSaleLines(op: Operation): string[] | undefined {
  const preview = op.exitPreview;
  const tokens = (preview?.tokens ?? []).filter((t) => t.status !== "native");
  const minimum = Number(preview?.minimumOutputSol);
  if (
    !preview ||
    !tokens.length ||
    preview.status !== "ready" ||
    preview.blockedTokens ||
    !Number.isFinite(Number(preview.expectedOutputSol)) ||
    !(minimum > 0) ||
    tokens.some(
      (t) =>
        t.status !== "ready" ||
        t.unavailable ||
        !(Number(t.minimumOutputSol) > 0) ||
        !/^[1-9]\d*$/.test(t.approvedMinimumOutputLamports ?? ""),
    ) ||
    (op.zapOut?.tokens ?? []).some(
      (t) => !t.completed && (t.paused || !(Number(t.minimumOutputSol) > 0)),
    )
  )
    return undefined;
  const limit = op.input.zapMaxPriceImpactBps;
  return [
    ...tokens.slice(0, 5).map((t) => {
      const amount = new Decimal(t.amountAtomic)
        .div(new Decimal(10).pow(t.decimals))
        .toDecimalPlaces(6, Decimal.ROUND_DOWN);
      return `🪙 Vende ${formatNumber(amount.toNumber(), { maximumFractionDigits: 6 })} de ${shortAddress(t.mint)}${
        typeof t.priceImpactPercent === "number"
          ? ` · impacto ${formatNumber(t.priceImpactPercent, { maximumFractionDigits: 2 })}%`
          : ""
      }`;
    }),
    ...(tokens.length > 5 ? [`… e mais ${tokens.length - 5}`] : []),
    `📉 Impacto máx. ${typeof limit === "number" ? percentOf(limit) : "3%"}`,
  ];
}
/** "▶️ Retomar" of a sale on the ladder (protective, take profit or
 * manual): the slippage step it resumes on (the one it had reached, when
 * its last attempt was minutes ago; else the first) and how far the steps
 * can still climb. A reviewed remainder is bound by its minimum: no line. */
export function resumeStepLines(op: Operation, now: number): string[] {
  if (op.status !== "completed" || !isLadderSale(op)) return [];
  const pending = (op.zapOut?.tokens ?? []).filter((t) => !t.completed);
  const laddered = pending.filter((t) => t.ladder?.length);
  if (!laddered.length)
    return pending.length && isProtectiveSale(op)
      ? ["🪜 Venda de proteção: retoma do primeiro degrau de tolerância"]
      : [];
  return laddered.slice(0, 3).map((token) => {
    const ladder = token.ladder!;
    const idleAt = Date.parse(token.idleSince || token.lastAttemptAt || "");
    const kept =
      Number.isFinite(idleAt) &&
      now - idleAt <= PROTECTIVE_RESUME_KEEPS_STEP_MS;
    const rung = kept
      ? Math.min(Math.max(0, token.rung || 0), ladder.length - 1)
      : 0;
    return `🪜 Retoma no degrau ${rung + 1} de ${ladder.length}${laddered.length > 1 ? ` (${shortAddress(token.mint)})` : ""}: tolerância ${percentOf(ladder[rung])}${rung < ladder.length - 1 ? `, sobe até ${percentOf(ladder.at(-1)!)} se o mercado recusar` : ""}`;
  });
}
/** Resolve `work`, or `fallback` after `ms` (never holds a reply). */
export function bounded<T>(work: Promise<T>, ms: number, fallback: T) {
  return Promise.race([
    work,
    new Promise<T>((resolve) => {
      const timer = setTimeout(() => resolve(fallback), ms);
      timer.unref?.();
    }),
  ]);
}
/** The trailing `about` of `send`, `edit`, `show` and `answer` names the
 * operation and/or position the message is about, for the diagnostic
 * trail only; `aboutArgs` keeps the call as it was when there is none. */
export const aboutArgs = (about?: CardAbout): [] | [CardAbout] =>
  about && (about.operation || about.position) ? [about] : [];
export const resultHead = (entry: { emoji?: string; label: string }) =>
  `<b>${entry.emoji ?? "📝"} ${escapeHtml(entry.label)}</b>`;
export const limitsOf = (prefs: TelegramPrefs) => ({
  slippageBps: prefs.slippageBps,
  priorityFeeLamports: prefs.priorityFeeLamports,
});
/** Limits of a manual Zap Out's first step: the impact ceiling. */
export const ZAP_LIMITS = {
  zapMaxPriceImpactBps: TELEGRAM_DEFAULTS.zapMaxPriceImpactBps,
};
/** The network cost of a plan in SOL (priority fee + Jito tip; the rent of
 * an opening is `rentEstimateSol`): SOL in every world. */
export const networkSol = (op: Operation) =>
  op.input.priorityFeeLamports / 1e9 + (op.delivery?.tipLamports ?? 0) / 1e9;
/** Network costs the plan carries: priority fee, the Jito tip and the
 * ceiling renewals may raise it to. `dollar`: the plan belongs to the
 * dollar world; the cost stays in SOL and says what it is in US$ when the
 * SOL price is known ("custo: 0,00007 SOL (≈ $0,01)"). A reshape in
 * blocks pays them on each of its transactions: said under them. */
export const costLines = (op: Operation, dollar?: { solUsd?: number }) => {
  const tip = op.delivery?.tipLamports;
  const max = Number(op.details?.tipMaxLamports);
  const ceiling =
    Number.isFinite(max) && max > 0
      ? ` · gorjeta até ${formatSolAmount(max / 1e9, 6)}`
      : "";
  const each = op.reshapeEpisode
    ? [reshapeEpisodeCostLine(op.reshapeEpisode)]
    : [];
  if (dollar)
    return [
      `⛽ custo: ${solCostText(networkSol(op), dollar.solUsd)}${ceiling}`,
      ...each,
    ];
  return [
    `⛽ Taxa de prioridade ${formatSolAmount(op.input.priorityFeeLamports / 1e9, 6)}${
      tip
        ? ` · gorjeta ${formatSolAmount(tip / 1e9, 6)}${op.delivery?.tipCapped || op.details?.tipCapped === true ? " (no teto)" : ""}`
        : ""
    }${ceiling}`,
    ...each,
  ];
};
/** The warning of a token whose issuer could switch on a transfer hook
 * (transfer-hook-allowlist.ts): the FIRST line of the card, not left among
 * the checks. */
export const hookText = (op: Operation) =>
  tokenHookLine(op.details ?? {})?.text;
export const exitLines = (op: Operation) => {
  const preview = op.exitPreview;
  const expected = Number(preview?.expectedOutputSol);
  const minimum = Number(preview?.minimumOutputSol);
  // A dollar-world exit is quoted into USDC: its amounts are US$.
  const dollarSale = (op.quote ?? op.input.quote) === "USDC";
  // The sale in steps of a position's exit is not bound by this minimum:
  // it goes on with a wider tolerance until it sells. The atomic exit is
  // one transaction bound by its own minimum, a reviewed remainder by the
  // one shown, and "Coletar + vender" keeps what it cannot sell inside it.
  // What the plan keeps by the owner's mark (written on it, hashed with
  // it): said in every review of this exit, with the amount it read.
  const kept = keptLines(op);
  // With every token of the plan kept there is no sale to speak of.
  const sells =
    !preview ||
    !kept.length ||
    preview.tokens.some(
      (token) => token.status === "ready" || token.status === "blocked",
    );
  const drop =
    op.input.action === "close" &&
    op.details?.atomicZap !== true &&
    preview?.scope !== "remaining" &&
    sells
      ? [dollarSale ? ZAP_SELLS_ANYWAY_USDC : ZAP_SELLS_ANYWAY]
      : [];
  if (!preview || !Number.isFinite(expected))
    return [
      drop.length
        ? `💱 Converte para ${dollarSale ? "USDC" : "SOL"} · impacto máx. 3% na primeira tentativa`
        : `💱 Converte para ${dollarSale ? "USDC" : "SOL"} · impacto máx. 3%`,
      ...kept,
      ...drop,
    ];
  return [
    dollarSale
      ? `💱 Recebe ~${usdText(expected)}${Number.isFinite(minimum) ? ` (mín. ${usdText(minimum).replace("$", "")})` : ""}`
      : `💱 Recebe ${approxSol(expected)}${Number.isFinite(minimum) ? ` (mín. ${formatSolAmount(minimum, Math.abs(minimum) >= 1 ? 2 : 4).replace(" SOL", "")})` : ""}`,
    ...kept,
    ...drop,
    ...(preview.blockedTokens
      ? [
          drop.length
            ? `⚠️ ${countOf(preview.blockedTokens, "token", "tokens")} sem rota nos limites agora: venda com tolerância e impacto maiores`
            : `⚠️ ${countOf(preview.blockedTokens, "token", "tokens")} sem rota agora`,
        ]
      : []),
  ];
};
/** "➕ Adicionar" by the bot is a SOL deposit into the position's own
 * range: why this position cannot take one now, or undefined. */
export const addBlocked = (position: Position) =>
  worldOf(position) === "USDC"
    ? // A dollar position takes USDC, below the price only.
      position.minBin > position.activeId
      ? `A faixa está toda acima do preço: ali só entra ${ticker(position.pool.x.symbol) || "o token"}, não USDC. Adicione pelo painel.`
      : undefined
    : position.pool.y.mint !== SOL
      ? "Adicionar pelo bot é só em SOL, e esta pool não é cotada em SOL. Use o painel."
      : position.minBin > position.activeId
        ? `A faixa está toda acima do preço: ali só entra ${ticker(position.pool.x.symbol) || "o token"}, não SOL. Adicione pelo painel.`
        : undefined;
/** What a review card is about (diagnostic trail). */
export const aboutPending = (entry: {
  kind: string;
  opId?: string;
  position?: string;
}): CardAbout => ({
  ...(entry.kind === "operation" && entry.opId
    ? { operation: entry.opId }
    : {}),
  ...(entry.position ? { position: entry.position } : {}),
});
export const expiredCard = (entry: Pending) =>
  expiredScreen({
    head: resultHead(entry),
    redo: entry.redo,
    ref: entry.ref,
  });
/** "🔁 Tentar de novo" of a close/reshape planned elsewhere (panel,
 * TP/SL): the same command for that position. */
export const commandFor = (op: Operation): WriteCommand | undefined => {
  const position = op.input.position;
  if (!position || op.input.followRuleId) return undefined;
  if (op.input.action === "close")
    return {
      name: op.input.zapOut ? "zapout" : "fechar",
      position: byAddress(position),
    };
  if (op.input.action === "reshape")
    return {
      name: "reshape",
      position: byAddress(position),
      ...(op.input.strategy ? { strategy: op.input.strategy } : {}),
    };
  if (op.input.action === "claim")
    return {
      name: "coletar",
      position: byAddress(position),
      sell: !!op.input.zapOut,
    };
  // A dollar-world deposit keeps its unit (retry and re-plan stay in US$).
  if (
    op.input.action === "add" &&
    (op.quote ?? op.input.quote) === "USDC" &&
    !(Number(op.input.amountX) > 0)
  ) {
    const amountUsd = parseUsdAmount(op.input.amountY);
    if (amountUsd)
      return {
        name: "adicionar",
        position: byAddress(position),
        amountSol: "0",
        amountUsd,
        ...(op.input.strategy ? { strategy: op.input.strategy } : {}),
      };
  }
  // A SOL deposit (the bot's "➕ Adicionar", or the same from the panel).
  const amountSol =
    op.input.action === "add" && !(Number(op.input.amountX) > 0)
      ? parseSolAmount(op.input.amountY)
      : undefined;
  if (amountSol)
    return {
      name: "adicionar",
      position: byAddress(position),
      amountSol,
      ...(op.input.strategy ? { strategy: op.input.strategy } : {}),
    };
  return undefined;
};
/** Bin step of a deposit's pool (its slippage is a number of bins), as
 * the plan recorded it; 0 for anything else. */
export const depositBinStep = (op: Operation) =>
  ["open", "add"].includes(op.input.action) && Number(op.details?.binStep) > 0
    ? Number(op.details.binStep)
    : 0;
/** 1% from the usual 0.5%; doubles above that, up to the retry cap. */
export const retrySlippageBps = (current: number) => {
  const next =
    current < 100 ? 100 : Math.min(MAX_RETRY_SLIPPAGE_BPS, current * 2);
  return next > current ? next : undefined;
};
export const byAddress = (address: string): PositionRef => ({
  kind: "address",
  value: address,
});
/** What a menu tap is about (diagnostic trail): the position of the
 * screen it was tapped on, or the operation of an operation card. */
export const aboutMenu = (ctx: MenuContext): CardAbout | undefined =>
  ctx.located
    ? { position: ctx.located.position.address }
    : ctx.command
      ? { operation: ctx.command.id }
      : undefined;
export const operationLabel = (op: Operation) => {
  const pair =
    typeof op.details?.name === "string"
      ? pairName({ name: op.details.name })
      : op.input.pool
        ? shortAddress(op.input.pool)
        : "";
  return `${operationAction(op)} ${pair}`.trim();
};
export const operationEmoji = (op: Operation) =>
  op.input.action === "close"
    ? op.input.zapOut
      ? "⚡"
      : "⏹"
    : op.input.action === "claim"
      ? op.input.zapOut
        ? "💸"
        : "🪙"
      : op.input.action === "open"
        ? "➕"
        : op.input.action === "reshape"
          ? "♻️"
          : op.input.action === "swap"
            ? "💱"
            : "📝";
/** The width of the opening, and the room above it that still fits the pool
 * with it (telegram-menu-open.ts fittingAbove). */
export function chooseWidth(w: Wizard, widthPercent: number) {
  w.selection.widthPercent = widthPercent;
  if (w.pool && w.selection.abovePercent)
    w.selection.abovePercent = fittingAbove(
      w.pool,
      widthPercent,
      w.selection.abovePercent,
    );
}
/** A pool was chosen: its widest width, the default clamped to it. */
export function choosePool(w: Wizard, pool: Pool, warnings: string[]) {
  w.pool = pool;
  w.poolWarnings = warnings;
  w.maxWidth = maxWidthPercent(pool);
  chooseWidth(
    w,
    w.maxWidth > 0
      ? Math.min(w.selection.widthPercent, w.maxWidth)
      : w.selection.widthPercent,
  );
}
/** The positions of these ladders' parts (split-ladder-*.ts): the home and
 * the pickers show them as their ladder, never as loose positions. */
export const ladderParts = (ladders: readonly SplitLadderRule[]) =>
  new Set(
    ladders.flatMap((rule) =>
      rule.parts.flatMap((part) => (part.position ? [part.position] : [])),
    ),
  );
