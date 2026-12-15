import Decimal from "decimal.js";
import {
  dualAutoBeforeMove,
  dualAutoRebalanceOf,
  dualRebalanceTriggerFor,
} from "./auto-grid-dual-auto-rebalance";
import {
  dualTriggerFor,
  type AutoGridDualRule,
  type DualSide,
} from "./auto-grid-dual-policy";
import { dualBinPriceText } from "./auto-grid-dual-view";
import { formatAge } from "./age-format";
import { binText, lastBinLabel, lastBinTitle } from "./auto-grid-trigger-view";
import type { Pool } from "./types";

/** The marks of the Auto Grid dual on the card's chart ("Liquidez por bin"),
 * the dual's own counterpart of the Auto Grid's trigger markers: where the
 * AUTOMATIC rebalance fires up and down (the engine's own bins:
 * `dualRebalanceTriggerFor`, hysteresis and the one-bin minimum included),
 * the reference it counts from, where a direction that is ON moves the band
 * (the follower's `dualTriggerFor`), and the one line under the chart.
 * Nothing at all while the automatic rebalance is OFF or the rule is not
 * running. Pure; the chart only draws what this returns. */

export type DualChartMark = {
  bin: number;
  /** The real move of the price from the reference to this bin, in %. */
  percent: number;
  /** "↑ Rebalanceia se subir para $3,900 (+2%) · bin 629". */
  label: string;
  /** For narrow charts: "↑ +2% · $3,900". */
  short: string;
  /** Tooltip and accessible name. */
  title: string;
};

export type DualChartView = {
  reference: { bin: number; label: string; short: string; title: string };
  /** The legend's name of the reference line. */
  referenceLegend: string;
  down?: DualChartMark;
  up?: DualChartMark;
  /** Where a direction that is ON moves the band before the rebalance acts
   * (its early trigger, nearer than the rebalance's, inside the band). */
  follow: { down?: DualChartMark; up?: DualChartMark };
  note: string;
};

/** What the chart reads of a rule. */
export type DualChartRule = Pick<
  AutoGridDualRule,
  | "state"
  | "settings"
  | "minBin"
  | "maxBin"
  | "referenceBin"
  | "lastDirection"
  | "moves"
  | "rebalances"
  | "autoRebalances"
>;

const pct = (n: number) => new Decimal(n).toFixed(2).replace(/\.?0+$/, "");
const exact = (n: number) => new Decimal(n).toFixed(2).replace(/0$/, "");
const sign = (side: DualSide) => (side === "down" ? "−" : "+");
const arrow = (side: DualSide) => (side === "down" ? "↓" : "↑");
const verb = (side: DualSide) => (side === "down" ? "cair" : "subir");

/** The real move of the price from `from` to `to` bins, in % (positive). */
const moveOf = (from: number, to: number, binStep: number) =>
  new Decimal(1)
    .plus(new Decimal(binStep).div(10_000))
    .pow(to - from)
    .minus(1)
    .abs()
    .mul(100)
    .toNumber();

export const DUAL_CHART_WHAT_IT_DOES =
  "o bot tira e redeposita na mesma faixa, forma atual, sem swap";

/** The marks of a rule, or undefined (nothing new on the card) when the
 * automatic rebalance is OFF, the rule is not running (watching or moving),
 * or the rule or the pool step is not fully known. */
