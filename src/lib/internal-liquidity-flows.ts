import Decimal from "decimal.js";
import { SOL } from "./tokens";
import { quoteOfPool, type Quote } from "./quote";
import {
  epochOfSlot,
  recordedTransferFees,
  transferFeeRaw,
} from "./token-transfer-tax";
import type { Operation, LedgerEvent } from "./types";
import type { IndexedPositionEvent, PositionHistory } from "./position-pnl";

export interface ExternalLiquidityFlows {
  deposits: { x: string; y: string; usd: string; sol?: string };
  withdrawals: { x: string; y: string; usd: string; sol?: string };
  internalSignatures: string[];
  /** `sol` is absent in the dollar world (no SOL basis there). */
  transferTaxes?: { x: string; y: string; usd: string; sol?: string };
  /** The SOL of the flows above that is an estimate, not a recorded figure:
   * the flow's USD at the average SOL price Meteora itself used for the
   * whole flow (its total SOL over its total USD). Only the external
   * withdrawals are ever estimated; the SOL basis of the deposits (what a
   * percent and a TP/SL decide on) is exact or absent: SOL deposited plus
   * each token deposited at the pool price of its own deposit (the bot's
   * receipt or build price). */
  estimated?: { withdrawalsSol?: true };
  /** What the PnL value adds for the blocks of an episode (a reshape in
   * blocks, a wide Auto Grid's rebalance): the change in value of what one
   * block handed to the wallet and a later one put back, between the two
   * (positive when the price rose). Meteora values each block at its own
   * moment, so without it the PnL would leave that change out for good
   * after a stop and a resume hours later. Absent when nothing moved. `sol`
   * is absent in the dollar world. */
  transitChange?: { usd: string; sol?: string };
  /** The capital each block of an episode took out of the position (what it
   * handed to the wallet beyond what it put back, `remove`) or put back in
   * (`add`), at the slot of the block and the value of its own events: the
   * APR weights it like an external flow (the blocks' own events are
   * internal). `sol` is absent when that value has no SOL price. */
  transitFlows?: {
    kind: "add" | "remove";
    slot: number;
    usd: string;
    sol?: string;
    /** `sol` at an estimated SOL price (not of the block's own moment). */
    estimated?: true;
  }[];
  reason?: string;
  valid: boolean;
}
const pending =
  "Há redistribuição de liquidez sem recibo reconciliado. O PnL aguarda a conferência dos movimentos internos; os saldos continuam disponíveis.";
const unprovenTax =
  "O saldo líquido da redistribuição difere da sobra bruta, mas o recibo não comprova a taxa de transferência efetivamente cobrada. O PnL aguarda essa comprovação.";
const unpricedTax =
  "A taxa de transferência da redistribuição foi comprovada, mas falta cotação histórica verificada para descontar o imposto do PnL em USD e SOL.";
const unverifiedBlocks =
  "Os blocos executados têm movimentos registrados, mas o titular e a faixa original da posição ainda precisam ser verificados após a redistribuição parcial. O PnL aguarda essa conferência.";
export const untaxedTransferReason =
  "A Meteora lista o valor bruto de uma retirada ou coleta de token com taxa de transferência, e a carteira recebe o líquido: sem recibo que comprove a taxa cobrada, ela não foi descontada e o PnL pode estar acima do que chegou à carteira.";
export const unpricedTransitReason =
  "Uma redistribuição em blocos pôs de volta na posição o que tinha ficado na carteira, mas falta a cotação de um dos blocos: a variação de preço nesse meio tempo não está no PnL.";
export const estimatedTransitReason =
  "O que uma redistribuição em blocos pôs de volta na posição está avaliado em SOL por estimativa: falta a cotação do SOL do momento de um dos blocos.";
export const internalSolBasisReason =
  "O lucro absoluto em SOL está disponível, mas o aporte e o percentual em SOL aguardam a cotação histórica da redistribuição. O capital reutilizado não será contado como novo aporte.";
const finite = (text: string) => {
  const value = new Decimal(text);
  if (!value.isFinite() || value.isNegative()) throw new Error(pending);
  return value;
};
const safeCost = (value: number | undefined) => {
  if (!Number.isSafeInteger(value) || value! < 0) throw new Error(pending);
  return new Decimal(value!);
};
const subtract = (total: string, internal: Decimal) => {
  const result = finite(total).minus(internal);
  // The indexed API can serialize tiny floating point residue.
  if (result.lt(Decimal.max("0.000000001", internal.abs().mul("1e-12")).neg()))
    throw new Error(pending);
  // The API sums in floating point: a total of 436 209 tokens carries error
  // of the size of its last digits (6e-11 of a token here), which made a
  // pure SOL deposit look like a mixed one and dropped its SOL basis. What
  // is left of a total within 1e-14 of it is that error, not a token amount
  // (a real residual, even one base unit, is far above it).
  const noise = Decimal.max(finite(total), internal.abs()).mul("1e-14");
  return result.lte(noise) ? "0" : result.toFixed();
};
function liquiditySteps(op: Operation) {
  if (op.input.action === "reshape" && op.details.reshapeMode === "blocks") {
    if (
      op.details.reshapeAtomic !== false ||
      !Number.isSafeInteger(op.input.minBin) ||
      !Number.isSafeInteger(op.input.maxBin) ||
      op.input.minBin! > op.input.maxBin! ||
      op.input.maxBin! - op.input.minBin! + 1 > 1400 ||
      op.steps.some((step, index) => {
        const block = step.reshapeBlock;
        return (
          step.index !== index ||
          !block ||
          !["setup", "liquidity"].includes(block.kind) ||
          !Number.isSafeInteger(block.minBin) ||
          !Number.isSafeInteger(block.maxBin) ||
          block.minBin > block.maxBin ||
          block.minBin < op.input.minBin! ||
          block.maxBin > op.input.maxBin! ||
          (block.kind === "liquidity" &&
            op.input.reshapeMode !== "sides" &&
            block.maxBin - block.minBin + 1 > 35)
        );
      })
    )
      throw new Error(pending);
    const steps = op.steps.filter(
      (step) => step.reshapeBlock?.kind === "liquidity",
    );
    const signatures = steps.flatMap((step) =>
      step.signature ? [step.signature] : [],
    );
    if (
      !steps.length ||
      op.details.reshapeBlockCount !== steps.length ||
      new Set(signatures).size !== signatures.length
    )
      throw new Error(pending);
    return steps;
  }
  if (op.input.action === "reposition") {
    // The rebalance (withdraw + redeposit) is always the final transaction;
    // packing only merges earlier bin-array setups, never splits it. Setup
    // transactions move no liquidity: their receipts are costs.
    if (
      !op.steps.length ||
      op.steps.some((step, index) => step.index !== index)
    )
      throw new Error(pending);
    return [op.steps[op.steps.length - 1]];
  }
  if (op.input.action !== "reshape" || op.details.reshapeAtomic !== true)
    return op.steps;
  const setup = op.details.reshapeSetupTransactions;
  if (
    typeof setup !== "number" ||
    !Number.isSafeInteger(setup) ||
    setup < 0 ||
    setup !== op.steps.length - 1 ||
    op.steps.some((step, index) => step.index !== index)
  )
    throw new Error(pending);
  return [op.steps[setup]];
}
function uncertainBlock(op: Operation) {
  const steps = [
    ...liquiditySteps(op),
    ...(op.previousAttempts || []).filter(
      (step) => step.reshapeBlock?.kind !== "setup",
    ),
  ];
  return steps.some((step) => {
    if (["submitted", "unknown"].includes(step.status)) return true;
    // Sending persists these fields before broadcast. A signed successor with
    // none of them has never been sent, including when its queue is cancelled.
    const broadcast = !!(
      step.submittedAt ||
      step.lastBroadcastAt ||
      step.broadcastAttempts
    );
    return (
      (step.status === "ready" && (!!step.signature || broadcast)) ||
      (step.status === "signed" && broadcast)
    );
  });
}
/** SOL per USD of a whole indexed flow: Meteora's own total SOL over its
 * total USD, i.e. the average price it valued the flow at. */
