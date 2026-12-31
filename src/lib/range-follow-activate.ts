import { countOf } from "./plural";
import {
  gridSolSide,
  realRange,
  viewBin,
  viewPair,
  viewPositionBins,
  viewRange,
  viewSnapshot,
} from "./grid-mirror";
import { RefusalError } from "./refusal";
import {
  QUOTE_DECIMALS,
  QUOTE_NAME,
  operationQuote,
  quoteOfPool,
  ruleQuote,
  type Quote,
} from "./quote";
import {
  assertOperationQuote,
  autoGridRefusal,
  keepActivationToken,
  releaseActivationToken,
} from "./auto-grid-guard";
import {
  ACTIVATION_CHANGED,
  ACTIVATION_DUAL,
  ACTIVATION_EMPTY,
  ACTIVATION_FEES_ABOVE,
  ACTIVATION_FEES_IN_RANGE,
  ACTIVATION_TP_LADDER,
  ACTIVATION_EDGE_FLIP,
  ACTIVATION_FOLLOWER_MOVING,
  ACTIVATION_GRID_LIVE,
  ACTIVATION_HOOK,
  ACTIVATION_OUTCOME_CHANGED,
  ACTIVATION_PENDING,
  ACTIVATION_PLANNED,
  ACTIVATION_RANGE_CHANGED,
  ACTIVATION_RESHAPE_EPISODE,
  ACTIVATION_REWARDS,
  ACTIVATION_STALE,
  ACTIVATION_STOPPING,
  ACTIVATION_TPSL,
  ACTIVATION_USDC_STRATEGY,
  autoGridActivationBaseline,
  autoGridActivationChoiceProblem,
  autoGridActivationDefaults,
  autoGridActivationFirstMove,
  autoGridActivationLines,
  autoGridActivationSettings,
  autoGridActivationEmptyAbove,
  autoGridActivationSide,
  autoGridActivationWorld,
  AUTO_GRID_ACTIVATION_PREVIEW_MAX_AGE_MS,
  type AutoGridActivationChoice,
  type AutoGridActivationExpected,
  type AutoGridActivationFacts,
  type AutoGridActivationPreview,
} from "./auto-grid-activation";
import { feesInRangeOn } from "./fees-in-range";
import {
  TP_LADDER_FOLLOW_REFUSED as FOLLOW_TP_LADDER,
  tpLadderOn,
} from "./tp-ladder";
import { EDGE_FLIP_FOLLOW_REFUSED, edgeFlipOn } from "./edge-flip";
import { assertUsdcWorldEnabled, usdcWorldState } from "./usdc-flag";
import { DUAL_OWNS_RANGE, dualRuleOf } from "./auto-grid-dual-guard";
import { withRpcMonitorPriority } from "./rpc-scheduler";
import { appendAudit } from "./store";
import { create, get, list, put, replace } from "./store";
import {
  assertPoolTokensSupported,
  readOwnedPositionAccounts,
  rpc,
  network,
} from "./meteora";
import { assertVaultUnlocked } from "./server-wallet";
import { reconcile } from "./execution";
import { cancelOperation } from "./operation-recovery";
import {
  followArmingMode,
  followExitAmountY,
  followSnapshot,
} from "./follow-rebalance";
import {
  followExpanderWidthError,
  followBuildBin,
  followMoveBin,
  followOutMinutes,
  followThresholdPercent,
  followTraceFields,
  holdsTokenX,
} from "./range-follow-policy";
import { headroomPercent, ruleHeadroom } from "./headroom";
import { hasTransferFeeSetting } from "./token-transfer-tax";
import { reshapeEpisodeOpen } from "./reshape-episode-view";
import {
  autoGridActivationWidthProblem,
  autoGridStrategy,
  autoGridTriggerChoices,
  autoGridWidthOfRange,
  autoGridBlocksMark,
  autoGridWide,
  gridName,
  initialGridState,
  type AutoGridState,
} from "./auto-grid-policy";
import { autoGridActivationSchema } from "./validation";
import {
  defaultFollowLimits,
  AUTO_GRID_FOLLOW_LIMITS,
  assertLimitsMatchQuote,
  followLimitsSchema,
  sameFollowExpander,
  storedFollowLimits,
} from "./range-follow-budget";
import Decimal from "decimal.js";
import { estimatedTipLamports } from "./transaction-delivery";
import {
  AutomationPausedError,
  KILL_SWITCH_RULE_MESSAGE,
  assertAutomationAllowed,
} from "./automation-safety";
import { notify } from "./notify";
import { logSwallowed } from "./diagnostic-log";
import { liveSignature, openingEndedPartial } from "./operation-state";
import { followQuoteRefusal, followStopEvent } from "./range-follow-access";
import { holdOpeningNotice } from "./opening-aftermath";
import {
  DEFAULT_FOLLOW_TRIGGER,
  defaultEnableGap,
  followTriggerSchema,
  percentText,
} from "./range-follow-trigger";
import type {
  FeesAboveRule,
  FollowLimits,
  FollowTrigger,
  Operation,
  PositionExitRule,
  RangeFollowRule,
  Strategy,
} from "./types";
import { costPrice, gridPaid, gridStarted } from "./range-follow-book";
import { SOL_USD_MISSING_LANDED, SOL_USD_RETRY_MS } from "./range-follow-fees";
import {
  attach,
  detach,
  pauseRangeFollower,
  readPosition,
  settlePending,
} from "./range-follow";
import {
  ENDED_OPENING_MESSAGE,
  FARMING_MESSAGE,
  HOLE_WATCHING_MESSAGE,
  INTERRUPTED_MESSAGE,
  QUIET_BAND,
  followNotice,
  gridWatchingMessage,
  watchingMessage,
} from "./range-follow-notices";
import {
  type FollowRead,
  FollowReadError,
  type Job,
  active,
  idFor,
  jobs,
  reading,
  stamp,
  update,
} from "./range-follow-state";

