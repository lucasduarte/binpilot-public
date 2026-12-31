import { compactUsd, formatNumber } from "./display-format";
import {
  FOLLOW_MINUTES_CHOICES,
  FOLLOW_PERCENT_CHOICES,
} from "./range-follow-trigger";
import {
  DAILY_HOURS,
  NOTIFY_GROUPS,
  OPEN_AMOUNT_CHOICES,
  OPEN_WIDTH_CHOICES,
  AUTO_SWEEP_MINUTES,
  DAILY_HOUR_SUGGESTED,
  PNL_ALERT_CHOICES,
  HOLD_ALERT_HOURS,
  PRIORITY_CHOICES,
  SL_CHIPS,
  SLIPPAGE_CHOICES,
  STRATEGY_CHOICES,
  TP_CHIPS,
  TPSL_FEE_CHOICES,
  dailyMode,
  groupMode,
  nextNoticeMode,
  type TelegramPrefs,
} from "./telegram-prefs";
import {
  ENTRY_HOLDERS_CHOICES,
  ENTRY_TVL_CHOICES,
  FAST_OPEN_LABEL,
  MARKET_PRICE_CHECK_HELP,
  MARKET_PRICE_CHECK_LABEL,
  BIN_ARRAY_RULE_LINE,
  RECENT_EXIT_HOUR_CHOICES,
  type OpeningSettings,
} from "./opening-checks";
import { TRAILING_SUGGESTED, trailingError } from "./telegram-trailing";
import {
  type MenuAction,
  type PrefsField,
  type PrefsSection,
  TRAIL_CHIPS,
} from "./telegram-menu-codec";
import { isVolumeAlertField } from "./telegram-menu-prefs";
import { trailingWith } from "./telegram-menu-tpsl";

/** What the fast mode does in the bot (the panel's own text says the
 * rest). */
export const FAST_OPEN_BOT_HELP =
  "Os botões das telas que mostram ⚡ Modo rápido saem direto, sem o card de revisão: abrir (o valor de SOL, ⚡ Repetir / ⚡ Padrão), encerrar, Zap Out, coletar, adicionar, reshape, Coletar + vender todas, varredura, retomar. Comandos digitados, ⚡ Zap Out todas e ⏹ Encerrar todas sempre mostram a revisão, e também uma abertura ou um depósito com aviso (pool, preço longe do mercado, saída recente do token).";
/** The line of a screen whose buttons send while it is on. */
export const FAST_ACTIONS_LINE = `${FAST_OPEN_LABEL}: sem revisão`;
/** The same on the position card, whose last line it shares. */
export const FAST_CARD_MARK = "⚡ Sem revisão";
/** ⚡ Modo rápido: a button that sends without its review is taken only
 * once its screen has been on display this long. Every such screen (the
 * position card and its sections, "➕ Adicionar", "♻️ Reshape", "⚠️ Ações",
 * the ➕ Abrir steps) is drawn in the message of the button that opened it,
 * and a double tap on that button lands on whatever row of the new screen
 * is there: an amount chip, a strategy, "🪙 Coletar" (the third row from
 * the bottom of an Auto Grid's "💸 Taxas", where the card had "💸 Taxas"),
 * "🧹 Vender tudo para SOL" (where the menu had "⚠️ Ações"). Which row that
 * is depends on the card's height, the client and where the chat is
 * anchored, so the guard is by time, not layout: a second tap of a double
 * tap comes well under a second after the first, and a tap meant for the
 * new screen comes after reading it. Same spirit as KEEP_CONFIRM_MS,
 * shorter: nothing is sent, the owner taps again. */
export const FAST_SETTLE_MS = 1_000;
export const FAST_TOO_SOON =
  "⚡ A tela acabou de abrir: nada foi enviado. Toque de novo para enviar.";
