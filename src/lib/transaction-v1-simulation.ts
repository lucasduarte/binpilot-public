import {
  VersionedTransaction,
  type SimulatedTransactionResponse,
} from "@solana/web3.js";
import { RpcRateLimitError, scheduledRpcFetch } from "./rpc-scheduler";
import { V1PreviewError, v1RejectionCode } from "./transaction-v1-error";
import { qualifySimulationError } from "./dlmm-error";

type Value = Pick<
  SimulatedTransactionResponse,
  "err" | "logs" | "unitsConsumed"
> & {
  loadedAccountsDataSize?: number;
};
type Result = { context: { slot: number }; value: Value };

const positive = (n: unknown, max: number): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n > 0 && n <= max;

// web3.js decodes V1 but cannot serialize it. Always simulate the same bytes
// as the caller supplied, including the original blockhash and signature slots.
function budgets(encoded: string, signed: boolean) {
  const invalid = () =>
    new V1PreviewError(
      "invalid",
      "Transação V1 inválida para simulação.",
      "invalid:decode",
    );
  if (
    typeof encoded !== "string" ||
    encoded.length > Math.ceil(4096 / 3) * 4 ||
    typeof signed !== "boolean"
  )
    throw invalid();
  const bytes = Buffer.from(encoded, "base64");
  if (
    bytes.length > 4096 ||
    bytes[0] !== 0x81 ||
    bytes.toString("base64") !== encoded
  )
    throw invalid();
  let tx: VersionedTransaction;
  try {
    tx = VersionedTransaction.deserialize(bytes);
  } catch {
    throw invalid();
  }
  const { message, signatures } = tx;
  const n = message.staticAccountKeys.length;
  if (
    message.version !== 1 ||
    n > 64 ||
    !signatures.length ||
    signatures.length !== message.header.numRequiredSignatures ||
    signatures.length > n ||
    message.header.numReadonlySignedAccounts >= signatures.length ||
    message.header.numReadonlyUnsignedAccounts > n - signatures.length ||
    signatures.some(
      (sig) => sig.length !== 64 || sig.some(Boolean) !== signed,
    ) ||
    !message.compiledInstructions.length ||
    message.compiledInstructions.some(
      (ix) =>
        ix.programIdIndex === 0 ||
        ix.programIdIndex >= n ||
        ix.accountKeyIndexes.some((i) => i >= n),
    )
  )
    throw invalid();
  const { computeUnitLimit, loadedAccountsDataSizeLimit } =
    message.transactionConfig;
  if (
    !positive(computeUnitLimit, 1_400_000) ||
    !positive(loadedAccountsDataSizeLimit, 64 * 1024 * 1024)
  )
    throw invalid();
  return { computeUnitLimit, loadedAccountsDataSizeLimit };
}

// Only the runtime's own failure lines identify CU exhaustion. Ignore
// arbitrary "Program log:" text, even if a program copies the same words.
const exhausted =
  /^Program [1-9A-HJ-NP-Za-km-z]{32,44} failed: (?:exceeded CUs meter\b|exceeded maximum number of instructions allowed\b|computational budget exceeded\b)/i;

export function v1SimulationError(
  value: Pick<Value, "err" | "logs">,
): V1PreviewError {
  const code = v1RejectionCode(value.err);
  const compute = code?.endsWith(":ComputationalBudgetExceeded");
  if (
    compute ||
    (code?.endsWith(":ProgramFailedToComplete") &&
      value.logs?.some((line) => exhausted.test(line)))
  )
    return new V1PreviewError(
      "limit",
      "A simulação V1 excedeu o limite de computação.",
      compute ? code : "limit:compute",
    );
  if (code === "tx:UnsupportedVersion")
    return new V1PreviewError("unsupported", "Formato V1 indisponível.", code);
  const custom = code?.match(/^ix:(\d+):custom:(\d+)$/);
  if (custom) {
    const detail = JSON.stringify({
      InstructionError: [Number(custom[1]), { Custom: Number(custom[2]) }],
    });
    return new V1PreviewError(
      "rejected",
      qualifySimulationError(detail, value.logs) ?? detail,
      code,
    );
  }
  return new V1PreviewError("rejected", "Simulação V1 recusada.", code);
}

