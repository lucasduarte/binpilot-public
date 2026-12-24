import { list, put, remove } from "./store";
import type { Position } from "./types";
import {
  feeApr24h,
  feeEarned24h,
  totalEarned24h,
  type FeeIncomeSample,
} from "./position-performance";
import { logSwallowed } from "./diagnostic-log";

const finite = (n: unknown) =>
  typeof n === "number" && Number.isFinite(n) ? n : undefined;

/** Fee-income samples (claimed + pending, same definition as feeApr's
 * incomeUsd/incomeSol) taken whenever positions with performance are already
 * computed, each with the capital integral of that reading (feeApr's
 * capitalArea): the 24 h figures divide by the window's own average capital.
 * One record per position; nothing here reads the chain. */
export const FEE_INCOME_KIND = "fee-income-history";
export const FEE_INCOME_RETENTION_MS = 48 * 3_600_000;
/** At most one sample per position in this period. */
export const FEE_INCOME_SAMPLE_MS = 10 * 60_000;

export interface FeeIncomeRecord {
  v: 1;
  wallet: string;
  position: string;
  samples: FeeIncomeSample[];
  updatedAt: number;
}

/** Pure: add a sample when the last one is old enough and drop what is older
 * than the retention. Returns the same record when nothing changed. */
export function recordFeeIncome(
  record: FeeIncomeRecord,
  sample: FeeIncomeSample,
  retentionMs = FEE_INCOME_RETENTION_MS,
  everyMs = FEE_INCOME_SAMPLE_MS,
): FeeIncomeRecord {
  const last = record.samples.at(-1);
  if (last && sample.at - last.at < everyMs) return record;
  const cutoff = sample.at - retentionMs;
  return {
    ...record,
    samples: [...record.samples.filter((s) => s.at >= cutoff), sample],
    updatedAt: sample.at,
  };
}

const runtime = globalThis as unknown as {
  binpilotFeeIncome?: Map<string, FeeIncomeRecord>;
  binpilotFeeIncomeLoads?: Map<string, Promise<void>>;
  binpilotFeeIncomeLoaded?: Set<string>;
};
const cache = () => (runtime.binpilotFeeIncome ||= new Map());
const loads = () => (runtime.binpilotFeeIncomeLoads ||= new Map());
const loaded = () => (runtime.binpilotFeeIncomeLoaded ||= new Set());
const recordId = (wallet: string, position: string) => `${wallet}:${position}`;

export function resetFeeIncomeCache() {
  cache().clear();
  loads().clear();
  loaded().clear();
}

/** One store query per wallet per process. Records not updated within the
 * retention (closed or no longer read positions) are removed on that load. */
async function loadWallet(wallet: string, now: number) {
  if (loaded().has(wallet)) return;
  let pending = loads().get(wallet);
  if (!pending) {
    pending = (async () => {
      const rows = await list<FeeIncomeRecord>(FEE_INCOME_KIND, wallet);
      for (const row of rows) {
        if (
          row?.v !== 1 ||
          row.wallet !== wallet ||
          !Array.isArray(row.samples)
        )
          continue;
        if (now - row.updatedAt > FEE_INCOME_RETENTION_MS) {
          await remove(FEE_INCOME_KIND, recordId(wallet, row.position)).catch(
            (error) => {
              logSwallowed("fee-income-history:loadWallet", error);
            },
          );
          continue;
        }
        const key = recordId(wallet, row.position);
        if (!cache().has(key)) cache().set(key, row);
      }
      loaded().add(wallet);
    })().finally(() => loads().delete(wallet));
    loads().set(wallet, pending);
  }
  await pending;
}

/** Record the fee income of the positions just read and attach the 24 h APR.
 * Failures never affect the read that called it. */
export async function observeFeeIncome(
  wallet: string,
  positions: Position[],
  now = Date.now(),
): Promise<void> {
  const withIncome = positions.filter(
    (p) => p.performance?.feeApr.incomeUsd !== undefined,
  );
  if (!withIncome.length) return;
  try {
    await loadWallet(wallet, now);
  } catch (error) {
    logSwallowed("fee-income-history:observeFeeIncome#1", error);
    return;
  }
  const writes: Promise<unknown>[] = [];
  for (const p of withIncome) {
    const apr = p.performance!.feeApr;
    const key = recordId(wallet, p.address);
    const saved = cache().get(key);
    const base: FeeIncomeRecord = saved || {
      v: 1,
      wallet,
      position: p.address,
      samples: [],
      updatedAt: 0,
    };
    // Compare against what was recorded before this read: the new sample is
    // the endpoint, not the baseline.
    p.performance!.feeApr24h = feeApr24h(base.samples, now, apr);
    p.performance!.feeEarned24h = feeEarned24h(base.samples, now, apr);
    // The whole PnL in the position's own basis: SOL, or US$ in the dollar
    // world (where there is no SOL total). A SOL position's real dollars go
    // beside its SOL, for the one the owner counts in USD (position-unit.ts).
    const split = p.performance!.decomposition;
    const totals =
      p.quote === "USDC"
        ? { totalUsd: finite(split.totalUsd) }
        : {
            totalSol: finite(split.totalSol),
            totalUsd: finite(p.pnl?.usdHistorical),
          };
    p.performance!.totalEarned24h = totalEarned24h(base.samples, now, {
      ...apr,
      ...totals,
    });
    const next = recordFeeIncome(base, {
      at: now,
      usd: apr.incomeUsd!,
      sol: apr.incomeSol,
      ...(totals.totalUsd !== undefined ? { totalUsd: totals.totalUsd } : {}),
      ...(totals.totalSol !== undefined ? { totalSol: totals.totalSol } : {}),
      ...(apr.capitalArea ? { capitalArea: apr.capitalArea } : {}),
    });
    if (next !== base)
      writes.push(
        put(FEE_INCOME_KIND, key, wallet, next).catch((error) => {
          logSwallowed("fee-income-history:observeFeeIncome#2", error);
        }),
      );
    cache().delete(key);
    cache().set(key, next);
  }
  while (cache().size > 5000) {
    const oldest = cache().keys().next().value!;
    cache().delete(oldest);
    loaded().delete(oldest.slice(0, oldest.indexOf(":")));
  }
  await Promise.all(writes);
}
