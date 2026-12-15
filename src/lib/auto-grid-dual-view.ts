import Decimal from "decimal.js";
import {
  DUAL_DAILY_BUDGET_DEFAULT_SOL,
  DUAL_DEFAULTS,
  DUAL_HYSTERESIS_MAX_BINS,
  DUAL_REBUILD_MINUTES_MAX,
  DUAL_REBUILD_PERCENT_MAX,
  DUAL_REBUILD_PERCENT_MIN,
  DUAL_TRIGGER_MAX_PERCENT_DOWN,
  DUAL_TRIGGER_MAX_PERCENT_UP,
  DUAL_TRIGGER_MIN_PERCENT,
  DUAL_MAX_SIDE_BINS,
  dualDailyBudgetProblem,
  dualFollowWidthProblem,
  dualMaxFollowWidths,
  dualOpeningAllowanceSol,
  dualSolReserveSol,
  dualMaxWidths,
  dualRange,
  dualSettingsProblem,
  dualShapeText,
  dualSideBins,
  dualWidthBins,
  type AutoGridDualRule,
  type AutoGridDualSettings,
  type DualShape,
} from "./auto-grid-dual-policy";
import {
  DUAL_AUTO_REBALANCE_DEFAULT,
  dualAutoRebalanceNotice,
  type DualAutoNotice,
  dualAutoRebalanceOf,
} from "./auto-grid-dual-auto-rebalance";
import { formatAge } from "./age-format";
export {
  DUAL_ONE_SIDE_AUTO_OFF_NOTE,
  dualOneSideAutoWarning,
} from "./auto-grid-dual-auto-rebalance";
import { dualSettingsChange } from "./auto-grid-dual-rebalance-view";
import { priceBin } from "./math";
import { SOL_MINT } from "./quote";
import {
  formatPriceRange,
  positionPriceRange,
  type PositionPriceRange,
} from "./position-price-range";
import type { Pool } from "./types";

/** What the panel shows and checks of the Auto Grid dual (pure, no network):
 * the opening form as the text the owner types, its problems in pt-BR, the
 * body the engine takes (`POST open-dual`), the largest amount a "máx" can
 * take, the band as prices, and the state of a running rule in words. The
 * rules themselves (bins, limits, triggers) are the engine's
 * (auto-grid-dual-policy.ts); this file only reads them for the screens. */

export const DUAL_SHAPE_CHOICES = [
  ["bidask", "Bid-Ask"],
  ["curve", "Curve"],
  ["spot", "Spot"],
  ["mix", "Bid-Ask + Spot"],
] as const;
export type DualShapeKind = (typeof DUAL_SHAPE_CHOICES)[number][0];

/** The opening form, every field as typed. */
export type DualForm = {
  amountX: string;
  amountY: string;
  abovePercent: string;
  belowPercent: string;
  shape: DualShapeKind;
  /** % of each token that goes in the Bid-Ask (shape "mix" only). */
  bidaskPercent: string;
  upFollow: boolean;
  upTrigger: string;
  downFollow: boolean;
  downTrigger: string;
  rebuildAbovePercent: string;
  rebuildAboveMinutes: string;
  hysteresisBins: string;
  /** The automatic rebalance inside the band (auto-grid-dual-auto-rebalance.ts):
   * on or off, and its ONE trigger (% of the price), up and down. */
  autoRebalance: boolean;
  autoTrigger: string;
  /** The shape the automatic rebalance redeposits in now ("forma atual"): the
   * opening's until the owner picks another. Shown by Ajustar and "Rebalancear
   * agora"; the opening itself uses `shape`. */
  currentShape: DualShapeKind;
  currentBidaskPercent: string;
  /** The rule's daily budget in SOL, as typed (fees, tips and new pool
   * accounts of its moves and rebalances). */
  dailyBudgetSol: string;
};

const text = (n: number) =>
  new Decimal(n).toDecimalPlaces(9).toFixed().replace(/\.0+$/, "");

/** The form for these settings (the "últimos usados" of the engine, or the
 * factory's), these amounts and this daily budget. */
export function dualFormFrom(
  settings: AutoGridDualSettings,
  amounts: { x?: string; y?: string } = {},
  /** The shape the automatic rebalance uses now (default: the opening's). */
  current: DualShape = settings.shape,
  dailyBudgetSol: string = DUAL_DAILY_BUDGET_DEFAULT_SOL,
): DualForm {
  const auto = dualAutoRebalanceOf(settings);
  return {
    amountX: amounts.x ?? "",
    amountY: amounts.y ?? "",
    abovePercent: text(settings.abovePercent),
    belowPercent: text(settings.belowPercent),
    shape: settings.shape.kind,
    bidaskPercent:
      settings.shape.kind === "mix"
        ? String(settings.shape.bidaskPercent)
        : "50",
    upFollow: settings.up.follow,
    upTrigger: text(settings.up.triggerPercent),
    downFollow: settings.down.follow,
    downTrigger: text(settings.down.triggerPercent),
    rebuildAbovePercent: text(settings.rebuildAbovePercent),
    rebuildAboveMinutes: String(settings.rebuildAboveMinutes),
    hysteresisBins: String(settings.hysteresisBins ?? 0),
    autoRebalance: auto.enabled,
    autoTrigger: text(auto.triggerPercent),
    currentShape: current.kind,
    currentBidaskPercent:
      current.kind === "mix" ? String(current.bidaskPercent) : "50",
    dailyBudgetSol,
  };
}