function averageSolRate(flow: PositionHistory["allTimeDeposits"]) {
  const { usd, sol } = flow.total;
  if (sol == null) return undefined;
  const rate = new Decimal(sol).div(usd);
  return rate.isFinite() && rate.gt(0) ? rate : undefined;
}
function receiptPrice(receipt: LedgerEvent, mint: string) {
  const price = receipt.pricesAtExecution?.[mint];
  if (
    !price ||
    !Number.isSafeInteger(receipt.slot) ||
    !Number.isSafeInteger(price.blockId) ||
    price.blockId <= 0 ||
    Math.abs(receipt.slot! - price.blockId) > 150 ||
    !Number.isFinite(price.usd) ||
    price.usd <= 0
  )
    throw new Error(unpricedTax);
  return new Decimal(price.usd);
}

/** One block of an episode: what its events moved, at its slot, and the USD
 * price of each side of the pair and of SOL there (blockPrices). */
type EpisodeBlock = {
  slot: number;
  deposited: { x: Decimal; y: Decimal; usd: Decimal };
  withdrawn: { x: Decimal; y: Decimal; usd: Decimal };
  prices: { x?: Decimal; y?: Decimal; sol?: Decimal };
  /** The SOL price (US$) its SOL figures use (episodeSolPrices). */
  sol?: { usd: Decimal; estimated: boolean };
};
/** SOL per US$ of Meteora's own valuation of a whole flow of the position
 * (averageSolRate), by the flow a block's net goes to (out: the withdrawals;
 * in: the deposits): the last resort of a block's SOL figures, an estimate
 * (it averages the flow's whole life). */
type FlowSolRates = { out?: Decimal; in?: Decimal };
/** Two slots this far apart are not the same moment (receiptPrice). */
const SAME_MOMENT_SLOTS = 150;

/** Each block's SOL price: its own (its receipt, or SOL it moved alone), else
 * the one of the nearest block of the same episode that has one: an estimate
 * past SAME_MOMENT_SLOTS (a stop and a resume hours apart). */
function episodeSolPrices(blocks: EpisodeBlock[]) {
  const priced = blocks.filter((block) => block.prices.sol);
  for (const block of blocks) {
    if (block.prices.sol) {
      block.sol = { usd: block.prices.sol, estimated: false };
      continue;
    }
    let near: EpisodeBlock | undefined;
    for (const other of priced)
      if (
        !near ||
        Math.abs(other.slot - block.slot) < Math.abs(near.slot - block.slot)
      )
        near = other;
    if (near)
      block.sol = {
        usd: near.prices.sol!,
        estimated: Math.abs(near.slot - block.slot) > SAME_MOMENT_SLOTS,
      };
  }
}
/** `usd` in SOL at one block of an episode: at its SOL price
 * (episodeSolPrices), else at Meteora's own rate of the flow (`rate`), an
 * estimate. None without either. */
function solAt(block: EpisodeBlock, usd: Decimal, rate: Decimal | undefined) {
  if (block.sol)
    return { value: usd.div(block.sol.usd), estimated: block.sol.estimated };
  return rate ? { value: usd.mul(rate), estimated: true } : undefined;
}

/** The USD price of each side of the pair at one block, as Meteora valued
 * the block's own events: an event that moved one side alone prices it
 * exactly. One that moved both is split between them by the block's receipt
 * prices (same block), or, with the price of one side only (its receipt, or
 * an event of the block that moved it alone), gives the other side the rest
 * of its USD. SOL outside the pair, or not moved by the block, takes its
 * receipt price. A side with none of these stays unknown. */
function blockPrices(
  events: IndexedPositionEvent[],
  receipt: LedgerEvent,
  tokenX: string,
  tokenY: string,
): EpisodeBlock["prices"] {
  const quoted = (mint: string) => {
    try {
      return receiptPrice(receipt, mint);
    } catch {
      return undefined;
    }
  };
  const moved = {
    x: { amount: new Decimal(0), usd: new Decimal(0) },
    y: { amount: new Decimal(0), usd: new Decimal(0) },
  };
  const add = (side: "x" | "y", amount: Decimal, usd: Decimal) => {
    moved[side].amount = moved[side].amount.plus(amount);
    moved[side].usd = moved[side].usd.plus(usd);
  };
  const price = (side: { amount: Decimal; usd: Decimal }) =>
    side.amount.gt(0) && side.usd.gt(0) ? side.usd.div(side.amount) : undefined;
  const rows = events
    .filter((e) => e.eventType === "add" || e.eventType === "remove")
    .map((e) => ({
      x: finite(e.amountX),
      y: finite(e.amountY),
      usd: finite(e.totalUsd),
    }))
    .filter((row) => !row.x.isZero() || !row.y.isZero());
  for (const row of rows)
    if (row.y.isZero()) add("x", row.x, row.usd);
    else if (row.x.isZero()) add("y", row.y, row.usd);
  const known = {
    x: price(moved.x) ?? quoted(tokenX),
    y: price(moved.y) ?? quoted(tokenY),
  };
  const receiptX = quoted(tokenX),
    receiptY = quoted(tokenY);
  for (const row of rows) {
    if (row.x.isZero() || row.y.isZero()) continue;
    if (receiptX && receiptY) {
      const usdX = row.usd
        .mul(row.x.mul(receiptX))
        .div(row.x.mul(receiptX).plus(row.y.mul(receiptY)));
      add("x", row.x, usdX);
      add("y", row.y, row.usd.minus(usdX));
    } else if (known.x || known.y) {
      const side = known.x ? "x" : "y",
        other = side === "x" ? "y" : "x";
      const usd = Decimal.min(row.usd, row[side].mul(known[side]!));
      add(side, row[side], usd);
      add(other, row[other], row.usd.minus(usd));
    }
  }
  const x = price(moved.x) ?? known.x,
    y = price(moved.y) ?? known.y;
  return {
    x,
    y,
    sol: (tokenX === SOL ? x : tokenY === SOL ? y : undefined) ?? quoted(SOL),
  };
}

/** The change in value of an episode's transit between its release and its
 * redeposit, in USD and SOL. In slot order, per side: what a block hands to
 * the wallet beyond what it puts back joins the transit at that block's
 * price; what a later block puts back beyond what it withdraws leaves the
 * transit at its average release price, and its own price minus that is the
 * change (positive when the price rose). What a block moves within itself
 * changes nothing: one transaction, one price. SOL is always worth 1 SOL;
 * another side's SOL price is its USD in SOL at the block (solAt), and a
 * change that rests on an estimated one is `estimated`. A side put back with
 * no price for it or for its release adds nothing in that unit and is
 * `unpriced` (the PnL says either); one handed back and never put back needs
 * none. */
