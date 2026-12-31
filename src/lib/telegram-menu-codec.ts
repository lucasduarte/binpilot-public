import type { TelegramBulkMode } from "./telegram-store";
import { PNL_MEMES } from "./pnl-card-art";
import { LIMIT_SALE_SHARES, LIMIT_SALE_TARGETS } from "./limit-sale";
import {
  AUTO_GRID_HYSTERESIS_MAX_BINS,
  AUTO_GRID_PRICE_TRIGGERS,
  AUTO_GRID_REBUILD_MINUTES_MAX,
  AUTO_GRID_REBUILD_PERCENT_MAX,
  AUTO_GRID_REBUILD_PERCENT_MIN,
} from "./auto-grid-policy";
import {
  type AutoGridActivationDraft,
  type AutoGridActivationExpected,
} from "./auto-grid-activation";
import {
  FOLLOW_MINUTES_CHOICES,
  FOLLOW_PERCENT_CHOICES,
  followTriggerSchema,
  type FollowTriggerSettings,
} from "./range-follow-trigger";
import { STRATEGY_LABELS } from "./telegram-format";
import {
  DUAL_SHAPE_CODES,
  dualShapeCode,
  type DualShapeChoice,
} from "./telegram-dual";
import {
  DAILY_HOURS,
  NOTIFY_GROUPS,
  OPEN_AMOUNT_CHOICES,
  OPEN_WIDTH_CHOICES,
  AUTO_SWEEP_MINUTES,
  FEES_IN_RANGE_CHOICES,
  PNL_ALERT_CHOICES,
  HOLD_ALERT_HOURS,
  PRIORITY_CHOICES,
  SL_CHIPS,
  SLIPPAGE_CHOICES,
  STRATEGY_CHOICES,
  TP_CHIPS,
  TPSL_FEE_CHOICES,
  VOLUME_ALERT_FLOOR_CHOICES,
  VOLUME_ALERT_HOURS_CHOICES,
} from "./telegram-prefs";
import {
  ENTRY_HOLDERS_CHOICES,
  ENTRY_TVL_CHOICES,
  RECENT_EXIT_HOUR_CHOICES,
} from "./opening-checks";
import type { Strategy } from "./types";
import {
  TRAIL_ACTIVATION_CHIPS,
  TRAIL_GIVEBACK_CHIPS,
  TRAIL_LOCK_CHIPS,
} from "./telegram-trailing";
import { TOKEN_POOL_LIMIT } from "./telegram-menu-open";
import { REMINDER_CHOICES, type ReminderMinutes } from "./telegram-reminders";
import { MAX_AGE_CHIPS, OUT_MINUTES_CHIPS } from "./telegram-time-exits";
import type { PositionSection } from "./telegram-menu-position";

export const CALLBACK_DATA_LIMIT = 64;
/** The list shows every position on one page up to this many; past it, pages
 * of this size. */
export const MENU_LIST_MAX = 24;
export const WIDTH_CHIPS = OPEN_WIDTH_CHOICES;
export const MENU_STRATEGY_LABELS = STRATEGY_LABELS;
export const SHORT_STRATEGY: Record<Strategy, string> = {
  spot: "Spot",
  curve: "Curve",
  bidask: "Bid-Ask",
  "bidask-spot": "BA-Spot",
};
const STRATEGY_CODES: Record<string, Strategy> = {
  sp: "spot",
  cv: "curve",
  ba: "bidask",
  bs: "bidask-spot",
};
const strategyCode = (strategy: Strategy) =>
  Object.keys(STRATEGY_CODES).find((k) => STRATEGY_CODES[k] === strategy)!;

export type PickMode = "tpsl" | "follow";
export type TrailField = "a" | "g" | "l";
export const TRAIL_HEADS = { a: "ta", g: "tb", l: "tl" } as const;
export const TRAIL_CHIPS: Record<TrailField, readonly number[]> = {
  a: TRAIL_ACTIVATION_CHIPS,
  g: TRAIL_GIVEBACK_CHIPS,
  l: TRAIL_LOCK_CHIPS,
};
/** The exits by time of the TP/SL screen: out of the range ("o": minutes,
 * or null for its on/off), only under the range ("s", a switch) and the
 * position's maximum age ("h": hours, or null for its on/off). */
export type TimeField = "o" | "s" | "h";
export const TIME_HEADS = { o: "tq", s: "tk", h: "th" } as const;
const TIME_CHIPS: Record<TimeField, readonly number[]> = {
  o: OUT_MINUTES_CHIPS,
  s: [],
  h: MAX_AGE_CHIPS,
};
export type ListMode = "pools" | PickMode;
/** "⚙️ Ajustes" sections and the fields their chips set. */
export type PrefsSection =
  | "x"
  | "a"
  | "s"
  | "p"
  | "o"
  | "t"
  | "n"
  | "d"
  | "v"
  | "f"
  | "e";
