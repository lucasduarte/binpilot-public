import {
  AccountRole,
  address,
  blockhash,
  compileTransaction,
  getBase64EncodedWireTransaction,
  isSolanaError,
  SOLANA_ERROR__TRANSACTION__EXCEEDS_SIZE_LIMIT,
  SOLANA_ERROR__TRANSACTION__TOO_MANY_INSTRUCTIONS,
  SOLANA_ERROR__TRANSACTION__TOO_MANY_ACCOUNTS_IN_INSTRUCTION,
  SOLANA_ERROR__TRANSACTION__TOO_MANY_SIGNER_ADDRESSES,
  V1_TRANSACTION_SIZE_LIMIT,
  type Instruction,
} from "@solana/kit";
import {
  ComputeBudgetProgram,
  PublicKey,
  VersionedTransaction,
  type TransactionInstruction,
} from "@solana/web3.js";
import { RpcRateLimitError, scheduledRpcFetch } from "./rpc-scheduler";
import { V1PreviewError } from "./transaction-v1-error";
import { localTransactionFee } from "./transaction-codec";
import { v1RpcError, v1SimulationError } from "./transaction-v1-simulation";

const CU_MAX = 1_400_000;
const DATA_MAX = 64 * 1024 * 1024;
const PAGE = 32 * 1024;
type Usage = { unitsConsumed: number; loadedAccountsDataSize: number };
type Simulation = (base64: string) => Promise<Usage>;
export type Candidate = {
  payer: PublicKey;
  instructions: readonly TransactionInstruction[];
  priorityLamports: number;
  /** Tips included in these instructions, in total. */
  tipLamports?: number;
};

// Strictly diagnostic. No keys or signers, no real lifetime, no broadcast.
function prepareCandidate(input: Candidate) {
  if (
    !Number.isSafeInteger(input.priorityLamports) ||
    input.priorityLamports < 0
  )
    throw new V1PreviewError(
      "invalid",
      "Prioridade inválida.",
      "invalid:priority",
    );
  const accounts = new Set([input.payer.toBase58()]);
  const instructions: Instruction[] = [];
  for (const ix of input.instructions) {
    if (ix.programId.equals(ComputeBudgetProgram.programId)) {
      // These two become config fields. Never silently strip heap/other requests.
      if (
        !(
          (ix.data[0] === 2 && ix.data.length === 5) ||
          (ix.data[0] === 3 && ix.data.length === 9)
        )
      )
        throw new V1PreviewError(
          "unsupported",
          "Orçamento incompatível com a prévia.",
          "unsupported:budget",
        );
      continue;
    }
    accounts.add(ix.programId.toBase58());
    instructions.push({
      programAddress: address(ix.programId.toBase58()),
      accounts: ix.keys.map((key) => {
        accounts.add(key.pubkey.toBase58());
        return {
          address: address(key.pubkey.toBase58()),
          role: key.isSigner
            ? key.isWritable
              ? AccountRole.WRITABLE_SIGNER
              : AccountRole.READONLY_SIGNER
            : key.isWritable
              ? AccountRole.WRITABLE
              : AccountRole.READONLY,
        };
      }),
      data: new Uint8Array(ix.data),
    });
  }
  if (!instructions.length || accounts.size > 64)
    throw new V1PreviewError(
      "limit",
      "Contas ou instruções fora do limite v1.",
      !instructions.length ? "limit:instructions" : "limit:accounts",
    );
  const compile = (
    computeUnitLimit: number,
    loadedAccountsDataSizeLimit: number,
  ) => {
    const tx = compileTransaction({
      version: 1,
      feePayer: { address: address(input.payer.toBase58()) },
      lifetimeConstraint: {
        blockhash: blockhash(PublicKey.default.toBase58()),
        lastValidBlockHeight: 0n,
      },
      config: {
        computeUnitLimit,
        loadedAccountsDataSizeLimit,
        priorityFeeLamports: BigInt(input.priorityLamports),
      },
      instructions,
    });
    const wire = getBase64EncodedWireTransaction(tx);
    const bytes = Buffer.from(wire, "base64");
    if (bytes.length > V1_TRANSACTION_SIZE_LIMIT)
      throw new V1PreviewError(
        "limit",
        "Prévia v1 maior que 4096 bytes.",
        "limit:bytes",
      );
    // Independently decode with the exact reader used by the ledger.
    const decoded = VersionedTransaction.deserialize(bytes);
    const message = decoded.message;
    if (
      message.version !== 1 ||
      message.staticAccountKeys.length !== accounts.size ||
      message.transactionConfig.computeUnitLimit !== computeUnitLimit ||
      message.transactionConfig.loadedAccountsDataSizeLimit !==
        loadedAccountsDataSizeLimit ||
      (message.transactionConfig.priorityFee ?? 0) !== input.priorityLamports ||
      !message.staticAccountKeys[0].equals(input.payer) ||
      decoded.signatures.some((sig) => sig.some(Boolean)) ||
      message.compiledInstructions.length !== instructions.length ||
      message.compiledInstructions.some((ix, index) => {
        const original = instructions[index];
        return (
          message.staticAccountKeys[ix.programIdIndex]?.toBase58() !==
            original.programAddress ||
          !Buffer.from(ix.data).equals(Buffer.from(original.data ?? [])) ||
          ix.accountKeyIndexes.length !== original.accounts?.length ||
          ix.accountKeyIndexes.some(
            (k, j) =>
              message.staticAccountKeys[k]?.toBase58() !==
              original.accounts?.[j].address,
          )
        );
      })
    )
      throw new V1PreviewError(
        "invalid",
        "Divergência ao decodificar a prévia v1.",
        "invalid:decode",
      );
    return { wire, bytes: bytes.length, fee: localTransactionFee(message) };
  };
  return {
    accounts: accounts.size,
    encode(units: number, data: number) {
      try {
        return compile(units, data);
      } catch (error) {
        if (error instanceof V1PreviewError) throw error;
        if (isSolanaError(error, SOLANA_ERROR__TRANSACTION__EXCEEDS_SIZE_LIMIT))
          throw new V1PreviewError(
            "limit",
            "Tamanho da prévia excedido.",
            "limit:bytes",
          );
        if (
          isSolanaError(error, SOLANA_ERROR__TRANSACTION__TOO_MANY_INSTRUCTIONS)
        )
          throw new V1PreviewError(
            "limit",
            "Muitas instruções na prévia.",
            "limit:instructions",
          );
        if (
          isSolanaError(
            error,
            SOLANA_ERROR__TRANSACTION__TOO_MANY_ACCOUNTS_IN_INSTRUCTION,
          ) ||
          isSolanaError(
            error,
            SOLANA_ERROR__TRANSACTION__TOO_MANY_SIGNER_ADDRESSES,
          )
        )
          throw new V1PreviewError(
            "limit",
            "Muitas contas na prévia.",
            "limit:accounts",
          );
        throw new V1PreviewError(
          "invalid",
          "Falha ao montar a prévia.",
          "invalid:compile",
        );
      }
    },
  };
}

