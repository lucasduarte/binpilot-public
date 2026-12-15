import { BorshInstructionCoder, type Idl } from "@coral-xyz/anchor";
import { IDL } from "@meteora-ag/dlmm";
import { VersionedTransaction } from "@solana/web3.js";
import BN from "bn.js";

/** What a built transaction asks the chain to do, for the operation's
 * `created` line: its instructions in order, the Meteora ones decoded
 * (name and arguments: whether fees and rewards are claimed, the minimum
 * amounts withdrawn, the slippage, the bins), the compute budget (limit and
 * price) and the lamports of a system transfer (a tip). Decoded from the
 * bytes that will be signed, so the line says what was built, not what was
 * meant. Never throws: an instruction it cannot read is listed by program. */
const COMPUTE_BUDGET = "ComputeBudget111111111111111111111111111111";
const SYSTEM = "11111111111111111111111111111111";
let coder: BorshInstructionCoder | undefined;
const dlmm = () => (coder ??= new BorshInstructionCoder(IDL as unknown as Idl));

const MAX_ITEMS = 12;
/** Anchor arguments as plain JSON: numbers as text, lists by length. */
function plain(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (BN.isBN(value)) return value.toString();
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "boolean" || typeof value === "number") return value;
  if (typeof value === "string") return value.slice(0, 100);
  if (typeof (value as { toBase58?: unknown }).toBase58 === "function")
    return (value as { toBase58(): string }).toBase58();
  if (Array.isArray(value))
    return value.length > MAX_ITEMS || depth >= 2
      ? { items: value.length }
      : value.map((item) => plain(item, depth + 1));
  if (typeof value === "object" && depth < 3) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value).slice(0, 30))
      out[key] = plain(item, depth + 1);
    return out;
  }
  return undefined;
}

export type BuiltInstruction = {
  program: string;
  name?: string;
  args?: unknown;
  dataBytes: number;
};
export function builtInstructions(encoded: string): BuiltInstruction[] {
  try {
    const message = VersionedTransaction.deserialize(
      Buffer.from(encoded, "base64"),
    ).message;
    const keys = message.staticAccountKeys;
    const dlmmProgram = (IDL as unknown as { address: string }).address;
    return message.compiledInstructions.slice(0, 40).map((instruction) => {
      const program = keys[instruction.programIdIndex]?.toBase58() ?? "?";
      const data = Buffer.from(instruction.data);
      const base: BuiltInstruction = { program, dataBytes: data.length };
      try {
        if (program === dlmmProgram) {
          const decoded = dlmm().decode(data);
          if (decoded)
            return { ...base, name: decoded.name, args: plain(decoded.data) };
        } else if (program === COMPUTE_BUDGET && data.length >= 5) {
          if (data[0] === 2)
            return {
              ...base,
              name: "setComputeUnitLimit",
              args: data.readUInt32LE(1),
            };
          if (data[0] === 3 && data.length >= 9)
            return {
              ...base,
              name: "setComputeUnitPrice",
              args: { microLamports: data.readBigUInt64LE(1).toString() },
            };
        } else if (
          program === SYSTEM &&
          data.length >= 12 &&
          data.readUInt32LE(0) === 2
        )
          return {
            ...base,
            name: "transfer",
            args: { lamports: data.readBigUInt64LE(4).toString() },
          };
      } catch {
        /* listed by program */
      }
      return base;
    });
  } catch {
    return [];
  }
}
