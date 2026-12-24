import type { V1Reason } from "./transaction-comparison";

// Accept only known Solana discriminants. Arbitrary provider messages,
// program logs, account keys and payloads must never reach the history.
const localCodes = new Set([
  "limit:accounts",
  "limit:instructions",
  "limit:bytes",
  "limit:compute",
  "unsupported:budget",
  "unsupported:version",
  "invalid:priority",
  "invalid:compile",
  "invalid:decode",
  "invalid:usage",
  "invalid:reply",
  "rpc:rate-limit",
  "rpc:transport",
  "slot:stale",
]);
const instructionCodes = new Set(
  `
  AccountAlreadyInitialized AccountBorrowFailed AccountBorrowOutstanding
  AccountDataSizeChanged AccountDataTooSmall AccountNotExecutable
  AccountNotRentExempt ArithmeticOverflow BorshIoError
  BuiltinProgramsMustConsumeComputeUnits CallDepth ComputationalBudgetExceeded
  DuplicateAccountIndex DuplicateAccountOutOfSync ExecutableAccountNotRentExempt
  ExecutableDataModified ExecutableLamportChange ExecutableModified
  ExternalAccountDataModified ExternalAccountLamportSpend GenericError
  IllegalOwner Immutable IncorrectAuthority IncorrectProgramId InsufficientFunds
  InvalidAccountData InvalidAccountOwner InvalidArgument InvalidError
  InvalidInstructionData InvalidRealloc InvalidSeeds
  MaxAccountsDataAllocationsExceeded MaxAccountsExceeded
  MaxInstructionTraceLengthExceeded MaxSeedLengthExceeded MissingAccount
  MissingRequiredSignature ModifiedProgramId NotEnoughAccountKeys
  PrivilegeEscalation ProgramEnvironmentSetupFailure ProgramFailedToCompile
  ProgramFailedToComplete ReadonlyDataModified ReadonlyLamportChange
  ReentrancyNotAllowed RentEpochModified UnbalancedInstruction
  UninitializedAccount UnsupportedProgramId UnsupportedSysvar
`
    .trim()
    .split(/\s+/),
);
const transactionCodes = new Set(
  `
  AccountBorrowOutstanding AccountInUse AccountLoadedTwice AccountNotFound
  AddressLookupTableNotFound AlreadyProcessed BlockhashNotFound CallChainTooDeep
  ClusterMaintenance DuplicateInstruction InsufficientFundsForFee
  InsufficientFundsForRent InvalidAccountForFee InvalidAccountIndex
  InvalidAddressLookupTableData InvalidAddressLookupTableIndex
  InvalidAddressLookupTableOwner InvalidLoadedAccountsDataSizeLimit
  InvalidProgramForExecution InvalidRentPayingAccount InvalidWritableAccount
  MaxLoadedAccountsDataSizeExceeded MissingSignatureForFee ProgramAccountNotFound
  ProgramExecutionTemporarilyRestricted ResanitizationNeeded SanitizeFailure
  SignatureFailure TooManyAccountLocks UnbalancedTransaction UnsupportedVersion
  WouldExceedAccountDataBlockLimit WouldExceedAccountDataTotalLimit
  WouldExceedMaxAccountCostLimit WouldExceedMaxBlockCostLimit
  WouldExceedMaxVoteCostLimit
`
    .trim()
    .split(/\s+/),
);

export function safeV1Code(value: unknown): string | undefined {
  if (typeof value !== "string" || !value || value.length > 64) return;
  if (localCodes.has(value) || /^http:[45]\d\d$/.test(value)) return value;
  if (/^rpc:-?(?:0|[1-9]\d{0,4})$/.test(value)) return value;
  if (value.startsWith("tx:") && transactionCodes.has(value.slice(3)))
    return value;
  const match = /^ix:(0|[1-9]\d{0,2}):(.+)$/.exec(value);
  if (!match || Number(match[1]) > 255) return;
  const detail = match[2];
  if (instructionCodes.has(detail)) return value;
  if (
    /^custom:(?:0|[1-9]\d{0,9})$/.test(detail) &&
    Number(detail.slice(7)) <= 0xffff_ffff
  )
    return value;
}

/** Structured TransactionError only. Keep the instruction index and the
 * program's u32 error number, never details supplied with string errors. */
export function v1RejectionCode(error: unknown): string | undefined {
  if (typeof error === "string") return safeV1Code("tx:" + error);
  if (!error || typeof error !== "object") return;
  if (!("InstructionError" in error)) {
    const fields = Object.keys(error);
    if (fields.length === 1) return safeV1Code("tx:" + fields[0]);
    return;
  }
  const ix = error.InstructionError;
  if (!Array.isArray(ix) || ix.length !== 2 || !Number.isInteger(ix[0])) return;
  const [index, cause] = ix;
  if (typeof cause === "string" && instructionCodes.has(cause))
    return safeV1Code(`ix:${index}:${cause}`);
  if (Number.isInteger(cause?.Custom))
    return safeV1Code(`ix:${index}:custom:${cause.Custom}`);
}

export class V1PreviewError extends Error {
  readonly code?: string;
  constructor(
    readonly reason: V1Reason,
    message: string,
    code?: string,
  ) {
    super(message);
    this.code = safeV1Code(code);
  }
}

export function v1FailureCode(error: unknown) {
  return error instanceof V1PreviewError ? safeV1Code(error.code) : undefined;
}

export function v1FailureReason(error: unknown): V1Reason {
  if (error instanceof V1PreviewError) return error.reason;
  if (
    error instanceof Error &&
    ["TimeoutError", "AbortError"].includes(error.name)
  )
    return "timeout";
  return "other";
}
