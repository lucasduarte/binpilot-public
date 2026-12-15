import Decimal from "decimal.js";
import { dualAutoRebalanceOf } from "./auto-grid-dual-auto-rebalance";
import type { AutoGridDualSettings } from "./auto-grid-dual-policy";

/** Ajustar and "Rebalancear agora" of a running Auto Grid dual, as the panel
 * words them (pure). */

/** What Ajustar sends: only the settings the owner changed, against the ones
 * the editor opened on. A direction carries its current `follow` (the switch
 * is the direction buttons' own, never changed here), a shape carries its
 * percent. `undefined` when nothing differs. */
export function dualSettingsChange(
  base: AutoGridDualSettings,
  next: AutoGridDualSettings,
  current: AutoGridDualSettings,
): Record<string, unknown> | undefined {
  const change: Record<string, unknown> = {};
  if (next.abovePercent !== base.abovePercent)
    change.abovePercent = next.abovePercent;
  if (next.belowPercent !== base.belowPercent)
    change.belowPercent = next.belowPercent;
  if (JSON.stringify(next.shape) !== JSON.stringify(base.shape))
    change.shape = next.shape;
  for (const side of ["up", "down"] as const)
    if (next[side].triggerPercent !== base[side].triggerPercent)
      change[side] = {
        follow: current[side].follow,
        triggerPercent: next[side].triggerPercent,
      };
  if (next.rebuildAbovePercent !== base.rebuildAbovePercent)
    change.rebuildAbovePercent = next.rebuildAbovePercent;
  if (next.rebuildAboveMinutes !== base.rebuildAboveMinutes)
    change.rebuildAboveMinutes = next.rebuildAboveMinutes;
  if ((next.hysteresisBins ?? 0) !== (base.hysteresisBins ?? 0))
    change.hysteresisBins = next.hysteresisBins ?? 0;
  // The automatic rebalance's one trigger. Its on/off is the card's button
  // (it acts at once), never Ajustar's: a changed trigger goes with the switch
  // as it is NOW, so saving never turns it on or off. A rule from before it
  // existed reads as OFF with the factory's trigger.
  const was = dualAutoRebalanceOf(base),
    now = dualAutoRebalanceOf(next);
  if (was.triggerPercent !== now.triggerPercent)
    change.autoRebalance = {
      enabled: dualAutoRebalanceOf(current).enabled,
      triggerPercent: now.triggerPercent,
    };
  return Object.keys(change).length ? change : undefined;
}

type PreviewBin = {
  binId: number;
  beforeXRaw: string;
  beforeYRaw: string;
  afterXRaw: string;
  afterYRaw: string;
};
/** The bins nearest the price the preview measures each token in (the Auto
 * Grid's REBALANCE_NOW_NEAR_BINS): the token X in the bins just above the
 * active bin, the token Y from it down. */
export const DUAL_NEAR_BINS = 6;
export type DualRebalanceNear = {
  bins: number;
  /** % of all the token X of the position, before and after (undefined: the
   * position holds none of it, before or after). */
  xBeforePercent?: number;
  xAfterPercent?: number;
  yBeforePercent?: number;
  yAfterPercent?: number;
};
const share = (part: Decimal, whole: Decimal) =>
  whole.gt(0)
    ? part.div(whole).mul(100).toDecimalPlaces(1).toNumber()
    : undefined;
/** Each token in the `n` bins nearest the price, before and after, in % of
 * the token the position holds (the Auto Grid's "Token perto do preço"). */
export function dualRebalanceNear(
  bins: readonly PreviewBin[],
  activeBin: number,
  n = DUAL_NEAR_BINS,
): DualRebalanceNear {
  const sum = (
    key: keyof Omit<PreviewBin, "binId">,
    keep: (bin: PreviewBin) => boolean,
  ) =>
    bins.reduce(
      (total, bin) => (keep(bin) ? total.plus(String(bin[key])) : total),
      new Decimal(0),
    );
  const all = () => true;
  const above = (bin: PreviewBin) =>
    bin.binId > activeBin && bin.binId <= activeBin + n;
  const below = (bin: PreviewBin) =>
    bin.binId <= activeBin && bin.binId > activeBin - n;
  const pick = (
    before: "beforeXRaw" | "beforeYRaw",
    after: "afterXRaw" | "afterYRaw",
    near: (bin: PreviewBin) => boolean,
  ) => ({
    before: share(sum(before, near), sum(before, all)),
    after: share(sum(after, near), sum(after, all)),
  });
  const x = pick("beforeXRaw", "afterXRaw", above);
  const y = pick("beforeYRaw", "afterYRaw", below);
  return {
    bins: n,
    ...(x.before !== undefined ? { xBeforePercent: x.before } : {}),
    ...(x.after !== undefined ? { xAfterPercent: x.after } : {}),
    ...(y.before !== undefined ? { yBeforePercent: y.before } : {}),
    ...(y.after !== undefined ? { yAfterPercent: y.after } : {}),
  };
}