function episodeTransitChange(
  blocks: EpisodeBlock[],
  tokenX: string,
  tokenY: string,
  rates: FlowSolRates,
) {
  const change = { usd: new Decimal(0), sol: new Decimal(0) };
  const unpriced = { usd: false, sol: false };
  let estimated = false;
  const ordered = [...blocks].sort((a, b) => a.slot - b.slot);
  for (const side of ["x", "y"] as const) {
    const isSol = (side === "x" ? tokenX : tokenY) === SOL;
    let held = new Decimal(0);
    const worth = { usd: new Decimal(0), sol: new Decimal(0) };
    const moved = { usd: new Decimal(0), sol: new Decimal(0) };
    // The transit holds a release that had no price in that unit.
    const tainted = { usd: false, sol: false };
    const missing = { usd: false, sol: false };
    // The transit holds a release valued at an estimated SOL price.
    let roughly = false,
      sideEstimated = false;
    for (const block of ordered) {
      const net = block.withdrawn[side].minus(block.deposited[side]);
      if (net.isZero()) continue;
      const usd = block.prices[side];
      const inSol = isSol
        ? { value: new Decimal(1), estimated: false }
        : usd && solAt(block, usd, net.gt(0) ? rates.out : rates.in);
      const price = { usd, sol: inSol ? inSol.value : undefined };
      if (net.gt(0)) {
        if (inSol && inSol.estimated) roughly = true;
        held = held.plus(net);
        for (const unit of ["usd", "sol"] as const)
          if (price[unit])
            worth[unit] = worth[unit].plus(net.mul(price[unit]!));
          else tainted[unit] = true;
        continue;
      }
      const back = Decimal.min(net.neg(), held);
      if (back.isZero()) continue;
      const share = back.div(held);
      for (const unit of ["usd", "sol"] as const) {
        const released = worth[unit].mul(share);
        if (price[unit] && !tainted[unit])
          moved[unit] = moved[unit].plus(
            back.mul(price[unit]!).minus(released),
          );
        else missing[unit] = true;
        worth[unit] = worth[unit].minus(released);
      }
      if (roughly || (inSol && inSol.estimated)) sideEstimated = true;
      held = held.minus(back);
      if (held.isZero()) {
        tainted.usd = false;
        tainted.sol = false;
        roughly = false;
      }
    }
    for (const unit of ["usd", "sol"] as const)
      if (missing[unit]) unpriced[unit] = true;
      else change[unit] = change[unit].plus(moved[unit]);
    if (sideEstimated && !missing.sol) estimated = true;
  }
  return { ...change, unpriced, estimated };
}

/** The capital one block of an episode took out of the position or put back
 * (ExternalLiquidityFlows.transitFlows), at its own events' USD; in SOL its
 * own amount when it moved SOL alone, else its USD in SOL at the block
 * (solAt; `estimated` when that price is). None when it put back exactly
 * what it withdrew. */
function blockCapitalFlow(
  block: EpisodeBlock,
  tokenX: string,
  tokenY: string,
  dollar: boolean,
  rates: FlowSolRates,
): NonNullable<ExternalLiquidityFlows["transitFlows"]>[number] | undefined {
  const usd = block.withdrawn.usd.minus(block.deposited.usd);
  const net = {
    x: block.withdrawn.x.minus(block.deposited.x),
    y: block.withdrawn.y.minus(block.deposited.y),
  };
  if (net.x.isZero() && net.y.isZero()) return undefined;
  const solOnly =
    (tokenX === SOL || net.x.isZero()) && (tokenY === SOL || net.y.isZero());
  const inSol =
    dollar || solOnly
      ? undefined
      : solAt(block, usd, usd.gte(0) ? rates.out : rates.in);
  const sol = dollar
    ? undefined
    : solOnly
      ? tokenX === SOL
        ? net.x
        : tokenY === SOL
          ? net.y
          : new Decimal(0)
      : inSol?.value;
  // Out when it handed more to the wallet than it put back, in SOL when that
  // is exact, in USD otherwise.
  const out = (sol && solOnly ? sol : usd).gte(0);
  return {
    kind: out ? "remove" : "add",
    slot: block.slot,
    usd: usd.abs().toFixed(),
    ...(sol ? { sol: sol.abs().toFixed() } : {}),
    ...(inSol?.estimated ? { estimated: true as const } : {}),
  };
}

/** The operation recorded a transfer fee for that side of its pair, in
 * force or announced (transferTaxDetails). */
const recordsTransferFee = (details: Operation["details"], side: "X" | "Y") =>
  recordedTransferFees(details, side).length > 0 ||
  recordedTransferFees(details, side, BigInt(Number.MAX_SAFE_INTEGER)).length >
    0;

