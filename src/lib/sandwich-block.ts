import { SOL } from "./tokens";

/** Level 2 of the sandwich detection (G16): what the block of a sale says.
 *
 * Pure: a block already read (sandwich-check.ts reads it), the signature of
 * our sale, the mint sold and our wallet go in; a verdict comes out. Nothing
 * here decodes a DEX: only the balances every transaction carries in its
 * `meta` (lamports and token balances before and after) are read, so it
 * works the same for any pool, aggregator or private program.
 *
 * Direction. Our transaction SELLS the token, so the attack on it is in the
 * same direction: the attacker SELLS the token right before us (pushing its
 * price down to the minimum our slippage accepts) and BUYS IT BACK right
 * after us, cheaper. A wallet that buys before our sale and sells after it
 * improves the price we get and loses money: that is not an attack and is
 * never reported. (Buying before and selling after is the sandwich of a
 * victim that BUYS; `victim: "buy"` reads that one, unused today.)
 *
 * "Confirmed" names a wallet and a value: it is an accusation, and anything
 * short of all of this is "inconclusive" (the first notice already said
 * "possible") or "not-found":
 * 1. ONE wallet, the owner of the token accounts in both legs, that SIGNED
 *    both transactions: one within SANDWICH_MAX_DISTANCE positions before
 *    our sale, the other within as many after it, both successful, neither
 *    signed by us. Two owners are never one attacker, whatever signer or
 *    fee payer they share (relayers and keepers sign for strangers), and an
 *    owner that signs nothing (an account of a program) is never confirmed:
 *    by balances alone it cannot be told from a pool, not even from one of
 *    another venue that an arbitrage moved our pool against.
 * 2. Direction, read on that wallet itself: before our sale it lost the
 *    token and received SOL, after it it received the token and paid SOL.
 * 3. Both legs are real payments in SOL or wSOL: each at least
 *    MIN_LEG_LAMPORTS, and the price they imply (SOL per token) within
 *    PRICE_FACTOR of each other. A fee is not a payment.
 * 4. Tokens bought back within TOKEN_RATIO of the tokens sold.
 * 5. The same pool as ours (the plan's rule, from balances): in both legs
 *    an account that also moved the token in OUR transaction took the other
 *    side.
 * 6. Right before and right after: between the first leg and our sale, and
 *    between our sale and the second leg, there are only transactions that
 *    do not move the token or other wallets selling it (other victims).
 * 7. A gain: the two SOL legs, fees and tips paid in them included, plus
 *    any token left over at the price of the wallet's own buy-back
 *    (`grossSol`), positive.
 *
 * The value is always an estimate of what the round trip left the attacker
 * (never of what our sale lost: balances do not say what the price would
 * have been). A plain SOL payment the same wallet makes in another
 * transaction of the window (the tip of a bundle sent apart) is taken out
 * of it and told; whatever else it spends there is not a cost of the round
 * trip, and a tip paid by another account is not seen. When such tips take
 * the whole gain the verdict is still "confirmed", with no value: the
 * round trip around our sale is proven by 1 to 7 whoever kept the money
 * (the validator, here), and a negative "extracted value" would be false.
 * With other victims between the legs, the gain came from all of them.
 * "The same pool" is what balances prove: the same account that held the
 * liquidity our sale went through (an authority several pools share, or an
 * account of the route, reads the same).
 *
 * Limits, all on the side of not confirming:
 * - An attacker that keeps its tokens in an account of its own program, or
 *   uses two wallets, or attacks through another pool of the token, is a
 *   doubt, never a confirmation.
 * - A route with several hops may have been attacked on a hop that does not
 *   move this mint at all (token → USDC → SOL, attacked on USDC → SOL): not
 *   seen. Legs paid in something other than SOL: a doubt.
 * - Legs farther than SANDWICH_MAX_DISTANCE from our sale, or the second one
 *   in a later block, are not looked for (sandwich-check.ts says why only
 *   one block is read).
 *
 * Cost: one pass to find our transaction, then only the transactions of
 * the window are read, whatever the size of the block. */

/** One transaction of a block, reduced to what the analysis reads. */
export type BlockTx = {
  signature: string;
  /** Fee payer first. */
  signers: string[];
  /** Every account of the message, lookup tables included, in the order
   * `meta` indexes them. */
  keys: string[];
  /** Absent: the block came without this transaction's `meta`. */
  meta?: {
    failed: boolean;
    preBalances: number[];
    postBalances: number[];
    tokens: { mint: string; owner?: string; pre: bigint; post: bigint }[];
  };
};

const text = (value: unknown) =>
  typeof value === "string" && value ? value : undefined;