type TriggerView = {
  downBin?: number;
  upBin?: number;
  downPercent?: number;
  upPercent?: number;
};
export type DualRebalanceView = {
  activeBin: number;
  shapeText: string;
  mode: "full" | "sides" | "blocks";
  blocks?: number;
  bins: PreviewBin[];
  cost: { feesLamports: string; rentSol: number; reservedLamports?: string };
  trigger?: {
    enabled: boolean;
    triggerPercent: number;
    referenceFrom: number;
    referenceTo: number;
    inBand: boolean;
    before: TriggerView;
    after: TriggerView;
    asks: boolean;
  };
  near?: DualRebalanceNear;
};
const comma = (n: number) => String(n);
const oneDecimal = (n: number) => n.toFixed(1);
/** "queda no bin 90 (−10,1%) / alta no bin 110 (+10,0%)" (the Auto Grid's). */
export const dualTriggerWords = (v: TriggerView) =>
  [
    v.downBin !== undefined
      ? `queda no bin ${v.downBin} (−${oneDecimal(v.downPercent ?? 0)}%)`
      : undefined,
    v.upBin !== undefined
      ? `alta no bin ${v.upBin} (+${oneDecimal(v.upPercent ?? 0)}%)`
      : undefined,
  ]
    .filter(Boolean)
    .join(" / ") || "sem gatilho";
/** "↓ bin 90 · ↑ bin 110" (the bot's short form). */
export const dualTriggerShort = (v: TriggerView) =>
  [
    v.downBin !== undefined ? `↓ bin ${v.downBin}` : undefined,
    v.upBin !== undefined ? `↑ bin ${v.upBin}` : undefined,
  ]
    .filter(Boolean)
    .join(" · ") || "sem gatilho";
/** The lines of the trigger of the automatic rebalance in the preview (the
 * Auto Grid's: the reference before → after, the next trigger, whether the
 * trigger already asks for this one). */
export function dualRebalanceTriggerLines(
  trigger: NonNullable<DualRebalanceView["trigger"]>,
): string[] {
  if (!trigger.enabled)
    return [
      "Rebalanceamento automático desligado: nenhum gatilho automático antes nem depois disto; é uma ação sua.",
    ];
  return [
    trigger.inBand
      ? `Referência do gatilho: bin ${trigger.referenceFrom} → ${trigger.referenceTo} (o preço de agora).`
      : `Referência do gatilho: continua no bin ${trigger.referenceFrom} (com o preço fora da faixa ela não muda).`,
    `Próximo gatilho depois disto: ${dualTriggerWords(trigger.after)} do bin ${trigger.referenceTo} (hoje: ${dualTriggerWords(trigger.before)} do bin ${trigger.referenceFrom}).`,
    trigger.asks
      ? "O gatilho já pede este rebalanceamento: ele sairia sozinho."
      : "O gatilho ainda não pede este rebalanceamento: é uma ação sua, fora da regra.",
  ];
}
/** The token near the price before → after, one line per token the position
 * holds (a token it holds none of says nothing). */
export function dualRebalanceNearLines(
  near: DualRebalanceNear,
  tokens: { x: { symbol: string }; y: { symbol: string } },
): string[] {
  const line = (
    symbol: string,
    where: string,
    before?: number,
    after?: number,
  ) =>
    before === undefined && after === undefined
      ? []
      : [
          `${symbol} nos ${near.bins} bins ${where}: antes ${comma(before ?? 0)}% do ${symbol}, depois ${comma(after ?? 0)}%.`,
        ];
  return [
    ...line(
      tokens.x.symbol,
      "logo acima do preço",
      near.xBeforePercent,
      near.xAfterPercent,
    ),
    ...line(
      tokens.y.symbol,
      "do preço para baixo",
      near.yBeforePercent,
      near.yAfterPercent,
    ),
  ];
}
type TokenLike = { symbol: string; decimals: number };

