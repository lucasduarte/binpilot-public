import Decimal from "decimal.js";
import { PublicKey } from "@solana/web3.js";
import { SOL } from "./tokens";
import { saleOutputOf, type SaleOutput } from "./sale-output";
import { fmtQuoteAmount } from "./quote";
import { get, replace } from "./store";
import { rpc } from "./meteora";
import { quoteSwap, DEFAULT_ZAP_IMPACT_BPS } from "./jupiter";
import { toAtomic } from "./math";
// Read when this module loads (`defaults`), so taken from the modules that
// declare them: execution.ts re-exports them and loads this module (through
// execution-batch and execution-send), and a re-export is not set yet while
// execution.ts itself is loading.
import { reconcile } from "./execution-reconcile";
import { submit, rebroadcastSwap } from "./execution-send";
import { assertVaultUnlocked, signVaultTransactions } from "./server-wallet";
import {
  assertJupiterSwapTransaction,
  type SwapLimits,
} from "./jupiter-swap-guard";
import {
  PROTECTIVE_RESUME_KEEPS_STEP_MS,
  SALE_SHORTFALL_ALERT_BPS,
  isProtectiveSale,
} from "./protective-sale";
import { beginProtectiveExit } from "./jupiter-budget";
import { estimateKeptSol, keptMints, keptName } from "./kept-tokens";
import { operationScope, withLogContext } from "./log-context";
import {
  confirmedSaleStands,
  saleSpeed,
  type ConfirmedSaleConnection,
  type SaleSpeed,
} from "./sale-at-confirmed";
import { isolatedBusy, isolatedOpen } from "./sale-isolated";
import {
  isolatedCycle,
  isolatedMessage,
  recheckIsolatedClosed,
  type IsolatedContext,
  type IsolatedIo,
} from "./sale-isolated-run";
import { isolatedIo } from "./sale-isolated-io";
import type { LedgerEvent, Operation } from "./types";
import {
  ZapNext,
  zapOutSave,
  zapSaleClock,
  type SizedOp,
  type ZapAttempt,
  type ZapAttemptBase,
  type ZapCycle,
} from "./zap-out-cycle";
import { sizeZapOut } from "./zap-out-size";
import { settleProvisionalSale } from "./zap-out-provisional";
import { runIsolatedSales } from "./zap-out-isolated";
import { completeZapOut } from "./zap-out-complete";
import { reserveZapAttempt } from "./zap-out-reserve";
import { zapAttemptOutcomes } from "./zap-out-outcomes";
import { quoteZapAttempt } from "./zap-out-quote";
import { settleZapAttempt } from "./zap-out-settle";
import { signZapAttempt } from "./zap-out-sign";

/** How long, in all, the sale of a manual Zap Out or of a take profit stays
 * out of the way of a protective exit that is selling: it asks Jupiter for
 * nothing meanwhile and its own clocks do not run. Past it, it competes. */
export const SALE_YIELD_MAX_MS = 120_000;

export type ZapToken = NonNullable<Operation["zapOut"]>["tokens"][number];
export const atomicAmount = (token: Pick<ZapToken, "amount" | "decimals">) =>
  toAtomic(token.amount, token.decimals);
/** What this Zap Out sells its tokens INTO: SOL, or USDC for a dollar-world
 * operation (marked `quote: "USDC"` by the build; sale-output.ts). One code
 * path serves both worlds; the SOL one is unchanged. */
export const zapOutput = (op: Pick<Operation, "quote" | "input">): SaleOutput =>
  saleOutputOf(op.quote ?? op.input?.quote);
/** Sale at `confirmed`: how long the network may fail to show the
 * withdrawal as its receipts say (or to give a receipt back) before the
 * sale is stopped for the owner. */
export const PROVISIONAL_DOUBT_MS = 90_000;
/** Every pause of a sale sized at `confirmed` that the chain did not keep
 * starts with this: the automatic resume leaves those to the owner
 * (zap-out-auto-resume.ts). */
export const WITHDRAWAL_NOT_KEPT = "Retirada não finalizada como no recibo";
/** Limits the current attempt of a token is bound by: the step it is on in
 * a protective sale, the operation's own otherwise. */
export function zapAttemptLimits(op: Operation, token: ZapToken) {
  return {
    slippageBps: token.slippageBps ?? op.input.slippageBps,
    zapMaxPriceImpactBps: token.impactUnlimited
      ? undefined
      : (token.maxPriceImpactBps ??
        op.input.zapMaxPriceImpactBps ??
        DEFAULT_ZAP_IMPACT_BPS),
  };
}
export class ZapOutPause extends Error {}

