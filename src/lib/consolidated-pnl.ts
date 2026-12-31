import { SOL, USDC, USDT } from "./tokens";
import {
  openPnlShareModel,
  walletClosedShareModel,
  type PnlShareModel,
} from "./pnl-share-card";
import type { Position, WalletClosedPosition } from "./types";
import type { TokenMetadata } from "./token-images";
import type { Quote } from "./quote";
import { filterClosedWorld, filterWorld } from "./portfolio-world";

/** World: both (resolves a ticker; no amounts). */
export function pnlTokenSymbol(
  mint: string,
  symbol: string,
  metadata: ReadonlyMap<string, TokenMetadata>,
) {
  const token = metadata.get(mint);
  return token?.mint === mint && token.symbol?.trim()
    ? token.symbol.trim()
    : symbol;
}

export const GROUP_TIME_ZONE = "America/Sao_Paulo";
/** World: both (a calendar day). */
export function openingDay(timestamp: string) {
  const time = Date.parse(timestamp);
  if (!Number.isFinite(time)) return "";
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: GROUP_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(time);
  const get = (type: string) => parts.find((p) => p.type === type)?.value;
  return `${get("year")}-${get("month")}-${get("day")}`;
}

export type ConsolidatedMember = {
  address: string;
  pool: string;
  token: string;
  symbol: string;
  openedAt: string;
  model: PnlShareModel;
  /** Set ("USDC") only for a dollar-world member; absent for SOL, so every SOL
   * member keeps its shape. A group never mixes the two. */
  world?: "USDC";
};
export type PnlGroup = {
  id: string;
  token: string;
  symbol: string;
  day: string;
  members: ConsolidatedMember[];
  model: PnlShareModel;
};

// Addresses, rather than symbols, distinguish unrelated tokens with equal names.
// Non-quote pairs remain separate because either asset could be the target token.
// World: both (an identity of mints; the world is kept apart by the callers).
export function pnlTokenIdentity(
  x: { mint: string; symbol: string },
  y: { mint: string; symbol: string },
) {
  const quotes = new Set([SOL, USDC, USDT]);
  if (quotes.has(y.mint) && !quotes.has(x.mint))
    return { token: x.mint, symbol: x.symbol };
  if (quotes.has(x.mint) && !quotes.has(y.mint))
    return { token: y.mint, symbol: y.symbol };
  if (x.mint === SOL || y.mint === SOL) return { token: SOL, symbol: "SOL" };
  const pair = [x, y].sort((a, b) => a.mint.localeCompare(b.mint));
  return {
    token: pair.map((t) => t.mint).join(":"),
    symbol: pair.map((t) => t.symbol).join("-"),
  };
}

/** The members (open and closed positions) of ONE world: the other world's
 * positions never join, so a group never sums SOL and dollar results.
 * World: the one asked for (default SOL). */
export function consolidatedMembers(
  allPositions: Position[],
  allClosed: WalletClosedPosition[],
  observedAt: string,
  metadata: ReadonlyMap<string, TokenMetadata> = new Map(),
  world: Quote = "SOL",
) {
  const positions = filterWorld(allPositions, world);
  const closed = filterClosedWorld(allClosed, world);
  const seen = new Set<string>();
  const members: ConsolidatedMember[] = [];
  let missingOpening = 0;
  const add = (
    address: string,
    pool: string,
    token: { token: string; symbol: string },
    model: PnlShareModel,
  ) => {
    if (seen.has(address)) return;
    seen.add(address);
    if (!model.openedAt || !openingDay(model.openedAt)) {
      missingOpening++;
      return;
    }
    members.push({
      address,
      pool,
      ...token,
      openedAt: model.openedAt,
      model,
      ...(world === "USDC" ? { world } : {}),
    });
  };
  // A still-open on-chain snapshot wins over a stale closed index entry.
  for (const original of positions) {
    const x = {
      ...original.pool.x,
      symbol: pnlTokenSymbol(
        original.pool.x.mint,
        original.pool.x.symbol,
        metadata,
      ),
    };
    const y = {
      ...original.pool.y,
      symbol: pnlTokenSymbol(
        original.pool.y.mint,
        original.pool.y.symbol,
        metadata,
      ),
    };
    const p = {
      ...original,
      pool: { ...original.pool, x, y, name: `${x.symbol}/${y.symbol}` },
    };
    add(
      p.address,
      p.pool.address,
      pnlTokenIdentity(p.pool.x, p.pool.y),
      openPnlShareModel(p, observedAt),
    );
  }
  for (const original of closed) {
    const symbolX = pnlTokenSymbol(
      original.pool.tokenX,
      original.pool.symbolX,
      metadata,
    );
    const symbolY = pnlTokenSymbol(
      original.pool.tokenY,
      original.pool.symbolY,
      metadata,
    );
    const p = {
      ...original,
      pool: {
        ...original.pool,
        symbolX,
        symbolY,
        name: `${symbolX}/${symbolY}`,
      },
    };
    add(
      p.address,
      p.pool.address,
      pnlTokenIdentity(
        { mint: p.pool.tokenX, symbol: p.pool.symbolX },
        { mint: p.pool.tokenY, symbol: p.pool.symbolY },
      ),
      walletClosedShareModel(p),
    );
  }
  return { members, missingOpening };
}