const atomic = (value: unknown) => {
  const amount = (value as { uiTokenAmount?: { amount?: unknown } })
    ?.uiTokenAmount?.amount;
  return typeof amount === "string" && /^\d+$/.test(amount)
    ? BigInt(amount)
    : undefined;
};
const lamports = (value: unknown) =>
  Array.isArray(value) && value.every((item) => Number.isSafeInteger(item))
    ? (value as number[])
    : undefined;

/** The `result` of `getBlock`, in either shape a node answers with:
 * `transactionDetails: "accounts"` (account keys as objects, what the
 * service asks for) or `"full"` with `json`/`jsonParsed` encoding. Null when
 * it is not a block; a transaction that cannot be read keeps its place in
 * the order with no `meta`. */
export function readBlock(raw: unknown): BlockTx[] | null {
  const list = (raw as { transactions?: unknown })?.transactions;
  if (!Array.isArray(list)) return null;
  return list.map((entry): BlockTx => {
    const tx = (entry as { transaction?: Record<string, unknown> })
      ?.transaction;
    const meta = (entry as { meta?: Record<string, unknown> | null })?.meta;
    const signatures = Array.isArray(tx?.signatures) ? tx.signatures : [];
    const message = (tx?.message ?? tx) as Record<string, unknown> | undefined;
    const listed = Array.isArray(message?.accountKeys)
      ? message.accountKeys
      : [];
    const keys: string[] = [];
    const signers: string[] = [];
    let readable = !!text(signatures[0]);
    for (const key of listed) {
      const address = text(key) ?? text((key as { pubkey?: unknown })?.pubkey);
      if (!address) {
        readable = false;
        break;
      }
      keys.push(address);
      if (typeof key === "object" && (key as { signer?: unknown }).signer)
        signers.push(address);
    }
    if (listed.length && typeof listed[0] === "string") {
      // Raw message: the signers are its first keys, and the accounts of
      // lookup tables come after the static ones, writable first.
      const required = Number(
        (message?.header as { numRequiredSignatures?: unknown })
          ?.numRequiredSignatures ?? signatures.length,
      );
      signers.push(...keys.slice(0, Number.isInteger(required) ? required : 0));
      const loaded = meta?.loadedAddresses as
        | { writable?: unknown; readonly?: unknown }
        | undefined;
      for (const group of [loaded?.writable, loaded?.readonly])
        if (Array.isArray(group))
          for (const address of group) if (text(address)) keys.push(address);
    }
    const base: BlockTx = {
      signature: text(signatures[0]) ?? "",
      signers,
      keys,
    };
    const preBalances = lamports(meta?.preBalances);
    const postBalances = lamports(meta?.postBalances);
    if (!readable || !signers.length || !meta || !preBalances || !postBalances)
      return base;
    const rows = new Map<
      number,
      { mint: string; owner?: string; pre: bigint; post: bigint }
    >();
    for (const side of ["pre", "post"] as const) {
      const balances = meta[`${side}TokenBalances`];
      // A node that omits token balances says nothing about tokens.
      if (!Array.isArray(balances)) return base;
      for (const balance of balances) {
        const index = Number(
          (balance as { accountIndex?: unknown })?.accountIndex,
        );
        const mint = text((balance as { mint?: unknown })?.mint);
        const amount = atomic(balance);
        if (!Number.isInteger(index) || !mint || amount === undefined)
          return base;
        const row = rows.get(index) ?? { mint, pre: 0n, post: 0n };
        row[side] = amount;
        row.owner = text((balance as { owner?: unknown })?.owner) ?? row.owner;
        rows.set(index, row);
      }
    }
    return {
      ...base,
      meta: {
        failed: meta.err !== null && meta.err !== undefined,
        preBalances,
        postBalances,
        tokens: [...rows.values()],
      },
    };
  });
}

/** Tokens bought back against tokens sold may differ by this much. */
export const TOKEN_RATIO = 1.25;
/** The prices of the two legs (SOL per token) may differ by this much. */
export const PRICE_FACTOR = 2;
export const MIN_LEG_LAMPORTS = 5_000_000n;
/** How many positions before and after our sale the legs are looked for:
 * a bundle is adjacent, and a leader ordering its own block may leave other
 * victims or unrelated transactions in between. */
export const SANDWICH_MAX_DISTANCE = 6;