// Use receipts of this closing, never the wallet's entire token balance. Wait
// for every successful receipt so wide withdrawals/rewards cannot be omitted.
// What the operation says to keep (`input.keepMints`, the owner's "🔒 Não
// vender" as written on it) is never among the amounts to sell: every reader
// of this (the sizing, the review of what is left, the notices) leaves it in
// the wallet. `zapOutKept` tells those apart.
export function zapOutAmounts(
  op: Operation,
  /** `unfinalized`: of a withdrawal confirmed but not finalized yet (its
   * steps confirmed, each with its verified receipt). Provisional amounts:
   * only the sale at `confirmed` asks for them (sale-at-confirmed.ts). */
  options: { unfinalized?: boolean } = {},
): NonNullable<Operation["zapOut"]>["tokens"] | null {
  const keep = keptMints(op);
  return (
    receiptAmounts(op, options)?.filter((token) => !keep.has(token.mint)) ??
    null
  );
}
/** The tokens of this withdrawal kept by the owner's decision, from the same
 * receipts, each with its value at the withdrawal's own reference price (an
 * estimate). Null while the receipts are incomplete. */
export function zapOutKept(
  op: Operation,
  options: { unfinalized?: boolean } = {},
): NonNullable<NonNullable<Operation["zapOut"]>["kept"]> | null {
  const keep = keptMints(op);
  const received = receiptAmounts(op, options);
  if (!received) return null;
  return received
    .filter((token) => keep.has(token.mint))
    .map((token) => {
      const estimatedSol = estimateKeptSol(
        op.events || [],
        token.mint,
        token.amount,
        ...(zapOutput(op).quote === "USDC" ? (["USDC"] as const) : []),
      );
      return {
        mint: token.mint,
        amount: token.amount,
        decimals: token.decimals,
        ...(estimatedSol !== undefined ? { estimatedSol } : {}),
      };
    });
}
/** What an exit that kept tokens says when it ends. */
export function keptSummary(op: Operation) {
  const kept = op.zapOut?.kept ?? [];
  if (!kept.length) return "";
  const names = kept.map((token) => keptName(op, token.mint)).join(", ");
  return `${names} ${kept.length === 1 ? "mantido" : "mantidos"} na carteira (você marcou para não vender)`;
}
/** A receipt whose costs are not all proven: the account rent it locked
 * or returned (or its tip) could not be read from the transaction, so its
 * SOL delta cannot be split into proceeds and rent. Its token deltas are
 * proven apart from this (`receiptVerified`). */
export const receiptRentUnproven = (
  event: Pick<
    LedgerEvent,
    "costsComplete" | "rentLockedLamports" | "rentReturnedLamports"
  >,
) =>
  !event.costsComplete ||
  !Number.isSafeInteger(event.rentLockedLamports) ||
  event.rentLockedLamports! < 0 ||
  !Number.isSafeInteger(event.rentReturnedLamports) ||
  event.rentReturnedLamports! < 0;
/** What the owner reads (panel and final notice) when a protective exit sold
 * without that proof. */
export const RENT_UNPROVEN_NOTE =
  "Venda feita sem a prova do aluguel (rent) das contas no recibo da retirada: saída de proteção vende mesmo assim, somente os tokens que o recibo comprova.";
function receiptAmounts(
  op: Operation,
  options: { unfinalized?: boolean } = {},
): NonNullable<Operation["zapOut"]>["tokens"] | null {
  if (
    !op.input.zapOut ||
    (op.input.action !== "close" && op.input.action !== "claim")
  )
    return null;
  // The same checks of every receipt; only the proof that the position is
  // gone on the finalized chain (`verified`) is not waited for.
  return receiptTokenAmounts(
    options.unfinalized && op.status === "completed"
      ? { ...op, verified: true }
      : op,
  );
}
/** The tokens (never SOL) the verified receipts of a completed operation
 * brought to the wallet. Null until every step has its verified receipt. */