/** Geometry and baseline of a rule armed on the position as it is now.
 * Above the range: the SOL on chain and the distance to the price. With the
 * price in the range the rule starts farming: nothing moves until the price
 * exits above with SOL only, and the baseline is the SOL the liquidity
 * becomes there, so a change made outside the follower meanwhile still
 * pauses it at the exit. `gap` is the distance to the price the rule keeps
 * after a move: the one chosen or reviewed (enableRangeFollower, an opening
 * ended as partial); without it, the one the position shows above the
 * range, and one bin with the price in it. */
function armedBaseline(
  chain: FollowRead,
  gap?: number,
  /** The world of the rule being armed (default SOL, as always). */
  quote: Quote = "SOL",
) {
  const s = chain.snapshot;
  const farming = followArmingMode(s, chain.tokenY.mint, quote) === "in-range";
  const kept = gap !== undefined && Number.isSafeInteger(gap) && gap >= 1;
  return {
    width: s.maxBin - s.minBin + 1,
    gap: kept ? gap : farming ? 1 : s.activeId - s.maxBin,
    anchor: s.activeId,
    minBin: s.minBin,
    maxBin: s.maxBin,
    amountY: farming ? chain.exitAmountY() : s.amountY,
    inRangeSince: farming ? stamp() : undefined,
    // A clock of the rule this replaces is not this baseline's.
    outMs: undefined,
    outSeenAt: undefined,
    outBackSince: undefined,
  };
}
/** The message of a rule just armed on `baseline` (armedBaseline). */
const armedMessage = (
  rule: Parameters<typeof watchingMessage>[0] & { inRangeSince?: string },
  binStep: number,
) => (rule.inRangeSince ? FARMING_MESSAGE : watchingMessage(rule, binStep));
export async function enableRangeFollower(
  wallet: string,
  grant: string,
  pool: string,
  position: string,
  strategy: Strategy,
  priorityFeeLamports: number,
  limits: FollowLimits = defaultFollowLimits,
  /** When it moves and the distance it keeps. Absent fields: what the rule
   * this position already had was set to (turning it on again does not
   * undo a choice), else 5% and no time trigger; the distance is the one
   * of defaultEnableGap (never the one the price happens to have from the
   * range right now). */
  trigger: FollowTrigger = {},
) {
  trigger = followTriggerSchema.parse(trigger);
  assertVaultUnlocked(grant, wallet);
  await assertAutomationAllowed(wallet);
  const id = idFor(wallet, position);
  const before = await get<RangeFollowRule>("range-follow", id, wallet);
  // Retomar (the card, Serviços, the bot) hands back the stored limits as
  // they are. Their expander maximum, saved before the compute bound, is
  // taken at the bound and told, never refused; and it is not judged
  // against the range's width (an expander that already reached its
  // maximum does there what its owner chose). A maximum typed now is.
  const resubmitted = sameFollowExpander(limits, before?.limits);
  const stored = resubmitted ? storedFollowLimits(limits) : { limits };
  limits = followLimitsSchema.parse(stored.limits);
  if (before && jobs.has(id) && active(before))
    throw new Error("Essa posição já está sendo acompanhada.");
  // A plain follower would replace the Auto Grid of this position (one rule
  // per position): ending the grid is the owner's own step.
  if (before?.grid && !before.endedAt)
    throw new Error(
      `Posição em ${gridName(before.grid)}: o acompanhamento simples não vale para ela. Retome o ${gridName(before.grid)} pelo controle dele.`,
    );
  // The same for the Auto Grid dual: its range is its own (one mover per
  // position), ending it is the owner's step.
  if (await dualRuleOf(wallet, position)) throw new Error(DUAL_OWNS_RANGE);
  // The TP em escada withdraws part of the liquidity, which a follower
  // moves by itself: one or the other (tp-ladder.ts).
  if (
    (await list<FeesAboveRule>("fees-above", wallet)).some(
      (r) =>
        r.position === position &&
        r.network === network &&
        !r.endedAt &&
        tpLadderOn(r),
    )
  )
    throw new Error(FOLLOW_TP_LADDER);
  // The troca de forma na borda reshapes the range a follower moves: one or
  // the other (edge-flip.ts).
  if (
    (await list<FeesAboveRule>("fees-above", wallet)).some(
      (r) =>
        r.position === position &&
        r.network === network &&
        !r.endedAt &&
        edgeFlipOn(r),
    )
  )
    throw new Error(EDGE_FLIP_FOLLOW_REFUSED);
  if (before) await settlePending(before);
  if (before?.pendingOperation) {
    const previous = await get<Operation>(
      "operation",
      before.pendingOperation,
      wallet,
    );
    if (previous && previous.status !== "completed" && !previous.cancelledAt)
      await cancelOperation(previous.id, wallet);
  }
  const chain = await readPosition({ pool, position, wallet }, true, false);
  if (
    quoteOfPool({ mintX: chain.tokenX.mint, mintY: chain.tokenY.mint }) ===
    "USDC"
  )
    throw new RefusalError(
      "limit",
      "O acompanhamento comum da faixa não vale para pools em dólar (USDC). Nas pools em dólar só valem abrir Auto Grid e sacar ou fechar a posição.",
    );
  // Throws unless the position can be followed: SOL only below the price,
  // or the price in the range (it then starts farming).
  // The distance to keep is the caller's choice. Without one: in the range
  // the position cannot tell it, and the one a previous follower had is
  // never taken (one bin, as an opening); above the range, the one the
  // previous rule kept, else one bin (defaultEnableGap).
  const farming =
    followArmingMode(chain.snapshot, chain.tokenY.mint) === "in-range";
  const baseline = armedBaseline(
    chain,
    trigger.gap ?? defaultEnableGap(before, farming),
  );
  // The expander's maximum against the range as it is now: one not above
  // its width would never widen it (or pause at the first move).
  const expanderWidth = resubmitted
    ? undefined
    : followExpanderWidthError(limits, baseline.width);
  if (expanderWidth) throw new Error(expanderWidth);
  // Do not follow a partially deposited opening, or race a manual operation.
  const unfinished = (await list<Operation>("operation", wallet)).some(
    (op) =>
      op.input.position === position &&
      !op.cancelledAt &&
      op.status !== "completed" &&
      op.steps.some((s) => s.signature || s.submittedAt),
  );
  if (unfinished)
    throw new RefusalError(
      "pending",
      "Conclua ou cancele a operação pendente desta posição antes de acompanhar.",
    );
  const rule: RangeFollowRule = {
    id,
    network,
    wallet,
    pool,
    position,
    strategy,
    state: "watching",
    thresholdPercent:
      trigger.thresholdPercent ??
      (before
        ? followThresholdPercent(before)
        : DEFAULT_FOLLOW_TRIGGER.thresholdPercent),
    ...((trigger.outMinutes ?? (before ? followOutMinutes(before) : 0))
      ? {
          outMinutes:
            trigger.outMinutes ?? (before ? followOutMinutes(before) : 0),
        }
      : {}),
    ...baseline,
    message: "",
    priorityFeeLamports,
    moves: before?.moves || 0,
    movesAtActivation: before?.moves || 0,
    limits,
    limitExpiresAt: new Date(
      Date.now() + limits.durationMinutes * 60000,
    ).toISOString(),
    budgetReservations: before?.budgetReservations,
    mintX: chain.tokenX.mint,
    mintY: chain.tokenY.mint,
    updatedAt: stamp(),
  };
  rule.message = armedMessage(rule, chain.snapshot.binStep);
  assertVaultUnlocked(grant, wallet);
  if (before) {
    if (!(await replace("range-follow", id, wallet, before, rule)))
      throw new Error("O acompanhamento mudou. Atualize antes de retomar.");
  } else {
    // Reserve the process-local slot before the first asynchronous persistence.
    if (jobs.has(id)) throw new Error("Acompanhamento já solicitado.");
    attach(rule, grant);
    try {
      await put("range-follow", id, wallet, rule);
    } catch (e) {
      detach(id);
      throw e;
    }
  }
  attach(rule, grant);
  if (stored.note)
    followNotice(
      rule,
      "follow-failed",
      "Acompanhamento: largura máxima do modo expander ajustada",
      [
        stored.note,
        "O acompanhamento foi ligado com ela. Para outra, mude nos limites e retome.",
      ],
      undefined,
      { level: "info", subject: `${rule.position}:expander-bound` },
    );
  return rule;
}
/** The engine is stopping (server-services.ts): nothing new is started. */
const servicesStopping = () =>
  !!(globalThis as unknown as { binpilotServicesStopping?: boolean })
    .binpilotServicesStopping;
