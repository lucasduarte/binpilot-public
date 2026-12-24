import { serverEnv } from "./runtime-config";
import Decimal from "decimal.js";
import { readJson } from "./read-json";
import { z } from "zod";
import type {
  Position,
  Operation,
  ClosedPositionPnl,
  LedgerEvent,
  PositionPerformance,
} from "./types";
import {
  feeApr,
  totalApr,
  pnlDecomposition,
  unavailablePerformance,
  type CapitalFlow,
} from "./position-performance";
import { SOL, USDC } from "./tokens";
import { quoteOfPool, type Quote } from "./quote";
import { pricesWithPoolFallback } from "./pool-price";
import { EXIT_MAX_PRICE_AGE_SLOTS } from "./position-exit-policy";
import { get, put, list } from "./store";
import {
  externalLiquidityFlows,
  type ExternalLiquidityFlows,
} from "./internal-liquidity-flows";
import {
  ClosedHistoryArchive,
  historyFingerprint,
} from "./closed-history-cache";
import {
  jupiterPrices,
  verifiedMarketPrices,
  type MarketPrices,
} from "./jupiter-prices";
import { SAME_MOMENT_SLOTS } from "./slot-time";
import { logSwallowed } from "./diagnostic-log";

const quantity = z.string().refine((v) => {
  try {
    const d = new Decimal(v);
    return d.isFinite() && d.gte(0);
  } catch {
    return false;
  }
});
const tokenAmount = z.object({ amount: quantity, usd: quantity });
const totals = z.object({
  tokenX: tokenAmount,
  tokenY: tokenAmount,
  total: z.object({ usd: quantity, sol: quantity.nullish() }),
});
const rowSchema = z.object({
  positionAddress: z.string(),
  isClosed: z.boolean(),
  createdAt: z.number().int().nonnegative().nullish(),
  closedAt: z.number().int().nonnegative().nullish(),
  allTimeDeposits: totals,
  allTimeWithdrawals: totals,
  allTimeFees: totals,
});
const pageSchema = z.object({
  positions: z.array(rowSchema),
  hasNext: z.boolean(),
  tokenX: z.string().nullable(),
  tokenY: z.string().nullable(),
  totalCount: z.number().int().nonnegative().optional(),
});
export type PositionHistory = z.infer<typeof rowSchema>;
type HistoryResult = {
  rows: Map<string, PositionHistory>;
  tokenX?: string;
  tokenY?: string;
  message?: string;
};
const historyCache = new Map<
  string,
  { until: number; result: HistoryResult }
>();
const historyPending = new Map<string, Promise<HistoryResult>>();
const closedArchive = new ClosedHistoryArchive<PositionHistory>(
  (raw) => {
    const page = pageSchema.parse(raw);
    if (page.positions.some((row) => !row.isClosed))
      throw new Error("Unexpected open position in closed history");
    return {
      rows: page.positions,
      hasNext: page.hasNext,
      identity: JSON.stringify([page.tokenX, page.tokenY]),
      totalCount: page.totalCount,
    };
  },
  (row) => row.positionAddress,
  (row) => row.closedAt ?? undefined,
);

const eventSchema = z.object({
  signature: z.string().min(1),
  ixIndex: z.number().int().nonnegative(),
  eventType: z.enum(["add", "remove", "claim_fee", "claim_reward"]),
  positionAddress: z.string(),
  poolAddress: z.string(),
  userAddress: z.string(),
  slot: z.number().int().nonnegative(),
  tokenX: z.string(),
  tokenY: z.string(),
  amountX: quantity,
  amountY: quantity,
  totalUsd: quantity,
});
export type IndexedPositionEvent = z.infer<typeof eventSchema>;
type EventHistory = { events?: IndexedPositionEvent[]; message?: string };
const eventCache = new Map<string, { until: number; result: EventHistory }>();
const eventPending = new Map<string, Promise<EventHistory>>();
const indexingMessage =
  "Aguardando a Meteora reconciliar os aportes, retiradas e coletas com a última movimentação confirmada. Os saldos atuais continuam disponíveis.";

export async function indexedPositionEvents(
  address: string,
  checkpointSignature = "latest",
): Promise<EventHistory> {
  const base = serverEnv().METEORA_DATA_URL;
  const key = historyFingerprint([
    serverEnv().SOLANA_NETWORK,
    base,
    address,
    checkpointSignature,
  ]);
  const saved = eventCache.get(key);
  if (saved && saved.until > Date.now()) return saved.result;
  let request = eventPending.get(key);
  if (!request) {
    request = (async (): Promise<EventHistory> => {
      try {
        // The official historical endpoint returns the complete event list;
        // unlike /pnl it has no page/page_size parameters.
        const response = await readJson(
          `${base}/positions/${encodeURIComponent(address)}/historical`,
          { timeoutMs: 10000 },
        );
        return z
          .object({ events: z.array(eventSchema).max(10000) })
          .parse(response);
      } catch (error) {
        logSwallowed("position-pnl:indexedPositionEvents", error);
        return {
          message:
            "Não foi possível conferir os eventos históricos da posição na Meteora. O PnL será atualizado após a reconciliação.",
        };
      }
    })();
    eventPending.set(key, request);
  }
  try {
    const result = await request;
    eventCache.set(key, {
      until: Date.now() + (result.message ? 5000 : 20000),
      result,
    });
    if (eventCache.size > 200)
      eventCache.delete(eventCache.keys().next().value!);
    return result;
  } finally {
    if (eventPending.get(key) === request) eventPending.delete(key);
  }
}