export function receiptTokenAmounts(
  op: Operation,
  /** `confirmedOnly`: of an operation that ended incomplete, what its
   * CONFIRMED steps brought (each still needs its verified receipt). */
  options: { confirmedOnly?: boolean } = {},
): NonNullable<Operation["zapOut"]>["tokens"] | null {
  if (options.confirmedOnly)
    op = {
      ...op,
      status: "completed",
      verified: true,
      steps: op.steps.filter((step) => step.status === "confirmed"),
    };
  if (op.status !== "completed" || !op.verified) return null;
  const receipts = new Set(
    op.steps.filter((s) => s.status === "confirmed").map((s) => s.signature),
  );
  // No sale is sized from an incomplete RPC token-balance response (manual or
  // automatic): without preTokenBalances, a wallet's whole post-balance could
  // appear to be newly received. Wait for every verified closing receipt.
  if (
    !op.input.pool ||
    !op.input.position ||
    receipts.size !== op.steps.length ||
    op.steps.some((step) => step.status !== "confirmed" || !step.signature) ||
    [...receipts].some((signature) => {
      const matching = op.events?.filter(
        (event) => event.signature === signature,
      );
      const event = matching?.[0];
      return (
        matching?.length !== 1 ||
        !event?.receiptVerified ||
        !Number.isSafeInteger(event.slot) ||
        event.slot! < 0 ||
        event.action !== op.input.action ||
        event.pool !== op.input.pool ||
        event.position !== op.input.position
      );
    })
  )
    return null;
  if (
    receipts.has(undefined) ||
    !receipts.size ||
    [...receipts].some((sig) => !op.events?.some((e) => e.signature === sig))
  )
    return null;
  const amounts = new Map<string, { amount: Decimal; decimals: number }>();
  // The asset the tokens are sold INTO is never itself sold: SOL, and in the
  // dollar world also the pool's USDC (the quote side of the withdrawal).
  const output = zapOutput(op).mint;
  for (const event of op.events || []) {
    if (!receipts.delete(event.signature)) continue;
    for (const token of event.tokens) {
      if (token.mint === SOL || token.mint === output) continue;
      new PublicKey(token.mint);
      if (
        !Number.isInteger(token.decimals) ||
        token.decimals < 0 ||
        token.decimals > 30
      )
        throw new Error("Precisão inválida no recibo do Zap Out.");
      const old = amounts.get(token.mint);
      if (old && old.decimals !== token.decimals)
        throw new Error("Precisão divergente nos recibos do Zap Out.");
      const delta = new Decimal(token.delta);
      if (!delta.isFinite() || !delta.isInteger())
        throw new Error("Quantidade inválida no recibo do Zap Out.");
      amounts.set(token.mint, {
        amount: (old?.amount || new Decimal(0)).plus(delta),
        decimals: token.decimals,
      });
    }
  }
  return [...amounts]
    .filter(([, t]) => t.amount.gt(0))
    .map(([mint, t]) => {
      return {
        mint,
        amount: t.amount.div(new Decimal(10).pow(t.decimals)).toFixed(),
        decimals: t.decimals,
        attempts: 0,
        attemptSequence: 0,
      };
    });
}

export async function canZapBroadcast(
  child: Operation,
  d: {
    connection: () => ConfirmedSaleConnection;
    speed: () => SaleSpeed;
  } = { connection: rpc, speed: saleSpeed },
) {
  if (
    !(await (
      await import("./position-exit-access")
    ).canPositionExitBroadcast(child))
  )
    return false;
  if (!child.details.zapParentId) return true;
  // A transaction of an isolated sale (sale-isolated.ts) is sent by its own
  // cycle and by nothing else: it was not built to go through /execute.
  if (child.details.isolatedSale) return false;
  const parent = await get<Operation>(
    "operation",
    String(child.details.zapParentId),
    child.wallet,
  );
  if (!parent || parent.zapOut?.version !== 2) return false;
  try {
    (await import("./exit-preview")).assertExitProtection(parent);
  } catch {
    return false;
  }
  // A withdrawal not proven on the finalized chain sells nothing, except
  // the sale sized at `confirmed` (sale-at-confirmed.ts): a protective exit,
  // with the switch on, and only while the network, read here and now,
  // still shows what it was sized from. Nothing recorded stands in for
  // that reading.
  const provisional =
    parent.verified !== true &&
    !!parent.zapOut.provisional &&
    !parent.zapOut.provisional.rereadSince &&
    isProtectiveSale(parent) &&
    d.speed().sellAtConfirmed;
  const token = parent.zapOut.tokens.find((t) => t.operationId === child.id);
  if (
    provisional &&
    !(
      token &&
      parent.status === "completed" &&
      (await confirmedSaleStands(
        d.connection(),
        parent,
        token.mint,
        atomicAmount(token),
      ))
    )
  )
    return false;
  return (
    !!parent &&
    !parent.cancelledAt &&
    !!parent.input.zapOut &&
    (parent.verified === true || provisional) &&
    parent.status === "completed" &&
    parent.recovery?.state === "running" &&
    parent.zapOut?.tokens.some(
      (t) =>
        t.operationId === child.id &&
        !t.completed &&
        !t.paused &&
        t.mint === child.input.inputMint &&
        t.amount === child.input.swapAmount &&
        child.input.outputMint === zapOutput(parent).mint &&
        child.input.quote === parent.input.quote &&
        child.input.slippageBps === zapAttemptLimits(parent, t).slippageBps &&
        child.input.zapMaxPriceImpactBps ===
          (t.impactUnlimited
            ? undefined
            : (t.maxPriceImpactBps ?? parent.input.zapMaxPriceImpactBps)) &&
        child.input.zapMinOutputSol === (t.minimumOutputSol || "0"),
    ) === true
  );
}

