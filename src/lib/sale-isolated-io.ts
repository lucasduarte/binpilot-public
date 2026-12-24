import { countOf } from "./plural";
import { PublicKey, type Connection } from "@solana/web3.js";
import { network, rpc } from "./meteora";
import { effectivePriceImpact } from "./jupiter";
import { jupiterFetch } from "./jupiter-budget";
import { runtimeSettings, serverEnv } from "./runtime-config";
import { lookupTable } from "./transaction-codec";
import { broadcastRaw, sendDeliveryTransaction } from "./transaction-delivery";
import { watchSignature } from "./transaction-observer";
import { put } from "./store";
import { validateSignedTransaction } from "./execution";
import { SOL } from "./tokens";
import {
  BuildUnusable,
  SALE_ISOLATED_TIP_LAMPORTS,
  isolatedOpen,
  saleIsolated,
} from "./sale-isolated";
import {
  forgetIsolatedOpen,
  knownIsolatedOpen,
  noteIsolatedOpen,
} from "./sale-isolated-state";
import type { IsolatedIo } from "./sale-isolated-run";
import type { NotificationEvent } from "./notify";
import type { Operation } from "./types";

/** The isolated sale's readings and sends with the engine's real
 * dependencies, its record at the end (G13), and the service that gives
 * back what an interrupted sale left in a temporary account. */
type ZapToken = NonNullable<Operation["zapOut"]>["tokens"][number];

async function build(
  query: Parameters<IsolatedIo["build"]>[0],
  operation: string,
) {
  const key = runtimeSettings().jupiterApiKey;
  if (!key) throw new BuildUnusable("Configure a chave Jupiter.");
  const params = new URLSearchParams({
    inputMint: query.mint,
    outputMint: SOL,
    amount: query.amount.toString(),
    taker: query.wallet,
    slippageBps: String(query.slippageBps),
    dynamicSwap: "false",
  });
  let response: Response;
  try {
    // One request of the quota, with the priority of a protective exit: a
    // 429 waits for the window and tries again (jupiter-budget).
    response = await jupiterFetch(
      `${serverEnv().JUPITER_API_URL}/swap/v2/build?${params}`,
      { headers: { "x-api-key": key }, signal: AbortSignal.timeout(6000) },
      { origin: "protective-exit", operation },
    );
  } catch {
    throw new BuildUnusable("Jupiter /build não respondeu.");
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined);
    throw new BuildUnusable(
      `Jupiter /build indisponível (HTTP ${response.status}).`,
    );
  }
  try {
    return (await response.json()) as unknown;
  } catch {
    throw new BuildUnusable("Resposta inválida da Jupiter (/build).");
  }
}

export const isolatedIo: IsolatedIo = {
  config: () => saleIsolated(),
  unavailable: () =>
    network !== "mainnet-beta"
      ? "Venda isolada não usada: a Jupiter só está disponível na mainnet."
      : !runtimeSettings().jupiterApiKey
        ? "Venda isolada não usada: chave Jupiter não configurada."
        : undefined,
  connection: () => rpc() as unknown as ReturnType<IsolatedIo["connection"]>,
  build,
  impact: (reported, full, slippageBps, priorityFeeLamports) =>
    effectivePriceImpact(
      reported,
      { ...full, outputMint: SOL },
      slippageBps,
      priorityFeeLamports,
      runtimeSettings().jupiterApiKey,
      "protective-exit",
    ),
  tables: (addresses) =>
    Promise.all(
      addresses.map((address) => lookupTable(rpc(), new PublicKey(address))),
    ),
  send: (channel, encoded, signature, simulationSlot) =>
    channel === "jupiter"
      ? sendDeliveryTransaction(
          encoded,
          signature,
          rpc(),
          {
            transport: "jupiter",
            jupiterSubmission: "rpc-v2",
            tipLamports: 0,
          },
          simulationSlot,
          {},
          { protective: true },
        )
      : broadcastRaw(Buffer.from(encoded, "base64"), signature, rpc(), {
          skipPreflight: true,
          preflightCommitment: "confirmed",
          maxRetries: 0,
        }),
  put: (operation) =>
    put("operation", operation.id, operation.wallet, operation),
  // A wrapper: this module and execution.ts import each other.
  validate: (reviewed, signed, wallet) =>
    validateSignedTransaction(reviewed, signed, wallet),
  watch: (signature, operation) =>
    watchSignature(rpc() as Connection, signature, operation),
  ended: (op, token) => reportIsolatedEnd(op, token),
  stuck: (op, token) => reportIsolatedStuck(op, token),
  reappeared: async (op, token) =>
    (await import("./notify")).notify({
      type: "operation-attention",
      level: "warning",
      wallet: op.wallet,
      pool: op.input.pool,
      position: op.input.position,
      title: "Venda isolada: a conta temporária reapareceu com tokens",
      details: [
        `${op.summary}: a conta temporária ${token.isolated?.account ?? ""} tinha sido dada como fechada e está na rede com tokens de ${token.mint.slice(0, 4)}…${token.mint.slice(-4)}.`,
        "Eles estão sendo devolvidos para a conta normal da carteira e a conta será fechada. Nada é vendido por isso. Confira o histórico desta operação.",
      ],
      subject: `${op.id}:isolated-reappeared:${token.mint}`,
      operation: { id: op.id, zapOut: true },
    }),
};