// Verify identity, the chain checkpoint, and the aggregate used as cost basis.
// Seeing the last signature alone is insufficient: /historical and /pnl may
// index/cache at different times. An additional deposit is never market profit.
export function historyCheckpointError(
  wallet: string,
  p: Position,
  history: PositionHistory,
  events?: IndexedPositionEvent[],
): string | undefined {
  const checkpoint = p.historyCheckpoint;
  if (!checkpoint)
    return "Não foi possível conferir a última movimentação confirmada da posição. O PnL aguarda uma nova consulta à Solana.";
  if (checkpoint.slot > checkpoint.snapshotSlot || !events?.length)
    return indexingMessage;
  let foundCheckpoint = false;
  const seenEvents = new Set<string>();
  const flows = {
    add: { x: new Decimal(0), y: new Decimal(0), usd: new Decimal(0) },
    remove: { x: new Decimal(0), y: new Decimal(0), usd: new Decimal(0) },
    fees: { x: new Decimal(0), y: new Decimal(0), usd: new Decimal(0) },
  };
  for (const event of events) {
    const identity = `${event.signature}:${event.ixIndex}:${event.eventType}`;
    if (seenEvents.has(identity)) return indexingMessage;
    seenEvents.add(identity);
    if (
      event.positionAddress !== p.address ||
      event.poolAddress !== p.pool.address ||
      event.userAddress !== wallet ||
      event.slot > checkpoint.slot ||
      (event.eventType !== "claim_reward" &&
        (event.tokenX !== p.pool.x.mint || event.tokenY !== p.pool.y.mint))
    )
      return indexingMessage;
    if (
      event.signature === checkpoint.signature &&
      event.slot === checkpoint.slot
    )
      foundCheckpoint = true;
    const flow =
      event.eventType === "add" || event.eventType === "remove"
        ? flows[event.eventType]
        : flows.fees;
    flow.x = flow.x.plus(event.amountX);
    flow.y = flow.y.plus(event.amountY);
    flow.usd = flow.usd.plus(event.totalUsd);
  }
  if (!foundCheckpoint) return indexingMessage;
  // API aggregates can contain floating-point serialization residue. Allow
  // only sub-atomic rounding for quantities and tiny relative USD residue.
  const equals = (a: Decimal, b: string, tolerance: Decimal) =>
    a
      .minus(b)
      .abs()
      .lte(Decimal.max(tolerance, a.abs().mul("1e-12")));
  for (const [kind, historical] of [
    ["add", history.allTimeDeposits],
    ["remove", history.allTimeWithdrawals],
    ["fees", history.allTimeFees],
  ] as const) {
    const flow = flows[kind];
    if (!equals(flow.usd, historical.total.usd, new Decimal("0.00000001")))
      return indexingMessage;
    // Reward tokens may differ from the pool pair, so their units cannot be
    // added to X/Y. The combined historical USD amount includes those rewards.
    if (
      kind !== "fees" &&
      (!equals(
        flow.x,
        historical.tokenX.amount,
        new Decimal(10).pow(-p.pool.x.decimals).div(2),
      ) ||
        !equals(
          flow.y,
          historical.tokenY.amount,
          new Decimal(10).pow(-p.pool.y.decimals).div(2),
        ))
    )
      return indexingMessage;
  }
}

export async function verifiedPositionEvents(
  wallet: string,
  position: Position,
  history: PositionHistory,
): Promise<EventHistory> {
  const checkpoint = position.historyCheckpoint;
  if (!checkpoint || checkpoint.slot > checkpoint.snapshotSlot)
    return { message: historyCheckpointError(wallet, position, history) };
  const key = historyFingerprint([
    "verified-events-v1",
    serverEnv().SOLANA_NETWORK,
    serverEnv().METEORA_DATA_URL,
    wallet,
    position.address,
    position.pool.address,
    position.pool.x.mint,
    position.pool.x.decimals,
    position.pool.y.mint,
    position.pool.y.decimals,
  ]);
  const proof = historyFingerprint([
    checkpoint.signature,
    checkpoint.slot,
    history,
  ]);
  const saved = await get<{ events: unknown; at: number; proof: string }>(
    "verified-position-events",
    key,
    wallet,
  ).catch(
    (error) => (
      logSwallowed("position-pnl:verifiedPositionEvents#1", error),
      null
    ),
  );
  if (
    saved &&
    saved.proof === proof &&
    saved.at <= Date.now() &&
    Date.now() - saved.at < 24 * 60 * 60_000
  ) {
    const events = z.array(eventSchema).max(10000).safeParse(saved.events);
    if (
      events.success &&
      !historyCheckpointError(wallet, position, history, events.data)
    )
      return { events: events.data };
  }
  const indexed = await indexedPositionEvents(
    position.address,
    checkpoint.signature,
  );
  const message =
    indexed.message ||
    historyCheckpointError(wallet, position, history, indexed.events);
  if (message) return { ...indexed, message };
  // The aggregate and last on-chain movement are part of the stored proof. A new
  // deposit, withdrawal, claim or provider correction cannot reuse this proof.
  await put("verified-position-events", key, wallet, {
    proof,
    events: indexed.events,
    at: Date.now(),
  }).catch((error) => {
    logSwallowed("position-pnl:verifiedPositionEvents#2", error);
  });
  return indexed;
}

export async function positionHistory(
  wallet: string,
  pool: string,
  status: "open" | "closed" = "open",
): Promise<HistoryResult> {
  const base = serverEnv().METEORA_DATA_URL,
    scope = [
      "position-pnl-v1",
      serverEnv().SOLANA_NETWORK,
      base,
      wallet,
      pool,
      status,
    ],
    key = historyFingerprint(scope);
  const saved = historyCache.get(key);
  if (saved && saved.until > Date.now()) return saved.result;
  let request = historyPending.get(key);
  if (!request) {
    request = (async (): Promise<HistoryResult> => {
      if (status === "closed") {
        try {
          const snapshot = await closedArchive.load(
            scope,
            wallet,
            async (page) => {
              const query = new URLSearchParams({
                user: wallet,
                status,
                page_size: "100",
                page: String(page),
              });
              return pageSchema.parse(
                await readJson(
                  `${base}/positions/${encodeURIComponent(pool)}/pnl?${query}`,
                  { timeoutMs: 10000 },
                ),
              );
            },
          );
          const [tokenX, tokenY] = JSON.parse(snapshot.identity) as (
            | string
            | null
          )[];
          return {
            rows: new Map(
              snapshot.rows.map((row) => [row.positionAddress, row]),
            ),
            tokenX: tokenX || undefined,
            tokenY: tokenY || undefined,
          };
        } catch (error) {
          logSwallowed("position-pnl:positionHistory#1", error);
          return {
            rows: new Map(),
            message:
              "Histórico da Meteora em atualização ou indisponível. As páginas completas serão retomadas na próxima consulta.",
          };
        }
      }
      const rows = new Map<string, PositionHistory>();
      let tokenX: string | undefined, tokenY: string | undefined;
      try {
        for (let page = 1; page <= 100; page++) {
          const query = new URLSearchParams({
            user: wallet,
            status,
            page_size: "100",
            page: String(page),
          });
          const response = await readJson(
            `${base}/positions/${encodeURIComponent(pool)}/pnl?${query}`,
            { timeoutMs: 10000 },
          );
          const data = pageSchema.parse(response);
          if (
            page > 1 &&
            (tokenX !== (data.tokenX || undefined) ||
              tokenY !== (data.tokenY || undefined))
          )
            throw new Error("Pair changed");
          tokenX = data.tokenX || undefined;
          tokenY = data.tokenY || undefined;
          for (const row of data.positions)
            if (!row.isClosed) rows.set(row.positionAddress, row);
          if (!data.hasNext) return { rows, tokenX, tokenY };
        }
      } catch (error) {
        logSwallowed("position-pnl:positionHistory#2", error);
        /* Do not return an incomplete historical basis as zero. */
      }
      return {
        rows: new Map(),
        message: "Histórico da Meteora indisponível ou ainda não indexado.",
      };
    })();
    historyPending.set(key, request);
  }
  try {
    const result = await request;
    historyCache.set(key, {
      until: Date.now() + (result.message ? 5000 : 20000),
      result,
    });
    if (historyCache.size > 200)
      historyCache.delete(historyCache.keys().next().value!);
    return result;
  } finally {
    if (historyPending.get(key) === request) historyPending.delete(key);
  }
}