/** A position as "Ativar Auto Grid" reads it: the follower's own read
 * (readPosition), found in whichever pool it is, with the pool's mints as
 * read (their token checks). */
type ActivationRead = {
  pool: string;
  mints: Parameters<typeof assertPoolTokensSupported>[1];
  /** The chain in the grid's view: mirrored in a SOL-TOKEN pool
   * (grid-mirror.ts), the token as X and SOL as Y. */
  chain: FollowRead;
  /** "x" in a SOL-TOKEN pool: the rule is born mirrored. */
  solSide?: "x";
};
async function readForActivation(
  wallet: string,
  position: string,
): Promise<ActivationRead> {
  const read = await reading(() =>
    readOwnedPositionAccounts(wallet, [position], { immediate: true }),
  );
  if (read.foreign.includes(position))
    throw new Error("A posição não pertence ao cofre.");
  for (const [pool, group] of read.groups) {
    const found = group.lbPairPositionsData.find(
      (p) => p.publicKey.toBase58() === position,
    );
    if (!found) continue;
    const realX = {
      mint: group.tokenX.publicKey.toBase58(),
      decimals: group.tokenX.mint.decimals,
    };
    const realY = {
      mint: group.tokenY.publicKey.toBase58(),
      decimals: group.tokenY.mint.decimals,
    };
    // A SOL-TOKEN pool: the grid would live in the mirrored view.
    const side = {
      solSide: gridSolSide({ mintX: realX.mint, mintY: realY.mint }),
    };
    const [tokenX, tokenY] = viewPair(side, realX, realY);
    return {
      pool,
      mints: group,
      ...(side.solSide ? { solSide: side.solSide } : {}),
      chain: {
        slot: read.slot,
        snapshot: viewSnapshot(
          side,
          followSnapshot(
            found.positionData,
            group.lbPair.activeId,
            group.lbPair.binStep,
          ),
        ),
        exitAmountY: () =>
          followExitAmountY(
            viewPositionBins(side, found.positionData),
            group.lbPair.binStep,
          ),
        tokenX,
        tokenY,
      },
    };
  }
  if (read.missing.includes(position))
    throw new RefusalError(
      "limit",
      "A posição não está aberta nesta carteira. Nada foi ativado.",
    );
  throw new FollowReadError(
    new Error(`Position account ${position} not found`),
  );
}
/** Why "Ativar Auto Grid" refuses this position now (throws the first
 * refusal, pt-BR), or the world and the settings it would run with. The
 * same checks for the preview (which tells the refusal) and the activation:
 * the engine stopping, the vault (when a grant is given) and the global
 * pause; another Auto Grid or a dual on the position; the world and its
 * switches (assertRuleWorld's, as an opening's); the token checks of an
 * opening (supported mints, no transfer-hook risk without the opening's
 * acknowledgement); the range's width (autoGridActivationWidthProblem) and
 * the choice (the opening's checks); liquidity and farm rewards; a TP/SL or a
 * fee rule an Auto Grid does not allow (assertAutoGridAllows and the rules
 * that refuse a grid); an unfinished operation or a follower moving. */
