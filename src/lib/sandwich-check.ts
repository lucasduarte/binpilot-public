import type { AuditInput } from "./audit-model";
import type { NotificationEvent } from "./notify";
import { liveSignature } from "./operation-state";
import { SALE_SHORTFALL_ALERT_BPS } from "./protective-sale";
import { analyzeSandwich, readBlock } from "./sandwich-block";
import { solscanUrl } from "./telegram-format";
import type { Operation, SandwichRecord } from "./types";
import { logSwallowed } from "./diagnostic-log";

/** Level 2 of the sandwich detection (G16): after a sale that was already
 * reported as far below its quote ("possível sandwich", level 1), read the
 * block it entered and say whether a sandwich is there (sandwich-block.ts).
 *
 * It is monitoring. It never runs in the path of a sale, signs nothing and
 * changes no decision: it reads operations already recorded, reads one
 * block, and writes a verdict. Its rules, all of them requirements:
 *
 * - Only a sale level 1 flagged is looked at (SANDWICH_CHECK_MIN_BPS), and
 *   each costs at most one successful `getBlock`.
 * - One read at a time in the whole process, never sooner than
 *   SANDWICH_SPACING_MS after the previous one.
 * - It gives way: nothing is read while a protective exit is under way,
 *   while any operation is being executed (a transaction in the air, a job
 *   of this process, or between two of its steps), while a wallet sweep
 *   holds, while a follower is moving, or while the RPC queue of the
 *   monitors has anything queued, active, cooling down or was refused (429)
 *   in the last minutes. It only ever takes the place nobody is using, and
 *   a read already in flight is dropped (not counted as a failure) when a
 *   protective exit or a job of this process starts.
 * - The block is asked of a backup RPC when one is configured, so that the
 *   endpoint of the monitors is not even touched; the primary only takes
 *   its turn when a read failed.
 * - The read does not go through the monitors' RPC queue (rpc-scheduler.ts).
 *   That queue has no lane below its background one, promotes whatever
 *   waits in it and takes any failure (429, 5xx, timeout) as pressure on
 *   the endpoint, slowing every read of the monitors: a failed `getBlock`
 *   there would do exactly what this service must never do. So it asks the
 *   queue whether it is idle and, only then, sends its single request
 *   beside it, with its own timeout. Its failures stay here.
 * - It gives up: after SANDWICH_MAX_ATTEMPTS failed reads, after
 *   SANDWICH_DEADLINE_MS from the sale, or at once when the node says the
 *   block is gone. Giving up is recorded ("unavailable") and level 1 stands.
 * - It survives a restart: the queue is rebuilt on every look from the
 *   flagged sales of the last SANDWICH_LOOKBACK_MS that carry no verdict,
 *   and attempts, verdicts not yet written and "already told" are kept in
 *   a small record per wallet.
 * - Nothing is written to an operation that is still doing something: the
 *   verdict goes to the audit trail (and the notice out) at once and into
 *   the sold token's record once its operation is at rest, by
 *   compare-and-swap.
 *
 * Only one block is read. The second leg of an attack may land in a later
 * block (a leader that holds several slots in a row), but reading it costs
 * a second heavy request per flagged sale to catch the rarer case: an
 * attacker that leaves the round trip open across blocks carries the price
 * risk itself, which the bundles they use exist to avoid. Such a case ends
 * as "not-found" here and the first notice stands. */

/** Shortfall from which the block is read: the same as the level 1 alert.
 * Below it the owner was told nothing, so there is no notice to turn into
 * "confirmed", and a looser bar would spend block reads on the ordinary
 * slippage of every sale. */
export const SANDWICH_CHECK_MIN_BPS = SALE_SHORTFALL_ALERT_BPS;
export const SANDWICH_TICK_MS = 60_000;
/** A sale is left alone this long: its block finalizes and what follows it
 * (the end of the exit, its records, its notices) happens first. */