/** The daily budget typed ("0,2" or "0.2") as the engine takes it, or
 * undefined when it is not a usable one (`dualDailyBudgetProblem` says why). */
export function dualFormBudget(
  form: Pick<DualForm, "dailyBudgetSol">,
): string | undefined {
  const typed = (form.dailyBudgetSol ?? "").trim().replace(",", ".");
  return dualDailyBudgetProblem(typed) ? undefined : typed;
}

/** The factory's settings as the opening form starts when the engine cannot
 * be read: the automatic rebalance ON with the trigger of the factory. */
export const DUAL_FORM_FACTORY: AutoGridDualSettings = {
  ...DUAL_DEFAULTS,
  autoRebalance: { ...DUAL_AUTO_REBALANCE_DEFAULT },
};

/** A typed number ("1,5" or "1.5"), NaN when it is not one. */
export function dualNumber(value: string): number {
  const t = value.trim().replace(",", ".");
  return /^\d+(\.\d+)?$/.test(t) ? Number(t) : Number.NaN;
}

/** The shape of the form, or why it is not valid. */
export function dualFormShape(form: DualForm): DualShape | undefined {
  if (form.shape !== "mix") return { kind: form.shape };
  const percent = dualNumber(form.bidaskPercent);
  return Number.isInteger(percent) && percent >= 1 && percent <= 99
    ? { kind: "mix", bidaskPercent: percent }
    : undefined;
}

/** The settings the form describes; `undefined` where a field is not a
 * number (the problem text says which). */
export function dualFormSettings(
  form: DualForm,
): AutoGridDualSettings | undefined {
  const shape = dualFormShape(form);
  const numbers = [
    dualNumber(form.abovePercent),
    dualNumber(form.belowPercent),
    dualNumber(form.upTrigger),
    dualNumber(form.downTrigger),
    dualNumber(form.rebuildAbovePercent),
    dualNumber(form.rebuildAboveMinutes),
    dualNumber(form.hysteresisBins || "0"),
  ];
  if (!shape || !numbers.every(Number.isFinite)) return undefined;
  const [above, below, up, down, rebuild, minutes, hysteresis] = numbers;
  // The automatic rebalance's trigger: while it is OFF a trigger that is not
  // a number is the factory's (nothing reads it).
  const typed = dualNumber(form.autoTrigger);
  if (!Number.isFinite(typed) && form.autoRebalance) return undefined;
  const trigger = Number.isFinite(typed)
    ? typed
    : DUAL_AUTO_REBALANCE_DEFAULT.triggerPercent;
  return {
    autoRebalance: { enabled: form.autoRebalance, triggerPercent: trigger },
    abovePercent: above,
    belowPercent: below,
    shape,
    up: { follow: form.upFollow, triggerPercent: up },
    down: { follow: form.downFollow, triggerPercent: down },
    rebuildAbovePercent: rebuild,
    rebuildAboveMinutes: minutes,
    ...(hysteresis ? { hysteresisBins: hysteresis } : {}),
  };
}

const AMOUNT = /^(?:[1-9]\d{0,17}|0)(?:[.,]\d{1,12})?$/;
/** The amount as the engine takes it (a decimal string with a dot), or
 * undefined when it is not a positive number it accepts. */
export function dualAmount(
  value: string,
  decimals?: number,
): string | undefined {
  const t = value.trim();
  if (!AMOUNT.test(t)) return undefined;
  const dotted = t.replace(",", ".");
  if (decimals !== undefined && (dotted.split(".")[1]?.length ?? 0) > decimals)
    return undefined;
  return new Decimal(dotted).gt(0) ? dotted : undefined;
}

/** The amount of ONE side as the engine takes it (a decimal string with a
 * dot): like `dualAmount`, but a zero is a valid answer (a side left empty:
 * a dual of a single token). `undefined` when it is not a number it accepts. */
export function dualAmountOrZero(
  value: string,
  decimals?: number,
): string | undefined {
  const t = value.trim();
  if (!AMOUNT.test(t)) return undefined;
  const dotted = t.replace(",", ".");
  if (decimals !== undefined && (dotted.split(".")[1]?.length ?? 0) > decimals)
    return undefined;
  return dotted;
}

/** Units of each token and SOL as the panel route sends them: exact
 * decimal strings (a number would lose digits past 2^53 atomic units). */
export type DualBalances = {
  x: string | number;
  y: string | number;
  sol: string | number;
};

