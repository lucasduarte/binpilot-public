import { viewBin } from "./grid-mirror";
import { amountSlippageError } from "./opening-reanchor";
import { ruleQuote } from "./quote";
import { SimulationRejected } from "./transaction-rpc";
import { episodeHasTransit } from "./block-episode";
import { BELOW_MINIMUM_RUN_MS, type StandingRefusal } from "./follow-failure";
import { appendAudit } from "./store";
import { get } from "./store";
import { cancelOperation, isRecoveryActive } from "./operation-recovery";
import { FollowMoveSimulationRejected } from "./follow-rebalance";
import {
  followAmountRefusalRaced,
  gridHalfOpen,
  type FollowSnapshot,
} from "./range-follow-policy";
import { episodeAfterUnlanded } from "./auto-grid-episode";
import {
  autoGridDecision,
  gridName,
  gridNoticeFlags,
} from "./auto-grid-policy";
import { gridUnlandedRun } from "./range-follow-policy";
import { notify } from "./notify";
import { logSwallowed } from "./diagnostic-log";
import { noteMark } from "./operation-log";
import { belowFloorExitDone } from "./rebalance-now";
import { operationNeverSigned } from "./operation-state";
import { followStopNotice } from "./range-follow-access";
import type { Operation, RangeFollowRule } from "./types";
import {
  detach,
  pauseRangeFollower,
  readPosition,
  retryFailure,
} from "./range-follow";
import {
  FOLLOW_AMOUNT_RACES_MAX,
  FOLLOW_TOO_LARGE_PAUSE_AT,
  PRICE_RACE_MESSAGE,
  PRICE_RACE_MIN_ATTEMPTS,
  PRICE_RACE_NOTICE_AT,
  PRICE_RACE_WINDOW_MS,
  READ_NOTICE_MS,
  READ_RETRY_MAX_MS,
  READ_RETRY_MS,
  type RetryKind,
  TIME_RACE_MESSAGE,
  TOO_LARGE_RETRY_MS,
  UNSIGNED_MOVE_STOPPED,
  VAULT_WAIT_MESSAGE,
  followNotice,
  RETRIES_ALONE,
  priceRaceDelayMs,
  retryPending,
  retryText,
  tooLargePause,
  tooLargeReason,
} from "./range-follow-notices";
import {
  type Job,
  type RebalanceNowRequest,
  jobs,
  update,
} from "./range-follow-state";

/** The log line and the audit entry of an owner's rebalance: who asked, the
 * preview he confirmed, the reference bin before → after. Never throws. */
export async function noteRebalanceNow(
  request: RebalanceNowRequest,
  rule: RangeFollowRule,
  snapshot: FollowSnapshot,
  op: Operation,
) {
  try {
    const grid = rule.grid!;
    const triggerAsked =
      autoGridDecision(
        {
          ...grid.settings,
          minBin: rule.minBin,
          maxBin: rule.maxBin,
          lastBin: grid.lastBin,
          lastDirection: grid.lastDirection,
        },
        snapshot.activeId,
        snapshot.binStep,
        Date.now(),
      ).kind === "rebalance";
    // Under the floor the reference of the trigger does not move (a price
    // outside the range is no reference): no change of it is recorded.
    const underFloor = snapshot.activeId < rule.minBin;
    const fields = {
      actor: request.actor,
      reason: "rebalance-now",
      activeBin: snapshot.activeId,
      ...(underFloor
        ? { belowFloor: true, referenceBin: { unchanged: grid.lastBin } }
        : { referenceBin: { from: grid.lastBin, to: snapshot.activeId } }),
      triggerAsked,
      previewActive: request.previewActive,
      preview: request.preview,
    };
    noteMark("rebalance-now", fields, op);
    await appendAudit({
      wallet: rule.wallet,
      category: "automation",
      level: "info",
      position: rule.position,
      operation: op.id,
      message: `${gridName(grid)}: rebalancear agora, pedido por você ${request.actor === "manual_bot" ? "no Telegram" : "no painel"} (${underFloor ? `preço abaixo do piso; bin de referência continua em ${viewBin(rule, grid.lastBin)}` : `bin de referência ${viewBin(rule, grid.lastBin)} → ${viewBin(rule, snapshot.activeId)}`}).`,
      data: fields,
    }).catch(() => undefined);
  } catch (error) {
    logSwallowed("range-follow:noteRebalanceNow", error);
  }
}
/** The run as the rule keeps it (without the decision). */
export const unlandedRunOf = ({
  brake: _brake,
  ...run
}: ReturnType<typeof gridUnlandedRun>): NonNullable<
  RangeFollowRule["unlandedRun"]
