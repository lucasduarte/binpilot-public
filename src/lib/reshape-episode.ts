import { PublicKey } from "@solana/web3.js";
import DLMM from "./sdk";
import { opt, rpc } from "./meteora";
import { get, list, replace } from "./store";
import { createOperation, reconcile } from "./execution";
import { executeStoredOperation, reviewHash } from "./server-execution";
import { cancelOperation, isRecoveryActive } from "./operation-recovery";
import { assertVaultUnlocked, engineVaultGrant } from "./server-wallet";
import { automationPaused } from "./automation-safety";
import { notify } from "./notify";
import { logSwallowed } from "./diagnostic-log";
import { withRpcExecutionPriority } from "./rpc-scheduler";
import { operationFailed, operationInFlight } from "./operation-state";
import { PriceMovedDuringBuild } from "./follow-rebalance";
import { BELOW_MINIMUM, classifyFollowFailure } from "./follow-failure";
import { amountSlippageError, priceMovedError } from "./opening-reanchor";
import {
  rebalanceNowMaxDriftBins,
  REBALANCE_NOW_MAX_DRIFT_PERCENT,
} from "./rebalance-now";
import { BlockPlanRefused, planReshapeBlocks } from "./reshape-blocks";
import { BlockNothing, BlockShortfall } from "./reshape-block-build";
import {
  episodeCapReason,
  episodeHasTransit,
  episodeNextStep,
  episodeResumed,
} from "./block-episode";
import {
  blockEpisodeFromPlan,
  episodeAfterLanding,
  episodeAfterSent,
  episodeAfterSkipped,
  episodeAfterUnlanded,
  episodeCapText,
  episodeLeftoverFits,
  episodeStepsDone,
} from "./block-episode-record";
import { readReshapeBins } from "./reshape-episode-plan";
import {
  reshapeEpisodeJobs,
  type ReshapeEpisodeJob,
} from "./reshape-episode-access";
import {
  RESHAPE_EPISODE_BLOCK_OUT_TEXT,
  RESHAPE_EPISODE_CROSSED_TEXT,
  reshapeEpisodeBlockOut,
  reshapeEpisodeOpen,
  reshapeEpisodeProgressText,
  reshapeEpisodeTransitWords,
  type ReshapeEpisode,
} from "./reshape-episode-view";
import { positionExitId } from "./position-exit-access";
import type {
  Operation,
  OperationInput,
  PositionExitRule,
  RangeFollowRule,
} from "./types";

/** The owner's "Redistribuir por blocos" with one profile over the whole
 * range, run block by block after his click (the plan he reviewed:
 * reshape-episode-plan.ts; the record: Operation.reshapeEpisode).
 *
 * - Each block is an operation of its own, built only after the block before
 *   it landed (reshape-block-build.ts): the program's maximum deposit is what
 *   the earlier blocks of this episode handed back, read from their landed
 *   operations, never the wallet's balances (operation-funding.ts checks it
 *   again before the signature). The owner's other funds are never used.
 * - Write-ahead: a block is linked to its step on the plan operation before
 *   it is signed; a restart, a stop or a resume settles the linked block
 *   first.
 * - The plan's anchor (reshapeEpisodeReanchors): while nothing landed and
 *   nothing of it is in the wallet (the start, a resume that never moved
 *   anything), the profile is the single reshape at the price of now. Once a
 *   block landed it keeps its anchor while the price stays within the
 *   review's drift limit (the bins the price crossed stay as the pool left
 *   them) and anchors again at the price of now past it.
 * - A block that did not land is tried again by itself after a new plan.
 *   Bounded like the Auto Grid's episode: 4 plans, 2K + 4 paid sends, 1 hour
 *   (the hour also while a block is out). At a cap it stops, says exactly
 *   what of it is in the wallet, and "▶️ Retomar o resto" goes on (the
 *   owner's own execute of the plan operation again). A new plan refused
 *   (the price left the range, and what is in the wallet cannot go back)
 *   stops it at once in the same way, never waiting for the price.
 * - While it runs, or stops with funds of it in the wallet or a block still
 *   out, no sweep, burn or automatic sale touches its pool's tokens
 *   (wallet-sweep.ts).
 * - The TP/SL and follower of the position are paused only while it runs
 *   (the manual pause of the plan operation). Every stop, a cancel and the
 *   end give them back at once, the follower from the position as it is
 *   then (manual-automation-pause resolve); Retomar pauses them again. A
 *   TP/SL that fires while it is stopped wins: the exit cancels it first
 *   (position-exit conflict). */

/** How the job paces itself (ms): a look while a block is out; the retry of
 * a send the price refused in flight (or a build the price moved under); of
 * any other failure of a block (its build, its send); and how long builds
 * the price keeps moving under are retried before it stops (nothing is in
 * flight meanwhile, and the TP/SL is paused). Tests shorten them. */
export const reshapeEpisodeDelays = {
  tick: 1000,
  refused: 3000,
  failed: 10_000,
  moving: 60_000,
};
/** How often a running job renews its record's liveness stamp. */
const LIVENESS_MS = 60_000;
/** A restart resumes an episode only if its job said it was alive this
 * recently before the start (the window of the recoveries). */
export const RESHAPE_EPISODE_RESUME_WINDOW_MS = 15 * 60_000;

type Job = ReshapeEpisodeJob & {
  timer?: ReturnType<typeof setTimeout>;
  busy?: boolean;
  retryAt?: number;
  /** Resumed (a restart, Retomar): a linked block nobody drives is driven
   * once, and not given up before that. */
  restorePending?: boolean;
  stampedAt?: number;
  /** Since when every build saw the price move under it (none built since). */
  movingSince?: number;
  /** The last block was refused for the minimum liquidity of a bin (6068),
   * by its build or by its simulation. */
  belowMinimum?: boolean;
  errors: number;
};
const jobs = reshapeEpisodeJobs() as Map<string, Job>;
/** Ticks still running (tests wait for them before swapping their mocks). */
const ticks = ((
  globalThis as unknown as { binpilotReshapeEpisodeTicks?: Set<Promise<void>> }
).binpilotReshapeEpisodeTicks ??= new Set());

export const reshapeEpisodeJobActive = (id: string) => jobs.has(id);
export async function reshapeEpisodeTicksSettled() {
  while (ticks.size) await Promise.allSettled([...ticks]);
}