// This view is separate from the original API rows. Raw aggregate/event
// reconciliation must happen first; do not erase the rebalance events to make
// a checkpoint or the provider's gross totals appear to agree.
export function externalLiquidityFlows(input: {
  wallet: string;
  pool: string;
  tokenX: string;
  tokenY: string;
  history: PositionHistory;
  events: IndexedPositionEvent[];
  operations: Operation[];
  network?: string;
  quote?: Quote;
}): ExternalLiquidityFlows {
  const { history, wallet, pool, tokenX, tokenY } = input;
  const dollar =
    (input.quote ?? quoteOfPool({ mintX: tokenX, mintY: tokenY })) === "USDC";
  const flow = (row: PositionHistory["allTimeDeposits"]) => ({
    x: row.tokenX.amount,
    y: row.tokenY.amount,
    usd: row.total.usd,
    ...(dollar ? {} : { sol: row.total.sol ?? undefined }),
  });
  const output: ExternalLiquidityFlows = {
    deposits: flow(history.allTimeDeposits),
    withdrawals: flow(history.allTimeWithdrawals),
    internalSignatures: [],
    valid: true,
  };
  try {
    const groups = new Map<string, IndexedPositionEvent[]>();
    const seen = new Set<string>();
    for (const event of input.events) {
      const id = `${event.signature}:${event.ixIndex}:${event.eventType}`;
      if (
        seen.has(id) ||
        event.positionAddress !== history.positionAddress ||
        event.poolAddress !== pool ||
        event.userAddress !== wallet ||
        (event.eventType !== "claim_reward" &&
          (event.tokenX !== tokenX || event.tokenY !== tokenY))
      )
        throw new Error(pending);
      seen.add(id);
      groups.set(event.signature, [
        ...(groups.get(event.signature) || []),
        event,
      ]);
    }
    const reshapes = input.operations.filter(
      (op) =>
        op.wallet === wallet &&
        op.network === (input.network || "mainnet-beta") &&
        ["reshape", "reposition"].includes(op.input.action) &&
        op.input.pool === pool &&
        op.input.position === history.positionAddress &&
        (liquiditySteps(op).some((step) => step.status === "confirmed") ||
          (op.details.reshapeMode === "blocks" && uncertainBlock(op))),
    );
    if (
      reshapes.some(
        (op) => op.details.reshapeMode === "blocks" && uncertainBlock(op),
      )
    )
      throw new Error(pending);
    if (input.events.length) {
      for (const [kind, raw] of [
        ["add", output.deposits],
        ["remove", output.withdrawals],
      ] as const) {
        const rows = input.events.filter((event) => event.eventType === kind);
        for (const [key, field] of [
          ["x", "amountX"],
          ["y", "amountY"],
          ["usd", "totalUsd"],
        ] as const) {
          const total = rows.length
            ? Decimal.sum(...rows.map((row) => finite(row[field])))
            : new Decimal(0);
          if (
            total
              .minus(finite(raw[key]))
              .abs()
              .gt(Decimal.max("0.000000001", total.abs().mul("1e-12")))
          )
            throw new Error(pending);
        }
      }
    }
    const sums = {
      x: new Decimal(0),
      y: new Decimal(0),
      usd: new Decimal(0),
      sol: new Decimal(0),
    };
    let completeSol = true;
    const taxes = {
      x: new Decimal(0),
      y: new Decimal(0),
      usd: new Decimal(0),
      sol: new Decimal(0),
    };
    // The part of those taxes that fell on withdrawn liquidity. A claimed fee
    // or reward is earnings (allTimeFees), never part of the provider's
    // withdrawals, so its tax is a cost of the PnL but not a withdrawal.
    const withdrawalTaxes = {
      x: new Decimal(0),
      y: new Decimal(0),
      usd: new Decimal(0),
      sol: new Decimal(0),
    };
    const matched = new Set<string>();
    // The blocks of a wide Auto Grid's rebalance (auto-grid-blocks.ts): one
    // block may hand liquidity to the wallet and a later one take it back, so
    // a single transaction can withdraw only, deposit only, or deposit more
    // than it withdraws. Each block's receipt must show exactly what its own
    // events moved; together, the blocks of one episode deposit no more of
    // each token than they withdrew (what the funding gate allows), and are
    // then one internal rebalance: the redeposit cancels on both sides, and
    // what the episode left in the wallet (its transit while it runs, the
    // rounding once it ends) stays an external withdrawal. Shared by the
    // owner's "Redistribuir por blocos" (reshape-episode.ts).
    const episodes = new Map<string, EpisodeBlock[]>();
    const transitFlows: NonNullable<ExternalLiquidityFlows["transitFlows"]> =
      [];
    const rates: FlowSolRates = dollar
      ? {}
      : {
          out: averageSolRate(history.allTimeWithdrawals),
          in: averageSolRate(history.allTimeDeposits),
        };
    for (const operation of input.operations) {
      if (
        operation.input.action !== "reshape" ||
        operation.details.reshapeMode !== "grid-block" ||
        operation.wallet !== wallet ||
        operation.network !== (input.network || "mainnet-beta") ||
        operation.input.pool !== pool ||
        operation.input.position !== history.positionAddress
      )
        continue;
      const episode = String(operation.details.gridBlockEpisode ?? "");
      for (const step of liquiditySteps(operation)) {
        if (step.status !== "confirmed" || !step.signature) continue;
        const events = groups.get(step.signature);
        const receipt = operation.events?.find(
          (e) => e.signature === step.signature,
        );
        if (
          !episode ||
          !events?.length ||
          operation.verified !== true ||
          !receipt?.receiptVerified ||
          !receipt.costsComplete ||
          receipt.action !== "reshape" ||
          receipt.pool !== pool ||
          receipt.position !== history.positionAddress ||
          !receipt.slot ||
          events.some(
            (e) =>
              e.slot !== receipt.slot ||
              !(
                operation.details.gridBlockKind === "rebuild"
                  ? ["add", "remove", "claim_fee"]
                  : ["add", "remove"]
              ).includes(e.eventType),
          )
        )
          throw new Error(pending);
        // A wide grid never holds a token with a transfer fee (refused at
        // its opening, its activation and each block's build).
        if (receipt.transferFees?.length) throw new Error(unprovenTax);
        const sum = (
          kind: IndexedPositionEvent["eventType"],
          key: "amountX" | "amountY" | "totalUsd",
        ) =>
          Decimal.sum(
            0,
            ...events
              .filter((e) => e.eventType === kind)
              .map((e) => finite(e[key])),
          );
        const deposited = {
          x: sum("add", "amountX"),
          y: sum("add", "amountY"),
          usd: sum("add", "totalUsd"),
        };
        const withdrawn = {
          x: sum("remove", "amountX"),
          y: sum("remove", "amountY"),
          usd: sum("remove", "totalUsd"),
        };
        assertBlockReceipt(receipt, operation, tokenX, tokenY, {
          x: withdrawn.x.minus(deposited.x).plus(sum("claim_fee", "amountX")),
          y: withdrawn.y.minus(deposited.y).plus(sum("claim_fee", "amountY")),
        });
        const block: EpisodeBlock = {
          slot: receipt.slot,
          deposited,
          withdrawn,
          prices: blockPrices(events, receipt, tokenX, tokenY),
        };
        episodes.set(episode, [...(episodes.get(episode) ?? []), block]);
        matched.add(step.signature);
        output.internalSignatures.push(step.signature);
      }
    }
    // The part of the episodes' redeposit (its own-moment USD) that the
    // withdrawals do not cancel: the transit's change in value.
    let shiftUsd = new Decimal(0),
      shiftSol = new Decimal(0),
      transitUnpriced = false,
      transitEstimated = false;
    for (const blocks of episodes.values()) {
      episodeSolPrices(blocks);
      for (const block of blocks) {
        const flow = blockCapitalFlow(block, tokenX, tokenY, dollar, rates);
        if (flow) transitFlows.push(flow);
      }
      const total = (flow: "deposited" | "withdrawn", key: "x" | "y" | "usd") =>
        Decimal.sum(0, ...blocks.map((block) => block[flow][key]));
      const deposited = {
        x: total("deposited", "x"),
        y: total("deposited", "y"),
        usd: total("deposited", "usd"),
      };
      const withdrawn = {
        x: total("withdrawn", "x"),
        y: total("withdrawn", "y"),
        usd: total("withdrawn", "usd"),
      };
      const tolerance = new Decimal("0.000000001");
      if (
        deposited.x.gt(withdrawn.x.plus(tolerance)) ||
        deposited.y.gt(withdrawn.y.plus(tolerance))
      )
        throw new Error(pending);
      sums.x = sums.x.plus(deposited.x);
      sums.y = sums.y.plus(deposited.y);
      // Each block is valued at its own moment, so a redeposit made after a
      // stop is worth what the price says then, not what it was worth when
      // an earlier block handed it over. The deposits lose the redeposit as
      // recorded (the basis is what the owner put in, exactly); the
      // withdrawals lose it at the prices of its release, never more than
      // they hold (the two valuations come from separate reads: the #259
      // drift of cents never leaves them below zero); the difference is
      // the transit's change in value, added to the PnL (transitChange).
      const change = episodeTransitChange(blocks, tokenX, tokenY, rates);
      if (change.unpriced.usd || (!dollar && change.unpriced.sol))
        transitUnpriced = true;
      if (!dollar && change.estimated) transitEstimated = true;
      const released = Decimal.min(
        withdrawn.usd,
        Decimal.max(0, deposited.usd.minus(change.usd)),
      );
      sums.usd = sums.usd.plus(deposited.usd);
      shiftUsd = shiftUsd.plus(deposited.usd.minus(released));
      shiftSol = shiftSol.plus(change.sol);
      if (dollar) {
        // No SOL basis in the dollar world.
      } else if (
        (tokenX === SOL || deposited.x.isZero()) &&
        (tokenY === SOL || deposited.y.isZero())
      )
        sums.sol = sums.sol.plus(tokenX === SOL ? deposited.x : deposited.y);
      else completeSol = false;
    }
    for (const [signature, events] of groups) {
      if (matched.has(signature)) continue;
      const adds = events.filter((e) => e.eventType === "add");
      const removes = events.filter((e) => e.eventType === "remove");
      if (!adds.length || !removes.length) continue;
      // Even a watched wallet may rebalance. An unproven same-transaction
      // add/remove is not evidence of a new external contribution.
      const operation = reshapes.find((op) =>
        liquiditySteps(op).some(
          (step) => step.signature === signature && step.status === "confirmed",
        ),
      );
      if (!operation) throw new Error(pending);
      if (
        operation.input.action === "reshape" &&
        operation.details.reshapeMode === "blocks"
      ) {
        if (operation.verified !== true) throw new Error(unverifiedBlocks);
        if (!["completed", "partial", "cancelled"].includes(operation.status))
          throw new Error(pending);
      } else if (
        operation.status !== "completed" ||
        operation.verified !== true
      )
        throw new Error(pending);
      const receipt = operation.events?.find((e) => e.signature === signature);
      // A reposition (manual move or follow move) claims the pending fees, and
      // a manual move also farm rewards, in the same transaction: earnings
      // (allTimeFees), not a deposit or withdrawal, that reach the wallet with
      // the residual. A reshape never claims, so a claim there is unexplained.
      const allowed =
        operation.input.action === "reposition"
          ? ["add", "remove", "claim_fee", "claim_reward"]
          : ["add", "remove"];
      if (
        !receipt?.receiptVerified ||
        !receipt.costsComplete ||
        receipt.action !== operation.input.action ||
        receipt.pool !== pool ||
        receipt.position !== history.positionAddress ||
        !receipt.slot ||
        events.some(
          (e) => e.slot !== receipt.slot || !allowed.includes(e.eventType),
        )
      )
        throw new Error(pending);
      const sum = (
        rows: IndexedPositionEvent[],
        key: "amountX" | "amountY" | "totalUsd",
      ) => Decimal.sum(...rows.map((row) => finite(row[key])));
      const deposited = {
        x: sum(adds, "amountX"),
        y: sum(adds, "amountY"),
        usd: sum(adds, "totalUsd"),
      };
      const withdrawn = {
        x: sum(removes, "amountX"),
        y: sum(removes, "amountY"),
        usd: sum(removes, "totalUsd"),
      };
      if (
        deposited.x.plus(deposited.y).isZero() ||
        deposited.x.gt(withdrawn.x) ||
        deposited.y.gt(withdrawn.y) ||
        deposited.usd.gt(withdrawn.usd.plus("0.00000001"))
      )
        throw new Error(pending);
      const claims = events.filter((e) => e.eventType === "claim_fee");
      const claimed = {
        x: claims.length ? sum(claims, "amountX") : new Decimal(0),
        y: claims.length ? sum(claims, "amountY") : new Decimal(0),
      };
      // Reward amounts by the mint each event names; the receipt must show
      // exactly these amounts arriving, as for the claimed fees.
      const rewards = new Map<string, Decimal>();
      for (const event of events.filter((e) => e.eventType === "claim_reward"))
        for (const [mint, amount] of [
          [event.tokenX, event.amountX],
          [event.tokenY, event.amountY],
        ] as const)
          rewards.set(
            mint,
            (rewards.get(mint) || new Decimal(0)).plus(finite(amount)),
          );
      // The wallet receives the residual plus the fees and rewards claimed in
      // the same transaction; the receipt must prove all of them. The parts
      // of each token (withdrawn residual first) are what the program may
      // have transferred, and taxed, separately.
      const parts = {
        x: [
          withdrawn.x.minus(deposited.x),
          claimed.x,
          rewards.get(tokenX) || new Decimal(0),
        ],
        y: [
          withdrawn.y.minus(deposited.y),
          claimed.y,
          rewards.get(tokenY) || new Decimal(0),
        ],
      };
      const tax = assertResidual(
        receipt,
        operation,
        tokenX,
        tokenY,
        Decimal.sum(...parts.x),
        Decimal.sum(...parts.y),
        rewards,
        parts,
      );
      if (!tax.x.isZero() || !tax.y.isZero()) {
        const priceX = tax.x.isZero()
            ? undefined
            : receiptPrice(receipt, tokenX),
          priceY = tax.y.isZero() ? undefined : receiptPrice(receipt, tokenY),
          priceSol = dollar ? undefined : receiptPrice(receipt, SOL);
        const usdOf = (x: Decimal, y: Decimal) =>
          (priceX ? x.mul(priceX) : new Decimal(0)).plus(
            priceY ? y.mul(priceY) : 0,
          );
        const totalUsd = usdOf(tax.x, tax.y);
        taxes.x = taxes.x.plus(tax.x);
        taxes.y = taxes.y.plus(tax.y);
        taxes.usd = taxes.usd.plus(totalUsd);
        if (priceSol) taxes.sol = taxes.sol.plus(totalUsd.div(priceSol));
        const onWithdrawals = usdOf(tax.withdrawn.x, tax.withdrawn.y);
        withdrawalTaxes.x = withdrawalTaxes.x.plus(tax.withdrawn.x);
        withdrawalTaxes.y = withdrawalTaxes.y.plus(tax.withdrawn.y);
        withdrawalTaxes.usd = withdrawalTaxes.usd.plus(onWithdrawals);
        if (priceSol)
          withdrawalTaxes.sol = withdrawalTaxes.sol.plus(
            onWithdrawals.div(priceSol),
          );
      }
      sums.x = sums.x.plus(deposited.x);
      sums.y = sums.y.plus(deposited.y);
      sums.usd = sums.usd.plus(deposited.usd);
      // USD is explicitly present per historical event. The API does not
      // provide historical SOL per event; converting with today's SOL price
      // would invent a basis. A SOL-only internal movement is exact in SOL.
      if (dollar) {
        // The dollar world has no SOL basis: nothing to build or to lose.
      } else if (
        (tokenX === SOL || deposited.x.isZero()) &&
        (tokenY === SOL || deposited.y.isZero())
      )
        sums.sol = sums.sol.plus(tokenX === SOL ? deposited.x : deposited.y);
      else completeSol = false;
      matched.add(signature);
      output.internalSignatures.push(signature);
    }
    if (
      reshapes.some((op) =>
        liquiditySteps(op).some(
          (step) =>
            step.status === "confirmed" &&
            (!step.signature || !matched.has(step.signature)),
        ),
      )
    )
      throw new Error(pending);
    // Outside a reposition (a close, a claim, a Zap Out's withdrawal) the
    // provider lists the gross that left the pool as well, and a token with
    // a transfer fee reaches the wallet net of it. The operation's verified
    // receipt reconciles the fee as above and it is counted; without that
    // proof the PnL keeps the gross and says the fee is not in it.
    const own = input.operations.filter(
      (op) =>
        op.wallet === wallet &&
        op.network === (input.network || "mainnet-beta") &&
        op.input.pool === pool &&
        op.input.position === history.positionAddress,
    );
    const taxed = (["X", "Y"] as const).filter(
      (side) =>
        (side === "X" ? tokenX : tokenY) !== SOL &&
        own.some((op) => recordsTransferFee(op.details, side)),
    );
    let untaxed = false;
    for (const [signature, events] of taxed.length ? groups : []) {
      if (matched.has(signature)) continue;
      // Nothing here makes the PnL unavailable: what this reading cannot
      // prove keeps the gross, said so.
      try {
        const due = taxed
          .map((side) => {
            const mint = side === "X" ? tokenX : tokenY;
            const amount = side === "X" ? "amountX" : "amountY";
            const moved = (kind: IndexedPositionEvent["eventType"]) =>
              Decimal.sum(
                0,
                ...events
                  .filter((e) => e.eventType === kind)
                  .map((e) => finite(e[amount])),
              );
            const rewards = Decimal.sum(
              0,
              ...events
                .filter((e) => e.eventType === "claim_reward")
                .flatMap((e) => [
                  e.tokenX === mint ? finite(e.amountX) : 0,
                  e.tokenY === mint ? finite(e.amountY) : 0,
                ]),
            );
            // Withdrawn liquidity first: its share of the fee is a
            // withdrawal's; the rest fell on earnings.
            return {
              side,
              mint,
              parts: [moved("remove"), moved("claim_fee"), rewards],
            };
          })
          .filter(({ parts }) => Decimal.sum(...parts).gt(0));
        if (!due.length) continue;
        const operation = own.find((op) =>
          op.steps.some(
            (step) =>
              step.signature === signature && step.status === "confirmed",
          ),
        );
        const receipt = operation?.events?.find(
          (e) => e.signature === signature,
        );
        if (!operation || !receipt?.receiptVerified || !receipt.slot) {
          untaxed = true;
          continue;
        }
        for (const { side, mint, parts } of due) {
          const charged = receivedTax(receipt, operation, mint, side, parts);
          if (!charged) untaxed = true;
          if (!charged?.gt(0)) continue;
          const usd = charged.mul(receiptPrice(receipt, mint)),
            priceSol = dollar ? undefined : receiptPrice(receipt, SOL);
          const key = side === "X" ? "x" : "y";
          const share = parts[0].div(Decimal.sum(...parts));
          taxes[key] = taxes[key].plus(charged);
          taxes.usd = taxes.usd.plus(usd);
          if (priceSol) taxes.sol = taxes.sol.plus(usd.div(priceSol));
          withdrawalTaxes[key] = withdrawalTaxes[key].plus(charged.mul(share));
          withdrawalTaxes.usd = withdrawalTaxes.usd.plus(usd.mul(share));
          if (priceSol)
            withdrawalTaxes.sol = withdrawalTaxes.sol.plus(
              usd.mul(share).div(priceSol),
            );
        }
      } catch {
        untaxed = true;
      }
    }
    for (const key of ["x", "y", "usd"] as const) {
      output.deposits[key] = subtract(output.deposits[key], sums[key]);
      output.withdrawals[key] = subtract(
        output.withdrawals[key],
        key === "usd" ? sums.usd.minus(shiftUsd) : sums[key],
      );
      output.withdrawals[key] = subtract(
        output.withdrawals[key],
        withdrawalTaxes[key],
      );
    }
    // The SOL placed in a deposit of both tokens (an Auto Grid dual's
    // opening, an add with token): its SOL plus its token at the pool price
    // of that moment. Used whenever Meteora's gross SOL total cannot give the
    // external basis by subtraction.
    const valuedDeposits = () =>
      externalDepositsSol({
        tokenX,
        tokenY,
        pool,
        wallet,
        events: input.events,
        internal: matched,
        operations: input.operations,
        deposits: output.deposits,
      });
    if (dollar) {
      // No SOL basis in the dollar world: the flows above are the whole result.
    } else if (completeSol) {
      for (const flow of [output.deposits, output.withdrawals])
        if (flow.sol !== undefined) flow.sol = subtract(flow.sol, sums.sol);
      if (output.withdrawals.sol !== undefined)
        output.withdrawals.sol = subtract(
          output.withdrawals.sol,
          withdrawalTaxes.sol,
        );
      if (output.deposits.sol === undefined)
        output.deposits.sol = valuedDeposits();
    } else {
      // Internal reshapes can contain both assets even when the original
      // external contribution was exclusively SOL. After receipt reconciliation
      // and subtracting internal transfers, pure SOL flows need no price at all.
      for (const flow of [output.deposits, output.withdrawals]) {
        const x = finite(flow.x),
          y = finite(flow.y);
        flow.sol =
          (tokenX === SOL || x.isZero()) && (tokenY === SOL || y.isZero())
            ? (tokenX === SOL
                ? x
                : tokenY === SOL
                  ? y
                  : new Decimal(0)
              ).toFixed()
            : undefined;
      }
      // What was withdrawn in both tokens (the leftover of each
      // redistribution) has no SOL value of its own: estimate it at the
      // average SOL price Meteora used for all the withdrawals. It is only
      // informational (withdrawn capital, APR), never the PnL basis.
      if (output.withdrawals.sol === undefined) {
        const rate = averageSolRate(history.allTimeWithdrawals);
        if (rate) {
          output.withdrawals.sol = new Decimal(output.withdrawals.usd)
            .mul(rate)
            .toFixed();
          output.estimated = { withdrawalsSol: true };
        }
      }
      if (output.deposits.sol === undefined)
        output.deposits.sol = valuedDeposits();
      if (output.deposits.sol === undefined)
        output.reason = internalSolBasisReason;
      else if (output.withdrawals.sol === undefined)
        output.reason =
          "O aporte em SOL foi recuperado. O detalhamento das retiradas externas em SOL aguarda cotação histórica.";
    }
    if (untaxed)
      output.reason = output.reason
        ? `${output.reason} ${untaxedTransferReason}`
        : untaxedTransferReason;
    // Never the old value, nor an estimate, in silence: what an episode put
    // back with no price for it, or valued at an estimated SOL price, is
    // said, and the PnL is partial.
    for (const [flagged, reason] of [
      [transitUnpriced, unpricedTransitReason],
      [transitEstimated, estimatedTransitReason],
    ] as const)
      if (flagged)
        output.reason = output.reason ? `${output.reason} ${reason}` : reason;
    if (!taxes.x.isZero() || !taxes.y.isZero())
      output.transferTaxes = {
        x: taxes.x.toFixed(),
        y: taxes.y.toFixed(),
        usd: taxes.usd.toFixed(),
        ...(dollar ? {} : { sol: taxes.sol.toFixed() }),
      };
    if (!shiftUsd.isZero() || (!dollar && !shiftSol.isZero()))
      output.transitChange = {
        usd: shiftUsd.toFixed(),
        ...(dollar ? {} : { sol: shiftSol.toFixed() }),
      };
    if (transitFlows.length) output.transitFlows = transitFlows;
    return output;
  } catch (error) {
    return {
      ...output,
      valid: false,
      reason:
        error instanceof Error &&
        [unprovenTax, unpricedTax, unverifiedBlocks].includes(error.message)
          ? error.message
          : pending,
    };
  }
}

