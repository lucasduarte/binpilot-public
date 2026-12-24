import {
  AccountRole,
  address,
  blockhash,
  compileTransaction,
  getTransactionDecoder,
  getTransactionEncoder,
  signatureBytes,
  V1_TRANSACTION_SIZE_LIMIT,
} from "@solana/kit";
import {
  ComputeBudgetProgram,
  PublicKey,
  TransactionMessage,
  VersionedTransaction,
  type TransactionInstruction,
} from "@solana/web3.js";
import { KNOWN_TIP_ACCOUNTS } from "./jupiter-swap-guard";
import {
  isJitoTipAccount,
  jitoTipTransfer,
  jupiterTipAccounts,
  senderTipAccounts,
} from "./transaction-delivery";
import type { Operation } from "./types";

type Config = {
  units: number;
  dataLimit: number;
  priorityLamports: number;
};

function refuse(): never {
  throw new Error(
    "Transação V1 inválida ou fora da autorização. Prepare outro plano.",
  );
}

export const isV1Wire = (encoded: string) =>
  Buffer.from(encoded.slice(0, 4), "base64")[0] === 0x81;

// Kit encodes V1 message first, signatures last. web3.js reads this format
// but cannot serialize it or sign its message. Keep both readers in agreement.
export function compileV1Wire(
  instructions: TransactionInstruction[],
  payer: PublicKey,
  hash: string,
  config: Config,
): Buffer {
  const { units, dataLimit, priorityLamports } = config;
  if (
    !Number.isSafeInteger(units) ||
    units < 1 ||
    units > 1_400_000 ||
    !Number.isSafeInteger(dataLimit) ||
    dataLimit < 1 ||
    dataLimit > 64 * 1024 * 1024 ||
    !Number.isSafeInteger(priorityLamports) ||
    priorityLamports < 0
  )
    refuse();
  const business = instructions.filter((ix) => {
    if (!ix.programId.equals(ComputeBudgetProgram.programId)) return true;
    if (
      ix.keys.length ||
      !(
        (ix.data[0] === 2 && ix.data.length === 5) ||
        (ix.data[0] === 3 && ix.data.length === 9)
      )
    )
      refuse();
    return false;
  });
  if (!business.length || business.length > 64) refuse();
  // Privileges are global to an account, including keys repeated across steps.
  const roles = new Map<string, AccountRole>([
    [payer.toBase58(), AccountRole.WRITABLE_SIGNER],
  ]);
  const message = compileTransaction({
    version: 1,
    feePayer: { address: address(payer.toBase58()) },
    lifetimeConstraint: {
      blockhash: blockhash(hash),
      lastValidBlockHeight: 0n,
    },
    config: {
      computeUnitLimit: units,
      loadedAccountsDataSizeLimit: dataLimit,
      priorityFeeLamports: BigInt(priorityLamports),
    },
    instructions: business.map((ix) => {
      const programAddress = address(ix.programId.toBase58());
      if (!roles.has(programAddress))
        roles.set(programAddress, AccountRole.READONLY);
      return {
        programAddress,
        data: new Uint8Array(ix.data),
        accounts: ix.keys.map((meta) => {
          const key = address(meta.pubkey.toBase58());
          const role = meta.isSigner
            ? meta.isWritable
              ? AccountRole.WRITABLE_SIGNER
              : AccountRole.READONLY_SIGNER
            : meta.isWritable
              ? AccountRole.WRITABLE
              : AccountRole.READONLY;
          roles.set(key, (roles.get(key) ?? AccountRole.READONLY) | role);
          return { address: key, role };
        }),
      };
    }),
  });
  const bytes = Buffer.from(getTransactionEncoder().encode(message));
  if (bytes.length > V1_TRANSACTION_SIZE_LIMIT) refuse();
  const decoded = VersionedTransaction.deserialize(bytes);
  const m = decoded.message;
  const keys = m.staticAccountKeys;
  if (
    m.version !== 1 ||
    m.recentBlockhash !== hash ||
    !keys[0]?.equals(payer) ||
    keys.length > 64 ||
    keys.length !== roles.size ||
    m.transactionConfig.priorityFee !== priorityLamports ||
    m.transactionConfig.computeUnitLimit !== units ||
    m.transactionConfig.loadedAccountsDataSizeLimit !== dataLimit ||
    m.transactionConfig.heapSize !== null ||
    decoded.signatures.some((s) => s.some(Boolean)) ||
    m.compiledInstructions.length !== business.length ||
    keys.some(
      (k, i) =>
        roles.get(k.toBase58()) !==
        ((m.isAccountSigner(i) ? AccountRole.READONLY_SIGNER : 0) |
          (m.isAccountWritable(i) ? AccountRole.WRITABLE : 0)),
    ) ||
    m.compiledInstructions.some((ix, i) => {
      const before = business[i];
      return (
        !keys[ix.programIdIndex]?.equals(before.programId) ||
        !Buffer.from(ix.data).equals(before.data) ||
        ix.accountKeyIndexes.length !== before.keys.length ||
        ix.accountKeyIndexes.some(
          (key, k) => !keys[key]?.equals(before.keys[k].pubkey),
        )
      );
    })
  )
    refuse();
  return bytes;
}