// A closed position has no live balances to mark. Each currency retains the
// recorded value of its deposits, withdrawals and collections at event time.
//
// Dollar world (`quote` "USDC", the pair's world; SOL when absent): the result
// is in US$ from Meteora's own all-time USD totals, with every `*Sol` field
// undefined and the SOL-based dollar conversion left out. Same statuses: ready
// with the dollar result and nothing to caveat, partial with a caveat,
// unavailable without a result.
export function closedPositionPnl(
  history?: PositionHistory,
  external?: ExternalLiquidityFlows,
  quote: Quote = "SOL",
): ClosedPositionPnl {
  const world = quote === "USDC" ? ({ quote: "USDC" } as const) : {};
  if (!history?.isClosed)
    return {
      status: "unavailable",
      reason:
        "Fechamento confirmado. Aguardando a indexação do histórico na Meteora.",
      ...world,
    };
  if (external?.valid === false)
    return { status: "unavailable", reason: external.reason, ...world };
  const result = (unit: "usd" | "sol") => {
    const deposits = historicalValue(history.allTimeDeposits, unit),
      withdrawals = historicalValue(history.allTimeWithdrawals, unit),
      fees = historicalValue(history.allTimeFees, unit);
    if (!deposits?.gt(0) || !withdrawals || !fees) return {};
    const pnl = withdrawals
      .plus(fees)
      .minus(deposits)
      .minus(external?.transferTaxes?.[unit] ?? 0)
      .plus(external?.transitChange?.[unit] ?? 0);
    const basisText = external?.deposits[unit];
    const basis = external
      ? basisText === undefined
        ? undefined
        : new Decimal(basisText)
      : deposits;
    const externalWithdrawals = external
      ? external.withdrawals[unit]
      : withdrawals.toString();
    return {
      value: pnl.toNumber(),
      percent: basis?.gt(0) ? pnl.div(basis).mul(100).toNumber() : undefined,
      deposits: basis?.toNumber(),
      withdrawals:
        externalWithdrawals === undefined
          ? undefined
          : Number(externalWithdrawals),
      fees: fees.toNumber(),
    };
  };
  const openedAt = history.createdAt
    ? new Date(history.createdAt * 1000).toISOString()
    : undefined;
  const closedAt = history.closedAt
    ? new Date(history.closedAt * 1000).toISOString()
    : undefined;
  if (quote === "USDC") {
    const dollars = result("usd"),
      state =
        dollars.value === undefined
          ? "unavailable"
          : external?.reason
            ? "partial"
            : "ready";
    return {
      status: state,
      quote: "USDC",
      usd: dollars.value,
      usdPercent: dollars.percent,
      usdHistorical: dollars.value,
      usdHistoricalPercent: dollars.percent,
      depositsUsd: dollars.deposits,
      withdrawalsUsd: dollars.withdrawals,
      feesUsd: dollars.fees,
      closedAt,
      openedAt,
      reason:
        external?.reason ||
        (state === "ready"
          ? undefined
          : "Faltam valores históricos para concluir o PnL em dólar."),
    };
  }
  const sol = result("sol");
  // A closed position has no "now": the SOL price is the one its withdrawals
  // were valued at (their USD over their SOL).
  const wUsd = historicalValue(history.allTimeWithdrawals, "usd"),
    wSol = historicalValue(history.allTimeWithdrawals, "sol");
  const exitSolUsd =
    wUsd && wSol?.gt(0) ? wUsd.div(wSol).toNumber() : undefined;
  const historicalUsd = result("usd");
  const usd = usdOfSol(historicalUsd, sol, exitSolUsd),
    status =
      usd.value !== undefined && sol.value !== undefined && !external?.reason
        ? "ready"
        : usd.value === undefined && sol.value === undefined
          ? "unavailable"
          : "partial";
  return {
    status,
    usd: usd.value,
    sol: sol.value,
    usdPercent: usd.percent,
    solPercent: sol.percent,
    usdHistorical: historicalUsd.value,
    usdHistoricalPercent: historicalUsd.percent,
    depositsUsd: usd.deposits,
    depositsSol: sol.deposits,
    withdrawalsUsd: usd.withdrawals,
    withdrawalsSol: sol.withdrawals,
    feesUsd: usd.fees,
    feesSol: sol.fees,
    closedAt: history.closedAt
      ? new Date(history.closedAt * 1000).toISOString()
      : undefined,
    openedAt: history.createdAt
      ? new Date(history.createdAt * 1000).toISOString()
      : undefined,
    reason:
      external?.reason ||
      (status === "ready"
        ? undefined
        : "Faltam valores históricos para concluir o PnL nesta moeda."),
  };
}

export async function accountingFlowsForHistory(
  wallet: string,
  pool: string,
  tokenX: string,
  tokenY: string,
  history: PositionHistory,
  operations?: Operation[],
  quote?: Quote,
): Promise<ExternalLiquidityFlows> {
  const [indexed, local] = await Promise.all([
    indexedPositionEvents(history.positionAddress),
    operations
      ? Promise.resolve(operations)
      : list<Operation>("operation", wallet),
  ]);
  const result = externalLiquidityFlows({
    wallet,
    pool,
    tokenX,
    tokenY,
    history,
    events: indexed.events || [],
    operations: local,
    ...(quote ? { quote } : {}),
  });
  return indexed.message || !indexed.events?.length
    ? {
        ...result,
        valid: false,
        reason:
          indexed.message ||
          "Aguardando os eventos históricos para conferir aportes externos e redistribuições de liquidez.",
      }
    : result;
}

/** How many closes one enrichment computes the PnL of. */
export const ENRICHED_CLOSES = 20;
/** The closes enrichClosedOperations and enrichCycleOperations compute the
 * PnL of among `operations`: the wallet's completed closes on mainnet with
 * their pool and position, the first ENRICHED_CLOSES in list order. */
export const enrichedCloses = (wallet: string, operations: Operation[]) =>
  operations
    .filter(
      (op) =>
        op.wallet === wallet &&
        op.network === "mainnet-beta" &&
        op.input.action === "close" &&
        op.status === "completed" &&
        !!op.input.pool &&
        !!op.input.position,
    )
    .slice(0, ENRICHED_CLOSES);

