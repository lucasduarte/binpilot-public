import {
  ComputeBudgetProgram,
  PublicKey,
  Transaction,
  type AddressLookupTableAccount,
  type TransactionInstruction,
} from "@solana/web3.js";
import { compileTransaction } from "./transaction-codec";
import { packTransactions } from "./transaction-packing";

export interface ReshapeInstructionGroups {
  setupInstructions: TransactionInstruction[];
  atomicInstructions: TransactionInstruction[];
}

/** Only account preparation may be separated. The liquidity instruction and
 * all its postconditions remain in the same packet, on every transport. */
export function planReshapeTransactions(
  groups: ReshapeInstructionGroups,
  payer: PublicKey,
  priorityFeeLamports: number,
  lookupTables: AddressLookupTableAccount[],
  tailInstructions: TransactionInstruction[] = [],
) {
  if (!groups.atomicInstructions.length)
    throw new Error("Redistribuição sem instrução de liquidez.");
  const packet = (instructions: TransactionInstruction[], units = 1400000) =>
    new Transaction().add(
      ComputeBudgetProgram.setComputeUnitLimit({ units }),
      ...instructions,
    );
  const fits = (tx: Transaction) => {
    try {
      const [priced] = packTransactions([tx], payer, priorityFeeLamports);
      const candidate = new Transaction().add(
        ...priced.instructions,
        ...tailInstructions,
      );
      return (
        compileTransaction(
          candidate,
          payer,
          PublicKey.default.toBase58(),
          lookupTables,
        ).serialize().length <= 1232
      );
    } catch {
      return false;
    }
  };
  const complete = packet([
    ...groups.setupInstructions,
    ...groups.atomicInstructions,
  ]);
  if (fits(complete)) return { transactions: [complete], setupTransactions: 0 };

  // Check the final packet BEFORE allowing account rent to be paid. A size
  // failure must never result in a plan with setup but no executable reshape.
  const atomic = packet(groups.atomicInstructions);
  if (!fits(atomic))
    throw new Error(
      "A redistribuição desta faixa excede o tamanho de uma transação atômica, mesmo sem a preparação de contas. Nenhuma operação foi enviada. A posição e a faixa serão mantidas; não será feita uma retirada separada.",
    );
  const setup = packTransactions(
    groups.setupInstructions.map((ix) => packet([ix], 200000)),
    payer,
    priorityFeeLamports,
    { lookupTables, tailInstructions },
  );
  if (!setup.length || setup.some((tx) => !fits(tx)))
    throw new Error(
      "Não foi possível preparar as contas desta redistribuição.",
    );
  return {
    transactions: [...setup, atomic],
    setupTransactions: setup.length,
  };
}