export type Dependencies = {
  get: typeof get<Operation>;
  replace: typeof replace<Operation>;
  connection: () => Pick<
    ReturnType<typeof rpc>,
    | "getSignatureStatuses"
    | "getBlockHeight"
    | "getEpochInfo"
    | "getFirstAvailableBlock"
    | "getMinimumLedgerSlot"
  > & {
    /** The wallet's accounts of a mint (sale-at-confirmed.ts). */
    getTokenAccountsByOwner?: ConfirmedSaleConnection["getTokenAccountsByOwner"];
    /** The logs of a finalized transaction (who refused it, and why). */
    getTransaction?: (
      signature: string,
      options: { commitment: "finalized"; maxSupportedTransactionVersion: 1 },
    ) => Promise<{ meta?: { logMessages?: string[] | null } | null } | null>;
  };
  reconcile: typeof reconcile;
  quote: typeof quoteSwap;
  assert: typeof assertVaultUnlocked;
  sign: typeof signVaultTransactions;
  submit: typeof submit;
  rebroadcast: typeof rebroadcastSwap;
  /** Instruction allowlist and route arguments of the Jupiter transaction
   * about to be signed. */
  verify: (transaction: string, limits: SwapLimits) => Promise<unknown>;
  resolveExitAttempts?: (op: Operation) => Promise<void>;
  /** A confirmed sale far below its quote (possible sandwich). */
  report?: (op: Operation, child: Operation, token: ZapToken) => Promise<void>;
  /** A protective exit (another one) is selling now: the sale of a manual
   * Zap Out or of a take profit lets it quote first. */
  protectiveSelling?: (now: number) => boolean;
  /** The sale left its first step (told once). */
  climbed?: (op: Operation, token: ZapToken) => Promise<void>;
  /** "Taxas ao sair por cima" only, before every attempt of its sale: the
   * TP/SL of its position is exiting, and whether the owner now wants this
   * token left unsold (fees-above-gate.ts). */
  feesGate?: (
    op: Operation,
    mint: string,
  ) => Promise<{ exiting: boolean; kept: boolean | null }>;
  /** The switch of the sale at `confirmed`. */
  speed?: () => SaleSpeed;
  /** The isolated sale of a protective exit (sale-isolated.ts): its
   * switch, its readings and its sends. */
  isolated?: IsolatedIo;
  /** The owner's hold and the rule of this exit allow a broadcast now. */
  mayBroadcast?: (op: Operation) => Promise<boolean>;
  /** A live Auto Grid of the wallet holds this mint: what the wallet has of
   * it beside this sale may be that grid's (its rebalance in the wallet),
   * so a sale short of funds is never cut down to the wallet's balance
   * (zap-out-outcomes.ts). Absent: no grid to protect. */
  sharedWithGrid?: (op: Operation, mint: string) => Promise<boolean>;
};
export const feesGate = async (op: Operation, mint: string) =>
  (await import("./fees-above-gate")).feesAboveGate(op, mint);