export async function enrichClosedOperations(
  wallet: string,
  operations: Operation[],
  targets = operations,
): Promise<Operation[]> {
  // Keep the full ledger for internal-flow reconciliation even when only one
  // selected close needs enrichment (for example, opening its share card).
  const closed = enrichedCloses(wallet, targets);
  if (!closed.length) return targets;
  const pools = [...new Set(closed.map((op) => op.input.pool!))],
    histories = new Map<string, HistoryResult>();
  for (let offset = 0; offset < pools.length; offset += 3)
    await Promise.all(
      pools.slice(offset, offset + 3).map(async (pool) => {
        histories.set(pool, await positionHistory(wallet, pool, "closed"));
      }),
    );
  const ids = new Set(closed.map((op) => op.id));
  // The world of each close: what it stored, else what its pair says, with
  // the token's symbol the build recorded (a stable-like symbol keeps it in
  // the SOL world, exactly as the open position was judged).
  const closeQuote = (op: Operation): Quote =>
    op.quote ??
    op.input.quote ??
    quoteOfPool({
      mintX: histories.get(op.input.pool!)?.tokenX,
      mintY: histories.get(op.input.pool!)?.tokenY,
      symbolX:
        typeof op.details.symbolX === "string" ? op.details.symbolX : undefined,
    });
  const flowViews = new Map<string, ExternalLiquidityFlows>();
  for (let offset = 0; offset < closed.length; offset += 3)
    await Promise.all(
      closed.slice(offset, offset + 3).map(async (op) => {
        const history = histories.get(op.input.pool!);
        const row = history?.rows.get(op.input.position!);
        if (row && history?.tokenX && history?.tokenY)
          flowViews.set(
            op.id,
            await accountingFlowsForHistory(
              wallet,
              op.input.pool!,
              history.tokenX,
              history.tokenY,
              row,
              operations,
              closeQuote(op),
            ),
          );
      }),
    );
  const enriched = targets.map((op) => {
    if (!ids.has(op.id)) return op;
    const history = histories.get(op.input.pool!),
      row = history?.rows.get(op.input.position!);
    const pairMatches =
      history?.tokenX === op.details.tokenX &&
      history?.tokenY === op.details.tokenY;
    const pnl = closedPositionPnl(
      pairMatches ? row : undefined,
      flowViews.get(op.id),
      closeQuote(op),
    );
    if (
      typeof op.details.feeOwner === "string" &&
      op.details.feeOwner !== wallet &&
      row &&
      new Decimal(row.allTimeFees.total.usd).gt(0)
    ) {
      return {
        ...op,
        closedPnl: {
          status: "unavailable" as const,
          ...(pnl.quote ? { quote: pnl.quote } : {}),
          openedAt: pnl.openedAt,
          closedAt: pnl.closedAt,
          reason:
            "As taxas têm beneficiário externo. O histórico agregado não comprova quanto foi recebido por esta carteira.",
        },
      };
    }
    if (history?.message) pnl.reason = history.message;
    return { ...op, closedPnl: pnl };
  });
  return enriched;
}

function value(
  amount: string,
  mint: string,
  decimals: number,
  prices: MarketPrices,
): Decimal | undefined {
  const n = new Decimal(amount);
  if (n.isZero()) return new Decimal(0);
  const price = prices[mint];
  return price && price.decimals === decimals ? n.mul(price.usd) : undefined;
}
function total(values: (Decimal | undefined)[]) {
  if (!values.length) return new Decimal(0);
  return values.some((v) => v === undefined)
    ? undefined
    : Decimal.sum(...(values as Decimal[]));
}
function historicalValue(
  flow: PositionHistory["allTimeDeposits"],
  unit: "usd" | "sol",
) {
  const n = flow.total[unit];
  const empty =
    new Decimal(flow.tokenX.amount).isZero() &&
    new Decimal(flow.tokenY.amount).isZero();
  // A nonzero flow with a zero valuation signals missing historical prices.
  if (n == null)
    return empty && flow.total.usd === "0" ? new Decimal(0) : undefined;
  const amount = new Decimal(n);
  return amount.gt(0) || empty ? amount : undefined;
}

/** The USD of a result is its SOL result times a SOL price (the owner's rule:
 * the PnL is always in SOL, the dollar value is only that figure converted).
 * Without a SOL result the USD one stays as it was computed. */
function usdOfSol<T extends { value?: number; percent?: number }>(
  usd: T,
  sol: { value?: number; percent?: number },
  solUsd: number | undefined,
) {
  if (sol.value === undefined || !(solUsd && solUsd > 0)) return usd;
  return {
    ...usd,
    value: sol.value * solUsd,
    percent: sol.percent ?? usd.percent,
  };
}

/** Marks balances/PnL, then derives fee APR and the fees × price/IL split
 * from the same reconciled inputs (no additional reads). */
export function markPosition(
  p: Position,
  prices: MarketPrices,
  history?: PositionHistory,
  external?: ExternalLiquidityFlows,
  context: {
    events?: IndexedPositionEvent[];
    observedAt?: number;
    /** Local receipts by signature (SOL price of each flow). */
    receipts?: ReadonlyMap<string, LedgerEvent>;
  } = {},
): Position {
  const result = markPositionValues(p, prices, history, external);
  // Analytics only: a failure here must never break the PnL read that the
  // TP/SL monitor and the dashboard depend on.
  try {
    result.performance = positionPerformance(
      result,
      prices,
      history,
      external,
      context,
    );
  } catch (error) {
    logSwallowed("position-pnl:markPosition", error);
    result.performance = unavailablePerformance(
      "Desempenho indisponível para esta leitura.",
    );
  }
  return result;
}

/** A flow's SOL value. A flow of SOL alone is its own amount, exact and with
 * no price; any other is its historical USD at the SOL price its own receipt
 * recorded at execution. None for such a flow made elsewhere (no receipt
 * here) or with no SOL price near its slot. */
function flowSol(event: IndexedPositionEvent, receipt?: LedgerEvent) {
  const x = new Decimal(event.amountX),
    y = new Decimal(event.amountY);
  if (
    (event.tokenX === SOL || x.isZero()) &&
    (event.tokenY === SOL || y.isZero())
  )
    return (
      event.tokenX === SOL ? x : event.tokenY === SOL ? y : new Decimal(0)
    ).toFixed();
  const price = receipt?.pricesAtExecution?.[SOL];
  if (
    !price ||
    !Number.isFinite(price.usd) ||
    price.usd <= 0 ||
    !Number.isSafeInteger(price.blockId) ||
    Math.abs(price.blockId - event.slot) > SAME_MOMENT_SLOTS
  )
    return undefined;
  return new Decimal(event.totalUsd).div(price.usd).toFixed();
}

/** The APR's caveat when a block of an episode was valued in SOL at an
 * estimated price. */
const ESTIMATED_TRANSIT_CAPITAL =
  "O capital em SOL de um bloco de redistribuição é estimado: falta a cotação do SOL daquele momento.";