export function dualMaxAmounts(
  balances: DualBalances,
  pool: Pick<Pool, "x" | "y">,
  totalBins: number = DUAL_MAX_SIDE_BINS,
): { x: string; y: string } {
  const keep = new Decimal(dualSolReserveSol()).plus(
    new Decimal(dualOpeningAllowanceSol(totalBins).toFixed(9)),
  );
  const dec = (value: string | number) => {
    try {
      const d = new Decimal(value);
      return d.isFinite() ? d : new Decimal(0);
    } catch {
      return new Decimal(0);
    }
  };
  // Decimal arithmetic, rounded DOWN to the token's own decimals.
  const give = (balance: string | number, token: Pool["x"]) =>
    Decimal.max(
      0,
      token.mint === SOL_MINT ? dec(balances.sol).minus(keep) : dec(balance),
    )
      .toDecimalPlaces(token.decimals, Decimal.ROUND_DOWN)
      .toFixed();
  return {
    x: give(balances.x, pool.x),
    y: give(balances.y, pool.y),
  };
}

const plainAmount = (n: string | number) => new Decimal(n).toFixed();
const pct = (n: number) => new Decimal(n).toDecimalPlaces(2).toFixed();

/** Everything that stops the opening, in order, pt-BR; `undefined` when the
 * form can be sent. The pool's own limit is the policy's
 * (dualSettingsProblem); the wallet is checked here only when its balances
 * are known (the engine checks again and never swaps). */
export function dualOpeningProblem(
  form: DualForm,
  pool: Pick<Pool, "binStep" | "x" | "y">,
  balances?: DualBalances,
): string | undefined {
  for (const [token, value] of [
    [pool.x, form.amountX],
    [pool.y, form.amountY],
  ] as const)
    if (dualAmountOrZero(value) && !dualAmountOrZero(value, token.decimals))
      return `${token.symbol} aceita até ${token.decimals} casas decimais.`;
  const x = dualAmountOrZero(form.amountX, pool.x.decimals),
    y = dualAmountOrZero(form.amountY, pool.y.decimals);
  // One side may be 0 (a dual of a single token, the other side stays empty);
  // a field left blank is not an answer, and both at 0 deposit nothing.
  if (x === undefined || y === undefined)
    return `Informe a quantidade de ${x === undefined ? pool.x.symbol : pool.y.symbol}${x === undefined && y === undefined ? ` e de ${pool.y.symbol}` : ""}, em unidades do token (0 deixa o lado vazio). ${DUAL_ONE_SIDE_TEXT}`;
  if (new Decimal(x).isZero() && new Decimal(y).isZero())
    return `Informe a quantidade de pelo menos um token (${pool.x.symbol} ou ${pool.y.symbol}), maior que zero: com os dois em 0 não há o que depositar. ${DUAL_ONE_SIDE_TEXT}`;
  const settings = dualFormSettings(form);
  if (!settings) {
    if (!Number.isFinite(dualNumber(form.abovePercent)))
      return `Informe a % acima do preço (${pool.x.symbol}).`;
    if (!Number.isFinite(dualNumber(form.belowPercent)))
      return `Informe a % abaixo do preço (${pool.y.symbol}).`;
    if (form.shape === "mix" && !dualFormShape(form))
      return "Bid-Ask + Spot: a % do Bid-Ask é um número inteiro de 1 a 99 (o resto vai no Spot).";
    return "Confira os números: gatilhos, minutos e histerese.";
  }
  const problem = dualSettingsProblem(settings, pool.binStep);
  if (problem) return problem;
  if (!dualFormBudget(form)) return dualDailyBudgetProblem(form.dailyBudgetSol);
  if (balances) {
    if (new Decimal(balances.x).lt(x))
      return `Saldo insuficiente de ${pool.x.symbol}: a carteira tem ${plainAmount(balances.x)} e a abertura pede ${x}. O Auto Grid dual não faz swap.`;
    if (new Decimal(balances.y).lt(y))
      return `Saldo insuficiente de ${pool.y.symbol}: a carteira tem ${plainAmount(balances.y)} e a abertura pede ${y}. O Auto Grid dual não faz swap.`;
  }
  return undefined;
}

/** One side's own problem (the field's message), for the inline notes: the
 * widest percent of a side in this pool, and the bins it gives. */
export function dualSideNote(
  side: "up" | "down",
  value: string,
  binStep: number,
): { bins?: number; problem?: string } {
  const percent = dualNumber(value);
  const max = dualMaxWidths(binStep);
  const widest = side === "up" ? max.abovePercent : max.belowPercent;
  if (!Number.isFinite(percent) || percent <= 0) return {};
  if (side === "down" && percent >= 100)
    return { problem: "A % abaixo deve ser menor que 100." };
  if (percent > widest)
    return {
      problem: `Acima do máximo desta pool: ${pct(widest)}% ${side === "up" ? "acima" : "abaixo"} (uma posição tem até ${max.bins} bins somando os dois lados, no passo ${binStep}).`,
    };
  try {
    return { bins: dualWidthBins(percent, binStep, side) };
  } catch {
    return {};
  }
}

/** The side of the form left at zero while the other one is given (a dual of
 * a single token), or undefined (both given, or the amounts are not usable
 * yet): "x" is the token above the price, "y" the one below. */