async function activationChecks(
  wallet: string,
  position: string,
  read: ActivationRead,
  before: RangeFollowRule | null,
  choice: AutoGridActivationChoice,
  grant: string | undefined,
) {
  if (servicesStopping()) throw new RefusalError("limit", ACTIVATION_STOPPING);
  if (grant !== undefined) assertVaultUnlocked(grant, wallet);
  await assertAutomationAllowed(wallet);
  if (before?.grid && !before.endedAt)
    throw new RefusalError("limit", ACTIVATION_GRID_LIVE);
  if (await dualRuleOf(wallet, position))
    throw new RefusalError("limit", ACTIVATION_DUAL);
  const { chain } = read;
  const s = chain.snapshot;
  const world = autoGridActivationWorld({
    mintX: chain.tokenX.mint,
    mintY: chain.tokenY.mint,
  });
  if ("refusal" in world) throw new RefusalError("limit", world.refusal);
  const quote = world.quote;
  if (quote === "USDC") {
    assertUsdcWorldEnabled("grid");
    if (!usdcWorldState().strategies.includes("autogrid"))
      throw new RefusalError("limit", ACTIVATION_USDC_STRATEGY);
    if (chain.tokenY.decimals !== QUOTE_DECIMALS.USDC)
      throw new RefusalError(
        "limit",
        "A pool em dólar (USDC) não tem 6 casas decimais no ativo de cotação. Nada foi ativado.",
      );
  }
  const worldRefusal = followQuoteRefusal({
    ...(quote === "USDC" ? { quote } : {}),
    mintX: chain.tokenX.mint,
    mintY: chain.tokenY.mint,
    grid: {} as AutoGridState,
  });
  if (worldRefusal) throw new RefusalError("limit", worldRefusal.reason);
  let supported: Awaited<ReturnType<typeof assertPoolTokensSupported>>;
  try {
    supported = await assertPoolTokensSupported(rpc(), read.mints);
  } catch (error) {
    throw new RefusalError(
      "limit",
      error instanceof Error ? error.message : String(error),
    );
  }
  if (supported.hookRiskMints.length)
    throw new RefusalError("limit", ACTIVATION_HOOK);
  const bins = s.maxBin - s.minBin + 1;
  const width = autoGridActivationWidthProblem(bins, s.binStep);
  if (width) throw new RefusalError("limit", width);
  // A range rebalanced in blocks hands liquidity to the wallet and takes it
  // back: a token with a transfer tax would pay it twice every rebalance.
  if (
    autoGridWide(bins) &&
    [read.mints.tokenX.mint, read.mints.tokenY.mint].some(hasTransferFeeSetting)
  )
    throw new RefusalError(
      "limit",
      `Um dos tokens desta pool cobra taxa de transferência: com ${bins} bins o Auto Grid rebalanceia em blocos e pagaria essa taxa duas vezes a cada rebalanceamento. Nada foi ativado.`,
    );
  const widthPercent = autoGridWidthOfRange(bins, s.binStep)!;
  const problem = autoGridActivationChoiceProblem(
    choice,
    widthPercent,
    s.binStep,
  );
  if (problem) throw new RefusalError("limit", problem);
  if (!holdsTokenX(s.amountX) && !new Decimal(s.amountY).gt(0))
    throw new RefusalError("market", ACTIVATION_EMPTY);
  if (s.hasRewards) throw new RefusalError("limit", ACTIVATION_REWARDS);
  if (autoGridActivationSide(s) === "above" && holdsTokenX(s.amountX))
    throw new RefusalError(
      "market",
      "O preço está acima do topo, mas a posição ainda tem token: o Auto Grid não começa sobre essa mistura. Nada foi ativado.",
    );
  const exits = await list<PositionExitRule>("position-exit", wallet);
  if (
    exits.some(
      (r) =>
        r.position === position &&
        !r.endedAt &&
        r.state !== "disabled" &&
        r.state !== "completed",
    )
  )
    throw new RefusalError("limit", ACTIVATION_TPSL);
  // The fee rules of the position ("fees-above" kind, fees-above.ts).
  const fees = (await list<FeesAboveRule>("fees-above", wallet)).filter(
    (r) => r.position === position && r.network === network && !r.endedAt,
  );
  if (fees.some((r) => r.enabled))
    throw new RefusalError("limit", ACTIVATION_FEES_ABOVE);
  if (fees.some((r) => feesInRangeOn(r)))
    throw new RefusalError("limit", ACTIVATION_FEES_IN_RANGE);
  if (fees.some((r) => tpLadderOn(r)))
    throw new RefusalError("limit", ACTIVATION_TP_LADDER);
  if (fees.some((r) => edgeFlipOn(r)))
    throw new RefusalError("limit", ACTIVATION_EDGE_FLIP);
  // Never over a partially deposited opening or a manual operation in
  // flight (the same check as enableRangeFollower).
  const operations = await list<Operation>("operation", wallet);
  const unfinished = operations.some(
    (op) =>
      op.input.position === position &&
      !op.cancelledAt &&
      op.status !== "completed" &&
      op.steps.some((step) => step.signature || step.submittedAt),
  );
  if (unfinished) throw new RefusalError("pending", ACTIVATION_PENDING);
  // Never over the owner's "Redistribuir por blocos" not over yet (running,
  // or stopped with funds of it in the wallet or after a block moved): its
  // plan holds no transaction of its own, and once the grid owns the range
  // its "Retomar o resto" is refused, leaving those funds out of the pool.
  if (
    operations.some(
      (op) => op.input.position === position && reshapeEpisodeOpen(op),
    )
  )
    throw new RefusalError("pending", ACTIVATION_RESHAPE_EPISODE);
  // A plan of this position reviewed and not sent yet that the Auto Grid
  // would refuse (a Zap Out would sell the token it keeps): its execution
  // refuses it too (vault-commands), but the owner is told first.
  const now = Date.now();
  const planned = operations.some(
    (op) =>
      op.input.position === position &&
      !op.cancelledAt &&
      op.status !== "completed" &&
      !op.steps.some((step) => step.signature) &&
      (op.status === "executing" || Date.parse(op.expiresAt) > now) &&
      !!autoGridRefusal(op.input),
  );
  if (planned) throw new RefusalError("pending", ACTIVATION_PLANNED);
  if (before && !before.endedAt && before.state === "moving")
    throw new RefusalError("pending", ACTIVATION_FOLLOWER_MOVING);
  return {
    quote,
    widthPercent,
    settings: autoGridActivationSettings(choice, widthPercent),
  };
}
export async function previewAutoGridActivation(
  wallet: string,
  position: string,
  options: {
    choice?: Partial<AutoGridActivationChoice>;
    /** The vault grant of the asking session: a locked vault is told. */
    grant?: string;
    priorityFeeLamports?: number;
  } = {},
): Promise<AutoGridActivationPreview> {
  const before = await get<RangeFollowRule>(
    "range-follow",
    idFor(wallet, position),
    wallet,
  );
  let read: ActivationRead;
  // Before the read: the activation's age limit counts from here.
  const at = Date.now();
  try {
    // The owner waits for it: the monitor lane, never behind the history.
    read = await withRpcMonitorPriority(() =>
      readForActivation(wallet, position),
    );
  } catch (error) {
    if (error instanceof FollowReadError)
      throw new Error(
        "Não foi possível ler a posição agora. Nada foi alterado; tente de novo.",
      );
    throw error;
  }
  const s = read.chain.snapshot;
  const bins = s.maxBin - s.minBin + 1;
  const fits = !autoGridActivationWidthProblem(bins, s.binStep);
  const width = autoGridWidthOfRange(bins, s.binStep);
  const defaults = autoGridActivationDefaults(width ?? 0, s.binStep);
  const given = Object.fromEntries(
    Object.entries(options.choice ?? {}).filter(([, v]) => v !== undefined),
  ) as Partial<AutoGridActivationChoice>;
  const choice = { ...defaults, ...given };
  let refusal: string | undefined;
  try {
    await activationChecks(
      wallet,
      position,
      read,
      before,
      choice,
      options.grant,
    );
  } catch (error) {
    refusal = error instanceof Error ? error.message : String(error);
  }
  const world = autoGridActivationWorld({
    mintX: read.chain.tokenX.mint,
    mintY: read.chain.tokenY.mint,
  });
  const fee = options.priorityFeeLamports ?? 0;
  // The tip its sends would reserve now (a wide grid's budget warning).
  const tip = estimatedTipLamports();
  const facts: AutoGridActivationFacts = {
    minBin: s.minBin,
    maxBin: s.maxBin,
    activeId: s.activeId,
    binStep: s.binStep,
    quote: "quote" in world ? world.quote : "SOL",
    amountY: s.amountY,
    replacesFollower: !!before && !before.grid && !before.endedAt,
  };
  const emptyAbove = autoGridActivationEmptyAbove(s, holdsTokenX(s.amountX));
  if (emptyAbove) facts.emptyAbove = emptyAbove;
  return {
    ...facts,
    position,
    pool: read.pool,
    bins,
    ...(fits && width !== undefined ? { widthPercent: width } : {}),
    side: autoGridActivationSide(s),
    choice,
    defaults,
    triggerChoices:
      fits && width !== undefined
        ? autoGridTriggerChoices(width, s.binStep)
        : [],
    priorityFeeLamports: fee,
    tipLamports: tip,
    lines: fits ? autoGridActivationLines(facts, choice, fee, tip) : [],
    firstMove: autoGridActivationFirstMove(facts, choice),
    at,
    ...(refusal ? { refusal } : {}),
  };
}
/** "Ativar Auto Grid" on a position that already exists: the follower's
 * Auto Grid mode armed on the position as it is. Nothing is built, signed or
 * sent: the range and its shape stay until the grid's own first move (the
 * trigger inside the range, the rebuild above the top, the redistribution
 * under the floor). Refused, with nothing changed, by activationChecks; a
 * plain "Acompanhar" of the position is replaced by compare-and-swap (one
 * rule per position). The token joins the 🔒 list first, as an opening's; the
 * book starts now from the position's amounts and its value at the active
 * bin (autoGridActivationBaseline); the limits are AUTO_GRID_FOLLOW_LIMITS,
 * with no deadline. `expected`: the range the preview showed (refused if it
 * changed since). */