export const SANDWICH_SETTLE_MS = 2 * 60_000;
/** Between two block reads, whatever the sales. */
export const SANDWICH_SPACING_MS = 60_000;
/** After a failed read of a sale, times its failures so far. */
export const SANDWICH_RETRY_MS = 5 * 60_000;
export const SANDWICH_MAX_ATTEMPTS = 3;
/** Reads dropped to give way that do not count as failed ones. */
export const SANDWICH_MAX_ABANDONS = 2;
/** From the sale. Old blocks may no longer be served by a free RPC. */
export const SANDWICH_DEADLINE_MS = 6 * 60 * 60_000;
/** How far back flagged sales are looked for. */
export const SANDWICH_LOOKBACK_MS = 12 * 60 * 60_000;
export const SANDWICH_READ_TIMEOUT_MS = 20_000;
export const SANDWICH_MAX_BLOCK_BYTES = 16 * 1024 * 1024;
/** Highest transaction version asked for: blocks hold version 1 today, and
 * a node refuses the whole block (-32015) to a client that says less. The
 * analysis reads account keys and balances only, the same in any version. */
export const SANDWICH_TX_VERSION = 1;
/** A node asking for more than this is not believed. */
export const SANDWICH_TX_VERSION_CAP = 8;
export const SANDWICH_STATE_KIND = "sandwich-check";

/** On unless the engine's environment says `SANDWICH_BLOCK_CHECK=false`:
 * the owner asked for it and its whole cost is one block read per flagged
 * sale, in idle time. In the environment, not in the bot's Ajustes: it is a
 * diagnostic of the engine, not a choice about a position. */
export function sandwichCheckEnabled(
  env: Record<string, string | undefined> = process.env,
) {
  return env.SANDWICH_BLOCK_CHECK !== "false";
}

type ZapToken = NonNullable<Operation["zapOut"]>["tokens"][number];
export type SandwichCheckState = {
  /** By the id of the sale's own operation. */
  jobs: Record<
    string,
    {
      /** First seen (ISO): the clock of a sale whose receipt has no time. */
      seenAt: string;
      attempts: number;
      lastAttemptAt?: string;
      /** Reads dropped to give way to production. */
      abandoned?: number;
      verdict?: SandwichRecord;
      audited?: true;
      told?: true;
    }
  >;
  lastReadAt?: string;
};
export type FlaggedSale = {
  /** Id of the swap operation that sold. */
  key: string;
  parent: Operation;
  token: ZapToken;
};

/** Sales level 1 reported, with or without a verdict already. */
export function flaggedSales(operations: Operation[]): FlaggedSale[] {
  return operations.flatMap((parent) =>
    // The block read prices a sale in SOL (what the attacker extracted, the
    // tip): it does not apply to a dollar-world sale into USDC, whose
    // shortfall is already reported in US$ by the sale itself.
    (parent.quote ?? parent.input?.quote) === "USDC"
      ? []
      : (parent.zapOut?.tokens ?? [])
          .filter(
            (token) =>
              !!token.completed &&
              !!token.operationId &&
              (token.shortfallBps ?? 0) >= SANDWICH_CHECK_MIN_BPS,
          )
          .map((token) => ({ key: token.operationId!, parent, token })),
  );
}
/** Signature, slot and time of the confirmed sale, from its own receipt. */
export function saleReceipt(child: Operation, mint: string) {
  const confirmed = new Set(
    child.steps
      .filter((step) => step.status === "confirmed" && step.signature)
      .map((step) => step.signature),
  );
  const receipts = (child.events ?? []).filter(
    (event) =>
      confirmed.has(event.signature) &&
      Number.isSafeInteger(event.slot) &&
      event.slot! > 0,
  );
  const receipt =
    receipts.find((event) =>
      event.tokens?.some((row) => row.mint === mint && Number(row.delta) < 0),
    ) ?? receipts[0];
  if (!receipt) return undefined;
  const at = Date.parse(receipt.timestamp);
  return {
    signature: receipt.signature,
    slot: receipt.slot!,
    at: Number.isFinite(at) ? at : undefined,
  };
}
/** Something is happening in this operation: it is neither read around nor
 * written to. */