/** The SOL placed by the external deposits (the add events that are not an
 * internal redistribution): each one's SOL plus each token at its SOL price
 * at that deposit: the bot's own receipt of that transaction (both USD
 * prices at execution) or, without it, the pool price the operation was
 * built at (X in Y; the pair's other side is SOL). undefined when a token
 * deposit has neither (one the bot did not make), or the events do not add
 * up to the external deposits: the basis is exact or absent, never an
 * average or an estimate. */
export function externalDepositsSol(input: {
  tokenX: string;
  tokenY: string;
  pool: string;
  wallet: string;
  events: IndexedPositionEvent[];
  internal: Set<string>;
  operations: Operation[];
  deposits: { x: string; y: string };
}): string | undefined {
  const { tokenX, tokenY } = input;
  const adds = input.events.filter(
    (e) => e.eventType === "add" && !input.internal.has(e.signature),
  );
  try {
    const x = Decimal.sum(0, ...adds.map((e) => finite(e.amountX)));
    const y = Decimal.sum(0, ...adds.map((e) => finite(e.amountY)));
    const close = (a: Decimal, b: string) =>
      a
        .minus(finite(b))
        .abs()
        .lte(Decimal.max("0.000000001", a.abs().mul("1e-9")));
    if (!close(x, input.deposits.x) || !close(y, input.deposits.y))
      return undefined;
  } catch {
    return undefined;
  }
  let total = new Decimal(0);
  for (const event of adds) {
    const amounts = { x: finite(event.amountX), y: finite(event.amountY) };
    const operation = input.operations.find(
      (op) =>
        op.wallet === input.wallet &&
        op.input.pool === input.pool &&
        op.steps.some(
          (step) =>
            step.signature === event.signature && step.status === "confirmed",
        ),
    );
    const own = ownSolRates(operation, event.signature, tokenX, tokenY);
    for (const side of ["x", "y"] as const) {
      if (amounts[side].isZero()) continue;
      const rate =
        (side === "x" ? tokenX : tokenY) === SOL ? new Decimal(1) : own?.[side];
      if (!rate) return undefined;
      total = total.plus(amounts[side].mul(rate));
    }
  }
  return total.toFixed();
}