> => (void _brake, run);
/** The brake of an Auto Grid's paid sends that do not land
 * (gridUnlandedRun): the grid PAUSES with its message and the owner's one
 * notice, saying what happened and how to resume. The pause detaches the
 * job, so nothing more is built or sent until he resumes it. A run in which
 * a side of a rebalance in two transactions landed is said as such: the
 * liquidity is all in the pool, but half rebalanced. */
export async function gridUnlandedPause(
  rule: RangeFollowRule,
  run: NonNullable<RangeFollowRule["unlandedRun"]>,
) {
  const name = gridName(rule.grid);
  // From the run's first send to its last (the one that braked).
  const minutes = Math.round(
    (Date.parse(run.last) - Date.parse(run.since)) / 60_000,
  );
  const span =
    minutes < 1
      ? "menos de 1 min"
      : minutes < 120
        ? `${minutes} min`
        : `${Math.round(minutes / 60)} h`;
  await pauseRangeFollower(
    rule.wallet,
    rule.position,
    run.half
      ? `Pausado: ${run.count} envios seguidos do ${name} foram recusados ou falharam (cada um pagou a taxa de rede), e de um rebalanceamento em duas transações só um lado entrou: a liquidez está toda na pool, mas pela metade. Para retomar, use Retomar no controle do ${name}.`
      : `Pausado: ${run.count} envios seguidos do ${name} foram recusados ou falharam, sem nenhum entrar (cada um pagou a taxa de rede). A posição está como estava. Para retomar, use Retomar no controle do ${name}.`,
  );
  followStopNotice(
    rule,
    `pausado: ${name} parou depois de ${run.count} envios recusados ou com falha`,
    [
      `${run.count} envios seguidos do ${name} foram recusados pela rede (o preço andou durante o envio) ou falharam, em ${span}${run.half ? "; de um rebalanceamento em duas transações só um lado entrou" : ", sem nenhum entrar"}. Cada um pagou a taxa de rede.`,
      run.half
        ? "A liquidez está toda na pool, sem nada parado na carteira, mas o rebalanceamento ficou pela metade. Pausei o rebalanceamento automático para não seguir pagando taxas."
        : "A posição está como estava, com a liquidez toda na pool. Pausei o rebalanceamento automático para não seguir pagando taxas.",
      `Para retomar: Retomar no controle do ${name}, no card da posição no painel. Se o preço ainda estiver correndo, espere acalmar.`,
    ],
  );
}
/** Losing the in-memory signing grant (vault lock, engine stop) is not a user
 * pause: keep the durable rule and its operation link; the services
 * supervisor attaches it again after the next unlock. */
export async function waitForVault(
  id: string,
  job: Job,
  rule: RangeFollowRule,
) {
  if (jobs.get(id) !== job) return;
  detach(id);
  if (rule.message !== VAULT_WAIT_MESSAGE)
    await update(rule, { message: VAULT_WAIT_MESSAGE }).catch(
      (error) => (logSwallowed("range-follow:waitForVault", error), null),
    );
}
/** A move just built that this job no longer sends (its job was detached:
 * an engine stop, a pause; or the rule changed under it): cancelled, and a
 * rule still waiting for it goes back to watching, never left "moving" on a
 * cancelled operation. Nothing of it was signed. */
