import Decimal from "decimal.js";
import type { CyclePnl, LedgerEvent, Operation } from "./types";
import { SOL } from "./tokens";
import { operationWorldOf } from "./quote";
import { PublicKey, type Connection } from "@solana/web3.js";
import { network, rpc } from "./meteora";
import { get, put } from "./store";
import { historyFingerprint } from "./closed-history-cache";
import { externalLiquidityFlows } from "./internal-liquidity-flows";
import { exitSolUsd } from "./realized-exit-pnl";
import {
  enrichedCloses,
  indexedPositionEvents,
  positionHistory,
  type IndexedPositionEvent,
  type PositionHistory,
} from "./position-pnl";
import { logSwallowed } from "./diagnostic-log";

export interface CycleProof {
  chain?: {
    complete: boolean;
    signatures: string[];
    finalizedReceipts: string[];
  };
  history: PositionHistory;
  events: IndexedPositionEvent[];
  tokenX: string;
  tokenY: string;
}
const numeric = (v: string) => {
  const n = new Decimal(v);
  if (!n.isFinite()) throw new Error("Valor inválido no recibo.");
  return n;
};
const empty = (reason: string): CyclePnl => ({
  status: "unavailable",
  reason,
  operations: 0,
  expectedReceipts: 0,
  observedReceipts: 0,
  receipts: [],
  unresolvedTokens: [],
});