/** Buttons that change something on their first tap, with no review: the
 * switches and chips of a position, of its automations and of ⚙️ Ajustes,
 * "↩ Desfazer", a confirmation ("✅ Desligar", "🧹 Sim, resolver"). Like a ⚡
 * button, one is taken only once its screen has been on display
 * FAST_SETTLE_MS (the same wait, started by any redraw that moves the
 * buttons): each such screen is drawn in the message of the button that
 * opened it, or redrawn by the switch itself with the opposite one in its
 * place, and the second tap of a double tap lands on whatever is there now.
 * Nothing changes; the owner taps again. A new message drawn by a tap (a
 * notice's button) counts as a new screen too. A brake is never held:
 * neither "🛑 Pausar automações", nor the dual's "⏸ Pausar" (only its
 * "▶️ Retomar" waits, `isInstantTap`), nor an operation's "✖ Cancelar" (on a
 * partial run it is "🧹 Resolver pendência", which only asks: its "🧹 Sim,
 * resolver" waits), nor any exit or review (Encerrar, Zap Out, Fechar e
 * vender, ✅ Executar), except the "✅ Executar" of a review drawn by its
 * opener with nothing in between (the "▶️ Retomar" ones): REVIEW_TOO_SOON. */
export const INSTANT_TAPS = new Set<MenuAction["type"]>([
  "dualDirection",
  "gridOnGo",
  "dualAuto",
  "followStop",
  "followOff",
  "followSave",
  "feesAbove",
  "feesInRangeSet",
  "entryClear",
  "entrySuggest",
  // "⏰ Lembrar": a time, or "✖ Tirar lembrete", applies on its tap.
  "remindSet",
  "keep",
  "keepRemove",
  "keepReset",
  "tpOff",
  "tpSave",
  "prefsSet",
  "undo",
  "mute",
  "opCancelGo",
  // "✅ Abrir andar" is drawn in the message of "🪜 Próximo andar" (and of
  // its width chips): it waits for its screen like a switch.
  "floorOpen",
]);
export const isInstantTap = (action: MenuAction) =>
  INSTANT_TAPS.has(action.type) || (action.type === "dualPause" && !action.on);
/** Said after a redraw too (a chip that changes the screen restarts it). */
export const INSTANT_TOO_SOON =
  "A tela acabou de mudar: nada foi aplicado. Toque de novo para aplicar.";
/** "✅ Executar" of a "▶️ Retomar" review tapped under FAST_SETTLE_MS after it
 * appeared where its opener was: nothing runs, the review stays. */
export const REVIEW_TOO_SOON =
  "A revisão acabou de abrir: nada foi executado. Confira e toque de novo para executar.";
/** "⚠️ Ações" while it is on: the bulk exits keep their review. */
export const FAST_ACTIONS_BULK_LINE = `${FAST_OPEN_LABEL}: coletar e vender enviam direto; Zap Out e Encerrar mostram a revisão`;
/** "➕ Abertura": the recent exit warning, the bin array rule (fixed) and
 * the fast mode, as set. */
export const openingSettingsLines = (opening: OpeningSettings) => [
  `🕒 Aviso de saída recente: ${opening.recentExitHours ? `${opening.recentExitHours} h` : "off"}`,
  BIN_ARRAY_RULE_LINE,
  `${MARKET_PRICE_CHECK_LABEL}: ${opening.marketPriceOff ? "off" : "on"}`,
  `${FAST_OPEN_LABEL}: ${opening.fastOpen ? "on · os botões enviam sem revisão" : "off"}`,
];
/** What two of those do, folded under them. */
export const OPENING_SETTINGS_HELP = [
  MARKET_PRICE_CHECK_HELP,
  FAST_OPEN_BOT_HELP,
];
/** "🛡 Limites de entrada", as set (its section). */
export const entryLimitLines = (opening: OpeningSettings) => [
  `🏦 TVL mínimo: ${opening.minTvlUsd !== undefined ? compactUsd(opening.minTvlUsd) : "off"}`,
  `👥 Maiores holders até: ${opening.maxTopHoldersPercent !== undefined ? `${formatNumber(opening.maxTopHoldersPercent)}%` : "off"}`,
  `🚩 Pool fora do índice, na blacklist ou suspeita: ${opening.blockFlagged ? "bloqueia" : "off"}`,
  `🔑 Token com mint ou freeze ativo: ${opening.blockAuthorities ? "bloqueia" : "off"}`,
  `❔ Limite sem dado para conferir: ${opening.blockUnknown ? "bloqueia" : "só avisa na revisão"}`,
];
/** Apply a chip of those (index already validated by the codec; past the
 * last chip: off; a switch flips it). */
