/** tick: what a failed evaluation does (range-follow-tick.ts). */
import { hookProfileChanged } from "./transfer-hook-allowance";
import { newBinArrayRefusal } from "./bin-array-rule";
import { transientRpcFailure } from "./transient-failure";
import { BELOW_MINIMUM, classifyFollowFailure } from "./follow-failure";
import { appendAudit, get } from "./store";
import type { RangeFollowRule } from "./types";
import { assertVaultUnlocked } from "./server-wallet";
import {
  BelowFloorAlreadyShaped,
  BelowFloorLeftoverRefused,
  PriceMovedDuringBuild,
} from "./follow-rebalance";
import { gridName } from "./auto-grid-policy";
import {
  AutomationPausedError,
  KILL_SWITCH_RULE_MESSAGE,
} from "./automation-safety";
import { logDiscardedError, logSwallowed } from "./diagnostic-log";
import { noteRefusal } from "./operation-log";
import { followStopNotice } from "./range-follow-access";
import {
  endRebalanceNow,
  pauseRangeFollower,
  retryFailure,
} from "./range-follow";
import {
  type RetryKind,
  type SolShort,
  TIME_NOT_DUE_MESSAGE,
  endTooLargeRun,
  followFailureText,
  followNotice,
  priceMovedBeforeSigning,
  retryText,
  solShortDetail,
  tooLargeLimit,
  tooLargeReason,
} from "./range-follow-notices";
import {
  FollowReadError,
  LANDING_LAG_FAST_RETRIES,
  LANDING_LAG_RETRY_MS,
  jobs,
  stamp,
  update,
} from "./range-follow-state";
import {
  amountRefusalRaced,
  priceRaced,
  readFailed,
  rebalanceUnderWay,
  releaseUnsignedMove,
  tooLargeRefused,
  waitForVault,
} from "./range-follow-tick-helpers";
import type { TickContext } from "./range-follow-tick-context";

/** A failure of the evaluation: handled as what it is (a read to back off,
 * a price race, a standing refusal, the global pause, a failure toward the
 * pause). */