/** The SOL price of each side of the pair at one of the bot's own deposits:
 * from that transaction's receipt (USD prices at execution, same block), else
 * the pool price the operation was built at (X in Y) when one side is SOL. */
function ownSolRates(
  operation: Operation | undefined,
  signature: string,
  tokenX: string,
  tokenY: string,
): { x?: Decimal; y?: Decimal } | undefined {
  if (!operation) return undefined;
  const one = new Decimal(1);
  const receipt = operation.events?.find((e) => e.signature === signature);
  try {
    if (receipt?.pricesAtExecution) {
      const sol = receiptPrice(receipt, SOL);
      return {
        x: tokenX === SOL ? one : receiptPrice(receipt, tokenX).div(sol),
        y: tokenY === SOL ? one : receiptPrice(receipt, tokenY).div(sol),
      };
    }
  } catch {
    // An incomplete receipt price: the build price below.
  }
  const { details } = operation;
  const price = Number(details.price);
  if (
    details.tokenX !== tokenX ||
    details.tokenY !== tokenY ||
    !Number.isFinite(price) ||
    price <= 0
  )
    return undefined;
  if (tokenY === SOL) return { x: new Decimal(price), y: one };
  if (tokenX === SOL) return { x: one, y: one.div(price) };
  return undefined;
}