export const PREFS_FIELDS = {
  sl: SLIPPAGE_CHOICES.length,
  sb: 1,
  pf: PRIORITY_CHOICES.length,
  os: STRATEGY_CHOICES.length,
  ow: OPEN_WIDTH_CHOICES.length,
  oa: OPEN_AMOUNT_CHOICES.length,
  of: 1,
  tt: TP_CHIPS.length + 1,
  ts: SL_CHIPS.length + 1,
  tr: 1,
  tf: 1,
  /** Trailing of new rules: its switch, activation, giveback and lock. */
  tg: 1,
  ta: TRAIL_ACTIVATION_CHIPS.length,
  tb: TRAIL_GIVEBACK_CHIPS.length,
  tl: TRAIL_LOCK_CHIPS.length + 1,
  nt: NOTIFY_GROUPS.length,
  dh: DAILY_HOURS.length + 1,
  // The daily summary with sound, without it, or off.
  ds: 1,
  pa: PNL_ALERT_CHOICES.length + 1,
  ha: HOLD_ALERT_HOURS.length + 1,
  sv: AUTO_SWEEP_MINUTES.length + 1,
  zr: 1,
  // The wallet's volume alert (volume-alert.ts), not the preferences.
  va: VOLUME_ALERT_FLOOR_CHOICES.length + 1,
  vh: VOLUME_ALERT_HOURS_CHOICES.length,
  // The wallet's opening checks (opening-checks.ts), not these preferences.
  ox: RECENT_EXIT_HOUR_CHOICES.length + 1,
  or: 4,
  /** "⚡ Modo rápido" (the same record). */
  oq: 1,
  /** The market price check of the review (the same record). */
  om: 1,
  // "🛡 Limites de entrada" (the same record): TVL (+ off), the pool flags,
  // the authorities, the holders (+ off), unknown data.
  et: ENTRY_TVL_CHOICES.length + 1,
  ef: 1,
  ea: 1,
  eh: ENTRY_HOLDERS_CHOICES.length + 1,
  eu: 1,
  // "📈 Acompanhar": percent, minutes out of the range (+ off), distance.
  fp: FOLLOW_PERCENT_CHOICES.length,
  fm: FOLLOW_MINUTES_CHOICES.length + 1,
  fg: 1,
  // "⛽ Taxa de prioridade das saídas do TP/SL": the chips, "✏️ Digitar"
  // and "Aplicar às regras abertas" (both answered by the bot).
  tx: TPSL_FEE_CHOICES.length,
  ty: 1,
  tz: 1,
  /** "📏 Faixa em" (the main Ajustes screen): market cap ↔ price in US$. */
  vs: 1,
} as const;
export type PrefsField = keyof typeof PREFS_FIELDS;
export type MenuAction =
  | { type: "home" }
  /** "☰ Mais": operations, settings, bulk actions, the global pause. */
  | { type: "more" }
  /** "📅 Desempenho": the closed positions of 90 days, in a new message. */
  | { type: "performance" }
  /** "🪜 Escadas": the ladders of the wallet (split-ladder-policy.ts). */
  | { type: "ladders" }
  /** One ladder's card, on a tab: 0 is "Geral", 1..5 its parts. `ladder`
   * is the ladder's short id (never a position ref). */
  | { type: "ladder"; ladder: string; tab: number }
  /** "🪜 Abrir P{n}": opens part `part` (0-based) of the ladder as drawn
   * `rebuilds` times (a button of a ladder drawn before a rebuild is
   * refused, never applied to the new drawing). */
  | { type: "ladderOpen"; ladder: string; rebuilds: number; part: number }
  /** "⏸ Pausar" (on) / "▶️ Retomar" (off) of a ladder: signs nothing. */
  | { type: "ladderPause"; ladder: string; on: boolean }
  /** "🛑 Encerrar": the screen that says what it does; `ladderEndGo` does
   * it (every open part closed, tokens kept, nothing sold). */
  | { type: "ladderEnd"; ladder: string }
  | { type: "ladderEndGo"; ladder: string }
  /** "🪜 Próximo andar" (next-floor.ts): the floor under the position, of
   * `width` bins (the position's own width when absent). Signs nothing. */
  | { type: "floor"; ref: string; width?: number }
  /** "✅ Abrir andar": opens the floor the screen showed (`width` bins from
   * `minBin`, `lamports` of SOL); the engine refuses another one. */
  | {
      type: "floorOpen";
      ref: string;
      width: number;
      minBin: number;
      lamports: string;
    }
  | { type: "collapse" }
  /** A blank cell of the two-column list: answered, nothing else. */
  | { type: "noop" }
  | { type: "pools"; page: number }
  | { type: "pick"; mode: PickMode; page: number }
  /** page: the history page (absent = first). */
  | { type: "ops"; page?: number }
  | { type: "opDetail"; ref: string }
  /** "✖ Cancelar": only what was never sent (no signature can land). */
  | { type: "opCancel"; ref: string }
  /** "🧹 Sim, resolver": the cancel of a partial operation, confirmed after
   * its consequence was shown. */
  | { type: "opCancelGo"; ref: string }
  /** "▶️ Retomar": a review of the rest of a stopped operation. */
  | { type: "opResume"; ref: string }
  /** "💱 Revisar conversões": a new quote for what a paused Zap Out still
   * has to sell (the panel's review of the remaining conversions). */
  | { type: "opReview"; ref: string }
  /** "✅ Assumir e cotar": the same, confirmed for a sale the TP/SL owns. */
  | { type: "opReviewGo"; ref: string }
  | { type: "status" }
  | { type: "help" }
  | { type: "prefs"; section?: PrefsSection }
  | { type: "prefsSet"; field: PrefsField; index: number }
  | { type: "actions" }
  | { type: "bulk"; mode: TelegramBulkMode }
  /** "🧹 Vender tudo para SOL": a review of the wallet sweep. */
  | { type: "sweep" }
  /** "📈 Venda na rede" (limit-sale.ts): the wallet's tokens it may sell. */
  | { type: "limitTokens" }
  /** One token's screen: its pool, the target and part chips (as drawn;
   * absent: the defaults). */
  | { type: "limitToken"; mint: string; target?: number; share?: number }
  /** "👀 Revisar venda": the plan of that sale and its review. */
  | { type: "limitPlan"; mint: string; target: number; share: number }
  /** "📋 Minhas ordens": the wallet's limit orders. */
  | { type: "limitOrders" }
  /** "↩ Resgatar" of an order: the plan of its redemption and its review. */
  | { type: "limitRedeem"; order: string }
  /** "🧹 Vender mesmo assim": the review of one token the automatic
   * sweep's value lock held. */
  | { type: "sweepForce"; mint: string }
  /** "🔒 Não vender X" / "🔓 Vender X" on a position: one token of its pool
   * joins or leaves the list no sweep sells. The tap says which of the two
   * (never a toggle: an old card cannot undo what it does not show). */
  | { type: "keep"; ref: string; side: "x" | "y"; on: boolean }
  /** "💸 Taxas ao sair por cima: on/off" on a position. The tap says which
   * of the two, like the one above (an old card never undoes a choice). */
  | { type: "feesAbove"; ref: string; on: boolean }
  /** "💸 Coletar na faixa" of a position: its screen (fees-in-range.ts). */
  | { type: "feesInRange"; ref: string }
  /** On it: X from FEES_IN_RANGE_CHOICES (index), or off (null). The tap
   * says which, never a toggle. */
  | { type: "feesInRangeSet"; ref: string; index: number | null }
  /** On it: "♻️ Reinvestir" on or off (the tap says which, never a
   * toggle): put the claim back into the position instead of selling. */
  | { type: "feesInRangeReinvest"; ref: string; on: boolean }
  /** "⏰ Lembrar" of a position (telegram-reminders.ts): its screen. */
  | { type: "remind"; ref: string }
  /** On it: a time (minutes, one of REMINDER_CHOICES) or "✖ Tirar
   * lembrete" (null). Only a message later: nothing is sent to the chain. */
  | { type: "remindSet"; ref: string; minutes: ReminderMinutes | null }
  /** "💵 Entrada" of a position (position-entry.ts): its screen. */
  | { type: "entry"; ref: string }
  /** On it: "✏️ Em US$" / "✏️ Em SOL" (asks for the typed amount). */
  | { type: "entryType"; ref: string; currency: "usd" | "sol" }
  /** On it: "🧹 Limpar" (back to the calculated PnL). */
  | { type: "entryClear"; ref: string }
  /** On it: "✅ Usar sugestão" (the bot's purchase before the opening). */
  | { type: "entrySuggest"; ref: string }
  /** Ajustes: one token leaves that list, by mint. */
  | { type: "keepRemove"; mint: string }
  /** Ajustes, only while the list cannot be read: start it over, empty. */
  | { type: "keepReset" }
  | { type: "pause" }
  | { type: "resume" }
  /** "▶️ Retomar as N": the rules still paused after the global resume. */
  | { type: "resumeRules" }
  | { type: "position"; ref: string }
  /** The card of a saved wallet's position (telegram-menu-outside.ts), by a
   * ref of its own: it only reads. */
  | { type: "outside"; ref: string }
  /** A part of the position's buttons on their own screen ("💸 Taxas",
   * "⚙️ Mais"): the card keeps only the main ones. */
  | { type: "positionSection"; ref: string; section: PositionSection }
  | { type: "reshape"; ref: string }
  | { type: "reshapeGo"; ref: string; strategy: Strategy }
  /** "🔄 Rebalancear agora" of an Auto Grid position: the review
   * with the preview (nothing is sent before its ✅ Executar). */
  | { type: "rebalanceNow"; ref: string }
  /** "➖ Tirar metade" and "↕️ Mover faixa" of a plain position's "⚙️
   * Mais": each one's review (nothing is sent before its ✅ Executar;
   * never sent from a ⚡ tap). */
  | { type: "removeHalf"; ref: string }
  | { type: "moveRange"; ref: string }
  /** "💱 Fechar e vender" of an Auto Grid position: the review with
   * the preview (the rule ends and the token is sold only after its
   * ✅ Executar; never sent from a ⚡ tap). */
  | { type: "exitSell"; ref: string }
  /** "🔄 Rebalancear agora" of an Auto Grid dual: the screen that asks the
   * shape (the opening's by default); nothing is planned yet. */
  | { type: "dualRebalance"; ref: string }
  /** ...and the shape picked (absent: the opening's): the review with the
   * preview, as the Auto Grid's (never sent from a ⚡ tap). */
  | { type: "dualRebalanceGo"; ref: string; shape?: DualShapeChoice }
  /** "⬆ Cima" / "⬇ Baixo" of an Auto Grid dual: the tap says what it asks
   * for (on or off), never a toggle, like "Taxas ao sair". */
  | { type: "dualDirection"; ref: string; side: "up" | "down"; on: boolean }
  /** "⏸ Pausar" (on) / "▶️ Retomar" (off) of an Auto Grid dual. */
  | { type: "dualPause"; ref: string; on: boolean }
  /** "🔁 Rebalanceamento automático" of an Auto Grid dual: the tap carries the
   * state it asks for (never a toggle); it moves no capital. */
  | { type: "dualAuto"; ref: string; on: boolean }
  /** "🔁 Ativar Auto Grid" of a position that has none (its "🤖
   * Automações"): the screen of its choice, with the defaults of its range.
   * Nothing is read from the chain or written. */
  | { type: "gridOn"; ref: string }
  /** A chip of that screen: the same screen with `draft` (every button of it
   * carries the whole choice it shows). */
  | { type: "gridOnSet"; ref: string; draft: GridOnDraft }
  /** "🔎 Revisar": the engine's preview of that choice (a read only), with
   * "✅ Ativar" when nothing refuses it. */
  | { type: "gridOnReview"; ref: string; draft: GridOnDraft }
  /** "✅ Ativar" of that review: the Auto Grid on, with `draft`, on the
   * range the review showed (refused if it changed). Nothing is sent. */
  | {
      type: "gridOnGo";
      ref: string;
      draft: GridOnDraft;
      /** The review's range, side, first move and time (enableAutoGrid
       * refuses it when the price changed it, or past two minutes). */
      expected: AutoGridActivationExpected;
    }
  /** "➕ Adicionar": the screen that asks the distribution and the SOL
   * amount of a deposit into an open position. */
  | { type: "add"; ref: string }
  /** On that screen: another distribution (same screen, redrawn). */
  | { type: "addStrategy"; ref: string; strategy: Strategy }
  /** index into OPEN_AMOUNT_CHOICES: the amount opens the review. */
  | { type: "addAmount"; ref: string; index: number }
  /** "Máx X": the spendable balance shown on that screen. */
  | { type: "addMax"; ref: string }
  | { type: "addType"; ref: string }
  /** "➕ Adicionar o restante" of an opening ended as partial (`ref`: the
   * opening): a review of what did not enter, into the position's range. */
  | { type: "addRest"; ref: string }
  /** The follower's screen of a position (what it does, and its chips). */
  /** The toggle of a card from before that screen existed: the screen,
   * and a toast saying the rule is still on. */
  | { type: "followOld"; ref: string }
  | { type: "follow"; ref: string }
  /** "✅ Desligar": Acompanhar off confirmed while farming. */
  | { type: "followOff"; ref: string }
  /** A chip of the follower's screen: the same screen with `draft`. Every
   * button of that screen carries the whole choice it shows, so what
   * "Salvar"/"Ligar" writes is what its own card says. */
  | { type: "followSet"; ref: string; draft: FollowTriggerSettings }
  /** "✏️": type the percent (p), the minutes (t) or the distance (g). */
  | {
      type: "followType";
      ref: string;
      field: FollowField;
      draft: FollowTriggerSettings;
    }
  /** "✅ Salvar" (rule on: applied now) / "▶️ Ligar" (a review). */
  | { type: "followSave"; ref: string; draft: FollowTriggerSettings }
  /** "⏸ Desligar" of the follower's screen. */
  | { type: "followStop"; ref: string }
  | { type: "tpsl"; ref: string }
  | { type: "tpChip"; ref: string; value: number }
  /** value null = "Sem SL". */
  | { type: "slChip"; ref: string; value: number | null }
  /** "PnL realizável: on/off" of the TP/SL screen. */
  | { type: "tpReal"; ref: string }
  | { type: "tpType"; ref: string }
  /** "📈 Trailing: on/off" of the TP/SL screen, and its typed values. */
  | { type: "tpTrail"; ref: string }
  | { type: "tpMore"; ref: string }
  | { type: "tpTrailType"; ref: string }
  /** One number of the trailing: activation ("a"), giveback ("g") or the
   * minimum lock ("l"; value null = "Sem trava"). */
  | { type: "trailChip"; ref: string; field: TrailField; value: number | null }
  /** An exit by time of the TP/SL screen: one of its chips, or (value
   * null) its switch. */
  | { type: "timeChip"; ref: string; field: TimeField; value: number | null }
  | { type: "tpOff"; ref: string }
  | { type: "tpSave"; ref: string }
  | { type: "close"; ref: string }
  | { type: "zapOut"; ref: string }
  /** "🪙 Coletar" / "💸 Coletar + vender" (`claimSell`). */
  | { type: "claim"; ref: string }
  | { type: "claimSell"; ref: string }
  | { type: "mute"; ref: string }
  | { type: "opStatus"; ref: string }
  | { type: "retry"; ref: string }
  | { type: "slippage"; ref: string }
  | { type: "undo"; ref: string }
  | { type: "open" }
  /** index into OPEN_AMOUNT_CHOICES. */
  | { type: "amount"; wizard: string; index: number }
  /** "Máx X": the spendable balance shown on the amount step. */
  | { type: "amountMax"; wizard: string }
  | { type: "amountType"; wizard: string }
  | { type: "widthType"; wizard: string }
  | { type: "pickPool"; wizard: string; index: number }
  | { type: "width"; wizard: string; widthPercent: number }
  | { type: "strategy"; wizard: string; strategy: Strategy }
  | { type: "followToggle"; wizard: string }
  /** Next to it, while on: the next percent, minutes or distance of this
   * opening's follower (each tap takes the next choice). */
  | { type: "followPct"; wizard: string }
  | { type: "followMin"; wizard: string }
  | { type: "followGlue"; wizard: string }
  | { type: "tpslToggle"; wizard: string }
  /** "💸 Taxas ao sair por cima" of the opening being reviewed. */
  | { type: "feesToggle"; wizard: string }
  /** Room above the price of this opening: each tap takes the next choice. */
  | { type: "aboveNext"; wizard: string }
  | { type: "repeat"; wizard: string }
  /** "⚡ Padrão": the Ajustes opening defaults, straight to the review. */
  | { type: "useDefault"; wizard: string }
  | { type: "back"; wizard: string }
  | { type: "cancel"; wizard: string }
  /** "🖼 Card PnL": the open position's card, or the closed one's (its
   * latest completed close), as a new photo. */
  | { type: "card"; ref: string; closed: boolean }
  /** On the card: "🔁 Outro meme" (same unit). */
  | { type: "cardMeme"; ref: string; closed: boolean; unit: CardUnit }
  /** On the card: "💲 Em $" / "◎ Em SOL"; `meme` (PNL_MEMES index) stays
   * when the mood does. */
  | {
      type: "cardUnit";
      ref: string;
      closed: boolean;
      unit: CardUnit;
      meme?: number;
    }
  | { type: "cardHide" }
  /** "🖼 Faixa": the picture of the open position's range, as a new photo. */
  | { type: "rangePicture"; ref: string }
  /** "🔁 Abrir de novo": the wizard with what a closed position was opened
   * with, straight to its review (telegram-bot-reopen.ts). */
  | { type: "reopen"; ref: string };
