import {
  ComputeBudgetProgram,
  PublicKey,
  SystemProgram,
  VersionedTransaction,
  type MessageCompiledInstruction,
} from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  NATIVE_MINT,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { IDL } from "@meteora-ag/dlmm";
import { localTransactionFee } from "./transaction-codec";
import {
  binArrayIndex,
  LIMIT_SALE_MAX_BINS,
  type LimitOrderPlace,
  type LimitOrderRedeem,
} from "./limit-sale";

/** Signing guard of "📈 Venda na rede" (limit-sale.ts). The transaction is
 * written by the DLMM SDK and recomposed here; before it is simulated and
 * again right before the key touches it, every instruction must be one of
 * these, and nothing else, with no lookup table:
 *
 * Placing the order (signers: the wallet, paying, and the new order account
 * the vault derived):
 * - compute budget: one unit limit, at most one unit price, within the
 *   approved priority fee;
 * - never initialize_bin_array (the owner's rule: a bin array's rent never
 *   comes back), nor any other DLMM instruction;
 * - exactly one place_limit_order: the planned pool, its reserve of the
 *   token sold (derived here) and that mint (SPL Token only), the planned order account, the wallet
 *   as payer, sender and owner (the order and everything it sells for are
 *   the owner's: another owner would be a gift), its own associated account
 *   as the source, the planned side, no relative bin, exactly the planned
 *   bins and amounts, no transfer-hook account, and the bin arrays of those
 *   bins as its only other accounts.
 *
 * Redeeming it (signer: the wallet):
 * - compute budget as above;
 * - the idempotent creation of the wallet's own associated account of one
 *   of the pool's two mints;
 * - exactly one cancel_limit_order of the planned order and bins, from the
 *   pool's own reserves (derived here) into the wallet's associated
 *   accounts of the pool's mints, with the mints' own token programs (none
 *   when no bin holds anything any more);
 * - CloseAccount of the wallet's WSOL account, back to the wallet (unwrap);
 * - exactly one close_limit_order_if_empty of that order, its rent to the
 *   wallet.
 *
 * The vault's own signing policy (signing-policy.ts, scope `limitOrder`)
 * still runs after this guard, which never replaces it. */
export const UNAUTHORIZED_LIMIT_ORDER_MESSAGE =
  "Transação da venda na rede com instrução não autorizada; nada foi assinado.";
export class UnauthorizedLimitOrderError extends Error {
  constructor(readonly reason: string) {
    super(`${UNAUTHORIZED_LIMIT_ORDER_MESSAGE} (${reason})`);
    this.name = "UnauthorizedLimitOrderError";
  }
}

type IdlInstruction = {
  name: string;
  discriminator: number[];
  accounts: { name: string }[];
};
const instructions = (IDL as unknown as { instructions: IdlInstruction[] })
  .instructions;
function layout(name: string) {
  const ix = instructions.find((candidate) => candidate.name === name);
  if (!ix) throw new Error(`IDL sem ${name}`);
  return {
    discriminator: Buffer.from(ix.discriminator),
    accounts: ix.accounts.map((account) => account.name),
  };
}
const PLACE = layout("place_limit_order");
const CANCEL = layout("cancel_limit_order");
const CLOSE = layout("close_limit_order_if_empty");

export function binArrayAddress(
  pool: PublicKey,
  index: number,
  program: PublicKey,
) {
  const bytes = Buffer.alloc(8);
  bytes.writeBigInt64LE(BigInt(index));
  return PublicKey.findProgramAddressSync(
    [Buffer.from("bin_array"), pool.toBytes(), bytes],
    program,
  )[0];
}
const bitmapExtensionAddress = (pool: PublicKey, program: PublicKey) =>
  PublicKey.findProgramAddressSync(
    [Buffer.from("bitmap"), pool.toBytes()],
    program,
  )[0];
/** The pool's reserve of a mint (the program's PDA: pool, mint). */
export const reserveAddress = (
  pool: PublicKey,
  mint: PublicKey,
  program: PublicKey,
) =>
  PublicKey.findProgramAddressSync(
    [pool.toBuffer(), mint.toBuffer()],
    program,
  )[0];