export async function stopUnsignedMove(
  rule: RangeFollowRule | null | undefined,
  op: Operation,
) {
  if (
    rule?.state === "moving" &&
    rule.pendingOperation === op.id &&
    (await releaseUnsignedMove(rule, UNSIGNED_MOVE_STOPPED, {
      transient: true,
    }))
  )
    return;
  await cancelOperation(op.id, op.wallet);
}
/** A block of a wide grid's episode released with nothing of it signed:
 * its step is to do again (no attempt, no send counted). */
export const blockStepReleased = (
  rule: Pick<RangeFollowRule, "grid">,
  op: Operation,
): Partial<RangeFollowRule> =>
  op.input.gridBlock &&
  rule.grid?.episode &&
  rule.grid.episode.id === op.input.gridBlock.episode &&
  rule.grid.episode.steps[op.input.gridBlock.step]?.operation === op.id
    ? {
        grid: {
          ...rule.grid,
          episode: episodeAfterUnlanded(
            rule.grid.episode,
            op.input.gridBlock.step,
            false,
          ),
        },
      }
    : {};
/** The owner asked for the rebalance in blocks and was told that nothing went
 * out: its episode, already on the rule, ends there. Left behind, its first
 * block would leave by itself seconds later. An episode with any block sent,
 * landed or in the wallet goes on (rebalanceUnderWay). */
export async function dropUnsentManualEpisode(id: string, wallet: string) {
  const rule = await get<RangeFollowRule>("range-follow", id, wallet);
  if (
    !rule?.grid?.episode ||
    rule.grid.episode.reason !== "manual" ||
    !["watching", "paused"].includes(rule.state) ||
    rebalanceUnderWay({ grid: rule.grid })
  )
    return null;
  const { episode, ...grid } = rule.grid;
  noteMark("grid-episode-dropped", { rule: id, episode: episode.id });
  return update(rule, {
    grid,
    // A paused rule keeps the words (and the author) of its pause.
    ...(rule.state === "watching"
      ? { message: manualRebalanceRefused(rule) }
      : {}),
  });
}
/** What the rule says after a rebalance the owner asked for sent nothing. */
export const manualRebalanceRefused = (rule: Pick<RangeFollowRule, "grid">) =>
  `O rebalanceamento pedido por você não saiu; nada foi assinado nem enviado. O ${gridName(rule.grid)} segue vigiando a posição.`;
/** What gives the exit below the floor back to the follower: nothing of its
 * redistribution was signed and the cause was not the transaction's. */
export const reopenedBelowFloorExit = (
  rule: Pick<RangeFollowRule, "minBin" | "belowFloorDone">,
) => (belowFloorExitDone(rule) ? { belowFloorDone: undefined } : {});
/** The move of a rule in "moving" was refused by the price before its
 * signature: its operation is cancelled only while it provably never held
 * one (compare-and-swap, so a signature landing meanwhile wins), and the
 * rule goes back to watching to build another. null: not that case, the
 * caller keeps the pause it always had. */
