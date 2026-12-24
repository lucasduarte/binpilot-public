import type { chooseJitoTip, TipChoice } from "./jito-tip-floor";
import { rpcSchedulerStatus } from "./rpc-scheduler";
import { storeDatabase } from "./store";
import type { Operation, OperationInput } from "./types";

type Context = {
  wallet: string;
  network: string;
  endpoint: string;
  input: OperationInput;
  region: NonNullable<Operation["delivery"]>["jitoRegion"];
  multiRegion: boolean;
};

function regularReshape(input: OperationInput) {
  return (
    input.action === "reshape" &&
    (input.reshapeMode ?? "full") === "full" &&
    !input.followRuleId &&
    !input.followRange &&
    !input.exitRuleId &&
    !input.exitTrigger &&
    !input.zapOut &&
    !input.autoGrid &&
    !input.autoGridDual &&
    !input.gridBlock &&
    !input.reshapeBlock &&
    !input.rebalanceNow &&
    !input.manualReposition
  );
}

const day = 24 * 60 * 60 * 1000;

// Read only the tail of this wallet's indexed history. No RPC probe, no
// extra receipt fetch, and no waiting for a busy database on the send path.
function history(wallet: string, now: number) {
  const db = storeDatabase();
  const { timeout } = db.prepare("PRAGMA busy_timeout").get() as {
    timeout: number;
  };
  db.exec("PRAGMA busy_timeout=0");
  try {
    const rows = db
      .prepare(
        "SELECT payload FROM records WHERE kind='operation' AND wallet=? AND updated_at>=? ORDER BY updated_at DESC LIMIT 32",
      )
      .all(wallet, new Date(now - day).toISOString());
    return rows.map((row) => JSON.parse(String(row.payload)) as Operation);
  } finally {
    db.exec(`PRAGMA busy_timeout=${timeout}`);
  }
}

// A first acknowledgement says a provider accepted the bytes, not which
// route landed them. Require both fast confirmation and the actual paid tip.
export function goodReshapeHistory(
  operations: Operation[],
  context: Context,
  now: number,
) {
  const recent = operations
    .filter(
      (op) =>
        op.wallet === context.wallet &&
        op.network === context.network &&
        op.delivery?.transport === "jito" &&
        op.delivery.jitoRegion === context.region &&
        regularReshape(op.input) &&
        // Full reshapes must simulate before signing. They do not opt in
        // to deferred checks (localExecution). Only the server signer writes
        // signMs; external submissions can only report walletApprovalMs.
        op.metrics?.walletApprovalMs == null &&
        (op.localExecution === true ||
          (Number.isSafeInteger(op.metrics?.signMs) &&
            op.metrics!.signMs! >= 0)) &&
        op.steps.length === 1 &&
        op.steps[0].submittedAt,
    )
    .map((op) => ({ op, at: Date.parse(op.steps[0].submittedAt!) }))
    .sort((a, b) => b.at - a.at)
    .slice(0, 5);
  if (recent.length < 5 || now - recent[0].at > day / 4) return false;
  const signatures = new Set<string>();
  for (const { op, at } of recent) {
    const step = op.steps[0];
    const dispatch = step.metrics?.jitoDispatch;
    const ack = dispatch?.firstAccept;
    const ms = step.metrics?.confirmationMs;
    const tip = op.delivery!.tipLamports;
    const event = op.events?.find((e) => e.signature === step.signature);
    if (
      !Number.isFinite(at) ||
      at > now ||
      now - at > day ||
      op.status !== "completed" ||
      !op.verified ||
      op.cancelledAt ||
      op.previousAttempts?.length ||
      op.details.reshape6004Retry ||
      step.status !== "confirmed" ||
      step.broadcastAttempts !== 1 ||
      !step.parallelRpc ||
      !step.signature ||
      signatures.has(step.signature) ||
      !dispatch?.parallelRpc ||
      dispatch.multiRegion !== context.multiRegion ||
      !ack ||
      !Number.isSafeInteger(ack.ms) ||
      !(ack.ms >= 0 && ack.ms <= 400) ||
      ms === undefined ||
      !Number.isSafeInteger(ms) ||
      !(ms >= 0 && ms <= 1500) ||
      !Number.isSafeInteger(tip) ||
      tip <= 0 ||
      event?.receiptVerified !== true ||
      event.costsComplete !== true ||
      !Number.isSafeInteger(event.feeLamports) ||
      event.feeLamports < 0 ||
      event.tipLamports !== tip
    )
      return false;
    signatures.add(step.signature);
  }
  return true;
}

/** A small discount on a fresh, ordinary vault reshape, never a compounding
 * percentage of the last bid. One bad sample restores the normal market
 * quote until enough healthy receipts have replaced it. */
export function adaptiveTip(
  quote: Parameters<typeof chooseJitoTip>[0],
  base: TipChoice,
  context: Context,
): TipChoice | undefined {
  const { floor, percentile, minimum } = quote;
  if (
    !regularReshape(context.input) ||
    !floor ||
    (percentile !== "p75" && percentile !== "p95" && percentile !== "p99") ||
    !(
      floor.p50 > 0 &&
      floor.p50 <= floor.p75 &&
      floor.p75 <= floor.p95 &&
      floor.p95 <= floor.p99
    )
  )
    return;
  const source = percentile === "p75" ? "p50" : "p75";
  const lamports = Math.max(
    minimum,
    Math.ceil(base.lamports * 0.8),
    floor[source],
  );
  if (!Number.isSafeInteger(lamports) || lamports >= base.lamports) return;
  const load = rpcSchedulerStatus(context.endpoint);
  if (
    !load ||
    load.queued ||
    load.cooldownMs ||
    load.recentRateLimits ||
    load.recentFailures ||
    load.recentLatencyMs === undefined ||
    load.recentLatencyMs > 400
  )
    return;
  const now = Date.now();
  if (!goodReshapeHistory(history(context.wallet, now), context, now)) return;
  return { lamports, source, floorLamports: floor[source] };
}
