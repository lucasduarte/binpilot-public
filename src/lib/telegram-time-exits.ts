// The exits by time on the Telegram TP/SL screen: out of the range for N
// minutes ("Fora da faixa") and the position's maximum age ("Idade máx."),
// the two the panel has under those names. Pure: the chips, what each one
// says, and the save that would close the position at once.
import {
  nextOutOfRangeState,
  outOfRangeRemainingMs,
  positionAgeHours,
  positionRangeSide,
  type PositionExitState,
} from "./position-exit-policy";
import type { ExitTriggerConfig, Position } from "./types";

/** Minutes out of the range. */
export const OUT_MINUTES_CHIPS = [15, 30, 60, 240, 720] as const;
/** Hours open. */
export const MAX_AGE_CHIPS = [6, 12, 24, 48, 168] as const;
export type OutOfRangeChoice = { minutes: number; downsideOnly: boolean };
/** What switching each one on starts from (the panel's "só abaixo" too). */
export const OUT_OF_RANGE_START: OutOfRangeChoice = {
  minutes: 30,
  downsideOnly: true,
};
export const MAX_AGE_START_HOURS = 24;

const plain = (value: number) => String(Number(value.toFixed(2)));
/** "30 min", "4 h", "7 d", "1 d 12 h", "90 min" (never a rounded span). */
export function spanText(minutes: number) {
  if (minutes < 60 || minutes % 60) return `${plain(minutes)} min`;
  const hours = minutes / 60;
  if (hours < 24) return `${hours} h`;
  return hours % 24
    ? `${Math.floor(hours / 24)} d ${hours % 24} h`
    : `${hours / 24} d`;
}
/** A span of the position's age, in hours (the panel takes fractions). */
export const hoursText = (hours: number) => spanText(Math.round(hours * 60));
/** How long ago, in two units at most: "12 min", "5 h 12 min", "2 d 3 h".
 * "" when it is not known. */
export function ageShort(since: string | undefined, now: number) {
  const at = since ? Date.parse(since) : NaN;
  if (!Number.isFinite(at) || !Number.isFinite(now) || at > now) return "";
  const minutes = Math.floor((now - at) / 60_000);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24)
    return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`;
  const days = Math.floor(hours / 24);
  return hours % 24 ? `${days} d ${hours % 24} h` : `${days} d`;
}

export type TimeExits = {
  outOfRange?: OutOfRangeChoice | null;
  maxAgeHours?: number | null;
};
/** "fora da faixa 30 min (só abaixo) · idade máx. 24 h" of what is on. */
export const timeExitsText = (exits: TimeExits) =>
  [
    ...(exits.outOfRange
      ? [
          `fora da faixa ${spanText(exits.outOfRange.minutes)}${exits.outOfRange.downsideOnly ? " (só abaixo)" : ""}`,
        ]
      : []),
    ...(typeof exits.maxAgeHours === "number"
      ? [`idade máx. ${hoursText(exits.maxAgeHours)}`]
      : []),
  ].join(" · ");
/** What each exit by time that is on does, in a line of its own. */
export function timeExitLines(
  exits: TimeExits,
  position: Pick<Position, "openedAt">,
  now: number,
) {
  const age = ageShort(position.openedAt, now);
  return [
    ...(exits.outOfRange
      ? [
          `⏱ Fecha a posição se o preço ficar ${spanText(exits.outOfRange.minutes)} seguidos ${exits.outOfRange.downsideOnly ? "abaixo da faixa" : "fora da faixa (abaixo ou acima)"}.`,
        ]
      : []),
    ...(typeof exits.maxAgeHours === "number"
      ? [
          `⌛ Fecha a posição quando ela completar ${hoursText(exits.maxAgeHours)} aberta${age ? ` (tem ${age} agora)` : ""}.`,
        ]
      : []),
  ];
}
/** A save whose exit by time is already due would close the position on
 * the next reading: said, and refused, instead of done by a tap that meant
 * to set a rule. The age is the position's; the time out of the range is
 * the one the rule has been counting (kept across an edit, as the engine
 * keeps it: position-exit-commands.ts), so a new rule starts from zero. */
export function timeExitDue(input: {
  config: Pick<ExitTriggerConfig, "outOfRange" | "maxAgeHours">;
  rule?: PositionExitState | null;
  position: Position;
  now: number;
}): string | undefined {
  const { config, position, now } = input;
  const age = positionAgeHours(position, now);
  if (
    config.maxAgeHours !== undefined &&
    age !== undefined &&
    age >= config.maxAgeHours
  )
    return `Idade máx. de ${hoursText(config.maxAgeHours)}: a posição já tem ${ageShort(position.openedAt, now)} aberta e fecharia agora. Escolha um prazo maior ou desligue a idade máx.; para fechar agora, use Encerrar.`;
  if (!config.outOfRange || !input.rule) return undefined;
  const side = positionRangeSide(position);
  const state = {
    ...input.rule,
    ...nextOutOfRangeState(input.rule, side, now),
  };
  if (outOfRangeRemainingMs(config, state, side, now) !== 0) return undefined;
  return `Fora da faixa por ${spanText(config.outOfRange.minutes)}: a posição já está fora da faixa há mais que isso e fecharia agora. Escolha um prazo maior ou desligue essa saída; para fechar agora, use Encerrar.`;
}