// Cash-flow accounting: receipt SOL deltas already include execution fees,
// tips and account rent. Subtracting those again would count expenses twice.
// In SOL, historical token contributions are valued only from a reconciled
// LP basis; in USD the result is that SOL figure at the exit's SOL price.
export function cyclePnl(
  close: Operation,
  all: Operation[],
  proof?: CycleProof,
): CyclePnl {
  if (
    close.input.action !== "close" ||
    close.status !== "completed" ||
    !close.input.position ||
    !close.input.pool
  )
    return empty("O ciclo só pode ser concluído após o fechamento confirmado.");
  const own = all.filter(
    (o) => o.wallet === close.wallet && o.network === close.network,
  );
  const scoped = own.filter(
    (o) =>
      o.input.position === close.input.position &&
      o.input.pool === close.input.pool,
  );
  const parentIds = new Set(scoped.map((o) => o.id));
  const observedStep = (o: Operation, s: Operation["steps"][number]) =>
    !!s.signature &&
    (["confirmed", "submitted", "unknown"].includes(s.status) ||
      (s.status === "failed" && (!o.openingApproval || !!s.submittedAt)));
  const operations = [
    ...scoped,
    ...own.filter(
      (o) =>
        typeof o.details.zapParentId === "string" &&
        parentIds.has(o.details.zapParentId),
    ),
  ].filter(
    (o) =>
      o.id === close.id ||
      [...o.steps, ...(o.previousAttempts || [])].some((s) =>
        observedStep(o, s),
      ),
  );
  if (
    !scoped.some(
      (o) =>
        o.input.action === "open" &&
        o.steps.some((s) => s.status === "confirmed"),
    )
  )
    return empty(
      "Abertura não registrada neste terminal. Não é possível atribuir todos os custos ao ciclo.",
    );
  const expected = new Map<string, Operation>();
  let pending = false;
  for (const op of operations) {
    for (const step of [...op.steps, ...(op.previousAttempts || [])]) {
      if (observedStep(op, step)) {
        if (["unknown", "submitted"].includes(step.status)) pending = true;
        expected.set(step.signature!, op);
      }
    }
    if (op.input.zapOut && op.zapOut?.state !== "completed") pending = true;
  }
  const receipts = new Map<string, LedgerEvent>();
  for (const [signature, op] of expected) {
    const event = op.events?.find((e) => e.signature === signature);
    if (event) receipts.set(signature, event);
  }
  const result: CyclePnl = {
    ...empty(""),
    operations: operations.length,
    expectedReceipts: expected.size,
    observedReceipts: receipts.size,
    receipts: [...receipts.values()].sort((a, b) =>
      a.timestamp.localeCompare(b.timestamp),
    ),
  };
  const fail = (reason: string) => ({ ...result, reason });
  if (pending)
    return fail(
      "Há transações ou conversões do Zap Out pendentes. O ciclo ainda não está liquidado.",
    );
  if (
    !expected.size ||
    receipts.size !== expected.size ||
    result.receipts.some((e) => !e.receiptVerified)
  )
    return fail(
      "Recibos confirmados incompletos ou legados sem conferência. Não estimamos custos ausentes.",
    );
  if (
    !proof?.history.isClosed ||
    proof.history.positionAddress !== close.input.position ||
    !proof.events.length
  )
    return fail(
      "Aguardando histórico fechado e eventos da Meteora para conferir toda a movimentação do ciclo.",
    );
  if (
    !proof.chain?.complete ||
    result.receipts.some(
      (e) => !proof.chain!.finalizedReceipts.includes(e.signature),
    )
  )
    return fail(
      "O líquido aguarda recibos finalizados e a conferência completa das assinaturas da posição na Solana.",
    );
  if (proof.chain.signatures.some((signature) => !receipts.has(signature)))
    return fail(
      "A Solana registra movimentação externa ausente do histórico local. O ciclo não possui cobertura completa.",
    );
  const histories = {
    add: proof.history.allTimeDeposits,
    remove: proof.history.allTimeWithdrawals,
    fees: proof.history.allTimeFees,
  };
  const sums = {
    add: [new Decimal(0), new Decimal(0), new Decimal(0)],
    remove: [new Decimal(0), new Decimal(0), new Decimal(0)],
    fees: [new Decimal(0), new Decimal(0), new Decimal(0)],
  };
  const eventsSeen = new Set<string>();
  try {
    for (const event of proof.events) {
      const id = `${event.signature}:${event.ixIndex}:${event.eventType}`;
      if (eventsSeen.has(id)) continue;
      eventsSeen.add(id);
      if (
        event.positionAddress !== close.input.position ||
        event.poolAddress !== close.input.pool ||
        event.userAddress !== close.wallet ||
        !receipts.has(event.signature)
      )
        return fail(
          "Há movimentação fora das operações registradas. O líquido do ciclo exige cobertura completa.",
        );
      if (
        event.eventType !== "claim_reward" &&
        (event.tokenX !== proof.tokenX || event.tokenY !== proof.tokenY)
      )
        return fail("Os ativos do histórico não correspondem à posição.");
      const group =
        event.eventType === "add" || event.eventType === "remove"
          ? event.eventType
          : "fees";
      sums[group][0] = sums[group][0].plus(numeric(event.amountX));
      sums[group][1] = sums[group][1].plus(numeric(event.amountY));
      sums[group][2] = sums[group][2].plus(numeric(event.totalUsd));
    }
    for (const key of ["add", "remove", "fees"] as const) {
      const row = histories[key],
        expectedValues = [row.tokenX.amount, row.tokenY.amount, row.total.usd];
      for (let index = key === "fees" ? 2 : 0; index < 3; index++)
        if (
          sums[key][index]
            .minus(numeric(expectedValues[index]))
            .abs()
            .gt(Decimal.max("0.000000001", sums[key][index].abs().mul("1e-12")))
        )
          return fail(
            "Eventos e totais históricos ainda divergem. Aguarde a reconciliação da Meteora.",
          );
    }
    const tokens = new Map<string, { amount: Decimal; decimals: number }>();
    let native = new Decimal(0),
      fee = new Decimal(0);
    for (const event of result.receipts) {
      native = native.plus(numeric(event.solDelta));
      if (!Number.isSafeInteger(event.feeLamports) || event.feeLamports < 0)
        return fail("Taxa de rede sem precisão verificável.");
      fee = fee.plus(event.feeLamports);
      for (const token of event.tokens) {
        const previous = tokens.get(token.mint);
        if (
          !Number.isInteger(token.decimals) ||
          token.decimals < 0 ||
          token.decimals > 255 ||
          (previous && previous.decimals !== token.decimals)
        )
          return fail("Precisão divergente nos fluxos de tokens.");
        const amount = numeric(token.delta);
        if (!amount.isInteger())
          return fail("Fluxo de token não está em unidades mínimas.");
        tokens.set(token.mint, {
          amount: (previous?.amount || new Decimal(0)).plus(amount),
          decimals: token.decimals,
        });
      }
    }
    const wrapped = tokens.get(SOL);
    if (wrapped) {
      if (wrapped.decimals !== 9) return fail("Precisão de WSOL inválida.");
      native = native.plus(wrapped.amount.div(1e9));
      tokens.delete(SOL);
    }
    const nonzero = [...tokens].filter(([, t]) => !t.amount.isZero());
    const external = externalLiquidityFlows({
      wallet: close.wallet,
      pool: close.input.pool,
      tokenX: proof.tokenX,
      tokenY: proof.tokenY,
      history: proof.history,
      events: proof.events,
      operations,
      network: close.network,
    });
    if (!external.valid) return fail(external.reason!);
    result.covered = true;
    const contributed = [
      [proof.tokenX, external.deposits.x],
      [proof.tokenY, external.deposits.y],
    ].filter(([mint, amount]) => mint !== SOL && numeric(amount).gt(0));
    let basis: Decimal | undefined;
    if (
      nonzero.length &&
      nonzero.length === contributed.length &&
      contributed.every(([mint, amount]) => {
        const row = tokens.get(mint);
        return (
          row &&
          row.amount
            .div(new Decimal(10).pow(row.decimals))
            .eq(numeric(amount).neg())
        );
      })
    ) {
      const totalSol = external.deposits.sol;
      if (totalSol != null && numeric(totalSol).gt(0)) {
        const depositedSol =
          proof.tokenX === SOL
            ? external.deposits.x
            : proof.tokenY === SOL
              ? external.deposits.y
              : "0";
        const value = numeric(totalSol).minus(depositedSol);
        if (value.gte(0)) basis = value;
      }
    }
    result.unresolvedTokens = basis
      ? []
      : nonzero.map(([mint, t]) => ({
          mint,
          delta: t.amount.toString(),
          decimals: t.decimals,
        }));
    result.networkFeeSol = fee.div(1e9).toNumber();
    const cost = (
      key: "tipLamports" | "rentLockedLamports" | "rentReturnedLamports",
    ) =>
      result.receipts.every((e) => Number.isSafeInteger(e[key]) && e[key]! >= 0)
        ? Decimal.sum(...result.receipts.map((e) => e[key]!))
            .div(1e9)
            .toNumber()
        : undefined;
    result.tipSol = cost("tipLamports");
    result.rentLockedSol = cost("rentLockedLamports");
    result.rentReturnedSol = cost("rentReturnedLamports");
    if (
      result.receipts.every((e) => e.costsComplete) &&
      result.rentLockedSol !== undefined &&
      result.rentReturnedSol !== undefined
    )
      result.rentStillAllocatedSol = Math.max(
        0,
        new Decimal(result.rentLockedSol)
          .minus(result.rentReturnedSol)
          .toNumber(),
      );
    if (result.unresolvedTokens.length)
      return fail(
        (external.reason
          ? "A base histórica dos tokens aportados em SOL ainda não foi reconciliada após a redistribuição interna. O PnL líquido do ciclo aguarda essa conferência."
          : undefined) ||
          "Há ativos recebidos ainda não convertidos, aportes sem base histórica completa ou swaps externos não vinculados. O PnL líquido em SOL permanece indisponível.",
      );
    result.sol = native.minus(basis || 0).toNumber();
    // In dollars as every PnL is shown: the SOL result at the exit's SOL
    // price (the last receipt that priced SOL), never a sum of each flow at
    // its own price beside a card that converts the SOL result.
    const solUsd = exitSolUsd(result.receipts);
    const usd = solUsd !== undefined ? result.sol * solUsd : undefined;
    if (usd !== undefined) result.usd = usd;
    result.status =
      usd !== undefined && result.receipts.every((e) => e.costsComplete)
        ? "ready"
        : "partial";
    result.reason =
      result.status === "ready"
        ? undefined
        : "SOL usa saldos efetivos e aportes históricos reconciliados. USD e detalhes de custo sem evidência contemporânea ficam indisponíveis.";
    return result;
  } catch {
    return fail(
      "Recibos ou histórico contêm valores inválidos. Nenhum lucro foi estimado.",
    );
  }
}