const percent = (bps: number | undefined) => `${(bps ?? 0) / 100}%`;
/** The record of an isolated sale that ended (G13): every transaction with
 * its step, quote, channels and result, the temporary account from creation
 * to closing, and a short notice. */
export async function reportIsolatedEnd(
  op: Operation,
  token: ZapToken,
  d: {
    audit?: (
      input: Parameters<typeof import("./store").appendAudit>[0],
    ) => Promise<unknown>;
    notify?: (event: NotificationEvent) => void;
  } = {},
) {
  const sale = token.isolated;
  if (!sale) return;
  const sales = sale.txs.filter((tx) => tx.kind === "sale");
  const winner = sales.find((tx) => tx.result === "confirmed");
  const failed = sales.filter((tx) => tx.result === "failed");
  const expired = sales.filter((tx) => tx.result === "expired");
  const first = sales.find((tx) => tx.quote);
  const started = Date.parse(
    op.metrics?.workflowStartedAt || op.createdAt || sale.startedAt,
  );
  const soldAt = Date.parse(winner?.resultAt || sale.closedAt || "");
  const totalMs =
    Number.isFinite(started) && Number.isFinite(soldAt)
      ? Math.max(0, soldAt - started)
      : undefined;
  const audit = d.audit ?? (await import("./store")).appendAudit;
  const notify = d.notify ?? (await import("./notify")).notify;
  const double = !!sale.doubleSale?.length;
  await audit({
    wallet: op.wallet,
    category: "operation",
    level: double ? "error" : winner ? "info" : "warning",
    operation: op.id,
    position: op.input.position,
    message: double
      ? "Venda isolada: mais de uma tentativa finalizada sem erro."
      : winner
        ? `Venda isolada concluída no envio ${winner.sequence} (${percent(winner.slippageBps)} de slippage), ${countOf(sales.length, "envio", "envios")}.`
        : `Venda isolada encerrada sem vender (${sale.leaving?.to === "pause" ? "pausada" : "segue pelo caminho comum"}): ${sale.leaving?.reason ?? "sem motivo registrado"}`.slice(
            0,
            300,
          ),
    data: {
      mint: token.mint,
      amount: token.amount,
      account: {
        address: sale.account,
        createdAt: sale.startedAt,
        fundedAt: sale.fundedAt,
        fundedSlot: sale.fundedSlot,
        fundedAtomic: sale.amountAtomic,
        closedAt: sale.closedAt,
        rentLamports: sale.rentLamports,
        returnedAtomic: sale.txs.find(
          (tx) => tx.kind === "close" && tx.result === "confirmed",
        )?.returnsAtomic,
      },
      winner: winner?.signature,
      sends: sale.salesSent ?? sales.length,
      sendsExpired: sale.salesExpired,
      sendsFailedOnChain: sale.salesFailed,
      failedOnChain: failed.length,
      expired: expired.length,
      totalMs,
      firstQuoteLamports: first?.quote?.expectedOutLamports,
      receivedSol: token.receivedSol,
      expectedSol: token.expectedSol,
      shortfallBps: token.shortfallBps,
      tipLamports: sale.txs
        .filter((tx) => tx.result === "confirmed")
        .reduce((total, tx) => total + (tx.tipLamports ?? 0), 0),
      ceilingBps: token.ladder?.at(-1),
      reachedCeiling: sales.some(
        (tx) => tx.slippageBps === token.ladder?.at(-1),
      ),
      left: sale.leaving,
      doubleSale: sale.doubleSale,
      transactions: sale.txs.map((tx) => ({
        kind: tx.kind,
        sequence: tx.sequence,
        child: tx.operationId,
        step: tx.rung,
        slippageBps: tx.slippageBps,
        quote: tx.quote,
        preparedAt: tx.preparedAt,
        sentAt: tx.sentAt,
        channels: tx.channels,
        signature: tx.signature,
        others: tx.others,
        result: tx.result,
        resultAt: tx.resultAt,
        slot: tx.slot,
        error: tx.error?.slice(0, 200),
      })),
    },
  });
  if (double)
    notify({
      type: "operation-attention",
      level: "error",
      wallet: op.wallet,
      pool: op.input.pool,
      position: op.input.position,
      title: "Duas vendas da mesma conta temporária confirmaram",
      details: [
        `${op.summary}: duas tentativas da venda isolada foram finalizadas sem erro. A conta temporária recebeu tokens além dos desta retirada (alguém enviou o mesmo token para ela).`,
        "Confira as duas transações no histórico.",
      ],
      signature: sale.doubleSale![1],
      subject: `${op.id}:isolated-double:${token.mint}`,
    });
  if (!winner) {
    // A historical transaction can still have paid an embedded tip.
    const paid = sale.txs
      .filter((tx) => tx.result === "confirmed")
      .reduce((total, tx) => total + (tx.tipLamports ?? 0), 0);
    if (paid > 0)
      notify({
        type: "operation-attention",
        level: "warning",
        wallet: op.wallet,
        pool: op.input.pool,
        position: op.input.position,
        title: `Venda isolada encerrada sem vender: ${(paid / 1e9).toFixed(3)} SOL de gorjeta pagos`,
        details: [
          `${op.summary}: ${sale.leaving?.reason ?? "a venda isolada foi encerrada."}`,
          `A gorjeta de envio é paga quando a transação entra no bloco: ${(paid / 1e9).toFixed(3)} SOL (criação da conta temporária${paid > SALE_ISOLATED_TIP_LAMPORTS ? " e devolução dos tokens" : ""}), sem venda por este caminho.`,
          `Os tokens voltaram para a conta normal da carteira${sale.leaving?.to === "pause" ? " e a venda está pausada" : " e a venda segue pelo caminho comum"}.`,
        ],
        subject: `${op.id}:isolated-unsold:${token.mint}`,
      });
    return;
  }
  /** Tips actually paid: of every transaction that entered a block
   * without error (a tip is part of the transaction). */
  const tips = sale.txs
    .filter((tx) => tx.result === "confirmed")
    .reduce((total, tx) => total + (tx.tipLamports ?? 0), 0);
  const seconds =
    totalMs === undefined ? undefined : Math.round(totalMs / 100) / 10;
  notify({
    type: "operation-attention",
    level: "info",
    wallet: op.wallet,
    pool: op.input.pool,
    position: op.input.position,
    title: `Venda isolada: vendido no envio ${winner.sequence} com ${percent(winner.slippageBps)} de slippage`,
    details: [
      token.receivedSol !== undefined
        ? tips > 0
          ? `A venda rendeu ${token.receivedSol.toFixed(6)} SOL. Após gorjetas de ${(tips / 1e9).toFixed(3)} SOL, restaram ${(token.receivedSol - tips / 1e9).toFixed(6)} SOL antes das taxas de rede.`
          : `A venda rendeu ${token.receivedSol.toFixed(6)} SOL antes das taxas de rede.`
        : "",
      `${countOf(sales.length, "envio", "envios")}${seconds === undefined ? "" : ` em ${seconds} s desde o início da saída`}; ${failed.length} falharam na rede (só a taxa de rede de cada uma) e ${expired.length} expiraram sem custo.`,
      tips > 0
        ? "Conta temporária fechada, aluguel devolvido."
        : "Sem gorjeta da Jupiter. Conta temporária fechada, aluguel devolvido.",
    ].filter(Boolean),
    signature: winner.signature,
    subject: `${op.id}:isolated-sold:${token.mint}`,
  });
}