export type CardUnit = "sol" | "usd";
export type FollowField = "p" | "t" | "g";
/** The choice of "🔁 Ativar Auto Grid" a button carries. */
export type GridOnDraft = AutoGridActivationDraft;
/** "10_10_3_0": a 10% trigger, rebuild at 1% (in tenths) or 3 min, no
 * histerese, Bid-Ask; "s10_10_3_0": the same in Bid-Ask + Spot (one letter:
 * the widest "✅ Ativar" of a 16-character ref takes 63 of the 64 bytes). */
export const gridOnDraftCode = (draft: GridOnDraft) =>
  `${draft.shape === "bidask-spot" ? "s" : ""}${draft.triggerPercent}_${Math.round(draft.rebuildAbovePercent * 10)}_${draft.rebuildAboveMinutes}_${draft.hysteresisBins}`;
const GRID_ON_DRAFT = String.raw`(s?)([1-9]\d?)_([1-9]\d{0,2})_(0|[1-9]\d{0,3})_(0|[1-9]\d{0,2})`;
/** Strict: only values the engine accepts (autoGridActivationSchema's
 * bounds; the engine checks the rest again). */
function gridOnDraftOf(match: RegExpExecArray | null): GridOnDraft | null {
  if (!match) return null;
  const draft: GridOnDraft = {
    triggerPercent: Number(match[2]),
    rebuildAbovePercent: Number(match[3]) / 10,
    rebuildAboveMinutes: Number(match[4]),
    hysteresisBins: Number(match[5]),
    ...(match[1] ? { shape: "bidask-spot" as const } : {}),
  };
  return (AUTO_GRID_PRICE_TRIGGERS as readonly number[]).includes(
    draft.triggerPercent,
  ) &&
    draft.rebuildAbovePercent >= AUTO_GRID_REBUILD_PERCENT_MIN &&
    draft.rebuildAbovePercent <= AUTO_GRID_REBUILD_PERCENT_MAX &&
    draft.rebuildAboveMinutes <= AUTO_GRID_REBUILD_MINUTES_MAX &&
    draft.hysteresisBins <= AUTO_GRID_HYSTERESIS_MAX_BINS
    ? draft
    : null;
}
/** The side of the price and the first move a review showed, one letter
 * (a = above, i = inside, b = below; upper case: it moves at the first look). */