export async function enableAutoGrid(
  wallet: string,
  grant: string,
  position: string,
  choice: AutoGridActivationChoice,
  priorityFeeLamports: number,
  expected?: AutoGridActivationExpected,
  /** The token's ticker, for the 🔒 list and the audit (cosmetic). */
  options: { symbol?: string } = {},
) {
  const picked: AutoGridActivationChoice =
    autoGridActivationSchema.parse(choice);
  if (servicesStopping()) throw new RefusalError("limit", ACTIVATION_STOPPING);
  assertVaultUnlocked(grant, wallet);
  await assertAutomationAllowed(wallet);
  const id = idFor(wallet, position);
  const before = await get<RangeFollowRule>("range-follow", id, wallet);
  let read: ActivationRead;
  try {
    read = await readForActivation(wallet, position);
  } catch (error) {
    if (error instanceof FollowReadError)
      throw new Error(
        "Não foi possível ler a posição agora. Nada foi ativado; tente de novo.",
      );
    throw error;
  }
  const { quote, widthPercent, settings } = await activationChecks(
    wallet,
    position,
    read,
    before,
    picked,
    grant,
  );
  const { chain } = read;
  const s = chain.snapshot;
  if (expected) {
    if (expected.minBin !== s.minBin || expected.maxBin !== s.maxBin)
      throw new RefusalError("market", ACTIVATION_RANGE_CHANGED);
    // A dialog left open, a tap queued while the engine was down: never a
    // paid first move the preview did not show.
    const age = Date.now() - expected.at;
    if (
      !Number.isFinite(age) ||
      age > AUTO_GRID_ACTIVATION_PREVIEW_MAX_AGE_MS ||
      age < -5_000
    )
      throw new RefusalError("market", ACTIVATION_STALE);
    if (
      expected.side !== autoGridActivationSide(s) ||
      expected.firstMove !==
        autoGridActivationFirstMove(
          {
            minBin: s.minBin,
            maxBin: s.maxBin,
            activeId: s.activeId,
            binStep: s.binStep,
            amountY: s.amountY,
          },
          picked,
        )
    )
      throw new RefusalError("market", ACTIVATION_OUTCOME_CHANGED);
  }
  // The rule this replaces: nothing of it can still land (as
  // enableRangeFollower), and a move it built but never signed is cancelled.
  if (before) {
    try {
      await settlePending(before);
    } catch (error) {
      throw new RefusalError(
        "pending",
        error instanceof Error ? error.message : String(error),
      );
    }
    if (before.pendingOperation) {
      const previous = await get<Operation>(
        "operation",
        before.pendingOperation,
        wallet,
      );
      if (previous && previous.status !== "completed" && !previous.cancelledAt)
        await cancelOperation(previous.id, wallet);
    }
  }
  // Before the rule: a list that cannot be written leaves nothing armed.
  const added = await keepActivationToken(
    wallet,
    network,
    chain.tokenX.mint,
    position,
    options.symbol,
  );
  // From here on, whatever throws before the rule is written takes the token
  // the activation added off the list again (finally, below).
  let written = false;
  let rule: RangeFollowRule;
  let side: ReturnType<typeof autoGridActivationBaseline>["side"];
  try {
    const at = stamp();
    const {
      side: armedSide,
      grid,
      ...baseline
    } = autoGridActivationBaseline({
      snapshot: s,
      exitAmountY: chain.exitAmountY(),
      settings,
      decimalsX: chain.tokenX.decimals,
      at,
    });
    side = armedSide;
    const live = before && !before.endedAt ? before : undefined;
    rule = {
      id,
      ...(quote === "USDC" ? { quote } : {}),
      network,
      wallet,
      pool: read.pool,
      position,
      strategy: autoGridStrategy(settings),
      state: "watching",
      thresholdPercent: settings.rebuildAbovePercent,
      ...(settings.rebuildAboveMinutes
        ? { outMinutes: settings.rebuildAboveMinutes }
        : {}),
      ...baseline,
      message: "",
      priorityFeeLamports,
      moves: live?.moves || 0,
      movesAtActivation: live?.moves || 0,
      // An Auto Grid runs until it is ended: no deadline (followLimitReason);
      // the day's spending of the rule it replaces still counts.
      limits: followLimitsSchema.parse(AUTO_GRID_FOLLOW_LIMITS),
      ...(live?.budgetReservations
        ? { budgetReservations: live.budgetReservations }
        : {}),
      // The interval after the last landing of this position still holds.
      ...(live?.lastMoveAt ? { lastMoveAt: live.lastMoveAt } : {}),
      // The view's: mintX is the token (also in a SOL-TOKEN pool).
      mintX: chain.tokenX.mint,
      mintY: chain.tokenY.mint,
      ...(read.solSide ? { solSide: read.solSide } : {}),
      grid,
      updatedAt: at,
    };
    rule.message =
      side === "above"
        ? armedMessage(rule, s.binStep)
        : gridWatchingMessage(rule, s);
    assertVaultUnlocked(grant, wallet);
    written = before
      ? await replace("range-follow", id, wallet, before, rule)
      : await create("range-follow", id, wallet, rule);
  } finally {
    if (!written && added)
      await releaseActivationToken(
        wallet,
        network,
        chain.tokenX.mint,
        position,
      ).catch((error) => logSwallowed("range-follow:enableAutoGrid", error));
  }
  if (!written) throw new RefusalError("pending", ACTIVATION_CHANGED);
  attach(rule, grant);
  const job = jobs.get(id);
  if (job) {
    job.woken = true;
    job.scheduler?.wake();
  }
  await appendAudit({
    wallet,
    category: "automation",
    level: "info",
    position,
    message: `Auto Grid ativado na posição já aberta (faixa ${realRange(rule, s).minBin}–${realRange(rule, s).maxBin}, ${s.maxBin - s.minBin + 1} bins, ${widthPercent}% abaixo do topo): nada foi enviado.`,
    data: {
      side,
      activeBin: s.activeId,
      replaced:
        before && !before.endedAt && !before.grid ? "follow" : undefined,
      triggerPercent: settings.triggerPercent,
      rebuildAbovePercent: settings.rebuildAbovePercent,
      rebuildAboveMinutes: settings.rebuildAboveMinutes,
      hysteresisBins: settings.hysteresisBins,
      bookTokens: rule.grid!.book.tokens,
      bookQuote: rule.grid!.book.sol,
      bookCost: rule.grid!.book.cost,
    },
  }).catch(() => undefined);
  return rule;
}
export async function armOpeningFollower(op: Operation, grant: string) {
  if (
    !op.input.followRange ||
    op.input.action !== "open" ||
    !op.input.position ||
    !op.input.pool
  )
    return;
  const id = idFor(op.wallet, op.input.position);
  if (await get("range-follow", id, op.wallet)) return;
  assertVaultUnlocked(grant, op.wallet);
  await assertAutomationAllowed(op.wallet);
  // Part of the reviewed opening; a stored plan from before the choice
  // existed has none (5%, no time trigger, the opening's own distance).
  const trigger = followTriggerSchema.parse(op.input.followTrigger ?? {});
  // Auto Grid: the follower's move is the grid's rebuild above the top, at
  // its own percent (0.5% allowed, unlike a plain follower) or minutes.
  const grid = op.input.autoGrid;
  // The rule's world: what the opening is (marked and checked against the
  // pool's own mints by assertOperationQuote, which throws on a mismatch).
  // Written ONLY for the dollar world, so a SOL rule keeps its stored shape.
  assertOperationQuote(op);
  const quote = operationQuote(op);
  // A ceiling in SOL on a dollar rule would be ignored: refused, not stored.
  assertLimitsMatchQuote(op.input.followLimits, quote);
  // An Auto Grid in a SOL-TOKEN pool lives in the mirrored view
  // (grid-mirror.ts): its bins are stored mirrored from here on.
  const side = {
    solSide:
      grid && quote !== "USDC"
        ? gridSolSide({
            mintX: String(op.details.tokenX ?? ""),
            mintY: String(op.details.tokenY ?? ""),
          })
        : undefined,
  };
  const opened = viewRange(side, {
    minBin: op.input.minBin!,
    maxBin: op.input.maxBin!,
  });
  const openedAt = viewBin(side, Number(op.details.activeId));
  const rule: RangeFollowRule = {
    id,
    ...(quote === "USDC" ? { quote } : {}),
    network: op.network,
    wallet: op.wallet,
    pool: op.input.pool,
    position: op.input.position,
    strategy: grid ? autoGridStrategy(grid) : op.input.strategy || "spot",
    state: "arming",
    thresholdPercent: grid
      ? grid.rebuildAbovePercent
      : (trigger.thresholdPercent ?? DEFAULT_FOLLOW_TRIGGER.thresholdPercent),
    ...(grid
      ? grid.rebuildAboveMinutes
        ? { outMinutes: grid.rebuildAboveMinutes }
        : {}
      : trigger.outMinutes
        ? { outMinutes: trigger.outMinutes }
        : {}),
    width: opened.maxBin - opened.minBin + 1,
    // A grid with room above the price (headroom.ts) keeps the bins it was
    // opened with above it; its triggers above the top stay the ones of a
    // top one bin under the price.
    ...(grid && headroomPercent(grid)
      ? { gap: 1, headroom: opened.maxBin - openedAt }
      : { gap: trigger.gap ?? openedAt - opened.maxBin }),
    anchor: openedAt,
    minBin: opened.minBin,
    maxBin: opened.maxBin,
    amountY: "0",
    priorityFeeLamports: op.input.priorityFeeLamports,
    moves: 0,
    movesAtActivation: 0,
    limits: followLimitsSchema.parse(
      grid
        ? AUTO_GRID_FOLLOW_LIMITS
        : op.input.followLimits || defaultFollowLimits,
    ),
    // An Auto Grid runs until it is ended: no deadline (followLimitReason).
    ...(grid
      ? {}
      : {
          limitExpiresAt: new Date(
            Date.now() +
              (op.input.followLimits || defaultFollowLimits).durationMinutes *
                60000,
          ).toISOString(),
        }),
    openingOperation: op.id,
    message: "Aguardando confirmação de todo o depósito inicial.",
    updatedAt: stamp(),
    // The book starts when the opening lands (its amounts and its cost).
    ...(grid
      ? {
          // In the rule's view: mintX is the grid's TOKEN and mintY SOL,
          // also in a SOL-TOKEN pool (grid-mirror.ts), as every reader of
          // the grid's token (keep list, end, Encerrar e vender) takes it.
          ...(() => {
            const [mintX, mintY] = viewPair(
              side,
              String(op.details.tokenX ?? "") || undefined,
              String(op.details.tokenY ?? "") || undefined,
            );
            return { mintX, mintY };
          })(),
          ...(side.solSide ? { solSide: side.solSide } : {}),
          grid: {
            ...initialGridState(grid, openedAt, "0", "0", stamp()),
            // Opened wider than one transaction: rebalanced in blocks.
            ...autoGridBlocksMark(op.input.maxBin! - op.input.minBin! + 1),
          },
        }
      : {}),
  };
  if (jobs.has(id)) return;
  attach(rule, grant);
  try {
    await put("range-follow", id, op.wallet, rule);
  } catch (e) {
    detach(id);
    throw e;
  }
}
/** The opening this rule was armed with was ended as partial (cancelled
 * after part of it confirmed). The rule that paused with it goes back to
 * arming; its job, attached by the services cycle, then arms it on the
 * position as it landed (armOnEndedOpening). Only the exact pause the
 * interrupted opening wrote: a pause by the owner, by the global pause or
 * of a rule that already followed is left alone. No capital moves here. */
