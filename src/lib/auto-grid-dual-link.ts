import {
  DUAL_MAX_POSITION_BINS,
  DUAL_MAX_SIDE_BINS,
  DUAL_PERCENT_MAX_UP,
  dualMaxPercentForBins,
  dualWidthBins,
  type AutoGridDualSettings,
} from "./auto-grid-dual-policy";
import {
  DUAL_AUTO_TRIGGER_MAX_PERCENT,
  DUAL_AUTO_TRIGGER_MIN_PERCENT,
  dualAutoRebalanceOf,
  dualAutoRebalanceProblem,
} from "./auto-grid-dual-auto-rebalance";
import { quoteStrictOfPool, SOL_MINT } from "./quote";


/** The query keys of the link (read once, then dropped from the address).
 * Not `advice`: it is the Auto Grid's key too (OPENING_LINK_KEYS), and a link
 * that asks for both must not lose the Auto Grid's marker to the dual. */
export const DUAL_LINK_KEYS = ["dual", "above", "below", "rebalance"] as const;

export type DualLinkPreset = {
  pool: string;
  /** % above the price (token X side), when the link carries it. */
  abovePercent?: number;
  /** % below the price (token Y side), when the link carries it. */
  belowPercent?: number;
  autoTriggerPercent?: number;
  notRecommended?: true;
};

export type DualLinkParse =
  | { ok: true; preset: DualLinkPreset }
  | { ok: false; message: string };

export const DUAL_LINK_TEXTS = {
  invalid:
    "O link do Auto Grid dual está inválido (pool ou faixa fora do formato). Nada foi aberto.",
  ambiguous:
    "O link pede o Auto Grid dual e o Auto Grid ao mesmo tempo. O Auto Grid dual não foi aberto.",
  locked:
    "O link abre o Auto Grid dual, mas o cofre está bloqueado. Destrave o cofre e abra o link de novo. Nada foi aberto.",
  external:
    "O Auto Grid dual só abre com o cofre local, não com carteira externa. Nada foi aberto.",
  vaultUnknown:
    "Não consegui ler o estado do cofre; link do Auto Grid dual não aberto. Nada foi aberto.",
  off: 'O link abre o Auto Grid dual, mas ele está desligado. Para ligar, grave {"enabled": true} no arquivo data/auto-grid-dual.json (ou use BINPILOT_AUTO_GRID_DUAL=on no motor). Nada foi aberto.',
  wrongPool:
    "O Auto Grid dual exige uma pool TOKEN-SOL (o segundo token é SOL) ou TOKEN-USDC (o segundo é USDC). Nada foi aberto.",
} as const;

/** The warning of a link marked `advice=0`, in the wizard with the band's
 * note (it changes no field). */
export const DUAL_LINK_NOT_RECOMMENDED =
  "A nota da Classificação (a do Auto Grid) não recomenda entrar nesta pool agora. Confira antes de enviar.";

const POOL = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const PERCENT = /^\d{1,5}(\.\d{1,2})?$/;

/** Reads `?dual=`; `undefined` when the address has no `dual` key at all (a
 * lone `above`/`below` is not this link). Strict: one `dual` with a pool
 * address, at most one `above` (> 0, up to the dual's 10000%) and one `below`
 * (> 0 and < 100), each a plain number with up to 2 decimals, and at most one
 * `advice`, exactly "0". Anything else is refused with a message, never
 * ignored and never guessed. */
export function dualPresetFromUrl(search: string): DualLinkParse | undefined {
  const query = new URLSearchParams(search);
  if (!query.has("dual")) return undefined;
  if (query.has("autogrid") || query.has("accumulate"))
    return { ok: false, message: DUAL_LINK_TEXTS.ambiguous };
  const invalid = { ok: false, message: DUAL_LINK_TEXTS.invalid } as const;
  const pools = query.getAll("dual");
  if (pools.length !== 1 || !POOL.test(pools[0])) return invalid;
  const preset: DualLinkPreset = { pool: pools[0] };
  for (const [key, field, max] of [
    ["above", "abovePercent", DUAL_PERCENT_MAX_UP],
    ["below", "belowPercent", 99.99],
  ] as const) {
    const values = query.getAll(key);
    if (!values.length) continue;
    if (values.length !== 1 || !PERCENT.test(values[0])) return invalid;
    const value = Number(values[0]);
    if (!(value > 0 && value <= max)) return invalid;
    preset[field] = value;
  }
  const triggers = query.getAll("rebalance");
  if (triggers.length) {
    if (triggers.length !== 1 || !PERCENT.test(triggers[0])) return invalid;
    const value = Number(triggers[0]);
    if (
      !(
        value >= DUAL_AUTO_TRIGGER_MIN_PERCENT &&
        value <= DUAL_AUTO_TRIGGER_MAX_PERCENT
      )
    )
      return invalid;
    preset.autoTriggerPercent = value;
  }
  const advice = query.getAll("advice");
  if (advice.length) {
    if (advice.join("&") !== "0") return invalid;
    preset.notRecommended = true;
  }
  return { ok: true, preset };
}