export function applyOpeningChip(
  opening: OpeningSettings,
  field: "ox" | "or" | "oq" | "om" | "et" | "ef" | "ea" | "eh" | "eu",
  index: number,
): OpeningSettings {
  const flip = (
    key:
      | "fastOpen"
      | "blockFlagged"
      | "blockAuthorities"
      | "blockUnknown"
      | "marketPriceOff",
  ) => {
    const { [key]: on, ...rest } = opening;
    return on ? rest : { ...rest, [key]: true };
  };
  if (field === "oq") return flip("fastOpen");
  if (field === "om") return flip("marketPriceOff");
  if (field === "ef") return flip("blockFlagged");
  if (field === "ea") return flip("blockAuthorities");
  if (field === "eu") return flip("blockUnknown");
  if (field === "et") {
    const { minTvlUsd: _, ...rest } = opening;
    const tvl = ENTRY_TVL_CHOICES[index];
    return tvl === undefined ? rest : { ...rest, minTvlUsd: tvl };
  }
  if (field === "eh") {
    const { maxTopHoldersPercent: _, ...rest } = opening;
    const max = ENTRY_HOLDERS_CHOICES[index];
    return max === undefined ? rest : { ...rest, maxTopHoldersPercent: max };
  }
  if (field === "ox")
    return {
      ...opening,
      recentExitHours: RECENT_EXIT_HOUR_CHOICES[index] ?? 0,
    };
  return opening;
}
const PREFS_TRAIL_FIELDS = { ta: "a", tb: "g", tl: "l" } as const;
/** The trailing of new rules with the chip `index` of `field` applied. */
const prefsTrailing = (
  prefs: TelegramPrefs,
  field: keyof typeof PREFS_TRAIL_FIELDS,
  index: number,
) =>
  trailingWith(
    prefs.tpsl.trailing ?? TRAILING_SUGGESTED,
    PREFS_TRAIL_FIELDS[field],
    TRAIL_CHIPS[PREFS_TRAIL_FIELDS[field]][index] ?? null,
  );
/** Why a chip of "⚙️ Ajustes" cannot be applied (the engine refuses the
 * trailing it would make); undefined when it can. */
export const prefsChipError = (
  prefs: TelegramPrefs,
  field: PrefsField,
  index: number,
) =>
  field === "ta" || field === "tb" || field === "tl"
    ? trailingError(prefsTrailing(prefs, field, index))
    : undefined;
