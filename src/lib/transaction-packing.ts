import {
  ComputeBudgetProgram,
  PublicKey,
  Transaction,
  type AddressLookupTableAccount,
  type Connection,
  type TransactionInstruction,
} from "@solana/web3.js";
import { compileTransaction } from "./transaction-codec";
import { logSwallowed } from "./diagnostic-log";

const maxUnits = 1400000;
function budget(tx: Transaction) {
  let units: number | undefined;
  let price: bigint | undefined;
  let instructions = 0;
  for (const ix of tx.instructions) {
    if (!ix.programId.equals(ComputeBudgetProgram.programId)) {
      instructions++;
      continue;
    }
    if (ix.data[0] === 2 && units === undefined)
      units = ix.data.readUInt32LE(1);
    else if (ix.data[0] === 3 && price === undefined)
      price = ix.data.readBigUInt64LE(1);
    else return null; // Keep unsupported or duplicate budget directives unchanged.
  }
  return { units: units ?? Math.min(maxUnits, instructions * 200000), price };
}
export interface PackingOptions {
  lookupTables?: AddressLookupTableAccount[];
  tailInstructions?: TransactionInstruction[];
  estimateCompute?: boolean;
}
function withTail(tx: Transaction, options: PackingOptions) {
  if (!options.tailInstructions?.length) return tx;
  return new Transaction().add(
    ...tx.instructions,
    ...(options.tailInstructions ?? []),
  );
}
function fits(tx: Transaction, payer: PublicKey, options: PackingOptions) {
  return (
    compileTransaction(
      withTail(tx, options),
      payer,
      "11111111111111111111111111111111",
      options.lookupTables,
    ).serialize().length <= 1232
  );
}
function combine(
  a: Transaction,
  b: Transaction,
  payer: PublicKey,
  options: PackingOptions = {},
) {
  const left = budget(a),
    right = budget(b);
  if (
    !left ||
    !right ||
    left.price !== right.price ||
    (left.units + right.units > maxUnits && !options.estimateCompute)
  )
    return null;
  const tx = new Transaction({
    feePayer: payer,
    recentBlockhash: "11111111111111111111111111111111",
  }).add(
    ComputeBudgetProgram.setComputeUnitLimit({
      units: Math.min(maxUnits, left.units + right.units),
    }),
  );
  if (left.price !== undefined)
    tx.add(
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: left.price }),
    );
  tx.add(
    ...[...a.instructions, ...b.instructions].filter(
      (ix) => !ix.programId.equals(ComputeBudgetProgram.programId),
    ),
  );
  try {
    if (!fits(tx, payer, options)) return null;
    return tx;
  } catch {
    return null;
  }
}
// The fee is charged on the requested limit: price each final packet against
// its own limit, so the approved priority budget is used rather than ~1/7 of
// it (pricing against 1.4M). The u64 price keeps every packet's size intact.
function priceForLimits(transactions: Transaction[], priorityFeeLamports = 0) {
  if (!priorityFeeLamports) return transactions;
  for (const tx of transactions) {
    const current = budget(tx);
    const index = tx.instructions.findIndex(
      (ix) =>
        ix.programId.equals(ComputeBudgetProgram.programId) && ix.data[0] === 3,
    );
    if (!current?.units || index < 0) continue;
    tx.instructions[index] = ComputeBudgetProgram.setComputeUnitPrice({
      microLamports: Math.floor((priorityFeeLamports * 1e6) / current.units),
    });
  }
  return transactions;
}
// Preserve instruction order and signer requirements. Each resulting transaction
// is atomic; the sequence of resulting transactions is not a bundle.
export function packTransactions(
  transactions: Transaction[],
  payer: PublicKey,
  priorityFeeLamports?: number,
  options: PackingOptions = {},
) {
  return priceForLimits(
    packUniformly(transactions, payer, priorityFeeLamports, options),
    priorityFeeLamports,
  );
}
// Packs with one uniform placeholder price (merges require equal prices).
function packUniformly(
  transactions: Transaction[],
  payer: PublicKey,
  priorityFeeLamports?: number,
  options: PackingOptions = {},
) {
  const result: Transaction[] = [];
  for (const original of transactions) {
    // Include the final budget directives in the size check. Adding a price
    // after packing can turn an otherwise valid 1222-byte packet into 1234.
    const tx =
      priorityFeeLamports === undefined
        ? original
        : new Transaction().add(
            ...original.instructions.filter(
              (ix) =>
                !(
                  ix.programId.equals(ComputeBudgetProgram.programId) &&
                  ix.data[0] === 3
                ),
            ),
          );
    if (priorityFeeLamports)
      tx.add(
        ComputeBudgetProgram.setComputeUnitPrice({
          microLamports: Math.floor((priorityFeeLamports * 1e6) / maxUnits),
        }),
      );
    if (
      priorityFeeLamports !== undefined &&
      !tx.instructions.some(
        (ix) =>
          ix.programId.equals(ComputeBudgetProgram.programId) &&
          ix.data[0] === 2,
      )
    )
      tx.instructions.unshift(
        ComputeBudgetProgram.setComputeUnitLimit({
          units: budget(tx)?.units || maxUnits,
        }),
      );
    const previous = result.at(-1);
    const merged = previous && combine(previous, tx, payer, options);
    if (merged) result[result.length - 1] = merged;
    else result.push(tx);
  }
  return result;
}

// Only merge over conservative CU limits if the complete composition actually
// simulates. Missing predecessor accounts keep the original ordered chunks.
export async function packOptimizedTransactions(
  transactions: Transaction[],
  payer: PublicKey,
  connection: Connection,
  priorityFeeLamports: number,
  options: PackingOptions,
) {
  const conservative = packUniformly(
    transactions,
    payer,
    priorityFeeLamports,
    options,
  );
  const result: Transaction[] = [];
  for (const tx of conservative) {
    const previous = result.at(-1);
    const merged =
      previous &&
      combine(previous, tx, payer, { ...options, estimateCompute: true });
    if (merged) {
      try {
        const sim = await connection.simulateTransaction(
          compileTransaction(
            withTail(merged, options),
            payer,
            PublicKey.default.toBase58(),
            options.lookupTables,
          ),
          {
            sigVerify: false,
            replaceRecentBlockhash: true,
            commitment: "confirmed",
          },
        );
        const used = sim.value.unitsConsumed;
        if (
          sim.value.err === null &&
          used !== undefined &&
          Number.isSafeInteger(used) &&
          used > 0 &&
          Math.ceil((used * 11) / 10) <= maxUnits
        ) {
          merged.instructions[0] = ComputeBudgetProgram.setComputeUnitLimit({
            units: Math.ceil((used * 11) / 10),
          });
          result[result.length - 1] = merged;
          continue;
        }
      } catch (error) {
        logSwallowed("transaction-packing:packOptimizedTransactions", error);
        /* Unavailable simulation must never justify a larger merge. */
      }
    }
    result.push(tx);
  }
  priceForLimits(result, priorityFeeLamports);
  for (const tx of result) {
    // Transaction.add() rejects zero arguments. RPC/Jupiter have no delivery
    // tip, so their otherwise valid instruction packets must remain intact.
    if (options.tailInstructions?.length) tx.add(...options.tailInstructions);
    if (!fits(tx, payer, { lookupTables: options.lookupTables }))
      throw new Error(
        "Transação excede 1232 bytes. Reduza o grupo de instruções.",
      );
  }
  return result;
}
