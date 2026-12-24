import { PublicKey } from "@solana/web3.js";
import {
  AUTO_GRID_DEFAULTS,
  AUTO_GRID_PRICE_TRIGGERS,
  AUTO_GRID_WIDTH_MAX,
  AUTO_GRID_WIDTH_FLOOR,
  autoGridFit,
  autoGridFitNote,
  autoGridEqualBinsText,
  autoGridSettingsProblem,
  type AutoGridSettings,
} from "./auto-grid-policy";

/** "Abrir no Telegram": the deep link `https://t.me/<bot>?start=<payload>`
 * that opens an Auto Grid review, and its strict parser. Pure: no store, no
 * network.
 *
 * A deep link is UNTRUSTED input (anyone can craft one). Only the paired
 * owner chat is ever served (telegram-bot.ts); even then the payload only
 * fills the usual opening review, which still needs the owner's confirm
 * button. Nothing here signs or sends anything.
 *
 * Payload: <mode><pool>_<amount>_<width>[_t<trigger>][_n], at most 64
 * characters of [A-Za-z0-9_-]. `g` is a pool quoted in SOL (amount in
 * hundredths of SOL), `u` a TOKEN-USDC pool (amount in cents of US$); `a` and
 * `v` are older forms, read as a plain Auto Grid. A trigger in the old bare
 * digit format is refused, never guessed. `n` only adds a warning to the
 * review. */

type OpenLinkBase = {
  mode: "autogrid";
  legacyAcumula?: true;
  pool: string;
  widthPercent: number;
  triggerPercent: number;
  notRecommended?: true;
};
/** A link of a pool quoted in SOL (`g`, and the old `a`). Its shape is the one it always
 * had: no `quote` key (the golden snapshots pin it). */
export type SolOpenLink = OpenLinkBase & {
  /** SOL as a decimal string ("0.5"), at most 2 decimals. */
  amountSol: string;
  quote?: undefined;
};
/** A link of the dollar world (`u`, and the old `v`): the amount is US$, never SOL. */
export type UsdcOpenLink = OpenLinkBase & {
  quote: "USDC";
  /** US$ as a decimal string ("10", "25.5"), at most 2 decimals. */
  amountUsd: string;
  amountSol?: undefined;
};
export type OpenLink = SolOpenLink | UsdcOpenLink;
export const isUsdcLink = (link: OpenLink): link is UsdcOpenLink =>
  link.quote === "USDC";

export const OPEN_LINK_MAX_LENGTH = 64;
export const OPEN_LINK_MAX_HUNDREDTHS = 999_999;
const LEGACY_ACUMULA_LETTERS = new Set(["a", "v"]);
export const OPEN_LINK_ACUMULA_NOTICE =
  "Acumula virou Auto Grid: este link de Acumula abre um Auto Grid comum (a mesma faixa e o mesmo acompanhamento).";
const PAYLOAD =
  /^([gauv])([1-9A-HJ-NP-Za-km-z]{32,44})_(0|[1-9]\d{0,5})_([1-9]\d?)(?:_([A-Za-z0-9]{1,4}))?(?:_([A-Za-z0-9]{1,4}))?$/;
/** The "não recomendado pela nota" segment, exactly this, always last. */
const NOT_RECOMMENDED_SEGMENT = "n";
/** The trigger segment: `t<percent>` of the price trigger. */
const TRIGGER_SEGMENT = /^t([1-9]\d?)$/;
/** The old format's trigger: one bare digit (the edge trigger in tens of %). */
const LEGACY_TRIGGER_SEGMENT = /^[1-9]$/;

export const looksLikeOpenLink = (payload: string | undefined) =>
  !!payload && /^[gauv][1-9A-HJ-NP-Za-km-z]{32,44}_/.test(payload);

const validAddress = (value: string) => {
  try {
    return new PublicKey(value).toBase58() === value;
  } catch {
    return false;
  }
};

export const OPEN_LINK_INVALID =
  "Link de abertura inválido. Gere-o de novo na Classificação.";
/** The review line of a `_n` link (static text). */
export const OPEN_LINK_NOT_RECOMMENDED =
  "A nota da Classificação não recomenda entrar nesta pool: o link veio com valores padrão, não com a mão sugerida. Confira antes de executar.";
export const OPEN_LINK_LEGACY_TRIGGER =
  "Este link é do formato antigo (gatilho pela distância até a borda), que não vale mais: o gatilho agora é em preço. Abra o link de novo a partir da Classificação.";

/** The deep link's payload as a typed opening, or why it is refused (pt-BR,
 * static text: the payload is never echoed). */