/** The price moved more than the review can stand since the plan was made:
 * a message, or undefined. The same limit as the Auto Grid's preview
 * (rebalance-now.ts, REBALANCE_NOW_MAX_DRIFT_PERCENT). */
export function reshapeEpisodeDriftRefusal(
  anchor: number,
  active: number,
  binStep: number,
) {
  const moved = Math.abs(active - anchor);
  const max = rebalanceNowMaxDriftBins(binStep);
  return moved > max
    ? `O preço andou ${moved} bins desde a revisão (limite ${max}, ${REBALANCE_NOW_MAX_DRIFT_PERCENT}%). Nada foi enviado; recalcule a redistribuição.`
    : undefined;
}

/** Whether a new plan anchors at the price of now: while nothing landed and
 * nothing of the episode is in the wallet (the plan is then the single
 * reshape of now), or once the price is past the drift limit from the
 * plan's anchor (as the Auto Grid anchors again at its trigger). Otherwise
 * it keeps the anchor: the bins the price crossed since stay as the pool
 * left them and their share goes back to the wallet. */
export function reshapeEpisodeReanchors(
  episode: Pick<ReshapeEpisode, "landed" | "transit" | "target">,
  active: number,
  binStep: number,
) {
  if ((episode.landed ?? 0) === 0 && !episodeHasTransit(episode)) return true;
  return (
    Math.abs(active - episode.target.anchor) > rebalanceNowMaxDriftBins(binStep)
  );
}

/** The plan operation as stored, changed by `change` (compare-and-swap,
 * retried on a concurrent write). Null when it is gone or cancelled. */
async function write(
  id: string,
  wallet: string,
  change: (op: Operation) => void,
): Promise<Operation | null> {
  for (let attempt = 0; attempt < 6; attempt++) {
    const current = await get<Operation>("operation", id, wallet);
    if (!current?.reshapeEpisode || current.cancelledAt) return null;
    const next = structuredClone(current);
    change(next);
    if (await replace("operation", id, wallet, current, next)) return next;
  }
  throw new Error(
    "A redistribuição mudou durante a gravação. Atualize o histórico.",
  );
}
const stamp = () => new Date().toISOString();
const episodeOf = (op: Operation) => op.reshapeEpisode as ReshapeEpisode;
const running = (episode: ReshapeEpisode, message?: string): ReshapeEpisode => {
  const { message: _message, ...rest } = episode;
  void _message;
  return {
    ...rest,
    state: "running",
    at: stamp(),
    ...(message ? { message } : {}),
  };
};
/** An episode the Auto Grid dual planned and drives (its rebalance in
 * blocks): the dual's follower resumes it by itself and tells the owner in
 * its own notices, so this job's "Retomar o resto" and "concluída" notices
 * are not sent for it. */
export const dualOwned = (op: Pick<Operation, "input">) =>
  op.input.autoGridDual?.kind === "rebalance";
/** A plan of the dual whose rule is still alive (not ended) for its
 * position: the dual drives it. Once the owner ended the dual, its stopped
 * plan is his ("Retomar o resto" finishes it): told and gated as any
 * owner's episode. */
export async function dualDriven(op: Pick<Operation, "input" | "wallet">) {
  return !!(await dualDriving(op));
}
/** The live dual rule that drives the plan (dualDriven), or null. */
async function dualDriving(op: Pick<Operation, "input" | "wallet">) {
  if (!dualOwned(op) || !op.input.position) return null;
  const { dualRuleOf } = await import("./auto-grid-dual-guard");
  const rule = await dualRuleOf(op.wallet, op.input.position).catch(() => null);
  return rule &&
    op.input.autoGridDual?.kind === "rebalance" &&
    rule.id === op.input.autoGridDual.ruleId
    ? rule
    : null;
}
/** dualDriven for the resume's pause of the TP/SL and follower: a dual's
 * plan whose rule could not be read just now is taken as still driven
 * (nothing paused, as before), never as the owner's. */
async function dualStillDriven(op: Pick<Operation, "input" | "wallet">) {
  if (!dualOwned(op) || !op.input.position) return false;
  const { dualRuleOf } = await import("./auto-grid-dual-guard");
  try {
    const rule = await dualRuleOf(op.wallet, op.input.position);
    return (
      !!rule &&
      op.input.autoGridDual?.kind === "rebalance" &&
      rule.id === op.input.autoGridDual.ruleId
    );
  } catch {
    return true;
  }
}
const pairOf = (op: Operation) =>
  `Redistribuir ${String(op.details.name || "")}`.trim();
const vaultOpen = (grant: string, wallet: string) => {
  try {
    assertVaultUnlocked(grant, wallet);
    return true;
  } catch {
    return false;
  }
};

/** What the position holds and the price now (one fresh read). */
async function readNow(op: Operation) {
  const client = await DLMM.create(rpc(), new PublicKey(op.input.pool!), {
    ...opt,
    skipSolWrappingOperation: true,
  });
  const position = await client.getPosition(new PublicKey(op.input.position!));
  const read = await readReshapeBins(
    client,
    position,
    new PublicKey(op.wallet),
  );
  return { ...read, binStep: client.lbPair.binStep };
}

/** The owner's click on the plan operation (its execute, panel or bot): the
 * episode starts, or ("▶️ Retomar o resto") goes on with a new allowance of
 * its caps. Nothing is signed here: the job sends the first block within a
 * second. A start at a price further from the review than the limit is
 * refused (nothing sent; the owner recalculates); a resume plans by the
 * anchor rule (reshapeEpisodeReanchors). */