export function dualEmptySide(
  form: Pick<DualForm, "amountX" | "amountY">,
): "x" | "y" | undefined {
  const x = dualAmountOrZero(form.amountX),
    y = dualAmountOrZero(form.amountY);
  if (x === undefined || y === undefined) return undefined;
  const zeroX = new Decimal(x).isZero(),
    zeroY = new Decimal(y).isZero();
  return zeroX === zeroY ? undefined : zeroX ? "x" : "y";
}

/** What the opening form says once one side is left at zero (pt-BR). */
export function dualOneSideNote(
  form: Pick<DualForm, "amountX" | "amountY">,
  pool: { x: { symbol: string }; y: { symbol: string } },
): string | undefined {
  const empty = dualEmptySide(form);
  if (!empty) return undefined;
  const given = empty === "x" ? pool.y : pool.x;
  return `Só ${given.symbol}: o lado de ${pool[empty].symbol} fica sem liquidez (sem swap) e a faixa mantém as duas larguras. Ao mover, a ponta vazia continua vazia; o outro token só entra quando o preço andar e a pool trocar parte de ${given.symbol}. Rebalancear (automático ou pelo botão) é diferente: redistribui o ${given.symbol} pela faixa a partir do preço de agora, e pode pô-lo no lado que abriu vazio.`;
}

/** The hysteresis field's explanation (the Auto Grid's), from what is typed:
 * `valid` false when it is not a whole number in the range. */
export function dualHysteresisText(value: string): {
  text: string;
  valid: boolean;
} {
  const n = Number(String(value).trim() === "" ? "0" : value);
  if (!Number.isInteger(n) || n < 0 || n > DUAL_HYSTERESIS_MAX_BINS)
    return {
      text: `Histerese: um número inteiro de 0 a ${DUAL_HYSTERESIS_MAX_BINS} bins.`,
      valid: false,
    };
  if (!n)
    return {
      text: "Histerese: 0 desliga (os gatilhos valem como sempre).",
      valid: true,
    };
  const bins = `${n} bin${n === 1 ? "" : "s"}`;
  return {
    text: `Histerese de ${bins}: depois de uma mudança num sentido (faixa movida ou rebalanceamento), a próxima no sentido contrário só sai com o preço ${bins} além do gatilho normal; no mesmo sentido, nada muda. Evita o vai e vem quando o preço oscila perto do gatilho (cada mudança paga taxas).`,
    valid: true,
  };
}

/** A running rule that needs the owner to look (the "Automações" line opens
 * on it, as the Auto Grid's `deferredReason`): failing, the price refusing
 * its sends, a move too large, a rebalance half done, or the automatic
 * rebalance put off in this episode (the same reference). */
export function dualNeedsAttention(
  rule: Partial<
    Pick<
      AutoGridDualRule,
      | "state"
      | "failures"
      | "refusedSends"
      | "tooLargeRefusals"
      | "halfRebalance"
      | "lastAuto"
      | "referenceBin"
    >
  >,
): boolean {
  if (rule.state !== "watching" && rule.state !== "moving") return false;
  if (rule.failures || rule.refusedSends || rule.tooLargeRefusals) return true;
  if (rule.halfRebalance) return true;
  const last = rule.lastAuto;
  return (
    !!last &&
    (last.outcome === "budget" ||
      last.outcome === "too-large" ||
      last.outcome === "leftover") &&
    (last.ref === undefined || last.ref === rule.referenceBin)
  );
}

/** The body of `POST open-dual` for a valid form (call after
 * `dualOpeningProblem` is undefined). */
export function dualOpenBody(
  form: DualForm,
  pool: string,
  options: { dryRun: boolean; acceptHookRisk?: boolean },
) {
  const settings = dualFormSettings(form)!;
  return {
    pool,
    amountX: dualAmountOrZero(form.amountX)!,
    amountY: dualAmountOrZero(form.amountY)!,
    abovePercent: settings.abovePercent,
    belowPercent: settings.belowPercent,
    shape: settings.shape.kind,
    ...(settings.shape.kind === "mix"
      ? { bidaskPercent: settings.shape.bidaskPercent }
      : {}),
    up: settings.up,
    down: settings.down,
    rebuildAbovePercent: settings.rebuildAbovePercent,
    rebuildAboveMinutes: settings.rebuildAboveMinutes,
    hysteresisBins: settings.hysteresisBins ?? 0,
    autoRebalance: dualAutoRebalanceOf(settings),
    dailyBudgetSol: dualFormBudget(form)!,
    dryRun: options.dryRun,
    ...(options.acceptHookRisk ? { acceptHookRisk: true } : {}),
  };
}

/** The band the form would draw now, as prices of the token X in the unit of
 * the world (the coluna Faixa of the table: US$ in the dollar world, SOL in
 * the SOL one) and the bins of each side. `undefined` while the pool's price
 * bin or the percents are unusable. */