const finite = (n: unknown): n is number =>
  typeof n === "number" && Number.isFinite(n);

function aggregate(
  members: ConsolidatedMember[],
  symbol: string,
  day: string,
  observedAt: string,
): PnlShareModel {
  const currency = (unit: "usd" | "sol") => {
    const usable = members.filter(
      (m) => m.model.pnlStatus !== "unavailable" && finite(m.model[unit]),
    );
    const basis = unit === "usd" ? "depositsUsd" : "depositsSol";
    const value = usable.length
      ? usable.reduce((s, m) => s + m.model[unit]!, 0)
      : undefined;
    const complete =
      finite(value) &&
      usable.length === members.length &&
      usable.every((m) => m.model.pnlStatus === "ready");
    // A member partial only in the other currency still has this side whole:
    // its own value over its own basis, the percent it already shows.
    const deposits =
      finite(value) &&
      usable.length === members.length &&
      usable.every((m) => finite(m.model[basis]) && m.model[basis]! > 0)
        ? usable.reduce((s, m) => s + m.model[basis]!, 0)
        : undefined;
    const percent =
      finite(value) && finite(deposits) && deposits > 0
        ? (value / deposits) * 100
        : undefined;
    return {
      value: finite(value) ? value : undefined,
      covered: usable.length,
      complete,
      deposits: finite(deposits) ? deposits : undefined,
      percent: finite(percent) ? percent : undefined,
    };
  };
  const usd = currency("usd"),
    sol = currency("sol");
  // A dollar-world group has no SOL side at all: it is whole when its dollar
  // side is, and says nothing about SOL.
  const dollar = members.every((m) => m.world === "USDC");
  const opened = Math.min(...members.map((m) => Date.parse(m.openedAt)));
  const open = members.filter((m) => m.model.state === "open").length;
  const closed = members.length - open;
  const closedTimes = members.map((m) => Date.parse(m.model.closedAt || ""));
  const allClosedTimes = !open && closedTimes.every(Number.isFinite);
  const end = open
    ? Date.parse(observedAt)
    : allClosedTimes
      ? Math.max(...closedTimes)
      : NaN;
  const common = (key: "binStep" | "baseFee") => {
    const first = members[0].model[key];
    return finite(first) && members.every((m) => m.model[key] === first)
      ? first
      : undefined;
  };
  const pools = new Map<string, PnlShareModel>();
  for (const m of members)
    if (!pools.has(m.pool) || m.model.state === "open")
      pools.set(m.pool, m.model);
  const tvls = members.map((m) => m.model.tvl);
  const tvlsSol = members.map((m) => m.model.tvlSol);
  const binCounts = members.map((m) => m.model.bins);
  const partial = dollar ? !usd.complete : !usd.complete || !sol.complete;
  return {
    state: open ? (closed ? "mixed" : "open") : "closed",
    name: symbol,
    openedAt: new Date(opened).toISOString(),
    closedAt: allClosedTimes ? new Date(end).toISOString() : undefined,
    observedAt: Number.isFinite(Date.parse(observedAt))
      ? observedAt
      : undefined,
    duration:
      Number.isFinite(end) && end >= opened ? (end - opened) / 1000 : undefined,
    pnlStatus:
      usd.value === undefined && sol.value === undefined
        ? "unavailable"
        : partial
          ? "partial"
          : "ready",
    reason: partial
      ? dollar
        ? `Cobertura: USD ${usd.covered}/${members.length}. Valores disponíveis somados; bases incompletas não geram percentual.`
        : `Cobertura: USD ${usd.covered}/${members.length}; SOL ${sol.covered}/${members.length}. Valores disponíveis somados; bases incompletas não geram percentual.`
      : undefined,
    usd: usd.value,
    sol: sol.value,
    // Real dollars over the dollars put in; none when a member has none.
    usdPercent: usd.percent,
    solPercent: sol.percent,
    depositsUsd: usd.deposits,
    depositsSol: sol.deposits,
    priceUnit: "",
    bins: binCounts.every(finite)
      ? binCounts.reduce((s, n) => s + n, 0)
      : undefined,
    tvl: tvls.every(finite) ? tvls.reduce((s, n) => s + n, 0) : undefined,
    tvlSol: tvlsSol.every(finite)
      ? tvlsSol.reduce((s, n) => s + n, 0)
      : undefined,
    binStep: common("binStep"),
    baseFee: common("baseFee"),
    distribution: [],
    distributionSource: "unavailable",
    consolidated: {
      positions: members.length,
      pools: pools.size,
      open,
      closed,
      day,
      coveredUsd: usd.covered,
      coveredSol: sol.covered,
    },
  };
}