export async function runReshapeEpisode(
  op: Operation,
  grant: string,
): Promise<Operation> {
  assertVaultUnlocked(grant, op.wallet);
  const episode = op.reshapeEpisode;
  if (!episode || op.input.action !== "reshape")
    throw new Error("Esta operação não é uma redistribuição em blocos.");
  if (op.cancelledAt)
    throw new Error(
      "Operação cancelada. Prepare uma nova operação para continuar.",
    );
  if (episode.state === "done") return op;
  if (episode.state === "running" && jobs.has(op.id)) return op;
  if (episode.state === "review") {
    if (Date.parse(op.expiresAt) < Date.now())
      throw new Error(
        "A revisão expirou. Recalcule a redistribuição antes de executar.",
      );
    const now = await readNow(op);
    if (
      now.range.minBin !== episode.range.minBin ||
      now.range.maxBin !== episode.range.maxBin
    )
      throw new Error(
        "A faixa da posição mudou. Recalcule a redistribuição antes de executar.",
      );
    const drift = reshapeEpisodeDriftRefusal(
      episode.target.anchor,
      now.active,
      now.binStep,
    );
    if (drift) throw new Error(drift);
  }
  // The plan holds the position for all its blocks (they reserve nothing of
  // their own): another manual plan of it is refused until this one ends.
  const { reservePositionExecution } = await import("./position-command");
  await reservePositionExecution(op);
  const started = await write(op.id, op.wallet, (current) => {
    const resumed = episodeResumed(episodeOf(current));
    current.reshapeEpisode = running(
      resumed,
      `Redistribuindo em blocos: ${reshapeEpisodeProgressText(resumed)}.`,
    );
    current.status = "executing";
  });
  if (!started)
    throw new Error(
      "Operação cancelada. Prepare uma nova operação para continuar.",
    );
  // Retomar: the TP/SL and follower are paused only now that it is written
  // running (vault-commands leaves them to this). While it was stopped the
  // services cycle gives a pause of the plan back (manual-automation-pause
  // resolve), so a pause taken before this write could be handed back by a
  // pass still in flight; from here on, every pass sees it running. One that
  // cannot be paused (an exit of the TP/SL started meanwhile) stops it again.
  // The Auto Grid dual's own episode (its rebalance of a band wider than one
  // transaction) pauses nothing: the dual drives it, and a TP/SL that fires
  // wins over it as over any running episode (position-exit conflict). A
  // plan of a dual the owner ended is his: his Retomar pauses them as for
  // any owner's episode (dualDriven).
  if (episode.state === "paused" && !(await dualStillDriven(started)))
    try {
      const { pauseForManualExecution } = await import(
        "./manual-automation-pause"
      );
      await pauseForManualExecution(started);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      await pause(
        started,
        `o TP/SL e o Acompanhar não puderam ser pausados (${reason.slice(0, 160).replace(/\.$/, "")})`,
      );
      throw error;
    }
  // A block left linked by an earlier run (a stop, a restart): driven once
  // more by the path its own recovery takes, like a resumed job.
  attach(
    started,
    grant,
    episodeOf(started).steps.some((step) => step.state === "sent"),
  );
  return started;
}

function attach(op: Operation, grant: string, restorePending = false) {
  const existing = jobs.get(op.id);
  if (existing) {
    existing.grant = grant;
    existing.retryAt = undefined;
    schedule(op.id, 0);
    return;
  }
  jobs.set(op.id, { grant, wallet: op.wallet, errors: 0, restorePending });
  schedule(op.id, 0);
}
function schedule(id: string, ms: number) {
  const job = jobs.get(id);
  if (!job) return;
  clearTimeout(job.timer);
  job.timer = setTimeout(() => {
    const run = tick(id).finally(() => ticks.delete(run));
    ticks.add(run);
  }, ms);
  job.timer.unref?.();
}
function detach(id: string) {
  const job = jobs.get(id);
  if (!job) return;
  clearTimeout(job.timer);
  jobs.delete(id);
}
/** The engine is stopping: every job lets go of its episode without writing
 * anything (the record stays "running" with its recent stamp, and the next
 * start resumes it). Returns how many were stopped. */
export function stopReshapeEpisodeJobs() {
  let stopped = 0;
  for (const id of [...jobs.keys()]) {
    detach(id);
    stopped++;
  }
  return stopped;
}

async function tick(id: string) {
  const job = jobs.get(id);
  if (!job || job.busy) return;
  job.busy = true;
  let delay: number | null = reshapeEpisodeDelays.tick;
  try {
    delay = await cycle(id, job);
    job.errors = 0;
  } catch (error) {
    logSwallowed("reshape-episode:tick", error);
    job.errors++;
    delay = Math.min(60_000, 2000 * job.errors);
    // A job that cannot read or write for minutes stops with its record and
    // says so: the owner resumes it.
    if (job.errors >= 15) {
      const op = await get<Operation>("operation", id, job.wallet).catch(
        () => null,
      );
      if (op)
        await pauseSettled(
          op,
          `falhas seguidas ao ler a rede (${error instanceof Error ? error.message.slice(0, 160) : "erro"})`,
        ).catch((e) => logSwallowed("reshape-episode:tick#1", e));
      delay = null;
    }
  } finally {
    job.busy = false;
    if (jobs.get(id) === job) {
      if (delay === null) detach(id);
      else schedule(id, delay);
    }
  }
}

async function refreshLiveness(op: Operation, job: Job) {
  if (Date.now() - (job.stampedAt ?? 0) < LIVENESS_MS) return;
  job.stampedAt = Date.now();
  await write(op.id, op.wallet, (current) => {
    if (current.reshapeEpisode?.state === "running")
      current.reshapeEpisode.at = stamp();
  }).catch((error) => logSwallowed("reshape-episode:liveness", error));
}

/** One look at the episode: returns when to look again (ms), or null when
 * the job is over. */