const defaults: Dependencies = {
  get,
  replace,
  connection: rpc,
  reconcile,
  quote: quoteSwap,
  assert: assertVaultUnlocked,
  sign: signVaultTransactions,
  submit,
  rebroadcast: rebroadcastSwap,
  verify: (transaction, limits) =>
    assertJupiterSwapTransaction(transaction, limits, rpc()),
  resolveExitAttempts: async (op) =>
    (
      await import("./position-exit-resolution")
    ).assertPositionExitAttemptsResolved(op),
  // Unreadable: taken as shared (nothing sold from the wallet's balance).
  sharedWithGrid: async (op, mint) =>
    (await import("./keep-list"))
      .liveGridTokens(op.wallet, op.network)
      .then((tokens) => tokens.some((token) => token.mint === mint))
      .catch(() => true),
};
/** Notice and audit record of a sale far below its quote. */
export async function reportShortfall(
  op: Operation,
  child: Operation,
  token: ZapToken,
) {
  const signature = child.steps.find((step) => step.signature)?.signature;
  const percent = (token.shortfallBps! / 100).toFixed(1);
  const { appendAudit } = await import("./store");
  await appendAudit({
    wallet: op.wallet,
    category: "operation",
    level: "warning",
    operation: child.id,
    position: op.input.position,
    message: `Venda ${percent}% abaixo da cotação (possível sandwich).`,
    data: {
      parent: op.id,
      mint: token.mint,
      expectedSol: token.expectedSol,
      receivedSol: token.receivedSol,
      shortfallBps: token.shortfallBps,
      slippageBps: token.slippageBps ?? child.input.slippageBps,
      step: token.step,
      signature,
    },
  });
  (await import("./notify")).notify({
    type: "operation-attention",
    level: "warning",
    wallet: op.wallet,
    pool: op.input.pool,
    title: `Venda ${percent}% abaixo da cotação`,
    details: [
      zapOutput(child).quote === "USDC"
        ? `Esperado ${fmtQuoteAmount("USDC", token.expectedSol!)}, recebido ${fmtQuoteAmount("USDC", token.receivedSol!)}.`
        : `Esperado ${token.expectedSol!.toFixed(6)} SOL, recebido ${token.receivedSol!.toFixed(6)} SOL.`,
      `Tolerância aceita nesta tentativa: ${(token.slippageBps ?? child.input.slippageBps) / 100}%.`,
      "Pode ser sandwich ou queda do preço entre a cotação e o bloco. Confira a transação.",
    ],
    signature,
    subject: `${child.id}:shortfall`,
  });
}
/** What the token is worth, for the isolated sale's minimum: the exit's own
 * preview, else the withdrawal's reference price. Nothing is asked of the
 * network. */
export function isolatedEstimate(op: Operation, token: ZapToken) {
  const preview = op.exitPreview?.tokens.find(
    (row) => row.mint === token.mint && row.status === "ready",
  )?.expectedOutputSol;
  const value = Number(
    preview ?? estimateKeptSol(op.events || [], token.mint, token.amount),
  );
  return Number.isFinite(value) && value >= 0 ? value : undefined;
}
/** The isolated sale's view of one token of this operation. */
export function isolatedContext(
  op: Operation,
  token: ZapToken,
  grant: string,
  d: Dependencies,
  options: Pick<IsolatedContext, "mode" | "clock"> & {
    save: (before: Operation) => Promise<Operation>;
  },
): IsolatedContext {
  // What the ordinary path asks before it sends a conversion: limits
  // approved on the operation, and the owner's hold and the rule allowing
  // a broadcast.
  const mayBroadcast =
    d.mayBroadcast ??
    (async (operation: Operation) => {
      try {
        (await import("./exit-preview")).assertExitProtection(operation);
      } catch {
        return false;
      }
      return (await import("./position-exit-access")).canPositionExitBroadcast(
        operation,
      );
    });
  return {
    op,
    token,
    grant,
    mode: options.mode,
    clock: options.clock,
    // What it is doing is said where the panel shows the conversion.
    save: (before) => {
      const message = isolatedMessage(token);
      if (message && op.zapOut && op.zapOut.state !== "paused")
        op.zapOut.message = message;
      return options.save(before);
    },
    d: {
      get: (kind, id, wallet) => d.get(kind, id, wallet),
      replace: (kind, id, wallet, before, after) =>
        d.replace(kind, id, wallet, before, after),
      reconcile: (operation, advance, options) =>
        d.reconcile(operation, advance, options),
      sign: (ticket, wallet, transactions, scope) =>
        d.sign(ticket, wallet, transactions, undefined, scope),
      assert: (ticket, wallet) => d.assert(ticket, wallet),
    },
    io: d.isolated ?? isolatedIo,
    allowed: () => mayBroadcast(op),
    // Sized at `confirmed`: nothing is signed unless the network, read now,
    // still shows what the sale was sized from (sale-at-confirmed.ts).
    stands: async () =>
      !op.zapOut?.provisional ||
      (!op.zapOut.provisional.rereadSince &&
        (await confirmedSaleStands(
          d.connection(),
          op,
          token.mint,
          atomicAmount(token),
        ))),
    sold: async (child) => {
      if ((token.shortfallBps ?? 0) >= SALE_SHORTFALL_ALERT_BPS)
        await (d.report ?? reportShortfall)(op, child, token);
    },
  };
}
const state = globalThis as unknown as {
  binpilotZapCycles?: Map<string, Promise<Operation>>;
};
const cycles = (state.binpilotZapCycles ??= new Map());
/** Whose turn it is among the tokens of one protective sale (in memory: a
 * restart only restarts the rotation). */