/** The SPL Memo program the cancel names (the SDK's MEMO_PROGRAM_ID). */
const MEMO_PROGRAM = new PublicKey(
  "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",
);
const eventAuthority = (program: PublicKey) =>
  PublicKey.findProgramAddressSync(
    [Buffer.from("__event_authority")],
    program,
  )[0];

export type LimitPlaceLimits = {
  wallet: string;
  dlmmProgram: string;
  place: LimitOrderPlace;
  priorityFeeLamports: number;
};
export type LimitRedeemLimits = {
  wallet: string;
  dlmmProgram: string;
  redeem: LimitOrderRedeem;
  mintX: string;
  mintY: string;
  tokenXProgram: string;
  tokenYProgram: string;
  priorityFeeLamports: number;
};

/** What every check shares: the decoded message, its accounts and a
 * compute-budget counter. */
function frame(
  encoded: string,
  wallet: PublicKey,
  signers: number,
  reject: (reason: string) => never,
) {
  let tx: VersionedTransaction;
  try {
    tx = VersionedTransaction.deserialize(Buffer.from(encoded, "base64"));
  } catch {
    return reject("transação ilegível");
  }
  const message = tx.message;
  if (
    message.header.numRequiredSignatures !== signers ||
    !message.staticAccountKeys[0]?.equals(wallet) ||
    message.addressTableLookups.length
  )
    reject("assinantes ou tabela de endereços fora do previsto");
  const keys = message.staticAccountKeys;
  let unitLimits = 0,
    unitPrices = 0;
  const budget = (ix: MessageCompiledInstruction, data: Buffer) => {
    if (ix.accountKeyIndexes.length) reject("compute budget com contas");
    if (data[0] === 2 && data.length === 5) {
      if (++unitLimits > 1) reject("dois limites de compute");
    } else if (data[0] === 3 && data.length === 9) {
      if (++unitPrices > 1) reject("dois preços de compute");
    } else reject("compute budget");
  };
  const finish = (priorityFeeLamports: number) => {
    if (unitLimits !== 1) reject("sem limite de compute");
    const fee = localTransactionFee(message);
    if (
      fee === undefined ||
      BigInt(fee) - BigInt(signers) * 5000n > BigInt(priorityFeeLamports)
    )
      reject("taxa de prioridade acima do aprovado");
  };
  return { tx, message, keys, budget, finish };
}

const isDiscriminator = (data: Buffer, discriminator: Buffer) =>
  data.length >= 8 && data.subarray(0, 8).equals(discriminator);

/** place_limit_order's arguments, read as the program reads them (Borsh):
 * is_ask_side, 16 bytes of padding, relative_bin (an option), the bins and
 * the remaining-accounts slices. undefined when the bytes are not exactly
 * that. */
export function decodePlaceArgs(data: Buffer) {
  let at = 8;
  const need = (bytes: number) => at + bytes <= data.length;
  if (!need(1 + 16 + 1)) return undefined;
  const askByte = data[at++];
  if (askByte > 1) return undefined;
  const padding = data.subarray(at, at + 16);
  at += 16;
  const relative = data[at++];
  if (relative > 1) return undefined;
  if (relative === 1) {
    if (!need(8)) return undefined;
    at += 8;
  }
  if (!need(4)) return undefined;
  const count = data.readUInt32LE(at);
  at += 4;
  if (count > 50 || !need(count * 12)) return undefined;
  const bins: { id: number; amount: bigint }[] = [];
  for (let i = 0; i < count; i++) {
    bins.push({
      id: data.readInt32LE(at),
      amount: data.readBigUInt64LE(at + 4),
    });
    at += 12;
  }
  if (!need(4)) return undefined;
  const slices = data.readUInt32LE(at);
  at += 4;
  if (slices > 8) return undefined;
  const hookAccounts: number[] = [];
  for (let i = 0; i < slices; i++) {
    if (!need(1)) return undefined;
    const kind = data[at++];
    // TransferHookMultiReward carries its index.
    if (kind === 3) {
      if (!need(1)) return undefined;
      at++;
    } else if (kind > 4) return undefined;
    if (!need(1)) return undefined;
    hookAccounts.push(data[at++]);
  }
  if (at !== data.length) return undefined;
  return {
    isAsk: askByte === 1,
    paddingZero: padding.every((byte) => byte === 0),
    relativeBin: relative === 1,
    bins,
    hookAccounts,
  };
}