async function cycle(id: string, job: Job): Promise<number | null> {
  let op = await get<Operation>("operation", id, job.wallet);
  if (op?.cancelledAt && op.reshapeEpisode) {
    // Cancelled by the owner: the block it left linked is not sent again
    // (its gate is closed already) and is cancelled too; a signature of it
    // already out may still land, as any cancelled operation's.
    const linked = op.reshapeEpisode.steps.find(
      (step) => step.state === "sent",
    )?.operation;
    if (linked)
      await cancelOperation(linked, op.wallet).catch((error) =>
        logSwallowed("reshape-episode:cancelled", error),
      );
    tellEnded(op, "cancelled", !!linked);
    return null;
  }
  if (!op || op.reshapeEpisode?.state !== "running") return null;
  if (!vaultOpen(job.grant, op.wallet)) {
    // A new unlock of the same wallet replaces the grant the job holds (one
    // live grant at a time): it goes on with it, as the automations do.
    const engine = engineVaultGrant();
    if (engine?.wallet === op.wallet && vaultOpen(engine.grant, op.wallet))
      job.grant = engine.grant;
    else {
      await pauseSettled(op, "o cofre foi bloqueado");
      return null;
    }
  }
  await refreshLiveness(op, job);
  // The Auto Grid dual's own episode honours what stops every automation:
  // the global pause and the dual switched off. It stops settled (nothing
  // more is sent) and the dual's follower says what is in the wallet. The
  // owner's "Pausar" too: with the rule moving it is only kept
  // (`requested`) until the operation settles, and this operation is up to
  // an hour of blocks, each one a new transaction: every
  // block left would still be signed and sent after the pause.
  const dual = await dualDriving(op);
  if (dual) {
    const { autoGridDualEnabled } = await import("./auto-grid-dual-flag");
    const why = !autoGridDualEnabled()
      ? "o Auto Grid dual foi desligado"
      : (await automationPaused(op.wallet))
        ? "a pausa global das automações foi ligada"
        : dual.requested?.pause
          ? "você pausou o Auto Grid dual"
          : undefined;
    if (why) {
      await pauseSettled(op, why);
      return null;
    }
  }
  let episode = episodeOf(op);
  // A linked block first: its landing (or not) decides what comes next.
  const linked = episode.steps.findIndex((step) => step.state === "sent");
  if (linked >= 0) return settleLinked(op, job, linked);
  // Every block landed: the end, whatever the caps say.
  if (episodeStepsDone(episode)) return end(op);
  const capped = episodeCapReason(episode);
  if (capped) {
    await pause(op, cappedWhy(job, episode, capped));
    return null;
  }
  if (job.retryAt && job.retryAt > Date.now())
    return job.retryAt - Date.now() + 50;
  if (episode.replan) {
    const now = await readNow(op);
    if (
      now.range.minBin !== episode.range.minBin ||
      now.range.maxBin !== episode.range.maxBin
    ) {
      await pause(op, "a faixa da posição mudou fora desta redistribuição");
      return null;
    }
    const reanchor = reshapeEpisodeReanchors(episode, now.active, now.binStep);
    let plan;
    try {
      // Kept: the bins the price crossed since stay as the pool left them;
      // what the releases no longer cover is taken from the last blocks that
      // take it (capped), never from the owner. Anchored again: the profile
      // of now, spreading the position and what of the episode is in the
      // wallet.
      plan = planReshapeBlocks({
        bins: now.bins,
        current: now.range,
        target: episode.range,
        active: now.active,
        binStep: now.binStep,
        transit: {
          x: BigInt(episode.transit.x || "0"),
          y: BigInt(episode.transit.y || "0"),
        },
        ...(reanchor ? {} : { keep: episode.target }),
        strategy: episode.strategy,
        ...(episode.bidaskPercent !== undefined
          ? { bidaskPercent: episode.bidaskPercent }
          : {}),
      });
    } catch (error) {
      if (!(error instanceof BlockPlanRefused)) throw error;
      // Typically the price left the range with the wallet's share on the
      // side that cannot go back there. It stops at once, resumable with
      // the amounts, and the TP/SL and follower watch again meanwhile: never
      // an hour paused while the price runs away.
      const outside =
        now.active < episode.range.minBin || now.active > episode.range.maxBin;
      await pause(
        op,
        outside
          ? "o preço saiu da faixa; retome quando ele voltar"
          : `o novo plano foi recusado (${error.message.replace(/\.$/, "")})`,
      );
      return null;
    }
    const planned = blockEpisodeFromPlan({ plan, previous: episode });
    const { replan: _replan, ...rest } = { ...episode, ...planned };
    void _replan;
    const next = running(
      rest,
      `Redistribuindo em blocos: ${reshapeEpisodeProgressText(rest)}.`,
    );
    const written = await write(op.id, op.wallet, (current) => {
      current.reshapeEpisode = next;
    });
    if (!written) return null;
    op = written;
    episode = next;
    const over = episodeCapReason(episode);
    if (over) {
      await pause(op, cappedWhy(job, episode, over));
      return null;
    }
  }
  const index = episodeNextStep(episode);
  // Nothing left to send (every block already in shape): the end.
  if (index < 0) return end(op);
  return sendBlock(op, job, episode, index);
}

/** Every block landed (or had nothing to do): the end. Never anchored again
 * here: the bins the price crossed while the blocks went out stay as the
 * pool left them and their share stays in the wallet, said in the end's
 * notice and state. A plan kept at the anchor runs only for what still fits
 * it (a bin the price crossed and came back over, a draw capped by what the
 * releases covered), inside the caps; anything else ends it as it is. */
async function end(op: Operation): Promise<number | null> {
  const episode = episodeOf(op);
  if (episodeLeftoverFits(episode)) {
    await finish(op);
    return null;
  }
  const now = await readNow(op);
  if (
    now.range.minBin !== episode.range.minBin ||
    now.range.maxBin !== episode.range.maxBin
  ) {
    await pause(op, "a faixa da posição mudou fora desta redistribuição");
    return null;
  }
  let plan;
  try {
    plan = planReshapeBlocks({
      bins: now.bins,
      current: now.range,
      target: episode.range,
      active: now.active,
      binStep: now.binStep,
      transit: {
        x: BigInt(episode.transit.x || "0"),
        y: BigInt(episode.transit.y || "0"),
      },
      keep: episode.target,
      strategy: episode.strategy,
      ...(episode.bidaskPercent !== undefined
        ? { bidaskPercent: episode.bidaskPercent }
        : {}),
    });
  } catch (error) {
    if (!(error instanceof BlockPlanRefused)) throw error;
    await finish(op);
    return null;
  }
  const planned = blockEpisodeFromPlan({ plan, previous: episode });
  const { replan: _replan, ...rest } = { ...episode, ...planned };
  void _replan;
  // Nothing the anchor can still place, or no allowance left for it: the
  // position is in shape but for the crossed bins.
  if (episodeStepsDone(rest) || episodeCapReason(rest)) {
    await finish(op);
    return null;
  }
  const next = running(
    rest,
    `Redistribuindo em blocos: ${reshapeEpisodeProgressText(rest)}.`,
  );
  const written = await write(op.id, op.wallet, (current) => {
    current.reshapeEpisode = next;
  });
  return written ? reshapeEpisodeDelays.tick : null;
}

