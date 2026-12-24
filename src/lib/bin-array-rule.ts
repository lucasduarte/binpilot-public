import BN from "bn.js";
import {
  PublicKey,
  type AccountInfo,
  type TransactionInstruction,
} from "@solana/web3.js";
import { IDL } from "@meteora-ag/dlmm";
import { formatNumber } from "./display-format";
import { RefusalError } from "./refusal";
import { deriveBinArray } from "./sdk";
import { estimateRent, BIN_ARRAY_BYTES, BITMAP_BYTES } from "./account-rent";

/** The owner's rule: the bot never creates a bin array, nor
 * the pool's bitmap extension. Both are accounts of the pool, not of the
 * position: they record no payer, outlive the position that paid for them,
 * and whoever closes an empty one keeps its rent,
 * so it never comes back. Where one exists, using it costs nothing.
 *
 * Every builder that could create one refuses here, before any review
 * (openings and adds, reshapes, the follower's and the Auto Grid's moves,
 * the Auto Grid's blocks, the venda na rede, pool creation), and the
 * vault's signing policy refuses it again at signing (signing-policy.ts,
 * NEW_POOL_ACCOUNT_REASON). */

/** Why "Criar pool" is refused: a new pool has no bin array, so its first
 * position always creates them. */
export const CREATE_POOL_REFUSAL =
  "Criar pool fica desligado: a primeira posição numa pool nova sempre cria partes da pool (bin arrays), cujo aluguel não volta, e o bot nunca cria.";
/** Bins per bin array (the program's MAX_BIN_PER_ARRAY). */
export const BINS_PER_BIN_ARRAY = 70;
/** Bin arrays the pool's own bitmap covers (−512…511); past it a bin array
 * also needs the bitmap extension account. */
export const BITMAP_BIN_ARRAYS = 512;

export const binArrayOf = (binId: number) =>
  Math.floor(binId / BINS_PER_BIN_ARRAY);

/** Rent the rule spares (lamports): what creating them would cost. */
export function newPoolAccountRent(binArrays: number, bitmap: boolean) {
  return (
    BigInt(binArrays) * BigInt(estimateRent(BIN_ARRAY_BYTES)) +
    (bitmap ? BigInt(estimateRent(BITMAP_BYTES)) : 0n)
  );
}

const solText = (lamports: bigint) =>
  `${formatNumber(Number(lamports) / 1e9, { maximumFractionDigits: 4 })} SOL`;

/** Why a plan was refused: what is missing, what creating it would cost,
 * and (`hint`) what fits instead. */
export function newBinArrayMessage(
  binArrays: number,
  bitmap: boolean,
  hint?: string,
) {
  const arrays =
    binArrays === 1
      ? "passa por 1 parte da pool (bin array) que ainda não existe"
      : binArrays > 1
        ? `passa por ${binArrays} partes da pool (bin arrays) que ainda não existem`
        : undefined;
  const what = arrays
    ? bitmap
      ? `${arrays} e precisa da conta extra da pool (extensão do bitmap)`
      : arrays
    : bitmap
      ? "precisa da conta extra da pool (extensão do bitmap), que ainda não existe"
      : "passa por uma parte da pool que ainda não existe";
  const rent = newPoolAccountRent(arrays || bitmap ? binArrays : 1, bitmap);
  return `A faixa ${what}. Criar custaria ~${solText(rent)} que não voltam, e o bot nunca cria.${hint ? ` ${hint}` : ""}`;
}

/** A plan the rule refuses: a limit (the way out is another range), the
 * same on every build until someone else creates the account. */
export class NewBinArrayError extends RefusalError {
  constructor(
    readonly binArrays: number,
    readonly bitmap: boolean,
    hint?: string,
  ) {
    super("limit", newBinArrayMessage(binArrays, bitmap, hint));
    this.name = "NewBinArrayError";
  }
}
/** The rule's refusal, also when it travels as another error's cause. */
export function newBinArrayRefusal(error: unknown) {
  for (let depth = 0; error instanceof Error && depth < 5; depth++) {
    if (error instanceof NewBinArrayError) return error;
    error = (error as { cause?: unknown }).cause;
  }
  return undefined;
}

const discriminator = (name: string) =>
  Buffer.from(
    (
      IDL as unknown as {
        instructions: { name: string; discriminator: number[] }[];
      }
    ).instructions.find((ix) => ix.name === name)!.discriminator,
  );
const INIT_BIN_ARRAY = discriminator("initialize_bin_array");
const INIT_BITMAP_EXTENSION = discriminator(
  "initialize_bin_array_bitmap_extension",
);
const initializes = (
  ix: TransactionInstruction,
  program: PublicKey,
  what: Buffer,
) => ix.programId.equals(program) && ix.data.subarray(0, 8).equals(what);

/** The rule over the SDK's rebalance: its initBinArrayInstructions (one per
 * bin array that does not exist yet; anything there refuses the move) and
 * its rebalancePositionInstruction, where it puts the bitmap extension's
 * initialization among the move's own pre-instructions. */