const GRID_ON_OUTCOME_CODE: Record<
  AutoGridActivationExpected["side"],
  Record<AutoGridActivationExpected["firstMove"], string>
> = {
  above: { none: "a", rebuild: "A", redistribute: "x" },
  in: { none: "i", rebuild: "x", redistribute: "x" },
  below: { none: "b", rebuild: "x", redistribute: "B" },
};
const GRID_ON_OUTCOMES: Record<
  string,
  Pick<AutoGridActivationExpected, "side" | "firstMove">
> = {
  a: { side: "above", firstMove: "none" },
  A: { side: "above", firstMove: "rebuild" },
  i: { side: "in", firstMove: "none" },
  b: { side: "below", firstMove: "none" },
  B: { side: "below", firstMove: "redistribute" },
};
export const parseGridOnDraft = (code: string | undefined) =>
  gridOnDraftOf(new RegExp(`^${GRID_ON_DRAFT}$`).exec(code ?? ""));
/** "500_5_1": 5%, 5 min, 1 bin (the percent in hundredths). */
export const followDraftCode = (draft: FollowTriggerSettings) =>
  `${Math.round(draft.thresholdPercent * 100)}_${draft.outMinutes}_${draft.gap}`;
/** Strict: only what the engine itself accepts (followTriggerSchema). */
export function parseFollowDraft(
  code: string | undefined,
): FollowTriggerSettings | null {
  const match = /^([1-9]\d{1,3})_(0|[1-9]\d{0,3})_([1-9]\d{0,3})$/.exec(
    code ?? "",
  );
  if (!match) return null;
  const parsed = followTriggerSchema.safeParse({
    thresholdPercent: Number(match[1]) / 100,
    outMinutes: Number(match[2]),
    gap: Number(match[3]),
  });
  return parsed.success ? (parsed.data as FollowTriggerSettings) : null;
}
/** A decoded tap: `fresh` renders in a new message (buttons of a
 * notification or summary), `refresh` answers with "Atualizado HH:MM",
 * `fast`: the button was drawn on a screen that said ⚡ Modo rápido was on
 * (`menuData.fast`). */
export type MenuTap = MenuAction & {
  fresh?: true;
  refresh?: true;
  fast?: true;
};