export function dualBandView(
  form: Pick<DualForm, "abovePercent" | "belowPercent">,
  pool: Pool,
):
  | {
      aboveBins: number;
      belowBins: number;
      minBin: number;
      maxBin: number;
      range: PositionPriceRange;
      text: string;
    }
  | undefined {
  const above = dualNumber(form.abovePercent),
    below = dualNumber(form.belowPercent);
  if (!(above > 0) || !(below > 0) || below >= 100) return undefined;
  try {
    const active =
      pool.activeId !== undefined && Number.isSafeInteger(pool.activeId)
        ? pool.activeId
        : priceBin(
            pool.price,
            pool.binStep,
            pool.x.decimals,
            pool.y.decimals,
            "down",
          );
    const band = dualRange(
      { abovePercent: above, belowPercent: below },
      pool.binStep,
      active,
    );
    const range = positionPriceRange({
      pool,
      minBin: band.minBin,
      maxBin: band.maxBin,
    });
    if (!range) return undefined;
    return {
      aboveBins: band.aboveBins,
      belowBins: band.belowBins,
      minBin: band.minBin,
      maxBin: band.maxBin,
      range,
      text: formatPriceRange(range),
    };
  } catch {
    return undefined;
  }
}

function onePrice(range: PositionPriceRange): string {
  const [first] = formatPriceRange({ ...range, high: range.low }).split(" – ");
  return `${first}${range.kind === "usd" ? "" : ` ${range.unit}`}`;
}

/** The price of the token X now in the unit of the band, for the line
 * "preço agora" next to the band. */
export function dualPriceNow(pool: Pool): string | undefined {
  try {
    const active =
      pool.activeId !== undefined && Number.isSafeInteger(pool.activeId)
        ? pool.activeId
        : priceBin(
            pool.price,
            pool.binStep,
            pool.x.decimals,
            pool.y.decimals,
            "down",
          );
    const range = positionPriceRange({
      pool,
      minBin: active,
      maxBin: active,
    });
    if (!range) return undefined;
    // One bin: the lower edge is the price of the active bin.
    return onePrice(range);
  } catch {
    return undefined;
  }
}

/** The price of a bin's lower edge, for a trigger line (same unit as the
 * band); undefined when unreadable. */
export function dualBinPriceText(pool: Pool, bin: number): string | undefined {
  try {
    const range = positionPriceRange({
      pool,
      minBin: bin,
      maxBin: bin,
    });
    return range ? onePrice(range) : undefined;
  } catch {
    return undefined;
  }
}

export const DUAL_LIMITS_TEXT = {
  trigger: `Gatilho: de ${DUAL_TRIGGER_MIN_PERCENT}% a ${DUAL_TRIGGER_MAX_PERCENT_UP}% para cima e de ${DUAL_TRIGGER_MIN_PERCENT}% a ${DUAL_TRIGGER_MAX_PERCENT_DOWN}% para baixo.`,
  rebuildPercent: `Mover ao sair por cima: de ${DUAL_REBUILD_PERCENT_MIN}% a ${DUAL_REBUILD_PERCENT_MAX}%`,
  rebuildMinutes: `de 0 a ${DUAL_REBUILD_MINUTES_MAX} minutos (0 desliga)`,
  hysteresis: `de 0 a ${DUAL_HYSTERESIS_MAX_BINS} bins (0 desliga)`,
} as const;

/** What the amount fields say about leaving a side at zero. */
export const DUAL_ONE_SIDE_TEXT =
  "Deixe um lado em 0 para abrir só com um token (sem swap).";
export const DUAL_NO_SWAP_TEXT =
  "Sem swap: o que não for depositado de um token fica na carteira, e a ponta que falta fica vazia até o preço andar.";

// ---------------------------------------------------------------------------
// A running rule
// ---------------------------------------------------------------------------

export type DualStateView = {
  /** "vigiando", "movendo"... as the card says it. */
  label: string;
  tone: "ok" | "busy" | "warn";
  /** The reason (pt-BR): the rule's own message, or what the state means. */
  reason: string;
  /** The rule is working on its own (watching or moving). */
  running: boolean;
  /** The owner may use Ajustar, Rebalancear and the direction switches. */
  idle: boolean;
};

type RuleLike = Pick<
  AutoGridDualRule,
  "state" | "message" | "halfRebalance" | "mark" | "pendingKind"
>;

/** The state of a rule in the words of the screen: vigiando, movendo, parcial
 * (refazendo o que falta), pausado (and why: the rule's message), abrindo. */
export function dualStateView(rule: RuleLike): DualStateView {
  switch (rule.state) {
    case "arming":
      return {
        label: "Abrindo",
        tone: "busy",
        reason: rule.message || "A regra será ativada quando a posição abrir.",
        running: true,
        idle: false,
      };
    case "moving":
      return {
        label: rule.pendingKind === "rebalance" ? "Rebalanceando" : "Movendo",
        tone: "busy",
        reason: rule.message || "Há uma operação em andamento nesta posição.",
        running: true,
        idle: false,
      };
    case "paused":
      return {
        label: "Pausado",
        tone: "warn",
        reason:
          rule.message || "Pausado: a posição fica como está até você retomar.",
        running: false,
        idle: false,
      };
    case "ended":
      return {
        label: "Encerrado",
        tone: "warn",
        reason: rule.message || "A regra foi encerrada.",
        running: false,
        idle: false,
      };
    default:
      if (rule.halfRebalance)
        return {
          label: "Parcial: refazendo o que falta",
          tone: "busy",
          reason:
            rule.message ||
            "Um lado entrou e o outro não: o bot refaz sozinho o lado que falta.",
          running: true,
          idle: true,
        };
      return {
        label: rule.mark
          ? "Vigiando (parado nesta faixa até uma mudança real)"
          : "Vigiando",
        tone: "ok",
        reason: rule.message || "Vigiando o preço.",
        running: true,
        idle: true,
      };
  }
}