/** Builds the block of step `index`, links it (write-ahead) and sends it. */
async function sendBlock(
  op: Operation,
  job: Job,
  episode: ReshapeEpisode,
  index: number,
): Promise<number | null> {
  const input: OperationInput = {
    action: "reshape",
    pool: op.input.pool,
    position: op.input.position,
    strategy: episode.strategy,
    reshapeBlock: {
      operation: op.id,
      episode: episode.id,
      step: index,
      // A block of the dual's own rebalance: its guards know it by this.
      ...(op.input.autoGridDual?.kind === "rebalance"
        ? { dualRule: op.input.autoGridDual.ruleId }
        : {}),
    },
    slippageBps: op.input.slippageBps,
    priorityFeeLamports: op.input.priorityFeeLamports,
  };
  let block: Operation;
  try {
    block = await withRpcExecutionPriority(() =>
      createOperation(input, op.wallet, undefined, {
        ...(op.delivery ? { delivery: op.delivery } : {}),
      }),
    );
  } catch (error) {
    if (!(error instanceof PriceMovedDuringBuild)) job.movingSince = undefined;
    if (error instanceof BlockShortfall) {
      await write(op.id, op.wallet, (current) => {
        current.reshapeEpisode!.replan = true;
      });
      return reshapeEpisodeDelays.tick;
    }
    if (error instanceof BlockNothing) {
      const skipped = episodeAfterSkipped(episode, index);
      await write(op.id, op.wallet, (current) => {
        current.reshapeEpisode = running(
          skipped,
          `Redistribuindo em blocos: ${reshapeEpisodeProgressText(skipped)}.`,
        );
      });
      return 500;
    }
    if (error instanceof PriceMovedDuringBuild) {
      // Nothing is sent and nothing counts against the caps, but the TP/SL
      // is paused all along: a price that keeps moving under every build
      // stops it, resumable, instead of leaving it to the hour.
      job.movingSince ??= Date.now();
      if (Date.now() - job.movingSince >= reshapeEpisodeDelays.moving) {
        job.movingSince = undefined;
        await pause(
          op,
          `o preço não parou de andar enquanto o bloco era montado (${Math.max(1, Math.round(reshapeEpisodeDelays.moving / 60_000))} min); retome quando ele acalmar`,
        );
        return null;
      }
      job.retryAt = Date.now() + reshapeEpisodeDelays.refused;
      return reshapeEpisodeDelays.refused;
    }
    job.belowMinimum = belowMinimum(error);
    if (job.belowMinimum && nothingMoved(episode)) {
      await pause(op, BELOW_MINIMUM_STOP);
      return null;
    }
    // Any other refusal of the build: a new plan (counted by the caps)
    // after a short hold.
    const reason = error instanceof Error ? error.message : String(error);
    await write(op.id, op.wallet, (current) => {
      current.reshapeEpisode!.replan = true;
      current.reshapeEpisode!.message = `Um bloco não pôde ser montado (${reason.slice(0, 200)}); tento de novo sozinho.`;
    });
    job.retryAt = Date.now() + reshapeEpisodeDelays.failed;
    return reshapeEpisodeDelays.failed;
  }
  job.movingSince = undefined;
  // This block was built: an earlier refusal is not what stops it now.
  job.belowMinimum = undefined;
  // Linked durably before it is signed: a cancel or a pause blocks its send
  // (reshape-episode-access.ts), and a restart finds which block was out.
  const sent = episodeAfterSent(episode, index, block.id);
  const linked = await write(op.id, op.wallet, (current) => {
    const now = episodeOf(current);
    if (
      now.id !== episode.id ||
      now.state !== "running" ||
      now.steps[index]?.state !== "todo"
    )
      throw new Error("A redistribuição mudou antes do envio do bloco.");
    current.reshapeEpisode = running(
      sent,
      `Redistribuindo em blocos: ${reshapeEpisodeProgressText(sent)}, um bloco a caminho.`,
    );
  }).catch((error) => {
    logSwallowed("reshape-episode:link", error);
    return null;
  });
  if (!linked || jobs.get(op.id) !== job) {
    await cancelOperation(block.id, op.wallet).catch((error) =>
      logSwallowed("reshape-episode:unlinked", error),
    );
    return linked ? null : reshapeEpisodeDelays.tick;
  }
  try {
    await withRpcExecutionPriority(() =>
      executeStoredOperation(block.id, op.wallet, job.grant, reviewHash(block)),
    );
  } catch (error) {
    // Refused before it reached the chain (its simulation, the funding gate)
    // or after: the operation itself says which, on the next look (but not
    // why: a bin under the minimum is remembered here).
    job.belowMinimum = belowMinimum(error);
    logSwallowed("reshape-episode:send", error);
  }
  return reshapeEpisodeDelays.tick;
}

const belowMinimum = (error: unknown) =>
  classifyFollowFailure(error)?.kind === "below-minimum";
/** What stops a redistribution whose blocks leave a bin under the minimum
 * liquidity: the same amounts in the same range are refused every time. */
const BELOW_MINIMUM_STOP = `${BELOW_MINIMUM}; adicione liquidez à posição, ou redistribua em menos bins`;
/** Nothing of it is on chain or in the wallet: stopping leaves the position
 * exactly as it was. */
const nothingMoved = (episode: ReshapeEpisode) =>
  !episodeHasTransit(episode) &&
  !episode.steps.some((step) => step.state === "done") &&
  !episode.sends;
/** Why a cap stopped it, with the refusal behind the tries when known. */
const cappedWhy = (
  job: Job,
  episode: ReshapeEpisode,
  reason: Parameters<typeof episodeCapText>[1],
) =>
  `parou depois de ${episodeCapText(episode, reason)}${job.belowMinimum ? `: ${BELOW_MINIMUM_STOP}` : ""}`;

/** A transaction of the block reached the chain and paid its fees. */
const paidOnChain = (op: Operation) =>
  [...op.steps, ...(op.previousAttempts ?? [])].some(
    (step) =>
      !!step.signature &&
      !!step.submittedAt &&
      (step.status === "confirmed" || step.status === "failed"),
  );

type Linked =
  | { kind: "landed"; block: Operation }
  | { kind: "unlanded"; block?: Operation }
  | { kind: "pending"; block: Operation };
/** What became of the block linked to step `index`, read without signing
 * anything: landed (completed and verified), did not land (failed, or
 * cancelled with nothing of it in flight, or gone), nothing of it can land
 * any more (no live signature, no job of it, nothing confirmed: never sent,
 * or its signatures gone), or still on its way. `drive`: a resumed job will
 * drive it once, so one nothing follows is not given up yet. */