const units = (raw: Decimal, decimals: number) =>
  raw.div(new Decimal(10).pow(decimals));
const shown = (value: Decimal) =>
  value
    .toSignificantDigits(6)
    .toFixed()
    .replace(/(\.\d*?)0+$/, "$1");

/** The lines of the "Rebalancear agora" preview, from the bins the engine
 * simulated: the same band, what each token does (it is the position's own,
 * no swap, nothing from the wallet), how many bins carry each token after,
 * the shape and what the network costs. `hideAmounts`: the hidden mode keeps
 * the structure and drops every amount and cost. */
export function dualRebalanceLines(
  preview: DualRebalanceView,
  tokens: { x: TokenLike; y: TokenLike },
  options: { hideAmounts?: boolean } = {},
): string[] {
  const sum = (key: keyof PreviewBin) =>
    preview.bins.reduce((n, bin) => n.plus(String(bin[key])), new Decimal(0));
  const hide = options.hideAmounts === true;
  const amount = (raw: Decimal, token: TokenLike) =>
    hide ? "••••••" : `${shown(units(raw, token.decimals))} ${token.symbol}`;
  const count = (key: "afterXRaw" | "afterYRaw") =>
    preview.bins.filter((bin) => new Decimal(bin[key]).gt(0)).length;
  const above = preview.bins.filter(
    (bin) => bin.binId > preview.activeBin && new Decimal(bin.afterXRaw).gt(0),
  ).length;
  const below = preview.bins.filter(
    (bin) => bin.binId <= preview.activeBin && new Decimal(bin.afterYRaw).gt(0),
  ).length;
  // A token the position holds none of (a dual of a single token): said once,
  // not as "0 antes, 0 depois, em 0 bins".
  const side = (
    token: TokenLike,
    before: "beforeXRaw" | "beforeYRaw",
    after: "afterXRaw" | "afterYRaw",
    where: string,
  ) =>
    sum(before).isZero() && sum(after).isZero()
      ? `${token.symbol}: lado vazio, a posição não tem esse token e nada vem da carteira.`
      : `${token.symbol}: ${amount(sum(before), token)} antes, ${amount(sum(after), token)} depois, em ${count(after)} bins (${where}).`;
  const lines = [
    `Mesma faixa, bins ${preview.bins[0]?.binId} a ${preview.bins.at(-1)?.binId} (bin ativo ${preview.activeBin}); a posição é tirada e depositada de novo em ${preview.shapeText}.`,
    side(tokens.x, "beforeXRaw", "afterXRaw", `${above} acima do preço`),
    side(tokens.y, "beforeYRaw", "afterYRaw", `${below} do preço para baixo`),
    "Sem swap: só o que a posição tem agora é redistribuído; nada vem da carteira.",
    preview.mode === "sides"
      ? "Em duas transações independentes, uma para cada lado do preço."
      : preview.mode === "blocks"
        ? `Em ${preview.blocks ?? "vários"} blocos, um depois do outro (uma rampa só na faixa inteira, um bloco por transação): a faixa passa do que cabe numa transação. O que um bloco devolve à carteira vai para o próximo e nunca é vendido nem varrido.`
        : "Em uma transação, com a faixa inteira.",
  ];
  if (preview.near) lines.push(...dualRebalanceNearLines(preview.near, tokens));
  if (preview.trigger)
    lines.push(...dualRebalanceTriggerLines(preview.trigger));
  if (!hide) {
    const fees = new Decimal(preview.cost.feesLamports).div(1e9);
    const reserved = preview.cost.reservedLamports
      ? new Decimal(preview.cost.reservedLamports).div(1e9)
      : undefined;
    lines.push(
      `Custo: ~${shown(fees)} SOL de taxas de rede${preview.cost.rentSol > 0 ? ` + ~${shown(new Decimal(preview.cost.rentSol))} SOL de aluguel` : ""}${reserved && reserved.gt(0) ? `; reserva até ${shown(reserved.toDecimalPlaces(5, Decimal.ROUND_UP))} SOL do orçamento diário` : ""}.`,
    );
  }
  return lines;
}