export type SandwichDoubt =
  /** The block read does not hold our sale, or it cannot be read there. */
  | "sale-not-in-block"
  /** Our own transaction does not show our wallet selling the mint. */
  | "sale-unreadable"
  /** Some transaction around the sale came without balances. */
  | "block-incomplete"
  /** A round trip around the sale by one wallet, but with other trades of
   * the token in between. */
  | "not-adjacent"
  /** A round trip of the token around the sale by one wallet, without a
   * payment in SOL on both legs (another token, a transfer, only fees). */
  | "no-sol-leg"
  /** Both legs paid in SOL, at prices too far apart to be one round trip. */
  | "price-mismatch"
  /** A round trip by one wallet through a pool our sale did not use. */
  | "other-pool"
  /** A sale right before ours and a purchase of the same size right after
   * it, by two different wallets (with or without a signer in common). */
  | "different-wallets"
  /** The round trip is in an account that signs nothing, under one signer:
   * a program's account, or a pool. */
  | "program-account";

export type SandwichLegs = {
  /** The wallet that owns the token accounts and signed both legs. In a
   * doubt: the owner of the first leg, or the signer the legs share. */
  attacker: string;
  /** In a doubt only: owner of the token accounts when it is not
   * `attacker`. */
  holder?: string;
  /** Before our sale: the attacker's own trade in our direction. */
  frontSignature: string;
  /** After our sale: the trade that undoes it. */
  backSignature: string;
  /** Atomic units of the mint moved by each leg (absolute). */
  frontTokenAtomic: string;
  backTokenAtomic: string;
  /** SOL each leg moved for the attacker's side, fees and tips paid in it
   * included (positive = received). */
  frontSol: number;
  backSol: number;
  /** Tokens the attacker ended with, against where it started (atomic). */
  tokenNetAtomic: string;
  /** Other wallets that sold the token between the two legs. */
  otherVictims: number;
  /** A confirmed round trip: the two SOL legs plus the token left over at
   * the price of the second leg, before anything paid apart. */
  grossSol?: number;
  /** Plain SOL payments of the attacker in other transactions of the
   * window (a tip sent apart): out of `profitSol`. */
  tipSol?: number;
  /** ESTIMATE of what the round trip left the attacker, in SOL: `grossSol`
   * less `tipSol`. Absent when it cannot be told, and when the tips sent
   * apart take the whole gain (never a negative value). */
  profitSol?: number;
};
export type SandwichVerdict =
  | ({ status: "confirmed" } & SandwichLegs & { grossSol: number })
  | { status: "not-found" }
  | ({ status: "inconclusive"; reason: SandwichDoubt } & Partial<SandwichLegs>);

type Leg = {
  index: number;
  tx: BlockTx;
  owner: string;
  /** The owner of the token account signed the transaction. */
  signed: boolean;
  /** A pool of our own route took the other side of it. */
  viaRoute: boolean;
  /** Change of the mint (atomic) and of SOL + wSOL (lamports). */
  token: bigint;
  sol: bigint;
};
/** A transaction of the window, as far as the token goes. */
type Seen =
  | { kind: "quiet" }
  /** No balances: it may be anything. */
  | { kind: "unknown" }
  | { kind: "trade"; legs: Leg[]; sameSide: boolean };

const abs = (value: bigint) => (value < 0n ? -value : value);
const within = (a: number, b: number, factor: number) =>
  a > 0 && b > 0 && Math.max(a, b) / Math.min(a, b) <= factor;

/** Change of the mint per owner of token account in one transaction. Null
 * when a balance of the mint has no owner (very old nodes). */
function mintMoves(tx: BlockTx, mint: string) {
  const moves = new Map<string, bigint>();
  for (const row of tx.meta!.tokens) {
    if (row.mint !== mint || row.post === row.pre) continue;
    if (!row.owner) return null;
    moves.set(row.owner, (moves.get(row.owner) ?? 0n) + row.post - row.pre);
  }
  for (const [owner, delta] of moves) if (delta === 0n) moves.delete(owner);
  return moves;
}
/** SOL and wSOL change of these accounts in one transaction. */
function solMove(tx: BlockTx, side: Set<string>) {
  const meta = tx.meta!;
  let total = 0n;
  tx.keys.forEach((key, index) => {
    if (!side.has(key)) return;
    const [pre, post] = [meta.preBalances[index], meta.postBalances[index]];
    if (pre !== undefined && post !== undefined) total += BigInt(post - pre);
  });
  for (const row of meta.tokens)
    if (row.mint === SOL && row.owner && side.has(row.owner))
      total += row.post - row.pre;
  return total;
}

/** What `wallet` only PAYS in a transaction: it is the fee payer, no token
 * balance of anybody changes, it loses SOL and exactly one other account
 * gains (a plain transfer: the tip of a bundle sent apart). Anything else
 * the wallet spends SOL on is its own business, not a cost of the round
 * trip. Lamports, the fee included. */