export const turns = new Map<string, number>();
/** What the pause says when the receipt of a finalized withdrawal was not
 * of its final slot and the one of that slot does not come
 * (PROVISIONAL_DOUBT_MS, counted on the record: `zapReceiptReread`).
 * Another try may read it: the automatic resume presses "Retomar" on it
 * (zap-out-auto-resume), and each resume waits that long again. */
export const RECEIPT_NOT_FINAL =
  "Recibo da retirada lido de um bloco que não é o definitivo";
export const SALE_DROPPED =
  "Venda confirmada e depois descartada pela rede: não entrou no bloco definitivo.";

// A persisted child ID is reserved before quotation/signing. CAS and the
// server's single recovery job prevent duplicate conversions after a restart.
export async function advanceZapOut(
  op: Operation,
  grant: string,
  d: Dependencies = defaults,
): Promise<Operation> {
  const key = `${op.wallet}:${op.id}`;
  const active = cycles.get(key);
  if (active) return active;
  // Log scope: quotes and lines of this cycle carry the parent operation.
  const pending = withLogContext(
    {
      ...operationScope(op.id),
      rule: op.input?.exitRuleId,
      position: op.input?.position,
    },
    () => runZapOut(op, grant, d),
  ).finally(() => {
    if (cycles.get(key) === pending) cycles.delete(key);
  });
  cycles.set(key, pending);
  return pending;
}
async function runZapOut(
  op: Operation,
  grant: string,
  d: Dependencies,
): Promise<Operation> {
  const current = await d.get("operation", op.id, op.wallet);
  if (!current) throw new Error("Zap Out não encontrado.");
  op = current;
  // What the tokens are sold into: SOL, or USDC for a dollar-world operation.
  const out = zapOutput(op);
  const dollar = out.quote === "USDC";
  if (op.cancelledAt || op.recovery?.state !== "running") return op;
  d.assert(grant, op.wallet);
  if (!op.verified) {
    const reconciled = await d.reconcile(op, false);
    // The sale at `confirmed` (sale-at-confirmed.ts): with the switch on, a
    // protective exit whose withdrawal is confirmed goes on to be sized, or
    // to sell what was sized, before the finalized proof. Everything else
    // waits for that proof, as always.
    if (
      reconciled.verified ||
      !(d.speed ?? saleSpeed)().sellAtConfirmed ||
      !isProtectiveSale(reconciled) ||
      reconciled.status !== "completed" ||
      reconciled.cancelledAt ||
      reconciled.recovery?.state !== "running"
    )
      return reconciled;
    op = reconciled;
  }
  /** Not proven on the finalized chain yet. */
  const unfinalized = !op.verified;
  const save = zapOutSave(d, () => op);
  /** "Taxas ao sair por cima": a token the owner marked 🔒 since the sale
   * was created leaves it unsold (an attempt quoted for it is never
   * signed and just expires). */
  const dropKept = (token: ZapToken) => {
    const before = structuredClone(op);
    op.zapOut!.tokens = op.zapOut!.tokens.filter((row) => row !== token);
    op.details.feesAboveKept = [
      op.details.feesAboveKept,
      `${token.amount} ${token.mint.slice(0, 4)}…${token.mint.slice(-4)} (marcado para não vender)`,
    ]
      .filter(Boolean)
      .join("; ")
      .slice(0, 300);
    return save(before);
  };
  if (!op.zapOut || op.zapOut.state === "waiting" || op.zapOut.version !== 2)
    return sizeZapOut(op, d, { unfinalized, out, dollar });
  const provisional = await settleProvisionalSale(op as SizedOp, d, save);
  if (!(provisional instanceof ZapNext)) return provisional;
  /** The sale of a protective exit: it alone marks the Jupiter quota as
   * taken and quotes with priority. */
  const protective = isProtectiveSale(op);
  /** On the ladder: every sale sized here, and a protective one always.
   * Only a reviewed remainder (and a record older than the ladder, when it
   * is not protective) is bound by firm limits instead. */
  const onLadder = (t: ZapToken) => protective || !!t.ladder?.length;
  // While it sells, optional Jupiter lookups stay out of the quota's way.
  // Renewed every cycle and left to expire: nothing to release on a crash.
  if (protective) beginProtectiveExit(30_000, Date.now(), op.id);
  const open = op.zapOut.tokens.filter((t) => !t.completed && !t.paused);
  const saleClock = zapSaleClock(op);
  const cycle: ZapCycle = {
    op: op as SizedOp,
    grant,
    d,
    out,
    dollar,
    save,
    dropKept,
    protective,
    onLadder,
    saleClock,
  };
  const isolatedDone = await runIsolatedSales(cycle);
  if (!(isolatedDone instanceof ZapNext)) return isolatedDone;
  /** Tokens the ordinary path may work on. */
  const sendable = open.filter((t) => !isolatedOpen(t));
  // Nothing for the ordinary path, and a temporary account not proven
  // gone (also of a token paused meanwhile, whose tokens are on their way
  // back): the conversion neither completes nor pauses before that.
  if (
    !sendable.length &&
    op.zapOut.tokens.some((t) => !t.completed && isolatedOpen(t))
  )
    return op;
  // A protective sale takes its tokens in turns and skips one that is only
  // waiting for its next attempt: a reward without a route must not hold the
  // main token back for the whole ladder.
  let token: ZapToken | undefined = sendable[0];
  if (sendable.length > 1 && sendable.every(onLadder)) {
    const turn = (turns.get(op.id) ?? 0) + 1;
    turns.set(op.id, turn);
    const order = sendable.map(
      (_, index) => sendable[(index + turn) % sendable.length],
    );
    const now = Date.now();
    token =
      order.find((t) => {
        if (t.operationId || !t.ladder?.length) return true;
        const { pace } = saleClock(t, now);
        return pace.exhausted || pace.wait <= 0;
      }) ?? order[0];
  }
  // Everything sold, but the withdrawal itself is not final: not completed.
  if (
    !token &&
    op.zapOut.provisional &&
    op.zapOut.tokens.every((t) => t.completed)
  )
    return op;
  if (!token) return completeZapOut(cycle);
  const reserved = await reserveZapAttempt(cycle, token);
  if (!(reserved instanceof ZapNext)) return reserved;
  const limits = zapAttemptLimits(op, token);
  /** This token sells on the ladder (see onLadder). */
  const ladder = onLadder(token);
  const base: ZapAttemptBase = { ...cycle, token, limits, ladder };
  const attempt: ZapAttempt = { ...base, ...zapAttemptOutcomes(base) };
  const quoted = await quoteZapAttempt(attempt);
  if (!(quoted instanceof ZapNext)) return quoted;
  const settled = await settleZapAttempt(attempt, quoted.child!);
  if (!(settled instanceof ZapNext)) return settled;
  return signZapAttempt(attempt, settled.child!, settled.step!);
}