function positionPerformance(
  p: Position,
  prices: MarketPrices,
  history: PositionHistory | undefined,
  external: ExternalLiquidityFlows | undefined,
  context: {
    events?: IndexedPositionEvent[];
    observedAt?: number;
    receipts?: ReadonlyMap<string, LedgerEvent>;
  },
): PositionPerformance {
  const a = p.accounting;
  if (!a || !p.pnl || p.pnl.status === "unavailable" || !history)
    return unavailablePerformance(
      p.pnl?.reason || "Histórico de aportes ainda não disponível na Meteora.",
    );
  // The dollar world has no SOL split: nothing below is converted by a SOL
  // price and no flow carries a SOL value.
  const dollar = p.quote === "USDC";
  const solPrice =
    !dollar && prices[SOL]?.decimals === 9 ? prices[SOL].usd : undefined;
  const pending =
    a.pendingFeesUsd !== undefined && a.pendingRewardsUsd !== undefined
      ? a.pendingFeesUsd + a.pendingRewardsUsd
      : undefined;
  const internal = new Set(external?.internalSignatures || []);
  const flows: CapitalFlow[] = [
    ...(context.events || [])
      .filter(
        (e) =>
          (e.eventType === "add" || e.eventType === "remove") &&
          !internal.has(e.signature),
      )
      .map((e) => ({
        kind: e.eventType as "add" | "remove",
        slot: e.slot,
        usd: e.totalUsd,
        sol: dollar
          ? undefined
          : flowSol(e, context.receipts?.get(e.signature)),
        order: e.ixIndex,
      })),
    // The blocks of an episode are internal, but what one hands to the
    // wallet beyond what it puts back (its transit, the crossed bins' share)
    // leaves the capital at work until a later block puts it back.
    ...(external?.transitFlows || []).map((flow) => ({
      ...flow,
      sol: dollar ? undefined : flow.sol,
    })),
  ];
  const decomposition = pnlDecomposition({
    // Historical dollars, like the claimed fees, deposits and HODL value
    // beside it: used only when there is no SOL split to convert.
    totalUsd: p.pnl.usdHistorical,
    totalSol: p.pnl.sol,
    claimedUsd: a.claimedUsd,
    claimedSol: a.claimedSol,
    pendingUsd: pending,
    solPriceUsd: solPrice,
    hodlUsd: a.hodl.status === "ready" ? a.hodl.valueUsd : undefined,
    hodlSol: a.hodl.status === "ready" ? a.hodl.valueSol : undefined,
    depositsUsd: p.pnl.depositsUsd,
    depositsSol: p.pnl.depositsSol,
    reason: p.pnl.reason,
  });
  if (dollar) {
    // With no SOL result the split is complete in dollars alone.
    decomposition.status =
      decomposition.totalUsd !== undefined ? "ready" : "unavailable";
    if (decomposition.status === "ready") delete decomposition.reason;
  }
  if (a.hodl.status === "ready") {
    a.hodl.marketUsd = decomposition.marketUsd;
    a.hodl.marketSol = decomposition.marketSol;
    a.hodl.impermanentUsd = decomposition.impermanentUsd;
    a.hodl.impermanentSol = decomposition.impermanentSol;
  }
  const apr = feeApr({
    claimedUsd: a.claimedUsd,
    claimedSol: a.claimedSol,
    pendingUsd: pending,
    solPriceUsd: solPrice,
    depositsUsd: p.pnl.depositsUsd,
    depositsSol: p.pnl.depositsSol,
    withdrawalsUsd: a.withdrawalsUsd,
    withdrawalsSol: a.withdrawalsSol,
    flows,
    snapshotSlot: p.snapshotSlot ?? p.historyCheckpoint?.snapshotSlot,
    openedAtMs: history.createdAt ? history.createdAt * 1000 : undefined,
    observedAtMs: context.observedAt,
    unavailableReason:
      p.feesOwnedByWallet === false
        ? "As taxas desta posição pertencem a outro beneficiário."
        : undefined,
  });
  if (dollar && apr.reason) {
    // The only caveat left is the SOL one, which has no meaning here.
    const reason = apr.reason
      .replace(/\s*Sem base histórica em SOL para o APR nessa moeda\./, "")
      .trim();
    if (reason) apr.reason = reason;
    else delete apr.reason;
  }
  // Its SOL capital rests on a block of an episode valued at an estimated
  // SOL price (internal-liquidity-flows transitFlows): never "ready".
  if (
    !dollar &&
    apr.status === "ready" &&
    apr.sol !== undefined &&
    external?.transitFlows?.some((flow) => flow.estimated)
  ) {
    apr.status = "estimated";
    apr.reason = [apr.reason, ESTIMATED_TRANSIT_CAPITAL]
      .filter(Boolean)
      .join(" ");
  }
  return {
    decomposition,
    feeApr: apr,
    totalApr: totalApr(apr, decomposition, dollar),
  };
}

/** What a position holds, in dollars, at the prices given: the principal, the
 * owned fees and the farm rewards. `undefined` where a price is missing. */
function markedAmounts(p: Position, prices: MarketPrices) {
  const principal = total([
    value(p.amountX, p.pool.x.mint, p.pool.x.decimals, prices),
    value(p.amountY, p.pool.y.mint, p.pool.y.decimals, prices),
  ]);
  const fees = total([
    value(
      p.feesOwnedByWallet === false ? "0" : p.feeX,
      p.pool.x.mint,
      p.pool.x.decimals,
      prices,
    ),
    value(
      p.feesOwnedByWallet === false ? "0" : p.feeY,
      p.pool.y.mint,
      p.pool.y.decimals,
      prices,
    ),
  ]);
  // A farm reward is neither token of the pair: only Jupiter prices it.
  // With no price at all it is left out of what the card shows (a floor of
  // the real PnL, marked as such) instead of hiding everything; a TP/SL rule
  // never decides on that floor (position-exit-policy.ts).
  const unpricedRewards: string[] = [];
  const rewards = total(
    (p.rewards || []).map((r) => {
      const worth = value(r.amount, r.mint, r.decimals, prices);
      if (
        worth !== undefined ||
        r.mint === p.pool.x.mint ||
        r.mint === p.pool.y.mint
      )
        return worth;
      if (!unpricedRewards.includes(r.mint)) unpricedRewards.push(r.mint);
      return new Decimal(0);
    }),
  );
  return { principal, fees, rewards, unpricedRewards };
}

/** USDC is "a dollar" only as far as Jupiter says so: the position stays
 * priced at the real USDC price and this is the distance (0.5%) from $1
 * past which the reading carries a depeg warning. */
export const USDC_DEPEG_TOLERANCE = 0.005;

/** The prices a position needs, by role. `value`: the ones its value and PnL
 * are computed from. `costOnly`: needed only to turn network costs (always
 * SOL) into dollars; their absence never touches the value or the PnL.
 * - SOL world: SOL (the base), both tokens of the pair, the farm rewards.
 * - Dollar world: both tokens (the second one is USDC, decimals 6) and the
 *   rewards; SOL is cost-only. */
export function requiredPricesOf(
  p: Pick<Position, "pool"> & Partial<Pick<Position, "rewards">>,
  quote: Quote = quoteOfPool(p.pool),
): { value: string[]; costOnly: string[] } {
  const rewards = (p.rewards || []).map((r) => r.mint);
  const pair = [p.pool.x.mint, p.pool.y.mint, ...rewards];
  return quote === "USDC"
    ? { value: [...new Set(pair)], costOnly: [SOL] }
    : { value: [...new Set([SOL, ...pair])], costOnly: [] };
}

