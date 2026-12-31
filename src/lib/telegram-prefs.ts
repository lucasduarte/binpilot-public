import { HEADROOM_MAX_PERCENT } from "./headroom";
import { DEFAULT_PRIORITY_FEE_LAMPORTS } from "./operation-defaults";
import { z } from "zod";
import type { NotificationType } from "./notify";
import type { Strategy } from "./types";
import {
  defaultExitTriggerLimits,
  trailingSchema,
} from "./position-exit-policy";
import { TRAILING_SUGGESTED, type TrailingChoice } from "./telegram-trailing";

/** Telegram bot preferences ("⚙️ Ajustes", per paired owner): pure model,
 * chip sets and defaults. Every value the menu can set is an index into the
 * fixed sets below, so callback data never carries a free value. */

export const TP_CHIPS = [20, 30, 50, 100] as const;
export const SL_CHIPS = [10, 15, 25] as const;
/** Up to 5%: the ceiling every operation schema accepts (validation.ts) and
 * the panel offers. */
export const SLIPPAGE_CHOICES = [50, 100, 200, 300, 500] as const;
export const PRIORITY_CHOICES = [
  DEFAULT_PRIORITY_FEE_LAMPORTS,
  100_000,
  300_000,
  1_000_000,
] as const;
export const TPSL_FEE_CHOICES = [
  DEFAULT_PRIORITY_FEE_LAMPORTS,
  200_000,
  500_000,
  1_000_000,
] as const;
export const TPSL_FEE_OWNER_CHOICE = 500_000;
/** The same chips in Ajustes and in the ➕ Abrir wizard. */
export const OPEN_WIDTH_CHOICES = [20, 50, 70, 80] as const;
/** Fixed SOL amounts: the Ajustes default and the wizard's amount chips. */
export const OPEN_AMOUNT_CHOICES = ["1", "2", "4", "5"] as const;
export const DAILY_HOURS = [8, 9, 12, 18, 21] as const;
/** The hour a daily summary switched on in 🔔 Avisos starts with. */
export const DAILY_HOUR_SUGGESTED = 9;
export const PNL_ALERT_CHOICES = [5, 10, 20] as const;
/** "⏰ Aberta há mais de": the age (hours) a position is told at. */
export const HOLD_ALERT_HOURS = [6, 12, 24, 48] as const;
/** "📉 Alerta de volume" (Ajustes → 🗓 Resumo): the floor (USD) of the
 * pool's 24 h volume, and for how many hours. The setting itself is the
 * wallet's (volume-alert.ts), not these preferences'. */
export const VOLUME_ALERT_FLOOR_CHOICES = [
  5_000, 10_000, 25_000, 50_000,
] as const;
export const VOLUME_ALERT_HOURS_CHOICES = [1, 2, 4, 6] as const;
/** Minutes between two passes of the automatic wallet sweep. */
export const AUTO_SWEEP_MINUTES = [5, 10, 30, 60] as const;
/** Off until the owner turns it on in Ajustes: it sells without asking. */
export const AUTO_SWEEP_DEFAULT_MINUTES = 0;
/** "💸 Coletar na faixa a partir de X" on a position card (fees-in-range.ts):
 * the X it offers, in SOL. Off until the owner picks one; a chip under the
 * minimum for that position's cost is refused. */
export const FEES_IN_RANGE_CHOICES = [
  "0.02",
  "0.05",
  "0.1",
  "0.25",
  "0.5",
  "1",
] as const;
export const STRATEGY_CHOICES: Strategy[] = [
  "spot",
  "curve",
  "bidask",
  "bidask-spot",
];
/** Notification groups the owner can silence on Telegram. Errors (failed
 * exits, operations needing attention, engine crashes, the vault) are not
 * listed: they always arrive. */