const chainCache = new Map<
  string,
  { until: number; proof: NonNullable<CycleProof["chain"]> }
>();
const chainPending = new Map<
  string,
  Promise<NonNullable<CycleProof["chain"]>>
>();
/** Consecutive incomplete results per proof key, for the re-check backoff. */
const chainMisses = new Map<string, number>();
/** Re-check an incomplete proof after 5s, 10s, 20s... up to 2 minutes. */
export function cycleProofRetryMs(misses: number) {
  return Math.min(120_000, 5_000 * 2 ** Math.max(0, Math.min(misses - 1, 5)));
}
type ChainProof = NonNullable<CycleProof["chain"]>;
/** Durable storage for complete proofs. Finalized signatures and statuses are
 * immutable, so a complete proof with every receipt finalized never changes. */
export type CycleProofStore = {
  load(key: string, wallet: string): Promise<ChainProof | null>;
  save(key: string, wallet: string, proof: ChainProof): Promise<void>;
};
export const storedCycleProofs: CycleProofStore = {
  load: async (key, wallet) =>
    (
      await get<{ proof: ChainProof }>("cycle-proof", key, wallet).catch(
        (error) => (logSwallowed("cycle-pnl:module#1", error), null),
      )
    )?.proof ?? null,
  save: async (key, wallet, proof) => {
    await put("cycle-proof", key, wallet, { proof }).catch((error) => {
      logSwallowed("cycle-pnl:module#2", error);
    });
  },
};
const settledProof = (proof: ChainProof | null | undefined, wanted: string[]) =>
  !!proof &&
  proof.complete === true &&
  Array.isArray(proof.signatures) &&
  Array.isArray(proof.finalizedReceipts) &&
  wanted.every((signature) => proof.finalizedReceipts.includes(signature));