async function linkedOutcome(
  op: Operation,
  index: number,
  drive: boolean,
): Promise<Linked> {
  const step = episodeOf(op).steps[index];
  let block = step.operation
    ? await get<Operation>("operation", step.operation, op.wallet)
    : null;
  if (!block) return { kind: "unlanded" };
  if (!isRecoveryActive(block.id) && block.steps.some((s) => s.signature)) {
    const current = block;
    block = await reconcile(current, false, { hydrate: false });
  }
  if (block.status === "completed" && block.verified)
    return { kind: "landed", block };
  if (
    operationFailed(block, isRecoveryActive) ||
    (!!block.cancelledAt && !operationInFlight(block, isRecoveryActive))
  )
    return { kind: "unlanded", block };
  if (
    !drive &&
    !operationInFlight(block, isRecoveryActive) &&
    !block.steps.some((s) => s.status === "confirmed")
  )
    return { kind: "unlanded", block };
  return { kind: "pending", block };
}

/** The episode after the linked block landed, its funds into the transit
 * (throws on a record that does not add up). */
function landedEpisode(
  op: Operation,
  index: number,
  block: Operation,
): ReshapeEpisode {
  const episode = episodeOf(op);
  const next = episodeAfterLanding(episode, index, block, {
    x: String(op.details.tokenX),
    y: String(op.details.tokenY),
  });
  next.landed = (episode.landed ?? 0) + 1;
  return next;
}

/** Before a stop that needs no signature: the linked block's outcome written
 * on the plan, without a retry, a hold or a notice (a landing into the
 * transit, a definitive miss frees its step). A block still on its way stays
 * linked: the stop keeps it (and its pool held), and Retomar settles it
 * first. Never signs anything. */
async function settleBeforeStop(op: Operation): Promise<Operation> {
  const index = episodeOf(op).steps.findIndex((s) => s.state === "sent");
  if (index < 0) return op;
  const outcome = await linkedOutcome(op, index, false);
  if (outcome.kind === "pending") return op;
  if (outcome.kind === "landed") {
    const next = landedEpisode(op, index, outcome.block);
    return (
      (await write(op.id, op.wallet, (current) => {
        current.reshapeEpisode = running(next);
      })) ?? op
    );
  }
  const block = outcome.block;
  if (block && !block.cancelledAt)
    await cancelOperation(block.id, op.wallet).catch((error) =>
      logSwallowed("reshape-episode:settleBeforeStop", error),
    );
  const next: ReshapeEpisode = {
    ...episodeAfterUnlanded(
      episodeOf(op),
      index,
      !!block && paidOnChain(block),
    ),
    replan: true,
  };
  return (
    (await write(op.id, op.wallet, (current) => {
      current.reshapeEpisode = running(next);
    })) ?? op
  );
}
/** A stop after the linked block is settled (best effort: a read that fails
 * leaves it linked, and Retomar settles it first). */
async function pauseSettled(op: Operation, why: string) {
  let settled = op;
  try {
    settled = await settleBeforeStop(op);
  } catch (error) {
    logSwallowed("reshape-episode:pauseSettled", error);
  }
  await pause(settled, why);
}

/** The block linked to step `index`: landed, did not land, or still on its
 * way. A block the owner cancelled stops the episode (a resumable stop with
 * the amounts), whatever became of it. */
async function settleLinked(
  op: Operation,
  job: Job,
  index: number,
): Promise<number | null> {
  const outcome = await linkedOutcome(op, index, !!job.restorePending);
  const byOwner = outcome.block?.cancelledBy === "owner";
  const ownerStop = "você cancelou um bloco desta redistribuição";
  if (outcome.kind === "landed") {
    const delay = await landed(op, index, outcome.block);
    if (byOwner && delay !== null) {
      const now = await get<Operation>("operation", op.id, op.wallet);
      if (now) await pause(now, ownerStop);
      return null;
    }
    return delay;
  }
  if (outcome.kind === "unlanded") {
    if (byOwner) {
      await pauseSettled(op, ownerStop);
      return null;
    }
    return unlanded(op, job, index, outcome.block);
  }
  // Still on its way: the hour counts here too (a block that never settles
  // stops the episode, the block kept linked and its pool held).
  const capped = episodeCapReason(episodeOf(op));
  if (capped) {
    await pause(op, `parou depois de ${episodeCapText(episodeOf(op), capped)}`);
    return null;
  }
  // Resumed: the block it left linked is driven once more by the path its
  // own recovery takes (its signatures followed, renewed only once they are
  // proven expired; built and never signed: signed now).
  if (job.restorePending && !isRecoveryActive(outcome.block.id)) {
    job.restorePending = false;
    const pending = outcome.block;
    await withRpcExecutionPriority(() =>
      executeStoredOperation(
        pending.id,
        op.wallet,
        job.grant,
        reviewHash(pending),
      ),
    ).catch((error) => logSwallowed("reshape-episode:restore", error));
  } else job.restorePending = false;
  return reshapeEpisodeDelays.tick;
}

/** The block landed: done, what it moved into the transit. */
async function landed(
  op: Operation,
  index: number,
  block: Operation,
): Promise<number | null> {
  let next: ReshapeEpisode;
  try {
    next = landedEpisode(op, index, block);
  } catch (error) {
    // Never signed by the funding gate: a record that says so stops.
    await pause(op, error instanceof Error ? error.message : String(error));
    return null;
  }
  const written = await write(op.id, op.wallet, (current) => {
    current.reshapeEpisode = running(
      next,
      `Redistribuindo em blocos: ${reshapeEpisodeProgressText(next)}.`,
    );
  });
  const job = jobs.get(op.id);
  if (job) {
    job.retryAt = undefined;
    job.belowMinimum = undefined;
  }
  return written ? 300 : null;
}

/** The block did not land (refused by the price in flight, failed on chain,
 * refused before its signature) or is gone: its step is to do again after a
 * new plan at the price of then, a little later. */