function solPayment(tx: BlockTx, wallet: string) {
  const meta = tx.meta;
  if (!meta || meta.failed || tx.signers[0] !== wallet) return 0n;
  if (meta.tokens.some((row) => row.pre !== row.post)) return 0n;
  let spent = 0n;
  let receivers = 0;
  for (let index = 0; index < tx.keys.length; index++) {
    const delta =
      (meta.postBalances[index] ?? 0) - (meta.preBalances[index] ?? 0);
    if (tx.keys[index] === wallet) spent -= BigInt(delta);
    else if (delta > 0) receivers++;
    else if (delta < 0) return 0n;
  }
  return receivers === 1 && spent > 0n ? spent : 0n;
}

export function analyzeSandwich(input: {
  transactions: BlockTx[];
  /** Signature of our sale. */
  signature: string;
  /** The token sold. */
  mint: string;
  wallet: string;
  /** What our transaction does with the mint. */
  victim?: "sell" | "buy";
}): SandwichVerdict {
  const { transactions, signature, mint, wallet } = input;
  // +1: the first leg moves the mint out of the attacker (it sells).
  const out = input.victim === "buy" ? -1n : 1n;
  const doubt = (reason: SandwichDoubt): SandwichVerdict => ({
    status: "inconclusive",
    reason,
  });
  const ours = transactions.findIndex((tx) => tx.signature === signature);
  if (ours < 0) return doubt("sale-not-in-block");
  const sale = transactions[ours];
  const saleMoves = sale.meta && !sale.meta.failed && mintMoves(sale, mint);
  if (!saleMoves || !((saleMoves.get(wallet) ?? 0n) * out < 0n))
    return doubt("sale-unreadable");
  // Whoever else moved the mint in our own transaction is our route.
  const route = new Set(saleMoves.keys());
  route.delete(wallet);

  const first = Math.max(0, ours - SANDWICH_MAX_DISTANCE);
  const last = Math.min(transactions.length - 1, ours + SANDWICH_MAX_DISTANCE);
  const seen = new Map<number, Seen>();
  let incomplete = false;
  for (let index = first; index <= last; index++) {
    if (index === ours) continue;
    const tx = transactions[index];
    // Ours too (another attempt of this sale): never a leg, never a trade.
    if (tx.signers.includes(wallet)) {
      seen.set(index, { kind: "quiet" });
      continue;
    }
    const moves = tx.meta && !tx.meta.failed ? mintMoves(tx, mint) : undefined;
    if (!tx.meta || moves === null) {
      incomplete = true;
      seen.set(index, { kind: "unknown" });
      continue;
    }
    moves?.delete(wallet);
    if (!moves?.size) {
      seen.set(index, { kind: "quiet" });
      continue;
    }
    const parties = [...moves].map(([owner, token]) => ({
      owner,
      token,
      signed: tx.signers.includes(owner),
    }));
    // The signers' own accounts say which side the signer is on; without
    // any, a party outside our route may be an account the signer drives.
    const own = parties.filter((party) => party.signed);
    seen.set(index, {
      kind: "trade",
      sameSide: own.length > 0 && own.every((party) => party.token * out < 0n),
      legs: (own.length ? own : parties)
        .filter((party) => !route.has(party.owner))
        .map((party) => ({
          ...party,
          index,
          tx,
          viaRoute: parties.some(
            (other) => route.has(other.owner) && other.token * party.token < 0n,
          ),
          sol: solMove(tx, new Set([...tx.signers, party.owner])),
        })),
    });
  }
  /** Prefix count of what may stand between a leg and our sale without
   * breaking "right before / right after": nothing but quiet transactions
   * and other victims. */
  const blockers: number[] = [];
  const victims: number[] = [];
  for (let index = first, blocked = 0, sold = 0; index <= last; index++) {
    const entry = seen.get(index);
    if (entry?.kind === "unknown") blocked++;
    else if (entry?.kind === "trade")
      if (entry.sameSide) sold++;
      else blocked++;
    blockers[index - first] = blocked;
    victims[index - first] = sold;
  }
  /** Counts strictly between two positions of the window. */
  const between = (counts: number[], front: number, back: number) =>
    counts[back - 1 - first] - counts[front - first];

  const describe = (front: Leg, back: Leg): SandwichLegs => {
    const shared = front.tx.signers.find((signer) =>
      back.tx.signers.includes(signer),
    );
    const attacker =
      front.signed || !shared ? front.owner : (shared ?? front.owner);
    return {
      attacker,
      ...(front.owner !== attacker ? { holder: front.owner } : {}),
      frontSignature: front.tx.signature,
      backSignature: back.tx.signature,
      frontTokenAtomic: abs(front.token).toString(),
      backTokenAtomic: abs(back.token).toString(),
      frontSol: Number(front.sol) / 1e9,
      backSol: Number(back.sol) / 1e9,
      tokenNetAtomic: (front.token + back.token).toString(),
      otherVictims: between(victims, front.index, back.index),
    };
  };
  /** SOL in on the first leg and out on the second, each a real payment. */
  const paid = (front: Leg, back: Leg) =>
    front.sol * out > 0n &&
    back.sol * out < 0n &&
    abs(front.sol) >= MIN_LEG_LAMPORTS &&
    abs(back.sol) >= MIN_LEG_LAMPORTS;
  const price = (leg: Leg) => Number(abs(leg.sol)) / Number(abs(leg.token));

  let confirmed: SandwichLegs | undefined;
  let doubtful: { reason: SandwichDoubt; legs: SandwichLegs } | undefined;
  // The later in this list, the closer it came to a confirmation.
  const rank: SandwichDoubt[] = [
    "program-account",
    "different-wallets",
    "no-sol-leg",
    "price-mismatch",
    "not-adjacent",
    "other-pool",
  ];
  const note = (reason: SandwichDoubt, front: Leg, back: Leg) => {
    if (!doubtful || rank.indexOf(reason) > rank.indexOf(doubtful.reason))
      doubtful = { reason, legs: describe(front, back) };
  };
  for (const [frontIndex, frontEntry] of seen) {
    if (frontIndex > ours || frontEntry.kind !== "trade") continue;
    for (const front of frontEntry.legs) {
      if (!(front.token * out < 0n)) continue;
      for (const [backIndex, backEntry] of seen) {
        if (backIndex < ours || backEntry.kind !== "trade") continue;
        for (const back of backEntry.legs) {
          if (!(back.token * out > 0n)) continue;
          if (
            !within(
              Number(abs(front.token)),
              Number(abs(back.token)),
              TOKEN_RATIO,
            )
          )
            continue;
          const adjacent = between(blockers, frontIndex, backIndex) === 0;
          const shared = front.tx.signers.some((signer) =>
            back.tx.signers.includes(signer),
          );
          if (front.owner !== back.owner) {
            // Two wallets: a doubt when everything else fits, never more,
            // whoever signed with them. An account no signer owns, with
            // another owner on the other leg, is a pool.
            if (
              front.signed &&
              back.signed &&
              adjacent &&
              paid(front, back) &&
              within(price(front), price(back), PRICE_FACTOR)
            )
              note("different-wallets", front, back);
            continue;
          }
          if (!front.signed || !back.signed) {
            // An account that signs nothing: its signer's, or a pool two
            // strangers traded against. Only one signer makes it a doubt.
            if (shared && adjacent && paid(front, back))
              note("program-account", front, back);
            continue;
          }
          if (!paid(front, back)) {
            if (adjacent) note("no-sol-leg", front, back);
            continue;
          }
          if (!within(price(front), price(back), PRICE_FACTOR)) {
            if (adjacent) note("price-mismatch", front, back);
            continue;
          }
          const legs = describe(front, back);
          let tips = 0n;
          for (const [index, entry] of seen)
            if (entry.kind === "quiet")
              tips += solPayment(transactions[index], front.owner);
          const gross =
            Number(front.sol + back.sol) +
            Number(front.token + back.token) * price(back);
          // A round trip at a loss extracted nothing from anybody.
          if (!(gross > 0)) continue;
          if (!adjacent) {
            note("not-adjacent", front, back);
            continue;
          }
          if (!front.viaRoute || !back.viaRoute) {
            note("other-pool", front, back);
            continue;
          }
          if (!confirmed || gross / 1e9 > confirmed.grossSol!)
            confirmed = {
              ...legs,
              grossSol: gross / 1e9,
              ...(tips > 0n ? { tipSol: Number(tips) / 1e9 } : {}),
              // Tips that take the whole gain leave no value to tell: the
              // round trip is proven all the same (see the header).
              ...(gross > Number(tips)
                ? { profitSol: (gross - Number(tips)) / 1e9 }
                : {}),
            };
        }
      }
    }
  }
  const proven = confirmed as SandwichLegs | undefined;
  if (proven)
    return { status: "confirmed", ...proven, grossSol: proven.grossSol! };
  const found = doubtful as
    | { reason: SandwichDoubt; legs: SandwichLegs }
    | undefined;
  if (found)
    return { status: "inconclusive", reason: found.reason, ...found.legs };
  return incomplete ? doubt("block-incomplete") : { status: "not-found" };
}