export function parseOpenLink(
  payload: string | undefined,
): { ok: true; link: OpenLink } | { ok: false; error: string } {
  const fail = (error: string) => ({ ok: false as const, error });
  if (
    !payload ||
    payload.length > OPEN_LINK_MAX_LENGTH ||
    !/^[A-Za-z0-9_-]+$/.test(payload)
  )
    return fail(OPEN_LINK_INVALID);
  const match = PAYLOAD.exec(payload);
  if (!match) return fail(OPEN_LINK_INVALID);
  const [, letter, pool, rawAmount, rawWidth, first, second] = match;
  // The marker is the last segment, alone or after the trigger; any other
  // second segment (`_t10_t10`, `_t10_1`) is refused, never skipped.
  let rawTrigger: string | undefined = first;
  let notRecommended = false;
  if (second !== undefined) {
    if (second !== NOT_RECOMMENDED_SEGMENT) return fail(OPEN_LINK_INVALID);
    notRecommended = true;
  } else if (first === NOT_RECOMMENDED_SEGMENT) {
    rawTrigger = undefined;
    notRecommended = true;
  }
  if (!validAddress(pool)) return fail("Endereço da pool inválido no link.");
  const usdc = letter === "u" || letter === "v";
  const hundredths = Number(rawAmount);
  if (!(hundredths >= 1 && hundredths <= OPEN_LINK_MAX_HUNDREDTHS))
    return fail(
      usdc
        ? "Quantidade em dólar (USD) inválida no link."
        : "Quantidade de SOL inválida no link.",
    );
  const widthPercent = Number(rawWidth);
  if (
    widthPercent < AUTO_GRID_WIDTH_FLOOR ||
    widthPercent > AUTO_GRID_WIDTH_MAX
  )
    return fail(
      `Largura inválida no link: de ${AUTO_GRID_WIDTH_FLOOR}% a ${AUTO_GRID_WIDTH_MAX}%.`,
    );
  let triggerPercent: number = AUTO_GRID_DEFAULTS.triggerPercent;
  if (rawTrigger !== undefined) {
    if (LEGACY_TRIGGER_SEGMENT.test(rawTrigger))
      return fail(OPEN_LINK_LEGACY_TRIGGER);
    const segment = TRIGGER_SEGMENT.exec(rawTrigger);
    if (!segment) return fail(OPEN_LINK_INVALID);
    triggerPercent = Number(segment[1]);
    if (
      !(AUTO_GRID_PRICE_TRIGGERS as readonly number[]).includes(triggerPercent)
    )
      return fail(
        `Gatilho inválido no link: use ${AUTO_GRID_PRICE_TRIGGERS.join(", ")}%.`,
      );
  }
  const whole = Math.floor(hundredths / 100);
  const cents = String(hundredths % 100).padStart(2, "0");
  const amount = `${whole}.${cents}`.replace(/\.?0+$/, "") || "0";
  const legacy = LEGACY_ACUMULA_LETTERS.has(letter)
    ? { legacyAcumula: true as const }
    : {};
  return {
    ok: true,
    link: usdc
      ? {
          mode: "autogrid" as const,
          ...legacy,
          pool,
          quote: "USDC",
          amountUsd: amount,
          widthPercent,
          triggerPercent,
          ...(notRecommended ? { notRecommended: true as const } : {}),
        }
      : {
          mode: "autogrid" as const,
          ...legacy,
          pool,
          amountSol: amount,
          widthPercent,
          triggerPercent,
          ...(notRecommended ? { notRecommended: true as const } : {}),
        },
  };
}

export function gridFromLink(link: OpenLink): AutoGridSettings {
  return {
    ...AUTO_GRID_DEFAULTS,
    widthPercent: link.widthPercent,
    triggerPercent: link.triggerPercent,
    triggerMode: "price",
    noSellBelowCost: false,
  };
}

/** The settings in a pool of this bin step (autoGridFit): the width cut to
 * what fits one transaction (AUTO_GRID_MAX_BINS) or raised to the step's minimum, and a
 * trigger that does not fit the final width replaced by the one the width
 * calls for. `note`: what to tell the owner when anything changed (the link
 * asked for X, this is what opens). `asked`: the width the link wanted when it
 * was cut (kept for the review's line). `problem`: the opening is refused
 * (not even the narrowest accepted range fits, or the settings are out of
 * range). */
export function gridForBinStep(
  grid: AutoGridSettings,
  binStep: number,
):
  | { ok: true; settings: AutoGridSettings; asked?: number; note?: string }
  | { ok: false; problem: string } {
  const fit = autoGridFit(binStep, grid);
  if (!fit.ok) return { ok: false, problem: fit.problem };
  const settings = {
    ...grid,
    widthPercent: fit.widthPercent,
    triggerPercent: fit.triggerPercent,
  };
  const problem = autoGridSettingsProblem(settings, binStep);
  if (problem) return { ok: false, problem };
  // The fitted note, plus the fall == rise warning of a small trigger.
  const note =
    [
      autoGridFitNote(binStep, fit),
      autoGridEqualBinsText(fit.triggerPercent, binStep),
    ]
      .filter(Boolean)
      .join(" ") || undefined;
  return {
    ok: true,
    settings,
    ...(fit.askedWidth !== undefined ? { asked: fit.askedWidth } : {}),
    ...(note ? { note } : {}),
  };
}