function markDollarValues(
  p: Position,
  prices: MarketPrices,
  history?: PositionHistory,
  external?: ExternalLiquidityFlows,
): Position {
  const { principal, fees, rewards, unpricedRewards } = markedAmounts(
    p,
    prices,
  );
  const usdcPrice = prices[USDC]?.decimals === 6 ? prices[USDC].usd : undefined;
  const solPrice = prices[SOL]?.decimals === 9 ? prices[SOL].usd : undefined;
  const result: Position = {
    ...p,
    quote: "USDC",
    valueUsd: principal?.toNumber(),
    feesUsd: fees?.toNumber(),
    valueSol: undefined,
    feesSol: undefined,
  };
  if (usdcPrice !== undefined && Math.abs(usdcPrice - 1) > USDC_DEPEG_TOLERANCE)
    result.quoteDepeg = { price: usdcPrice };
  else delete result.quoteDepeg;
  if (solPrice) result.costSolUsd = solPrice;
  else delete result.costSolUsd;
  const current = total([principal, fees, rewards]);
  result.accounting = {
    checked: !!history,
    prices: [],
    flows: [],
    checkpoint: p.historyCheckpoint,
    principalUsd: principal?.toNumber(),
    pendingFeesUsd: fees?.toNumber(),
    pendingRewardsUsd: rewards?.toNumber(),
    ...(unpricedRewards.length ? { unpricedRewards } : {}),
    hodl: {
      status: "unavailable",
      reason: "A comparação aguarda histórico reconciliado e preços recentes.",
    },
  };
  if (!history || history.isClosed || history.positionAddress !== p.address) {
    result.pnl = {
      status: "unavailable",
      reason: "Histórico de aportes ainda não disponível na Meteora.",
    };
    return result;
  }
  if (external?.valid === false) {
    result.pnl = { status: "unavailable", reason: external.reason };
    result.accounting.checked = false;
    result.accounting.reason = external.reason;
    return result;
  }
  result.openedAt ||= history.createdAt
    ? new Date(history.createdAt * 1000).toISOString()
    : undefined;
  const ambiguousFeeHistory =
    p.feesOwnedByWallet === false &&
    !new Decimal(history.allTimeFees.total.usd).isZero();
  if (ambiguousFeeHistory) {
    result.pnl = {
      status: "unavailable",
      reason:
        "As taxas pertencem a outro beneficiário. O histórico mistura coletas e recompensas; o lucro da carteira aguarda atribuição verificável desses recebimentos.",
    };
    result.accounting.reason = result.pnl.reason;
    return result;
  }
  const deposits = historicalValue(history.allTimeDeposits, "usd"),
    withdrawals = historicalValue(history.allTimeWithdrawals, "usd"),
    claimed = historicalValue(history.allTimeFees, "usd");
  const historyComplete = !!deposits?.gt(0) && !!withdrawals && !!claimed;
  let usd: { value?: number; percent?: number; deposits?: number } = {};
  if (historyComplete && current) {
    const pnl = current
      .plus(withdrawals!)
      .plus(claimed!)
      .minus(deposits!)
      .minus(external?.transferTaxes?.usd ?? 0)
      .plus(external?.transitChange?.usd ?? 0);
    const basisText = external?.deposits.usd;
    const basis = external
      ? basisText === undefined
        ? undefined
        : new Decimal(basisText)
      : deposits;
    usd = {
      value: pnl.toNumber(),
      percent: basis?.gt(0) ? pnl.div(basis).mul(100).toNumber() : undefined,
      deposits: basis?.toNumber(),
    };
  }
  const status =
    usd.value !== undefined && !external?.reason
      ? "ready"
      : usd.value !== undefined || historyComplete
        ? "partial"
        : "unavailable";
  result.pnl = {
    usd: usd.value,
    usdPercent: usd.percent,
    usdHistorical: usd.value,
    usdHistoricalPercent: usd.percent,
    depositsUsd: usd.deposits,
    status,
    reason:
      external?.reason ||
      (status === "ready"
        ? undefined
        : current === undefined
          ? "Falta um preço confiável da Jupiter para avaliar o token e o USDC da posição."
          : "Histórico de aportes ou preços históricos incompleto. Aguardando a Meteora."),
  };
  const accounting = result.accounting;
  accounting.depositsUsd = usd.deposits;
  accounting.withdrawalsUsd = external
    ? Number(external.withdrawals.usd)
    : withdrawals?.toNumber();
  accounting.reason = external?.reason;
  accounting.claimedUsd = claimed?.toNumber();
  const withdrawn =
    new Decimal(
      external?.withdrawals.x ?? history.allTimeWithdrawals.tokenX.amount,
    ).gt(0) ||
    new Decimal(
      external?.withdrawals.y ?? history.allTimeWithdrawals.tokenY.amount,
    ).gt(0);
  const held = total([
    value(
      external?.deposits.x ?? history.allTimeDeposits.tokenX.amount,
      p.pool.x.mint,
      p.pool.x.decimals,
      prices,
    ),
    value(
      external?.deposits.y ?? history.allTimeDeposits.tokenY.amount,
      p.pool.y.mint,
      p.pool.y.decimals,
      prices,
    ),
  ]);
  if (!withdrawn && held && current && claimed && usd.deposits !== undefined) {
    const lp = current.plus(claimed);
    accounting.hodl = {
      status: "ready",
      baselineX: external?.deposits.x ?? history.allTimeDeposits.tokenX.amount,
      baselineY: external?.deposits.y ?? history.allTimeDeposits.tokenY.amount,
      valueUsd: held.toNumber(),
      lpValueUsd: lp.toNumber(),
      differenceUsd: lp.minus(held).toNumber(),
    };
  } else if (withdrawn)
    accounting.hodl.reason =
      "Houve retirada de capital. A comparação requer uma baseline por lote para não distorcer o resultado.";
  return result;
}