export async function verifyCycleChain(
  close: Operation,
  receipts: LedgerEvent[],
  connection: Pick<
    Connection,
    "getSignaturesForAddress" | "getSignatureStatuses" | "rpcEndpoint"
  >,
  proofs?: CycleProofStore,
): Promise<NonNullable<CycleProof["chain"]>> {
  const incomplete = {
    complete: false,
    signatures: [] as string[],
    finalizedReceipts: [] as string[],
  };
  const closingSignature = close.steps
    .filter((s) => s.status === "confirmed" && s.signature)
    .at(-1)?.signature;
  if (
    !close.input.position ||
    !closingSignature ||
    !receipts.some((e) => e.action === "open")
  )
    return incomplete;
  const wanted = [...new Set(receipts.map((e) => e.signature))].sort();
  const key = `${connection.rpcEndpoint}:${close.input.position}:${closingSignature}:${wanted.join(",")}`;
  // Provider-independent: finalized history is the same on every full RPC.
  const durableKey = historyFingerprint([
    "cycle-proof-v1",
    network,
    close.input.position,
    closingSignature,
    wanted,
  ]);
  const cached = chainCache.get(key);
  if (cached && cached.until > Date.now()) return cached.proof;
  let pending = chainPending.get(key);
  if (!pending) {
    pending = (async () => {
      if (proofs) {
        const saved = await proofs
          .load(durableKey, close.wallet)
          .catch(
            (error) => (
              logSwallowed("cycle-pnl:verifyCycleChain#1", error),
              null
            ),
          );
        if (settledProof(saved, wanted)) return saved!;
      }
      const proof = await (async (): Promise<ChainProof> => {
        try {
          const signatures: string[] = [];
          let before: string | undefined;
          let complete = false;
          for (let page = 0; page < 10; page++) {
            const rows = await connection.getSignaturesForAddress(
              new PublicKey(close.input.position!),
              { limit: 1000, ...(before ? { before } : {}) },
              "finalized",
            );
            signatures.push(
              ...rows.filter((r) => !r.err).map((r) => r.signature),
            );
            if (rows.length < 1000) {
              complete = true;
              break;
            }
            const next = rows.at(-1)?.signature;
            if (!next || next === before) return incomplete;
            before = next;
          }
          if (
            !complete ||
            !signatures.includes(closingSignature) ||
            !receipts.some(
              (e) => e.action === "open" && signatures.includes(e.signature),
            )
          )
            return incomplete;
          const finalizedReceipts: string[] = [];
          for (let offset = 0; offset < wanted.length; offset += 256) {
            const batch = wanted.slice(offset, offset + 256);
            const status = await connection.getSignatureStatuses(batch, {
              searchTransactionHistory: true,
            });
            status.value.forEach((value, index) => {
              if (value?.confirmationStatus === "finalized")
                finalizedReceipts.push(batch[index]);
            });
          }
          return {
            complete: true,
            signatures: [...new Set(signatures)],
            finalizedReceipts,
          };
        } catch (error) {
          logSwallowed("cycle-pnl:verifyCycleChain#2", error);
          return incomplete;
        }
      })();
      if (proofs && settledProof(proof, wanted))
        await proofs.save(durableKey, close.wallet, proof).catch((error) => {
          logSwallowed("cycle-pnl:verifyCycleChain#3", error);
        });
      return proof;
    })();
    chainPending.set(key, pending);
  }
  try {
    const proof = await pending;
    const settled = settledProof(proof, wanted);
    const misses = settled ? 0 : (chainMisses.get(key) || 0) + 1;
    chainMisses.delete(key);
    if (misses) chainMisses.set(key, misses);
    if (chainMisses.size > 200)
      chainMisses.delete(chainMisses.keys().next().value!);
    chainCache.set(key, {
      until: Date.now() + (settled ? 300000 : cycleProofRetryMs(misses)),
      proof,
    });
    if (chainCache.size > 200)
      chainCache.delete(chainCache.keys().next().value!);
    return proof;
  } finally {
    if (chainPending.get(key) === pending) chainPending.delete(key);
  }
}

