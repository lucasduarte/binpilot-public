import Decimal from "decimal.js";
import {
  PROTECTIVE_DOUBTFUL_TO_CLIMB,
  PROTECTIVE_DOUBT_WINDOW_MS,
  classifySaleFailure,
  doubtsMayClimb,
} from "./protective-sale";
import { estimateKeptSol } from "./kept-tokens";
import { noteRefusal } from "./operation-log";
import { isFeesAboveSale } from "./fees-above-policy";
import { heldAtomic, withdrawalSlot } from "./sale-at-confirmed";
import { agreedDust, outputAtomic } from "./sale-dust";
import { logSwallowed } from "./diagnostic-log";
import { atomicAmount, type ZapToken } from "./zap-out";
import type { ZapAttemptBase } from "./zap-out-cycle";
import type { Operation } from "./types";
/** A refusal that says the wallet lacks what the sale would spend (Jupiter
 * building the swap, the simulation, the network). It may be SOL for the
 * fees as well: only the token balance read on chain decides. */
const LACKS_FUNDS = /insufficient (funds|balance)|saldo insuficiente/i;
/** Notice, once per sale, that the price refused the approved slippage and
 * the sale goes on with a wider one. */
async function reportClimb(op: Operation, token: ZapToken) {
  const next = token.ladder?.[token.rung || 0];
  (await import("./notify")).notify({
    type: "operation-attention",
    level: "warning",
    wallet: op.wallet,
    pool: op.input.pool,
    position: op.input.position,
    title: "Venda recusada pelo mercado: vendendo com tolerância maior",
    details: [
      `${op.summary}: a venda não coube na slippage de ${(token.ladder?.[0] ?? op.input.slippageBps) / 100}%.${next ? ` Seguindo com ${next / 100}%` : " Seguindo com tolerância maior"} e, se preciso, mais, até vender. O resultado vem no aviso final.`,
    ],
    subject: `${op.id}:climbed:${token.mint}`,
  });
}
/** How an attempt that does not sell ends (zap-out.ts, runZapOut): the
 * tokens gone from the wallet, the next attempt on the ladder, dust. */
