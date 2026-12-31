import type { WalletClosedPosition } from "./types";
import type { Quote } from "./quote";
import { filterClosedWorld } from "./portfolio-world";
import { closedResultPnl } from "./position-unit";
import { PERFORMANCE_TIME_ZONE, type PnlUnit } from "./portfolio-performance";
import {
  rangeDepth,
  type OpeningShape,
  type PositionOpening,
} from "./performance-openings";

export interface BreakdownBucket {
  label: string;
  closes: number;
  wins: number;
  losses: number;
  pnl: number;
  /** Percent of decided closes that won; undefined without one. */
  winRate?: number;
  /** What a close of this bar gives, on average (its expected value): the
   * total alone grows with how many there were. Undefined without one. */
  average?: number;
}
export interface BreakdownGroup {
  key:
    | "hour"
    | "weekday"
    | "deposit"
    | "held"
    | "baseFee"
    | "binStep"
    | "shape"
    | "depth"
    | "entry"
    | "result";
  /** Only some closes can be placed here (the shape and the range come
   * from this terminal's own operations; the deposit from the history):
   * how many are, and what they are. */
  covered?: number;
  coveredNote?: string;
  title: string;
  buckets: BreakdownBucket[];
}
export interface PeriodRow {
  days: number;
  closes: number;
  activeDays: number;
  pnl: number;
  fees?: number;
  winRate?: number;
  profitFactor?: number;
}
export interface PerformanceBreakdown {
  closes: number;
  groups: BreakdownGroup[];
  /** Deepest fall of the cumulative PnL from a prior peak (≤ 0; the curve
   * starts at 0). */
  drawdown: number;
  /** PnL of the 10 best closes over the net PnL, in percent; undefined when
   * the net is not positive (the ratio means nothing then). */
  topTenShare?: number;
  periods: PeriodRow[];
}

type Close = {
  value: number;
  closedAt: number;
  openedAt?: number;
  depositUsd?: number;
  /** The result in US$, whatever the unit shown: what the bands cut by. */
  usd?: number;
  fees?: number;
  baseFee: number;
  binStep: number;
  pool: string;
  opening?: PositionOpening;
};

const time = (iso?: string) => {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? t : undefined;
};
const finite = (v?: number) =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;

function closesOf(
  positions: WalletClosedPosition[],
  unit: PnlUnit,
  world: Quote,
  openings?: ReadonlyMap<string, PositionOpening>,
): Close[] {
  const out: Close[] = [];
  const seen = new Set<string>();
  for (const p of filterClosedWorld(positions, world)) {
    if (seen.has(p.address)) continue;
    seen.add(p.address);
    const usd = finite(closedResultPnl(p.pnl).usd);
    const value = unit === "sol" ? finite(p.pnl.sol) : usd;
    const closedAt = time(p.pnl.closedAt);
    if (
      p.pnl.status === "unavailable" ||
      value === undefined ||
      closedAt === undefined
    )
      continue;
    out.push({
      value,
      closedAt,
      openedAt: time(p.pnl.openedAt),
      depositUsd: finite(p.pnl.depositsUsd),
      usd,
      fees: finite(unit === "sol" ? p.pnl.feesSol : p.pnl.feesUsd),
      baseFee: p.pool.baseFee,
      binStep: p.pool.binStep,
      pool: p.pool.address,
      opening: openings?.get(p.address),
    });
  }
  return out.sort((a, b) => a.closedAt - b.closedAt);
}

function bucket(label: string, closes: Close[]): BreakdownBucket {
  const wins = closes.filter((c) => c.value > 0).length;
  const losses = closes.filter((c) => c.value < 0).length;
  const pnl = closes.reduce((s, c) => s + c.value, 0);
  return {
    label,
    closes: closes.length,
    wins,
    losses,
    pnl,
    winRate: wins + losses ? (wins / (wins + losses)) * 100 : undefined,
    average: closes.length ? pnl / closes.length : undefined,
  };
}