function markPositionValues(
  p: Position,
  prices: MarketPrices,
  history?: PositionHistory,
  external?: ExternalLiquidityFlows,
): Position {
  if (quoteOfPool(p.pool) === "USDC")
    return markDollarValues(p, prices, history, external);
  const { principal, fees, rewards, unpricedRewards } = markedAmounts(
    p,
    prices,
  );
  const solPrice = prices[SOL]?.decimals === 9 ? prices[SOL].usd : undefined;
  const result: Position = {
    ...p,
    valueUsd: principal?.toNumber(),
    feesUsd: fees?.toNumber(),
    valueSol: solPrice ? principal?.div(solPrice).toNumber() : undefined,
    feesSol: solPrice ? fees?.div(solPrice).toNumber() : undefined,
  };
  const current = total([principal, fees, rewards]);
  result.accounting = {
    checked: !!history,
    prices: [],
    flows: [],
    checkpoint: p.historyCheckpoint,
    principalUsd: principal?.toNumber(),
    pendingFeesUsd: fees?.toNumber(),
    pendingRewardsUsd: rewards?.toNumber(),
    ...(unpricedRewards.length ? { unpricedRewards } : {}),
    hodl: {
      status: "unavailable",
      reason: "A comparação aguarda histórico reconciliado e preços recentes.",
    },
  };
  if (!history || history.isClosed || history.positionAddress !== p.address) {
    result.pnl = {
      status: "unavailable",
      reason: "Histórico de aportes ainda não disponível na Meteora.",
    };
    return result;
  }
  if (external?.valid === false) {
    result.pnl = { status: "unavailable", reason: external.reason };
    result.accounting.checked = false;
    result.accounting.reason = external.reason;
    return result;
  }
  result.openedAt ||= history.createdAt
    ? new Date(history.createdAt * 1000).toISOString()
    : undefined;
  const ambiguousFeeHistory =
    p.feesOwnedByWallet === false &&
    !new Decimal(history.allTimeFees.total.usd).isZero();
  if (ambiguousFeeHistory) {
    result.pnl = {
      status: "unavailable",
      reason:
        "As taxas pertencem a outro beneficiário. O histórico mistura coletas e recompensas; o lucro da carteira aguarda atribuição verificável desses recebimentos.",
    };
    result.accounting.reason = result.pnl.reason;
    return result;
  }
  const profit = (unit: "usd" | "sol") => {
    const deposits = historicalValue(history.allTimeDeposits, unit),
      withdrawals = historicalValue(history.allTimeWithdrawals, unit),
      claimed = historicalValue(history.allTimeFees, unit);
    const present =
      unit === "usd" ? current : solPrice ? current?.div(solPrice) : undefined;
    if (!deposits?.gt(0) || !present || !withdrawals || !claimed) return {};
    const pnl = present
      .plus(withdrawals)
      .plus(claimed)
      .minus(deposits)
      .minus(external?.transferTaxes?.[unit] ?? 0)
      // What an episode in blocks put back is worth what it was when it
      // left, as for a reshape in one transaction (internal-liquidity-flows).
      .plus(external?.transitChange?.[unit] ?? 0);
    const basisText = external?.deposits[unit];
    const basis = external
      ? basisText === undefined
        ? undefined
        : new Decimal(basisText)
      : deposits;
    return {
      value: pnl.toNumber(),
      percent: basis?.gt(0) ? pnl.div(basis).mul(100).toNumber() : undefined,
      deposits: basis?.toNumber(),
    };
  };
  const sol = profit("sol");
  // Shown: the SOL result in dollars. Kept: the real dollars, which a rule
  // the owner sets in USD measures.
  const historicalUsd = profit("usd");
  const usd = usdOfSol(historicalUsd, sol, solPrice);
  const status =
    usd.value !== undefined && sol.value !== undefined && !external?.reason
      ? "ready"
      : usd.value === undefined && sol.value === undefined
        ? "unavailable"
        : "partial";
  result.pnl = {
    usd: usd.value,
    sol: sol.value,
    usdPercent: usd.percent,
    solPercent: sol.percent,
    usdHistorical: historicalUsd.value,
    usdHistoricalPercent: historicalUsd.percent,
    depositsUsd: usd.deposits,
    depositsSol: sol.deposits,
    status,
    reason:
      external?.reason ||
      (status === "ready"
        ? undefined
        : current === undefined || !solPrice
          ? "Falta um preço confiável da Jupiter para avaliar todos os ativos."
          : "Histórico de aportes ou preços históricos incompleto. Aguardando a Meteora."),
  };
  const accounting = result.accounting;
  accounting.depositsUsd = usd.deposits;
  accounting.depositsSol = sol.deposits;
  accounting.withdrawalsUsd = external
    ? Number(external.withdrawals.usd)
    : historicalValue(history.allTimeWithdrawals, "usd")?.toNumber();
  accounting.withdrawalsSol = external
    ? external.withdrawals.sol === undefined
      ? undefined
      : Number(external.withdrawals.sol)
    : historicalValue(history.allTimeWithdrawals, "sol")?.toNumber();
  if (external?.estimated?.withdrawalsSol)
    accounting.withdrawalsSolEstimated = true;
  accounting.reason = external?.reason;
  accounting.claimedUsd = historicalValue(
    history.allTimeFees,
    "usd",
  )?.toNumber();
  accounting.claimedSol = historicalValue(
    history.allTimeFees,
    "sol",
  )?.toNumber();
  const withdrawn =
    new Decimal(
      external?.withdrawals.x ?? history.allTimeWithdrawals.tokenX.amount,
    ).gt(0) ||
    new Decimal(
      external?.withdrawals.y ?? history.allTimeWithdrawals.tokenY.amount,
    ).gt(0);
  const held = total([
    value(
      external?.deposits.x ?? history.allTimeDeposits.tokenX.amount,
      p.pool.x.mint,
      p.pool.x.decimals,
      prices,
    ),
    value(
      external?.deposits.y ?? history.allTimeDeposits.tokenY.amount,
      p.pool.y.mint,
      p.pool.y.decimals,
      prices,
    ),
  ]);
  const collected = historicalValue(history.allTimeFees, "usd");
  if (
    !withdrawn &&
    held &&
    current &&
    collected &&
    usd.deposits !== undefined
  ) {
    const lp = current.plus(collected),
      delta = lp.minus(held);
    const lpSol =
      solPrice && sol.value !== undefined && sol.deposits !== undefined
        ? new Decimal(sol.value).plus(sol.deposits)
        : undefined;
    accounting.hodl = {
      status: "ready",
      baselineX: external?.deposits.x ?? history.allTimeDeposits.tokenX.amount,
      baselineY: external?.deposits.y ?? history.allTimeDeposits.tokenY.amount,
      valueUsd: held.toNumber(),
      valueSol: solPrice ? held.div(solPrice).toNumber() : undefined,
      lpValueUsd: lp.toNumber(),
      lpValueSol: lpSol?.toNumber(),
      differenceUsd: delta.toNumber(),
      differenceSol:
        lpSol && solPrice
          ? lpSol.minus(held.div(solPrice)).toNumber()
          : undefined,
    };
  } else if (withdrawn)
    accounting.hodl.reason =
      "Houve retirada de capital. A comparação requer uma baseline por lote para não distorcer o resultado.";
  return result;
}

/** A pool's open-position history already verified against the on-chain
 * checkpoint of each of its positions. Meteora's aggregates only change with
 * a deposit, withdrawal or claim, which moves that checkpoint (the last
 * signature touching the position) or is a local operation: until either
 * changes, the history is reused for 5 min instead of read every 20 s. */
const verifiedHistory = new Map<
  string,
  { at: number; result: HistoryResult; positions: Map<string, string> }
>();
export const VERIFIED_HISTORY_TTL_MS = 5 * 60_000;
const verifiedHistoryKey = (wallet: string, pool: string) =>
  historyFingerprint([
    serverEnv().SOLANA_NETWORK,
    serverEnv().METEORA_DATA_URL,
    wallet,
    pool,
  ]);
/** What a cached verification depends on for one position. */
function historyIdentity(p: Position, operations: Operation[]) {
  const checkpoint = p.historyCheckpoint;
  if (!checkpoint || checkpoint.slot > checkpoint.snapshotSlot) return;
  return historyFingerprint([
    checkpoint.signature,
    checkpoint.slot,
    operations
      .filter((op) => op.input.position === p.address)
      .map((op) => [
        op.id,
        op.status,
        op.cancelledAt,
        op.steps.map((step) => [step.signature, step.status]),
        op.events?.length ?? 0,
      ]),
  ]);
}
/** Test hook: forget verified histories. */
export function resetVerifiedHistory() {
  verifiedHistory.clear();
}