function assertResidual(
  receipt: LedgerEvent,
  operation: Operation,
  x: string,
  y: string,
  residualX: Decimal,
  residualY: Decimal,
  rewards = new Map<string, Decimal>(),
  parts: { x: Decimal[]; y: Decimal[] } = {
    x: [residualX],
    y: [residualY],
  },
) {
  const taxes = { x: new Decimal(0), y: new Decimal(0) };
  // The share of each tax that fell on the withdrawn liquidity (the first part).
  const withdrawn = { x: new Decimal(0), y: new Decimal(0) };
  const seenFees = new Set<string>();
  for (const fee of receipt.transferFees || []) {
    const key = `${fee.instructionIndex}:${fee.innerInstructionIndex}`;
    if (
      seenFees.has(key) ||
      fee.source !== "spl-transfer-checked-with-fee" ||
      ![x, y].includes(fee.mint) ||
      fee.sourceAccount === fee.destination ||
      !fee.sourceAccount ||
      !fee.destination ||
      !Number.isSafeInteger(fee.instructionIndex) ||
      fee.instructionIndex < 0 ||
      !Number.isSafeInteger(fee.innerInstructionIndex) ||
      fee.innerInstructionIndex < 0 ||
      !/^\d+$/.test(fee.grossAmountRaw) ||
      !/^\d+$/.test(fee.feeAmountRaw) ||
      BigInt(fee.feeAmountRaw) > BigInt(fee.grossAmountRaw)
    )
      throw new Error(unprovenTax);
    seenFees.add(key);
  }
  const tokens = new Map<string, Decimal>();
  for (const row of receipt.tokens) {
    if (
      !Number.isInteger(row.decimals) ||
      row.decimals < 0 ||
      row.decimals > 255 ||
      tokens.has(row.mint)
    )
      throw new Error(pending);
    const expectedDecimals =
      row.mint === SOL
        ? 9
        : row.mint === x
          ? operation.details.decimalsX
          : row.mint === y
            ? operation.details.decimalsY
            : undefined;
    if (expectedDecimals !== undefined && row.decimals !== expectedDecimals)
      throw new Error(pending);
    if (
      !new Decimal(row.delta).isFinite() ||
      !new Decimal(row.delta).isInteger()
    )
      throw new Error(pending);
    tokens.set(
      row.mint,
      new Decimal(row.delta).div(new Decimal(10).pow(row.decimals)),
    );
    // Outside the pair only claimed rewards may arrive, in their exact amount.
    if (
      ![x, y].includes(row.mint) &&
      tokens
        .get(row.mint)!
        .minus(rewards.get(row.mint) || 0)
        .abs()
        .gt(new Decimal(10).pow(-row.decimals).div(2))
    )
      throw new Error(pending);
  }
  for (const [mint, amount] of rewards)
    if (![x, y].includes(mint) && !amount.isZero() && !tokens.has(mint))
      throw new Error(pending);
  for (const [mint, residual, key] of [
    [x, residualX, "decimalsX"],
    [y, residualY, "decimalsY"],
  ] as const) {
    const decimals = mint === SOL ? 9 : operation.details[key];
    if (
      typeof decimals !== "number" ||
      !Number.isInteger(decimals) ||
      decimals < 0 ||
      decimals > 255
    )
      throw new Error(pending);
    const actual =
      mint === SOL
        ? new Decimal(receipt.solDelta)
            .plus(tokens.get(SOL) || 0)
            .plus(
              safeCost(receipt.feeLamports)
                .plus(safeCost(receipt.tipLamports))
                .plus(safeCost(receipt.rentLockedLamports))
                .minus(safeCost(receipt.rentReturnedLamports))
                .div(1e9),
            )
        : tokens.get(mint) || new Decimal(0);
    const tolerance = new Decimal(10).pow(-decimals).div(2);
    if (
      !actual.isFinite() ||
      actual.isNegative() ||
      actual.gt(residual.plus(tolerance))
    )
      throw new Error(pending);
    const proof = (receipt.transferFees || []).filter(
      (fee) => fee.mint === mint,
    );
    if (proof.length) {
      if (mint === SOL || proof.some((fee) => fee.decimals !== decimals))
        throw new Error(unprovenTax);
      const unit = new Decimal(10).pow(decimals);
      const gross = Decimal.sum(...proof.map((fee) => fee.grossAmountRaw)).div(
        unit,
      );
      const charged = Decimal.sum(...proof.map((fee) => fee.feeAmountRaw)).div(
        unit,
      );
      if (
        gross.minus(residual).abs().gt(tolerance) ||
        gross.minus(charged).minus(actual).abs().gt(tolerance)
      )
        throw new Error(unprovenTax);
      taxes[mint === x ? "x" : "y"] = charged;
    } else if (actual.minus(residual).abs().gt(tolerance)) {
      // No explicit on-chain fee instruction (a reposition moves the claim
      // and the residual with a plain TransferChecked, and Token-2022 holds
      // back its fee on its own). The receipt proves the tax only when what
      // arrived is exactly what the schedule recorded for this operation
      // leaves of the gross amount the provider reports.
      const charged =
        mint === SOL
          ? undefined
          : derivedTax(
              operation,
              mint === x ? "X" : "Y",
              decimals,
              residual,
              actual,
              parts[mint === x ? "x" : "y"],
              receipt.slot,
            );
      if (!charged) throw new Error(unprovenTax);
      taxes[mint === x ? "x" : "y"] = charged;
    }
    const side = mint === x ? "x" : "y";
    if (!taxes[side].isZero() && residual.gt(0))
      withdrawn[side] = taxes[side].mul(parts[side][0]).div(residual);
  }
  return { ...taxes, withdrawn };
}

