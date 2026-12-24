/** Solana custom error codes belong to their emitting program. The first
 * failure is the originating CPI, later failures can propagate the same code.
 * Bare status codes remain usable only for known DLMM-only builders. */
const DLMM_PROGRAM = "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo";
const names = {
  6003: "ExceededAmountSlippageTolerance",
  6004: "ExceededBinSlippageTolerance",
  6009: "BinArrayNotFound",
  6068: "InvalidMinimumLiquidity",
};

/** Preserve only the runtime's first custom failure line. Logs from a program
 * ("Program log: ...") are untrusted and must not impersonate another program. */
export function qualifySimulationError(
  message?: string,
  logs?: readonly string[] | null,
) {
  if (
    !message ||
    !/"Custom"\s*:\s*(?:6003|6004|6009|6068)\b/.test(message) ||
    /Program \w+ failed:/.test(message)
  )
    return message;
  const origin = logs?.find((line) =>
    /^Program [1-9A-HJ-NP-Za-km-z]{32,44} failed: custom program error: 0x[0-9a-f]+$/i.test(
      line,
    ),
  );
  return origin ? `${message} ${origin}` : message;
}

export function dlmmError(
  message: string | undefined,
  code: keyof typeof names,
  bare = true,
) {
  if (!message) return false;
  const failure = message.match(
    /Program (\w+) failed:\s*(?:custom program error:\s*(0x[\da-f]+|\d+))?/i,
  );
  if (failure) {
    if (failure[1] !== DLMM_PROGRAM) return false;
    if (failure[2]) return Number(failure[2]) === code;
  } else if (!bare) return false;
  const pattern = new RegExp(
    `"Custom"\\s*:\\s*${code}\\b|\\b0x${code.toString(16)}\\b|\\b${names[code]}\\b`,
    "i",
  );
  return pattern.test(message);
}