export async function rearmFollowerAfterEndedOpening(op: Operation) {
  if (
    op.input.action !== "open" ||
    !op.input.followRange ||
    !op.input.position ||
    !op.cancelledAt ||
    // Something landed, or still can: the job decides once it is settled.
    !(openingEndedPartial(op) || op.steps.some(liveSignature))
  )
    return false;
  const rule = await get<RangeFollowRule>(
    "range-follow",
    idFor(op.wallet, op.input.position),
    op.wallet,
  );
  if (
    !rule ||
    rule.endedAt ||
    rule.state !== "paused" ||
    rule.message !== INTERRUPTED_MESSAGE ||
    rule.openingOperation !== op.id ||
    rule.pendingOperation ||
    rule.amountY !== "0" ||
    rule.moves
  )
    return false;
  return !!(await update(rule, {
    state: "arming",
    message: ENDED_OPENING_MESSAGE,
  }));
}
/** Arming on an opening that was ended as partial: follow the position as
 * it landed, once nothing of the opening can still land. undefined: not
 * that case (the caller goes on); null: handled, nothing else this tick. */
export async function armOnEndedOpening(
  rule: RangeFollowRule,
  job: Job,
  woken: boolean,
  trace: Record<string, unknown>,
): Promise<{ rule: RangeFollowRule; chain: FollowRead } | null | undefined> {
  if (!rule.openingOperation) return undefined;
  const stored = await get<Operation>(
    "operation",
    rule.openingOperation,
    rule.wallet,
  );
  if (!stored?.cancelledAt || stored.input.action !== "open") return undefined;
  job.wakeBand = QUIET_BAND;
  Object.assign(trace, {
    step: "ended-opening",
    outcome: "awaiting-settlement",
    operation: stored.id,
  });
  // Finalized or expired: a deposit group landing later would change the
  // range the rule had just taken as its own.
  try {
    await settlePending(rule);
  } catch (error) {
    trace.reason = error instanceof Error ? error.message : String(error);
    return null;
  }
  const op = await reading(() => reconcile(stored, false, { hydrate: false }));
  if (jobs.get(rule.id) !== job) return null;
  // Nothing confirmed: there is no position to follow (the caller pauses).
  if (!openingEndedPartial(op)) return undefined;
  // Global pause: no rule is armed under it.
  try {
    await assertAutomationAllowed(rule.wallet);
  } catch (error) {
    if (!(error instanceof AutomationPausedError)) throw error;
    await pauseRangeFollower(
      rule.wallet,
      rule.position,
      KILL_SWITCH_RULE_MESSAGE,
    );
    return null;
  }
  trace.step = "ended-opening-read";
  const chain = await readPosition(rule, woken);
  const { snapshot } = chain;
  // In the rule's view (mirrored for a SOL-TOKEN Auto Grid: grid-mirror.ts).
  const planned = viewRange(rule, {
    minBin: op.input.minBin!,
    maxBin: op.input.maxBin!,
  });
  Object.assign(trace, followTraceFields(rule, snapshot), {
    slot: chain.slot,
    observedAt: new Date().toISOString(),
    plannedMinBin: planned.minBin,
    plannedMaxBin: planned.maxBin,
    plannedActiveBin: op.details.activeId,
  });
  if (jobs.get(rule.id) !== job) return null;
  let baseline: ReturnType<typeof armedBaseline>;
  try {
    // The distance to the price the owner reviewed (chosen for the rule,
    // or the opening's own), not the hole left by the deposit groups that
    // did not land.
    baseline = armedBaseline(
      chain,
      op.input.followTrigger?.gap ??
        // A grid with room above starts around the price: its own gap is one.
        (ruleHeadroom(rule)
          ? 1
          : viewBin(rule, Number(op.details.activeId)) - planned.maxBin),
      ruleQuote(rule),
    );
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    trace.outcome = "ended-opening-refused";
    trace.reason = reason;
    await pauseRangeFollower(
      rule.wallet,
      rule.position,
      `Abertura parcial: o acompanhamento não foi ligado. ${reason}`,
    );
    // Told with what became of the opening when the service that ended it
    // is about to say so (opening-aftermath.ts); by itself otherwise.
    const notice = followStopEvent(rule, "não ligou após a abertura parcial", [
      reason,
    ]);
    if (
      !(await holdOpeningNotice(op, "follow", notice, {
        now: Date.now,
        get,
        create,
      }))
    )
      notify(notice);
    return null;
  }
  // The groups that did not land may have left the range further from the
  // price than the trigger: the first move is then one bin of rise away,
  // not "a 5% rise" away.
  const moveAtBin = followBuildBin({ ...rule, ...baseline }, snapshot.binStep);
  const holeTriggers =
    !baseline.inRangeSince &&
    moveAtBin === snapshot.activeId + 1 &&
    followMoveBin({ ...rule, ...baseline }, snapshot.binStep) === moveAtBin;
  // The dollar book takes the opening's network cost at the verified SOL
  // price of this moment; without one, nothing is booked or armed yet.
  const cost = await costPrice(rule, op);
  if ("missing" in cost) {
    trace.outcome = "sol-usd-missing";
    trace.reason = SOL_USD_MISSING_LANDED;
    job.retryAt = Date.now() + SOL_USD_RETRY_MS;
    job.fallbackMs = SOL_USD_RETRY_MS;
    return null;
  }
  const armed = await update(rule, {
    state: "watching",
    ...baseline,
    // Room above the price (headroom.ts): the reviewed one, counted from the
    // price of the opening and not from the price of now (a fall since would
    // widen it, a rise would lose it), up to the top that landed.
    ...(ruleHeadroom(rule)
      ? {
          headroom:
            Math.max(
              0,
              baseline.maxBin - viewBin(rule, Number(op.details.activeId)),
            ) || undefined,
        }
      : {}),
    // Auto Grid: the book and the first cycle start on what landed.
    ...(rule.grid
      ? {
          grid: gridPaid(
            {
              ...gridStarted(rule.grid, chain.exitAmountY(), snapshot),
              lastBin: snapshot.activeId,
              decimalsX: chain.tokenX.decimals,
            },
            op,
            ruleQuote(rule),
            cost.solUsd,
          ),
        }
      : {}),
    message: holeTriggers
      ? HOLE_WATCHING_MESSAGE
      : armedMessage({ ...rule, ...baseline }, snapshot.binStep),
    pendingOperation: undefined,
    failures: 0,
  });
  if (!armed) return null;
  trace.outcome = "ended-opening-armed";
  // The follower follows a range other than the reviewed one.
  await appendAudit({
    wallet: rule.wallet,
    category: "automation",
    level: "warning",
    position: rule.position,
    operation: op.id,
    message:
      "Acompanhamento: ligado sobre a abertura parcial, na faixa que ficou na rede.",
    data: {
      planned,
      landed: { minBin: snapshot.minBin, maxBin: snapshot.maxBin },
      activeBin: snapshot.activeId,
      amountX: snapshot.amountX,
      amountY: snapshot.amountY,
      baselineAmountY: baseline.amountY,
      gap: baseline.gap,
      farming: !!baseline.inRangeSince,
      moveAtBin: Number.isFinite(moveAtBin) ? moveAtBin : undefined,
    },
  }).catch(() => undefined);
  notify({
    type: "automation-armed",
    wallet: armed.wallet,
    pool: armed.pool,
    position: armed.position,
    level: "warning",
    title: "Acompanhamento ligado sobre a abertura parcial",
    details: [
      `Faixa que ficou: bins ${snapshot.minBin}–${snapshot.maxBin} (planejada ${planned.minBin}–${planned.maxBin}).`,
      baseline.inRangeSince
        ? `Preço na faixa: farmando. Só move depois de sair por cima, só em ${QUOTE_NAME[ruleQuote(rule)]}.`
        : holeTriggers
          ? `Nada foi movido ainda. A faixa ficou ${snapshot.activeId - snapshot.maxBin - 1} bins abaixo do preço: o gatilho de ${percentText(followThresholdPercent(armed))} já é atingido no próximo bin de alta (bin ${moveAtBin}), e a faixa então move para junto do preço.`
          : `Nada foi movido. Move com alta de ${percentText(followThresholdPercent(armed))} acima da faixa (bin ${moveAtBin}).`,
      ...(followOutMinutes(armed) && !baseline.inRangeSince
        ? [
            `Ou após ${followOutMinutes(armed)} min com o preço a mais de ${countOf(armed.gap, "bin", "bins")} do topo da faixa.`,
          ]
        : []),
    ],
    subject: `${armed.position}:partial-opening:follow`,
  });
  job.wakeBand = undefined;
  return { rule: armed, chain };
}
/** Armed before its opening's first send (vault-commands.ts), for an opening
 * that will never be sent (opening-discard.ts openingAbandoned): removed, so
 * it is not left "arming" for ever (nor an Auto Grid's token kept for it:
 * endAutoGrid; the token its opening put on 🔒 leaves the list with it).
 * Never with a signature of the opening on record. */
export async function abandonedOpeningRemoved(rule: RangeFollowRule) {
  if (rule.state !== "arming" || !rule.openingOperation) return false;
  const { discardAbandonedOpeningFollower } = await import("./opening-discard");
  return discardAbandonedOpeningFollower(rule.openingOperation, rule.wallet);
}