/** Exact unsigned wire size, including signature slots. No RPC or signing. */
export function v1CandidateBytes(input: Candidate): number {
  return prepareCandidate(input).encode(CU_MAX, DATA_MAX).bytes;
}

// The first simulation measures both budgets. The second tests the margins.
export async function previewV1(input: Candidate, simulate: Simulation) {
  const candidate = prepareCandidate(input);
  const check = async (units: number, data: number) => {
    const encoded = candidate.encode(units, data);
    const usage = await simulate(encoded.wire);
    const cu = usage?.unitsConsumed,
      size = usage?.loadedAccountsDataSize;
    if (
      !Number.isSafeInteger(cu) ||
      cu < 1 ||
      cu > units ||
      !Number.isSafeInteger(size) ||
      size < 1 ||
      size > data
    )
      throw new V1PreviewError(
        "invalid",
        "Simulação v1 incompleta.",
        "invalid:usage",
      );
    return { ...usage, bytes: encoded.bytes, fee: encoded.fee };
  };
  const first = await check(CU_MAX, DATA_MAX);
  const units = Math.ceil((first.unitsConsumed * 11) / 10) + 1000;
  if (units > CU_MAX)
    throw new V1PreviewError(
      "limit",
      "Sem margem de compute para agrupar.",
      "limit:compute",
    );
  const data = Math.min(
    DATA_MAX,
    Math.ceil((first.loadedAccountsDataSize * 11) / (10 * PAGE)) * PAGE,
  );
  const final = await check(units, data);
  return {
    accounts: candidate.accounts,
    bytes: final.bytes,
    previewFee:
      final.fee === undefined
        ? undefined
        : final.fee + (input.tipLamports ?? 0),
    units: final.unitsConsumed,
    limit: units,
    dataLimit: data,
  };
}

export function rpcPreview(
  endpoint: string,
  minContextSlot?: number,
  deadline?: AbortSignal,
): Simulation {
  const send = scheduledRpcFetch(endpoint);
  return async (wire) => {
    const signal = deadline ?? AbortSignal.timeout(3000);
    const response = await send(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "simulateTransaction",
        params: [
          wire,
          {
            encoding: "base64",
            sigVerify: false,
            replaceRecentBlockhash: true,
            commitment: "confirmed",
            minContextSlot,
          },
        ],
      }),
      signal,
    }).catch((error: unknown) => {
      if (signal.aborted) throw signal.reason;
      if (error instanceof RpcRateLimitError)
        throw new V1PreviewError("congested", "RPC ocupado.", "rpc:rate-limit");
      throw new V1PreviewError("rpc", "RPC indisponível.", "rpc:transport");
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new V1PreviewError(
        "rpc",
        "RPC indisponível.",
        "http:" + response.status,
      );
    }
    const reply = await response.json().catch(() => {
      if (signal.aborted) throw signal.reason;
      throw new V1PreviewError(
        "invalid",
        "Resposta de simulação inválida.",
        "invalid:reply",
      );
    });
    if (reply?.error) throw v1RpcError(reply.error);
    if (!reply?.result?.value || reply.result.value.err === undefined)
      throw new V1PreviewError(
        "invalid",
        "Resposta de simulação inválida.",
        "invalid:reply",
      );
    if (reply.result.value.err !== null)
      throw v1SimulationError({
        err: reply.result.value.err,
        logs: Array.isArray(reply.result.value.logs)
          ? reply.result.value.logs.filter(
              (line: unknown) => typeof line === "string",
            )
          : null,
      });
    if (
      minContextSlot !== undefined &&
      (!Number.isSafeInteger(reply.result.context?.slot) ||
        reply.result.context.slot < minContextSlot)
    )
      throw new V1PreviewError("slot", "RPC atrasado.", "slot:stale");
    return reply.result.value;
  };
}