export function v1RpcError(error: unknown): V1PreviewError {
  const detail = error as {
    code?: unknown;
    message?: unknown;
    data?: { err?: unknown; logs?: unknown };
  } | null;
  const code = detail?.code;
  const rpcCode = Number.isInteger(code) ? "rpc:" + code : undefined;
  if (
    code === -32015 ||
    (typeof detail?.message === "string" &&
      /unsupported (?:transaction )?version|(?:transaction )?version [^ ]+ is not supported/i.test(
        detail.message,
      ))
  )
    return new V1PreviewError(
      "unsupported",
      "Formato V1 indisponível.",
      rpcCode ?? "unsupported:version",
    );
  if (code === -32016)
    return new V1PreviewError("slot", "RPC atrasado.", rpcCode);
  const data = detail?.data;
  if (data?.err && (code === -32002 || v1RejectionCode(data.err)))
    return v1SimulationError({ err: data.err, logs: logLines(data.logs) });
  if (code === -32002 || code === -32003 || code === -32602)
    return new V1PreviewError("rejected", "Simulação V1 recusada.", rpcCode);
  return new V1PreviewError("rpc", "RPC indisponível.", rpcCode);
}

function logLines(logs: unknown): string[] | null {
  return Array.isArray(logs) && logs.every((line) => typeof line === "string")
    ? logs
    : null;
}

/** One simulation only. Signed wire data always uses RPC signature verification.
 * The normal execution path can inspect program errors and logs. The comparison
 * history consumes only the closed codes from v1SimulationError. */
export async function simulateV1Wire(
  endpoint: string,
  encoded: string,
  slot: number,
  signed: boolean,
  signal?: AbortSignal,
): Promise<Result> {
  if (!Number.isSafeInteger(slot) || slot < 0)
    throw new V1PreviewError("slot", "Slot mínimo inválido.", "slot:stale");
  const limits = budgets(encoded, signed);
  const timeout = () =>
    new V1PreviewError("timeout", "Tempo de simulação V1 esgotado.");
  const invalid = () =>
    new V1PreviewError(
      "invalid",
      "Resposta de simulação V1 inválida.",
      "invalid:reply",
    );
  if (signal?.aborted) throw timeout();
  const response = await scheduledRpcFetch(endpoint)(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "simulateTransaction",
      params: [
        encoded,
        {
          encoding: "base64",
          sigVerify: signed,
          replaceRecentBlockhash: false,
          commitment: "confirmed",
          minContextSlot: slot,
        },
      ],
    }),
    signal,
  }).catch((error: unknown) => {
    if (
      signal?.aborted ||
      (error instanceof Error &&
        ["AbortError", "TimeoutError"].includes(error.name))
    )
      throw timeout();
    if (error instanceof RpcRateLimitError)
      throw new V1PreviewError("congested", "RPC ocupado.", "rpc:rate-limit");
    throw new V1PreviewError("rpc", "RPC indisponível.", "rpc:transport");
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new V1PreviewError(
      "rpc",
      "RPC indisponível.",
      "http:" + response.status,
    );
  }
  const reply = await response.json().catch(() => {
    if (signal?.aborted) throw timeout();
    throw invalid();
  });
  if (signal?.aborted) throw timeout();
  if (reply?.error) throw v1RpcError(reply.error);
  const at = reply?.result?.context?.slot;
  if (!Number.isSafeInteger(at) || at <= 0 || at < slot)
    throw new V1PreviewError("slot", "RPC atrasado.", "slot:stale");
  const value = reply?.result?.value;
  const err = value?.err;
  if (
    err !== null &&
    (!err ||
      (typeof err !== "string" &&
        (typeof err !== "object" || Array.isArray(err))))
  )
    throw invalid();
  const { unitsConsumed: cu, loadedAccountsDataSize: data } = value;
  const unitsConsumed = positive(cu, limits.computeUnitLimit) ? cu : undefined;
  const loadedAccountsDataSize = positive(
    data,
    limits.loadedAccountsDataSizeLimit,
  )
    ? data
    : undefined;
  if (err === null && (!unitsConsumed || !loadedAccountsDataSize))
    throw new V1PreviewError(
      "invalid",
      "Medições de simulação V1 inválidas.",
      "invalid:usage",
    );
  return {
    context: { slot: at },
    value: {
      err,
      logs: logLines(value.logs),
      unitsConsumed,
      loadedAccountsDataSize,
    },
  };
}