async function unlanded(
  op: Operation,
  job: Job,
  index: number,
  block: Operation | undefined,
): Promise<number | null> {
  const episode = episodeOf(op);
  const paid = !!block && paidOnChain(block);
  if (block && !block.cancelledAt)
    await cancelOperation(block.id, op.wallet).catch((error) =>
      logSwallowed("reshape-episode:cancelBlock", error),
    );
  const refused =
    !!block &&
    block.steps.some(
      (step) =>
        step.status === "failed" &&
        (priceMovedError(step.error) || amountSlippageError(step.error)),
    );
  const retryMs = refused
    ? reshapeEpisodeDelays.refused
    : reshapeEpisodeDelays.failed;
  const next: ReshapeEpisode = {
    ...episodeAfterUnlanded(episode, index, paid),
    replan: true,
  };
  const written = await write(op.id, op.wallet, (current) => {
    current.reshapeEpisode = running(
      next,
      `Um bloco ${refused ? "foi recusado porque o preço andou no envio" : "não entrou"}; tento de novo sozinho em ${Math.round(retryMs / 1000)} s (${reshapeEpisodeProgressText(next)}).`,
    );
  });
  if (!written) return null;
  if (job.belowMinimum && !paid && nothingMoved(next)) {
    await pause(written, BELOW_MINIMUM_STOP);
    return null;
  }
  job.retryAt = Date.now() + retryMs;
  const capped = episodeCapReason(next);
  if (!capped && paid)
    notify({
      type: "operation-attention",
      wallet: op.wallet,
      pool: op.input.pool,
      position: op.input.position,
      level: "warning",
      title: `${pairOf(op)}: um bloco não entrou, tentando de novo`.slice(
        0,
        160,
      ),
      details: [
        refused
          ? "O preço andou mais que a tolerância enquanto o bloco era enviado, e a rede o recusou; só a taxa de rede foi paga."
          : "A transação de um bloco falhou sem mexer na liquidez dele; só a taxa de rede foi paga.",
        episodeHasTransit(next)
          ? `Ficam na carteira até o próximo bloco: ${reshapeEpisodeTransitWords(written)}. Não são vendidos nem varridos.`
          : "Nada ficou parado na carteira.",
        `Monto de novo no preço de então e envio em ${Math.round(retryMs / 1000)} s. Não precisa fazer nada.`,
      ],
      signature: [...(block?.steps ?? [])].reverse().find((s) => s.signature)
        ?.signature,
      subject: `${op.id}:block-retry:${block?.id ?? index}`,
      // Sent again by itself: rewritten by the end, without sound.
      headline: { emoji: "⏳", text: "um bloco não entrou, repito sozinho" },
      brief: [`${reshapeEpisodeProgressText(next)} prontos`],
      fold: [
        refused
          ? "O preço andou mais que a tolerância no envio e a rede recusou; só a taxa de rede foi paga."
          : "A transação de um bloco falhou sem mexer na liquidez dele; só a taxa de rede foi paga.",
        ...(episodeHasTransit(next)
          ? [
              `Na carteira até o próximo bloco: ${reshapeEpisodeTransitWords(written)}.`,
            ]
          : []),
      ],
      move: "step",
      quiet: true,
    });
  return retryMs;
}

/** The automations the plan's manual pause holds, in words ("o TP/SL e o
 * Acompanhar"), or undefined. */
async function heldAutomations(op: Operation) {
  const { MANUAL_PAUSE_KIND } = await import("./manual-automation-pause");
  const saved = await get<{ exit?: unknown; follow?: unknown }>(
    MANUAL_PAUSE_KIND,
    op.id,
    op.wallet,
  ).catch(
    (error) => (logSwallowed("reshape-episode:heldAutomations", error), null),
  );
  const held = [
    saved?.exit ? "o TP/SL" : undefined,
    saved?.follow ? "o Acompanhar" : undefined,
  ].filter((name): name is string => !!name);
  return held.length ? held : undefined;
}

/** Which of `names` (heldAutomations) watch again now, read from the rules
 * themselves: one its settlement kept paused (it says why on its own) is
 * not among them. */
async function watchingAgain(op: Operation, names: string[]) {
  const position = op.input.position!;
  const [exit, follow] = await Promise.all([
    get<PositionExitRule>(
      "position-exit",
      positionExitId(op.network, op.wallet, position),
      op.wallet,
    ),
    get<RangeFollowRule>("range-follow", `${op.wallet}:${position}`, op.wallet),
  ]).catch(
    (error) => (logSwallowed("reshape-episode:watchingAgain", error), []),
  );
  return names.filter((name) =>
    name === "o TP/SL"
      ? !!exit && ["watching", "arming"].includes(exit.state)
      : follow?.state === "watching",
  );
}

/** The episode stops (its caps, the vault, the owner's cancel of a block, a
 * new plan refused, a record that does not add up): resumable ("partial",
 * never cancelled as an abandoned review), the plan says exactly what of it
 * is in the wallet, and the owner is told. The TP/SL and follower its manual
 * pause held come back at once (manual-automation-pause resolve): as they
 * were when nothing of it moved, from the position as it is otherwise, what
 * of it is in the wallet counting as a withdrawal in the PnL. Retomar pauses
 * them again (vault-commands). */
async function pause(op: Operation, why: string) {
  const paused = await write(op.id, op.wallet, (current) => {
    const episode = episodeOf(current);
    const transit = episodeHasTransit(episode)
      ? `Estão na carteira, devolvidos pelos blocos que entraram: ${reshapeEpisodeTransitWords(current)}; não são vendidos nem varridos.`
      : "Nada ficou parado na carteira.";
    const out = reshapeEpisodeBlockOut(current)
      ? ` ${RESHAPE_EPISODE_BLOCK_OUT_TEXT}`
      : "";
    const { at: _at, ...rest } = episode;
    void _at;
    current.reshapeEpisode = {
      ...rest,
      state: "paused",
      message: `Parada: ${why} (${reshapeEpisodeProgressText(episode)}). ${transit}${out} Retomar o resto termina a redistribuição.`,
    };
    current.status = "partial";
  });
  detach(op.id);
  if (!paused) return;
  const episode = episodeOf(paused);
  const pausedBefore = await heldAutomations(paused);
  await import("./manual-automation-pause")
    .then((m) => m.releaseManualPause(paused, { resolved: true }))
    .catch((error) => logSwallowed("reshape-episode:release", error));
  const back = pausedBefore ? await watchingAgain(paused, pausedBefore) : [];
  const still = (pausedBefore ?? []).filter((name) => !back.includes(name));
  const names = (list: string[]) => list.join(" e ");
  const Names = (list: string[]) => names(list).replace(/^o/, "O");
  const plural = (list: string[], one: string, many: string) =>
    list.length > 1 ? many : one;
  const details = [
    `${why[0].toUpperCase()}${why.slice(1)} (${reshapeEpisodeProgressText(episode)}).`,
    episodeHasTransit(episode)
      ? `Estão na sua carteira, devolvidos pelos blocos que entraram: ${reshapeEpisodeTransitWords(paused)}. Não são vendidos nem varridos; o resto da liquidez está na pool.`
      : "Nada ficou parado na carteira: toda a liquidez está na pool.",
    ...(reshapeEpisodeBlockOut(paused) ? [RESHAPE_EPISODE_BLOCK_OUT_TEXT] : []),
    ...(!back.length
      ? []
      : reshapeEpisodeOpen(paused)
        ? [
            `${Names(back)} desta posição ${plural(back, "voltou", "voltaram")} a funcionar${episodeHasTransit(episode) ? "; o que está na carteira conta como retirada no PnL" : ""}. Retomar ${plural(back, "o pausa", "os pausa")} de novo enquanto os blocos forem enviados.`,
          ]
        : [
            `Nada mudou na posição: ${names(back)} ${plural(back, "voltou", "voltaram")} a funcionar; Retomar ${plural(back, "o pausa", "os pausa")} de novo.`,
          ]),
    ...(still.length
      ? [
          `${Names(still)} desta posição ainda não ${plural(still, "voltou", "voltaram")}: confira no card da posição.`,
        ]
      : []),
  ];
  // The dual's own episode: its follower resumes it (or pauses itself and
  // says why, with what is in the wallet), once.
  if (await dualDriven(paused)) return;
  const resume = `Ele envia os blocos que faltam usando o que está na carteira. ${RESHAPE_EPISODE_CROSSED_TEXT}`;
  notify({
    type: "operation-attention",
    wallet: paused.wallet,
    pool: paused.input.pool,
    position: paused.input.position,
    level: "warning",
    title: `${pairOf(paused)}: parou no meio dos blocos`.slice(0, 160),
    details: [
      ...details,
      `Para terminar: Retomar o resto, no histórico da operação no painel. ${resume}`,
    ],
    buttonDetails: [
      ...details,
      `Para terminar: toque em ▶️ Retomar, abaixo. ${resume}`,
    ],
    // Each run its own stop (Retomar renews the allowance from capSince).
    subject: `${paused.id}:paused:${episode.capSince}:${episode.attempts}:${episode.sends}`,
    operation: { id: paused.id, resumable: true },
  });
}