/** A block of a wide Auto Grid (no transfer fee): what its receipt shows
 * the wallet gained (or paid, a negative amount) of each token of the pair
 * is exactly what its own events moved (withdrawn minus deposited plus the
 * fees it claimed), within half a raw unit. SOL counts the native balance
 * and the wrapped account together, before the network costs (a block may
 * wrap SOL it takes back). */
function assertBlockReceipt(
  receipt: LedgerEvent,
  operation: Operation,
  x: string,
  y: string,
  expected: { x: Decimal; y: Decimal },
) {
  const tokens = new Map<string, Decimal>();
  for (const row of receipt.tokens) {
    if (
      !Number.isInteger(row.decimals) ||
      row.decimals < 0 ||
      row.decimals > 255 ||
      tokens.has(row.mint) ||
      !new Decimal(row.delta).isFinite() ||
      !new Decimal(row.delta).isInteger()
    )
      throw new Error(pending);
    if (![x, y, SOL].includes(row.mint) && !new Decimal(row.delta).isZero())
      throw new Error(pending);
    tokens.set(
      row.mint,
      new Decimal(row.delta).div(new Decimal(10).pow(row.decimals)),
    );
  }
  for (const [mint, amount, key] of [
    [x, expected.x, "decimalsX"],
    [y, expected.y, "decimalsY"],
  ] as const) {
    const decimals = mint === SOL ? 9 : operation.details[key];
    if (
      typeof decimals !== "number" ||
      !Number.isInteger(decimals) ||
      decimals < 0 ||
      decimals > 255
    )
      throw new Error(pending);
    const actual =
      mint === SOL
        ? new Decimal(receipt.solDelta)
            .plus(tokens.get(SOL) || 0)
            .plus(
              safeCost(receipt.feeLamports)
                .plus(safeCost(receipt.tipLamports))
                .plus(safeCost(receipt.rentLockedLamports))
                .minus(safeCost(receipt.rentReturnedLamports))
                .div(1e9),
            )
        : tokens.get(mint) || new Decimal(0);
    if (
      !actual.isFinite() ||
      actual.minus(amount).abs().gt(new Decimal(10).pow(-decimals).div(2))
    )
      throw new Error(pending);
  }
}

/** The fee Token-2022 withheld from what one withdrawal or claim moved to
 * the wallet (`parts`, gross as the provider lists them), as its receipt
 * proves it: explicit fee instructions, or a shortfall that is exactly the
 * fee of the schedule the operation recorded (derivedTax). Zero when the
 * gross arrived; undefined when the receipt proves no fee. */
function receivedTax(
  receipt: LedgerEvent,
  operation: Operation,
  mint: string,
  side: "X" | "Y",
  parts: Decimal[],
) {
  const decimals = operation.details[`decimals${side}`];
  if (
    typeof decimals !== "number" ||
    !Number.isInteger(decimals) ||
    decimals < 0 ||
    decimals > 255
  )
    return undefined;
  const unit = new Decimal(10).pow(decimals);
  const tolerance = new Decimal(1).div(unit).div(2);
  const gross = Decimal.sum(...parts);
  const rows = receipt.tokens.filter((row) => row.mint === mint);
  if (
    rows.length > 1 ||
    rows.some(
      (row) => row.decimals !== decimals || !new Decimal(row.delta).isInteger(),
    )
  )
    return undefined;
  const actual = rows.length
    ? new Decimal(rows[0].delta).div(unit)
    : new Decimal(0);
  const proof = (receipt.transferFees || []).filter((fee) => fee.mint === mint);
  if (proof.length) {
    if (
      proof.some(
        (fee) =>
          fee.source !== "spl-transfer-checked-with-fee" ||
          fee.decimals !== decimals ||
          !/^\d+$/.test(fee.grossAmountRaw) ||
          !/^\d+$/.test(fee.feeAmountRaw) ||
          BigInt(fee.feeAmountRaw) > BigInt(fee.grossAmountRaw),
      )
    )
      return undefined;
    const listed = Decimal.sum(...proof.map((fee) => fee.grossAmountRaw)).div(
      unit,
    );
    const charged = Decimal.sum(...proof.map((fee) => fee.feeAmountRaw)).div(
      unit,
    );
    return listed.minus(gross).abs().gt(tolerance) ||
      listed.minus(charged).minus(actual).abs().gt(tolerance)
      ? undefined
      : charged;
  }
  if (actual.minus(gross).abs().lte(tolerance)) return new Decimal(0);
  return actual.lt(gross)
    ? derivedTax(operation, side, decimals, gross, actual, parts, receipt.slot)
    : undefined;
}

// The tax charged on a token whose receipt shows less than the gross amount
// (Meteora's claimed fee plus the withdrawn residual), when it is exactly the
// Token-2022 fee of the schedule the operation recorded: basis points rounded
// up and capped per transfer. The program may move the parts in one transfer
// or in several, so the tax must equal the sum of the fees of one way of
// grouping the parts (each group is one transfer, capped on its own); no
// other amount is accepted, with or without a cap. A token with no recorded
// fee, or whose announced schedule is not yet in force, has no schedule, so
// nothing is returned and the caller rejects the difference.
function derivedTax(
  operation: Operation,
  side: "X" | "Y",
  decimals: number,
  residual: Decimal,
  actual: Decimal,
  parts: Decimal[],
  slot: number | undefined,
) {
  const unit = new Decimal(10).pow(decimals);
  const raw = (amount: Decimal) => {
    const value = amount.mul(unit);
    return value.isFinite() && value.isInteger() && !value.isNegative()
      ? BigInt(value.toFixed(0))
      : undefined;
  };
  const gross = raw(residual),
    arrived = raw(actual),
    pieces = parts.map(raw);
  if (
    gross === undefined ||
    arrived === undefined ||
    arrived >= gross ||
    pieces.some((piece) => piece === undefined)
  )
    return undefined;
  const charged = gross - arrived;
  const moved = (pieces as bigint[]).filter((piece) => piece > 0n);
  // Every way of grouping the parts into transfers (at most a handful).
  const groupings = (rest: bigint[]): bigint[][] =>
    rest.length === 0
      ? [[]]
      : groupings(rest.slice(1)).flatMap((groups) => [
          [rest[0], ...groups],
          ...groups.map((_group, i) =>
            groups.map((other, j) => (i === j ? other + rest[0] : other)),
          ),
        ]);
  const epoch =
    operation.network === "mainnet-beta" ? epochOfSlot(slot) : undefined;
  for (const schedule of recordedTransferFees(operation.details, side, epoch)) {
    for (const groups of groupings(moved)) {
      const fee = groups.reduce(
        (sum, group) =>
          sum +
          transferFeeRaw(group, schedule.basisPoints, schedule.maximumFeeRaw),
        0n,
      );
      if (fee === charged) return new Decimal(charged.toString()).div(unit);
    }
  }
  return undefined;
}