/** Reject non-canonical encodings, excess accounts, unapproved config
 * fields, and any trailing bytes before comparing or signing the message. */
export function decodeV1Wire(encoded: string) {
  if (encoded.length > 4 * Math.ceil(V1_TRANSACTION_SIZE_LIMIT / 3)) refuse();
  const raw = Buffer.from(encoded, "base64");
  if (
    raw.length > V1_TRANSACTION_SIZE_LIMIT ||
    raw[0] !== 0x81 ||
    raw.toString("base64") !== encoded
  )
    refuse();
  const tx = VersionedTransaction.deserialize(raw);
  const m = tx.message;
  if (m.version !== 1 || tx.signatures.length < 1 || tx.signatures.length > 2)
    refuse();
  const config = {
    units: m.transactionConfig.computeUnitLimit ?? -1,
    dataLimit: m.transactionConfig.loadedAccountsDataSizeLimit ?? -1,
    priorityLamports: m.transactionConfig.priorityFee ?? -1,
  };
  const { instructions, payerKey } = TransactionMessage.decompile(m);
  const unsigned = compileV1Wire(
    instructions,
    payerKey,
    m.recentBlockhash,
    config,
  );
  const message = raw.subarray(0, raw.length - 64 * tx.signatures.length);
  if (
    unsigned.length !== raw.length ||
    !unsigned.subarray(0, message.length).equals(message)
  )
    refuse();
  return { tx, message, config, instructions, payerKey };
}

/** For a definitively renewable step only. Drops every signature. */
export function refreshV1Wire(encoded: string, hash: string): string {
  const { instructions, payerKey, config } = decodeV1Wire(encoded);
  return compileV1Wire(instructions, payerKey, hash, config).toString("base64");
}

/** The vault supplies a synchronous callback after policy and lease checks.
 * Key material never crosses the wire codec boundary. */
export function signV1Wire(
  encoded: string,
  sign: (key: string, message: Buffer) => Buffer,
) {
  const { tx, message } = decodeV1Wire(encoded);
  if (tx.signatures.some((s) => s.some(Boolean))) refuse();
  const unsigned = getTransactionDecoder().decode(
    Buffer.from(encoded, "base64"),
  );
  const signatures = { ...unsigned.signatures };
  if (!Buffer.from(unsigned.messageBytes).equals(message)) refuse();
  for (const key of tx.message.staticAccountKeys.slice(
    0,
    tx.signatures.length,
  )) {
    const signer = address(key.toBase58());
    if (signatures[signer] !== null) refuse();
    signatures[signer] = signatureBytes(sign(signer, message));
  }
  return Buffer.from(
    getTransactionEncoder().encode({ ...unsigned, signatures }),
  ).toString("base64");
}

/** Only the head may be a grouped V1. The tail, if any, stays in the
 * reviewed legacy/v0 format. Each Jito packet keeps its exact tip. */