export async function enrichCycleOperations(
  wallet: string,
  operations: Operation[],
  targets = operations,
): Promise<Operation[]> {
  const output = new Map<string, CyclePnl>();
  // The cycle PnL is a SOL ledger (SOL receipts, the SOL price): a dollar
  // world close would show its network costs as a PnL. Its result is the
  // closed PnL in US$ (position-pnl.ts), which this ledger never touches.
  const closes = enrichedCloses(wallet, targets).filter(
    (op) => operationWorldOf(op) !== "USDC",
  );
  for (let offset = 0; offset < closes.length; offset += 3)
    await Promise.all(
      closes.slice(offset, offset + 3).map(async (op) => {
        const preliminary = cyclePnl(op, operations);
        if (
          !preliminary.expectedReceipts ||
          preliminary.expectedReceipts !== preliminary.observedReceipts ||
          preliminary.receipts.some((e) => !e.receiptVerified) ||
          (op.input.zapOut && op.zapOut?.state !== "completed")
        ) {
          output.set(op.id, preliminary);
          return;
        }
        const [history, events, chain] = await Promise.all([
          positionHistory(wallet, op.input.pool!, "closed"),
          indexedPositionEvents(op.input.position!),
          verifyCycleChain(op, preliminary.receipts, rpc(), storedCycleProofs),
        ]);
        const row = history.rows.get(op.input.position!);
        const proof =
          row && history.tokenX && history.tokenY && events.events
            ? {
                history: row,
                events: events.events,
                tokenX: history.tokenX,
                tokenY: history.tokenY,
                chain,
              }
            : undefined;
        output.set(op.id, cyclePnl(op, operations, proof));
      }),
    );
  return targets.map((op) =>
    output.has(op.id) ? { ...op, cyclePnl: output.get(op.id) } : op,
  );
}
