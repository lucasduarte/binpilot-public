import {
  Connection,
  PublicKey,
  Transaction,
  TransactionMessage,
  VersionedTransaction,
  type AddressLookupTableAccount,
  type VersionedMessage,
} from "@solana/web3.js";

export async function transactionFee(
  connection: Connection,
  message: VersionedMessage,
) {
  const fee = (await connection.getFeeForMessage(message, "confirmed")).value;
  if (fee === null || !Number.isSafeInteger(fee) || fee < 0)
    throw new Error(
      "O RPC não informou uma taxa válida. Atualize a revisão antes de assinar.",
    );
  return fee;
}

const COMPUTE_BUDGET = "ComputeBudget111111111111111111111111111111";
const PRECOMPILES = new Set([
  "KeccakSecp256k11111111111111111111111111111",
  "Ed25519SigVerify111111111111111111111111111",
  "Secp256r1SigVerify1111111111111111111111111",
]);
/** Deterministic fee for messages this terminal builds: 5000 lamports per
 * required signature plus ceil(limit * price / 1e6). Returns undefined (use
 * the RPC) for precompile signatures, malformed budgets or a priced message
 * without an explicit compute-unit limit. */
export function localTransactionFee(message: VersionedMessage) {
  const keys = message.staticAccountKeys;
  let units: number | undefined;
  let price = 0n;
  for (const ix of message.compiledInstructions) {
    const program = keys[ix.programIdIndex]?.toBase58();
    if (!program || PRECOMPILES.has(program)) return undefined;
    // On v1, budget instructions are no-ops. Priority is a total in lamports.
    if (program !== COMPUTE_BUDGET || message.version === 1) continue;
    const data = Buffer.from(ix.data);
    if (data[0] === 2 && data.length === 5) units = data.readUInt32LE(1);
    else if (data[0] === 3 && data.length === 9)
      price = data.readBigUInt64LE(1);
    else if (data[0] === 2 || data[0] === 3) return undefined;
  }
  if (message.version === 1) {
    const priority = message.transactionConfig.priorityFee ?? 0;
    const fee = message.header.numRequiredSignatures * 5000 + priority;
    return Number.isSafeInteger(fee) && priority >= 0 ? fee : undefined;
  }
  if (price > 0n && units === undefined) return undefined;
  const priority = (BigInt(units ?? 0) * price + 999999n) / 1000000n;
  const fee = BigInt(message.header.numRequiredSignatures) * 5000n + priority;
  return fee <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(fee) : undefined;
}
export async function messageFee(
  connection: Connection,
  message: VersionedMessage,
) {
  return localTransactionFee(message) ?? transactionFee(connection, message);
}

const cache = new WeakMap<
  Connection,
  Map<string, { until: number; value: Promise<AddressLookupTableAccount> }>
>();
// Lookup tables only grow (extend) or deactivate: a cached copy stays valid
// for every index it holds. A message that references a newer index refreshes
// the table on that miss (decodeTransaction).
const LOOKUP_TABLE_TTL_MS = 10 * 60_000;
export async function lookupTable(
  connection: Connection,
  address: PublicKey,
  options: { fresh?: boolean } = {},
) {
  const tables = cache.get(connection) ?? new Map();
  cache.set(connection, tables);
  const cached = tables.get(address.toBase58());
  if (!options.fresh && cached && cached.until > Date.now())
    return cached.value;
  const key = address.toBase58();
  const entry = {
    until: Infinity,
    value: connection
      .getAddressLookupTable(address, { commitment: "confirmed" })
      .then(({ value }) => {
        if (!value || !value.isActive())
          throw new Error(
            "Tabela de endereços indisponível. Atualize a revisão.",
          );
        return value;
      }),
  };
  tables.set(key, entry);
  if (tables.size > 128) tables.delete(tables.keys().next().value!);
  void entry.value.then(
    () => {
      entry.until = Date.now() + LOOKUP_TABLE_TTL_MS;
    },
    () => {
      if (tables.get(key) === entry) tables.delete(key);
    },
  );
  return entry.value;
}
export function compileTransaction(
  tx: Transaction,
  payer: PublicKey,
  blockhash: string,
  tables: AddressLookupTableAccount[] = [],
) {
  if (tables.length)
    return new VersionedTransaction(
      new TransactionMessage({
        payerKey: payer,
        recentBlockhash: blockhash,
        instructions: tx.instructions,
      }).compileToV0Message(tables),
    );
  const copy = new Transaction({
    feePayer: payer,
    recentBlockhash: blockhash,
  }).add(...tx.instructions);
  return VersionedTransaction.deserialize(
    copy.serialize({ requireAllSignatures: false, verifySignatures: false }),
  );
}
export async function decodeTransaction(
  encoded: string,
  connection: Connection,
) {
  const tx = VersionedTransaction.deserialize(Buffer.from(encoded, "base64"));
  const tables = await Promise.all(
    tx.message.addressTableLookups.map(async (entry) => {
      const table = await lookupTable(connection, entry.accountKey);
      const highest = Math.max(
        -1,
        ...entry.writableIndexes,
        ...entry.readonlyIndexes,
      );
      // Extended after it was cached: read it again once.
      return highest < table.state.addresses.length
        ? table
        : lookupTable(connection, entry.accountKey, { fresh: true });
    }),
  );
  const message = TransactionMessage.decompile(tx.message, {
    addressLookupTableAccounts: tables,
  });
  return { tx, message, tables, instructions: message.instructions };
}
