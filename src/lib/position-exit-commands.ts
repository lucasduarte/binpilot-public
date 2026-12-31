import { isExitActive } from "./rule-state";
import { quoteOfPool } from "./quote";
import { RefusalError } from "./refusal";
import { levelsProblem } from "./exit-levels";
import { tokenIsInverted } from "./token-side";
import {
  assertNoUsdcExitArming,
  assertNoUsdcExitArmingFor,
  autoGridOf,
  noOtherRuleMessage,
} from "./auto-grid-guard";
import { dualNoOtherRule } from "./auto-grid-dual-guard";
import {
  exitTriggerConfigSchema,
  feeDecayRates,
  EXIT_DISABLED,
  EXIT_DISABLED_MID_EXIT,
  EXIT_HELD_BY_OWNER,
  EXIT_PAUSED_BY_OWNER,
  EXIT_PAUSED_FOR_MANUAL,
  EXIT_RESUMED,
  EXIT_RESUMED_BY_OWNER,
} from "./position-exit-policy";
import { parseStored } from "./stored-schema";
import {
  exitHeldByOwner,
  exitPauseKindOf,
  exitPausedByOwner,
  markExitHold,
} from "./exit-hold";
import { transientRpcFailure } from "./transient-failure";
import { logSwallowed } from "./diagnostic-log";
import {
  liveSignature,
  openingEndedPartial,
  operationNeverSigned,
} from "./operation-state";
import type {
  ExitTriggerConfig,
  Operation,
  Pool,
  PositionExitPauseKind,
  PositionExitRule,
} from "./types";
import {
  DOLLAR_REALIZABLE,
  INTERRUPTED_MESSAGE,
  exitKindLabels,
} from "./position-exit-texts";
import {
  active,
  finished,
  validFeeDecayBaseline,
  completedMessage,
} from "./position-exit-helpers";
import type { ExitService } from "./position-exit-context";

/** The owner's and the engine's commands on a TP/SL rule (position-exit.ts):
 * configure (and a change of the fee alone), arm at an opening, rearm after
 * an opening ended as partial, pause, disable, resume, and the pause for a
 * manual operation. */

const OBSERVED_FIELDS = [
  "lastCheckedAt",
  "lastPnlPercent",
  "lastPnlBasis",
  "lastReferencePercent",
  "exitCost",
  "peakPercent",
  "realizablePeakPercent",
  "realizablePeakCandidate",
  "realizableMinCost",
  "takeProfitHeld",
  "takeProfitHeldSince",
  "takeProfitHeldNotifiedAt",
  "pnlUnavailableSince",
  "pnlUnavailableNotifiedAt",
  "outOfRangeSince",
  "outOfRangeSide",
  "levelSince",
  "levelKind",
  "rangeObservedAt",
  "lastInRange",
  "poolDropSince",
  "poolDropSlot",
  "poolDropSeenAt",
  "realizableDropSince",
  "realizableDropSlot",
  "realizableDropSeenAt",
  "feeDecayBaseline",
  "feeDecayReading",
  "feeDecayStreak",
  "evaluationHeld",
  "positionUnseen",
  "message",
  "updatedAt",
] as const satisfies readonly (keyof PositionExitRule)[];
/** Two versions of a rule the monitor is watching that differ only in
 * what it observed. Everything else is the same, field by field: the
 * state, the limits, the exit and its operation, a pause and its
 * message, the archive of a closed position, a sale in doubt, the
 * follower pause, whatever the rule gains later. */
const onlyObserved = (a: PositionExitRule, b: PositionExitRule) => {
  if (a.state !== "watching" || b.state !== "watching") return false;
  const rest = (rule: PositionExitRule) => {
    const kept: Record<string, unknown> = { ...rule };
    for (const field of OBSERVED_FIELDS) delete kept[field];
    return kept;
  };
  // The same content whatever the order the fields were written in.
  const canonical = (value: unknown): string =>
    JSON.stringify(value, (_key, inner) =>
      inner && typeof inner === "object" && !Array.isArray(inner)
        ? Object.fromEntries(
            Object.entries(inner as Record<string, unknown>).sort(([x], [y]) =>
              x < y ? -1 : x > y ? 1 : 0,
            ),
          )
        : inner,
    );
  return canonical(rest(a)) === canonical(rest(b));
};
const EXIT_FIRING =
  "Uma saída já foi disparada. Conclua ou revise a operação existente antes de alterar o TP/SL.";