/** Why the link must not open the wizard (pt-BR), or undefined. In the order
 * the panel finds out: the vault, the dual's switch, then the pool (checked
 * once it is read; skipped while `pool` is undefined). */
export function dualLinkRefusal(input: {
  vault: "unlocked" | "locked" | "external";
  enabled: boolean;
  pool?: Parameters<typeof quoteStrictOfPool>[0] & { y: { mint: string } };
}): string | undefined {
  if (input.vault === "external") return DUAL_LINK_TEXTS.external;
  if (input.vault === "locked") return DUAL_LINK_TEXTS.locked;
  if (!input.enabled) return DUAL_LINK_TEXTS.off;
  const pool = input.pool;
  if (pool && pool.y.mint !== SOL_MINT && quoteStrictOfPool(pool) !== "USDC")
    return DUAL_LINK_TEXTS.wrongPool;
  return undefined;
}

/** How long the panel waits for the vault status before saying it could not
 * read it (ms). */
export const DUAL_LINK_VAULT_WAIT_MS = 15_000;

/** What the panel does with the address, decided from the address AS IT WAS
 * WHEN THE PAGE LOADED (the `?autogrid=` effect drops its keys from the live
 * address, so a later read would no longer see them: the same capture must
 * feed both links) and the vault. `none`: not a dual link; `wait`: the vault
 * status has not come; `refuse`: say `message`, open nothing, drop the keys;
 * `go`: the vault is the local one and unlocked, go on to the dual's switch
 * and the pool. `vault` undefined = not read yet; `waited`: the wait is over
 * (DUAL_LINK_VAULT_WAIT_MS) and it still did not come. A link that also asks
 * for the Auto Grid is refused for the dual whatever the vault is, so the two
 * never fight for the wizard. */
export type DualLinkStart =
  | { kind: "none" }
  | { kind: "wait" }
  | { kind: "refuse"; message: string }
  | { kind: "go"; preset: DualLinkPreset };
export function dualLinkStart(
  search: string,
  vault: "unlocked" | "locked" | "external" | undefined,
  waited = false,
): DualLinkStart {
  const parsed = dualPresetFromUrl(search);
  if (!parsed) return { kind: "none" };
  if (!parsed.ok) return { kind: "refuse", message: parsed.message };
  if (!vault)
    return waited
      ? { kind: "refuse", message: DUAL_LINK_TEXTS.vaultUnknown }
      : { kind: "wait" };
  const early = dualLinkRefusal({ vault, enabled: true });
  return early
    ? { kind: "refuse", message: early }
    : { kind: "go", preset: parsed.preset };
}

/** The widths (% above the price, % below) that fit the pool's bin step, the
 * closest to the wanted ones. The engine's limit (auto-grid-dual-policy.ts):
 * with any direction following, the WHOLE band (above + below) is redrawn in
 * one transaction and holds up to 130 bins; with nothing following both
 * sides share one position, up to 1,400 bins. A band that fits is kept as it
 * is; one that does not keeps its proportion and is cut to the limit (the
 * percents rounded down to 0.01). `cut`: the wanted widths were reduced. An
 * unknown step (not a positive integer) changes nothing: the wizard's own
 * check speaks. */
