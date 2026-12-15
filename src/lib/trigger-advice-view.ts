import type { AutoGridSettings } from "./auto-grid-policy";
import type { AutoGridDualSettings, DualShape } from "./auto-grid-dual-policy";

/** The trigger advisor's words (trigger-advice.ts): what the panel and the
 * Telegram notice say. Pure and light (the panel imports it). */

export const ADVICE_WINDOW_DAYS = 7;
/** One rolling window starts every this many hours: neighbours share most of
 * their candles. */
export const ADVICE_WINDOW_STEP_HOURS = 12;

/** One advice as stored (small: no per-window numbers). */
export type TriggerAdvice = {
  position: string;
  pool: string;
  kind: "grid" | "dual";
  pair?: string;
  current: number;
  suggested: number;
  /** p.p. of the hand per week, mean over the windows. */
  gainPp: number;
  wins: number;
  windows: number;
  reason: string;
  computedAt: string;
  /** What the simulation took from the rule besides the trigger
   * (gridAdviceSettings / dualAdviceSettings): an advice simulated on other
   * settings is not shown. Absent on an advice stored before it. */
  settings?: string;
};

/** What the panel reads (GET /api/terminal/trigger-advice). */
export type TriggerAdviceView = {
  lastRunAt?: string;
  advice: TriggerAdvice[];
};

/** "+0,4" / "−1,2" (p.p.). */
export const ppText = (n: number) =>
  `${n >= 0 ? "+" : "−"}${Math.abs(n).toFixed(1)}`;
export const percentText = (n: number) => String(n);

/** The days of candles the windows cover at least: the last ~3 weeks for a
 * full set, not N independent weeks. */
export const adviceSpanDays = (windows: number) =>
  Math.round(
    ADVICE_WINDOW_DAYS +
      (Math.max(windows, 1) - 1) * (ADVICE_WINDOW_STEP_HOURS / 24),
  );
/** "venceu em 22 de 28 janelas de 7 dias, sobrepostas, dos últimos ~21 dias". */
const winsText = (a: Pick<TriggerAdvice, "wins" | "windows">) =>
  `venceu em ${a.wins} de ${a.windows} janelas de ${ADVICE_WINDOW_DAYS} dias, sobrepostas, dos últimos ~${adviceSpanDays(a.windows)} dias`;

/** The Auto Grid settings its simulation reads besides the trigger. */
export const gridAdviceSettings = (
  s: Pick<
    AutoGridSettings,
    "widthPercent" | "rebuildAbovePercent" | "rebuildAboveMinutes"
  >,
) =>
  JSON.stringify([
    "grid",
    s.widthPercent,
    s.rebuildAbovePercent,
    s.rebuildAboveMinutes,
  ]);
/** The dual settings its simulation reads besides the trigger, with the
 * shape its automatic rebalance redeposits in now. */
export const dualAdviceSettings = (
  s: Pick<
    AutoGridDualSettings,
    | "abovePercent"
    | "belowPercent"
    | "up"
    | "down"
    | "rebuildAbovePercent"
    | "rebuildAboveMinutes"
  >,
  shape: DualShape,
) =>
  JSON.stringify([
    "dual",
    s.abovePercent,
    s.belowPercent,
    shape,
    s.up.follow,
    s.up.triggerPercent,
    s.down.follow,
    s.down.triggerPercent,
    s.rebuildAbovePercent,
    s.rebuildAboveMinutes,
  ]);

export function adviceLine(
  a: Pick<
    TriggerAdvice,
    "current" | "suggested" | "gainPp" | "reason" | "wins" | "windows"
  >,
) {
  return `💡 Sugestão de gatilho: ${percentText(a.suggested)}% (hoje ${percentText(a.current)}%) — ganharia ~${ppText(a.gainPp)} p.p./semana; ${a.reason} (${winsText(a)}).`;
}

/** The Telegram notice's lines. */
export function adviceDetails(a: TriggerAdvice) {
  return [
    a.kind === "dual"
      ? "Auto Grid dual (rebalanceamento automático)"
      : "Auto Grid",
    `Gatilho: ${percentText(a.current)}% → ${percentText(a.suggested)}%`,
    `Ganho esperado: ~${ppText(a.gainPp)} p.p. da mão por semana (${winsText(a)})`,
    `Motivo: ${a.reason}.`,
    "Simulação simplificada nas velas de 15 min das últimas semanas; não é promessa. Nada foi alterado: se quiser, mude em Ajustar.",
  ];
}

/** The advice for a position, only while it still speaks of the trigger and
 * the settings the rule has now (the owner may have changed the trigger, the
 * width, the band... since the last run). */
export function adviceFor(
  view: TriggerAdviceView | undefined,
  position: string,
  currentTrigger: number | undefined,
  currentSettings: string | undefined,
) {
  const advice = view?.advice.find((a) => a.position === position);
  return advice &&
    advice.current === currentTrigger &&
    (advice.settings === undefined || advice.settings === currentSettings)
    ? advice
    : undefined;
}
