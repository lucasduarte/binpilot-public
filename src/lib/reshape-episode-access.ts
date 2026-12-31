import { get } from "./store";
import { assertVaultUnlocked } from "./server-wallet";
import { RESHAPE_BLOCK_MAX_BINS } from "./reshape-blocks";
import type { Operation } from "./types";

/** Who may sign and send a block of the owner's "Redistribuir por blocos"
 * (reshape-episode.ts), and what it may take from the wallet: read from its
 * plan operation right before each signature and each send. Kept apart from
 * the job that runs the episode so the builder, the funding gate and the
 * sends can ask without importing it. */

/** The jobs of the episodes this process runs, by plan operation: the vault
 * grant of the owner's click (or of the engine, for one a restart resumed). */
export type ReshapeEpisodeJob = { grant: string; wallet: string };
export const reshapeEpisodeJobs = () =>
  ((
    globalThis as unknown as {
      binpilotReshapeEpisodeJobs?: Map<string, ReshapeEpisodeJob>;
    }
  ).binpilotReshapeEpisodeJobs ??= new Map());

/** The plan operation of a block and its step, when the plan still links
 * this very block: same wallet, network, pool and position, not cancelled,
 * its episode running, the step to do (built, nothing signed yet) or sent
 * as this operation. Undefined otherwise. */
export async function reshapeBlockLink(op: Operation) {
  const block = op.input.reshapeBlock;
  if (!block || op.input.action !== "reshape") return undefined;
  const parent = await get<Operation>("operation", block.operation, op.wallet);
  const episode = parent?.reshapeEpisode;
  const step = episode?.steps[block.step];
  if (
    !parent ||
    !episode ||
    !step ||
    parent.id === op.id ||
    parent.cancelledAt ||
    parent.wallet !== op.wallet ||
    parent.network !== op.network ||
    parent.input.action !== "reshape" ||
    parent.input.pool !== op.input.pool ||
    parent.input.position !== op.input.position ||
    episode.id !== block.episode ||
    episode.state !== "running" ||
    op.details.gridBlockEpisode !== episode.id ||
    op.details.gridBlockStep !== block.step ||
    step.maxBin - step.minBin + 1 > RESHAPE_BLOCK_MAX_BINS ||
    !(
      (step.state === "sent" && step.operation === op.id) ||
      (step.state === "todo" && !op.steps.some((s) => s.signature))
    )
  )
    return undefined;
  return { parent, episode, step };
}

/** What a block may take from the wallet (operation-funding.ts): the
 * liquidity its episode's earlier blocks handed back and no later one took
 * (`transit`), and the window it was planned for. Refused unless the plan
 * still links this very block. */
export async function reshapeBlockAllowance(op: Operation) {
  const link = await reshapeBlockLink(op);
  if (!link)
    throw new Error(
      "Bloco da redistribuição sem plano correspondente. Nada foi assinado.",
    );
  const amount = (value: string) => {
    if (!/^\d+$/.test(value || "0"))
      throw new Error("Saldo em trânsito da redistribuição inválido.");
    return BigInt(value || "0");
  };
  return {
    window: { minBin: link.step.minBin, maxBin: link.step.maxBin },
    transit: {
      x: amount(link.episode.transit.x),
      y: amount(link.episode.transit.y),
    },
    rebuild: false,
    emptyEdge: undefined,
  };
}

/** A block may go out (its first send, a resend, a renewal): only while the
 * job of its episode is alive in this process with an unlocked vault and the
 * plan links this very block as sent. Any other operation: not this gate's
 * business. */
export async function canReshapeBlockBroadcast(op: Operation) {
  if (!op.input.reshapeBlock) return true;
  const job = reshapeEpisodeJobs().get(op.input.reshapeBlock.operation);
  if (!job || job.wallet !== op.wallet) return false;
  try {
    assertVaultUnlocked(job.grant, op.wallet);
  } catch {
    return false;
  }
  const link = await reshapeBlockLink(op);
  return (
    !!link &&
    link.step.state === "sent" &&
    link.step.operation === op.id &&
    reshapeEpisodeJobs().get(op.input.reshapeBlock.operation) === job
  );
}
