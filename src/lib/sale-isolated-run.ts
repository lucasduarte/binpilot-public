import { countOf } from "./plural";
import {
  checkSigningWindow,
  readSigningHeight,
  sendUntil,
} from "./blockhash-window";
import { accountRent } from "./account-rent";
import Decimal from "decimal.js";
import {
  PublicKey,
  SystemProgram,
  type AddressLookupTableAccount,
  type Connection,
  type TransactionInstruction,
  type VersionedTransaction,
} from "@solana/web3.js";
import {
  ACCOUNT_SIZE,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  NATIVE_MINT,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import { SOL } from "./tokens";
import { toAtomic } from "./math";
import {
  EXPIRY_UNPROVEN,
  ExpiryUnproven,
  RpcContextLag,
  assertHistoryCovers,
  isContextLag,
  signatureStatuses,
  wellFormedStatus,
} from "./transaction-rpc";
import type { CycleObservations } from "./execution";
import { localTransactionFee } from "./transaction-codec";
import { EXPIRY_HEIGHT_MARGIN, enforceExitQuote } from "./jupiter";
import { SWAP_ENGINE_VERSION } from "./execution-metrics";
import {
  assertBuildSaleSignable,
  assertLifecycleTransaction,
  BuildLegEffectError,
  UnauthorizedBuildError,
} from "./jupiter-build-guard";
import { noteRefusal } from "./operation-log";
import { noteIsolatedOpen } from "./sale-isolated-state";
import {
  PROTECTIVE_DOUBTFUL_TO_CLIMB,
  PROTECTIVE_DOUBT_WINDOW_MS,
  classifySaleFailure,
  doubtsMayClimb,
  saleShortfall,
  simulationRefusal,
  type ProtectiveStep,
} from "./protective-sale";
import {
  BuildUnusable,
  SALE_ISOLATED_CHAIN_FAILURES,
  SALE_ISOLATED_CLOSE_FAILURES,
  SALE_ISOLATED_CLOSE_REFUSAL_MS,
  SALE_ISOLATED_CLOSE_RETRY_MS,
  SALE_ISOLATED_EXPIRED_SALES,
  SALE_ISOLATED_MAX_IN_FLIGHT,
  SALE_ISOLATED_MAX_MS,
  SALE_ISOLATED_NO_VERDICT_MS,
  SALE_ISOLATED_PROVIDER_FAILURES,
  SALE_ISOLATED_TXS_KEPT,
  closeInstructions,
  compileIsolated,
  fundInstructions,
  isolatedAddress,
  isolatedOpen,
  liveTxs,
  ordinaryAccount,
  parallelRung,
  parseBuild,
  saleInstructions,
  simulationDisproves,
  tokenAmount,
  type SaleIsolatedConfig,
} from "./sale-isolated";
import type {
  IsolatedSale,
  IsolatedTx,
  Operation,
  OperationInput,
} from "./types";
import { logSwallowed } from "./diagnostic-log";

/** The cycle of an isolated sale (sale-isolated.ts): what is recorded, in
 * which order, and what the network must say before each next thing.
 *
 * Every transaction is a child operation written BEFORE it is signed, and
 * listed on the token (`isolated.txs`) before the key is touched; its
 * signature is written before a byte leaves. A transaction leaves the list
 * of the ones in the air only by what the network says: finalized (with or
 * without error) or proven expired.
 *
 * - `funding`: one transaction creates the temporary account and moves the
 *   exact amount in. Never a second one while the first can still enter.
 * - `selling`: up to `maxInFlight` attempts in the air, each built from its
 *   own quote for the whole account.
 * - a sale seen in a block: nothing else is sent; the account is closed as
 *   soon as it is empty; the token is done when the sale is FINALIZED, the
 *   account is gone on the finalized chain and no other attempt can still
 *   enter (its fee is part of the cost).
 * - leaving (the ordinary path takes over, the sale pauses, the operation
 *   was stopped): one transaction moves what the account holds back to the
 *   wallet's own account and closes it. It and any sale still in the air
 *   exclude each other on chain; the ordinary path signs nothing before the
 *   account is gone on the FINALIZED chain. */
type ZapToken = NonNullable<Operation["zapOut"]>["tokens"][number];
/** A record this sale depends on is missing or was changed: it stops for
 * the owner (the Zap Out turns it into its own pause). */
export class IsolatedSalePause extends Error {}
/** The network's answer is from an older bank than the one already
 * checked, or does not say from which: no verdict, of any kind. */
export class IsolatedNoVerdict extends RpcContextLag {
  constructor() {
    super(
      "O RPC respondeu de um bloco anterior ao já conferido para a venda isolada (ou sem dizer de qual).",
    );
  }
}

type AccountInfo = { data: Uint8Array; owner: PublicKey; lamports: number };
type SimulatedAccount = {
  owner: string;
  data: string[] | [string, string];
  lamports: number;
};
export type IsolatedConnection = {
  /** The endpoint the children's reconciliation reads too: its statuses,
   * read once for all of them, are handed down (settle). */
  rpcEndpoint?: string;
  getMultipleAccountsInfoAndContext: (
    keys: PublicKey[],
    config: { commitment: "confirmed" | "finalized"; minContextSlot?: number },
  ) => Promise<{ context: { slot: number }; value: (AccountInfo | null)[] }>;
  simulateTransaction: (
    transaction: VersionedTransaction,
    config: {
      sigVerify: false;
      /** Only the leg check asks it (jupiter-swap-guard). */
      replaceRecentBlockhash?: true;
      commitment: "confirmed";
      minContextSlot?: number;
      accounts?: { encoding: "base64"; addresses: string[] };
    },
  ) => Promise<{
    context: { slot: number };
    value: {
      err: unknown;
      logs?: string[] | null;
      unitsConsumed?: number;
      accounts?: (SimulatedAccount | null)[] | null;
    };
  }>;
  getLatestBlockhash: (
    commitment: "confirmed" | "finalized",
  ) => Promise<{ blockhash: string; lastValidBlockHeight: number }>;
  getBlockHeight: Connection["getBlockHeight"];
  /** The finalized height together with the slot it is the height of. */
  getEpochInfo: (
    commitment: "finalized",
  ) => Promise<{ absoluteSlot: number; blockHeight?: number }>;
  getSignatureStatuses: Connection["getSignatureStatuses"];
  /** How far back the provider's history reaches (an expiry's proof). */
  getFirstAvailableBlock: Connection["getFirstAvailableBlock"];
  getMinimumLedgerSlot: Connection["getMinimumLedgerSlot"];
  getMinimumBalanceForRentExemption: (size: number) => Promise<number>;
  getTransaction?: (
    signature: string,
    options: { commitment: "finalized"; maxSupportedTransactionVersion: 1 },
  ) => Promise<{ meta?: { logMessages?: string[] | null } | null } | null>;
};
export type IsolatedIo = {
  config: () => SaleIsolatedConfig;
  /** Why the isolated sale cannot run here at all (network, key). */
  unavailable: () => string | undefined;
  connection: () => IsolatedConnection;
  /** One `/swap/v2/build` request (one unit of the Jupiter quota, asked
   * with the priority of a protective exit). Throws BuildUnusable. */
  build: (
    query: {
      mint: string;
      amount: bigint;
      slippageBps: number;
      wallet: string;
    },
    operation: string,
  ) => Promise<unknown>;
  impact: (
    reported: number,
    full: { inputMint: string; inAmount: string; outAmount: string },
    slippageBps: number,
    priorityFeeLamports: number,
  ) => Promise<{ percent: number }>;
  /** Lookup tables read from our own RPC. */
  tables: (addresses: string[]) => Promise<AddressLookupTableAccount[]>;
  /** `jupiter`: Jupiter RPC. `rpc`: our own node, the same bytes. */
  send: (
    channel: "jupiter" | "rpc",
    encoded: string,
    signature: string,
    simulationSlot?: number,
  ) => Promise<unknown>;
  put: (operation: Operation) => Promise<unknown>;
  /** Checks the signed bytes against the recorded ones. */
  validate: (
    reviewed: string,
    signed: string,
    wallet: string,
  ) => { signature: string };
  /** Wakes the operation's job when the signature is seen. */
  watch?: (signature: string, operation: string) => void;
  /** The end of an isolated sale (G13): sold, or handed back. */
  ended?: (op: Operation, token: ZapToken) => Promise<void>;
  /** A temporary account said to be gone is on chain again with tokens:
   * they are being given back. */
  reappeared?: (op: Operation, token: ZapToken) => Promise<void>;
  /** The temporary account will not close (its closing keeps failing to
   * enter a block): the owner is told, once. */
  stuck?: (op: Operation, token: ZapToken) => Promise<void>;
};
export type IsolatedContext = {
  op: Operation;
  token: ZapToken;
  grant: string;
  /** `leave`: the operation is not running (stopped, cancelled, orphaned):
   * nothing is sold, the account is emptied back and closed. */
  mode: "sale" | "leave";
  /** Compare-and-set of the operation; returns `op` only when it wrote. */
  save: (before: Operation) => Promise<Operation>;
  d: {
    get: (
      kind: "operation",
      id: string,
      wallet: string,
    ) => Promise<Operation | null>;
    replace: (
      kind: "operation",
      id: string,
      wallet: string,
      before: Operation,
      after: Operation,
    ) => Promise<boolean>;
    /** `observations`: the live statuses of this cycle, read once for every
     * child (execution.ts reuses them under its own rules). */
    reconcile: (
      op: Operation,
      advance: false,
      options?: { observations?: CycleObservations },
    ) => Promise<Operation>;
    /** `scope.swap`: the sale's bytes passed the build guard
     * (jupiter-build-guard), the vault's policy lets Jupiter run in them. */
    sign: (
      grant: string,
      wallet: string,
      transactions: string[],
      scope?: { swap?: boolean },
    ) => Promise<string[]>;
    assert: (grant: string, wallet: string) => void;
  };
  io: IsolatedIo;
  /** The ladder's clock for this token at a given step (zap-out). */
  clock: (
    token: ZapToken,
    now: number,
    rung: number,
  ) => {
    step: ProtectiveStep;
    pace: { wait: number; exhausted: boolean; reason?: string };
  };
  /** May this exit broadcast at all right now: its approved limits, the
   * owner's hold, its rule (what the ordinary path asks too). */
  allowed: () => Promise<boolean>;
  /** Sized at `confirmed`: the withdrawal still stands as its receipts
   * say and the wallet holds exactly the amount, read now. */
  stands: () => Promise<boolean>;
  /** A confirmed sale far below its quote (zap-out's own notice). */
  sold?: (child: Operation) => Promise<void>;
  /** This cycle: a reading the network answered from a usable bank. */
  verdict?: { statuses?: boolean; accounts?: boolean };
};

const runtime = globalThis as unknown as {
  binpilotIsolatedDeliveries?: Set<Promise<unknown>>;
  binpilotIsolatedOutcomes?: Map<string, Record<string, string>>;
};
/** Provider calls under way. Nothing reads their answer to decide a sale
 * (the network does); it is only put on record. */
const deliveries = (runtime.binpilotIsolatedDeliveries ??= new Set());
const outcomes = (runtime.binpilotIsolatedOutcomes ??= new Map());
const proofAt = new Map<string, number>();
const resentAt = new Map<string, number>();
/** When the wallet last asked Jupiter for a sale's build: the pace of the
 * attempts is one for the whole wallet (the quota is the account's), not
 * one per token. In memory: a restart only starts the pace again. */
const walletAttemptAt = new Map<string, number>();
/** Slot of the reading that first showed a closed account back on chain
 * (the service's look): it is believed only when a later, distinct reading
 * shows it too. */
const reappearedAt = new Map<string, number>();
/** Attempt of the ordinary path a handed-back token was last checked at. */
const rechecked = new Map<string, number>();
/** Transactions whose blockhash lapsed with no status, whose absence the
 * provider's history cannot prove (ExpiryUnproven) at the last proof: not
 * expired, and not in the air either. Asked again at every proof. */
const unproven = new Set<string>();
/** Tests: every provider call has returned. */
export const isolatedDeliveriesSettled = async () => {
  while (deliveries.size) await Promise.all([...deliveries]);
};
/** Tests: forget what is kept in memory (a restart). */
export function resetIsolatedMemory() {
  outcomes.clear();
  proofAt.clear();
  resentAt.clear();
  walletAttemptAt.clear();
  rechecked.clear();
  noVerdictSeen.clear();
  reappearedAt.clear();
  unproven.clear();
}
const PROOF_INTERVAL_MS = 1_500;
const RESEND_INTERVAL_MS = 2_000;

const stamp = () => new Date(Date.now()).toISOString();
const atomic = (token: Pick<ZapToken, "amount" | "decimals">) =>
  BigInt(toAtomic(token.amount, token.decimals));
const sol = (lamports: bigint | string) =>
  new Decimal(lamports.toString()).div(1e9).toFixed();
const childId = (op: Operation, token: ZapToken, sequence: number) =>
  `${op.id}:zap:${token.mint}:${sequence}`;
const message = (error: unknown, fallback: string) =>
  error instanceof Error && error.message ? error.message : fallback;

function deliver(
  io: IsolatedIo,
  id: string,
  channel: "jupiter" | "rpc",
  encoded: string,
  signature: string,
  simulationSlot?: number,
) {
  const note = (outcome: string) => {
    if (outcomes.size > 500) outcomes.clear();
    outcomes.set(id, { ...outcomes.get(id), [channel]: outcome });
  };
  const call: Promise<unknown> = Promise.resolve()
    .then(() => io.send(channel, encoded, signature, simulationSlot))
    .then(
      () => note("accepted"),
      (error) => note(`erro: ${message(error, "sem resposta").slice(0, 120)}`),
    )
    .finally(() => deliveries.delete(call));
  deliveries.add(call);
}

/** What the chain holds for this sale, from one bank. */
async function readAccounts(
  c: IsolatedContext,
  commitment: "confirmed" | "finalized",
) {
  const { op, token } = c;
  const sale = token.isolated!;
  const wallet = new PublicKey(op.wallet);
  const mint = new PublicKey(token.mint);
  // Never from a bank older than the one a proof of this sale was read
  // against (nor, at `confirmed`, than the account's creation): a node
  // behind would show an account that is there as absent, or the reverse.
  const minContextSlot =
    Math.max(
      commitment === "confirmed" ? (sale.fundedSlot ?? 0) : 0,
      sale.provenSlot ?? 0,
    ) || undefined;
  const result = await c.io
    .connection()
    .getMultipleAccountsInfoAndContext(
      [
        wallet,
        ordinaryAccount(op.wallet, token.mint),
        new PublicKey(sale.account),
      ],
      { commitment, ...(minContextSlot ? { minContextSlot } : {}) },
    )
    .catch((error: unknown) => {
      // The node itself says it has not reached that slot.
      if (isContextLag(error)) throw new IsolatedNoVerdict();
      throw error;
    });
  if (
    !Number.isSafeInteger(result?.context?.slot) ||
    !Array.isArray(result.value) ||
    result.value.length !== 3
  )
    throw new Error("Leitura das contas da venda isolada incompleta.");
  // No verdict from an older bank: asked again on the next cycle.
  if (minContextSlot !== undefined && result.context.slot < minContextSlot)
    throw new IsolatedNoVerdict();
  if (c.verdict) c.verdict.accounts = true;
  const [payer, ordinary, isolated] = result.value;
  const tokenAccount = (info: AccountInfo | null) => {
    if (!info) return undefined;
    const data = Buffer.from(info.data);
    const amount = tokenAmount(data);
    // An SPL Token account of this mint, owned by the wallet: anything else
    // at these addresses is not what this sale may touch.
    if (
      !info.owner.equals(TOKEN_PROGRAM_ID) ||
      amount === undefined ||
      !new PublicKey(data.subarray(0, 32)).equals(mint) ||
      !new PublicKey(data.subarray(32, 64)).equals(wallet)
    )
      return null;
    return amount;
  };
  // Lamports alone at the temporary address (a System account without
  // data): anybody can send SOL there once it is closed, and nothing in it
  // can hold a token. It is as absent as no account at all; only a token
  // account there is the sale's account, still open.
  const vacant = (info: AccountInfo | null) =>
    !info ||
    (info.owner.equals(SystemProgram.programId) && info.data.length === 0);
  return {
    slot: result.context.slot,
    lamports: payer ? BigInt(payer.lamports) : undefined,
    /** undefined: absent. null: not this wallet's SPL account of the mint. */
    ordinary: tokenAccount(ordinary),
    isolated: vacant(isolated) ? undefined : tokenAccount(isolated),
  };
}

export function trimIsolatedTxs(sale: IsolatedSale) {
  const ended = sale.txs.filter((tx) => tx.result);
  const excess = ended.length - SALE_ISOLATED_TXS_KEPT;
  if (excess <= 0) return;
  const drop = new Set(
    ended
      // The sale that sold is never dropped, and neither is the creation:
      // its presence is what forbids a second one.
      .filter(
        (tx) =>
          tx.kind !== "fund" &&
          !(tx.kind === "sale" && tx.result === "confirmed"),
      )
      .slice(0, excess),
  );
  sale.txs = sale.txs.filter((tx) => !drop.has(tx));
}

/** What a sale that failed in a block (finalized) says about its own step:
 * the market refusing it moves the proven step past it; a doubt counts only
 * on the proven step itself; anything else changes nothing. */
function learn(token: ZapToken, tx: IsolatedTx, reason: string) {
  token.lastRefusal = reason.slice(0, 300);
  if (!token.ladder?.length) return false;
  const kind = classifySaleFailure(reason);
  const proven = token.rung || 0;
  const rung = tx.rung ?? proven;
  const now = Date.now();
  const fresh =
    token.doubtSince !== undefined &&
    now - Date.parse(token.doubtSince) <= PROTECTIVE_DOUBT_WINDOW_MS;
  const doubts =
    kind === "doubtful" && rung === proven
      ? (fresh ? token.doubts || 0 : 0) + 1
      : 0;
  if (
    (kind === "market" && rung >= proven) ||
    (doubts >= PROTECTIVE_DOUBTFUL_TO_CLIMB &&
      doubtsMayClimb(token.ladder, proven))
  ) {
    token.rung = Math.min(
      (kind === "market" ? rung : proven) + 1,
      token.ladder.length,
    );
    token.doubts = 0;
    token.doubtSince = undefined;
    token.stalledSince = undefined;
    return true;
  }
  if (doubts) {
    token.doubts = doubts;
    if (doubts === 1) token.doubtSince = new Date(now).toISOString();
  }
  return false;
}
/** Jupiter's own "not enough in the source account": the temporary account
 * was already emptied when this attempt ran (another one sold). */
const emptiedFirst = (err: unknown) =>
  /"Custom":\s*6024\b/.test(JSON.stringify(err ?? null));

/** The child operation of a transaction that ended says what the finalized
 * chain says: its own record was read at `confirmed`, and a block shown
 * there may have been dropped since (a receipt of it would be counted). */
async function align(c: IsolatedContext, tx: IsolatedTx) {
  if (!tx.signature || tx.result === "unsent" || !tx.result) return;
  const record = await c.d.get("operation", tx.operationId, c.op.wallet);
  const step = record?.steps[0];
  if (!record || step?.signature !== tx.signature) return;
  const before = structuredClone(record);
  const status = tx.result;
  if (step.status !== status) {
    step.status = status;
    record.status = status === "confirmed" ? "completed" : "failed";
    record.verified = status === "confirmed";
  }
  if (status === "failed") step.failureFinalizedAt ??= stamp();
  // A receipt of another block than the final one is read again.
  const stale = (record.events ?? []).filter(
    (event) =>
      event.signature === tx.signature &&
      (status === "expired" ||
        (tx.slot !== undefined && event.slot !== tx.slot)),
  );
  if (stale.length)
    record.events = record.events!.filter((event) => !stale.includes(event));
  if (JSON.stringify(record) !== JSON.stringify(before))
    await c.d.replace("operation", record.id, record.wallet, before, record);
}

/** The live statuses the children's reconciliation would read one by one
 * (the steps it observes: signed, not settled), in one reading through the
 * same helper and endpoint (execution.ts reuses them under its own rules:
 * a null or `processed` only while fresh). No endpoint to match, or a
 * failed reading: undefined, and each child reads its own, as before. */
async function observe(
  connection: IsolatedConnection,
  records: Operation[],
): Promise<CycleObservations | undefined> {
  const endpoint = connection.rpcEndpoint;
  const signatures = [
    ...new Set(
      records.flatMap((record) =>
        record.steps
          .filter(
            (step) =>
              step.signature &&
              !["signed", "confirmed", "failed", "expired"].includes(
                step.status,
              ),
          )
          .map((step) => step.signature!),
      ),
    ),
  ];
  if (!endpoint || !signatures.length) return undefined;
  try {
    // The engine's own connection (isolatedIo: rpc()), as in reconcile.
    const { value } = await signatureStatuses(
      connection as unknown as Connection,
      signatures,
    );
    return {
      endpoint,
      at: Date.now(),
      values: new Map(
        signatures.map((signature, index) => [signature, value[index]]),
      ),
    };
  } catch (error) {
    logSwallowed("sale-isolated-run:observe", error);
    return undefined;
  }
}

/** Reads from the network where every transaction in the air stands and
 * records only what it says. Returns whether anything changed. */
async function settle(c: IsolatedContext) {
  const { op, token, d, io } = c;
  const sale = token.isolated!;
  let changed = false;
  // What the providers answered, for the record only.
  for (const tx of sale.txs) {
    const answered = outcomes.get(tx.operationId);
    if (!answered) continue;
    outcomes.delete(tx.operationId);
    const merged = { ...tx.channels, ...answered };
    if (JSON.stringify(merged) === JSON.stringify(tx.channels)) continue;
    if (tx.kind === "sale" && answered.jupiter && !tx.channels?.jupiter)
      sale.senderFailures =
        answered.jupiter === "accepted" ? 0 : (sale.senderFailures ?? 0) + 1;
    tx.channels = merged;
    changed = true;
  }
  const live = liveTxs(sale);
  if (!live.length) return changed;
  const records: Operation[] = [];
  for (const tx of live) {
    const record = await d.get("operation", tx.operationId, op.wallet);
    const step = record?.steps[0];
    if (!record || !step || (tx.signature && step.signature !== tx.signature))
      throw new IsolatedSalePause(
        "Registro de uma transação da venda isolada ausente ou alterado. Confira o histórico antes de vender de novo.",
      );
    if (step.signature && !tx.signature) {
      tx.signature = step.signature;
      tx.sentAt = step.submittedAt;
      changed = true;
    }
    records.push(record);
  }
  // What each child's own reconciliation would ask the network, asked once
  // for all of them: one status reading per cycle, not one per child.
  const observations = await observe(io.connection(), records);
  const children = new Map<string, Operation>();
  for (const [index, tx] of live.entries()) {
    const record = records[index];
    children.set(
      tx.operationId,
      record.steps[0].signature
        ? await d.reconcile(record, false, observations && { observations })
        : record,
    );
  }
  const ended: IsolatedTx[] = [];
  const end = (
    tx: IsolatedTx,
    result: NonNullable<IsolatedTx["result"]>,
    slot?: number,
    error?: string,
  ) => {
    ended.push(tx);
    tx.result = result;
    tx.resultAt = stamp();
    if (slot !== undefined) tx.slot = slot;
    if (error) tx.error = error.slice(0, 300);
    if (result !== "confirmed" && sale.landed === tx.operationId)
      sale.landed = undefined;
    // A fund the chain dropped after showing it: the account is not there.
    if (
      tx.kind === "fund" &&
      result !== "confirmed" &&
      sale.phase === "selling" &&
      !sale.txs.some(
        (other) =>
          other !== tx && other.kind === "fund" && other.result === "confirmed",
      )
    ) {
      sale.phase = "funding";
      sale.fundedAt = undefined;
      sale.fundedSlot = undefined;
    }
    changed = true;
  };
  const key = `${op.id}:${token.mint}`;
  const now = Date.now();
  /** An attempt ended without saying anything about the price. */
  let stalled = false;
  const signed = live.filter((tx) => tx.signature);
  const shown = signed.some((tx) => {
    const child = children.get(tx.operationId)!;
    return (
      child.status === "completed" ||
      ["confirmed", "failed", "expired"].includes(child.steps[0].status)
    );
  });
  const due =
    shown ||
    !!sale.noVerdictSince ||
    now - (proofAt.get(key) ?? 0) >= PROOF_INTERVAL_MS;
  if (!due) return changed;
  if (proofAt.size > 500) proofAt.clear();
  proofAt.set(key, now);
  const connection = io.connection();
  // The only proof of an expiry. The finalized height is read WITH its
  // slot, before the statuses; a status that is not there counts only
  // when the answer comes from a bank at or after that slot (a node
  // behind has not seen what entered a block since). Anything else is no
  // verdict: asked again.
  const finalized = await connection.getEpochInfo("finalized");
  const height = finalized.blockHeight;
  if (
    !Number.isSafeInteger(finalized.absoluteSlot) ||
    !Number.isSafeInteger(height) ||
    height === undefined ||
    height < 0
  )
    throw new Error(
      "Altura finalizada indisponível para comprovar a expiração.",
    );
  const history = signed.length
    ? await connection.getSignatureStatuses(
        signed.map((tx) => tx.signature!),
        { searchTransactionHistory: true },
      )
    : undefined;
  if (
    history &&
    (!Array.isArray(history.value) ||
      history.value.length !== signed.length ||
      !Number.isSafeInteger(history.context?.slot) ||
      history.context.slot < finalized.absoluteSlot ||
      // Every status shaped as the RPC describes it, from the bank that
      // answered (the central proof's own reading, transaction-rpc.ts).
      history.value.some(
        (status) =>
          status != null && !wellFormedStatus(status, history.context.slot),
      ))
  )
    throw new IsolatedNoVerdict();
  if (c.verdict) c.verdict.statuses = true;
  /** `slot`: where the status itself says the transaction is final (the
   * statuses may come from a bank ahead of the finalized height read
   * before them). */
  const mark = (slot = 0) => {
    sale.provenSlot = Math.max(
      sale.provenSlot ?? 0,
      finalized.absoluteSlot,
      slot,
    );
  };
  // Recorded and never signed (the engine stopped in between, or the
  // vault refused): nothing left the process. Its place is given up only
  // when its blockhash can no longer enter a block.
  for (const tx of live.filter((row) => !row.signature))
    if (height > tx.lastValidBlockHeight) {
      end(tx, "unsent");
      mark();
    }
  const verdicts = signed.map(
    (tx, index) =>
      history!.value[index] ??
      (height > tx.lastValidBlockHeight ? ("expired" as const) : null),
  );
  // An absence proves an expiry only while the provider's history still
  // reaches the transaction's build (the central proof, transaction-rpc's
  // assertHistoryCovers), and never against its child's own reconciliation
  // saying it cannot (EXPIRY_UNPROVEN). Unproven, or the reach not read: no
  // verdict, asked again at the next proof; never "expired".
  const absent = signed.flatMap((_, index) =>
    verdicts[index] === "expired" ? [index] : [],
  );
  const stepOf = (index: number) =>
    children.get(signed[index].operationId)!.steps[0];
  const unprovable = new Set(
    absent.filter((index) => stepOf(index).error === EXPIRY_UNPROVEN),
  );
  const covered = absent.filter((index) => !unprovable.has(index));
  if (covered.length)
    try {
      await assertHistoryCovers(connection, covered.map(stepOf));
    } catch (error) {
      logSwallowed("sale-isolated-run:settle#1", error);
      for (const index of covered) {
        verdicts[index] = null;
        if (error instanceof ExpiryUnproven) unprovable.add(index);
      }
    }
  for (const index of unprovable) verdicts[index] = null;
  if (unproven.size > 500) unproven.clear();
  for (const [index, tx] of signed.entries())
    if (unprovable.has(index)) unproven.add(tx.operationId);
    else unproven.delete(tx.operationId);
  for (const [index, tx] of signed.entries()) {
    const verdict = verdicts[index];
    if (!verdict) continue; // it may still enter a block
    if (verdict === "expired") {
      end(tx, "expired");
      mark();
      if (tx.kind === "sale") {
        sale.salesExpired = (sale.salesExpired ?? 0) + 1;
        token.lastRefusal = "Swap assinado expirou sem entrar em um bloco.";
        stalled = true;
        // Accepted for sending and never seen in a block: counted in a row
        // (also with others still in the air), until anything enters one.
        sale.expiredSales = (sale.expiredSales ?? 0) + 1;
        token.stalledSince ??= stamp();
      }
      if (tx.kind === "close")
        sale.closeFailures = (sale.closeFailures ?? 0) + 1;
      continue;
    }
    if (verdict.err) {
      if (verdict.confirmationStatus !== "finalized") continue;
      mark(verdict.slot);
      if (tx.kind === "sale") sale.salesFailed = (sale.salesFailed ?? 0) + 1;
      if (tx.kind !== "sale") {
        end(tx, "failed", verdict.slot, JSON.stringify(verdict.err));
        if (tx.kind === "close")
          sale.closeFailures = (sale.closeFailures ?? 0) + 1;
        continue;
      }
      // It entered a block: the channel delivers.
      sale.expiredSales = 0;
      if (emptiedFirst(verdict.err)) {
        end(
          tx,
          "failed",
          verdict.slot,
          "A conta temporária já estava vazia quando esta tentativa entrou (6024): outra vendeu antes.",
        );
        continue;
      }
      const signature = tx.signature!;
      const logs = await Promise.resolve()
        .then(() =>
          connection.getTransaction?.(signature, {
            commitment: "finalized",
            maxSupportedTransactionVersion: 1,
          }),
        )
        .then((found) => found?.meta?.logMessages)
        .catch(
          (error) => (logSwallowed("sale-isolated-run:settle#2", error), null),
        );
      const reason = `Swap recusado na rede no degrau de ${(tx.slippageBps ?? 0) / 100}% de slippage: ${simulationRefusal(verdict.err, logs)}`;
      end(tx, "failed", verdict.slot, reason);
      if (learn(token, tx, reason)) sale.chainFailures = 0;
      else {
        stalled = true;
        // Paid a fee to fail for a reason no wider slippage fixes.
        if (classifySaleFailure(reason) !== "doubtful")
          sale.chainFailures = (sale.chainFailures ?? 0) + 1;
      }
      continue;
    }
    // In a block without error.
    if (tx.kind === "sale" && !sale.landed) {
      sale.landed = tx.operationId;
      sale.expiredSales = 0;
      sale.chainFailures = 0;
      changed = true;
    }
    if (tx.kind === "close" && verdict.confirmationStatus === "finalized")
      sale.closeFailures = 0;
    // At `confirmed`: the reads and simulations that follow ask for that
    // bank or a later one.
    if (
      tx.kind === "fund" &&
      sale.phase === "funding" &&
      verdict.confirmationStatus !== "processed"
    ) {
      sale.phase = "selling";
      sale.fundedAt = stamp();
      sale.fundedSlot = verdict.slot;
      sale.failures = 0;
      changed = true;
    }
    if (verdict.confirmationStatus === "finalized") {
      end(tx, "confirmed", verdict.slot);
      mark(verdict.slot);
    }
  }
  if (sale.landed && !sale.txs.some((tx) => tx.operationId === sale.landed))
    sale.landed = undefined;
  for (const tx of ended) await align(c, tx);
  // With nothing left in the air and nothing sold, the sale is idle again;
  // its patience for failures that are not the market counts from here.
  if (changed && !liveTxs(sale, "sale").length && !sale.landed) {
    token.idleSince = stamp();
    if (stalled) token.stalledSince ??= token.idleSince;
  }
  return changed;
}

/** May a transaction of this kind leave the process now (its first send, or
 * the same bytes again)? Asked right before every broadcast, after the key
 * was used: the operation may have been stopped meanwhile. Closing the
 * account (and giving its tokens back) always may. Funding and selling only
 * while the operation, read again now, runs: not cancelled, stopped or
 * paused, the token neither paused, done nor being handed back, the switch
 * on, and its hold and rule allowing a broadcast. Any doubt is a no. A no
 * forgets nothing: what was already sent is still followed until the
 * network says where it stands. */
async function mayBroadcast(c: IsolatedContext, kind: IsolatedTx["kind"]) {
  if (kind === "close") return true;
  const sale = c.token.isolated;
  if (c.mode !== "sale" || !sale || sale.leaving || !c.io.config().on)
    return false;
  try {
    const latest = await c.d.get("operation", c.op.id, c.op.wallet);
    const row = latest?.zapOut?.tokens.find(
      (other) =>
        other.mint === c.token.mint && other.isolated?.account === sale.account,
    );
    return (
      !!latest &&
      !latest.cancelledAt &&
      latest.recovery?.state === "running" &&
      !!row?.isolated &&
      !row.paused &&
      !row.completed &&
      !row.isolated.leaving &&
      row.isolated.phase !== "closed" &&
      (await c.allowed())
    );
  } catch (error) {
    logSwallowed("sale-isolated-run:mayBroadcast", error);
    return false;
  }
}

/** The same signed bytes of what is still in the air, through our own node
 * (the network drops a duplicate). Never a sale once one is in a block, nor
 * anything but the closing once the operation stopped (mayBroadcast). */
async function resend(c: IsolatedContext) {
  const { op, token, d, io } = c;
  const sale = token.isolated!;
  const now = Date.now();
  let height: number | undefined;
  for (const tx of liveTxs(sale)) {
    if (!tx.signature || (tx.kind === "sale" && sale.landed)) continue;
    const last = resentAt.get(tx.operationId) ?? Date.parse(tx.sentAt ?? "");
    if (Number.isFinite(last) && now - last < RESEND_INTERVAL_MS) continue;
    const record = await d.get("operation", tx.operationId, op.wallet);
    const step = record?.steps[0];
    // Only what no node has shown in a block yet.
    if (
      step?.signature !== tx.signature ||
      !["submitted", "unknown"].includes(step.status)
    )
      continue;
    // The finality cushion is only for proving expiry. One height read per
    // resend cycle, even when multiple attempts are under observation.
    height ??= await io
      .connection()
      .getBlockHeight("confirmed")
      .catch(() => 0);
    if (!Number.isSafeInteger(height) || height <= 0) return;
    const cutoff = sendUntil(step);
    if (!Number.isSafeInteger(cutoff) || height > cutoff) continue;
    if (!(await mayBroadcast(c, tx.kind))) continue;
    if (resentAt.size > 500) resentAt.clear();
    resentAt.set(tx.operationId, now);
    deliver(io, tx.operationId, "rpc", step.transaction, tx.signature);
  }
}

type Step = { op: Operation; stop?: boolean } | undefined;

/** Records the transaction (child operation, then the token's list), and
 * only then signs it, records the signature, and sends it. */
async function signAndSend(
  c: IsolatedContext,
  before: Operation,
  spec: {
    kind: IsolatedTx["kind"];
    sequence: number;
    encoded: string;
    blockhash: string;
    lastValidBlockHeight: number;
    feeLamports: number;
    slot: number;
    unitsConsumed?: number;
    label: string;
    summary: string;
    input: OperationInput;
    details: Record<string, unknown>;
    entry: Partial<IsolatedTx>;
    quoteMs?: number;
    /** Send identical bytes by Jupiter RPC as well as our own node. */
    viaJupiter: boolean;
  },
): Promise<Step> {
  const { op, token, d, io, grant } = c;
  const sale = token.isolated!;
  const id = childId(op, token, spec.sequence);
  const child: Operation = {
    id,
    wallet: op.wallet,
    network: op.network,
    input: spec.input,
    metrics: {
      schemaVersion: 1,
      engineVersion: SWAP_ENGINE_VERSION,
      ...(spec.quoteMs !== undefined ? { quoteMs: spec.quoteMs } : {}),
    },
    status: "review",
    summary: spec.summary,
    createdAt: stamp(),
    expiresAt: new Date(Date.now() + 45_000).toISOString(),
    details: {
      ...spec.details,
      zapParentId: op.id,
      // Marks it as the isolated sale's own: no other path sends it.
      isolatedSale: spec.kind,
      isolatedAccount: sale.account,
    },
    ...(spec.viaJupiter
      ? {
          delivery: {
            transport: "jupiter" as const,
            jupiterSubmission: "rpc-v2" as const,
            tipLamports: 0,
          },
        }
      : {}),
    steps: [
      {
        index: 0,
        label: spec.label,
        buildContextSlot: spec.slot,
        transaction: spec.encoded,
        blockhash: spec.blockhash,
        lastValidBlockHeight: spec.lastValidBlockHeight,
        sendUntilBlockHeight: spec.lastValidBlockHeight - EXPIRY_HEIGHT_MARGIN,
        status: "ready",
        simulation: "passed",
        feeLamports: spec.feeLamports,
        metrics: {
          provider: spec.viaJupiter ? "jupiter" : "rpc",
          bytes: Buffer.from(spec.encoded, "base64").length,
          unitsConsumed: spec.unitsConsumed,
          simulationSlot: spec.slot,
        },
        balanceChanges: [],
      },
    ],
  };
  const reader = io.connection();
  // A lagging finalized bank can return an already expired hash while
  // confirmed is current. Keep tracking prior signatures and try a fresh
  // plan next cycle, without creating a child or counting a failed close.
  const reading = await readSigningHeight(reader, child, child.steps)
    .then((height) => {
      checkSigningWindow(reader, child, child.steps, "vault", height);
      return height;
    })
    .catch((error: unknown) => {
      if (isContextLag(error)) throw new IsolatedNoVerdict();
      throw error;
    });
  const unsignedChild = structuredClone(child);
  await io.put(child);
  const entry: IsolatedTx = {
    operationId: id,
    kind: spec.kind,
    sequence: spec.sequence,
    lastValidBlockHeight: spec.lastValidBlockHeight,
    preparedAt: stamp(),
    ...spec.entry,
  };
  sale.txs.push(entry);
  // Counted apart from the list, which keeps only the latest ones.
  if (spec.kind === "sale") sale.salesSent = (sale.salesSent ?? 0) + 1;
  trimIsolatedTxs(sale);
  const saved = await c.save(before);
  if (saved !== op) return { op: saved, stop: true };
  // On record. Still wanted, right before the key is touched?
  const latest = await d.get("operation", op.id, op.wallet);
  // Closing the account (and giving its tokens back) is always wanted;
  // funding and selling only while the operation runs and may broadcast.
  const stopped =
    !latest ||
    (spec.kind !== "close" &&
      ((c.mode === "sale" &&
        (!!latest.cancelledAt || latest.recovery?.state !== "running")) ||
        !(await c.allowed()) ||
        !(await c.stands())));
  let signed: string | undefined;
  let refused = stopped ? "A operação deixou de estar em execução." : undefined;
  if (!stopped)
    try {
      checkSigningWindow(reader, child, child.steps, "vault", reading);
      d.assert(grant, op.wallet);
      [signed] = await d.sign(grant, op.wallet, [spec.encoded], {
        swap: spec.kind === "sale",
      });
      // Reuse the pre-sign reading with the elapsed-time margin. This
      // avoids a second sequential RPC while the market is moving.
      checkSigningWindow(reader, child, child.steps, "signed", reading);
    } catch (error) {
      signed = undefined;
      refused = message(error, "A assinatura foi recusada.");
    }
  // Signed, and not a byte has left: still wanted now (the operation may
  // have been stopped while the vault signed)? If not, the signed bytes are
  // dropped here, neither recorded nor sent, so they can never enter a
  // block: the place is freed as if the vault had refused.
  if (signed && !(await mayBroadcast(c, spec.kind))) {
    signed = undefined;
    refused =
      "A operação deixou de estar em execução durante a assinatura: nada foi enviado.";
  }
  if (!signed) {
    // Nothing was signed (or what was signed was dropped above, unsent), so
    // nothing can enter a block: its place is free.
    const unsigned = structuredClone(op);
    entry.result = "unsent";
    if (spec.kind === "sale") sale.salesSent = (sale.salesSent ?? 1) - 1;
    entry.resultAt = stamp();
    entry.error = refused?.slice(0, 300);
    return { op: await c.save(unsigned), stop: true };
  }
  const { signature } = io.validate(spec.encoded, signed, op.wallet);
  const sentAt = stamp();
  child.steps[0] = {
    ...child.steps[0],
    signature,
    transaction: signed,
    status: "submitted",
    submittedAt: sentAt,
    lastBroadcastAt: sentAt,
    broadcastAttempts: 1,
  };
  child.status = "executing";
  child.metrics = { ...child.metrics, startedAt: sentAt };
  // The signature is on record before a byte leaves. A lost write here
  // means another actor changed the record: nothing is sent.
  if (!(await d.replace("operation", id, op.wallet, unsignedChild, child)))
    return { op, stop: true };
  d.assert(grant, op.wallet);
  // Asked again right before the bytes leave (the record above took a
  // write). A no now sends nothing; the signature stays on record and is
  // followed like any other, and only the resend may send it, under the
  // same question.
  if (!(await mayBroadcast(c, spec.kind))) return { op, stop: true };
  try {
    io.watch?.(signature, op.id);
  } catch {
    /* a wake-up is a convenience */
  }
  resentAt.set(id, Date.now());
  if (spec.viaJupiter) deliver(io, id, "jupiter", signed, signature, spec.slot);
  deliver(io, id, "rpc", signed, signature);
  return { op, stop: true };
}

function nextSequence(token: ZapToken) {
  token.attemptSequence =
    Math.max(token.attemptSequence || 0, token.attempts) + 1;
  return token.attemptSequence;
}
const lifecycleInput = (op: Operation, token: ZapToken): OperationInput => ({
  action: "swap",
  inputMint: token.mint,
  outputMint: SOL,
  swapAmount: token.amount,
  slippageBps: op.input.slippageBps,
  priorityFeeLamports: op.input.priorityFeeLamports,
});

/** Builds, checks, simulates and sends a transaction of our own
 * instructions (the account's creation or its closing). */
async function lifecycle(
  c: IsolatedContext,
  before: Operation,
  kind: "fund" | "close",
  instructions: TransactionInstruction[],
  options: {
    amount: bigint;
    viaJupiter: boolean;
    summary: string;
    /** The bank the accounts it was built for were read from. */
    readSlot?: number;
  },
): Promise<Step> {
  const { op, token, io } = c;
  const sale = token.isolated!;
  const connection = io.connection();
  // The newest FINALIZED blockhash: valid on every fork, and its expiry
  // (the only thing that ever frees a second try) comes as early as a
  // blockhash allows. The height it lapses at is a fact of the blockhash.
  const block = await connection.getLatestBlockhash("finalized");
  const { tx, encoded } = compileIsolated(
    instructions,
    op.wallet,
    block.blockhash,
  );
  // Exactly the instructions of this step. No tip instruction is allowed.
  // Checked against what the operation itself says, not against the
  // record the instructions were built from: the account derived again
  // from operation and mint, and, for the creation, the amount of the
  // withdrawal's receipts.
  const derived = await isolatedAddress(op.wallet, op.id, token.mint);
  try {
    assertLifecycleTransaction(encoded, {
      kind,
      wallet: op.wallet,
      mint: token.mint,
      decimals: token.decimals,
      account: derived.account.toBase58(),
      seed: derived.seed,
      amount: kind === "fund" ? atomic(token) : options.amount,
      rentLamports: sale.rentLamports,
      maxPriorityLamports: op.input.priorityFeeLamports,
      tipLamports: 0,
    });
  } catch (error) {
    if (!(error instanceof UnauthorizedBuildError)) throw error;
    // Never signed. A creation that is not the one authorized: the
    // ordinary path sells. A closing: the record does not describe this
    // operation's account, and that is the owner's to look at.
    if (kind === "close")
      throw new IsolatedSalePause(
        "O registro da conta temporária não corresponde a esta operação: nada foi assinado. Confira o histórico.",
      );
    token.lastRefusal = error.message;
    leaveFor(sale, "legacy", error.message);
    return { op: await c.save(before), stop: true };
  }
  // Never from a bank older than the reading it was built from: a node
  // behind would refuse it for a state already gone. No verdict then.
  const minContextSlot =
    Math.max(sale.fundedSlot ?? 0, options.readSlot ?? 0) || undefined;
  const simulated = await connection
    .simulateTransaction(tx, {
      sigVerify: false,
      commitment: "confirmed",
      ...(minContextSlot ? { minContextSlot } : {}),
    })
    .catch((error: unknown) => {
      if (isContextLag(error)) throw new IsolatedNoVerdict();
      throw error;
    });
  if (
    !Number.isSafeInteger(simulated?.context?.slot) ||
    simulated.context.slot < (minContextSlot ?? 1) ||
    simulated.value.err === undefined
  )
    throw new IsolatedNoVerdict();
  if (simulated.value.err) {
    // Refused before any signature: the state it was built for is gone (a
    // sale emptied the account first, the balance changed).
    const reason = `${kind === "fund" ? "Criação" : "Fechamento"} da conta temporária recusado na simulação: ${simulationRefusal(simulated.value.err, simulated.value.logs)}`;
    token.lastRefusal = reason.slice(0, 300);
    if (kind === "close") {
      // Read again on the next cycle, and counted as a closing that did
      // not confirm: one refused every time (a frozen account, no SOL for
      // the fee) reaches the owner's notice and the slow pace like one
      // that never enters a block. Counted once per bank, and no more
      // often than an expiry could be proven.
      const counted = Date.parse(sale.closeRefusedAt ?? "");
      if (
        simulated.context.slot > (sale.closeRefusedSlot ?? -1) &&
        !(Date.now() - counted < SALE_ISOLATED_CLOSE_REFUSAL_MS)
      ) {
        sale.closeFailures = (sale.closeFailures ?? 0) + 1;
        sale.closeRefusedAt = stamp();
        sale.closeRefusedSlot = simulated.context.slot;
      }
      return { op: await c.save(before), stop: true };
    }
    // Nothing was signed and nothing was moved: the ordinary path sells.
    leaveFor(sale, "legacy", reason);
    return { op: await c.save(before), stop: true };
  }
  return signAndSend(c, before, {
    kind,
    sequence: nextSequence(token),
    encoded,
    blockhash: block.blockhash,
    // The margin is for the node: between the finalized height and the
    // statuses read after it, a transaction may enter a block the first
    // reading did not cover. Later is safe: it only delays a proof.
    lastValidBlockHeight: block.lastValidBlockHeight + EXPIRY_HEIGHT_MARGIN,
    feeLamports: localTransactionFee(tx.message) ?? 5000,
    slot: simulated.context.slot,
    unitsConsumed: simulated.value.unitsConsumed,
    label:
      kind === "fund" ? "Conta temporária da venda" : "Fechar conta temporária",
    summary: options.summary,
    input: lifecycleInput(op, token),
    details: { inputMint: token.mint, outputMint: SOL },
    entry:
      kind === "close" && options.amount > 0n
        ? { returnsAtomic: options.amount.toString() }
        : {},
    viaJupiter: options.viaJupiter,
  });
}

function leaveFor(
  sale: IsolatedSale,
  to: NonNullable<IsolatedSale["leaving"]>["to"],
  reason: string,
) {
  // The first reason stands; a pause is never downgraded.
  if (sale.leaving && (sale.leaving.to === "pause" || to !== "pause")) return;
  sale.leaving = { to, reason: reason.slice(0, 600), at: stamp() };
}

/** Starts the isolated sale of a token, or says why it sells by the
 * ordinary path. Nothing is signed here. */
export async function startIsolated(
  c: IsolatedContext,
  estimateSol: number | undefined,
): Promise<Step> {
  const { op, token, io } = c;
  const config = io.config();
  if (
    !config.on ||
    token.isolated ||
    token.isolatedOff ||
    token.operationId ||
    token.completed ||
    token.paused ||
    !token.ladder?.length
  )
    return undefined;
  const before = structuredClone(op);
  const off = async (reason: string): Promise<Step> => {
    token.isolatedOff = reason.slice(0, 300);
    return { op: await c.save(before) };
  };
  const unavailable = io.unavailable();
  if (unavailable) return off(unavailable);
  // Respect the configured eligibility floor independently of transport.
  if (estimateSol === undefined || !(estimateSol >= config.minSol))
    return off(
      estimateSol === undefined
        ? "Venda isolada não usada: sem estimativa do valor do token."
        : `Venda isolada não usada. Valor estimado abaixo de ${config.minSol} SOL.`,
    );
  const amount = atomic(token);
  const { seed, account } = await isolatedAddress(op.wallet, op.id, token.mint);
  token.isolated = {
    account: account.toBase58(),
    seed,
    amountAtomic: amount.toString(),
    rentLamports: 0,
    phase: "funding",
    startedAt: stamp(),
    txs: [],
  };
  let state: Awaited<ReturnType<typeof readAccounts>>;
  let rent: number;
  try {
    state = await readAccounts(c, "confirmed");
    rent = await accountRent(io.connection(), ACCOUNT_SIZE);
  } catch (error) {
    logSwallowed("sale-isolated-run:startIsolated", error);
    // Not a verdict: asked again on the next cycle.
    token.isolated = undefined;
    return undefined;
  }
  token.isolated.rentLamports = rent;
  // Only an SPL Token mint held in the wallet's own account, in at least
  // the amount of the receipts. Token-2022 (its account lives under
  // another program), a missing account or a smaller balance: the ordinary
  // path, which handles each as it always did.
  if (state.isolated !== undefined) {
    // The account of this operation and mint is already on chain with no
    // record of it here: it is taken on only to be emptied back and closed
    // (whatever was signed for it and this closing exclude each other).
    token.isolated.phase = "selling";
    leaveFor(
      token.isolated,
      "legacy",
      "Conta temporária desta venda encontrada na rede sem registro: tokens devolvidos à conta normal.",
    );
    const adopted = await c.save(before);
    if (adopted === op) noteIsolatedOpen(op.wallet, op.id);
    return { op: adopted };
  }
  const refusal =
    state.ordinary === undefined || state.ordinary === null
      ? "Venda isolada não usada: o token não está numa conta SPL Token comum da carteira (Token-2022 não é vendido por este caminho)."
      : state.ordinary < amount
        ? "Venda isolada não usada: a carteira tem menos do token do que os recibos da retirada."
        : !Number.isSafeInteger(rent) || rent <= 0
          ? "Venda isolada não usada: aluguel da conta temporária indisponível."
          : undefined;
  if (refusal) {
    token.isolated = undefined;
    return off(refusal);
  }
  // Known to the service only once it is on record.
  const saved = await c.save(before);
  if (saved === op) noteIsolatedOpen(op.wallet, op.id);
  return { op: saved };
}

async function fund(c: IsolatedContext, before: Operation): Promise<Step> {
  const { op, token } = c;
  const sale = token.isolated!;
  if (liveTxs(sale, "fund").length) return undefined;
  // One creation per operation and token, ever: a second one could create
  // the account again after it was sold and closed, and move in tokens
  // that are not this withdrawal's. The first one not entering a block
  // (proven: expired, or failed and final) hands the sale to the ordinary
  // path at once.
  if (sale.txs.some((tx) => tx.kind === "fund")) {
    leaveFor(
      sale,
      "legacy",
      "A criação da conta temporária não entrou em um bloco: a venda segue pelo caminho comum.",
    );
    return { op: await c.save(before) };
  }
  if (!(await c.allowed())) {
    // Not allowed to broadcast (a hold, the rule, limits not approved):
    // the ordinary path says so the way it always did. Nothing was moved.
    leaveFor(
      sale,
      "legacy",
      "O envio desta saída não está liberado agora: a venda segue pelo caminho comum.",
    );
    return { op: await c.save(before) };
  }
  if (!(await c.stands())) return undefined;
  const state = await readAccounts(c, "confirmed");
  // Already there: a fund the statuses do not show yet. Wait for them.
  if (state.isolated !== undefined) return undefined;
  const amount = BigInt(sale.amountAtomic);
  if (
    state.ordinary === undefined ||
    state.ordinary === null ||
    state.ordinary < amount
  ) {
    leaveFor(
      sale,
      "legacy",
      "A carteira tem menos do token do que os recibos da retirada.",
    );
    return { op: await c.save(before) };
  }
  return lifecycle(
    c,
    before,
    "fund",
    fundInstructions({
      wallet: op.wallet,
      mint: token.mint,
      decimals: token.decimals,
      account: sale.account,
      seed: sale.seed,
      amount,
      rentLamports: sale.rentLamports,
      priorityFeeLamports: op.input.priorityFeeLamports,
      tip: false,
    }),
    {
      amount,
      viaJupiter: true,
      summary: `Venda isolada: conta temporária criada com ${token.amount} do token.`,
    },
  );
}

/** Closes the account when it is there and no closing is in the air.
 * `returns`: move back what it holds first. */
async function close(
  c: IsolatedContext,
  before: Operation,
  held: bigint,
  /** The bank `held` was read from. */
  readSlot: number,
): Promise<Step> {
  const { op, token, io } = c;
  const sale = token.isolated!;
  const failures = sale.closeFailures ?? 0;
  if (failures >= SALE_ISOLATED_CLOSE_FAILURES) {
    // The closing keeps failing to enter a block: the owner is told once,
    // and it goes on at a slow pace (never given up: the tokens are his).
    if (!sale.stuckNoticeAt) {
      sale.stuckNoticeAt = stamp();
      const saved = await c.save(before);
      if (saved === op)
        try {
          await io.stuck?.(op, token);
        } catch (error) {
          logSwallowed("sale-isolated-run:close", error);
          /* a notice never affects the closing */
        }
      return { op: saved, stop: true };
    }
    // The last closing sent, or refused in its simulation (none signed).
    const last = Math.max(
      ...[
        ...sale.txs
          .filter((tx) => tx.kind === "close")
          .map((tx) => Date.parse(tx.resultAt ?? tx.preparedAt)),
        Date.parse(sale.closeRefusedAt ?? ""),
      ].filter((at) => Number.isFinite(at)),
    );
    if (Date.now() - last < SALE_ISOLATED_CLOSE_RETRY_MS) return undefined;
  }
  // A return that did not enter a block by our own node alone is tried
  // again by Jupiter as well. Neither channel needs a transfer.
  const viaJupiter = held > 0n && failures > 0;
  return lifecycle(
    c,
    before,
    "close",
    closeInstructions({
      wallet: op.wallet,
      mint: token.mint,
      decimals: token.decimals,
      account: sale.account,
      returns: held,
      priorityFeeLamports: op.input.priorityFeeLamports,
      tip: false,
    }),
    {
      amount: held,
      viaJupiter,
      summary:
        held > 0n
          ? "Venda isolada: tokens devolvidos à conta normal e conta temporária fechada."
          : "Venda isolada: conta temporária fechada.",
      readSlot,
    },
  );
}

/** A sale is in a block: close the account, and call the token sold only
 * with everything final. */
async function afterSale(c: IsolatedContext, before: Operation): Promise<Step> {
  const { op, token, d, io } = c;
  const sale = token.isolated!;
  const winners = sale.txs.filter(
    (tx) => tx.kind === "sale" && tx.result === "confirmed",
  );
  const state = await readAccounts(c, "confirmed");
  if (state.isolated === null)
    throw new IsolatedSalePause(
      "A conta temporária da venda não é mais uma conta deste token da carteira. Confira o histórico.",
    );
  if (state.isolated !== undefined) {
    if (liveTxs(sale, "close").length) return undefined;
    // Empty: close it now (a close alone only succeeds on an empty
    // account). Not empty with the sale final: what is left did not come
    // from this withdrawal's sale; it goes back to the wallet's account.
    if (state.isolated === 0n || winners.length)
      return close(c, before, state.isolated, state.slot);
    return undefined;
  }
  // Sold only with the sale finalized, nothing else of this account able
  // to enter a block, and the account gone on the finalized chain.
  if (!winners.length || liveTxs(sale).length) return undefined;
  const final = await readAccounts(c, "finalized");
  if (final.isolated !== undefined) return undefined;
  const winner = winners[0];
  const record = await d.get("operation", winner.operationId, op.wallet);
  if (!record)
    throw new IsolatedSalePause(
      "Registro da venda confirmada ausente. Confira o histórico.",
    );
  const sold = await d.reconcile(record, false);
  const receipt = sold.events?.find(
    (event) => event.signature === winner.signature,
  );
  if (receipt && receipt.slot !== winner.slot) {
    // Read from a block the chain dropped: read again from the final one.
    const stale = structuredClone(sold);
    sold.events = sold.events!.filter((event) => event !== receipt);
    await d.replace("operation", sold.id, sold.wallet, stale, sold);
    return undefined;
  }
  if (
    !receipt?.receiptVerified ||
    sold.status !== "completed" ||
    !sold.verified
  )
    return undefined;
  token.operationId = winner.operationId;
  token.step = winner.rung;
  token.slippageBps = winner.slippageBps;
  token.maxPriceImpactBps = winner.maxPriceImpactBps;
  token.impactUnlimited = winner.impactUnlimited;
  token.completed = true;
  sale.phase = "closed";
  sale.closedAt = stamp();
  sale.landed = undefined;
  sale.leaving = undefined;
  if (winners.length > 1)
    sale.doubleSale = winners.map((tx) => tx.signature!).filter(Boolean);
  const paid = saleShortfall(sold);
  if (paid) Object.assign(token, paid);
  const saved = await c.save(before);
  if (saved === op) {
    try {
      await c.sold?.(sold);
    } catch (error) {
      logSwallowed("sale-isolated-run:afterSale#1", error);
      /* monitoring never affects the sale */
    }
    try {
      await io.ended?.(op, token);
    } catch (error) {
      logSwallowed("sale-isolated-run:afterSale#2", error);
      /* a record never affects the sale */
    }
  }
  return { op: saved, stop: true };
}

/** The tokens go back to the wallet's own account and the temporary one is
 * closed. Whoever takes the token next (the ordinary path, the owner)
 * waits for the account to be gone on the finalized chain. */
async function leave(c: IsolatedContext, before: Operation): Promise<Step> {
  const { op, token, io } = c;
  const sale = token.isolated!;
  const state = await readAccounts(c, "confirmed");
  if (state.isolated === null)
    throw new IsolatedSalePause(
      "A conta temporária da venda não é mais uma conta deste token da carteira. Confira o histórico.",
    );
  if (state.isolated !== undefined) {
    if (liveTxs(sale, "close").length) return undefined;
    if (state.isolated === 0n && BigInt(sale.amountAtomic) > 0n) {
      // Funded and now empty, with no sale on record as entering a block:
      // one in the air is selling right now (the statuses say so next),
      // or one given up as expired sold after all. The tokens did not come
      // back, so this is never "handed to the ordinary path". One whose
      // blockhash lapsed and whose absence the provider cannot prove is not
      // in the air: it is no reason to wait in silence.
      const selling = liveTxs(sale, "sale");
      if (selling.some((tx) => !unproven.has(tx.operationId))) return undefined;
      throw new IsolatedSalePause(
        selling.length
          ? `A conta temporária da venda (${sale.account}) está vazia sem nenhuma venda registrada como concluída, e o RPC não comprova se as tentativas enviadas entraram em um bloco (o histórico dele não cobre o envio): uma delas pode ter vendido. Nenhuma nova venda será enviada. Use um RPC com histórico completo e confira o histórico da carteira e o saldo em SOL antes de retomar.`
          : `A conta temporária da venda (${sale.account}) está vazia sem nenhuma venda registrada como concluída: uma tentativa dada como expirada pode ter vendido. Nenhuma nova venda será enviada. Confira o histórico da carteira e o saldo em SOL antes de retomar.`,
      );
    }
    // A sale still in the air and this transaction exclude each other on
    // chain: whichever enters a block first, the other fails there.
    return close(c, before, state.isolated, state.slot);
  }
  // Not there. It is gone for good only when no creation can still enter a
  // block and the finalized chain does not show it either.
  if (liveTxs(sale, "fund").length || liveTxs(sale, "close").length)
    return undefined;
  const final = await readAccounts(c, "finalized");
  if (final.isolated !== undefined) return undefined;
  const { to, reason } = sale.leaving!;
  sale.phase = "closed";
  sale.closedAt = stamp();
  token.idleSince = stamp();
  if (to === "pause") {
    token.paused = true;
    token.pauseReason = reason;
  } else token.isolatedOff = reason.slice(0, 300);
  const saved = await c.save(before);
  if (saved === op)
    try {
      await io.ended?.(op, token);
    } catch (error) {
      logSwallowed("sale-isolated-run:leave", error);
      /* a record never affects the sale */
    }
  return { op: saved, stop: true };
}

/** One attempt: its own quote for the whole account, the source replaced,
 * the guard, the simulation as proof, the record, and only then the key. */
async function attempt(c: IsolatedContext, before: Operation): Promise<Step> {
  const { op, token, io } = c;
  const sale = token.isolated!;
  const config = io.config();
  const live = liveTxs(sale, "sale");
  if (live.length >= config.maxInFlight) return undefined;
  const now = Date.now();
  const rung = parallelRung(token.ladder!, token.rung || 0, live);
  const { step, pace } = c.clock(token, now, rung);
  if (pace.exhausted) {
    // Its patience ends only with nothing in the air.
    if (live.length) return undefined;
    leaveFor(
      sale,
      "pause",
      (pace.reason === "stalled"
        ? `Venda não concluída: 11 minutos sem conseguir uma cotação ou um envio utilizável (parou no degrau de ${step.slippageBps / 100}% de slippage).`
        : `Venda não concluída após todos os degraus de slippage (até ${step.slippageBps / 100}%).`) +
        ` Tokens preservados na carteira.${token.lastRefusal ? ` Último motivo: ${token.lastRefusal}` : ""}`,
    );
    return { op: await c.save(before) };
  }
  if (
    (sale.failures ?? 0) >= SALE_ISOLATED_PROVIDER_FAILURES ||
    (sale.senderFailures ?? 0) >= SALE_ISOLATED_PROVIDER_FAILURES
  ) {
    leaveFor(
      sale,
      "legacy",
      (sale.senderFailures ?? 0) >= SALE_ISOLATED_PROVIDER_FAILURES
        ? "O envio pelo RPC da Jupiter falhou repetidamente. A venda segue pelo caminho comum."
        : `A venda isolada não conseguiu montar uma tentativa: a venda segue pelo caminho comum. ${token.lastRefusal ?? ""}`,
    );
    return { op: await c.save(before) };
  }
  if ((sale.chainFailures ?? 0) >= SALE_ISOLATED_CHAIN_FAILURES) {
    leaveFor(
      sale,
      "legacy",
      `${sale.chainFailures} vendas seguidas entraram em um bloco e falharam por um motivo que não é o preço: a venda segue pelo caminho comum. ${token.lastRefusal ?? ""}`,
    );
    return { op: await c.save(before) };
  }
  if ((sale.expiredSales ?? 0) >= SALE_ISOLATED_EXPIRED_SALES) {
    leaveFor(
      sale,
      "legacy",
      `${sale.expiredSales} vendas seguidas foram aceitas para envio e expiraram sem entrar em um bloco: a venda segue pelo caminho comum (outro canal de envio).`,
    );
    return { op: await c.save(before) };
  }
  if (pace.wait > 0) return undefined;
  // One request to Jupiter per interval for the whole wallet: several
  // tokens leaving together share the account's quota.
  const lastOfWallet = walletAttemptAt.get(op.wallet);
  if (
    lastOfWallet !== undefined &&
    now >= lastOfWallet &&
    now - lastOfWallet < config.intervalMs
  )
    return undefined;
  if (!(await c.allowed())) {
    // Something stopped this exit from broadcasting: with nothing in the
    // air the tokens go back, and the ordinary path deals with it.
    if (live.length) return undefined;
    leaveFor(
      sale,
      "legacy",
      "O envio desta saída não está liberado agora: os tokens voltaram para a conta normal da carteira.",
    );
    return { op: await c.save(before) };
  }
  if (!(await c.stands())) return undefined;
  // The place in the sequence and the pace are durable before anything is
  // asked of Jupiter.
  const sequence = nextSequence(token);
  token.attempts++;
  token.lastAttemptAt = new Date(now).toISOString();
  token.idleSince = undefined;
  if (step.last) token.lastStepSince ??= token.lastAttemptAt;
  if ((await c.save(before)) !== op) return { op, stop: true };
  if (walletAttemptAt.size > 200) walletAttemptAt.clear();
  walletAttemptAt.set(op.wallet, now);
  before = structuredClone(op);
  /** This attempt produced nothing. Only a refusal by the market moves the
   * proven step; the rest counts towards giving the sale back. */
  const failed = async (reason: string, market: boolean): Promise<Step> => {
    token.lastRefusal = reason.slice(0, 300);
    if (market) {
      if (rung >= (token.rung || 0))
        token.rung = Math.min(rung + 1, token.ladder!.length);
      token.doubts = 0;
      token.doubtSince = undefined;
      token.stalledSince = undefined;
      sale.failures = 0;
    } else {
      sale.failures = (sale.failures ?? 0) + 1;
      if (!live.length) token.stalledSince ??= stamp();
    }
    return { op: await c.save(before), stop: true };
  };
  const amount = BigInt(sale.amountAtomic);
  const connection = io.connection();
  const quoteStarted = Date.now();
  let build: ReturnType<typeof parseBuild>;
  try {
    build = parseBuild(
      await io.build(
        {
          mint: token.mint,
          amount,
          slippageBps: step.slippageBps,
          wallet: op.wallet,
        },
        childId(op, token, sequence),
      ),
      { mint: token.mint, amount, slippageBps: step.slippageBps },
    );
  } catch (error) {
    logSwallowed("sale-isolated-run:attempt", error);
    return failed(message(error, "Jupiter /build indisponível."), false);
  }
  const quoteMs = Date.now() - quoteStarted;
  const quote = {
    at: new Date(quoteStarted).toISOString(),
    expectedOutLamports: build.outAmount.toString(),
    minimumOutLamports: build.minimumOut.toString(),
    route: build.route,
    ms: quoteMs,
  };
  // The step's price-impact limit, judged like the ordinary path does.
  let impact = build.priceImpactPercent;
  try {
    if (step.maxPriceImpactBps !== undefined)
      impact = (
        await io.impact(
          build.priceImpactPercent,
          {
            inputMint: token.mint,
            inAmount: amount.toString(),
            outAmount: build.outAmount.toString(),
          },
          step.slippageBps,
          op.input.priorityFeeLamports,
        )
      ).percent;
    enforceExitQuote(
      { outputMint: SOL, zapMaxPriceImpactBps: step.maxPriceImpactBps },
      {
        priceImpactPercent: impact,
        minimumOutputAtomic: build.minimumOut.toString(),
      },
      {
        source: "protective-exit",
        mint: token.mint,
        amountAtomic: amount.toString(),
        expectedOutputAtomic: build.outAmount.toString(),
        slippageBps: step.slippageBps,
        operation: childId(op, token, sequence),
        rule: op.input.exitRuleId,
        position: op.input.position,
        ms: quoteMs,
      },
    );
  } catch (error) {
    const reason = message(error, "Limite da saída não respeitado.");
    return failed(reason, classifySaleFailure(reason) === "market");
  }
  const extraAccounts = build.setup.filter(
    (ix) =>
      ix.programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID) &&
      !ix.keys[3]?.pubkey.equals(NATIVE_MINT),
  ).length;
  let encoded: string;
  let blockhash: string;
  let lastValidBlockHeight: number;
  let feeLamports: number;
  let slot: number;
  let unitsConsumed: number;
  try {
    // What the chain holds right before the simulation that is read
    // against it.
    const [tables, block, state] = await Promise.all([
      io.tables(build.tables),
      // Finalized: it lapses as early as a blockhash allows, which is
      // what frees this attempt's place when it never enters a block.
      connection.getLatestBlockhash("finalized"),
      readAccounts(c, "confirmed"),
    ]);
    // Emptied or not shown: an attempt in the air sold (the statuses say
    // so next), or the node is behind. Nothing to sign an attempt for.
    if (
      state.isolated === undefined ||
      state.isolated === null ||
      state.isolated < amount ||
      state.ordinary === null ||
      state.lamports === undefined
    )
      return { op, stop: true };
    const compile = (units: number) =>
      compileIsolated(
        saleInstructions(build, {
          wallet: op.wallet,
          mint: token.mint,
          account: sale.account,
          units,
          maxPriorityLamports: op.input.priorityFeeLamports,
        }),
        op.wallet,
        block.blockhash,
        tables,
      );
    const measured = compile(1_400_000);
    const simulate = async (
      tx: VersionedTransaction,
      minContextSlot: number,
    ) => {
      const result = await connection.simulateTransaction(tx, {
        sigVerify: false,
        commitment: "confirmed",
        minContextSlot,
        accounts: {
          encoding: "base64",
          addresses: [
            op.wallet,
            ordinaryAccount(op.wallet, token.mint).toBase58(),
            sale.account,
          ],
        },
      });
      if (
        !Number.isSafeInteger(result?.context?.slot) ||
        result.context.slot < minContextSlot
      )
        throw new IsolatedNoVerdict();
      if (result.value.err === undefined)
        throw new BuildUnusable("Resposta da simulação incompleta.");
      return result;
    };
    const sizing = await simulate(
      measured.tx,
      Math.max(state.slot, sale.fundedSlot ?? 0),
    );
    if (sizing.value.err) {
      const reason = `O swap não passou na simulação: ${simulationRefusal(sizing.value.err, sizing.value.logs)}`;
      return failed(reason, classifySaleFailure(reason) === "market");
    }
    unitsConsumed = sizing.value.unitsConsumed ?? 0;
    if (!Number.isSafeInteger(unitsConsumed) || unitsConsumed <= 0)
      return failed("A simulação não informou o consumo de computação.", false);
    const final = compile(
      Math.min(1_400_000, Math.ceil(unitsConsumed * 1.2) + 2_000),
    );
    // Jupiter RPC skips preflight. Verify the account deltas on the actual
    // message, including the final CU price and limit, before using the key.
    const simulated =
      measured.encoded === final.encoded
        ? sizing
        : await simulate(final.tx, sizing.context.slot);
    if (simulated.value.err) {
      const reason = `O swap não passou na simulação final: ${simulationRefusal(simulated.value.err, simulated.value.logs)}`;
      return failed(reason, classifySaleFailure(reason) === "market");
    }
    unitsConsumed = simulated.value.unitsConsumed ?? 0;
    if (!Number.isSafeInteger(unitsConsumed) || unitsConsumed <= 0)
      return failed(
        "A simulação final não informou o consumo de computação.",
        false,
      );
    const finalFee = localTransactionFee(final.tx.message);
    if (finalFee === undefined)
      return failed("Não foi possível validar a taxa final.", false);
    feeLamports = finalFee;
    const post = (index: number) => simulated.value.accounts?.[index];
    const data = (index: number) => {
      const account = post(index);
      return account ? Buffer.from(account.data[0], "base64") : undefined;
    };
    const disproved = simulationDisproves(
      {
        wallet: state.lamports,
        ordinary: state.ordinary ?? 0n,
        isolated: state.isolated,
      },
      {
        wallet: post(0) ? BigInt(post(0)!.lamports) : undefined,
        ordinary: post(1) ? tokenAmount(data(1)) : (state.ordinary ?? 0n),
        isolated: tokenAmount(data(2)),
      },
      {
        amount,
        minimumOut: build.minimumOut,
        tipLamports: 0n,
        feeLamports: BigInt(feeLamports),
        extraAccounts,
      },
    );
    if (disproved)
      return failed(
        `Venda isolada recusada antes de assinar: ${disproved}.`,
        false,
      );
    // The bytes about to be signed, against the exact allowlist, and what
    // the route's legs would do to the wallet's other token accounts.
    await assertBuildSaleSignable(
      final.encoded,
      tables,
      {
        wallet: op.wallet,
        inputMint: token.mint,
        account: sale.account,
        inAmount: amount,
        quotedOut: build.outAmount,
        minimumOut: build.minimumOut,
        maxSlippageBps: step.slippageBps,
        maxPriorityLamports: op.input.priorityFeeLamports,
        tipLamports: 0,
      },
      connection,
    );
    encoded = final.encoded;
    blockhash = block.blockhash;
    lastValidBlockHeight = block.lastValidBlockHeight + EXPIRY_HEIGHT_MARGIN;
    slot = simulated.context.slot;
  } catch (error) {
    if (error instanceof IsolatedNoVerdict || isContextLag(error))
      throw new IsolatedNoVerdict();
    if (error instanceof UnauthorizedBuildError)
      // Never signed. Like any attempt that produced nothing: a new build
      // next time and, after SALE_ISOLATED_PROVIDER_FAILURES of them, the
      // ordinary path, whose /order guard judges the legs the same way.
      noteRefusal(
        "isolated-sale",
        error instanceof BuildLegEffectError
          ? "route-leg-touches-wallet-account"
          : "build-outside-allowlist",
        {
          operation: op.id,
          child: childId(op, token, sequence),
          rule: op.input.exitRuleId,
          position: op.input.position,
          mint: token.mint,
          route: build.route,
          slippageBps: step.slippageBps,
          ...(error instanceof BuildLegEffectError
            ? { accounts: error.accounts }
            : {}),
          message: error.message,
          failures: (sale.failures ?? 0) + 1,
          ordinaryPathAt: SALE_ISOLATED_PROVIDER_FAILURES,
        },
      );
    if (
      !(error instanceof BuildUnusable) &&
      !(error instanceof UnauthorizedBuildError)
    )
      return failed(
        message(error, "Falha ao preparar a venda isolada."),
        false,
      );
    return failed(error.message, false);
  }
  // An attempt goes out: the count of the ones that produced nothing
  // starts again.
  sale.failures = 0;
  return signAndSend(c, before, {
    kind: "sale",
    sequence,
    encoded,
    blockhash,
    lastValidBlockHeight,
    feeLamports,
    slot,
    unitsConsumed,
    label: "Swap Jupiter (conta temporária)",
    summary: `Venda isolada de ${token.amount} unidades do token: tentativa ${sequence}, ${step.slippageBps / 100}% de slippage.`,
    input: {
      action: "swap",
      inputMint: token.mint,
      outputMint: SOL,
      swapAmount: token.amount,
      slippageBps: step.slippageBps,
      priorityFeeLamports: op.input.priorityFeeLamports,
      zapMaxPriceImpactBps: step.maxPriceImpactBps,
      zapMinOutputSol: token.minimumOutputSol || "0",
    },
    details: {
      inputMint: token.mint,
      outputMint: SOL,
      inAmount: token.amount,
      outAmount: sol(build.outAmount),
      minimumOutput: sol(build.minimumOut),
      priceImpactPercent: Number.isFinite(impact) ? impact : 0,
      router: "metis-build",
      route: build.route,
      inAmountAtomic: amount.toString(),
      minimumOutputAtomic: build.minimumOut.toString(),
      feeBps: 0,
      tipLamports: 0,
    },
    entry: {
      rung: step.index,
      slippageBps: step.slippageBps,
      maxPriceImpactBps: step.maxPriceImpactBps,
      impactUnlimited: step.maxPriceImpactBps === undefined,
      others: live.length,
      quote: {
        ...quote,
        ...(Number.isFinite(impact) ? { priceImpactPercent: impact } : {}),
      },
    },
    quoteMs,
    viaJupiter: true,
  });
}