/** One line for the card: what the rule does with the price, in words. */
export function dualSettingsLine(
  settings: AutoGridDualSettings,
  symbols: { x: string; y: string },
): string {
  const dir = (side: "up" | "down") =>
    settings[side].follow ? `${settings[side].triggerPercent}%` : "desligado";
  return `${pct(settings.abovePercent)}% acima (${symbols.x}) · ${pct(settings.belowPercent)}% abaixo (${symbols.y}) · ${dualShapeText(settings.shape)} · acompanha para cima: ${dir("up")} · para baixo: ${dir("down")}`;
}

// ---------------------------------------------------------------------------
// Which settings fields are shown
// ---------------------------------------------------------------------------

/** Which fields of the dual's settings the screen shows: a field that only
 * matters for a feature that is OFF is hidden (its value stays in the form and
 * is never reset by hiding it). `up` / `down`: the direction's trigger (and,
 * up, the "out the top" percent and minutes); `hysteresis`: with any direction
 * on; `widths`: the band's percents and the pool's widest band. In the opening
 * they are the band about to be opened, always shown; in Ajustar they only
 * count for the next band moves, so they follow the directions (the
 * rebalances, automatic or by hand, redeposit in the band in force);
 * `autoTrigger`: with the automatic rebalance on. `followOffNote`: the line
 * said when both directions are off (the opening's switches sit right above
 * the fields; Ajustar's are the buttons above the editor). */
/** Which Ajustar trigger field to open and focus after a card button is
 * pressed: only when it turns the switch ON (turning OFF opens nothing). */
export function dualFocusAfterToggle(
  target: "up" | "down" | "auto",
  wasOn: boolean,
): "up" | "down" | "auto" | undefined {
  return wasOn ? undefined : target;
}

export function dualFieldsShown(
  state: { upFollow: boolean; downFollow: boolean; autoRebalance: boolean },
  mode: "opening" | "adjust",
) {
  const up = state.upFollow,
    down = state.downFollow;
  const any = up || down;
  return {
    up,
    down,
    hysteresis: any,
    widths: mode === "opening" || any,
    autoTrigger: state.autoRebalance,
    followOffNote: any
      ? undefined
      : `Acompanhar desligado nos dois sentidos: a faixa não muda. Ligue ${mode === "adjust" ? "nos botões acima" : "acima"} para editar os gatilhos.`,
  };
}

// ---------------------------------------------------------------------------
// The widest band, by mode; the hidden mode
// ---------------------------------------------------------------------------

/** The pool's widest band in the words of the mode the form is in. With ANY
 * direction following, the move redraws the whole band in one transaction and
 * the TOTAL (above + below) is what fits 130 bins: the maximum of one side
 * depends on the other. With nothing following each side is its own
 * transaction, up to 130 bins. */
export function dualMaxWidthsNote(
  form: Pick<
    DualForm,
    "abovePercent" | "belowPercent" | "upFollow" | "downFollow"
  >,
  binStep: number,
): string {
  const p = (n: number) => pct(n);
  if (!form.upFollow && !form.downFollow) {
    const above = dualNumber(form.abovePercent),
      below = dualNumber(form.belowPercent);
    const max = dualMaxWidths(binStep, {
      ...(above > 0 ? { abovePercent: above } : {}),
      ...(below > 0 && below < 100 ? { belowPercent: below } : {}),
    });
    return `Sem acompanhar, os dois lados somam até ${max.bins} bins neste passo (${binStep}): ${below > 0 && below < 100 ? `com ${p(below)}% abaixo, ` : ""}no máximo ${p(max.abovePercent)}% acima; ${above > 0 ? `com ${p(above)}% acima, ` : ""}no máximo ${p(max.belowPercent)}% abaixo. Um lado com mais de ${DUAL_MAX_SIDE_BINS} bins abre em sequência (várias transações, uma depois da outra) e rebalanceia em blocos.`;
  }
  const given = {
    abovePercent: dualNumber(form.abovePercent),
    belowPercent: dualNumber(form.belowPercent),
  };
  const max = dualMaxFollowWidths(binStep, {
    ...(given.abovePercent > 0 ? { abovePercent: given.abovePercent } : {}),
    ...(given.belowPercent > 0 && given.belowPercent < 100
      ? { belowPercent: given.belowPercent }
      : {}),
  });
  const parts = [
    `Com acompanhar ligado a faixa TOTAL (acima + abaixo) cabe em ${max.totalBins} bins neste passo (${binStep}): por exemplo ${p(max.evenAbovePercent)}% acima e ${p(max.evenBelowPercent)}% abaixo`,
  ];
  // A side that already takes the 130 bins leaves nothing for the other:
  // said so, never "no máximo 0%".
  if (max.abovePercent !== undefined)
    parts.push(
      max.abovePercent > 0
        ? `com ${p(given.belowPercent)}% abaixo, no máximo ${p(max.abovePercent)}% acima`
        : `${p(given.belowPercent)}% abaixo já ocupa os ${max.totalBins} bins: não sobra espaço acima, reduza o lado de baixo`,
    );
  if (max.belowPercent !== undefined)
    parts.push(
      max.belowPercent > 0
        ? `com ${p(given.abovePercent)}% acima, no máximo ${p(max.belowPercent)}% abaixo`
        : `${p(given.abovePercent)}% acima já ocupa os ${max.totalBins} bins: não sobra espaço abaixo, reduza o lado de cima`,
    );
  return `${parts.join("; ")}.`;
}

