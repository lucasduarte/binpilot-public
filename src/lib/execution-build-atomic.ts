import type {
  AddressLookupTableAccount,
  PublicKey,
  Transaction,
} from "@solana/web3.js";
import { rpc, programId } from "./meteora";
import { buildAtomicZap, type AtomicZapRequest } from "./atomic-zap";
import {
  AtomicZapError,
  classifyAtomicZapFallback,
} from "./atomic-zap-fallback";
import { logDiscardedError } from "./diagnostic-log";
import { atomicZapSigningScope } from "./atomic-zap-expiry";
import { assertVaultPolicyDryRun } from "./server-wallet";
import type {
  resolveDeliverySettings,
  deliveryTip,
} from "./transaction-delivery";
import type { OperationInput, Operation, ExitPreview } from "./types";

/** The vault's signing policy over a composed atomic Zap Out (dry run, no
 * key): in an object so that a test can stand in for it. */
export const atomicZapPolicyDryRun = { check: assertVaultPolicyDryRun };
/** Engine log line for the provider or library error an atomic fallback
 * code replaced. An `AtomicZapError` without a cause is a verdict of ours
 * (ineligible, over a limit), already described by its code. */
export function logAtomicZapFallback(
  error: unknown,
  fallback: ReturnType<typeof classifyAtomicZapFallback>,
  wallet: string,
  position: string | undefined,
) {
  const original = error instanceof AtomicZapError ? error.cause : error;
  if (original === undefined) return;
  logDiscardedError("atomic-zap", original, {
    code: fallback.atomicZapFallbackCode,
    stage: fallback.atomicZapFallbackStage,
    wallet,
    position,
  });
}
/** buildOperation's atomic Zap Out: the withdrawal, the conversion to SOL
 * and the close composed into one transaction, dry run against the vault's
 * signing policy. What it returns replaces the caller's withdrawal plan; a
 * composition that fails leaves that plan as it was (the fallback code is
 * written on `details`). */
export async function composeAtomicZap({
  atomicRequest,
  exitPreview,
  c,
  input,
  wallet,
  user,
  tip,
  delivery,
  details,
  transactions,
  summary,
  executionTables,
}: {
  atomicRequest: Pick<
    AtomicZapRequest,
    | "inputMint"
    | "inputTokenProgram"
    | "amountAtomic"
    | "nativeAmountAtomic"
    | "pool"
  >;
  exitPreview: ExitPreview;
  c: ReturnType<typeof rpc>;
  input: OperationInput;
  wallet: string;
  user: PublicKey;
  tip: Awaited<ReturnType<typeof deliveryTip>>;
  delivery: Awaited<ReturnType<typeof resolveDeliverySettings>>;
  details: Operation["details"];
  transactions: Transaction[];
  summary: string;
  executionTables: AddressLookupTableAccount[];
}) {
  let atomicPreview: ExitPreview | undefined;
  let atomicReuse:
    | Pick<Awaited<ReturnType<typeof buildAtomicZap>>, "block" | "measured">
    | undefined;
  let quoteMs: number | undefined;
  try {
    const atomic = await buildAtomicZap({
      ...atomicRequest,
      connection: c,
      input,
      wallet: user,
      dlmmProgram: programId,
      withdrawals: transactions,
      preview: exitPreview,
      tables: executionTables,
      tip: tip || undefined,
      tipLamports: delivery.tipLamports,
    });
    // The vault's own policy, dry run under the scope it will sign with
    // (the route this build records): a transaction it would refuse
    // goes by steps now, instead of blocking the exit at the signature.
    // The check at signing time is unchanged.
    try {
      await atomicZapPolicyDryRun.check(
        wallet,
        [...atomic.transaction.instructions, ...(tip ? [tip] : [])],
        input.position,
        atomicZapSigningScope({
          details: { atomicZap: true, atomicZapRoute: atomic.route },
        }),
      );
    } catch (error) {
      throw new AtomicZapError("signing_policy", "composition", error);
    }
    transactions = [atomic.transaction];
    quoteMs = atomic.quoteMs;
    executionTables = atomic.tables;
    atomicPreview = atomic.preview;
    atomicReuse = { block: atomic.block, measured: atomic.measured };
    input.zapMinOutputSol = atomic.minimumNetSol;
    details.atomicZap = true;
    details.atomicMinimumLamports = atomic.guardLamports;
    details.atomicZapRoute = atomic.route;
    summary = `Zap Out atômico: retirar, converter os tokens da posição para SOL ${atomic.route === "meteora" ? "pela pool Meteora da posição" : "pela Jupiter"} e fechar em uma transação.`;
  } catch (error) {
    // No instruction has been signed or sent. Keep the original withdrawal
    // and receipt-scoped recovery when composition/route/size is unsupported.
    const fallback = classifyAtomicZapFallback(error, "composition");
    logAtomicZapFallback(error, fallback, wallet, input.position);
    Object.assign(details, fallback);
  }
  return {
    transactions,
    summary,
    executionTables,
    quoteMs,
    atomicPreview,
    atomicReuse,
  };
}