export function dualChartView(
  partial: Pick<DualChartRule, "state"> & Partial<DualChartRule>,
  pool: Pool,
  priceOf: (bin: number) => string | undefined = (bin) =>
    dualBinPriceText(pool, bin),
): DualChartView | undefined {
  const binStep = pool.binStep;
  if (!(Number.isSafeInteger(binStep) && binStep > 0)) return undefined;
  if (partial.state !== "watching" && partial.state !== "moving")
    return undefined;
  if (
    !partial.settings ||
    !Number.isSafeInteger(partial.minBin) ||
    !Number.isSafeInteger(partial.maxBin)
  )
    return undefined;
  const rule = partial as DualChartRule;
  const auto = dualAutoRebalanceOf(rule.settings);
  if (!auto.enabled || !Number.isSafeInteger(rule.referenceBin))
    return undefined;
  const ref = rule.referenceBin;
  const inside = (bin: number | undefined): bin is number =>
    bin !== undefined && bin >= rule.minBin && bin <= rule.maxBin;
  const level = (bin: number) => priceOf(bin) ?? `bin ${binText(bin)}`;
  // No move or rebalance landed yet: the reference is the opening's bin.
  const fresh = !rule.moves && !rule.rebalances && !rule.autoRebalances;
  const refName = fresh ? "abertura" : "último rebalanceamento";

  const mark = (
    side: DualSide,
    bin: number,
    what: "rebalance" | "move",
  ): DualChartMark => {
    // The REAL move to this bin (hysteresis and bin rounding included), as
    // the Auto Grid's labels: "+2,0%".
    const percent = moveOf(ref, bin, binStep);
    const move = `${sign(side)}${percent.toFixed(1)}%`;
    const at = level(bin);
    const head =
      what === "rebalance" ? "Rebalanceia" : "Move a faixa (acompanhar)";
    return {
      bin,
      percent,
      label:
        what === "rebalance"
          ? `${arrow(side)} Rebalanceia se ${verb(side)} para ${at} (${move}) · bin ${binText(bin)}`
          : `${side === "down" ? "⇣" : "⇡"} Move a faixa se ${verb(side)} para ${at} (${move}) · bin ${binText(bin)}`,
      short: `${what === "rebalance" ? arrow(side) : side === "down" ? "⇣" : "⇡"} ${move} · ${at}`,
      title: [
        `${head} se o preço ${verb(side)}`,
        `bin ${binText(bin)}`,
        `preço ${at}`,
        `${sign(side)}${exact(percent)}% da referência (${refName}, bin ${binText(ref)})`,
        what === "rebalance"
          ? `aqui ${DUAL_CHART_WHAT_IT_DOES}`
          : "aqui a faixa é refeita em volta do preço novo, mesma largura",
      ].join(" · "),
    };
  };

  const t = dualRebalanceTriggerFor(rule, rule.settings, binStep);
  const down = inside(t.downBin)
    ? mark("down", t.downBin, "rebalance")
    : undefined;
  const up = inside(t.upBin) ? mark("up", t.upBin, "rebalance") : undefined;

  // A direction that is ON moves the band at its early trigger only when
  // that trigger is nearer than the rebalance's (the engine's tie-break,
  // `dualAutoBeforeMove`); otherwise the rebalance fires first and the
  // reference moves with it, so the band moves only past its edge.
  const f = dualTriggerFor(rule, rule.settings, binStep);
  const follow: DualChartView["follow"] = {};
  for (const side of ["down", "up"] as const) {
    const bin = side === "down" ? f.downBin : f.upBin;
    if (
      rule.settings[side].follow &&
      inside(bin) &&
      !dualAutoBeforeMove(rule.settings, { direction: side, reason: "trigger" })
    )
      follow[side] = mark(side, bin, "move");
  }

  const levels = [down, up]
    .filter((m) => m !== undefined)
    .map((m) => level(m.bin));
  const parts = [
    `Rebalanceamento automático: quando o preço andar ${pct(auto.triggerPercent)}%${levels.length ? ` (até ${levels.join(" ou ")})` : ""} ${DUAL_CHART_WHAT_IT_DOES}.`,
  ];
  const following = (["up", "down"] as const)
    .filter((side) => rule.settings[side].follow)
    .map((side) =>
      follow[side]
        ? `se ${verb(side)} ${pct(rule.settings[side].triggerPercent)}%`
        : side === "up"
          ? "acima do topo"
          : "abaixo do piso",
    );
  parts.push(
    following.length
      ? `Acompanhar ligado: a faixa é refeita em volta do preço ${following.join(" ou ")}.`
      : "Fora da faixa ele não rebalanceia (acompanhar desligado).",
  );

  return {
    reference: fresh
      ? {
          bin: ref,
          label: `abertura · bin ${binText(ref)}`,
          short: `abertura · bin ${binText(ref)}`,
          title: `Abertura · bin ${binText(ref)} · ainda sem rebalanceamento: é a referência dos percentuais dos gatilhos`,
        }
      : {
          bin: ref,
          label: lastBinLabel(ref),
          short: lastBinLabel(ref, true),
          title: lastBinTitle(ref),
        },
    referenceLegend: fresh ? "referência (abertura)" : "último rebalanceamento",
    ...(down ? { down } : {}),
    ...(up ? { up } : {}),
    follow,
    note: parts.join(" "),
  };
}

/** The card's line of the last rebalance or move that landed, automatic OR
 * the owner's "Rebalancear agora" (both write `lastMoveAt` and the new
 * reference): "Último rebalanceamento: há 12 min · preço $3,900 (bin 629),
 * referência dos gatilhos". Undefined while nothing landed. Never invents a
 * time. */
export function dualLastRebalanceLine(
  rule: Pick<
    AutoGridDualRule,
    "lastMoveAt" | "referenceBin" | "moves" | "rebalances"
  >,
  now: number,
  priceAt?: string,
): string | undefined {
  if (!rule.lastMoveAt || !(rule.moves || rule.rebalances)) return undefined;
  const age = formatAge(rule.lastMoveAt, now);
  const what = rule.moves
    ? "Último rebalanceamento ou movimento da faixa"
    : "Último rebalanceamento";
  return `${what}: ${age === "—" ? "agora há pouco" : `há ${age}`} · ${priceAt ? `preço ${priceAt} ` : ""}(bin ${binText(rule.referenceBin)}), referência dos gatilhos`;
}