/** The closing of a temporary account keeps failing to enter a block: the
 * owner is told where the tokens are and that it goes on trying. */
export async function reportIsolatedStuck(
  op: Operation,
  token: ZapToken,
  send?: (event: NotificationEvent) => void,
) {
  const sale = token.isolated;
  if (!sale) return;
  const notify = send ?? (await import("./notify")).notify;
  notify({
    type: "operation-attention",
    level: "warning",
    wallet: op.wallet,
    pool: op.input.pool,
    position: op.input.position,
    title: "Venda isolada: a conta temporária ainda não fechou",
    details: [
      `${op.summary}: ${sale.closeFailures ?? 0} tentativas seguidas de devolver ${token.amount} de ${token.mint.slice(0, 4)}…${token.mint.slice(-4)} para a conta normal da carteira não se concluíram (não entraram em um bloco ou foram recusadas na simulação).`,
      ...(token.lastRefusal ? [`Último motivo: ${token.lastRefusal}`] : []),
      `O token continua seu, numa conta temporária da própria carteira (${sale.account}). Nada dele é vendido enquanto isso.`,
      "Sigo tentando, uma vez a cada 5 minutos, com o cofre desbloqueado. Confira o RPC e o saldo em SOL da carteira (a transação paga taxa de rede).",
    ],
    subject: `${op.id}:isolated-stuck:${token.mint}`,
    operation: { id: op.id, zapOut: true },
  });
}