export function operationBusy(
  op: Operation,
  active: (id: string) => boolean,
): boolean {
  return (
    active(op.id) ||
    op.steps.some(liveSignature) ||
    // Being executed, between two of its steps too (an opening between its
    // deposits, a follower's move between closing and reopening, a Zap Out
    // waiting for its withdrawal or selling). At a stop, and so not busy:
    // a Zap Out whose sale paused, and an operation whose recovery paused
    // or stopped (both wait for the owner, for hours if need be).
    (op.status === "executing" &&
      !op.cancelledAt &&
      !(op.zapOut && ["paused", "completed"].includes(op.zapOut.state)) &&
      !(op.recovery && op.recovery.state !== "running"))
  );
}
/** Nothing else will write to it by itself. */
const atRest = (op: Operation, active: (id: string) => boolean) =>
  !operationBusy(op, active) &&
  (!!op.cancelledAt ||
    ["completed", "failed", "cancelled"].includes(op.status) ||
    op.zapOut?.state === "completed");

/** The node no longer has (or never had) that block: no retry helps. */
export class SandwichBlockGone extends Error {}
/** The node refuses the block for its transaction version (-32015), even
 * with the version it asked for: no retry helps. */
export class SandwichVersionUnsupported extends Error {}
/** The version a -32015 says to ask with, when it is one worth asking. */
function requestedVersion(message: unknown, current: number) {
  const found =
    typeof message === "string"
      ? /maxSupportedTransactionVersion\W{1,6}(\d{1,3})/.exec(message)
      : null;
  const version = found ? Number(found[1]) : NaN;
  return version > current && version <= SANDWICH_TX_VERSION_CAP
    ? version
    : undefined;
}
/** -32001 cleaned up, -32007 slot skipped, -32009 skipped or missing in
 * long-term storage, -32011 no transaction history on this node. (-32004,
 * "block not available", is how a node also answers for a block it does
 * not have YET: retried.) */
const GONE_CODES = new Set([-32001, -32007, -32009, -32011]);
/** One `getBlock` with only what the analysis reads: account keys and
 * balances, no instructions, no logs, no rewards, at `finalized`. Sent
 * with the fetch it is given (see the header for why that is not the
 * monitors' queue). Its errors never carry the endpoint. */
export async function readSandwichBlock(
  endpoint: string,
  slot: number,
  fetcher: typeof fetch = fetch,
  timeoutMs = SANDWICH_READ_TIMEOUT_MS,
  /** Whoever asked gives up (production needs the room). */
  cancel?: AbortSignal,
): Promise<unknown> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  timer.unref?.();
  const stop = () => abort.abort();
  if (cancel?.aborted) stop();
  cancel?.addEventListener("abort", stop, { once: true });
  const broken = () =>
    new Error(
      cancel?.aborted
        ? "cancelled"
        : abort.signal.aborted
          ? "timeout"
          : "transport",
    );
  const request = async (version: number): Promise<unknown> => {
    const response = await fetcher(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "getBlock",
        params: [
          slot,
          {
            encoding: "json",
            transactionDetails: "accounts",
            rewards: false,
            maxSupportedTransactionVersion: version,
            commitment: "finalized",
          },
        ],
      }),
      signal: abort.signal,
    }).catch(() => {
      throw broken();
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new Error(`HTTP ${response.status}`);
    }
    const declared = Number(response.headers.get("content-length"));
    if (declared > SANDWICH_MAX_BLOCK_BYTES) {
      void response.body?.cancel().catch(() => {});
      throw new Error("block too large");
    }
    // Counted as it arrives: a body with no declared length is cut at the
    // limit instead of being downloaded whole.
    let text = "";
    if (response.body) {
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let bytes = 0;
      for (;;) {
        const chunk = await reader.read().catch(() => {
          throw broken();
        });
        if (chunk.done) break;
        bytes += chunk.value.byteLength;
        if (bytes > SANDWICH_MAX_BLOCK_BYTES) {
          void reader.cancel().catch(() => {});
          throw new Error("block too large");
        }
        text += decoder.decode(chunk.value, { stream: true });
      }
      text += decoder.decode();
    }
    // Parsing a few MB holds the event loop: let whatever is due run first.
    await new Promise((resolve) => setImmediate(resolve));
    let body: {
      result?: unknown;
      error?: { code?: unknown; message?: unknown };
    };
    try {
      body = JSON.parse(text);
    } catch {
      throw new Error("invalid JSON");
    }
    if (body?.error) {
      const code = Number(body.error.code);
      if (GONE_CODES.has(code)) throw new SandwichBlockGone(`RPC ${code}`);
      if (code === -32015) {
        // Asked again once, with the version the node names: part of the
        // same read, not a failure of it.
        const wanted =
          version === SANDWICH_TX_VERSION
            ? requestedVersion(body.error.message, version)
            : undefined;
        if (wanted === undefined)
          throw new SandwichVersionUnsupported(`RPC ${code}`);
        return request(wanted);
      }
      throw new Error(`RPC ${Number.isFinite(code) ? code : "error"}`);
    }
    if (body?.result === null || body?.result === undefined)
      throw new SandwichBlockGone("no block");
    return body.result;
  };
  try {
    return await request(SANDWICH_TX_VERSION);
  } finally {
    clearTimeout(timer);
    cancel?.removeEventListener("abort", stop);
  }
}
/** The monitors' RPC queue is doing nothing and was not refused lately. No
 * queue yet (nothing was ever read) is idle too. */