export const NOTIFY_GROUPS: {
  key: string;
  label: string;
  types: NotificationType[];
}[] = [
  {
    key: "range",
    label: "Saiu da faixa",
    types: ["range-exit", "range-enter", "accumulate-below"],
  },
  { key: "pnl", label: "Alerta de PnL", types: ["pnl-alert", "hold-time"] },
  {
    key: "tpsl",
    label: "TP/SL",
    types: ["exit-triggered", "exit-completed"],
  },
  { key: "follow", label: "Movimentos", types: ["follow-moved"] },
  { key: "engine", label: "Engine", types: ["engine-lifecycle"] },
  // Only the general notices: the quota holding a protective exit back is
  // an error and always arrives (jupiter-budget.ts).
  { key: "jupiter", label: "Cota Jupiter", types: ["jupiter-quota"] },
  // Last: a chip carries the group's index, and an older screen's taps must
  // keep toggling the group they showed.
  { key: "volume", label: "Volume", types: ["volume-drop"] },
  { key: "sweep", label: "Varredura", types: ["wallet-sweep"] },
  { key: "feesAbove", label: "Taxas ao sair", types: ["fees-above"] },
  // The trigger advisor's suggestions (trigger-advice.ts).
  { key: "triggerAdvice", label: "Gatilho", types: ["trigger-advice"] },
  // "Bot atualizado" (update-notice.ts). A version that failed is an error
  // and always arrives.
  { key: "updates", label: "Atualizações", types: ["engine-updated"] },
];
/** Groups that arrive without sound until the owner asks for one: what the
 * bot did by itself, nothing to act on (notice-sound.ts). */
export const NOTIFY_QUIET: ReadonlySet<string> = new Set([
  "follow",
  "engine",
  "sweep",
  "feesAbove",
  "triggerAdvice",
  "updates",
]);
const GROUP_OF = new Map(
  NOTIFY_GROUPS.flatMap((group) =>
    group.types.map((type) => [type, group] as const),
  ),
);
export const groupOfType = (type: NotificationType) => GROUP_OF.get(type);