export function assertV1Execution(op: Operation, encoded: string) {
  const { tx, payerKey, config, message } = decodeV1Wire(encoded);
  const head = op.steps[0];
  const delivery = op.delivery;
  const jito = delivery?.transport === "jito";
  const cap = op.input.priorityFeeLamports;
  const grouped = op.details.v1ComparedSteps;
  const original = op.details.originalTransactionCount;
  if (
    op.details.v1Execution !== true ||
    !head ||
    head.index !== 0 ||
    (op.input.action !== "open" && op.input.action !== "add") ||
    op.details.atomicZap ||
    op.details.parallelOpening ||
    op.wallet !== payerKey.toBase58() ||
    !Number.isSafeInteger(cap) ||
    config.priorityLamports > cap ||
    tx.message.staticAccountKeys
      .slice(1, tx.signatures.length)
      .some(
        (s) => op.input.action !== "open" || s.toBase58() !== op.input.position,
      ) ||
    !delivery ||
    delivery.jupiterSubmission ||
    (jito
      ? op.details.v1RpcFanout !== true ||
        // A partial V1 must come from a plan that already exceeded one
        // five-packet bundle. Count business instructions, never the tip.
        (op.steps.length !== 1 &&
          (typeof grouped !== "number" ||
            !Number.isSafeInteger(grouped) ||
            grouped < 2 ||
            grouped >= tx.message.compiledInstructions.length ||
            grouped + op.steps.length - 1 <= 5 ||
            (original !== undefined &&
              (typeof original !== "number" ||
                !Number.isSafeInteger(original) ||
                grouped + op.steps.length - 1 > original)))) ||
        !Number.isSafeInteger(delivery.tipLamports) ||
        delivery.tipLamports <= 0 ||
        (delivery.tipCapLamports !== undefined &&
          delivery.tipLamports > delivery.tipCapLamports)
      : delivery.transport !== "rpc" || delivery.tipLamports !== 0) ||
    op.steps.slice(1).some((s) => isV1Wire(s.transaction)) ||
    (encoded !== head.transaction &&
      !decodeV1Wire(head.transaction).message.equals(message))
  )
    refuse();
  const m = tx.message;
  const last = m.compiledInstructions.at(-1)!;
  if (
    jito &&
    (m.compiledInstructions.length < 2 ||
      jitoTipTransfer(m, last) !== BigInt(delivery.tipLamports) ||
      !m.isAccountWritable(last.accountKeyIndexes[1]) ||
      m.isAccountSigner(last.accountKeyIndexes[1]))
  )
    refuse();
  if (jito) {
    const recipient = m.staticAccountKeys[last.accountKeyIndexes[1]];
    for (const step of op.steps.slice(1)) {
      const tail = VersionedTransaction.deserialize(
        Buffer.from(step.transaction, "base64"),
      ).message;
      const final = tail.compiledInstructions.at(-1);
      if (
        !final ||
        tail.version === 1 ||
        !tail.staticAccountKeys[0]?.equals(payerKey) ||
        jitoTipTransfer(tail, final) !== BigInt(delivery.tipLamports) ||
        !tail.staticAccountKeys[final.accountKeyIndexes[1]]?.equals(
          recipient,
        ) ||
        !tail.isAccountWritable(final.accountKeyIndexes[1]) ||
        tail.isAccountSigner(final.accountKeyIndexes[1]) ||
        tail.compiledInstructions.slice(0, -1).some((ix) =>
          ix.accountKeyIndexes.some((i) => {
            const address = tail.staticAccountKeys[i]?.toBase58();
            return !!address && isJitoTipAccount(address);
          }),
        )
      )
        refuse();
    }
  }
  for (const ix of m.compiledInstructions) {
    if (jito && ix === last) continue;
    for (const i of ix.accountKeyIndexes) {
      const key = m.staticAccountKeys[i].toBase58();
      if (
        isJitoTipAccount(key) ||
        KNOWN_TIP_ACCOUNTS.has(key) ||
        senderTipAccounts.includes(key) ||
        jupiterTipAccounts.includes(key)
      )
        refuse();
    }
  }
}