export function assertNoRebalanceSetup(
  instructions: {
    initBinArrayInstructions: readonly TransactionInstruction[];
    rebalancePositionInstruction: readonly TransactionInstruction[];
  },
  program: PublicKey,
) {
  const setup = instructions.initBinArrayInstructions;
  const inMove = instructions.rebalancePositionInstruction;
  const bitmap = [...setup, ...inMove].some((ix) =>
    initializes(ix, program, INIT_BITMAP_EXTENSION),
  );
  const binArrays =
    setup.filter((ix) => !initializes(ix, program, INIT_BITMAP_EXTENSION))
      .length +
    inMove.filter((ix) => initializes(ix, program, INIT_BIN_ARRAY)).length;
  if (binArrays || bitmap) throw new NewBinArrayError(binArrays, bitmap);
}

/** Of the bins `minBin`…`maxBin`, the widest stretch made only of bin arrays
 * that exist, nearest the active bin (the part of a range that earns
 * first): undefined when none exists. */
export function fittingRange(
  minBin: number,
  maxBin: number,
  activeId: number,
  exists: (index: number) => boolean,
) {
  const runs: { first: number; last: number }[] = [];
  for (let index = binArrayOf(minBin); index <= binArrayOf(maxBin); index++) {
    if (!exists(index)) continue;
    const last = runs.at(-1);
    if (last && last.last === index - 1) last.last = index;
    else runs.push({ first: index, last: index });
  }
  if (!runs.length) return undefined;
  const active = binArrayOf(activeId);
  const distance = (run: { first: number; last: number }) =>
    active < run.first
      ? run.first - active
      : active > run.last
        ? active - run.last
        : 0;
  const best = runs.reduce((a, b) =>
    distance(b) < distance(a) ||
    (distance(b) === distance(a) && b.last - b.first > a.last - a.first)
      ? b
      : a,
  );
  return {
    minBin: Math.max(minBin, best.first * BINS_PER_BIN_ARRAY),
    maxBin: Math.min(maxBin, best.last * BINS_PER_BIN_ARRAY + 69),
  };
}

/** A bin's distance from the price, in percent (bins below it negative). */
export const binPercent = (bin: number, activeId: number, binStep: number) =>
  (Math.pow(1 + binStep / 10_000, bin - activeId) - 1) * 100;
const percentText = (value: number) =>
  `${value > 0 ? "+" : value < 0 ? "−" : ""}${formatNumber(Math.abs(value), { maximumFractionDigits: 1 })}%`;

/** Refuses a range whose bin arrays (or the bitmap extension it needs) do
 * not all exist, saying what part of it would fit. One read (in chunks of
 * 100) of every bin array from `minBin` to `maxBin`; an unreadable answer
 * throws, never passes. */
export async function assertRangeBinArraysExist(input: {
  read: (keys: PublicKey[]) => Promise<readonly (AccountInfo<Buffer> | null)[]>;
  pool: PublicKey;
  program: PublicKey;
  minBin: number;
  maxBin: number;
  activeId: number;
  binStep: number;
  hasBitmapExtension: boolean;
}) {
  const { minBin, maxBin, activeId, binStep } = input;
  if (!Number.isSafeInteger(minBin) || !Number.isSafeInteger(maxBin))
    throw new Error("Faixa inválida.");
  const indexes: number[] = [];
  for (let index = binArrayOf(minBin); index <= binArrayOf(maxBin); index++)
    indexes.push(index);
  const keys = indexes.map(
    (index) => deriveBinArray(input.pool, new BN(index), input.program)[0],
  );
  const infos: (AccountInfo<Buffer> | null)[] = [];
  for (let start = 0; start < keys.length; start += 100)
    infos.push(...(await input.read(keys.slice(start, start + 100))));
  if (infos.length !== keys.length || infos.some((info) => info === undefined))
    throw new Error(
      "O RPC retornou dados incompletos sobre as partes da pool desta faixa.",
    );
  const inBitmap = (index: number) =>
    index >= -BITMAP_BIN_ARRAYS && index < BITMAP_BIN_ARRAYS;
  const bitmap =
    !input.hasBitmapExtension && indexes.some((index) => !inBitmap(index));
  // One that exists is an account of the DLMM program: an address that only
  // holds lamports would still be created by its initialization.
  const there = (k: number) => !!infos[k]?.owner?.equals(input.program);
  const missing = indexes.filter((_, k) => !there(k)).length;
  if (!missing && !bitmap) return;
  const exists = (index: number) =>
    there(index - indexes[0]) && (input.hasBitmapExtension || inBitmap(index));
  const fit = fittingRange(minBin, maxBin, activeId, exists);
  throw new NewBinArrayError(
    missing,
    bitmap,
    fit
      ? `Cabe de ${percentText(binPercent(fit.minBin, activeId, binStep))} a ${percentText(binPercent(fit.maxBin, activeId, binStep))} do preço atual (bins ${fit.minBin} a ${fit.maxBin}).`
      : "Nenhuma parte desta faixa existe ainda: escolha uma faixa mais perto do preço.",
  );
}