export function rpcQueueIdle(
  status: {
    active: number;
    queued: number;
    cooldownMs: number;
    recentRateLimits: number;
    intervalMs: number;
  } | null,
  baseIntervalMs: number,
) {
  return (
    !status ||
    (status.active === 0 &&
      status.queued === 0 &&
      status.cooldownMs === 0 &&
      status.recentRateLimits === 0 &&
      // Slowed down by errors and not yet recovered.
      status.intervalMs <= baseIntervalMs)
  );
}

export type SandwichCheckDependencies = {
  now: () => number;
  enabled: () => boolean;
  /** The wallet whose sales are looked at (the vault's). */
  wallet: () => string | null | undefined;
  network: () => string;
  /** The wallet's operations written since an ISO stamp. */
  operations: (wallet: string, since: string) => Promise<Operation[]>;
  getOperation: (id: string, wallet: string) => Promise<Operation | null>;
  /** Compare-and-swap of one operation. */
  replace: (
    id: string,
    wallet: string,
    before: Operation,
    after: Operation,
  ) => Promise<boolean>;
  /** A recovery job of this process owns the operation. */
  active: (id: string) => boolean;
  /** Production is doing something this must not sit beside: an exit under
   * way, a transaction in the air anywhere. */
  busy: (wallet: string) => Promise<boolean>;
  rpcIdle: () => boolean;
  /** Production started something that cannot wait (a protective exit, a
   * job of this process): asked while a read is in flight, which is then
   * dropped. Cheap and synchronous. */
  urgent?: () => boolean;
  /** The `result` of `getBlock` for a slot; SandwichBlockGone when the node
   * does not have it. `attempt` counts from 1 (which endpoint to ask). */
  block: (
    slot: number,
    cancel: AbortSignal,
    attempt: number,
  ) => Promise<unknown>;
  state: {
    read: (wallet: string) => Promise<SandwichCheckState | null>;
    write: (wallet: string, state: SandwichCheckState) => Promise<void>;
  };
  audit: (input: AuditInput) => Promise<void>;
  notify: (event: NotificationEvent) => void;
  log: (message: string) => void;
};

const short = (value: string) =>
  value.length > 12 ? `${value.slice(0, 4)}…${value.slice(-4)}` : value;