/** What the owner reads when the sale stops for lack of a verdict. */
export const noVerdictText = (sale: IsolatedSale) =>
  `O app não consegue confirmar pela rede o estado da venda isolada há mais de ${SALE_ISOLATED_NO_VERDICT_MS / 1000} s: o RPC responde de um bloco antigo, ou sem dizer de qual. Os tokens desta retirada podem estar na conta temporária da carteira (${sale.account}) ou já de volta na conta normal. Nada novo será assinado enquanto isso. Confira o RPC nas configurações e o saldo do token na carteira; quando a rede voltar a responder, a devolução continua sozinha com o cofre desbloqueado, e ▶️ Retomar segue de onde o registro parou (sem criar outra conta).`;
/** The network gave no verdict this cycle: nothing is signed. The first
 * time is written down; past SALE_ISOLATED_NO_VERDICT_MS a running sale
 * stops for the owner (a stopped one just keeps asking). */
/** Answers without a verdict in a row, by token (in memory: the time alone
 * would pause on two old answers a minute apart with nothing in between,
 * as after the engine stood still). */
const noVerdictSeen = new Map<string, number>();
/** How many in a row, besides the time, before the sale stops. */
const NO_VERDICT_ANSWERS = 5;
async function noVerdict(c: IsolatedContext): Promise<Step> {
  const { op, token, d } = c;
  const key = `${op.id}:${token.mint}`;
  if (noVerdictSeen.size > 500) noVerdictSeen.clear();
  const seen = (noVerdictSeen.get(key) ?? 0) + 1;
  noVerdictSeen.set(key, seen);
  if (!token.isolated!.noVerdictSince) {
    // Written on the record as it is stored NOW: the cycle may already have
    // written something of its own (an attempt's place in the sequence),
    // and a mark compared against an older copy would be thrown away.
    const stored = await d.get("operation", op.id, op.wallet);
    const row = stored?.zapOut?.tokens.find(
      (other) => other.mint === token.mint && !!other.isolated,
    );
    if (!stored || !row?.isolated) return undefined;
    if (row.isolated.noVerdictSince) return { op: stored, stop: true };
    const before = structuredClone(stored);
    row.isolated.noVerdictSince = stamp();
    const written = await d.replace(
      "operation",
      stored.id,
      stored.wallet,
      before,
      stored,
    );
    return { op: written ? stored : op, stop: true };
  }
  if (
    Date.now() - Date.parse(token.isolated!.noVerdictSince) <
      SALE_ISOLATED_NO_VERDICT_MS ||
    seen < NO_VERDICT_ANSWERS ||
    c.mode === "leave"
  )
    return undefined;
  throw new IsolatedSalePause(noVerdictText(token.isolated!));
}
async function advance(c: IsolatedContext): Promise<Step> {
  c.verdict = {};
  try {
    return await advanceWithVerdict(c);
  } catch (error) {
    if (!(error instanceof IsolatedNoVerdict)) throw error;
    return noVerdict(c);
  }
}
async function advanceWithVerdict(c: IsolatedContext): Promise<Step> {
  const { op, token } = c;
  const sale = token.isolated!;
  const before = structuredClone(op);
  let settled = await settle(c);
  if (sale.noVerdictSince) {
    // The network answers again only when BOTH readings do: the statuses
    // of what is in the air (asked just above, on every cycle while this
    // stands) and the accounts. Until then nothing else is done: no
    // request to Jupiter is spent on what could not be signed.
    await readAccounts(c, "confirmed");
    sale.noVerdictSince = undefined;
    noVerdictSeen.delete(`${op.id}:${token.mint}`);
    settled = true;
  }
  // Past its validity, with an absence the provider's history cannot prove
  // (settle): nothing may replace it, and a running sale stops for the
  // owner with why, as the ordinary path does (zap-out), once what settle
  // read is kept. Stopped, the tokens still go back: the leave mode goes
  // on asking at every proof.
  if (
    c.mode === "sale" &&
    liveTxs(sale).some((tx) => unproven.has(tx.operationId))
  ) {
    if (settled) await c.save(before);
    throw new IsolatedSalePause(EXPIRY_UNPROVEN);
  }
  if (settled) return { op: await c.save(before) };
  await resend(c);
  if (
    sale.landed ||
    sale.txs.some((tx) => tx.kind === "sale" && tx.result === "confirmed")
  ) {
    if (sale.phase !== "closed") return afterSale(c, before);
    if (sale.leaving)
      throw new IsolatedSalePause(
        "Uma tentativa da venda isolada entrou em um bloco depois de a conta temporária ser fechada. Nenhuma nova venda será enviada: confira o histórico e o saldo do token.",
      );
    return undefined;
  }
  if (sale.phase === "closed") return undefined;
  // The switch is the emergency brake: turned off, a sale under way stops
  // sending, gives the tokens back and goes on by the ordinary path.
  if (!sale.leaving && !c.io.config().on) {
    leaveFor(
      sale,
      "legacy",
      "A venda isolada foi desligada (SALE_ISOLATED): os tokens voltam para a conta normal e a venda segue pelo caminho comum.",
    );
    return { op: await c.save(before) };
  }
  // Its whole time is bounded, whatever it is doing: past it the sale
  // pauses with what happened, and the owner is told.
  if (
    sale.leaving?.to !== "pause" &&
    Date.now() - Date.parse(sale.startedAt) >= SALE_ISOLATED_MAX_MS
  ) {
    leaveFor(
      sale,
      "pause",
      `Venda isolada não concluída em ${SALE_ISOLATED_MAX_MS / 60_000} minutos: ${countOf(sale.salesSent ?? 0, "envio", "envios")} de venda, ${sale.salesExpired ?? 0} expiraram sem entrar em um bloco e ${sale.salesFailed ?? 0} falharam na rede; nenhum vendeu. Tokens preservados na carteira.${token.lastRefusal ? ` Último motivo: ${token.lastRefusal}` : ""}`,
    );
    return { op: await c.save(before) };
  }
  if (c.mode === "leave" && !sale.leaving) {
    leaveFor(
      sale,
      "stop",
      "A operação foi interrompida com tokens na conta temporária: eles voltaram para a conta normal da carteira.",
    );
    return { op: await c.save(before) };
  }
  if (sale.leaving) return leave(c, before);
  if (sale.phase === "funding") return fund(c, before);
  return attempt(c, before);
}