/** Buckets by an upper bound: `edges[i]` closes bucket i (exclusive); the
 * last label takes everything from the last edge up. */
function ranged(
  closes: Close[],
  read: (c: Close) => number | undefined,
  edges: number[],
  labels: string[],
) {
  const groups: Close[][] = labels.map(() => []);
  for (const c of closes) {
    const v = read(c);
    if (v === undefined || !Number.isFinite(v)) continue;
    const i = edges.findIndex((edge) => v < edge);
    groups[i === -1 ? labels.length - 1 : i].push(c);
  }
  return labels.map((label, i) => bucket(label, groups[i]));
}

const hourOf = new Intl.DateTimeFormat("en-GB", {
  timeZone: PERFORMANCE_TIME_ZONE,
  hour: "2-digit",
  hourCycle: "h23",
});
const weekdayOf = new Intl.DateTimeFormat("en-US", {
  timeZone: PERFORMANCE_TIME_ZONE,
  weekday: "short",
});
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
export const WEEKDAY_LABELS = ["Dom", "Seg", "Ter", "Qua", "Qui", "Sex", "Sáb"];
const dayOf = new Intl.DateTimeFormat("en-CA", {
  timeZone: PERFORMANCE_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function groupsOf(closes: Close[]): BreakdownGroup[] {
  const hours: Close[][] = Array.from({ length: 24 }, () => []);
  const weekdays: Close[][] = Array.from({ length: 7 }, () => []);
  for (const c of closes) {
    hours[Number(hourOf.format(c.closedAt)) % 24].push(c);
    weekdays[WEEKDAYS.indexOf(weekdayOf.format(c.closedAt))]?.push(c);
  }
  return [
    {
      key: "hour",
      title: "Pela hora do fechamento (Brasília)",
      buckets: hours.map((h, i) => bucket(String(i).padStart(2, "0"), h)),
    },
    {
      key: "weekday",
      title: "Pelo dia da semana",
      buckets: weekdays.map((d, i) => bucket(WEEKDAY_LABELS[i], d)),
    },
    {
      key: "deposit",
      title: "Pelo tamanho do depósito",
      covered: closes.filter((c) => c.depositUsd !== undefined).length,
      coveredNote: "com o depósito no histórico",
      buckets: ranged(
        closes,
        (c) => c.depositUsd,
        [100, 300, 1_000, 3_000, 10_000],
        ["<$100", "$100–300", "$300–1k", "$1k–3k", "$3k–10k", ">$10k"],
      ),
    },
    {
      key: "held",
      title: "Por quanto tempo ficou aberta",
      buckets: ranged(
        closes,
        (c) =>
          c.openedAt !== undefined && c.closedAt >= c.openedAt
            ? c.closedAt - c.openedAt
            : undefined,
        [HOUR, 6 * HOUR, DAY, 3 * DAY, 7 * DAY, 30 * DAY],
        ["<1h", "1–6h", "6–24h", "1–3d", "3–7d", "7–30d", ">30d"],
      ),
    },
    {
      key: "baseFee",
      title: "Pela taxa base da pool",
      buckets: ranged(
        closes,
        (c) => c.baseFee,
        [0.1, 0.25, 1, 2, 5],
        ["<0.1%", "0.1–0.25%", "0.25–1%", "1–2%", "2–5%", "5%+"],
      ),
    },
    {
      key: "binStep",
      title: "Pelo bin step da pool",
      buckets: ranged(
        closes,
        (c) => c.binStep,
        [10, 25, 80, 150],
        ["1–9", "10–24", "25–79", "80–149", "150+"],
      ),
    },
  ];
}

/** How big each result was, in bands of US$: a high win rate can hide a
 * few large losses, and the bands show them (count and total of each). */
function resultGroup(closes: Close[]): BreakdownGroup {
  return {
    key: "result",
    title: "Pelo tamanho do resultado de cada posição",
    covered: closes.filter((c) => c.usd !== undefined).length,
    coveredNote: "com resultado em USD",
    buckets: ranged(
      closes,
      (c) => c.usd,
      [-50, -10, 0, 10, 50],
      [
        "perdeu > $50",
        "−$50 a −$10",
        "−$10 a 0",
        "0 a +$10",
        "+$10 a +$50",
        "ganhou > $50",
      ],
    ),
  };
}

const SHAPES: [OpeningShape, string][] = [
  ["spot", "Spot"],
  ["curve", "Curve"],
  ["bidask", "Bid-Ask"],
  ["bidask-spot", "Bid-Ask + Spot"],
  ["autogrid", "Auto Grid"],
  ["dual", "Dual"],
];

/** By how the position was set up: its shape and the depth of its range
 * (both from this terminal's operations, so only positions it opened or
 * reshaped), and the first entry in a pool against the re-entries (among
 * these closes: a pool closed before the window reads as a first entry). */
function setupGroups(closes: Close[], recorded: boolean): BreakdownGroup[] {
  const groups: BreakdownGroup[] = [];
  if (recorded) {
    const shaped = closes.filter((c) => c.opening?.shape);
    groups.push({
      key: "shape",
      title: "Pelo formato da posição",
      covered: shaped.length,
      buckets: SHAPES.map(([shape, label]) =>
        bucket(
          label,
          shaped.filter((c) => c.opening!.shape === shape),
        ),
      ),
    });
    const depth = (c: Close) =>
      c.opening?.bins ? rangeDepth(c.opening.bins, c.binStep) : undefined;
    groups.push({
      key: "depth",
      title: "Pela largura da faixa (topo ÷ fundo)",
      covered: closes.filter((c) => depth(c) !== undefined).length,
      buckets: ranged(
        closes,
        depth,
        [1.5, 2, 4, 10],
        ["<×1.5", "×1.5–2", "×2–4", "×4–10", ">×10"],
      ),
    });
  }
  const seen = new Set<string>();
  const first: Close[] = [],
    again: Close[] = [];
  for (const c of [...closes].sort(
    (a, b) => (a.openedAt ?? a.closedAt) - (b.openedAt ?? b.closedAt),
  )) {
    (seen.has(c.pool) ? again : first).push(c);
    seen.add(c.pool);
  }
  groups.push({
    key: "entry",
    title: "Primeira entrada na pool × reentrada",
    buckets: [bucket("1ª entrada", first), bucket("Reentrada", again)],
  });
  return groups;
}

function drawdownOf(closes: Close[]) {
  let total = 0,
    peak = 0,
    worst = 0;
  for (const c of closes) {
    total += c.value;
    peak = Math.max(peak, total);
    worst = Math.min(worst, total - peak);
  }
  return worst;
}

function periodOf(closes: Close[], days: number, now: number): PeriodRow {
  const inside = closes.filter((c) => c.closedAt > now - days * DAY);
  const gain = inside
    .filter((c) => c.value > 0)
    .reduce((s, c) => s + c.value, 0);
  const loss = -inside
    .filter((c) => c.value < 0)
    .reduce((s, c) => s + c.value, 0);
  const b = bucket("", inside);
  const fees = inside.map((c) => c.fees);
  return {
    days,
    closes: inside.length,
    activeDays: new Set(inside.map((c) => dayOf.format(c.closedAt))).size,
    pnl: b.pnl,
    fees: fees.every((f) => f !== undefined)
      ? fees.reduce<number>((s, f) => s + f!, 0)
      : undefined,
    winRate: b.winRate,
    profitFactor: loss > 0 ? gain / loss : undefined,
  };
}

/** World: the one asked for (default SOL), as performanceStats. */
export function performanceBreakdown(
  positions: WalletClosedPosition[],
  unit: PnlUnit,
  world: Quote = "SOL",
  now = Date.now(),
  /** This terminal's record of each position (performance-openings.ts):
   * with it, the breakdowns by shape and by range depth. */
  openings?: ReadonlyMap<string, PositionOpening>,
): PerformanceBreakdown {
  const closes = closesOf(positions, unit, world, openings);
  const net = closes.reduce((s, c) => s + c.value, 0);
  const topTen = [...closes]
    .sort((a, b) => b.value - a.value)
    .slice(0, 10)
    .reduce((s, c) => s + c.value, 0);
  return {
    closes: closes.length,
    groups: [
      resultGroup(closes),
      ...groupsOf(closes),
      ...setupGroups(closes, !!openings),
    ],
    drawdown: drawdownOf(closes),
    topTenShare: net > 0 ? (topTen / net) * 100 : undefined,
    periods: [7, 30, 90].map((d) => periodOf(closes, d, now)),
  };
}

/** Closes a bar needs before the sentence under the title compares it: one
 * good day is not "the best day". */
export const VERDICT_MIN_CLOSES = 3;

const WEEKDAY_NAMES: Record<string, string> = {
  Dom: "domingo",
  Seg: "segunda",
  Ter: "terça",
  Qua: "quarta",
  Qui: "quinta",
  Sex: "sexta",
  Sáb: "sábado",
};
const spoken = (key: BreakdownGroup["key"], label: string) => {
  switch (key) {
    case "weekday":
      return WEEKDAY_NAMES[label] ?? label;
    case "hour":
      return `${label}h`;
    case "deposit":
      return `depósito ${label}`;
    case "held":
      return `aberta ${label}`;
    case "baseFee":
      return `taxa ${label}`;
    case "binStep":
      return `bin step ${label}`;
    case "depth":
      return `faixa ${label}`;
    default:
      return label;
  }
};
const closesText = (n: number) =>
  `${n} ${n === 1 ? "fechamento" : "fechamentos"}`;

/** What a chart says, in one plain sentence: its best and worst bars by the
 * total PnL they plot, among those with enough closes. `amount` writes a
 * total as the bars do (veiled in privacy mode). */
export function breakdownVerdict(
  group: BreakdownGroup,
  amount: (pnl: number) => string,
): string {
  const few = "Ainda são poucos fechamentos para comparar.";
  const enough = group.buckets.filter((b) => b.closes >= VERDICT_MIN_CLOSES);
  if (group.key === "result") {
    // The bars ARE the results: what they tell is which one is usual.
    const total = group.buckets.reduce((sum, b) => sum + b.closes, 0);
    const most = Math.max(...group.buckets.map((b) => b.closes));
    if (most < VERDICT_MIN_CLOSES) return few;
    const usual = group.buckets.filter((b) => b.closes === most);
    return usual.length === 1
      ? `Resultado mais comum: ${usual[0].label} (${most} de ${closesText(total)}).`
      : `Resultados mais comuns: ${usual.map((b) => b.label).join(" e ")} (${closesText(most)} cada).`;
  }
  if (enough.length < 2) return few;
  const ordered = [...enough].sort((a, b) => b.pnl - a.pnl);
  const best = ordered[0],
    worst = ordered.at(-1)!;
  // Written equal: nothing to tell apart.
  if (Math.abs(best.pnl - worst.pnl) < 0.005)
    return "Sem diferença entre as barras comparadas.";
  const name = (b: BreakdownBucket) =>
    `${spoken(group.key, b.label)} (${amount(b.pnl)} em ${closesText(b.closes)})`;
  // "Todas" is every bar drawn, the ones with few closes too.
  const every = (agrees: (pnl: number) => boolean) =>
    group.buckets.every((b) => !b.closes || agrees(b.pnl));
  if (every((pnl) => pnl > 0))
    return `Todas deram lucro. Mais: ${name(best)}. Menos: ${name(worst)}.`;
  if (every((pnl) => pnl < 0))
    return `Todas deram prejuízo. Menor perda: ${name(best)}. Maior: ${name(worst)}.`;
  return `Melhor: ${name(best)}. Pior: ${name(worst)}.`;
}