export async function releaseUnsignedMove(
  rule: RangeFollowRule,
  message = PRICE_RACE_MESSAGE,
  /** The cause is transient and not the transaction's (the price outran the
   * build, the RPC or the wallet's SOL failed, the move was stopped with the
   * engine): the follower's own redistribution under the floor, which never
   * left, gives its exit back (`belowFloorDone`) so the next look builds it
   * again. A failure or refusal of the build or of the program does not. */
  options: { transient?: boolean } = {},
) {
  if (rule.state !== "moving" || !rule.pendingOperation) return null;
  const stored = await get<Operation>(
    "operation",
    rule.pendingOperation,
    rule.wallet,
  ).catch(
    (error) => (
      logSwallowed("range-follow:releaseUnsignedMove#1", error),
      null
    ),
  );
  if (!stored || stored.cancelledAt || isRecoveryActive(stored.id)) return null;
  const cancelled = await cancelOperation(stored.id, rule.wallet, {
    onlyIf: operationNeverSigned,
  }).catch(
    (error) => (
      logSwallowed("range-follow:releaseUnsignedMove#2", error),
      null
    ),
  );
  // Cancelled by the owner meanwhile: his decision, not built again.
  if (
    !cancelled?.cancelledAt ||
    cancelled.cancelledBy === "owner" ||
    !operationNeverSigned(cancelled)
  )
    return null;
  // The rule as it is stored now (the preparation may have written its
  // budget reservation), and only while it still waits for this operation.
  const current = await get<RangeFollowRule>(
    "range-follow",
    rule.id,
    rule.wallet,
  ).catch(
    (error) => (
      logSwallowed("range-follow:releaseUnsignedMove#3", error),
      null
    ),
  );
  if (current?.state !== "moving" || current.pendingOperation !== cancelled.id)
    return null;
  return update(current, {
    state: "watching",
    pendingOperation: undefined,
    message,
    ...(options.transient && cancelled.input.belowFloorExit
      ? reopenedBelowFloorExit(current)
      : {}),
    ...blockStepReleased(current, cancelled),
  }).catch(
    (error) => (
      logSwallowed("range-follow:releaseUnsignedMove#4", error),
      null
    ),
  );
}
/** A refusal by the value tolerance (DLMM 6003) in the simulation of a
 * move, nothing signed, that the pool moving under the build explains:
 * - the Auto Grid's rebalance is signed with no bin
 *   drift and exact amounts, with the active bin inside the range it
 *   withdraws: a swap through that bin between the build and the
 *   simulation changes its split, with no move of the active bin a read
 *   again could see. The build was already taken again from fresh reads
 *   (buildWithReshapeRefresh); a build at a newer read is what is left, as
 *   for its 6004: a price race;
 * - a reposition only when the pool read again says so
 *   (followAmountRefusalRaced, against what the move was built for); a
 *   6003 at the price it was built for stands, and keeps the handling of
 *   any build refusal (follow-repeat.ts).
 * Either way only FOLLOW_AMOUNT_RACES_MAX of them with no move gone out or
 * landed in between: a 6003 that keeps coming back (a pool too busy for
 * exact amounts, a fast step-1 pool past the drift at every build) is then
 * a standing refusal, with the repeat limiter's spacing, its few notices
 * and its one-hour "travado" notice, never a race retried for ever. The
 * amounts stay exact: this decides the pace and the words only. The active
 * bin read is logged. Never throws. */
export async function amountRefusalRaced(
  job: Job,
  rule: RangeFollowRule,
  error: unknown,
  kind: "grid-rebalance" | "reposition" | undefined,
  trace: Record<string, unknown>,
) {
  if (
    !(error instanceof SimulationRejected) ||
    !amountSlippageError(error.message)
  )
    return false;
  let seen: Record<string, unknown>;
  if (kind === "grid-rebalance") seen = { kind, raced: true };
  else if (
    kind === "reposition" &&
    error instanceof FollowMoveSimulationRejected
  ) {
    let readActive: number | undefined;
    try {
      readActive = (await readPosition(rule)).snapshot.activeId;
    } catch (readError) {
      logSwallowed("range-follow:amountRefusalRaced", readError);
      /* Unread: not taken for a race, the refusal keeps its handling. */
    }
    seen = {
      kind,
      built: error.built,
      readActive,
      raced:
        readActive !== undefined &&
        followAmountRefusalRaced(error.built, readActive),
    };
  } else return false;
  if (seen.raced) {
    const races = (job.amountRaces ?? 0) + 1;
    job.amountRaces = races;
    seen.races = races;
    if (races > FOLLOW_AMOUNT_RACES_MAX) seen.standing = true;
  }
  trace.amountRefusal = seen;
  noteMark("follow-amount-refusal", {
    rule: rule.id,
    position: rule.position,
    pool: rule.pool,
    ...seen,
  });
  return seen.raced === true && seen.standing !== true;
}
/** A move refused by the size or the compute limit of one transaction,
 * nothing signed: the same cause in a row is counted on the job, confirmed
 * quietly until the FOLLOW_TOO_LARGE_PAUSE_AT-th, which pauses the rule
 * with its one notice (tooLargePause). */