/** One cycle of the isolated sale of one token. Returns the saved record
 * when anything was written, undefined when there is nothing to do now.
 * Steps that only record what the network said are followed at once by the
 * next one (a cycle is otherwise most of a second away). */
export async function isolatedCycle(
  c: IsolatedContext,
): Promise<Operation | undefined> {
  // Whoever sees an open account tells the service that closes orphans.
  if (isolatedOpen(c.token)) noteIsolatedOpen(c.op.wallet, c.op.id);
  let result: Operation | undefined;
  for (let pass = 0; pass < 5; pass++) {
    const step = await advance(c);
    if (!step) return result;
    result = step.op;
    if (step.op !== c.op || step.stop || !c.token.isolated) return result;
  }
  return result;
}

/** What a token's isolated sale is doing, for the conversion's message. */
export function isolatedMessage(token: ZapToken) {
  const sale = token.isolated;
  if (!sale || !isolatedOpen(token)) return undefined;
  if (
    sale.landed ||
    sale.txs.some((tx) => tx.result === "confirmed" && tx.kind === "sale")
  )
    return "Venda isolada: vendido; aguardando a finalização na rede e o fechamento da conta temporária.";
  if (sale.leaving)
    return "Venda isolada: devolvendo os tokens à conta normal da carteira e fechando a conta temporária.";
  if (sale.phase === "funding")
    return "Venda isolada: movendo os tokens da retirada para uma conta temporária.";
  return `Venda isolada. Até ${SALE_ISOLATED_MAX_IN_FLIGHT} tentativas em paralelo, cada uma com sua cotação. Sem gorjeta da Jupiter.`;
}