/** Groups the members of one world by token and opening day; members of
 * different worlds never share a group (the dollar world's key is prefixed).
 * World: each group is of one world. */
export function groupPnlPositions(
  members: ConsolidatedMember[],
  observedAt: string,
  windowMinutes = 60,
): PnlGroup[] {
  if (
    !Number.isFinite(windowMinutes) ||
    windowMinutes <= 0 ||
    windowMinutes > 1440
  )
    throw new Error("Intervalo de abertura inválido.");
  const groups: PnlGroup[] = [];
  const sorted = [...members].sort(
    (a, b) =>
      Date.parse(a.openedAt) - Date.parse(b.openedAt) ||
      a.address.localeCompare(b.address),
  );
  const latest = new Map<string, PnlGroup>();
  const seen = new Set<string>();
  for (const member of sorted) {
    if (seen.has(member.address)) continue;
    seen.add(member.address);
    const day = openingDay(member.openedAt);
    if (!day) continue;
    const key =
      member.world === "USDC"
        ? `USDC:${member.token}:${day}`
        : `${member.token}:${day}`;
    let group = latest.get(key);
    // Anchor to the first opening: a chain of close times must not span the whole day.
    if (
      !group ||
      Date.parse(member.openedAt) - Date.parse(group.members[0].openedAt) >
        windowMinutes * 60000
    ) {
      group = {
        id: `${key}:${member.address}`,
        token: member.token,
        symbol: member.symbol,
        day,
        members: [],
        model: member.model,
      };
      groups.push(group);
      latest.set(key, group);
    }
    group.members.push(member);
  }
  for (const group of groups)
    group.model = aggregate(group.members, group.symbol, group.day, observedAt);
  return groups.sort(
    (a, b) =>
      Date.parse(b.members[0].openedAt) - Date.parse(a.members[0].openedAt),
  );
}

/** One card for the closes of a calendar period (a day, a week or a month of
 * the Desempenho calendar): every close of `closed` summed as one group, named
 * `name` and dated `period`. Undefined when none has an opening time.
 * World: the one asked for (default SOL). */