/** The total-band problem for the form (the engine's words), for the note
 * under the sides; undefined when it fits or nothing follows. */
export function dualFormFollowProblem(
  form: DualForm,
  binStep: number,
): string | undefined {
  const settings = dualFormSettings(form);
  return settings ? dualFollowWidthProblem(settings, binStep) : undefined;
}

/** Why "Acompanhar" cannot be on for this band, when it cannot: both sides
 * fit their transaction on their own but the TOTAL passes 130 bins, and the
 * move redraws the whole band in one transaction. `undefined` when the band
 * fits (or a side is unusable: that is the side's own problem). Pure. */
export type DualFollowBlock = {
  totalBins: number;
  maxBins: number;
  /** The widths that fit with the 130 bins shared in halves. */
  evenAbovePercent: number;
  evenBelowPercent: number;
  /** pt-BR, for the form, the preview and the result. */
  text: string;
};
export function dualFollowBlock(
  form: Pick<DualForm, "abovePercent" | "belowPercent">,
  binStep: number,
): DualFollowBlock | undefined {
  const above = dualNumber(form.abovePercent),
    below = dualNumber(form.belowPercent);
  if (!(above > 0) || !(below > 0)) return undefined;
  return dualFollowBlockOf(
    { abovePercent: above, belowPercent: below },
    binStep,
  );
}

/** The same, for settings already read (a running or just opened rule). */
export function dualFollowBlockOf(
  settings: Pick<AutoGridDualSettings, "abovePercent" | "belowPercent">,
  binStep: number,
): DualFollowBlock | undefined {
  const bins = dualSideBins(settings, binStep);
  if (!bins.ok) return undefined;
  const totalBins = bins.aboveBins + bins.belowBins;
  const max = dualMaxFollowWidths(binStep);
  if (totalBins <= max.totalBins) return undefined;
  return {
    totalBins,
    maxBins: max.totalBins,
    evenAbovePercent: max.evenAbovePercent,
    evenBelowPercent: max.evenBelowPercent,
    text: `Acompanhar fica desligado: a faixa tem ${totalBins} bins (máx. ${max.totalBins} com acompanhar). Reduza para +${pct(max.evenAbovePercent)}% / \u2212${pct(max.evenBelowPercent)}% para acompanhar.`,
  };
}

/** The form as it is opened: while the band is too wide to follow, both
 * directions are OFF (the checkboxes show it and say why), never accepted on
 * and ignored. The owner's own choice comes back when the band fits again. */
export function dualEffectiveForm(form: DualForm, binStep: number): DualForm {
  return dualFollowBlock(form, binStep)
    ? { ...form, upFollow: false, downFollow: false }
    : form;
}

/** A message of the engine with every amount of money hidden (the hidden
 * mode): a number followed by a token symbol, and the figures of "a carteira
 * tem N", "pede N" and "há N". Percents, bins and the reserve rule stay. */
export function dualHideAmounts(message: string, symbols: string[]): string {
  const names = [...symbols, "SOL", "USDC"]
    .filter(Boolean)
    .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|");
  return message
    .replace(
      new RegExp(`\\d[\\d.,]*(?=\\s(?:${names})(?![\\w-]))`, "g"),
      "••••••",
    )
    .replace(
      /(a carteira tem |pede |há |restariam |depósito de )\d[\d.,]*/gi,
      "$1••••••",
    );
}

/** The engine's review for the hidden mode: the lines that carry money (the
 * capital, the fees) are dropped and any other amount is masked, so the
 * warnings and the structure (bins, shape, directions, tolerance) stay. */
export function dualHiddenReview(
  review: string[],
  symbols: string[],
): string[] {
  return review
    .filter(
      (line) =>
        !line.startsWith("Capital:") && !line.startsWith("Taxas/aluguel"),
    )
    .map((line) => dualHideAmounts(line, symbols));
}

// ---------------------------------------------------------------------------
// The automatic rebalance: the opening form, Ajustar and the card
// ---------------------------------------------------------------------------