export function createExitCommands(service: ExitService) {
  const {
    d,
    jobs,
    stamp,
    idFor,
    zapChildren,
    update,
    detach,
    attach,
    readRule,
    readPosition,
  } = service;
  async function configure(
    wallet: string,
    grant: string,
    pool: string,
    position: string,
    input: ExitTriggerConfig,
    options: {
      /** The configuration the caller read and built on: refused unless
       * the stored rule still has exactly it, and the rule is on and not
       * exiting ("Aplicar às regras abertas" of the bot). A change of the
       * priority fee alone then keeps everything else of the rule as it is
       * (state, the time it started watching, peaks, the follower pause it
       * may give back, its job): only that number changes. */
      expected?: ExitTriggerConfig;
    } = {},
  ) {
    let config = exitTriggerConfigSchema.parse(input);
    d.ready?.();
    d.assert(grant, wallet);
    await d.allowed?.(wallet);
    // An Auto Grid never sells its token: no TP/SL on it.
    const grid = await autoGridOf(wallet, position);
    if (grid) throw new Error(noOtherRuleMessage(grid.grid));
    // Nor on an Auto Grid dual: its exits stay free, but no TP/SL beside it.
    const dualRefusal = await dualNoOtherRule(wallet, position);
    if (dualRefusal) throw new Error(dualRefusal);
    if (options.expected)
      return configureFee(wallet, position, config, options.expected);
    let before = await readRule(wallet, position);
    if (before?.pendingOperation) {
      const previous = await d.get<Operation>(
        "operation",
        before.pendingOperation,
        wallet,
      );
      if (!previous?.cancelledAt)
        throw new Error(
          "Uma saída já foi disparada. Conclua ou revise a operação existente antes de alterar o TP/SL.",
        );
      await service.settle(previous);
      for (const child of await zapChildren(wallet, previous.id))
        await service.settle(child);
    }
    const chain = await readPosition({ wallet, pool, position });
    if (!chain.position)
      throw new Error("Posição aberta não encontrada nesta carteira e pool.");
    d.assert(grant, wallet);
    // The dollar world arms a TP/SL only with the `sell` switch on (phase 3):
    // by the pool's mints.
    assertNoUsdcExitArming(chain.position.pool);
    // A level the price already reached would sell right away: the owner
    // typed a market cap on the wrong side of the price (or it moved).
    const levelRefusal = levelsProblem(config.levels, {
      activeId: chain.position.activeId,
      inverted: tokenIsInverted(chain.position.pool),
    });
    if (levelRefusal) throw new RefusalError("limit", levelRefusal);
    const dollar = quoteOfPool(chain.position.pool) === "USDC";
    if (dollar) {
      // The PnL of a dollar position is read in US$ (a SOL unit would never
      // evaluate), and the realizable PnL (a SOL-priced exit cost) is not
      // offered there: the reference price judges it.
      if (config.realizablePnl)
        throw new RefusalError("limit", DOLLAR_REALIZABLE);
      config = { ...config, unit: "usd" };
    }
    const { x, y } = chain.position.pool;
    // The fee-decay exit's entry baseline: the pool's fee pace now, when
    // the owner turns the option on (kept while it stays on). Unknown now:
    // the monitor's first reading with data records it.
    const baselineFor = async (before: PositionExitRule | null) => {
      if (!config.feeDecay) return undefined;
      const kept = before?.config.feeDecay
        ? validFeeDecayBaseline(before.feeDecayBaseline)
        : undefined;
      if (kept) return kept;
      let record: Pool | null | undefined;
      try {
        record = await d.poolRecord?.(pool);
      } catch (error) {
        logSwallowed("position-exit:configure.feeDecayBaseline", error);
      }
      const rate = feeDecayRates(record).ratePercent;
      return rate !== undefined && rate > 0
        ? { percent: rate, at: stamp() }
        : undefined;
    };
    let feeDecayBaseline = await baselineFor(before);
    const draft = (before: PositionExitRule | null): PositionExitRule => ({
      id: idFor(wallet, position),
      network: d.network,
      wallet,
      pool,
      position,
      config,
      state: "watching",
      // Only the dollar world writes it: SOL rules stay byte-identical.
      ...(dollar ? { quote: "USDC" as const } : {}),
      mintX: x.mint,
      mintY: y.mint,
      message: "Monitorando o PnL da posição para TP/SL.",
      createdAt: before?.createdAt || stamp(),
      updatedAt: stamp(),
      watchSince: stamp(),
      // Chain facts survive an edit; the trailing peak only while the
      // trailing parameters are unchanged.
      ...(before?.outOfRangeSince
        ? {
            outOfRangeSince: before.outOfRangeSince,
            outOfRangeSide: before.outOfRangeSide,
            rangeObservedAt: before.rangeObservedAt,
          }
        : {}),
      ...(before?.lastInRange !== undefined
        ? { lastInRange: before.lastInRange }
        : {}),
      ...(before?.peakPercent !== undefined &&
      JSON.stringify(before.config.trailing) === JSON.stringify(config.trailing)
        ? { peakPercent: before.peakPercent }
        : {}),
      ...(before?.realizablePeakPercent !== undefined &&
      before.config.realizablePnl &&
      config.realizablePnl &&
      JSON.stringify(before.config.trailing) === JSON.stringify(config.trailing)
        ? { realizablePeakPercent: before.realizablePeakPercent }
        : {}),
      // The count of readings in a row starts again with the edit.
      ...(feeDecayBaseline ? { feeDecayBaseline } : {}),
    });
    let rule = draft(before);
    const held = !!jobs.get(rule.id)?.followPause;
    let saved = false;
    // The monitor writes what each reading observed (the time, the PnL, the
    // trailing peak). One of those writes landing between the read above
    // and this one is not a change the owner has to look at: the edit is
    // made again over it. Anything else (an exit that fired, a pause,
    // another edit) is, and is refused as always.
    for (let attempt = 0; !saved; attempt++) {
      saved = before
        ? await d.replace("position-exit", rule.id, wallet, before, rule)
        : await d.create("position-exit", rule.id, wallet, rule);
      if (saved) break;
      const current = await readRule(wallet, position);
      if (attempt >= 3 || !before || !current || !onlyObserved(before, current))
        break;
      before = current;
      // The monitor may have recorded the baseline meanwhile.
      if (!feeDecayBaseline) feeDecayBaseline = await baselineFor(before);
      rule = draft(before);
    }
    if (!saved)
      throw new Error("O TP/SL mudou. Atualize a posição e tente novamente.");
    attach(rule, grant);
    // An edited rule is another rule: a follower pause the old one's
    // trigger still had to give back is not carried over (`rule` is built
    // without it), and the owner is told that the follower stayed paused.
    if (held || before?.followPause)
      await service.tellFollowKept(rule, "rule-edited");
    return rule;
  }
  /** configure() with an expected configuration (see there). Compare-and-
   * swap on the record as read; a write of the monitor in between (what a
   * reading observed) is not a change the caller has to look at: the same
   * change is made again over it, as configure does. */
  async function configureFee(
    wallet: string,
    position: string,
    config: ExitTriggerConfig,
    expected: ExitTriggerConfig,
  ) {
    const canonical = (value: unknown): string =>
      JSON.stringify(value, (_key, inner) =>
        inner && typeof inner === "object" && !Array.isArray(inner)
          ? Object.fromEntries(
              Object.entries(inner as Record<string, unknown>).sort(
                ([x], [y]) => (x < y ? -1 : x > y ? 1 : 0),
              ),
            )
          : inner,
      );
    const { priorityFeeLamports: _fee, ...rest } = config;
    // `config` was parsed, `expected` is the record as stored: compared in
    // the parsed form, or a stored value the schema rewrites (a fee-decay
    // of 1 reading counts as 2, a default left out) would read as a change
    // the owner did not make. The record itself is still compared as stored
    // below.
    const parsedExpected = exitTriggerConfigSchema.safeParse(expected);
    const { priorityFeeLamports: _was, ...expectedRest } =
      parsedExpected.success
        ? (parsedExpected.data as ExitTriggerConfig)
        : expected;
    void _fee;
    void _was;
    if (canonical(rest) !== canonical(expectedRest))
      throw new Error(
        "Só a taxa de prioridade muda por aqui. Edite o TP/SL pela tela dele.",
      );
    let before = await readRule(wallet, position);
    for (let attempt = 0; ; attempt++) {
      if (!before || before.endedAt || !isExitActive(before))
        throw new Error("O TP/SL desta posição não está ligado.");
      if (
        before.state === "exiting" ||
        before.pendingOperation ||
        before.trigger
      )
        throw new Error(EXIT_FIRING);
      if (canonical(before.config) !== canonical(expected))
        throw new Error("O TP/SL mudou. Atualize a posição e tente novamente.");
      // A trigger its monitor is turning into an exit right now (built,
      // being confirmed, not committed yet), or a protective one that has
      // not become an exit: the exit's own write must win. Checked right
      // before the write.
      const job = jobs.get(before.id);
      if (job?.triggering || job?.pendingTrigger) throw new Error(EXIT_FIRING);
      const rule: PositionExitRule = {
        ...before,
        config,
        updatedAt: stamp(),
      };
      if (await d.replace("position-exit", rule.id, wallet, before, rule))
        return rule;
      const current = await readRule(wallet, position);
      if (attempt >= 3 || !current || !onlyObserved(before, current))
        throw new Error("O TP/SL mudou. Atualize a posição e tente novamente.");
      before = current;
    }
  }
  async function arm(op: Operation, grant: string) {
    if (
      op.input.action !== "open" ||
      !op.input.exitTrigger ||
      !op.input.position ||
      !op.input.pool
    )
      return;
    if (op.network !== d.network || op.cancelledAt)
      throw new Error("Abertura incompatível com o TP/SL.");
    d.ready?.();
    d.assert(grant, op.wallet);
    // The dollar world never arms a TP/SL at the opening: an opening marked
    // as dollars, or whose pool mints say so, arms nothing (its TP/SL is
    // armed later, on the position, with the `sell` switch on).
    assertNoUsdcExitArmingFor(op);
    await d.allowed?.(op.wallet);
    // The opening's stored plan, not a request: a key a newer version wrote
    // (before a rollback) is left out and logged, so the TP/SL still arms;
    // a known field with a bad value still refuses it.
    const stored = parseStored(
      exitTriggerConfigSchema,
      op.input.exitTrigger,
      "TP/SL da abertura",
    ).result;
    if (!stored.success) throw stored.error;
    const rule: PositionExitRule = {
      id: idFor(op.wallet, op.input.position),
      wallet: op.wallet,
      network: op.network,
      position: op.input.position,
      pool: op.input.pool,
      config: stored.data,
      state: "arming",
      openingOperation: op.id,
      createdAt: stamp(),
      updatedAt: stamp(),
      message: "TP/SL aguardando confirmação de todo o depósito inicial.",
    };
    if (await d.create("position-exit", rule.id, rule.wallet, rule))
      attach(rule, grant);
    return (await readRule(rule.wallet, rule.position)) || rule;
  }
  /** The opening this rule was armed with was ended as partial (cancelled
   * after part of it confirmed): the rule that paused with it goes back to
   * arming, and its job, attached by the services cycle, watches the
   * position as it landed. Only the exact pause the interrupted opening
   * wrote: a pause by the owner or by the global pause is left alone. */
  async function rearmAfterEndedOpening(op: Operation) {
    if (
      op.input.action !== "open" ||
      !op.input.exitTrigger ||
      !op.input.position ||
      !op.cancelledAt ||
      op.network !== d.network ||
      // Something landed, or still can: the job decides once it settles.
      !(openingEndedPartial(op) || op.steps.some(liveSignature))
    )
      return false;
    const rule = await readRule(op.wallet, op.input.position);
    if (
      !rule ||
      rule.endedAt ||
      rule.state !== "paused" ||
      rule.message !== INTERRUPTED_MESSAGE ||
      rule.openingOperation !== op.id ||
      rule.pendingOperation
    )
      return false;
    return !!(await update(rule, {
      state: "arming",
      message:
        "Abertura encerrada como parcial. Conferindo a posição para ligar o TP/SL.",
    }));
  }
  /** `kind`: whose pause it is (PositionExitPauseKind); by default the
   * owner's by its message, otherwise one to review. */
  async function pause(
    wallet: string,
    position: string,
    message = EXIT_PAUSED_BY_OWNER,
    kind: PositionExitPauseKind = exitPauseKindOf(message),
  ) {
    const id = idFor(wallet, position);
    const held = !!jobs.get(id)?.followPause;
    detach(id);
    for (let attempt = 0; attempt < 8; attempt++) {
      const rule = await readRule(wallet, position);
      if (!rule || rule.state === "completed" || rule.state === "disabled")
        return rule;
      // Already this pause: no write, so a recorded manual pause still
      // matches exactly when its operation settles (manual-automation-pause).
      if (
        rule.state === "paused" &&
        rule.message === message &&
        !rule.pendingOperation
      )
        return rule;
      const paused = await update(rule, {
        state: "paused",
        pauseKind: kind,
        message,
      });
      if (!paused) continue;
      // A follower the trigger had paused, with no exit of it: the pause of
      // the rule ends the right to give it back (`update` dropped the
      // record). An automation that moves funds never comes back by itself
      // after a pause: the owner is told that it stayed paused.
      if ((held || rule.followPause) && !paused.pendingOperation)
        await service.tellFollowKept(paused, "rule-paused");
      if (paused.pendingOperation) {
        // Whose pause this is goes on the operation: the rule does not
        // outlive its sale (exit-hold.ts).
        const owner = kind === "owner";
        try {
          await d.stop(paused.pendingOperation, wallet);
        } finally {
          await markExitHold(
            d,
            paused.pendingOperation,
            wallet,
            { owner, reason: message },
            { byOwner: owner, now: d.now() },
          );
        }
      }
      return paused;
    }
    throw new Error(
      "O TP/SL mudou enquanto era pausado. Atualize e tente novamente.",
    );
  }
  /** `onlyIdle` (the bot's ↩ Desfazer): never stop an exit that already
   * fired; the switch is one compare-and-swap from a rule without one. */
  async function disable(
    wallet: string,
    position: string,
    options: { onlyIdle?: boolean } = {},
  ) {
    if (options.onlyIdle)
      for (let attempt = 0; attempt < 8; attempt++) {
        const rule = await readRule(wallet, position);
        if (!rule || rule.state === "completed" || rule.state === "disabled")
          return rule;
        if (rule.state === "exiting" || rule.pendingOperation)
          throw new Error(
            `${rule.trigger ? exitKindLabels[rule.trigger.kind] : "TP/SL"} já disparou. A saída continua.`,
          );
        const disabled = await update(rule, {
          state: "disabled",
          message: EXIT_DISABLED,
        });
        if (disabled) {
          const held = !!jobs.get(rule.id)?.followPause;
          detach(rule.id);
          if (held || rule.followPause)
            await service.tellFollowKept(disabled, "rule-paused");
          return disabled;
        }
      }
    if (options.onlyIdle)
      throw new Error("O TP/SL mudou. Atualize antes de desativar.");
    await pause(wallet, position);
    for (let attempt = 0; attempt < 8; attempt++) {
      const rule = await readRule(wallet, position);
      if (!rule || rule.state === "completed" || rule.state === "disabled")
        return rule;
      const disabled = await update(rule, {
        state: "disabled",
        message: EXIT_DISABLED_MID_EXIT,
      });
      if (disabled) {
        // Switched off in the middle of its exit: the rest of that sale is
        // the owner's to resume, for as long as it exists.
        if (disabled.pendingOperation)
          await markExitHold(
            d,
            disabled.pendingOperation,
            wallet,
            { owner: true, reason: EXIT_DISABLED_MID_EXIT },
            { byOwner: true, now: d.now() },
          );
        return disabled;
      }
    }
    throw new Error("O TP/SL mudou. Atualize antes de desativar.");
  }
  /** `automatic` (the automatic resume of a paused Zap Out): never against
   * a pause of the owner's, checked here on the very records it resumes. */
  async function resume(
    wallet: string,
    position: string,
    grant: string,
    options: { automatic?: boolean } = {},
  ) {
    d.ready?.();
    d.assert(grant, wallet);
    await d.allowed?.(wallet);
    let rule = await readRule(wallet, position);
    if (!rule || rule.state === "completed")
      throw new Error("TP/SL não está disponível para retomada.");
    if (rule.endedAt)
      throw new Error("A posição foi encerrada. Este TP/SL foi arquivado.");
    if (
      options.automatic &&
      (rule.state === "disabled" || exitPausedByOwner(rule))
    )
      throw new Error(EXIT_HELD_BY_OWNER);
    const existingJob = jobs.get(rule.id);
    if (
      existingJob &&
      active(rule) &&
      (rule.state !== "exiting" || existingJob.busy)
    )
      return rule;
    // Cancelled before any signature (a later manual plan replaced it):
    // nothing left the position, so the rule watches again from scratch.
    let unlinked: Partial<PositionExitRule> = {};
    if (rule.pendingOperation) {
      let op = await d.get<Operation>(
        "operation",
        rule.pendingOperation,
        wallet,
      );
      if (!op)
        throw new Error(
          "Registro da saída ausente. Confira o histórico; não será criada outra retirada.",
        );
      if (existingJob && rule.state === "exiting" && d.recoveryActive(op.id))
        return rule;
      if (options.automatic && exitHeldByOwner(op))
        throw new Error(EXIT_HELD_BY_OWNER);
      op = await d.reconcile(op);
      if (finished(op, d.recoveryActive) && (await d.completed(op))) {
        const done = await update(rule, {
          state: "completed",
          completionNoticePending: true,
          message: completedMessage(op),
        });
        if (done) service.completedNotice(done, op);
        return done;
      }
      if (op.cancelledAt && operationNeverSigned(op))
        unlinked = { pendingOperation: undefined, trigger: undefined };
      else {
        if (op.cancelledAt)
          throw new Error(
            "A saída foi cancelada. Confira a posição e os tokens restantes no histórico.",
          );
        const changed = await update(rule, {
          state: "exiting",
          message: "Retomando somente a saída já vinculada ao TP/SL.",
        });
        if (!changed)
          throw new Error("O TP/SL mudou. Atualize e tente novamente.");
        rule = changed;
        attach(rule, grant);
        try {
          d.assert(grant, wallet);
          // The owner resumed it (or the automatic resume, which got here
          // only without a hold of his): his earlier pause is over.
          await markExitHold(
            d,
            op.id,
            wallet,
            {
              owner: false,
              reason: options.automatic ? EXIT_RESUMED : EXIT_RESUMED_BY_OWNER,
            },
            { byOwner: !options.automatic, now: d.now() },
          );
          await d.execute(op, grant);
        } catch (error) {
          // What was just resumed is not stopped by the provider failing,
          // nor by a refusal of the price before anything was signed: the
          // job takes it from there, as in an evaluation.
          const job = jobs.get(rule.id);
          const message =
            error instanceof Error
              ? error.message
              : "Saída pausada para revisão.";
          if (job && transientRpcFailure(error)) {
            await service.retryExit(rule, job, error, message, {});
            return (await readRule(wallet, position)) ?? rule;
          }
          if (job && (await service.rebuildRefusedExit(rule, job, error, {})))
            return (await readRule(wallet, position)) ?? rule;
          if (
            job &&
            (await service.rebuildStaleQuoteExit(rule, job, error, {}))
          )
            return (await readRule(wallet, position)) ?? rule;
          await pause(wallet, position, message);
          throw error;
        }
        return rule;
      }
    }
    const state = rule.openingOperation ? "arming" : "watching";
    if (!rule.openingOperation && !(await readPosition(rule)).position)
      throw new Error("A posição não está mais aberta. Confira o histórico.");
    d.assert(grant, wallet);
    const changed = await update(rule, {
      ...unlinked,
      state,
      message:
        state === "arming"
          ? "Aguardando confirmação do depósito inicial."
          : "Monitorando o PnL da posição para TP/SL.",
    });
    if (!changed) throw new Error("O TP/SL mudou. Atualize e tente novamente.");
    attach(changed, grant);
    return changed;
  }
  async function pauseForManual(wallet: string, position: string) {
    const before = await readRule(wallet, position);
    if (!before) return;
    // Proven before anything is paused or cancelled: an exit whose
    // withdrawal (or sale) may still land is left running, never cancelled
    // under it (nothing would sell what it withdrew).
    const pending = before.pendingOperation
      ? await d.get<Operation>("operation", before.pendingOperation, wallet)
      : null;
    if (pending && !finished(pending, d.recoveryActive) && !pending.cancelledAt)
      await service.settleExit(wallet, pending);
    const rule = await pause(wallet, position, EXIT_PAUSED_FOR_MANUAL);
    if (!rule?.pendingOperation) return;
    let op = await d.get<Operation>("operation", rule.pendingOperation, wallet);
    if (!op)
      throw new Error(
        "Registro da saída ausente. Confira o histórico antes de alterar a posição.",
      );
    if (!finished(op, d.recoveryActive) && !op.cancelledAt) {
      // Proven again on the record as it is once its recovery stopped (the
      // proof is not repeated for a record that did not change): a renewal
      // signed in between is never cancelled under a live signature.
      await service.settleExit(wallet, op);
      op = await d.cancel(op.id, wallet);
    }
    await service.settleExit(wallet, op);
  }
  return {
    configure,
    arm,
    rearmAfterEndedOpening,
    pause,
    disable,
    resume,
    pauseForManual,
  };
}