// Only an explicit resume renews a failed quote, after finalized proof. No
// approval is inferred from expiry, HTTP failure, or a temporarily missing RPC.
export async function resumeZapOut(op: Operation, d: Dependencies = defaults) {
  if (op.recovery?.state === "running") return op;
  const before = structuredClone(op);
  for (const token of op.zapOut?.tokens || []) {
    if (token.completed) continue;
    const child = token.operationId
      ? await d.get("operation", token.operationId, op.wallet)
      : null;
    if (child?.cancelledAt) {
      token.paused = true;
      token.pauseReason =
        "Conversão cancelada. Prepare um novo swap para este saldo.";
      continue;
    }
    const wasPaused = token.paused;
    token.paused = false;
    token.pauseReason = undefined;
    // Its temporary account is not proven gone: the cycle goes on from
    // what is on record and on chain (sale-isolated.ts), and nothing of the
    // ordinary path is prepared before that.
    // The owner asks again: the network gets its short time to answer anew.
    if (token.isolated) delete token.isolated.noVerdictSince;
    if (isolatedOpen(token)) continue;
    // The isolated path is used once per operation and token: its record
    // stays (it is what forbids a second creation of the same account),
    // and a resumed sale goes on by the ordinary path.
    delete token.isolatedOff;
    if (child?.steps[0]?.signature) {
      const result = (
        await d.connection().getSignatureStatuses([child.steps[0].signature], {
          searchTransactionHistory: true,
        })
      ).value[0];
      // Preserve every successful/uncertain signature. Only finalized failure
      // permits a fresh child; no response or timeout authorizes a second sale.
      if (!result?.err || result.confirmationStatus !== "finalized") continue;
    } else if (!wasPaused && child && Date.parse(child.expiresAt) > Date.now())
      continue;
    if (child && (op.input.exitRuleId || op.details.manualPositionExitRule)) {
      if (!d.resolveExitAttempts)
        throw new ZapOutPause("Falta prova das tentativas anteriores do swap.");
      await d.resolveExitAttempts(child);
    }
    token.operationId = undefined;
    token.attemptSequence = Math.max(
      token.attemptSequence || 0,
      token.attempts,
    );
    token.attempts = 0;
    // A resumed protective sale gets its patience renewed.
    const idleAt = Date.parse(token.idleSince || token.lastAttemptAt || "");
    token.lastStepSince = undefined;
    token.stalledSince = undefined;
    token.idleSince = undefined;
    token.doubts = 0;
    token.doubtSince = undefined;
    // The step it had reached describes the market of that moment: after a
    // long pause the sale starts again from the rule's own step.
    if (
      !idleAt ||
      !Number.isFinite(idleAt) ||
      Date.now() - idleAt > PROTECTIVE_RESUME_KEEPS_STEP_MS
    )
      token.rung = 0;
    token.lastAttemptAt = undefined;
    token.lastRefusal = undefined;
    // A resumed sale waits its turn, and tells of a climb, anew.
    delete token.yieldSince;
    delete token.yieldedMs;
    delete token.climbNotified;
    if (token.ladder?.length)
      token.rung = Math.min(token.rung || 0, token.ladder.length - 1);
  }
  if (!(await d.replace("operation", op.id, op.wallet, before, op)))
    return (await d.get("operation", op.id, op.wallet))!;
  return op;
}