export const menuData = {
  home: () => "m:h",
  ladders: () => "m:L",
  ladder: (ladder: string, tab = 0) => `m:Lv:${ladder}:${tab}`,
  ladderOpen: (ladder: string, rebuilds: number, part: number) =>
    `m:Lo:${ladder}:${rebuilds}_${part}`,
  ladderPause: (ladder: string, on: boolean) =>
    `m:${on ? "Lp" : "Lr"}:${ladder}`,
  ladderEnd: (ladder: string) => `m:Le:${ladder}`,
  ladderEndGo: (ladder: string) => `m:Lx:${ladder}`,
  floor: (ref: string, width?: number) =>
    width === undefined ? `m:Fv:${ref}` : `m:Fv:${ref}:${width}`,
  floorOpen: (ref: string, width: number, minBin: number, lamports: string) =>
    `m:Fo:${ref}:${width}_${minBin}_${lamports}`,
  more: () => "m:mo",
  performance: () => "m:pf",
  collapse: () => "m:x",
  noop: () => "m:nop",
  pools: (page = 0) => `m:p:${page}`,
  pick: (mode: PickMode, page = 0) =>
    `m:k:${mode === "tpsl" ? "t" : "f"}:${page}`,
  ops: (page = 0) => (page ? `m:o:${page}` : "m:o"),
  opDetail: (ref: string) => `m:od:${ref}`,
  opCancel: (ref: string) => `m:oc:${ref}`,
  opCancelGo: (ref: string) => `m:ox:${ref}`,
  opResume: (ref: string) => `m:or:${ref}`,
  opReview: (ref: string) => `m:oq:${ref}`,
  opReviewGo: (ref: string) => `m:og:${ref}`,
  status: () => "m:s",
  help: () => "m:a",
  prefs: (section?: PrefsSection) => (section ? `m:j:${section}` : "m:j"),
  prefsSet: (field: PrefsField, index: number) => `m:js:${field}:${index}`,
  actions: () => "m:g",
  bulk: (mode: TelegramBulkMode) =>
    mode === "zapout" ? "m:gz" : mode === "claim" ? "m:gk" : "m:gc",
  sweep: () => "m:gs",
  limitTokens: () => "m:lvs",
  limitToken: (mint: string, target?: number, share?: number) =>
    target === undefined || share === undefined
      ? `m:lvt:${mint}`
      : `m:lvt:${mint}:${target}:${share}`,
  limitPlan: (mint: string, target: number, share: number) =>
    `m:lvp:${mint}:${target}:${share}`,
  limitOrders: () => "m:lvo",
  limitRedeem: (order: string) => `m:lvr:${order}`,
  sweepForce: (mint: string) => `m:gf:${mint}`,
  keep: (ref: string, side: "x" | "y", on: boolean) =>
    `m:${on ? "kn" : "kf"}:${ref}:${side}`,
  keepRemove: (mint: string) => `m:kx:${mint}`,
  keepReset: () => "m:kz",
  feesAbove: (ref: string, on: boolean) => `m:${on ? "xn" : "xf"}:${ref}`,
  feesInRange: (ref: string) => `m:ir:${ref}`,
  remind: (ref: string) => `m:rm:${ref}`,
  remindSet: (ref: string, minutes: ReminderMinutes | null) =>
    `m:rx:${ref}:${minutes ?? 0}`,
  entry: (ref: string) => `m:en:${ref}`,
  entryType: (ref: string, currency: "usd" | "sol") =>
    `m:${currency === "usd" ? "eu" : "es"}:${ref}`,
  entryClear: (ref: string) => `m:ex:${ref}`,
  entrySuggest: (ref: string) => `m:eg:${ref}`,
  feesInRangeSet: (ref: string, index: number | null) =>
    `m:is:${ref}:${index ?? "x"}`,
  feesInRangeReinvest: (ref: string, on: boolean) =>
    `m:ri:${ref}:${on ? 1 : 0}`,
  pause: () => "m:gp",
  resume: () => "m:gr",
  resumeRules: () => "m:gq",
  position: (ref: string) => `m:v:${ref}`,
  outside: (ref: string) => `m:ov:${ref}`,
  positionSection: (ref: string, section: PositionSection) =>
    `m:${{ fees: "vf", auto: "va", more: "vm" }[section]}:${ref}`,
  reshape: (ref: string) => `m:r:${ref}`,
  rebalanceNow: (ref: string) => `m:rn:${ref}`,
  removeHalf: (ref: string) => `m:rh:${ref}`,
  moveRange: (ref: string) => `m:mv:${ref}`,
  exitSell: (ref: string) => `m:xs:${ref}`,
  dualRebalance: (ref: string) => `m:yb:${ref}`,
  dualRebalanceGo: (ref: string, shape?: DualShapeChoice) =>
    `m:yr:${ref}:${dualShapeCode(shape)}`,
  dualDirection: (ref: string, side: "up" | "down", on: boolean) =>
    `m:yd:${ref}:${side === "up" ? "u" : "d"}${on ? 1 : 0}`,
  dualPause: (ref: string, on: boolean) => `m:${on ? "yp" : "yq"}:${ref}`,
  dualAuto: (ref: string, on: boolean) => `m:${on ? "ya" : "yz"}:${ref}`,
  gridOn: (ref: string) => `m:ga:${ref}`,
  gridOnSet: (ref: string, draft: GridOnDraft) =>
    `m:gb:${ref}:${gridOnDraftCode(draft)}`,
  gridOnReview: (ref: string, draft: GridOnDraft) =>
    `m:gv:${ref}:${gridOnDraftCode(draft)}`,
  gridOnGo: (
    ref: string,
    draft: GridOnDraft,
    expected: AutoGridActivationExpected,
  ) =>
    `m:gy:${ref}:${gridOnDraftCode(draft)}_${expected.minBin}_${expected.maxBin}_${GRID_ON_OUTCOME_CODE[expected.side][expected.firstMove]}_${Math.floor(expected.at / 1000).toString(36)}`,
  reshapeGo: (ref: string, strategy: Strategy) =>
    `m:rg:${ref}:${strategyCode(strategy)}`,
  add: (ref: string) => `m:ad:${ref}`,
  addStrategy: (ref: string, strategy: Strategy) =>
    `m:as:${ref}:${strategyCode(strategy)}`,
  addAmount: (ref: string, index: number) => `m:aa:${ref}:${index}`,
  addMax: (ref: string) => `m:am:${ref}`,
  addType: (ref: string) => `m:ai:${ref}`,
  addRest: (ref: string) => `m:ar:${ref}`,
  follow: (ref: string) => `m:fs:${ref}`,
  followOff: (ref: string) => `m:fo:${ref}`,
  followSet: (ref: string, draft: FollowTriggerSettings) =>
    `m:fc:${ref}:${followDraftCode(draft)}`,
  followType: (ref: string, field: FollowField, draft: FollowTriggerSettings) =>
    `m:ft:${ref}:${field}_${followDraftCode(draft)}`,
  followSave: (ref: string, draft: FollowTriggerSettings) =>
    `m:fv:${ref}:${followDraftCode(draft)}`,
  followStop: (ref: string) => `m:fx:${ref}`,
  tpsl: (ref: string) => `m:t:${ref}`,
  tpChip: (ref: string, value: number) => `m:tt:${ref}:${value}`,
  slChip: (ref: string, value: number | null) => `m:ts:${ref}:${value ?? 0}`,
  tpReal: (ref: string) => `m:tr:${ref}`,
  tpType: (ref: string) => `m:ti:${ref}`,
  tpTrail: (ref: string) => `m:tg:${ref}`,
  tpMore: (ref: string) => `m:tm:${ref}`,
  tpTrailType: (ref: string) => `m:tj:${ref}`,
  trailChip: (ref: string, field: TrailField, value: number | null) =>
    `m:${TRAIL_HEADS[field]}:${ref}:${value ?? 0}`,
  timeChip: (ref: string, field: TimeField, value: number | null) =>
    `m:${TIME_HEADS[field]}:${ref}:${value ?? 0}`,
  tpOff: (ref: string) => `m:to:${ref}`,
  tpSave: (ref: string) => `m:tv:${ref}`,
  close: (ref: string) => `m:c:${ref}`,
  zapOut: (ref: string) => `m:z:${ref}`,
  claim: (ref: string) => `m:cl:${ref}`,
  claimSell: (ref: string) => `m:cs:${ref}`,
  mute: (ref: string) => `m:mu:${ref}`,
  opStatus: (ref: string) => `m:os:${ref}`,
  retry: (ref: string) => `m:rt:${ref}`,
  slippage: (ref: string) => `m:rs:${ref}`,
  undo: (ref: string) => `m:u:${ref}`,
  open: () => "m:w",
  amount: (wizard: string, index: number) => `m:wa:${wizard}:${index}`,
  amountMax: (wizard: string) => `m:wm:${wizard}`,
  amountType: (wizard: string) => `m:wi:${wizard}`,
  widthType: (wizard: string) => `m:wo:${wizard}`,
  pickPool: (wizard: string, index: number) => `m:wp:${wizard}:${index}`,
  width: (wizard: string, value: number) => `m:ww:${wizard}:${value}`,
  strategy: (wizard: string, strategy: Strategy) =>
    `m:wz:${wizard}:${strategyCode(strategy)}`,
  followToggle: (wizard: string) => `m:wf:${wizard}`,
  followPct: (wizard: string) => `m:wh:${wizard}`,
  followMin: (wizard: string) => `m:wj:${wizard}`,
  followGlue: (wizard: string) => `m:wk:${wizard}`,
  tpslToggle: (wizard: string) => `m:wt:${wizard}`,
  feesToggle: (wizard: string) => `m:wg:${wizard}`,
  aboveNext: (wizard: string) => `m:wu:${wizard}`,
  repeat: (wizard: string) => `m:wq:${wizard}`,
  useDefault: (wizard: string) => `m:wd:${wizard}`,
  back: (wizard: string) => `m:wb:${wizard}`,
  cancel: (wizard: string) => `m:wx:${wizard}`,
  card: (ref: string, closed = false) => `m:${closed ? "pk" : "pc"}:${ref}`,
  cardMeme: (ref: string, closed: boolean, unit: CardUnit) =>
    `m:pm:${ref}:${closed ? "c" : "o"}${unit === "usd" ? "u" : "s"}`,
  cardUnit: (ref: string, closed: boolean, unit: CardUnit, meme?: number) =>
    `m:pu:${ref}:${closed ? "c" : "o"}${unit === "usd" ? "u" : "s"}${meme ?? "-"}`,
  cardHide: () => "m:ph",
  rangePicture: (ref: string) => `m:rp:${ref}`,
  reopen: (ref: string) => `m:ro:${ref}`,
  /** Same action, rendered in a new message. */
  fresh: (data: string) => `m:n:${data.slice(2)}`,
  /** Same screen, answered with an "Atualizado" toast. */
  refresh: (data: string) => `m:rf:${data.slice(2)}`,
  /** Same action, from a button drawn while ⚡ Modo rápido was on, on a
   * screen that says so: only such a tap may skip the review (a card drawn
   * before the switch was turned on still reviews). Too long to carry the
   * mark: the plain action (the review). */
  fast: (data: string) => {
    const marked = `m:fq:${data.slice(2)}`;
    return marked.length <= CALLBACK_DATA_LIMIT ? marked : data;
  },
};
/** The action without the ⚡ Modo rápido mark: what "🔁 Tentar de novo"
 * repeats (a screen that does not say it never sends without a review). */