const strategy = z.enum(["spot", "curve", "bidask", "bidask-spot"]);
const percent = z.number().finite().positive().max(1_000_000);
const openChoice = z.object({
  strategy,
  widthPercent: z.number().finite().gt(0).lt(100),
  amountSol: z
    .string()
    .regex(/^\d+(\.\d{1,9})?$/)
    .optional(),
  follow: z.boolean(),
});
export const prefsSchema = z.object({
  slippageBps: z.number().int().min(1).max(500).catch(50),
  /** A deposit (opening, adding) gets at least the default bins of
   * tolerance (opening-tolerance.ts) whatever the percentage above gives in
   * that pool; off = the percentage as it is. */
  depositMinBins: z.boolean().catch(true),
  priorityFeeLamports: z
    .number()
    .int()
    .min(0)
    .max(1_000_000)
    .catch(DEFAULT_PRIORITY_FEE_LAMPORTS),
  open: openChoice.catch({
    strategy: "bidask-spot",
    widthPercent: 20,
    follow: false,
  }),
  /** Default TP/SL offered by the opening chip; both absent = no chip. */
  tpsl: z
    .object({
      takeProfitPercent: percent.optional(),
      stopLossPercent: z.number().finite().positive().max(100).optional(),
      /** New rules judge TP/SL by the realizable PnL; absent = off. */
      realizablePnl: z.boolean().optional(),
      /** New rules are born with a trailing take profit; absent = off. */
      trailingOn: z.boolean().optional().catch(undefined),
      /** Its three numbers, as last chosen (kept while off); absent = the
       * suggested ones. Validated by the engine's own schema. */
      trailing: trailingSchema.optional().catch(undefined),
    })
    .catch({ takeProfitPercent: 30, stopLossPercent: 15 }),
  /** "⛽ Taxa de prioridade das saídas do TP/SL": the `priorityFeeLamports`
   * NEW TP/SL rules are born with (the bot's and the panel's), within the
   * engine's own bounds. Absent = never set: the engine's default
   * (tpslExitFee). Only that setting writes it; an existing rule keeps its
   * own until "Aplicar às regras abertas". */
  tpslPriorityFeeLamports: z
    .number()
    .int()
    .min(0)
    .max(1_000_000)
    .optional()
    .catch(undefined),
  /** Silenced NOTIFY_GROUPS keys. */
  muted: z.array(z.string().max(16)).max(16).catch([]),
  /** NOTIFY_GROUPS key → with sound (true) or without (false), once the owner
   * chose; absent = the group's own (NOTIFY_QUIET). */
  sound: z.record(z.string().max(16), z.boolean()).catch({}),
  /** "⚙️ Engine": started and stopped, off until the owner asks for them (a
   * fifth of what the bot sent). A crash always arrives. */
  engineNotices: z.boolean().catch(false),
  /** Daily summary hour (America/Sao_Paulo); absent = off. */
  dailyHour: z.number().int().min(0).max(23).optional().catch(undefined),
  /** It arrives with sound; absent = without. */
  dailySound: z.boolean().optional().catch(undefined),
  /** "⏰ Aberta há mais de X h": a notice when a position passes this age
   * (hold-time-alert.ts); absent = off. */
  holdAlertHours: z.number().int().min(1).max(720).optional().catch(undefined),
  /** PnL ±X% alert for every position; absent = off. */
  pnlAlertPercent: z
    .number()
    .finite()
    .positive()
    .max(1000)
    .optional()
    .catch(undefined),
  /** Automatic wallet sweep: minutes between two passes; 0 = off. It sells
   * every token of the wallet except USDC, USDT, SOL and the wallet's
   * "🔒 Não vender" list
   * (wallet-sweep-auto.ts). */
  autoSweepMinutes: z
    .number()
    .int()
    .min(0)
    .max(24 * 60)
    .catch(AUTO_SWEEP_DEFAULT_MINUTES),
  /** LEGACY, read by nobody but the one-time copy in keep-list.ts: the
   * "🔒 Não vender" list lived here before it got its own record per wallet
   * (which does not depend on the pairing). Kept exactly as stored, so that
   * saving the preferences before that copy loses no marked token. */
  keepTokens: z.unknown().optional(),
  /** A Zap Out whose conversion paused resumes by itself
   * (zap-out-auto-resume.ts). */
  autoResumeZapOut: z.boolean().catch(true),
  /** "📈 Acompanhar" (Ajustes): what a NEW follower is born with, at an
   * opening or turned on over a position that never had one. The factory
   * values are what every follower did before they could be chosen: 5%, no
   * time trigger, and the distance the opening's own range has to the
   * price (`glued` off). `glued`: the range goes right under the price
   * (1 bin) at every move. */
  followTrigger: z
    .object({
      thresholdPercent: z.number().finite().min(1).max(50),
      outMinutes: z.number().int().min(0).max(1440),
      glued: z.boolean(),
    })
    .catch({ thresholdPercent: 5, outMinutes: 0, glued: false }),
  /** "📏 Faixa em" (Ajustes): the cards read the range and the token's
   * value in its market cap ("mc", the default) or in its price in US$
   * ("usd"). Words only: nothing decides by it. */
  valueScale: z.enum(["mc", "usd"]).catch("mc"),
  /** Position → muted until (epoch ms), set by "🔕 1h". */
  mutes: z.record(z.string(), z.number()).catch({}),
  /** "💸 Taxas ao sair por cima nas aberturas novas" (Ajustes): every new
   * opening of the bot starts with the rule on. Only that switch writes it:
   * a choice made for one opening, or on a position card, is that opening's
   * (or that position's) alone. Before the switch existed this held the
   * owner's last choice, which is the value the setting starts from. */
  feesAbove: z.boolean().catch(false),
  /** The last opening reviewed from the menu ("⚡ Repetir"). Its `feesAbove`
   * is on record only: a new opening takes the Ajustes setting. */
  lastOpen: openChoice
    .extend({
      amountSol: z.string().regex(/^\d+(\.\d{1,9})?$/),
      tpsl: z.boolean().optional(),
      feesAbove: z.boolean().optional(),
      abovePercent: z
        .number()
        .int()
        .min(1)
        .max(HEADROOM_MAX_PERCENT)
        .optional(),
    })
    .optional()
    .catch(undefined),
});
export type TelegramPrefs = z.infer<typeof prefsSchema>;
/** The trailing new rules are born with: the one of "⚙️ Ajustes" while its
 * switch is on, otherwise none. */