export async function tooLargeRefused(
  job: Job,
  rule: RangeFollowRule,
  cause: StandingRefusal,
  trace: Record<string, unknown>,
) {
  const run = job.tooLarge;
  const same =
    run?.cause === cause &&
    (cause !== "minimum" || Date.now() - (run.at ?? 0) <= BELOW_MINIMUM_RUN_MS);
  const count = same ? run.count + 1 : 1;
  job.tooLarge = { cause, count, at: Date.now() };
  trace.tooLarge = count;
  if (count < FOLLOW_TOO_LARGE_PAUSE_AT) {
    await retryFailure(
      job,
      rule,
      tooLargeReason(cause),
      TOO_LARGE_RETRY_MS,
      undefined,
      { quiet: true },
    );
    return;
  }
  const text = tooLargePause(rule, cause, count);
  trace.outcome = "too-large-paused";
  trace.reason = text.message;
  job.tooLarge = undefined;
  await pauseRangeFollower(rule.wallet, rule.position, text.message);
  followStopNotice(rule, text.stop, text.details);
}
/** Part of the rule's rebalance may be on chain already (one side of two,
 * any block of an episode that was sent: a new plan drops the blocks done,
 * never the count of sends): only its own retries finish it. */
export const rebalanceUnderWay = ({
  halfRebalance,
  grid,
}: Pick<RangeFollowRule, "halfRebalance" | "grid">) =>
  // Past its window and tries nothing finishes the half any more.
  gridHalfOpen(halfRebalance, Date.now()) ||
  (!!grid?.episode &&
    (grid.episode.sends > 0 ||
      episodeHasTransit(grid.episode) ||
      grid.episode.steps.some((step) =>
        ["sent", "done"].includes(step.state),
      )));
/** One more attempt of a move that a later attempt can complete, with
 * nothing signed: a build the price outran ("price") or the RPC failed
 * ("rpc"). One episode for both: retried by itself (priceRaceDelayMs), told
 * once, and after PRICE_RACE_WINDOW_MS and PRICE_RACE_MIN_ATTEMPTS it
 * pauses saying what happened and what is left to do. Sends the program
 * refused are counted apart, on the rule (refusedSends). */