/** Apply one chip of "⚙️ Ajustes" (index already validated by the codec). */
export function applyPrefsChip(
  prefs: TelegramPrefs,
  field: PrefsField,
  index: number,
): TelegramPrefs {
  const next = structuredClone(prefs);
  switch (field) {
    case "sl":
      next.slippageBps = SLIPPAGE_CHOICES[index];
      break;
    case "sb":
      next.depositMinBins = !next.depositMinBins;
      break;
    case "pf":
      next.priorityFeeLamports = PRIORITY_CHOICES[index];
      break;
    case "os":
      next.open.strategy = STRATEGY_CHOICES[index];
      break;
    case "ow":
      next.open.widthPercent = OPEN_WIDTH_CHOICES[index];
      break;
    case "oa":
      next.open.amountSol =
        next.open.amountSol === OPEN_AMOUNT_CHOICES[index]
          ? undefined
          : OPEN_AMOUNT_CHOICES[index];
      break;
    case "of":
      next.open.follow = !next.open.follow;
      break;
    case "tt":
      next.tpsl.takeProfitPercent = TP_CHIPS[index];
      break;
    case "ts":
      next.tpsl.stopLossPercent = SL_CHIPS[index];
      break;
    case "tr":
      next.tpsl.realizablePnl = next.tpsl.realizablePnl ? undefined : true;
      break;
    case "tf":
      next.feesAbove = !next.feesAbove;
      break;
    case "tg":
      // The numbers stay while it is off; switched on without any, the
      // suggested ones.
      next.tpsl.trailing ??= { ...TRAILING_SUGGESTED };
      next.tpsl.trailingOn = next.tpsl.trailingOn ? undefined : true;
      break;
    case "ta":
    case "tb":
    case "tl": {
      const chosen = prefsTrailing(prefs, field, index);
      // Refused by the engine: nothing changes (prefsChipError says why).
      if (!trailingError(chosen)) next.tpsl.trailing = chosen;
      break;
    }
    case "nt": {
      // 🔔 com som → 🔕 sem som → ✖ desligado.
      const key = NOTIFY_GROUPS[index].key;
      const mode = nextNoticeMode(key, groupMode(prefs, key));
      if (key === "engine") next.engineNotices = mode !== "off";
      else
        next.muted = [
          ...next.muted.filter((k) => k !== key),
          ...(mode === "off" ? [key] : []),
        ];
      if (mode !== "off" && key !== "tpsl")
        next.sound = { ...next.sound, [key]: mode === "sound" };
      break;
    }
    case "dh":
      next.dailyHour = DAILY_HOURS[index];
      break;
    case "ds": {
      const mode = nextNoticeMode("daily", dailyMode(prefs));
      next.dailyHour =
        mode === "off" ? undefined : (prefs.dailyHour ?? DAILY_HOUR_SUGGESTED);
      if (mode !== "off") next.dailySound = mode === "sound" ? true : undefined;
      break;
    }
    case "pa":
      next.pnlAlertPercent = PNL_ALERT_CHOICES[index];
      break;
    case "ha":
      // Past the last chip: "off".
      next.holdAlertHours = HOLD_ALERT_HOURS[index];
      break;
    case "sv":
      // Past the last chip: "off".
      next.autoSweepMinutes = AUTO_SWEEP_MINUTES[index] ?? 0;
      break;
    case "zr":
      next.autoResumeZapOut = !next.autoResumeZapOut;
      break;
    case "vs":
      next.valueScale = next.valueScale === "usd" ? "mc" : "usd";
      break;
    case "fp":
      next.followTrigger.thresholdPercent = FOLLOW_PERCENT_CHOICES[index];
      break;
    case "fm":
      // Past the last chip: "off".
      next.followTrigger.outMinutes = FOLLOW_MINUTES_CHOICES[index] ?? 0;
      break;
    case "fg":
      next.followTrigger.glued = !next.followTrigger.glued;
      break;
    case "tx":
      next.tpslPriorityFeeLamports = TPSL_FEE_CHOICES[index];
      break;
    // "ty" (typed) and "tz" (apply to the open rules) change nothing here:
    // the bot answers them.
  }
  return next;
}
/** The section a field's screen belongs to (undefined: the main screen). */
export const prefsSectionOf = (field: PrefsField): PrefsSection | undefined =>
  field === "vs"
    ? undefined
    : field === "sl" || field === "sb"
      ? "s"
      : field === "pf"
        ? "p"
        : field === "tt" ||
            field === "ts" ||
            field === "tr" ||
            field === "tf" ||
            field === "tg" ||
            field === "ta" ||
            field === "tb" ||
            field === "tl" ||
            field === "tx" ||
            field === "ty" ||
            field === "tz"
          ? "t"
          : field === "nt" || field === "ds"
            ? "n"
            : field === "dh" ||
                field === "pa" ||
                field === "ha" ||
                isVolumeAlertField(field)
              ? "d"
              : field === "sv" || field === "zr"
                ? "v"
                : field === "fp" || field === "fm" || field === "fg"
                  ? "f"
                  : field === "et" ||
                      field === "ef" ||
                      field === "ea" ||
                      field === "eh" ||
                      field === "eu"
                    ? "e"
                    : "o";