export function zapAttemptOutcomes(a: ZapAttemptBase) {
  const { op, d, out, dollar, protective, save, token } = a;
  /** The sale was refused for lack of funds: the wallet may no longer
   * hold these tokens (the owner sold or moved them outside this sale).
   * Read on chain, from a bank at or after the withdrawal (heldAtomic):
   * none left, the token is done with nothing to sell; fewer left, the
   * sale is of what is left. Unreadable, all of them there (it was SOL for
   * the fees), or amounts not final yet: undefined, the refusal goes on
   * as any other. Never more than the sale was sized from, and never cut
   * down to the wallet's balance of a token a live Auto Grid holds ("Fechar
   * e vender" sells a token another grid uses, only what its own withdrawal
   * received). */
  const leftTheWallet = async (reason: string) => {
    if (!LACKS_FUNDS.test(reason) || op.zapOut?.provisional) return undefined;
    const slot = withdrawalSlot(op);
    if (!slot) return undefined;
    const held = await heldAtomic(d.connection(), op.wallet, token.mint, slot);
    if (held === null) return undefined;
    const unit = new Decimal(10).pow(token.decimals);
    const sized = new Decimal(token.amount).mul(unit);
    if (
      !sized.isFinite() ||
      sized.lte(0) ||
      new Decimal(held.toString()).gte(sized)
    )
      return undefined;
    // Fewer left of a token a live Auto Grid of the wallet holds: what is
    // left may be that grid's, so the sale is never cut down to it; the
    // refusal goes on as any other (the sale pauses, nothing more sold).
    if (held > 0n && (await d.sharedWithGrid?.(op, token.mint)) === true)
      return undefined;
    const before = structuredClone(op);
    const left = new Decimal(held.toString()).div(unit).toFixed();
    token.outside = {
      at: new Date(Date.now()).toISOString(),
      amount: token.amount,
      held: left,
    };
    token.operationId = undefined;
    token.paused = false;
    token.pauseReason = undefined;
    token.lastRefusal = reason.slice(0, 300);
    const name = `${token.mint.slice(0, 4)}…${token.mint.slice(-4)}`;
    if (held === 0n) {
      token.completed = true;
      op.zapOut!.message = `${name} não está mais na carteira (vendido ou movido fora desta venda): nada a vender.`;
    } else {
      // A smaller sale is a new one: its attempts and its clocks start over.
      token.amount = left;
      token.attempts = 0;
      token.lastStepSince = undefined;
      token.stalledSince = undefined;
      token.idleSince = undefined;
      op.zapOut!.message = `${name}: a carteira tem só ${left} dos ${token.outside.amount} a vender (o resto saiu fora desta venda); vendendo o que restou.`;
    }
    return save(before);
  };
  /** A protective attempt that did not sell (and provably never will) is
   * abandoned. Only a refusal by the market moves to the next step; anything
   * else (provider, network, an expired quote) repeats the same one. */
  const nextAttempt = async (
    reason: string,
    kind = classifySaleFailure(reason),
  ) => {
    const gone = await leftTheWallet(reason);
    if (gone) return gone;
    const before = structuredClone(op);
    token.operationId = undefined;
    token.idleSince = new Date(Date.now()).toISOString();
    token.lastRefusal = reason.slice(0, 300);
    // Doubts count on one step, inside a time window: a transient failure
    // in between neither counts nor clears them (a provider flapping does
    // not erase what the market may have said), but old ones expire.
    const now = Date.now();
    const fresh =
      token.doubtSince !== undefined &&
      now - Date.parse(token.doubtSince) <= PROTECTIVE_DOUBT_WINDOW_MS;
    const doubts =
      kind === "doubtful" ? (fresh ? token.doubts || 0 : 0) + 1 : 0;
    if (!token.ladder?.length) {
      // An attempt created before the ladder (bound to the old floor): what
      // refused it says nothing about the ladder's first step.
      token.stalledSince = undefined;
    } else if (
      kind === "market" ||
      (doubts >= PROTECTIVE_DOUBTFUL_TO_CLIMB &&
        doubtsMayClimb(token.ladder, token.rung || 0))
    ) {
      token.rung = Math.min((token.rung || 0) + 1, token.ladder.length);
      token.doubts = 0;
      token.doubtSince = undefined;
      token.stalledSince = undefined;
      // A manual Zap Out or a take profit that leaves the slippage it was
      // approved with: the owner is told once (a protective sale has its
      // own notices, and "taxas ao sair por cima" says the step it sold on
      // in its one notice per collection).
      if (!protective && !token.climbNotified && !isFeesAboveSale(op)) {
        token.climbNotified = true;
        const saved = await save(before);
        if (saved === op)
          try {
            await (d.climbed ?? reportClimb)(op, token);
          } catch (error) {
            logSwallowed("zap-out:nextAttempt", error);
            /* a notice never affects the sale */
          }
        return saved;
      }
    } else {
      if (kind === "doubtful") {
        token.doubts = doubts;
        if (doubts === 1) token.doubtSince = new Date(now).toISOString();
      }
      token.stalledSince ??= token.idleSince;
    }
    return save(before);
  };
  /** Dust (sale-dust.ts): selling would pay less than sending costs. The
   * token is done with nothing sold and stays in the wallet; the Zap Out
   * goes on (and completes) without a pause or another attempt. Only for
   * an attempt that was never signed. */
  const leaveDust = async (expected: bigint, source: "quote" | "estimate") => {
    const before = structuredClone(op);
    const expectedOutput = new Decimal(expected.toString())
      .div(new Decimal(10).pow(out.decimals))
      .toFixed();
    noteRefusal("zap-out", "sale-dust", {
      operation: op.id,
      rule: op.input.exitRuleId,
      position: op.input.position,
      mint: token.mint,
      expected: { amount: token.amount, decimals: token.decimals },
      read: { expectedOutput, output: out.name, source },
    });
    token.completed = true;
    token.dust = {
      at: new Date(Date.now()).toISOString(),
      expectedOutput,
      source,
    };
    token.operationId = undefined;
    token.paused = false;
    token.pauseReason = undefined;
    op.zapOut!.message = `${token.mint.slice(0, 4)}…${token.mint.slice(-4)}: poeira (${token.amount}, cerca de ${expectedOutput} ${out.name}), deixada na carteira: vender custaria mais que o valor.`;
    return save(before);
  };
  /** Dust only when every valuation at hand agrees (agreedDust): the fresh
   * quote (absent when none came back), the approved review's value of
   * this amount and the withdrawal's reference price. Any one worth more,
   * or too few of them, and the sale goes on as ever (ladder, retry,
   * pause). */
  const dustAgreed = (quote?: bigint) => {
    const estimate = outputAtomic(
      estimateKeptSol(
        op.events || [],
        token.mint,
        token.amount,
        ...(dollar ? (["USDC"] as const) : []),
      ),
      out.decimals,
    );
    // The review quoted `amountAtomic`; its value is scaled to the amount
    // this sale sells (a receipt may differ from the review).
    let preview: bigint | undefined;
    const row = op.exitPreview?.tokens.find((t) => t.mint === token.mint);
    const quoted = outputAtomic(row?.expectedOutputSol, out.decimals);
    if (
      row &&
      quoted !== undefined &&
      /^[1-9]\d*$/.test(row.amountAtomic ?? "")
    )
      try {
        preview =
          (quoted * BigInt(atomicAmount(token))) / BigInt(row.amountAtomic!);
      } catch {
        preview = undefined;
      }
    const lead = agreedDust(
      { quote, preview, estimate },
      out,
      op.input.priorityFeeLamports,
    );
    return lead === undefined
      ? undefined
      : leaveDust(lead, quote !== undefined ? "quote" : "estimate");
  };
  return { leftTheWallet, nextAttempt, dustAgreed };
}