/** How often the service looks for temporary accounts left behind. */
export const ISOLATED_JANITOR_INTERVAL_MS = 20_000;
/** How often the wallet's operations are read whole again: no open account
 * depends only on what this process remembers. */
export const ISOLATED_JANITOR_RELIST_MS = 3 * 60_000;
export type IsolatedJanitorDependencies = {
  /** The unlocked vault; null while it is locked. */
  vault: () => { wallet: string; grant: string } | null;
  /** Every operation of the wallet: read once, when the service first
   * looks at a wallet (accounts left by an engine that died). */
  operations: (wallet: string) => Promise<Operation[]>;
  /** One operation, by id: all it reads between two looks. */
  get: (wallet: string, id: string) => Promise<Operation | null>;
  /** A recovery job of this process is working on the operation. */
  active: (id: string) => boolean;
  /** Settles, empties back and closes (zap-out, settleIsolatedAccounts).
   * `recent`: only reads again the accounts of records closed not long
   * ago, opening one that is on chain with tokens. */
  settle: (op: Operation, grant: string, recent?: boolean) => Promise<unknown>;
  /** A record closed recently enough to be read again (zap-out). */
  recentlyClosed?: (op: Operation) => boolean;
  log: (message: string) => void;
};
const opensAccount = (op: Operation) =>
  !!op.zapOut?.tokens.some((token) => isolatedOpen(token));
/** Every temporary account is found from the records alone (each is
 * written before its creation is signed): an operation with one that is
 * not proven gone and with no job of this process working on it (stopped,
 * paused, cancelled, or left "running" by an engine that died) has it
 * emptied back to the wallet's own account and closed. It never funds and
 * never sells.
 *
 * It works with the switch off too (accounts opened while it was on). The
 * wallet's operations are listed at its first look and again every
 * ISOLATED_JANITOR_RELIST_MS; in between it reads only the operations known
 * to have such an account (the sale's own cycle registers each one once
 * its record is written), and nothing at all when there is none. */
export function createIsolatedJanitor(d: IsolatedJanitorDependencies) {
  let busy = false;
  /** The wallet whose records were read whole. */
  let scanned: string | undefined;
  let listedAt = 0;
  /** Seen without a job at the previous look: one being attached right now
   * is not an orphan. */
  let idle = new Set<string>();
  async function tick() {
    const done: string[] = [];
    if (busy) return done;
    busy = true;
    try {
      const vault = d.vault();
      if (!vault) return done;
      const { wallet } = vault;
      const now = Date.now();
      if (
        scanned !== wallet ||
        !(now - listedAt < ISOLATED_JANITOR_RELIST_MS)
      ) {
        for (const op of await d.operations(wallet)) {
          if (op.wallet !== wallet) continue;
          if (opensAccount(op)) noteIsolatedOpen(wallet, op.id);
          // Said to be gone not long ago: read once more at each whole
          // reading (a node that answered with old data may have been
          // believed). One that is there with tokens is opened again.
          else if (d.recentlyClosed?.(op) && !d.active(op.id))
            try {
              await d.settle(op, vault.grant, true);
            } catch (error) {
              d.log(
                `[venda isolada] ${op.id}: conta fechada não pôde ser conferida de novo (${error instanceof Error ? error.message : String(error)}).`,
              );
            }
        }
        scanned = wallet;
        listedAt = now;
      }
      const open: Operation[] = [];
      for (const id of [...knownIsolatedOpen(wallet)]) {
        const op = await d.get(wallet, id);
        if (!op || !opensAccount(op)) forgetIsolatedOpen(wallet, id);
        else if (!d.active(id)) open.push(op);
      }
      const seen = idle;
      idle = new Set(open.map((op) => op.id));
      for (const op of open) {
        if (!seen.has(op.id)) continue;
        try {
          await d.settle(op, vault.grant);
          done.push(op.id);
        } catch (error) {
          d.log(
            `[venda isolada] ${op.id}: conta temporária ainda não devolvida (${error instanceof Error ? error.message : String(error)}).`,
          );
        }
      }
      return done;
    } finally {
      busy = false;
    }
  }
  return { tick };
}