/** Where a cancel's remaining-accounts slices end (each: its kind, the
 * index of a multi-reward hook, its length), or -1 when they do not fit. */
function cancelSlicesEnd(data: Buffer, start: number) {
  let at = start;
  if (at + 4 > data.length) return -1;
  const slices = data.readUInt32LE(at);
  at += 4;
  if (slices > 8) return -1;
  for (let i = 0; i < slices; i++) {
    if (at >= data.length) return -1;
    const kind = data[at++];
    if (kind > 4) return -1;
    if (kind === 3) at++;
    if (at >= data.length) return -1;
    at++;
  }
  return at;
}

/** Pure check of the order's placement. Throws UnauthorizedLimitOrderError
 * on the first thing outside the allowlist. */
export function assertLimitPlaceTransaction(
  encoded: string,
  limits: LimitPlaceLimits,
) {
  const reject = (reason: string): never => {
    throw new UnauthorizedLimitOrderError(reason);
  };
  const { place } = limits;
  let wallet: PublicKey,
    program: PublicKey,
    pool: PublicKey,
    order: PublicKey,
    mint: PublicKey;
  try {
    wallet = new PublicKey(limits.wallet);
    program = new PublicKey(limits.dlmmProgram);
    pool = new PublicKey(place.pool);
    order = new PublicKey(place.order);
    mint = new PublicKey(place.mint);
  } catch {
    return reject("conta inválida no plano");
  }
  if (
    place.kind !== "place" ||
    !place.bins.length ||
    place.bins.length > LIMIT_SALE_MAX_BINS ||
    !Number.isSafeInteger(limits.priorityFeeLamports) ||
    limits.priorityFeeLamports < 0 ||
    mint.equals(NATIVE_MINT)
  )
    reject("plano fora dos limites");
  const { message, keys, budget, finish } = frame(encoded, wallet, 2, reject);
  // The two signers: the wallet (fee payer) and the new order account.
  if (!keys[1]?.equals(order)) reject("a conta da ordem não é a planejada");
  // The pool's own reserve of the token sold, derived (never read from the
  // plan): tokens leave the wallet into nothing else.
  const reserve = reserveAddress(pool, mint, program);
  const userToken = getAssociatedTokenAddressSync(
    mint,
    wallet,
    true,
    TOKEN_PROGRAM_ID,
  );
  const arrays = [...new Set(place.bins.map((bin) => binArrayIndex(bin.id)))];
  const arrayKeys = arrays.map((index) =>
    binArrayAddress(pool, index, program),
  );
  let placed = 0;
  for (const ix of message.compiledInstructions) {
    const target = keys[ix.programIdIndex];
    const data = Buffer.from(ix.data);
    const key = (index: number) => keys[ix.accountKeyIndexes[index]];
    if (!target) return reject("programa ausente");
    if (target.equals(ComputeBudgetProgram.programId)) {
      budget(ix, data);
      continue;
    }
    if (!target.equals(program)) reject(`programa ${target.toBase58()}`);
    if (!isDiscriminator(data, PLACE.discriminator))
      reject("instrução DLMM fora da venda na rede");
    if (++placed > 1) reject("duas ordens");
    const at = (name: string) => key(PLACE.accounts.indexOf(name));
    const extension = at("bin_array_bitmap_extension");
    if (
      !at("lb_pair")?.equals(pool) ||
      !(
        extension?.equals(program) ||
        extension?.equals(bitmapExtensionAddress(pool, program))
      ) ||
      !at("reserve")?.equals(reserve) ||
      !at("token_mint")?.equals(mint) ||
      !at("limit_order")?.equals(order) ||
      !at("payer")?.equals(wallet) ||
      !at("owner")?.equals(wallet) ||
      !at("sender")?.equals(wallet) ||
      !at("user_token")?.equals(userToken) ||
      !at("token_program")?.equals(TOKEN_PROGRAM_ID) ||
      !at("system_program")?.equals(SystemProgram.programId) ||
      !at("event_authority")?.equals(eventAuthority(program)) ||
      !at("program")?.equals(program)
    )
      reject("contas da ordem fora do plano");
    // The other accounts: exactly the bin arrays of the planned bins.
    const rest = ix.accountKeyIndexes
      .slice(PLACE.accounts.length)
      .map((index) => keys[index]);
    if (
      rest.length !== arrayKeys.length ||
      arrayKeys.some((expected) => !rest.some((k) => k?.equals(expected)))
    )
      reject("bin arrays fora do plano");
    const args = decodePlaceArgs(data);
    if (!args) return reject("parâmetros da ordem ilegíveis");
    if (
      args.isAsk !== (place.side === "ask") ||
      !args.paddingZero ||
      args.relativeBin ||
      args.hookAccounts.some((length) => length !== 0) ||
      args.bins.length !== place.bins.length ||
      args.bins.some(
        (bin, i) =>
          bin.id !== place.bins[i].id ||
          bin.amount !== BigInt(place.bins[i].amount),
      )
    )
      reject("faixas da ordem fora do plano");
  }
  if (placed !== 1) reject("sem a ordem");
  finish(limits.priorityFeeLamports);
}