export function dualFitWidths(
  binStep: number,
  want: { abovePercent: number; belowPercent: number },
  follow: boolean,
): { abovePercent: number; belowPercent: number; cut: boolean } {
  const same = { ...want, cut: false };
  if (!(Number.isSafeInteger(binStep) && binStep > 0)) return same;
  if (
    !(want.abovePercent > 0 && want.abovePercent <= DUAL_PERCENT_MAX_UP) ||
    !(want.belowPercent > 0 && want.belowPercent < 100)
  )
    return same;
  const aboveBins = dualWidthBins(want.abovePercent, binStep, "up");
  const belowBins = dualWidthBins(want.belowPercent, binStep, "down");
  // With a direction ON the whole band fits one transaction; with none, one
  // position (a side wider than a transaction opens in sequence).
  const max = follow ? DUAL_MAX_SIDE_BINS : DUAL_MAX_POSITION_BINS;
  if (aboveBins + belowBins <= max) return same;
  const above = Math.min(
    max - 1,
    Math.max(1, Math.round((max * aboveBins) / (aboveBins + belowBins))),
  );
  const below = max - above;
  let abovePercent = Math.min(
    want.abovePercent,
    dualMaxPercentForBins(above, binStep, "up"),
  );
  let belowPercent = Math.min(
    want.belowPercent,
    dualMaxPercentForBins(below, binStep, "down"),
  );
  // Rounding guard: the pair returned must itself fit.
  const total = () =>
    dualWidthBins(abovePercent, binStep, "up") +
    dualWidthBins(belowPercent, binStep, "down");
  for (let i = 0; total() > max && i < 10_000; i++) {
    if (abovePercent > 0.01) abovePercent = round2(abovePercent - 0.01);
    if (total() > max && belowPercent > 0.01)
      belowPercent = round2(belowPercent - 0.01);
  }
  return { abovePercent, belowPercent, cut: true };
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const pct = (n: number) => String(round2(n));

/** The settings the link opens the form with: the base (the engine's "últimos
 * usados" or the factory's) with the link's widths over it, then fitted to the
 * pool's bin step. `note`: the wizard's notice (pt-BR), never silent: the
 * not-recommended warning first, then the sentence when the widths were
 * reduced. */
export function dualLinkSettings(
  base: AutoGridDualSettings,
  binStep: number,
  preset: Pick<
    DualLinkPreset,
    "abovePercent" | "belowPercent" | "notRecommended" | "autoTriggerPercent"
  >,
): { settings: AutoGridDualSettings; note?: string } {
  const want = {
    abovePercent: preset.abovePercent ?? base.abovePercent,
    belowPercent: preset.belowPercent ?? base.belowPercent,
  };
  const fit = dualFitWidths(
    binStep,
    want,
    !!base.up?.follow || !!base.down?.follow,
  );
  let settings: AutoGridDualSettings = {
    ...base,
    abovePercent: fit.abovePercent,
    belowPercent: fit.belowPercent,
  };
  // The link's trigger fills the automatic rebalance's field (on or off as
  // it was) only when the engine would take it switched on in this band and
  // bin step; otherwise the field stays and the note says why.
  let triggerNote = "";
  const trigger = preset.autoTriggerPercent;
  if (trigger !== undefined) {
    const auto = { ...dualAutoRebalanceOf(settings), triggerPercent: trigger };
    const problem = dualAutoRebalanceProblem(
      { ...settings, autoRebalance: { ...auto, enabled: true } },
      binStep,
    );
    if (problem)
      triggerNote = `O gatilho de ${pct(trigger)}% recomendado pela Classificação não cabe aqui (${problem}); o rebalanceamento automático ficou com ${pct(dualAutoRebalanceOf(settings).triggerPercent)}%.`;
    else {
      settings = { ...settings, autoRebalance: auto };
      triggerNote = `Gatilho do rebalanceamento automático: ${pct(trigger)}%, o recomendado pela Classificação para o Auto Grid desta pool${auto.enabled ? "" : " (a caixa continua desligada)"}.`;
    }
  }
  const warning = preset.notRecommended ? DUAL_LINK_NOT_RECOMMENDED : "";
  const note = [
    warning,
    fit.cut
      ? `Faixa ajustada ao passo da pool (${binStep}): ${pct(want.abovePercent)}% acima e ${pct(want.belowPercent)}% abaixo não cabem ${base.up?.follow || base.down?.follow ? `em ${DUAL_MAX_SIDE_BINS} bins (com acompanhar ligado)` : `numa posição (${DUAL_MAX_POSITION_BINS} bins)`}; abri com ${pct(fit.abovePercent)}% acima e ${pct(fit.belowPercent)}% abaixo. Confira antes de enviar.`
      : "",
    triggerNote,
  ]
    .filter(Boolean)
    .join(" ");
  return note ? { settings, note } : { settings };
}

export function dualLinkOpenedNotice(
  poolName: string,
  preset: Pick<
    DualLinkPreset,
    "abovePercent" | "belowPercent" | "autoTriggerPercent"
  > = {},
) {
  const band =
    preset.abovePercent !== undefined || preset.belowPercent !== undefined;
  const trigger = preset.autoTriggerPercent !== undefined;
  const asked =
    band && trigger
      ? "a faixa e o gatilho pedidos"
      : band
        ? "a faixa pedida"
        : trigger
          ? "o gatilho pedido"
          : undefined;
  const filled = asked
    ? `caixa marcada com ${asked} pelo link da Classificação; o resto vem dos últimos valores usados (ou dos padrão)`
    : "caixa marcada com os últimos valores usados (ou os padrão)";
  return `Auto Grid dual em ${poolName}: ${filled}. Defina a quantidade de cada token e revise: nada foi enviado.`;
}