/** The end of an episode for the owner, once (done, or cancelled while its
 * job ran): what went back to the wallet. The bot stops following an
 * operation after a while, and a panel start is followed by no message. */
function tellEnded(
  op: Operation,
  how: "done" | "cancelled",
  blockOut = false,
  /** The dual drives it and says its own landing
   * (auto-grid-dual-follower.ts settlePending). */
  quiet = false,
) {
  if (how === "done" && quiet) return;
  const episode = episodeOf(op);
  const wallet = episodeHasTransit(episode)
    ? how === "done"
      ? `Voltou para a carteira: ${reshapeEpisodeTransitWords(op)} (arredondamento e, se o preço andou no meio, a parte dos bins que ele cruzou).`
      : `Ficou na carteira: ${reshapeEpisodeTransitWords(op)}.`
    : "Nada ficou na carteira.";
  notify({
    type: "operation-attention",
    wallet: op.wallet,
    pool: op.input.pool,
    position: op.input.position,
    level: how === "done" ? "info" : "warning",
    title:
      `${pairOf(op)}: ${how === "done" ? "concluída, uma rampa só" : "cancelada no meio dos blocos"}`.slice(
        0,
        160,
      ),
    details: [
      how === "done"
        ? `${reshapeEpisodeProgressText(episode)} entraram.`
        : `Cancelada com ${reshapeEpisodeProgressText(episode)}; os blocos que entraram ficam.`,
      wallet,
      ...(blockOut ? [RESHAPE_EPISODE_BLOCK_OUT_TEXT] : []),
    ],
    subject: `${op.id}:ended`,
    move: "end",
    // Done: nothing to do. Cancelled half way, it rings.
    ...(how === "done" ? { quiet: true as const } : {}),
  });
}

/** Every block landed: what stayed in the wallet (the rounding, the share of
 * the bins the price crossed) is said, never placed again. */
async function finish(op: Operation) {
  const done = await write(op.id, op.wallet, (current) => {
    const { at: _at, message: _message, ...rest } = episodeOf(current);
    void _at;
    void _message;
    current.reshapeEpisode = { ...rest, state: "done" };
    current.status = "completed";
    // Every block was verified on landing: the plan is too.
    current.verified = true;
  });
  detach(op.id);
  if (!done) return;
  tellEnded(done, "done", false, await dualDriven(done));
  // The TP/SL and follower its manual pause held go back now.
  await import("./manual-automation-pause")
    .then((m) =>
      m.settleManualPauses(done.wallet, {
        position: done.input.position,
        network: done.network,
      }),
    )
    .catch((error) => logSwallowed("reshape-episode:finish", error));
}

/** Engine start, once the vault's auto-unlock settled: episodes the
 * previous process was running moments before go on with the engine's
 * grant (a linked block settled first), unless the global pause of the
 * automations is on; any other "running" one, or all of them with the
 * vault locked or under the global pause, stops with the reason and the
 * resume, its linked block settled first when nothing has to be signed for
 * it. */
export async function resumeInterruptedReshapeEpisodes(input: {
  wallet: string | null;
  grant: string | null;
  network: string;
  startedAt: number;
  previousStartedAt?: string;
  /** The global pause of the automations (automation-safety.ts). */
  paused?: (wallet: string) => Promise<boolean>;
}) {
  const done = { resumed: [] as string[], paused: [] as string[] };
  if (!input.wallet) return done;
  const operations = await list<Operation>("operation", input.wallet);
  const since = Date.parse(input.previousStartedAt ?? "");
  let held: boolean | undefined;
  for (const op of operations) {
    if (
      op.network !== input.network ||
      op.cancelledAt ||
      op.reshapeEpisode?.state !== "running" ||
      jobs.has(op.id)
    )
      continue;
    const at = Date.parse(op.reshapeEpisode.at ?? "");
    const recent =
      Number.isFinite(at) &&
      Number.isFinite(since) &&
      at >= since &&
      at <= input.startedAt &&
      at >= input.startedAt - RESHAPE_EPISODE_RESUME_WINDOW_MS;
    held ??= input.grant
      ? await (input.paused ?? automationPaused)(input.wallet)
      : false;
    if (input.grant && recent && !held) {
      attach(op, input.grant, true);
      done.resumed.push(op.id);
      continue;
    }
    await pauseSettled(
      op,
      !input.grant
        ? "o engine reiniciou com o cofre travado"
        : held
          ? "o engine reiniciou com a pausa global das automações ativa; desative a pausa e retome"
          : "o engine reiniciou há tempo demais para retomar sozinho",
    );
    done.paused.push(op.id);
  }
  return done;
}