export const trailingDefault = (
  prefs: Pick<TelegramPrefs, "tpsl"> | undefined,
): TrailingChoice | undefined =>
  prefs?.tpsl.trailingOn
    ? { ...(prefs.tpsl.trailing ?? TRAILING_SUGGESTED) }
    : undefined;
/** The values a trailing switched on starts from: the last ones chosen in
 * "⚙️ Ajustes", or the suggested ones. */
export const trailingSuggestion = (
  prefs: Pick<TelegramPrefs, "tpsl"> | undefined,
): TrailingChoice => ({ ...(prefs?.tpsl.trailing ?? TRAILING_SUGGESTED) });
/** The TP/SL a new opening is armed with, as "⚙️ Ajustes" has it. */
export function openingTpsl(prefs: Pick<TelegramPrefs, "tpsl">) {
  const { takeProfitPercent, stopLossPercent, realizablePnl } = prefs.tpsl;
  const trailing = trailingDefault(prefs);
  return {
    ...(takeProfitPercent !== undefined ? { takeProfitPercent } : {}),
    ...(stopLossPercent !== undefined ? { stopLossPercent } : {}),
    ...(realizablePnl !== undefined ? { realizablePnl } : {}),
    ...(trailing ? { trailing } : {}),
  };
}
/** The priority fee (lamports per transaction) a NEW TP/SL rule is born
 * with: the Ajustes setting, else the engine's default. */
export const tpslExitFee = (
  prefs: Pick<TelegramPrefs, "tpslPriorityFeeLamports"> | undefined,
) =>
  prefs?.tpslPriorityFeeLamports ??
  defaultExitTriggerLimits.priorityFeeLamports;
export const defaultPrefs = (): TelegramPrefs => prefsSchema.parse({});
/** Never throws: an unreadable field falls back to its default. */
export const parsePrefs = (raw: unknown): TelegramPrefs =>
  prefsSchema.parse(raw && typeof raw === "object" ? raw : {});

type MutePrefs = Pick<TelegramPrefs, "muted"> &
  Partial<Pick<TelegramPrefs, "engineNotices">>;
export const groupMuted = (prefs: MutePrefs, key: string) =>
  key === "engine" ? !prefs.engineNotices : prefs.muted.includes(key);
/** What a group of 🔔 Avisos does: rings, arrives without sound, or is off.
 * TP/SL is only on or off: what a protection did always rings. */
export type NoticeMode = "sound" | "silent" | "off";
type ModePrefs = MutePrefs & Partial<Pick<TelegramPrefs, "sound">>;
export const groupMode = (prefs: ModePrefs, key: string): NoticeMode =>
  groupMuted(prefs, key)
    ? "off"
    : key === "tpsl" || (prefs.sound?.[key] ?? !NOTIFY_QUIET.has(key))
      ? "sound"
      : "silent";
export const nextNoticeMode = (key: string, mode: NoticeMode): NoticeMode =>
  mode === "sound"
    ? key === "tpsl"
      ? "off"
      : "silent"
    : mode === "silent"
      ? "off"
      : "sound";
/** The same of "🗓 Resumo diário", which the bot itself sends. */
export const dailyMode = (
  prefs: Pick<TelegramPrefs, "dailyHour" | "dailySound">,
): NoticeMode =>
  prefs.dailyHour === undefined ? "off" : prefs.dailySound ? "sound" : "silent";
export const NOTICE_MODE_EMOJI: Record<NoticeMode, string> = {
  sound: "🔔",
  silent: "🔕",
  off: "✖",
};
export const mutedTypes = (prefs: MutePrefs) =>
  new Set(
    NOTIFY_GROUPS.filter((g) => groupMuted(prefs, g.key)).flatMap(
      (g) => g.types,
    ),
  );
export const MUTE_MS = 60 * 60_000;