export async function priceRaced(
  job: Job,
  rule: RangeFollowRule,
  trace: Record<string, unknown>,
  kind: RetryKind = "price",
  error?: unknown,
  /** "sol": what the wallet has and the move needs (solShortDetail). */
  detail?: string,
) {
  const now = Date.now();
  const race = (job.priceRace ??= { since: now, attempts: 0, retryAt: now });
  race.attempts++;
  trace.priceRetries = race.attempts;
  trace.retryKind = kind;
  // Not one of the errors that count toward the pause.
  trace.errors = job.errors;
  const text = retryText(kind, detail);
  const delay =
    race.attempts >= PRICE_RACE_MIN_ATTEMPTS &&
    now - race.since >= PRICE_RACE_WINDOW_MS
      ? 120_000
      : priceRaceDelayMs(race.attempts);
  race.retryAt = now + delay;
  trace.outcome = "price-retry";
  trace.retryInMs = delay;
  job.fallbackMs = Math.max(
    1000,
    Math.min(job.fallbackMs ?? 10000, delay + 250),
  );
  // A sent move waiting for its retry keeps its own words (retryPending).
  // Due by the time trigger: said for what it is (the deadline passed and
  // the price changed under the build), not as a fast market.
  const said =
    kind === "price" && trace.trigger === "time"
      ? TIME_RACE_MESSAGE
      : text.message;
  if (!retryPending(rule))
    await update(rule, {
      message: said,
      retryAfter: new Date(now + delay).toISOString(),
      deferredReason: undefined,
    }).catch((error) => (logSwallowed("range-follow:priceRaced", error), null));
  // Once per episode, and a price crossing the trigger back and forth
  // (each crossing starts another episode) is not told again inside the
  // window. The subject is the episode's: the notifier never repeats an
  // identical notice of one subject within a day.
  if (
    !race.noticed &&
    race.attempts >= PRICE_RACE_NOTICE_AT &&
    now - (job.priceRaceNoticeAt ?? -Infinity) >= PRICE_RACE_WINDOW_MS
  ) {
    race.noticed = true;
    job.priceRaceNoticeAt = now;
    followNotice(
      rule,
      "follow-failed",
      kind === "rpc"
        ? "Acompanhamento: a rede está falhando, sigo tentando"
        : kind === "account"
          ? "Acompanhamento: falta uma conta na rede, sigo tentando"
          : kind === "sol"
            ? ruleQuote(rule) === "USDC"
              ? "Acompanhamento: falta SOL na carteira para taxas e aluguel, sigo tentando"
              : "Acompanhamento: falta SOL na carteira, sigo tentando"
            : "Acompanhamento: o preço está andando rápido, sigo tentando",
      [
        kind === "rpc"
          ? `A consulta à rede (RPC) falhou ao montar o movimento, ${race.attempts} vezes seguidas${error instanceof Error ? ` (${error.message})` : ""}.`
          : kind === "account"
            ? `O movimento esbarrou numa conta que ainda não existe na rede (AccountNotInitialized), ${race.attempts} vezes seguidas. Costuma ser um nó do RPC atrasado ou uma conta da pool ainda sendo criada.`
            : kind === "sol"
              ? `Falta SOL na carteira para o movimento, ${race.attempts} vezes seguidas: ${detail ?? "saldo insuficiente"}.`
              : `O preço mudou antes de o movimento ficar pronto, ${race.attempts} vezes seguidas.`,
        "Nada foi assinado nem enviado: a posição está como estava.",
        kind === "sol"
          ? ruleQuote(rule) === "USDC"
            ? "Deposite SOL na carteira (para taxas e aluguel de contas; a posição segue em dólar): sigo verificando o saldo e retomo automaticamente quando for suficiente."
            : "Deposite SOL na carteira: sigo verificando o saldo e retomo automaticamente quando for suficiente."
          : `Sigo monitorando e tentando sozinho, com intervalos maiores se a falha persistir. Não precisa retomar manualmente.`,
      ],
      undefined,
      {
        level: "warning",
        subject: `${rule.position}:price-race:${race.since}`,
        // It keeps trying by itself; only the wallet short of SOL waits for
        // the owner, and rings.
        ...(kind === "sol" ? {} : RETRIES_ALONE),
      },
    );
  }
}
export function readFailed(job: Job, rule: RangeFollowRule, error: unknown) {
  const now = Date.now();
  job.readErrors = (job.readErrors || 0) + 1;
  job.readFailingSince ??= now;
  const delay = Math.min(
    READ_RETRY_MAX_MS,
    READ_RETRY_MS * 2 ** Math.min(job.readErrors - 1, 4),
  );
  job.retryAt = now + delay;
  job.fallbackMs = delay;
  if (!job.readNoticeSent && now - job.readFailingSince >= READ_NOTICE_MS) {
    job.readNoticeSent = true;
    notify({
      type: "follow-failed",
      wallet: rule.wallet,
      pool: rule.pool,
      position: rule.position,
      level: "warning",
      title: "Acompanhar sem leitura do RPC há 10 min",
      details: [
        error instanceof Error ? error.message : String(error),
        "Tentando de novo; volta sozinho quando o RPC responder.",
      ],
      subject: `${rule.position}:read`,
      ...gridNoticeFlags(rule.grid),
    });
  }
}
export function readsRecovered(job: Job) {
  job.readErrors = 0;
  job.landingLags = 0;
  job.readFailingSince = undefined;
  job.readNoticeSent = false;
}