const UNAVAILABLE: Record<string, string> = {
  "no-receipt": "a venda não tem recibo com o bloco",
  deadline: "prazo esgotado",
  "rpc-failed": "a leitura do bloco falhou",
  "block-unavailable": "o RPC não tem mais o bloco",
  "block-unreadable": "o RPC devolveu o bloco em formato desconhecido",
};
const INCONCLUSIVE: Record<string, string> = {
  "transaction-version": "versão de transação não suportada",
  "sale-not-in-block": "a venda não está no bloco lido",
  "sale-unreadable": "a venda não pôde ser lida no bloco",
  "block-incomplete": "o bloco veio sem os saldos de alguma transação",
  "not-adjacent":
    "a mesma carteira vendeu antes e recomprou depois, mas com outras negociações do token no meio",
  "no-sol-leg":
    "a mesma carteira vendeu antes e recomprou depois, mas sem SOL visível nas duas pontas",
  "price-mismatch":
    "a mesma carteira vendeu antes e recomprou depois, a preços distantes demais para uma ida e volta",
  "other-pool":
    "a mesma carteira vendeu antes e recomprou depois, por uma pool que a sua venda não usou",
  "different-wallets":
    "uma venda logo antes e uma compra igual logo depois, por duas carteiras diferentes",
  "program-account":
    "ida e volta do token em volta da sua venda numa conta que não assina (de um programa, ou uma pool)",
};
/** How often a read in flight asks whether production needs the room. */
export const SANDWICH_URGENT_POLL_MS = 250;

/** The level 2 notice. Only a confirmed verdict that names the wallet, both
 * transactions and a value has one. */
export function sandwichNotice(
  sale: FlaggedSale,
  verdict: SandwichRecord,
  wallet: string,
  network: string,
): NotificationEvent | undefined {
  if (
    verdict.status !== "confirmed" ||
    !verdict.attacker ||
    !verdict.frontSignature ||
    !verdict.backSignature
  )
    return undefined;
  const percent = ((sale.token.shortfallBps ?? 0) / 100).toFixed(1);
  const others = verdict.otherVictims ?? 0;
  return {
    type: "operation-attention",
    level: "warning",
    wallet,
    pool: sale.parent.input.pool,
    title: `🥪 Sandwich confirmado: venda ${percent}% abaixo da cotação`,
    details: [
      `A carteira ${short(verdict.attacker)} vendeu o token logo antes da sua venda e recomprou logo depois, no mesmo bloco, contra a mesma conta de liquidez por onde a sua venda passou.`,
      ...(typeof verdict.profitSol === "number" && verdict.profitSol > 0
        ? [
            `Valor extraído estimado: ${verdict.profitSol.toFixed(6)} SOL (o que a ida e volta deixou para ela, antes de gorjetas não identificadas).`,
            ...(verdict.tipSol
              ? [
                  `Gorjeta que ela pagou à parte no bloco, já descontada: ${verdict.tipSol.toFixed(6)} SOL.`,
                ]
              : []),
          ]
        : [
            verdict.tipSol && typeof verdict.grossSol === "number"
              ? `Valor não estimado: a ida e volta rendeu ${verdict.grossSol.toFixed(6)} SOL e ela pagou ${verdict.tipSol.toFixed(6)} SOL de gorjeta à parte no bloco.`
              : "Valor não estimado.",
          ]),
      ...(others
        ? [
            `A mesma ida e volta pegou mais ${others} ${others === 1 ? "venda" : "vendas"} de outras carteiras: esse valor não saiu só da sua.`,
          ]
        : []),
      ...(sale.token.expectedSol !== undefined &&
      sale.token.receivedSol !== undefined
        ? [
            `Sua venda: esperado ${sale.token.expectedSol.toFixed(6)} SOL, recebido ${sale.token.receivedSol.toFixed(6)} SOL.`,
          ]
        : []),
      `Antes da sua: ${solscanUrl(verdict.frontSignature, network)}`,
      `Depois da sua: ${solscanUrl(verdict.backSignature, network)}`,
      `Carteira: https://solscan.io/account/${verdict.attacker}`,
    ],
    signature: verdict.signature,
    subject: `${sale.key}:sandwich`,
  };
}