export async function tickFailed(ctx: TickContext, error: unknown) {
  const { id, job, trace, acting, building, manualRequest, moveKind } = ctx;
  const rule = ctx.rule;
  if (
    (error instanceof BelowFloorAlreadyShaped ||
      (error instanceof BelowFloorLeftoverRefused &&
        trace.belowFloorExit === true)) &&
    rule?.grid &&
    jobs.get(id) === job
  ) {
    const leftover = error instanceof BelowFloorLeftoverRefused;
    trace.outcome = leftover
      ? "below-floor-leftover"
      : "below-floor-already-shaped";
    trace.reason = error.message;
    const unsigned = building
      ? rule
      : ((await releaseUnsignedMove(rule, error.message)) ?? rule);
    job.errors = 0;
    job.priceRace = undefined;
    job.refusal = undefined;
    endTooLargeRun(job, unsigned);
    noteRefusal("range-follow", trace.outcome as string, {
      rule: unsigned.id,
      position: unsigned.position,
      pool: unsigned.pool,
      message: error.message,
      range: { minBin: unsigned.minBin, maxBin: unsigned.maxBin },
    });
    await update(unsigned, {
      belowFloorDone: { minBin: unsigned.minBin, at: stamp() },
      retryAfter: undefined,
      message: `${gridName(unsigned.grid)}: abaixo do piso, tudo em token. ${error.message} Espera o preço voltar à faixa.`,
    }).catch((error) => (logSwallowed("range-follow:tick#4", error), null));
    if (leftover)
      followNotice(
        unsigned,
        "follow-failed",
        "Auto Grid: redistribuição abaixo do piso não feita",
        [
          error.message,
          "A posição ficou como estava; tenta de novo só numa próxima saída pelo piso.",
        ],
        undefined,
        { level: "info", subject: `${unsigned.position}:floor-leftover` },
      );
    return;
  }
  trace.outcome = "error";
  trace.error = error;
  trace.errors = job.errors + 1;
  logDiscardedError("follow", error, {
    rule: id,
    position: rule?.position,
    step: String(trace.step),
  });
  await appendAudit({
    wallet: rule?.wallet || "",
    category: "automation",
    level: "warning",
    position: rule?.position,
    message: "Acompanhamento: falha ao reposicionar.",
    data: {
      error: error instanceof Error ? error.message : "Erro desconhecido",
      failures: job.errors + 1,
    },
  });
  if (!rule || jobs.get(id) !== job) return;
  let locked = false;
  try {
    assertVaultUnlocked(job.grant, rule.wallet);
  } catch {
    locked = true;
  }
  if (locked) {
    await waitForVault(id, job, rule);
    return;
  }
  // A token of the owner's transfer-hook allowlist whose audited profile
  // changed (a hook program set, another authority, an extension added,
  // paused): a standing condition, not a failure to retry. Nothing was
  // signed by this build; the rule PAUSES once (a pause detaches the job,
  // so nothing loops), the owner is told, and the owner's own "Rebalancear
  // agora" gets the same words. The position stays where it is and its
  // exits are untouched.
  const profile = hookProfileChanged(error);
  if (profile) {
    trace.outcome = "hook-profile-changed";
    trace.reason = profile.message;
    noteRefusal("range-follow", "hook-profile-changed", {
      rule: rule.id,
      position: rule.position,
      pool: rule.pool,
      message: profile.message,
      symbol: profile.symbol,
      reasons: profile.reasons,
    });
    // The owner's own request is told the reason before the pause detaches
    // the job (which would end it with the generic words).
    if (manualRequest) endRebalanceNow(job, manualRequest, profile.message);
    await pauseRangeFollower(rule.wallet, rule.position, profile.message);
    // What is still free (retirar, fechar, vender) is said by the message
    // itself, as the token's sale check decides.
    followStopNotice(rule, `pausado: perfil do ${profile.symbol} mudou`, [
      profile.message,
      "Nada foi movido nem enviado. Reavalie o token antes de retomar o acompanhamento.",
    ]);
    return;
  }
  // A move (or a grid's blocks) whose new range needs a bin array or the
  // bitmap extension that does not exist: the owner's rule never creates
  // one (its rent never comes back). The same on every build until someone
  // else creates it: a standing condition, never retried. Under the floor
  // that exit is handled without it; otherwise the rule PAUSES once with
  // one notice. Nothing was signed. (The owner's own "Rebalancear agora" is
  // told the reason by its branch below.)
  const binArray = newBinArrayRefusal(error);
  if (binArray && !manualRequest) {
    const unsigned = building
      ? rule
      : await releaseUnsignedMove(rule, binArray.message);
    if (unsigned && jobs.get(id) === job) {
      trace.outcome = "new-bin-array";
      trace.reason = binArray.message;
      noteRefusal("range-follow", "new-bin-array", {
        rule: unsigned.id,
        position: unsigned.position,
        pool: unsigned.pool,
        message: binArray.message,
      });
      job.errors = 0;
      job.priceRace = undefined;
      job.refusal = undefined;
      if (trace.belowFloorExit === true && unsigned.grid) {
        await update(unsigned, {
          belowFloorDone: { minBin: unsigned.minBin, at: stamp() },
          retryAfter: undefined,
          message: `${gridName(unsigned.grid)}: abaixo do piso, tudo em token. ${binArray.message} A redistribuição na mesma faixa não foi feita (nada enviado); espera o preço voltar à faixa.`,
        }).catch((error) => (logSwallowed("range-follow:tick#6", error), null));
        return;
      }
      await pauseRangeFollower(
        unsigned.wallet,
        unsigned.position,
        binArray.message,
      );
      followStopNotice(
        unsigned,
        "pausado: a faixa nova precisaria criar uma parte da pool",
        [
          binArray.message,
          "Nada foi movido nem enviado: a posição está como estava.",
          "Essa parte passa a existir quando outra pessoa a criar, em geral ao pôr liquidez ali. Retome pelo controle quando quiser: a trava confere de novo.",
        ],
      );
      return;
    }
    if (jobs.get(id) !== job) return;
  }
  const paused = error instanceof AutomationPausedError;
  // RPC reads (429, timeout, network down on wake) back off and recover on
  // their own; only build/send and logic failures count toward the pause.
  if (!acting && !paused && error instanceof FollowReadError) {
    if (
      error.landingLag &&
      (job.landingLags = (job.landingLags ?? 0) + 1) <= LANDING_LAG_FAST_RETRIES
    ) {
      job.retryAt = Date.now() + LANDING_LAG_RETRY_MS;
      job.fallbackMs = LANDING_LAG_RETRY_MS;
      trace.errors = job.errors;
      return;
    }
    readFailed(job, rule, error);
    return;
  }
  // The owner's "Rebalancear agora" that failed is told to him with its
  // reason (finally: rebalanceNowEndText), never taken for one of the
  // engine's own failures: no backoff, price race or streak of the
  // automatic rebalance grows with it, and nothing is retried behind his
  // back. A move built and never signed is released (the rule watches).
  if (manualRequest && !paused) {
    trace.errors = job.errors;
    if (
      building ||
      (await releaseUnsignedMove(
        rule,
        `O rebalanceamento pedido por você não saiu; nada foi assinado nem enviado. O ${gridName(rule.grid)} segue vigiando a posição.`,
      ))
    )
      trace.nothingSigned = true;
    return;
  }
  // The price outran the build and nothing was signed: built again by
  // itself, spaced, and never counted toward the pause below. The same
  // for an account not created yet and a wallet short of SOL (it may get
  // SOL back by itself). A move too large for one transaction is the same
  // size on every build: confirmed twice, quietly, and paused on the third
  // refusal with one notice saying what to do (tooLargeRefused). So is a
  // move with a bin under Meteora's minimum liquidity, unless part of the
  // rebalance is on chain: that one is finished by its own retries.
  const failure = paused ? undefined : classifyFollowFailure(error);
  const raced =
    !paused &&
    (priceMovedBeforeSigning(error) ||
      (await amountRefusalRaced(job, rule, error, moveKind, trace)));
  const retryKind: RetryKind | undefined = paused
    ? undefined
    : raced
      ? "price"
      : failure?.kind === "account-missing"
        ? "account"
        : failure?.kind === "sol-short"
          ? "sol"
          : failure?.kind !== "below-minimum" && transientRpcFailure(error)
            ? "rpc"
            : undefined;
  // Read again: a build that failed may have written the episode of its
  // blocks after the rule this look started with.
  const live =
    failure?.kind === "below-minimum"
      ? ((await get<RangeFollowRule>("range-follow", rule.id, rule.wallet)) ??
        rule)
      : rule;
  if (live !== rule && jobs.get(id) !== job) return;
  const standing =
    failure?.kind === "too-large"
      ? failure.cause
      : failure?.kind === "below-minimum" && !rebalanceUnderWay(live)
        ? "minimum"
        : undefined;
  if (standing) {
    const unsigned = building
      ? live
      : await releaseUnsignedMove(live, tooLargeReason(standing));
    const episode = unsigned?.grid?.episode;
    if (
      unsigned?.grid &&
      (trace.belowFloorExit === true ||
        (standing === "minimum" && episode?.reason === "below-floor"))
    ) {
      // The follower's own redistribution under the floor does not fit one
      // transaction (or a bin): this exit is handled without it (no retries,
      // and no pause for an extra the owner never asked for). Nothing was
      // sent.
      trace.outcome =
        standing === "minimum"
          ? "below-floor-below-minimum"
          : "below-floor-too-large";
      trace.reason = tooLargeReason(standing);
      job.errors = 0;
      job.priceRace = undefined;
      job.refusal = undefined;
      endTooLargeRun(job, unsigned);
      await update(unsigned, {
        belowFloorDone: { minBin: unsigned.minBin, at: stamp() },
        retryAfter: undefined,
        // Its blocks, none sent, are let go with it.
        ...(standing === "minimum" && episode
          ? { grid: { ...unsigned.grid, episode: undefined } }
          : {}),
        message: `${gridName(unsigned.grid)}: abaixo do piso, tudo em token. ${standing === "minimum" ? `A redistribuição na mesma faixa foi recusada, porque ${BELOW_MINIMUM}` : `A redistribuição na mesma faixa não cabe numa transação (${tooLargeLimit(standing)})`}: nada foi enviado; espera o preço voltar à faixa.`,
      }).catch((error) => (logSwallowed("range-follow:tick#5", error), null));
      return;
    }
    if (unsigned) {
      trace.outcome = standing === "minimum" ? "below-minimum" : "too-large";
      await tooLargeRefused(job, unsigned, standing, trace);
      return;
    }
    if (jobs.get(id) !== job) return;
  }
  if (retryKind) {
    const detail =
      retryKind === "sol"
        ? await solShortDetail(rule, failure as SolShort)
        : undefined;
    const unsigned = building
      ? rule
      : await releaseUnsignedMove(rule, retryText(retryKind, detail).message, {
          transient: true,
        });
    // Due by the time trigger, and the builder's own read found the
    // price back near the range: there is nothing to move, and nothing
    // is "racing". Said as it is; the next observation decides again.
    if (
      unsigned &&
      trace.trigger === "time" &&
      error instanceof PriceMovedDuringBuild &&
      error.belowTrigger
    ) {
      trace.outcome = "time-not-due";
      trace.errors = job.errors;
      await update(unsigned, {
        message: TIME_NOT_DUE_MESSAGE,
        deferredReason: undefined,
      }).catch((error) => (logSwallowed("range-follow:tick#3", error), null));
      return;
    }
    if (unsigned) {
      await priceRaced(job, unsigned, trace, retryKind, error, detail);
      return;
    }
    if (jobs.get(id) !== job) return;
  }
  if (paused) {
    await pauseRangeFollower(
      rule.wallet,
      rule.position,
      KILL_SWITCH_RULE_MESSAGE,
    );
    return;
  }
  const unsigned = building
    ? rule
    : await releaseUnsignedMove(rule, followFailureText(error));
  await retryFailure(
    job,
    unsigned ?? rule,
    followFailureText(error),
    undefined,
    // A build refused with nothing signed: the same refusal in a row is
    // a standing condition (follow-repeat.ts). So is a 6003 past its
    // races, refused before the signature of a stored move (released).
    building ||
      (!!unsigned &&
        (trace.amountRefusal as { standing?: boolean } | undefined)
          ?.standing === true)
      ? "build"
      : undefined,
  );
}