export async function enrichPositions(
  wallet: string,
  positions: Position[],
  operations?: Operation[],
): Promise<Position[]> {
  if (!positions.length) return positions;
  const localOperations =
    operations || (await list<Operation>("operation", wallet));
  // One request for every position: the prices of its value and, for a
  // dollar-world position, SOL as the cost-only price (requiredPricesOf).
  // SOL is always asked: the SOL world's base and the dollar world's costs.
  const quotePromise = jupiterPrices([
    SOL,
    ...positions.flatMap((p) => {
      const required = requiredPricesOf(p);
      return [...required.value, ...required.costOnly];
    }),
  ]);
  const pools = [...new Set(positions.map((p) => p.pool.address))],
    history = new Map<string, HistoryResult>(),
    reused = new Set<string>();
  const identities = new Map(
    positions.map((p) => [p.address, historyIdentity(p, localOperations)]),
  );
  for (let offset = 0; offset < pools.length; offset += 3)
    await Promise.all(
      pools.slice(offset, offset + 3).map(async (pool) => {
        const saved = verifiedHistory.get(verifiedHistoryKey(wallet, pool));
        const age = saved ? Date.now() - saved.at : Infinity;
        if (
          saved &&
          age >= 0 &&
          age < VERIFIED_HISTORY_TTL_MS &&
          positions
            .filter((p) => p.pool.address === pool)
            .every((p) => {
              const identity = identities.get(p.address);
              return !!identity && saved.positions.get(p.address) === identity;
            })
        ) {
          history.set(pool, saved.result);
          reused.add(pool);
          return;
        }
        history.set(pool, await positionHistory(wallet, pool));
      }),
    );
  const quote = await quotePromise;
  const checks = new Map<string, string | undefined>();
  const eventsByPosition = new Map<string, IndexedPositionEvent[]>();
  for (let offset = 0; offset < positions.length; offset += 3)
    await Promise.all(
      positions.slice(offset, offset + 3).map(async (p) => {
        const data = history.get(p.pool.address),
          row = data?.rows.get(p.address);
        if (
          !row ||
          data?.tokenX !== p.pool.x.mint ||
          data?.tokenY !== p.pool.y.mint
        )
          return;
        if (
          !p.historyCheckpoint ||
          p.historyCheckpoint.slot > p.historyCheckpoint.snapshotSlot
        ) {
          checks.set(p.address, historyCheckpointError(wallet, p, row));
          return;
        }
        const indexed = await verifiedPositionEvents(wallet, p, row);
        if (indexed.events) eventsByPosition.set(p.address, indexed.events);
        checks.set(
          p.address,
          indexed.message ||
            historyCheckpointError(wallet, p, row, indexed.events),
        );
      }),
    );
  // Remember a freshly read pool only when every position of it verified.
  for (const pool of pools) {
    const data = history.get(pool);
    const own = positions.filter((p) => p.pool.address === pool);
    if (
      reused.has(pool) ||
      !data ||
      data.message ||
      !own.every(
        (p) =>
          data.tokenX === p.pool.x.mint &&
          data.tokenY === p.pool.y.mint &&
          data.rows.has(p.address) &&
          checks.has(p.address) &&
          !checks.get(p.address) &&
          !!identities.get(p.address),
      )
    )
      continue;
    const key = verifiedHistoryKey(wallet, pool);
    verifiedHistory.delete(key);
    verifiedHistory.set(key, {
      at: Date.now(),
      result: data,
      positions: new Map(
        own.map((p) => [p.address, identities.get(p.address)!]),
      ),
    });
    while (verifiedHistory.size > 200)
      verifiedHistory.delete(verifiedHistory.keys().next().value!);
  }
  // Only receipts that priced SOL: a copy without it never hides one with it.
  const receipts = new Map<string, LedgerEvent>();
  for (const op of localOperations)
    for (const e of op.events || [])
      if (e.pricesAtExecution?.[SOL]) receipts.set(e.signature, e);
  return positions.map((p) => {
    const data = history.get(p.pool.address),
      matching =
        data?.tokenX === p.pool.x.mint && data?.tokenY === p.pool.y.mint;
    // Jupiter first; a token it has no recent price for takes the price of
    // the pool's active bin from this same snapshot (pool-price.ts).
    const verified = pricesWithPoolFallback(
      p,
      verifiedMarketPrices(
        quote.prices,
        p.snapshotSlot ?? p.historyCheckpoint?.snapshotSlot,
      ),
      EXIT_MAX_PRICE_AGE_SLOTS,
      quote.prices,
    );
    const marked = markPosition(
      p,
      verified.prices,
      matching && !checks.get(p.address)
        ? data?.rows.get(p.address)
        : undefined,
      matching && !checks.get(p.address) && data?.rows.get(p.address)
        ? externalLiquidityFlows({
            wallet,
            pool: p.pool.address,
            tokenX: p.pool.x.mint,
            tokenY: p.pool.y.mint,
            history: data.rows.get(p.address)!,
            events: eventsByPosition.get(p.address) || [],
            operations: localOperations,
            quote: quoteOfPool(p.pool),
          })
        : undefined,
      {
        events: eventsByPosition.get(p.address),
        observedAt: Date.now(),
        receipts,
      },
    );
    marked.valuation = {
      source: "jupiter",
      updatedAt: quote.updatedAt,
      message: quote.message,
    };
    // The evidence of the prices the value stands on, plus (dollar world) the
    // cost-only SOL one, which never counts against the value or the PnL.
    const required = requiredPricesOf(p);
    const wanted = new Set([...required.value, ...required.costOnly]);
    const valueWanted = new Set(required.value);
    marked.accounting!.prices = verified.evidence.filter((e) =>
      wanted.has(e.mint),
    );
    marked.accounting!.flows = (eventsByPosition.get(p.address) || []).map(
      (e) => ({
        signature: e.signature,
        slot: e.slot,
        action: e.eventType,
        tokenX: e.tokenX,
        tokenY: e.tokenY,
        amountX: e.amountX,
        amountY: e.amountY,
        usd: e.totalUsd,
      }),
    );
    marked.accounting!.checked =
      marked.accounting!.checked &&
      matching &&
      !!data?.rows.get(p.address) &&
      !checks.get(p.address);
    marked.accounting!.reason ||= checks.get(p.address);
    if (
      marked.accounting!.prices.some(
        (e) => valueWanted.has(e.mint) && e.status !== "fresh" && !e.lastKnown,
      )
    ) {
      marked.valuation.message =
        "Há cotação antiga ou sem slot verificável. Valores afetados ficam indisponíveis até chegar um preço recente.";
      if (marked.pnl!.status !== "ready")
        marked.pnl!.reason = marked.valuation.message;
    }
    if (marked.pnl!.status !== "ready" && (quote.message || data?.message))
      marked.pnl!.reason = quote.message || data?.message;
    if (checks.get(p.address)) marked.pnl!.reason = checks.get(p.address);
    return marked;
  });
}