export function createSandwichCheck(d: SandwichCheckDependencies) {
  const stamp = () => new Date(d.now()).toISOString();
  let running: Promise<void> | undefined;

  async function cycle() {
    if (!d.enabled()) return;
    const wallet = d.wallet();
    if (!wallet) return;
    const operations = await d.operations(
      wallet,
      new Date(d.now() - SANDWICH_LOOKBACK_MS).toISOString(),
    );
    const flagged = flaggedSales(operations);
    const stored = await d.state.read(wallet);
    if (!flagged.length && !Object.keys(stored?.jobs ?? {}).length) return;
    const state: SandwichCheckState = {
      jobs: { ...stored?.jobs },
      lastReadAt: stored?.lastReadAt,
    };
    let dirty = false;
    const save = async () => {
      dirty = false;
      await d.state.write(wallet, state);
    };
    // Sales that left the window take their entries with them.
    const keys = new Set(flagged.map((sale) => sale.key));
    for (const key of Object.keys(state.jobs))
      if (!keys.has(key)) {
        delete state.jobs[key];
        dirty = true;
      }
    const elapsed = (since: string | undefined) => {
      const at = since ? Date.parse(since) : NaN;
      return Number.isFinite(at) ? d.now() - at : Infinity;
    };
    const unavailable = (reason: string, slot?: number): SandwichRecord => ({
      status: "unavailable",
      checkedAt: stamp(),
      reason,
      ...(slot ? { slot } : {}),
    });
    /** Asked at most once per look, and only when a read is otherwise due. */
    let quiet: boolean | undefined;
    /** Production needs the room now. A check that fails says yes. */
    const urgent = () => {
      try {
        return !!d.urgent?.();
      } catch {
        return true;
      }
    };
    const mayRead = async () =>
      (quiet ??=
        // Asked before anything is sent, not only while it is in flight.
        !urgent() &&
        d.rpcIdle() &&
        !operations.some((op) => operationBusy(op, d.active)) &&
        !(await d.busy(wallet)));
    let read = false;

    for (const sale of flagged) {
      let entry = state.jobs[sale.key];
      // Recorded, and everything about it said: nothing left to do.
      if (
        sale.token.sandwich &&
        (!entry ||
          (entry.audited &&
            (entry.told || sale.token.sandwich.status !== "confirmed")))
      )
        continue;
      if (!entry) {
        entry = state.jobs[sale.key] = { seenAt: stamp(), attempts: 0 };
        dirty = true;
      }
      const child =
        operations.find((op) => op.id === sale.key) ??
        (await d.getOperation(sale.key, wallet));
      const receipt = child ? saleReceipt(child, sale.token.mint) : undefined;
      if (!entry.verdict && !sale.token.sandwich) {
        // A receipt without a time: the sale is at least as old as its
        // first sight here.
        const age = receipt?.at
          ? d.now() - receipt.at
          : elapsed(entry.seenAt) + SANDWICH_SETTLE_MS;
        if (!receipt) entry.verdict = unavailable("no-receipt");
        else if (age > SANDWICH_DEADLINE_MS)
          entry.verdict = unavailable("deadline", receipt.slot);
        else if (entry.attempts >= SANDWICH_MAX_ATTEMPTS)
          entry.verdict = unavailable("rpc-failed", receipt.slot);
        else if (
          !read &&
          age >= SANDWICH_SETTLE_MS &&
          elapsed(entry.lastAttemptAt) >=
            SANDWICH_RETRY_MS *
              Math.max(1, entry.attempts + (entry.abandoned ?? 0)) &&
          elapsed(state.lastReadAt) >= SANDWICH_SPACING_MS &&
          (await mayRead())
        ) {
          read = true;
          // Written before the read: one cut short by a crash still counts.
          entry.attempts += 1;
          entry.lastAttemptAt = state.lastReadAt = stamp();
          await save();
          // Dropped the moment production starts something urgent.
          const cancel = new AbortController();
          const watch = setInterval(() => {
            if (urgent()) cancel.abort();
          }, SANDWICH_URGENT_POLL_MS);
          watch.unref?.();
          try {
            const raw = await d.block(
              receipt.slot,
              cancel.signal,
              entry.attempts,
            );
            // Between the steps that hold the event loop, whatever is due
            // runs.
            await new Promise((resolve) => setImmediate(resolve));
            const transactions = readBlock(raw);
            await new Promise((resolve) => setImmediate(resolve));
            entry.verdict = transactions
              ? {
                  ...analyzeSandwich({
                    transactions,
                    signature: receipt.signature,
                    mint: sale.token.mint,
                    wallet,
                  }),
                  checkedAt: stamp(),
                  slot: receipt.slot,
                }
              : unavailable("block-unreadable", receipt.slot);
          } catch (error) {
            if (cancel.signal.aborted) {
              // Gave way: not a failure of the block, for the first few
              // times. It still waits like one before asking again, and
              // from then on each one counts: a sale is not asked for
              // again and again.
              entry.abandoned = (entry.abandoned ?? 0) + 1;
              if (entry.abandoned <= SANDWICH_MAX_ABANDONS) entry.attempts -= 1;
              else if (entry.attempts >= SANDWICH_MAX_ATTEMPTS)
                entry.verdict = unavailable("rpc-failed", receipt.slot);
              dirty = true;
            } else if (error instanceof SandwichBlockGone)
              entry.verdict = unavailable("block-unavailable", receipt.slot);
            else if (error instanceof SandwichVersionUnsupported)
              entry.verdict = {
                status: "inconclusive",
                reason: "transaction-version",
                checkedAt: stamp(),
                slot: receipt.slot,
              };
            else {
              d.log(
                `[sandwich] leitura do bloco ${receipt.slot} falhou (${entry.attempts}/${SANDWICH_MAX_ATTEMPTS}): ${error instanceof Error ? error.message.slice(0, 80) : "erro"}`,
              );
              if (entry.attempts >= SANDWICH_MAX_ATTEMPTS)
                entry.verdict = unavailable("rpc-failed", receipt.slot);
            }
          } finally {
            clearInterval(watch);
          }
        }
        if (entry.verdict) {
          entry.verdict.signature = receipt?.signature;
          await save();
        }
      }
      const verdict = entry.verdict ?? sale.token.sandwich;
      if (!verdict) continue;
      const percent = ((sale.token.shortfallBps ?? 0) / 100).toFixed(1);
      if (!entry.audited) {
        await d.audit({
          wallet,
          category: "operation",
          level: verdict.status === "confirmed" ? "warning" : "info",
          operation: sale.key,
          position: sale.parent.input.position,
          message:
            verdict.status === "confirmed"
              ? `Sandwich confirmado no bloco da venda ${percent}% abaixo da cotação por ${short(verdict.attacker ?? "?")}: ${typeof verdict.profitSol === "number" && verdict.profitSol > 0 ? `ficou com cerca de ${verdict.profitSol.toFixed(6)} SOL (estimado)` : "valor não estimado"}.`
              : verdict.status === "not-found"
                ? "Bloco da venda abaixo da cotação verificado: nenhum sandwich encontrado nele."
                : verdict.status === "inconclusive"
                  ? `Bloco da venda abaixo da cotação verificado, sem conclusão: ${INCONCLUSIVE[verdict.reason!] ?? verdict.reason}.`
                  : `Bloco da venda abaixo da cotação não verificado (${UNAVAILABLE[verdict.reason!] ?? verdict.reason}). Vale o aviso de possível sandwich.`,
          data: {
            parent: sale.parent.id,
            mint: sale.token.mint,
            shortfallBps: sale.token.shortfallBps,
            attempts: entry.attempts,
            sandwich: verdict,
          },
        });
        entry.audited = true;
        await save();
      }
      const notice = entry.told
        ? undefined
        : sandwichNotice(sale, verdict, wallet, d.network());
      if (notice) {
        try {
          d.notify(notice);
        } catch (error) {
          logSwallowed("sandwich-check:cycle", error);
          /* a notice never stops the record */
        }
        entry.told = true;
        await save();
      }
      // Into the token's own record, once nothing else is writing there.
      if (sale.token.sandwich || !atRest(sale.parent, d.active)) continue;
      const before = await d.getOperation(sale.parent.id, wallet);
      if (!before || !atRest(before, d.active)) continue;
      const after = structuredClone(before);
      const token = after.zapOut?.tokens.find(
        (row) => row.mint === sale.token.mint && row.operationId === sale.key,
      );
      if (!token || token.sandwich) continue;
      token.sandwich = verdict;
      await d.replace(before.id, wallet, before, after);
    }
    if (dirty) await save();
  }

  return {
    /** One look. A second call while one runs joins it: never two reads. */
    tick(): Promise<void> {
      return (running ??= cycle().finally(() => {
        running = undefined;
      }));
    },
  };
}
