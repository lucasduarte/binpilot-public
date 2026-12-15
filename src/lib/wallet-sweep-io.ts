import { PublicKey, type Connection } from "@solana/web3.js";
import {
  getAssociatedTokenAddressSync,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import { quoteExitToken } from "./jupiter";
import { JupiterDeferredError, jupiterUsage } from "./jupiter-budget";
import { jupiterOptionalFloor } from "./jupiter-quota";
import {
  jupiterPrices,
  verifiedMarketPrices,
  type MarketPrices,
} from "./jupiter-prices";
import { rpc } from "./meteora";
import { simulationRefusal } from "./protective-sale";
import { operationsUpdatedSince } from "./store";
import { SOL } from "./tokens";
import type { Operation } from "./types";
import {
  estimateLamports,
  type SweepHolding,
  type SweepQuoteResult,
} from "./wallet-sweep";

/** "Vender tudo para SOL": the readings the sweep makes outside its own swap
 * operations (engine process only). Decisions are in wallet-sweep.ts; signing
 * goes through ordinary swap operations. */

type ParsedAccount = {
  mint?: unknown;
  owner?: unknown;
  state?: unknown;
  tokenAmount?: { amount?: unknown; decimals?: unknown };
};
/** The wallet's fungible balances, SPL Token and Token-2022, one per mint:
 * its associated token account, the only account a Jupiter order sells
 * from. Balances in any other account of the wallet are counted in `other`
 * and left alone. */
export async function readWalletTokens(
  wallet: string,
  connection: Pick<Connection, "getParsedTokenAccountsByOwner"> = rpc(),
): Promise<{ holdings: SweepHolding[]; other: number }> {
  const owner = new PublicKey(wallet);
  const programs = [
    { id: TOKEN_PROGRAM_ID, name: "spl-token" as const },
    { id: TOKEN_2022_PROGRAM_ID, name: "token-2022" as const },
  ];
  // In sequence: two reads, and the RPC scheduler is shared with monitors.
  const holdings: SweepHolding[] = [];
  let other = 0;
  for (const program of programs) {
    const response = await connection.getParsedTokenAccountsByOwner(
      owner,
      { programId: program.id },
      "confirmed",
    );
    for (const row of response.value) {
      const data = row.account.data as {
        parsed?: { type?: unknown; info?: ParsedAccount };
      };
      const info = data?.parsed?.info;
      const amount = info?.tokenAmount?.amount;
      const decimals = info?.tokenAmount?.decimals;
      if (
        data?.parsed?.type !== "account" ||
        typeof info?.mint !== "string" ||
        info.owner !== wallet ||
        typeof amount !== "string" ||
        !/^\d+$/.test(amount) ||
        typeof decimals !== "number" ||
        !Number.isInteger(decimals) ||
        decimals < 0 ||
        decimals > 30
      )
        continue;
      if (BigInt(amount) <= 0n) continue;
      let associated: PublicKey;
      try {
        associated = getAssociatedTokenAddressSync(
          new PublicKey(info.mint),
          owner,
          true,
          program.id,
        );
      } catch {
        continue;
      }
      if (!associated.equals(row.pubkey)) {
        if (info.mint !== SOL) other++;
        continue;
      }
      holdings.push({
        mint: info.mint,
        account: row.pubkey.toBase58(),
        program: program.name,
        amountAtomic: amount,
        decimals,
        ...(info.state === "frozen" ? { frozen: true } : {}),
        ...(Number.isSafeInteger(row.account.lamports)
          ? { rentLamports: row.account.lamports }
          : {}),
      });
    }
  }
  return { holdings, other };
}

/** SOL value of each balance from the panel's price source (one request per
 * 50 mints); a mint without a price, or with other decimals, is left out. */
export async function sweepEstimates(
  holdings: SweepHolding[],
  prices: typeof jupiterPrices = jupiterPrices,
) {
  const mints = holdings.map((h) => h.mint).filter((mint) => mint !== SOL);
  if (!mints.length) return {};
  return estimatesFrom(holdings, (await prices([SOL, ...mints])).prices);
}
/** Mint → US$ value of the held balance, from Jupiter prices; a token with no
 * usable price is left out (unknown). For the dollar sweep's dust floor. */
export async function holdingValuesUsd(
  holdings: SweepHolding[],
  prices: typeof jupiterPrices = jupiterPrices,
): Promise<Record<string, number>> {
  if (!holdings.length) return {};
  const { prices: result } = await prices(holdings.map((h) => h.mint));
  const values: Record<string, number> = {};
  for (const holding of holdings) {
    const price = result[holding.mint];
    if (
      !price ||
      price.decimals !== holding.decimals ||
      !Number.isFinite(price.usd) ||
      price.usd <= 0 ||
      !/^\d+$/.test(holding.amountAtomic)
    )
      continue;
    values[holding.mint] =
      (Number(holding.amountAtomic) / 10 ** holding.decimals) * price.usd;
  }
  return values;
}
/** The same estimates from prices proven recent only: each price's slot is
 * compared with the chain's own (verifiedMarketPrices, the rule the PnL
 * uses), and a price that is old, ahead of the chain or of unknown age is
 * left out, the token's or SOL's. For decisions that cannot be undone. */
export async function freshSweepEstimates(
  holdings: SweepHolding[],
  prices: typeof jupiterPrices = jupiterPrices,
  connection: Pick<Connection, "getSlot"> = rpc(),
) {
  const mints = holdings.map((h) => h.mint).filter((mint) => mint !== SOL);
  if (!mints.length) return {};
  const [result, slot] = await Promise.all([
    prices([SOL, ...mints]),
    connection.getSlot("confirmed"),
  ]);
  return estimatesFrom(
    holdings,
    verifiedMarketPrices(result.prices, slot).prices,
  );
}
function estimatesFrom(holdings: SweepHolding[], result: MarketPrices) {
  const sol = result[SOL]?.decimals === 9 ? result[SOL].usd : undefined;
  const estimates: Record<string, string> = {};
  for (const holding of holdings) {
    const price = result[holding.mint];
    if (!price || price.decimals !== holding.decimals) continue;
    const lamports = estimateLamports(
      holding.amountAtomic,
      holding.decimals,
      price.usd,
      sol,
    );
    if (lamports !== undefined) estimates[holding.mint] = lamports;
  }
  return estimates;
}

/** A quote that did not arrive says nothing about the route: quota, the
 * provider down, the API key, a protective exit holding the quota. */
const UNAVAILABLE =
  /Limite de consultas|recusou a chave|Configure a chave|HTTP 5\d\d|HTTP 429|adiada|timeout|timed out|aborted|fetch failed/i;
/** The only answers that say there is no route (jupiter.ts, quoteExitToken):
 * an order Jupiter refused as such, or one without usable amounts. */
const NO_ROUTE =
  /^(Rota de saída para (SOL|USDC) indisponível\.|Rota de saída indisponível na Jupiter \(HTTP 4\d\d\)\.|Cotação de saída incompleta\.)$/;
/** One quote of the whole balance to SOL, counted as the sweep's. Never
 * throws: a refusal is part of the review. An error that is neither a known
 * "no route" nor a quote that did not arrive is `failed`: the token is left
 * out, never called routeless (that would offer it for burning). */
export async function sweepQuote(
  mint: string,
  amountAtomic: string,
  slippageBps: number,
  priorityFeeLamports: number,
  quote: typeof quoteExitToken = quoteExitToken,
  /** What the whole balance is sold into: SOL (the sweep, as ever) or, for
   * the dollar world's sale, USDC. */
  outputMint: string = SOL,
): Promise<SweepQuoteResult> {
  try {
    const result =
      outputMint === SOL
        ? await quote(
            mint,
            amountAtomic,
            slippageBps,
            priorityFeeLamports,
            "sweep",
          )
        : await quote(
            mint,
            amountAtomic,
            slippageBps,
            priorityFeeLamports,
            "sweep",
            outputMint,
          );
    return {
      ok: true,
      expectedOutputAtomic: result.expectedOutputAtomic,
      minimumOutputAtomic: result.minimumOutputAtomic,
      priceImpactPercent: result.priceImpactPercent,
    };
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Cotação indisponível.";
    const unavailable =
      error instanceof JupiterDeferredError ||
      !(error instanceof Error) ||
      error.name === "TimeoutError" ||
      error.name === "AbortError" ||
      error instanceof TypeError ||
      UNAVAILABLE.test(message);
    return {
      ok: false,
      kind: unavailable
        ? "unavailable"
        : NO_ROUTE.test(message)
          ? "no-route"
          : "failed",
      reason: message.split("\n")[0].slice(0, 120),
    };
  }
}
export const sweepUsage = () => {
  const usage = jupiterUsage();
  return {
    // What the gate would see: unanswered requests are spent.
    remaining: usage.remaining - usage.pending,
    // What a sweep request must leave in this bucket (14 of 60, 8 of 10).
    reserve: jupiterOptionalFloor(usage.limit, "sweep"),
    limit: usage.limit,
    protectiveExits: usage.protectiveExits,
  };
};
/** Slack on the cursor: a write stamped just before the previous read. */
const CHANGES_MARGIN_MS = 5000;
/** The wallet's operations written since `sinceMs`: the cheap re-check
 * between the sales of one sweep (the whole history is read once). */
export const sweepOperationChanges = (
  wallet: string,
  sinceMs: number,
  read: typeof operationsUpdatedSince = operationsUpdatedSince,
) => read(wallet, new Date(sinceMs - CHANGES_MARGIN_MS).toISOString());

const sweepState = globalThis as unknown as {
  binpilotSweepHolder?: { who: "manual" | "auto" };
  /** When a manual sweep last found the automatic one holding. */
  binpilotSweepTurnAt?: number;
};
/** A manual sweep asks the automatic pass for its turn for this long: the
 * pass stops after the token it is selling (wallet-sweep-auto.ts). */
export const SWEEP_TURN_MS = 90_000;
/** Whether a manual "Vender tudo para SOL" is waiting for the automatic
 * pass to give way. */
export const sweepTurnRequested = (now = Date.now()) => {
  const at = sweepState.binpilotSweepTurnAt;
  return at !== undefined && now >= at && now - at < SWEEP_TURN_MS;
};
/** Who is sweeping now, if anyone: the manual "Vender tudo para SOL" (its
 * review or its sales) or a pass of the automatic sweep. */
export const sweepHolder = () => sweepState.binpilotSweepHolder?.who;
/** One sweep at a time in the engine, manual or automatic, and one holder
 * at a time: a second manual hold (a second 🧹 tap racing the first) is
 * refused like the automatic one, so two manual sweeps never quote and sell
 * together on the same Jupiter bucket. Only a manual hold refused by the
 * automatic sweep asks it for its turn (sweepTurnRequested); `sweepHolder`
 * tells the caller which one refused it. Returns the release (safe to call
 * twice), or undefined when refused. */
export function holdSweep(who: "manual" | "auto", now = Date.now()) {
  const current = sweepState.binpilotSweepHolder;
  if (current) {
    // The manual one asks the pass for its turn: it gives way after its
    // token.
    if (who === "manual" && current.who === "auto")
      sweepState.binpilotSweepTurnAt = now;
    return undefined;
  }
  if (who === "manual") sweepState.binpilotSweepTurnAt = undefined;
  const holder = { who };
  sweepState.binpilotSweepHolder = holder;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (sweepState.binpilotSweepHolder === holder)
      sweepState.binpilotSweepHolder = undefined;
  };
}

/** Why a sweep sale that failed on chain was refused, in the words the
 * protective sale's classifier reads (protective-sale.ts): the error and the
 * program logs of the finalized transaction. Undefined when the chain does
 * not prove the failure (nothing is learned about the market then). */
export async function sweepChainRefusal(
  op: Operation,
  slippageBps: number,
  connection: Pick<Connection, "getTransaction"> = rpc(),
) {
  const signature = [...op.steps]
    .reverse()
    .find((step) => step.signature && step.status === "failed")?.signature;
  if (!signature) return undefined;
  const tx = await connection.getTransaction(signature, {
    commitment: "finalized",
    maxSupportedTransactionVersion: 0,
  });
  if (!tx?.meta?.err) return undefined;
  return `Swap recusado na rede no degrau de ${slippageBps / 100}% de slippage: ${simulationRefusal(tx.meta.err, tx.meta.logMessages)}`;
}