export async function pauseZapToken(id: string, wallet: string, mint: string) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const op = await get<Operation>("operation", id, wallet);
    if (!op?.input.zapOut || op.cancelledAt)
      throw new Error("Zap Out indisponível.");
    const token = op.zapOut?.tokens.find(
      (row) => row.mint === mint && !row.completed,
    );
    if (!token) throw new Error("Conversão pendente não encontrada.");
    const before = structuredClone(op);
    token.paused = true;
    token.pauseReason =
      "Conversão pausada por você. Envios anteriores ainda podem confirmar.";
    if (await replace("operation", id, wallet, before, op)) return op;
  }
  throw new Error("O Zap Out mudou. Atualize e tente pausar novamente.");
}

/** Temporary accounts of an operation that is not running (stopped, paused,
 * cancelled, or left behind by an engine that died): what each still holds
 * goes back to the wallet's own account and the account is closed. It never
 * funds and never sells; a sale already in a block is recorded as sold. */
/** For how long after a temporary account was said to be gone the service
 * still reads it now and then. */
export const ISOLATED_RECHECK_MS = 24 * 60 * 60_000;
export async function settleIsolatedAccounts(
  op: Operation,
  grant: string,
  d: Dependencies = defaults,
  /** Also read again the accounts of records closed not long ago. */
  recent = false,
): Promise<Operation> {
  const key = `${op.wallet}:${op.id}`;
  const active = cycles.get(key);
  if (active) return active;
  const pending = withLogContext(
    {
      ...operationScope(op.id),
      rule: op.input?.exitRuleId,
      position: op.input?.position,
    },
    async () => {
      let current = await d.get("operation", op.id, op.wallet);
      if (!current) throw new Error("Zap Out não encontrado.");
      d.assert(grant, op.wallet);
      // `recent`: also the records closed not long ago (sold or handed
      // back), whose account is read once more; one that is on chain again
      // with tokens is opened and then emptied back like any other.
      const wanted = (token: ZapToken) =>
        isolatedBusy(token) ||
        (recent &&
          token.isolated?.phase === "closed" &&
          Date.now() - Date.parse(token.isolated.closedAt ?? "") <
            ISOLATED_RECHECK_MS);
      const mints = (current.zapOut?.tokens ?? [])
        .filter(wanted)
        .map((token) => token.mint);
      for (const mint of mints) {
        const record: Operation = current;
        const token = record.zapOut?.tokens.find(
          (row) => row.mint === mint && wanted(row),
        );
        if (!token) continue;
        const context = isolatedContext(record, token, grant, d, {
          mode: "leave",
          save: async (before) =>
            (await d.replace(
              "operation",
              record.id,
              record.wallet,
              before,
              record,
            ))
              ? record
              : (await d.get("operation", record.id, record.wallet))!,
          clock: () => {
            throw new Error("Uma operação parada não vende.");
          },
        });
        if (!isolatedBusy(token)) {
          const reopened = await recheckIsolatedClosed(context, true);
          if (reopened) current = reopened;
          if (reopened !== record || !isolatedBusy(token)) continue;
        }
        const moved = await isolatedCycle(
          isolatedContext(record, token, grant, d, {
            mode: "leave",
            save: async (before) =>
              (await d.replace(
                "operation",
                record.id,
                record.wallet,
                before,
                record,
              ))
                ? record
                : (await d.get("operation", record.id, record.wallet))!,
            clock: () => {
              throw new Error("Uma operação parada não vende.");
            },
          }),
        );
        if (moved) current = moved;
      }
      return current;
    },
  ).finally(() => {
    if (cycles.get(key) === pending) cycles.delete(key);
  });
  cycles.set(key, pending);
  return pending;
}