/** The last net before the ordinary path quotes a token the isolated sale
 * handed back: its temporary account is read again (once per attempt of
 * the ordinary path, never from an older bank). If it is there, the record
 * was wrong to say it was gone: the token goes back to being given back,
 * and nothing is quoted. Without a verdict nothing is quoted either (the
 * returned record is the same one). `force`: the service's look at records
 * closed not long ago, sold or not; only an account holding tokens opens
 * the record again. */
export async function recheckIsolatedClosed(
  c: IsolatedContext,
  force = false,
): Promise<Operation | undefined> {
  const { op, token } = c;
  const sale = token.isolated;
  if (!sale || sale.phase !== "closed") return undefined;
  if (!force && (!sale.leaving || token.completed)) return undefined;
  const key = `${op.id}:${token.mint}`;
  const attempt = token.attemptSequence ?? 0;
  if (!force && !sale.noVerdictSince && rechecked.get(key) === attempt)
    return undefined;
  c.verdict = {};
  let state: Awaited<ReturnType<typeof readAccounts>>;
  try {
    state = await readAccounts(c, "confirmed");
  } catch (error) {
    if (!(error instanceof IsolatedNoVerdict)) throw error;
    if (force) return undefined;
    return (await noVerdict(c))?.op ?? op;
  }
  noVerdictSeen.delete(key);
  const before = structuredClone(op);
  const held = typeof state.isolated === "bigint" ? state.isolated : undefined;
  if (force && held !== undefined && held > 0n) {
    // Never on one reading: a node honestly behind may still show an
    // account that was closed since (the reading is already at or after
    // every slot proven for this sale, its closing included).
    const first = reappearedAt.get(key);
    if (first === undefined || state.slot <= first) {
      if (reappearedAt.size > 500) reappearedAt.clear();
      if (first === undefined) reappearedAt.set(key, state.slot);
      return undefined;
    }
  }
  reappearedAt.delete(key);
  if (held === undefined || (force && held === 0n)) {
    if (rechecked.size > 500) rechecked.clear();
    rechecked.set(key, attempt);
    if (!sale.noVerdictSince) return undefined;
    sale.noVerdictSince = undefined;
    return c.save(before);
  }
  sale.phase = "selling";
  sale.closedAt = undefined;
  sale.noVerdictSince = undefined;
  token.isolatedOff = undefined;
  if (force)
    leaveFor(
      sale,
      "stop",
      "A conta temporária reapareceu na rede com tokens depois de dada como fechada: eles voltam para a conta normal da carteira.",
    );
  const saved = await c.save(before);
  if (saved === op) {
    noteIsolatedOpen(op.wallet, op.id);
    if (force)
      try {
        await c.io.reappeared?.(op, token);
      } catch (error) {
        logSwallowed("sale-isolated-run:recheckIsolatedClosed", error);
        /* a notice never affects the return */
      }
  }
  return saved;
}