export function periodShareModel(
  closed: WalletClosedPosition[],
  name: string,
  period: string,
  observedAt: string,
  world: Quote = "SOL",
): PnlShareModel | undefined {
  // A close whose opening time the index lacks still counts in its period
  // (the day's list shows it): dated from its close.
  const dated = closed.map((p) =>
    p.pnl.openedAt || !p.pnl.closedAt
      ? p
      : { ...p, pnl: { ...p.pnl, openedAt: p.pnl.closedAt } },
  );
  const { members } = consolidatedMembers(
    [],
    dated,
    observedAt,
    new Map(),
    world,
  );
  if (!members.length) return undefined;
  const model = aggregate(
    members,
    name,
    openingDay(members[0].openedAt) ?? "",
    observedAt,
  );
  // Of the same closes the PnL sums: the two parts always add up to it.
  const gross = (unit: "usd" | "sol") => {
    const values = members
      .filter((m) => m.model.pnlStatus !== "unavailable")
      .map((m) => m.model[unit])
      .filter(finite);
    return values.length
      ? {
          [unit]: {
            profit: values.reduce((s, v) => s + Math.max(v, 0), 0),
            loss: values.reduce((s, v) => s + Math.min(v, 0), 0),
          },
        }
      : {};
  };
  return {
    ...model,
    consolidated: {
      ...model.consolidated!,
      period,
      gross: { ...gross("usd"), ...gross("sol") },
    },
  };
}

export type PerformanceSummary = {
  total: number;
  /** Capital-weighted fee APR: Σ(APR × average capital) ÷ Σ average capital. */
  apr: Record<
    "usd" | "sol",
    { value?: number; covered: number; estimated: boolean }
  >;
  /** Sums of the per-position split; covered counts the positions included. */
  fees: Record<"usd" | "sol", { value?: number; covered: number }>;
  price: Record<"usd" | "sol", { value?: number; covered: number }>;
  /** Share of observed time in range (7d), pooled across positions. */
  presence: { percent?: number; covered: number; observedMs: number };
};

/** Fee APR, fee/price split and time in range over the positions of ONE
 * world (the others are not counted, not even in `total`, and never weigh the
 * APR). Default "SOL": the existing summary; "USDC" is the dollar world's own
 * (its `usd` side is the figure, its `sol` side is empty). World: the one
 * asked for. */
export function performanceSummary(
  allPositions: Position[],
  world: Quote = "SOL",
): PerformanceSummary {
  const positions = filterWorld(allPositions, world);
  const apr = (unit: "usd" | "sol") => {
    let weighted = 0,
      capital = 0,
      covered = 0,
      estimated = false;
    for (const p of positions) {
      const a = p.performance?.feeApr;
      const rate = a?.[unit];
      const base = unit === "usd" ? a?.capitalUsd : a?.capitalSol;
      if (!a || a.status === "unavailable" || !finite(rate) || !finite(base))
        continue;
      weighted += rate * base;
      capital += base;
      covered++;
      estimated ||= a.status === "estimated";
    }
    return {
      value: capital > 0 ? weighted / capital : undefined,
      covered,
      estimated,
    };
  };
  const sum = (key: "fees" | "price", unit: "usd" | "sol") => {
    const field = `${key}${unit === "usd" ? "Usd" : "Sol"}` as
      | "feesUsd"
      | "feesSol"
      | "priceUsd"
      | "priceSol";
    const values = positions
      .map((p) => p.performance?.decomposition[field])
      .filter(finite);
    return {
      value: values.length ? values.reduce((s, v) => s + v, 0) : undefined,
      covered: values.length,
    };
  };
  let observed = 0,
    inside = 0,
    covered = 0;
  for (const p of positions) {
    const r = p.rangePresence;
    if (!r || !(r.observedMs > 0)) continue;
    observed += r.observedMs;
    inside += r.inRangeMs;
    covered++;
  }
  return {
    total: positions.length,
    apr: { usd: apr("usd"), sol: apr("sol") },
    fees: { usd: sum("fees", "usd"), sol: sum("fees", "sol") },
    price: { usd: sum("price", "usd"), sol: sum("price", "sol") },
    presence: {
      percent: observed > 0 ? (inside / observed) * 100 : undefined,
      covered,
      observedMs: observed,
    },
  };
}