/** Pure check of the redemption (cancel every bin and close the order). */
export function assertLimitRedeemTransaction(
  encoded: string,
  limits: LimitRedeemLimits,
) {
  const reject = (reason: string): never => {
    throw new UnauthorizedLimitOrderError(reason);
  };
  const { redeem } = limits;
  let wallet: PublicKey,
    program: PublicKey,
    pool: PublicKey,
    order: PublicKey,
    mintX: PublicKey,
    mintY: PublicKey,
    programX: PublicKey,
    programY: PublicKey;
  try {
    wallet = new PublicKey(limits.wallet);
    program = new PublicKey(limits.dlmmProgram);
    pool = new PublicKey(redeem.pool);
    order = new PublicKey(redeem.order);
    mintX = new PublicKey(limits.mintX);
    mintY = new PublicKey(limits.mintY);
    programX = new PublicKey(limits.tokenXProgram);
    programY = new PublicKey(limits.tokenYProgram);
  } catch {
    return reject("conta inválida no plano");
  }
  const tokenPrograms = [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID];
  if (
    redeem.kind !== "redeem" ||
    redeem.bins.length > 50 ||
    !tokenPrograms.some((p) => p.equals(programX)) ||
    !tokenPrograms.some((p) => p.equals(programY)) ||
    !Number.isSafeInteger(limits.priorityFeeLamports) ||
    limits.priorityFeeLamports < 0
  )
    reject("plano fora dos limites");
  const { message, keys, budget, finish } = frame(encoded, wallet, 1, reject);
  const ataX = getAssociatedTokenAddressSync(mintX, wallet, true, programX);
  const ataY = getAssociatedTokenAddressSync(mintY, wallet, true, programY);
  const wsol = mintX.equals(NATIVE_MINT)
    ? ataX
    : mintY.equals(NATIVE_MINT)
      ? ataY
      : undefined;
  const arrayKeys = [
    ...new Set(redeem.bins.map((id) => binArrayIndex(id))),
  ].map((index) => binArrayAddress(pool, index, program));
  let cancelled = 0,
    closed = 0;
  for (const ix of message.compiledInstructions) {
    const target = keys[ix.programIdIndex];
    const data = Buffer.from(ix.data);
    const key = (index: number) => keys[ix.accountKeyIndexes[index]];
    if (!target) return reject("programa ausente");
    if (target.equals(ComputeBudgetProgram.programId)) {
      budget(ix, data);
      continue;
    }
    if (target.equals(ASSOCIATED_TOKEN_PROGRAM_ID)) {
      // payer, ata, owner, mint, system, token program.
      const mint = key(3);
      const tokenProgram = key(5);
      if (
        data.length !== 1 ||
        data[0] !== 1 ||
        !key(0)?.equals(wallet) ||
        !key(2)?.equals(wallet) ||
        !(
          (mint?.equals(mintX) &&
            key(1)?.equals(ataX) &&
            tokenProgram?.equals(programX)) ||
          (mint?.equals(mintY) &&
            key(1)?.equals(ataY) &&
            tokenProgram?.equals(programY))
        )
      )
        reject("conta de token fora da carteira");
      continue;
    }
    if (target.equals(TOKEN_PROGRAM_ID)) {
      // Only the unwrap: CloseAccount of the wallet's WSOL to the wallet.
      if (
        !wsol ||
        data.length !== 1 ||
        data[0] !== 9 ||
        !key(0)?.equals(wsol) ||
        !key(1)?.equals(wallet) ||
        !key(2)?.equals(wallet)
      )
        reject("instrução de token fora do resgate");
      continue;
    }
    if (!target.equals(program)) reject(`programa ${target.toBase58()}`);
    if (isDiscriminator(data, CANCEL.discriminator)) {
      if (++cancelled > 1) reject("dois cancelamentos");
      const at = (name: string) => key(CANCEL.accounts.indexOf(name));
      const extension = at("bin_array_bitmap_extension");
      if (
        !at("lb_pair")?.equals(pool) ||
        !(
          extension?.equals(program) ||
          extension?.equals(bitmapExtensionAddress(pool, program))
        ) ||
        !at("reserve_x")?.equals(reserveAddress(pool, mintX, program)) ||
        !at("reserve_y")?.equals(reserveAddress(pool, mintY, program)) ||
        !at("limit_order")?.equals(order) ||
        !at("owner")?.equals(wallet) ||
        !at("owner_token_x")?.equals(ataX) ||
        !at("owner_token_y")?.equals(ataY) ||
        !at("token_x_mint")?.equals(mintX) ||
        !at("token_y_mint")?.equals(mintY) ||
        !at("token_x_program")?.equals(programX) ||
        !at("token_y_program")?.equals(programY) ||
        !at("memo_program")?.equals(MEMO_PROGRAM) ||
        !at("event_authority")?.equals(eventAuthority(program)) ||
        !at("program")?.equals(program)
      )
        reject("contas do resgate fora do plano");
      const rest = ix.accountKeyIndexes
        .slice(CANCEL.accounts.length)
        .map((index) => keys[index]);
      if (
        arrayKeys.some((expected) => !rest.some((k) => k?.equals(expected))) ||
        rest.some((k) => k?.equals(wallet))
      )
        reject("bin arrays fora do plano");
      // bins: Vec<i32>, then the remaining-accounts slices, and nothing
      // after them.
      if (data.length < 12) reject("parâmetros do resgate ilegíveis");
      const count = data.readUInt32LE(8);
      if (count !== redeem.bins.length || data.length < 12 + count * 4 + 4)
        reject("faixas do resgate fora do plano");
      for (let i = 0; i < count; i++)
        if (data.readInt32LE(12 + i * 4) !== redeem.bins[i])
          reject("faixas do resgate fora do plano");
      if (cancelSlicesEnd(data, 12 + count * 4) !== data.length)
        reject("parâmetros do resgate ilegíveis");
      continue;
    }
    if (isDiscriminator(data, CLOSE.discriminator)) {
      if (++closed > 1) reject("dois fechamentos");
      const at = (name: string) => key(CLOSE.accounts.indexOf(name));
      if (
        data.length !== 8 ||
        !at("limit_order")?.equals(order) ||
        !at("owner")?.equals(wallet) ||
        !at("rent_receiver")?.equals(wallet)
      )
        reject("fechamento da ordem fora do plano");
      continue;
    }
    reject("instrução DLMM fora do resgate");
  }
  // Nothing left in any bin: only the close (its rent).
  if (cancelled !== (redeem.bins.length ? 1 : 0) || closed !== 1)
    reject("resgate incompleto");
  finish(limits.priorityFeeLamports);
}