export const withoutFast = (data: string) =>
  data.startsWith("m:fq:") ? `m:${data.slice(5)}` : data;

const ID = /^[A-Za-z0-9_-]{8,43}$/;
const PREFS_SECTIONS = new Set([
  "x",
  "a",
  "s",
  "p",
  "o",
  "t",
  "n",
  "d",
  "v",
  "f",
  "e",
]);
/** Strict decoder: anything not produced by menuData is null. */
export function parseMenuData(data: string | undefined): MenuTap | null {
  if (
    !data ||
    data.length > CALLBACK_DATA_LIMIT ||
    !/^m:[A-Za-z0-9_:-]+$/.test(data)
  )
    return null;
  const parts = data.split(":").slice(1);
  if (parts[0] === "fq") {
    const inner = decode(parts.slice(1));
    return inner ? { ...inner, fast: true } : null;
  }
  if (parts[0] === "n" || parts[0] === "rf") {
    const inner = decode(parts.slice(1));
    return inner
      ? {
          ...inner,
          ...(parts[0] === "n" ? { fresh: true } : { refresh: true }),
        }
      : null;
  }
  return decode(parts);
}
function decode(parts: string[]): MenuAction | null {
  const [head, a, b] = parts;
  const count = parts.length;
  const page = (value: string | undefined) =>
    value !== undefined && /^\d{1,3}$/.test(value) ? Number(value) : undefined;
  const plain: Record<string, MenuAction> = {
    h: { type: "home" },
    mo: { type: "more" },
    pf: { type: "performance" },
    L: { type: "ladders" },
    x: { type: "collapse" },
    nop: { type: "noop" },
    o: { type: "ops" },
    s: { type: "status" },
    a: { type: "help" },
    w: { type: "open" },
    j: { type: "prefs" },
    g: { type: "actions" },
    gz: { type: "bulk", mode: "zapout" },
    gc: { type: "bulk", mode: "close" },
    gk: { type: "bulk", mode: "claim" },
    gs: { type: "sweep" },
    lvs: { type: "limitTokens" },
    lvo: { type: "limitOrders" },
    gp: { type: "pause" },
    gr: { type: "resume" },
    gq: { type: "resumeRules" },
    kz: { type: "keepReset" },
    ph: { type: "cardHide" },
  };
  // Own keys only: "constructor" or "__proto__" are not actions.
  const own = (table: object, key: string | undefined) =>
    key !== undefined && Object.hasOwn(table, key);
  if (count === 1) return own(plain, head) ? plain[head] : null;
  if (head === "p" && count === 2) {
    const value = page(a);
    return value === undefined ? null : { type: "pools", page: value };
  }
  if (head === "gf" && count === 2)
    return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a)
      ? { type: "sweepForce", mint: a }
      : null;
  if (head === "lvt" || head === "lvp" || head === "lvr") {
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a)) return null;
    if (head === "lvr")
      return count === 2 ? { type: "limitRedeem", order: a } : null;
    const target = LIMIT_SALE_TARGETS.find((t) => String(t) === b);
    const share = LIMIT_SALE_SHARES.find((t) => String(t) === parts[3]);
    if (head === "lvt" && count === 2) return { type: "limitToken", mint: a };
    if (count !== 4 || target === undefined || share === undefined) return null;
    return head === "lvt"
      ? { type: "limitToken", mint: a, target, share }
      : { type: "limitPlan", mint: a, target, share };
  }
  if (head === "kx" && count === 2)
    return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a)
      ? { type: "keepRemove", mint: a }
      : null;
  if (head === "o" && count === 2) {
    const value = page(a);
    return value === undefined || !value ? null : { type: "ops", page: value };
  }
  if (head === "k" && count === 3 && (a === "t" || a === "f")) {
    const value = page(b);
    return value === undefined
      ? null
      : { type: "pick", mode: a === "t" ? "tpsl" : "follow", page: value };
  }
  if (head === "j" && count === 2)
    return PREFS_SECTIONS.has(a)
      ? { type: "prefs", section: a as PrefsSection }
      : null;
  if (head === "js" && count === 3) {
    if (!own(PREFS_FIELDS, a)) return null;
    const size = PREFS_FIELDS[a as PrefsField];
    if (!/^(0|[1-9]\d?)$/.test(b) || Number(b) >= size) return null;
    return { type: "prefsSet", field: a as PrefsField, index: Number(b) };
  }
  if (!ID.test(a ?? "")) return null;
  if (head === "Lv" && count === 3 && /^[0-5]$/.test(b))
    return { type: "ladder", ladder: a, tab: Number(b) };
  if (head === "Lo" && count === 3) {
    const match = /^(\d{1,4})_([0-4])$/.exec(b);
    return match
      ? {
          type: "ladderOpen",
          ladder: a,
          rebuilds: Number(match[1]),
          part: Number(match[2]),
        }
      : null;
  }
  if (count === 2 && (head === "Lp" || head === "Lr"))
    return { type: "ladderPause", ladder: a, on: head === "Lp" };
  if (count === 2 && head === "Le") return { type: "ladderEnd", ladder: a };
  if (count === 2 && head === "Lx") return { type: "ladderEndGo", ladder: a };
  if (head === "Fv" && count === 2) return { type: "floor", ref: a };
  if (head === "Fv" && count === 3)
    return /^[1-9]\d{0,3}$/.test(b)
      ? { type: "floor", ref: a, width: Number(b) }
      : null;
  if (head === "Fo" && count === 3) {
    const match = /^([1-9]\d{0,3})_(-?\d{1,6})_(\d{1,20})$/.exec(b);
    return match
      ? {
          type: "floorOpen",
          ref: a,
          width: Number(match[1]),
          minBin: Number(match[2]),
          lamports: match[3],
        }
      : null;
  }
  if (count === 2 && (head === "pc" || head === "pk"))
    return { type: "card", ref: a, closed: head === "pk" };
  if (count === 2 && head === "rp") return { type: "rangePicture", ref: a };
  if (count === 2 && head === "ro") return { type: "reopen", ref: a };
  if (count === 2 && (head === "eu" || head === "es"))
    return {
      type: "entryType",
      ref: a,
      currency: head === "eu" ? "usd" : "sol",
    };
  if (count === 2 && (head === "xn" || head === "xf"))
    return { type: "feesAbove", ref: a, on: head === "xn" };
  if (count === 2 && (head === "yp" || head === "yq"))
    return { type: "dualPause", ref: a, on: head === "yp" };
  if (count === 2 && (head === "ya" || head === "yz"))
    return { type: "dualAuto", ref: a, on: head === "ya" };
  if (count === 2 && (head === "vf" || head === "va" || head === "vm"))
    return {
      type: "positionSection",
      ref: a,
      section: head === "vf" ? "fees" : head === "va" ? "auto" : "more",
    };
  const byRef: Record<string, MenuAction["type"]> = {
    v: "position",
    ov: "outside",
    r: "reshape",
    rn: "rebalanceNow",
    rh: "removeHalf",
    mv: "moveRange",
    yb: "dualRebalance",
    ga: "gridOn",
    xs: "exitSell",
    ad: "add",
    am: "addMax",
    ai: "addType",
    ar: "addRest",
    // "m:f:" was the on/off toggle of cards drawn before the follower had
    // a screen: told apart, so a tap on one never passes for a pause.
    f: "followOld",
    fs: "follow",
    fo: "followOff",
    fx: "followStop",
    t: "tpsl",
    tr: "tpReal",
    ti: "tpType",
    tg: "tpTrail",
    tm: "tpMore",
    tj: "tpTrailType",
    to: "tpOff",
    tv: "tpSave",
    c: "close",
    z: "zapOut",
    cl: "claim",
    cs: "claimSell",
    mu: "mute",
    os: "opStatus",
    od: "opDetail",
    oc: "opCancel",
    ox: "opCancelGo",
    or: "opResume",
    oq: "opReview",
    og: "opReviewGo",
    rt: "retry",
    rs: "slippage",
    u: "undo",
    ir: "feesInRange",
    en: "entry",
    rm: "remind",
    ex: "entryClear",
    eg: "entrySuggest",
  };
  if (count === 2 && own(byRef, head))
    return { type: byRef[head], ref: a } as MenuAction;
  const byWizard: Record<string, MenuAction["type"]> = {
    wm: "amountMax",
    wd: "useDefault",
    wi: "amountType",
    wo: "widthType",
    wf: "followToggle",
    wh: "followPct",
    wj: "followMin",
    wk: "followGlue",
    wt: "tpslToggle",
    wg: "feesToggle",
    wu: "aboveNext",
    wq: "repeat",
    wb: "back",
    wx: "cancel",
  };
  if (count === 2 && own(byWizard, head))
    return { type: byWizard[head], wizard: a } as MenuAction;
  if (count !== 3 || b === undefined) return null;
  if ((head === "kn" || head === "kf") && (b === "x" || b === "y"))
    return { type: "keep", ref: a, side: b, on: head === "kn" };
  if (head === "yr" && own(DUAL_SHAPE_CODES, b)) {
    const shape = DUAL_SHAPE_CODES[b];
    return {
      type: "dualRebalanceGo",
      ref: a,
      ...(shape === "opening" ? {} : { shape }),
    };
  }
  if (head === "yd" && /^[ud][01]$/.test(b))
    return {
      type: "dualDirection",
      ref: a,
      side: b[0] === "u" ? "up" : "down",
      on: b[1] === "1",
    };
  if (head === "ri")
    return b === "1" || b === "0"
      ? { type: "feesInRangeReinvest", ref: a, on: b === "1" }
      : null;
  if (head === "is")
    return b === "x"
      ? { type: "feesInRangeSet", ref: a, index: null }
      : /^\d$/.test(b) && Number(b) < FEES_IN_RANGE_CHOICES.length
        ? { type: "feesInRangeSet", ref: a, index: Number(b) }
        : null;
  if (head === "gb" || head === "gv") {
    const draft = parseGridOnDraft(b);
    return draft
      ? { type: head === "gb" ? "gridOnSet" : "gridOnReview", ref: a, draft }
      : null;
  }
  if (head === "gy") {
    const match = new RegExp(
      String.raw`^${GRID_ON_DRAFT}_(-?\d{1,6})_(-?\d{1,6})_([aAibB])_([0-9a-z]{1,8})$`,
    ).exec(b);
    const draft = gridOnDraftOf(match);
    const expected = match && {
      minBin: Number(match[6]),
      maxBin: Number(match[7]),
      ...GRID_ON_OUTCOMES[match[8]],
      at: parseInt(match[9], 36) * 1000,
    };
    return draft && expected && expected.minBin <= expected.maxBin
      ? { type: "gridOnGo", ref: a, draft, expected }
      : null;
  }
  if (head === "fc" || head === "fv") {
    const draft = parseFollowDraft(b);
    return draft
      ? { type: head === "fc" ? "followSet" : "followSave", ref: a, draft }
      : null;
  }
  if (head === "ft") {
    const field = b.slice(0, 1);
    const draft = b[1] === "_" ? parseFollowDraft(b.slice(2)) : null;
    return draft && (field === "p" || field === "t" || field === "g")
      ? { type: "followType", ref: a, field, draft }
      : null;
  }
  if (head === "rg" && own(STRATEGY_CODES, b))
    return { type: "reshapeGo", ref: a, strategy: STRATEGY_CODES[b] };
  if (head === "as" && own(STRATEGY_CODES, b))
    return { type: "addStrategy", ref: a, strategy: STRATEGY_CODES[b] };
  if (head === "aa" && /^\d$/.test(b) && Number(b) < OPEN_AMOUNT_CHOICES.length)
    return { type: "addAmount", ref: a, index: Number(b) };
  if (head === "wz" && own(STRATEGY_CODES, b))
    return { type: "strategy", wizard: a, strategy: STRATEGY_CODES[b] };
  if (head === "tt") {
    const value = TP_CHIPS.find((v) => String(v) === b);
    return value === undefined ? null : { type: "tpChip", ref: a, value };
  }
  if (head === "ts") {
    if (b === "0") return { type: "slChip", ref: a, value: null };
    const value = SL_CHIPS.find((v) => String(v) === b);
    return value === undefined ? null : { type: "slChip", ref: a, value };
  }
  for (const field of ["a", "g", "l"] as const)
    if (head === TRAIL_HEADS[field]) {
      if (field === "l" && b === "0")
        return { type: "trailChip", ref: a, field, value: null };
      const value = TRAIL_CHIPS[field].find((v) => String(v) === b);
      return value === undefined
        ? null
        : { type: "trailChip", ref: a, field, value };
    }
  if (head === "rx" && count === 3) {
    if (b === "0") return { type: "remindSet", ref: a, minutes: null };
    const minutes = REMINDER_CHOICES.find((v) => String(v) === b);
    return minutes === undefined
      ? null
      : { type: "remindSet", ref: a, minutes };
  }
  for (const field of ["o", "s", "h"] as const)
    if (head === TIME_HEADS[field]) {
      if (b === "0") return { type: "timeChip", ref: a, field, value: null };
      const value = TIME_CHIPS[field].find((v) => String(v) === b);
      return value === undefined
        ? null
        : { type: "timeChip", ref: a, field, value };
    }
  if (head === "wp" && /^\d$/.test(b) && Number(b) < TOKEN_POOL_LIMIT)
    return { type: "pickPool", wizard: a, index: Number(b) };
  if (head === "wa" && /^\d$/.test(b) && Number(b) < OPEN_AMOUNT_CHOICES.length)
    return { type: "amount", wizard: a, index: Number(b) };
  if (head === "ww" && /^[1-9]\d?$/.test(b))
    return { type: "width", wizard: a, widthPercent: Number(b) };
  const card = /^([oc])([su])(\d{1,3}|-)?$/.exec(b);
  if (card && (head === "pm" || head === "pu")) {
    const [, kind, unitCode, meme] = card;
    const closed = kind === "c";
    const unit: CardUnit = unitCode === "u" ? "usd" : "sol";
    if (head === "pm")
      return meme === undefined
        ? { type: "cardMeme", ref: a, closed, unit }
        : null;
    if (meme === undefined) return null;
    if (meme === "-") return { type: "cardUnit", ref: a, closed, unit };
    return Number(meme) < PNL_MEMES.length
      ? { type: "cardUnit", ref: a, closed, unit, meme: Number(meme) }
      : null;
  }
  return null;
}
const WRITES = new Set<MenuAction["type"]>([
  "ladderOpen",
  "floorOpen",
  "ladderPause",
  "ladderEndGo",
  "reshapeGo",
  "gridOnReview",
  "gridOnGo",
  "rebalanceNow",
  "removeHalf",
  "moveRange",
  "exitSell",
  "dualRebalanceGo",
  "dualDirection",
  "dualPause",
  "dualAuto",
  "addAmount",
  "addMax",
  "addRest",
  "followOff",
  "followSave",
  "followStop",
  "tpOff",
  "tpSave",
  "close",
  "zapOut",
  "claim",
  "claimSell",
  "amount",
  "amountMax",
  "repeat",
  "useDefault",
  "reopen",
  "bulk",
  "sweep",
  "sweepForce",
  "limitPlan",
  "limitRedeem",
  "pause",
  "resume",
  "resumeRules",
  "retry",
  "slippage",
  "undo",
  "opCancel",
  "opCancelGo",
  "opResume",
  "opReview",
  "opReviewGo",
]);
/** Taps that plan a review or change a rule (counted like commands, not
 * like navigation). */
export const isMenuWrite = (action: MenuAction) => WRITES.has(action.type);
const RENDERS = new Set<MenuAction["type"]>([
  "card",
  "cardMeme",
  "cardUnit",
  "rangePicture",
]);
/** Taps that draw an image (counted like commands: each one renders and
 * uploads a PNG). */
export const isMenuRender = (action: MenuAction) => RENDERS.has(action.type);
/** Writes that need the unlocked vault (pausing and cancelling what was
 * never sent only reduce risk). */
export const needsVault = (action: MenuAction) =>
  isMenuWrite(action) &&
  action.type !== "pause" &&
  // A ladder's pause moves no capital and signs nothing.
  action.type !== "ladderPause" &&
  // The dual's switches and its pause move no capital and sign nothing.
  action.type !== "dualDirection" &&
  action.type !== "dualPause" &&
  action.type !== "dualAuto" &&
  action.type !== "opCancel" &&
  action.type !== "opCancelGo";
