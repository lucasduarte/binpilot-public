"use client";
// Transaction signing for external wallets (needs @solana/web3.js). The
// page imports it on demand; discovery and connection live in
// ./wallet-connection, re-exported here for existing callers.
import { Keypair, VersionedTransaction } from "@solana/web3.js";
import { Buffer } from "buffer";
import type { Account, TerminalWallet } from "./wallet-connection";
export * from "./wallet-connection";

// These are generated account signers for new LP positions, NEVER the owner's
// wallet key. Session storage allows an unfinished opening to survive F5.
export function newExternalPosition(wallet: string) {
  const pair = Keypair.generate();
  sessionStorage.setItem(
    `binpilot-community:position-signer:${wallet}:${pair.publicKey.toBase58()}`,
    Buffer.from(pair.secretKey).toString("base64"),
  );
  return pair.publicKey.toBase58();
}
export function externalPositionSigner(wallet: string, position?: string) {
  if (!position) return undefined;
  const raw = sessionStorage.getItem(
    `binpilot-community:position-signer:${wallet}:${position}`,
  );
  if (!raw) return undefined;
  const pair = Keypair.fromSecretKey(Buffer.from(raw, "base64"));
  if (pair.publicKey.toBase58() !== position)
    throw new Error("Assinante da posição inválido.");
  return pair;
}
export async function signTransaction(
  wallet: TerminalWallet,
  account: Account,
  transaction: string,
  network: string,
  keypair?: Keypair,
) {
  return (
    await signTransactions(wallet, account, [transaction], network, keypair)
  )[0];
}
// Wallet Standard accepts multiple inputs in a single approval request.
export async function signTransactions(
  wallet: TerminalWallet,
  account: Account,
  transactions: string[],
  network: string,
  keypair?: Keypair,
) {
  if (!transactions.length || transactions.length > 64)
    throw new Error("Quantidade de transações inválida.");
  const chain = network === "devnet" ? "solana:devnet" : "solana:mainnet";
  if (!account.chains.includes(chain))
    throw new Error("A conta da carteira não suporta a rede selecionada.");
  const payloads = transactions.map((transaction) => {
    const bytes = Buffer.from(transaction, "base64");
    let payload: Uint8Array = bytes;
    if (keypair) {
      const tx = VersionedTransaction.deserialize(bytes);
      if (
        tx.message.staticAccountKeys
          .slice(0, tx.message.header.numRequiredSignatures)
          .some((k) => k.equals(keypair.publicKey))
      ) {
        tx.sign([keypair]);
        payload = tx.serialize();
      }
    }
    const tx = VersionedTransaction.deserialize(payload);
    if (tx.message.staticAccountKeys[0].toBase58() !== account.address)
      throw new Error("A transação não pertence à carteira selecionada.");
    if (
      tx.message.staticAccountKeys
        .slice(1, tx.message.header.numRequiredSignatures)
        .some(
          (_, index) => !tx.signatures[index + 1]?.some((byte) => byte !== 0),
        )
    )
      throw new Error(
        "O assinante desta abertura não está disponível nesta aba. Prepare uma nova abertura antes de solicitar a assinatura da carteira.",
      );
    return payload;
  });
  const feature = wallet.features["solana:signTransaction"] as {
    signTransaction: (
      ...v: {
        account: Account;
        transaction: Uint8Array;
        chain: string;
      }[]
    ) => Promise<{ signedTransaction: Uint8Array }[]>;
  };
  if (!feature?.signTransaction)
    throw new Error(
      "Esta carteira não oferece assinatura de transações em lote.",
    );
  const results = await feature.signTransaction(
    ...payloads.map((payload) => ({
      account,
      transaction: payload,
      chain,
    })),
  );
  if (results.length !== payloads.length)
    throw new Error(
      "A carteira não assinou o lote completo. Nenhuma transação foi enviada.",
    );
  return results.map((result, index) => {
    const expected = VersionedTransaction.deserialize(
      payloads[index],
    ).message.serialize();
    const actual = VersionedTransaction.deserialize(
      result.signedTransaction,
    ).message.serialize();
    if (!Buffer.from(expected).equals(Buffer.from(actual)))
      throw new Error(
        "A carteira alterou a ordem ou o conteúdo do lote. Nenhuma transação foi enviada.",
      );
    return Buffer.from(result.signedTransaction).toString("base64");
  });
}