export const DUAL_AUTO_EXPLAIN =
  "Rebalancear automático: quando o preço anda X% desde o último rebalanceamento, tira e redeposita na mesma faixa, com a forma atual, sem swap.";

/** What the engine says about the automatic rebalance of a band and shape
 * (`dualAutoRebalanceNotice`, the one rule: a side that would pass one
 * transaction at the trigger, the widest trigger that fits, the Curve shape
 * that tends to leave dust out). The screens never repeat that rule: the form
 * asks the same pure function the engine answers with. */

/** The notice for a form: the band the opening would draw (active bin 0), or
 * the band given (a running rule's own), in the shape given (the form's,
 * else the opening's). Empty when the rebalance is off or the form is not
 * valid. Pure. */
export function dualFormAutoNotice(
  form: DualForm,
  binStep: number,
  given: {
    band?: { minBin: number; maxBin: number; referenceBin: number };
    shape?: DualShape;
  } = {},
): DualAutoNotice {
  const settings = dualFormSettings(form);
  if (!settings) return {};
  try {
    const band =
      given.band ??
      (() => {
        const range = dualRange(settings, binStep, 0);
        return { minBin: range.minBin, maxBin: range.maxBin, referenceBin: 0 };
      })();
    return dualAutoRebalanceNotice(
      settings,
      band,
      binStep,
      given.shape ?? settings.shape,
    );
  } catch {
    return {};
  }
}

type LastAuto = NonNullable<AutoGridDualRule["lastAuto"]>;

/** What the last automatic look did, in words. */
export const DUAL_LAST_AUTO_OUTCOME: Record<
  LastAuto["outcome"],
  { text: string; tone: "ok" | "warn" }
> = {
  sent: { text: "enviado", tone: "ok" },
  "already-shaped": {
    text: "a posição já estava na forma atual, nada enviado",
    tone: "ok",
  },
  budget: {
    text: "adiado: orçamento diário de transações esgotado",
    tone: "warn",
  },
  "too-large": {
    text: "adiado: um lado não cabe numa transação neste preço",
    tone: "warn",
  },
  leftover: {
    text: "adiado: a forma deixaria poeira; use Bid-Ask, Spot ou mistura",
    tone: "warn",
  },
};

/** "Último automático: há 12 min · enviado". `priceAt`: the price of the bin it
 * happened at, in the unit of the band. Never invents a time. */
export function dualLastAutoLine(
  lastAuto: LastAuto | undefined,
  now: number,
  priceAt?: string,
): { text: string; tone: "ok" | "warn" } | undefined {
  if (!lastAuto) return undefined;
  const outcome = DUAL_LAST_AUTO_OUTCOME[lastAuto.outcome];
  if (!outcome) return undefined;
  const age = formatAge(lastAuto.at, now);
  return {
    tone: outcome.tone,
    text: `Último rebalanceamento automático: ${age === "—" ? "agora há pouco" : `há ${age}`}${priceAt ? ` (preço ${priceAt})` : ""} · ${outcome.text}`,
  };
}

/** The shape of the "forma atual" fields, or undefined when it is not valid. */
export function dualFormCurrentShape(form: DualForm): DualShape | undefined {
  return dualFormShape({
    shape: form.currentShape,
    bidaskPercent: form.currentBidaskPercent,
  } as DualForm);
}

/** The form of "Rebalancear agora": its shape fields start at the CURRENT
 * shape (the one the choice here replaces). */
export function dualRebalanceForm(
  settings: AutoGridDualSettings,
  current: DualShape,
): DualForm {
  const form = dualFormFrom(settings, {}, current);
  return {
    ...form,
    shape: form.currentShape,
    bidaskPercent: form.currentBidaskPercent,
  };
}

/** Everything Ajustar sends: the changed settings (`dualSettingsChange`) and,
 * when the "forma atual" differs, `currentShape`. `undefined` when nothing
 * differs. */
export function dualAdjustChange(
  base: DualForm,
  next: DualForm,
  current: AutoGridDualSettings,
): Record<string, unknown> | undefined {
  const baseSettings = dualFormSettings(base),
    nextSettings = dualFormSettings(next);
  if (!baseSettings || !nextSettings) return undefined;
  const change: Record<string, unknown> = {
    ...(dualSettingsChange(baseSettings, nextSettings, current) ?? {}),
  };
  const was = dualFormCurrentShape(base),
    now = dualFormCurrentShape(next);
  // Changing only the opening's shape brings the current one with it (the
  // engine does that itself): nothing more to send then.
  const together =
    JSON.stringify(was) === JSON.stringify(baseSettings.shape) &&
    JSON.stringify(now) === JSON.stringify(nextSettings.shape) &&
    change.shape !== undefined;
  if (now && !together && JSON.stringify(now) !== JSON.stringify(was))
    change.currentShape = now;
  const budget = dualFormBudget(next);
  if (budget && budget !== dualFormBudget(base)) change.dailyBudgetSol = budget;
  return Object.keys(change).length ? change : undefined;
}
