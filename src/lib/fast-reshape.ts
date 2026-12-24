import { isComputeLimitError } from "./compute-limit";
import { strategies } from "./strategies";
import type { Operation, OperationInput, Position, Strategy } from "./types";

export const FAST_RESHAPE_STORAGE_KEY = "binpilot-community:fast-reshape:v1";
export interface FastReshapePreset {
  strategy: Strategy;
  mode: "full" | "blocks";
}
export function parseFastReshapePreset(
  raw: string | null,
): FastReshapePreset | null {
  try {
    const value = JSON.parse(raw || "null");
    if (
      !value ||
      !strategies.includes(value.strategy) ||
      !["full", "blocks"].includes(value.mode)
    )
      return null;
    return { strategy: value.strategy, mode: value.mode };
  } catch {
    return null;
  }
}
export function pendingPositionOperation(
  operations: Operation[],
  wallet: string,
  position: string,
) {
  return operations.find(
    (op) =>
      op.wallet === wallet &&
      op.input.position === position &&
      ((!op.cancelledAt &&
        op.status !== "cancelled" &&
        op.status !== "completed") ||
        op.steps.some((s) =>
          ["signed", "submitted", "unknown"].includes(s.status),
        ) ||
        (op.status === "completed" && !op.verified)),
  );
}
export function fastReshapeInput(
  position: Position,
  preset: FastReshapePreset,
  limits: Pick<OperationInput, "slippageBps" | "priorityFeeLamports">,
): OperationInput {
  if (!parseFastReshapePreset(JSON.stringify(preset)))
    throw new Error("Salve um preset válido para o Fast reshape.");
  return {
    action: "reshape",
    pool: position.pool.address,
    position: position.address,
    strategy: preset.strategy,
    reshapeMode: preset.mode,
    minBin: position.minBin,
    maxBin: position.maxBin,
    slippageBps: limits.slippageBps,
    priorityFeeLamports: limits.priorityFeeLamports,
  };
}
/** A full-range Fast reshape whose build was refused because the range does
 * not fit in one transaction (compute-limit.ts) goes again in blocks: the
 * same profile over the whole range, block after block
 * (reshape-episode-plan.ts). Null for anything else, which stays an error. */
export function fastReshapeBlocksRetry(
  input: OperationInput,
  error: unknown,
): OperationInput | null {
  if (input.action !== "reshape" || input.reshapeMode === "blocks") return null;
  const message = error instanceof Error ? error.message : String(error ?? "");
  return isComputeLimitError(message)
    ? { ...input, reshapeMode: "blocks" }
    : null;
}
export const FAST_RESHAPE_BLOCKS_KEY =
  "binpilot-community:fast-reshape-blocks:v1";
export const FAST_RESHAPE_BLOCKS_DAYS = 7;
const FAST_RESHAPE_BLOCKS_MAX = 200;
export const fastReshapeRangeKey = (
  input: Pick<OperationInput, "position" | "minBin" | "maxBin" | "strategy">,
) => `${input.position}:${input.minBin}:${input.maxBin}:${input.strategy}`;
function blocksMemory(raw: string | null, now: number) {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw || "{}");
  } catch {
    parsed = {};
  }
  const out: Record<string, number> = {};
  if (!parsed || typeof parsed !== "object") return out;
  const oldest = now - FAST_RESHAPE_BLOCKS_DAYS * 86_400_000;
  for (const [key, at] of Object.entries(parsed as Record<string, unknown>))
    if (typeof at === "number" && at >= oldest && at <= now) out[key] = at;
  return out;
}
/** The storage value with this range remembered (the newest entries kept). */
export function rememberFastReshapeBlocks(
  raw: string | null,
  input: Pick<OperationInput, "position" | "minBin" | "maxBin" | "strategy">,
  now: number,
): string {
  const memory = blocksMemory(raw, now);
  memory[fastReshapeRangeKey(input)] = now;
  const kept = Object.entries(memory)
    .sort((a, b) => b[1] - a[1])
    .slice(0, FAST_RESHAPE_BLOCKS_MAX);
  return JSON.stringify(Object.fromEntries(kept));
}
/** The blocks input when this full-range Fast reshape is one already known
 * not to fit; null otherwise. */
export function knownFastReshapeBlocks(
  input: OperationInput,
  raw: string | null,
  now: number,
): OperationInput | null {
  if (input.action !== "reshape" || input.reshapeMode === "blocks") return null;
  return fastReshapeRangeKey(input) in blocksMemory(raw, now)
    ? { ...input, reshapeMode: "blocks" }
    : null;
}
/** The blocks plan follows one profile, the one the single transaction
 * would give: it goes out like the Fast reshape asked. The older plan of
 * separate ramps (a token with a transfer fee, or one not confirmed without)
 * gives another result, so it stops at its review. */
export const fastReshapeOneRamp = (op: Operation) =>
  op.details.reshapeMode === "episode" && !!op.reshapeEpisode;
