/** "Taxas ao sair por cima" with the engine's real dependencies: the rule
 * store, the claim's plan and the service (fees-above.ts decides). */
import { automationPaused } from "./automation-safety";
import {
  USDC_REFUSALS,
  autoGridOf,
  noOtherRuleMessage,
} from "./auto-grid-guard";
import { quoteStrictOfPool } from "./quote";
import { dualNoOtherRule } from "./auto-grid-dual-guard";
import { createOperation, reconcile } from "./execution";
import {
  FEES_ABOVE_KIND,
  FeesAbovePositionBusy,
  createFeesAbove,
  feesRestoredRule,
  setFeesAboveRule,
  setEdgeFlipRule,
  setFeesInRangeRule,
  setTpLadderRule,
  type FeesAboveDependencies,
  type FeesAboveSettings,
} from "./fees-above";
import { FEES_ABOVE_ORIGIN, feesAboveId } from "./fees-above-policy";
import {
  FEES_IN_RANGE_NOT_SOL,
  FEES_IN_RANGE_NO_OWNER,
  FEES_IN_RANGE_ORIGIN,
  FEES_IN_RANGE_QUOTE_TIMEOUT_MS,
  feesInRangeAffordable,
  feesInRangeBelowMinimum,
  feesInRangeMinSolSchema,
  feesInRangeSolText,
  type FeesInRangeEstimate,
} from "./fees-in-range";
import { feesInRangeEstimate } from "./fees-in-range-policy";
import { quoteSaleOutput } from "./jupiter";
import { jupiterUsage } from "./jupiter-budget";
import { REALIZABLE_BUCKET_BUSY } from "./realizable-pnl";
import { JUPITER_FALLBACK_LIMIT, jupiterOptionalFits } from "./jupiter-quota";
import { SOL } from "./tokens";
import { estimatedTipLamports } from "./transaction-delivery";
import { withManualAutomationPause } from "./manual-automation-pause";
import { network, readKnownPositions, rpc } from "./meteora";
import { notify } from "./notify";
import {
  cancelOperation,
  isRecoveryActive,
  startRecovery,
} from "./operation-recovery";
import { preparePositionCommand } from "./position-command";
import { listPositionExits } from "./position-exit";
import { listRangeFollowers } from "./range-follow";
import {
  withRpcBackgroundPriority,
  withRpcExecutionPriority,
} from "./rpc-scheduler";
import { integrationSettingsStatus } from "./runtime-config";
import { executeStoredOperation, reviewHash } from "./server-execution";
import { assertVaultUnlocked, engineVaultGrant } from "./server-wallet";
import {
  appendAudit,
  create,
  get,
  list,
  operationsForPositions,
  replace,
} from "./store";
import { readOwner, readPrefs } from "./telegram-store";
import { ownerKeepMints } from "./owner-keep-list";
import { KeepListUnreadableError } from "./keep-list";
import { receiptTokenAmounts } from "./zap-out";
import { heldAtomic, heldInAccounts } from "./sale-at-confirmed";
import type {
  FeesAboveRule,
  Operation,
  OperationInput,
  Position,
  Strategy,
} from "./types";
import {
  EDGE_FLIP_FOLLOWED,
  EDGE_FLIP_ORIGIN,
  assertEdgeFlipStillDue,
  edgeFlipInputSchema,
  edgeFlipProblem,
  edgeFlipSummary,
} from "./edge-flip";
import { logSwallowed } from "./diagnostic-log";
import { isFollowActive } from "./rule-state";
import { assertNotSplitLadderPart } from "./split-ladder-store";
import { pricedInDollars, tokenIsInverted } from "./token-side";
import {
  TP_LADDER_FOLLOWED,
  TP_LADDER_NOT_SOL,
  TP_LADDER_ORIGIN,
  tpLadderInputSchema,
  tpLadderPool,
  tpLadderProblem,
  tpLadderSummary,
} from "./tp-ladder";

/** Every rule of the wallet on this network, on or off (ended ones too:
 * the services list shows what each last did). */
export async function listFeesAbove(wallet: string) {
  return (await list<FeesAboveRule>(FEES_ABOVE_KIND, wallet)).filter(
    (rule) => rule.network === network,
  );
}
/** The fee rules of records restored from a copy, switched off by the
 * owner's own command before the global pause is turned off
 * (automation-safety.ts deactivate), with what each had under way dropped
 * (feesRestoredRule). They have no pause of their own: held only while the
 * global pause was on, they collected, sold, withdrew (TP em escada) or
 * reshaped again by themselves with the settings of another moment, and
 * settled again the claim or the sale the copy had in flight. Each is
 * switched on again by hand. Returns how many are still on or under way:
 * one the service kept changing. */
export async function pauseRestoredFeeRules(
  wallet: string,
  io: {
    list: (wallet: string) => Promise<FeesAboveRule[]>;
    get: (wallet: string, id: string) => Promise<FeesAboveRule | null>;
    replace: (before: FeesAboveRule, after: FeesAboveRule) => Promise<boolean>;
  } = {
    list: listFeesAbove,
    get: (owner, id) => get<FeesAboveRule>(FEES_ABOVE_KIND, id, owner),
    replace: (before, after) =>
      replace(FEES_ABOVE_KIND, after.id, after.wallet, before, after),
  },
  now = Date.now(),
) {
  let left = 0;
  for (const listed of await io.list(wallet)) {
    let rule: FeesAboveRule | null = listed;
    let settled = false;
    for (let attempt = 0; attempt < 3 && rule && !settled; attempt++) {
      const after = feesRestoredRule(rule, now);
      if (!after) settled = true;
      else if (await io.replace(rule, after)) {
        settled = true;
        await appendAudit({
          wallet,
          category: "automation",
          level: "warning",
          position: rule.position,
          message:
            "Regra de taxas desligada: os registros vieram de uma cópia restaurada. Ligue de novo no card da posição.",
          data: {
            origin: FEES_ABOVE_ORIGIN,
            pool: rule.pool,
            restored: true,
            ...(rule.pendingOperation
              ? { droppedOperation: rule.pendingOperation }
              : {}),
            ...(rule.saleOperation ? { droppedSale: rule.saleOperation } : {}),
          },
        }).catch(() => undefined);
      } else rule = await io.get(wallet, rule.id);
    }
    // Gone meanwhile (removed): nothing of it acts.
    if (rule && !settled) left++;
  }
  return left;
}
/** The owner's switch (position card, opening review). */
export async function setFeesAbove(
  wallet: string,
  pool: string,
  position: string,
  enabled: boolean,
  /** The opening arming it (armOpeningFeesAbove). */
  openingOperation?: string,
) {
  // An Auto Grid never sells its token, nor its fees by itself.
  const grid = enabled ? await autoGridOf(wallet, position) : null;
  if (grid) throw new Error(noOtherRuleMessage(grid.grid));
  const dualRefusal = enabled
    ? await dualNoOtherRule(wallet, position)
    : undefined;
  if (dualRefusal) throw new Error(dualRefusal);
  let written = false;
  const rule = await setFeesAboveRule(
    {
      get,
      create: async (...args) => {
        const changed = await create(...args);
        written ||= changed;
        return changed;
      },
      replace: async (...args) => {
        const changed = await replace(...args);
        written ||= changed;
        return changed;
      },
    },
    {
      wallet,
      network,
      pool,
      position,
      enabled,
      ...(openingOperation ? { openingOperation } : {}),
    },
  );
  // An opening that found a rule already there wrote nothing (the owner's
  // switch stands): nothing to record.
  if (!written) return rule;
  await appendAudit({
    wallet,
    category: "automation",
    level: "info",
    position,
    ...(openingOperation ? { operation: openingOperation } : {}),
    message: `Taxas ao sair por cima: ${enabled ? "ligada" : "desligada"}${openingOperation ? " pela abertura" : ""}.`,
    // Who switched it: the owner (card), or the opening reviewed with it.
    // `switched` keeps the event in the trail (audit-model.ts).
    data: {
      origin: FEES_ABOVE_ORIGIN,
      pool,
      enabled,
      by: openingOperation ? "opening" : "owner",
      switched: true,
    },
  }).catch(() => undefined);
  return rule;
}
/** An opening reviewed with the rule on: armed before any broadcast, like
 * the follower and the TP/SL. It idles until the position exists. */
export async function armOpeningFeesAbove(op: Operation) {
  if (
    op.input.action !== "open" ||
    !op.input.feesAbove ||
    !op.input.pool ||
    !op.input.position
  )
    return;
  // A rule of this position that is alive, on or off: the owner had the
  // last word on its card, and executing the opening again (a retry, a
  // "Retomar" of a partial opening, a restart) never switches it back on.
  // Checked again on the record the write would replace (setFeesAboveRule).
  const existing = (await listFeesAbove(op.wallet)).find(
    (rule) => rule.position === op.input.position && !rule.endedAt,
  );
  if (existing) return;
  await setFeesAbove(op.wallet, op.input.pool, op.input.position, true, op.id);
}

/** The unsigned claim of a rule: an ordinary "Coletar", reserved for the
 * position like a manual plan (it refuses while another operation of the
 * position is unsettled), with the follower paused around it and given back
 * when it settles (manual-automation-pause). The TP/SL is deliberately NOT
 * paused: a stop loss must not be blind while fees are collected. */
export async function planFeesAboveClaim(
  rule: Pick<FeesAboveRule, "wallet" | "pool" | "position">,
  grant: string,
  settings: Pick<FeesAboveSettings, "slippageBps" | "priorityFeeLamports">,
  now = Date.now(),
  /** Tests only: the vault check and the claim's builder. */
  io: {
    assert: (grant: string, wallet: string) => void;
    create: typeof createOperation;
  } = { assert: assertVaultUnlocked, create: createOperation },
  /** `inRange`: the claim of "coletar na faixa" (fees-in-range.ts).
   * `ladder`: instead of a claim, the withdrawal of a step of the TP em
   * escada (tp-ladder.ts): an ordinary "Retirar" of `removeBps` of the
   * liquidity of the whole range, fees left in the position; `token` and
   * `tokenCeiling` are what its receipt may bring to be sold. */
  options: {
    inRange?: boolean;
    ladder?: {
      step: number;
      removeBps: number;
      token: string;
      tokenCeiling: string;
    };
  } = {},
) {
  io.assert(grant, rule.wallet);
  const ladder = options.ladder;
  if (
    ladder &&
    (!Number.isSafeInteger(ladder.step) ||
      ladder.step < 0 ||
      !Number.isSafeInteger(ladder.removeBps) ||
      ladder.removeBps < 1 ||
      ladder.removeBps > 10_000)
  )
    throw new Error("Degrau da escada inválido.");
  const input: OperationInput = {
    action: ladder ? "remove" : "claim",
    pool: rule.pool,
    position: rule.position,
    ...(ladder ? { removeBps: ladder.removeBps } : {}),
    slippageBps: settings.slippageBps,
    priorityFeeLamports: settings.priorityFeeLamports,
  };
  return preparePositionCommand(
    input,
    rule.wallet,
    network,
    `fees-above:${rule.position}:${now}`,
    async () => {
      const op = await io.create(input, rule.wallet, undefined, {
        persist: false,
      });
      // Before it is saved: the review hash covers the details.
      op.details.feesAbove = true;
      if (options.inRange) op.details.feesInRange = true;
      if (ladder)
        Object.assign(op.details, {
          tpLadderStep: ladder.step,
          tpLadderToken: ladder.token,
          tpLadderCeiling: ladder.tokenCeiling,
        });
      return op;
    },
    {
      // An unsigned review already open on the position is the owner's (or
      // another plan's): this automation waits, it never replaces it.
      cancel: async () => {
        throw new FeesAbovePositionBusy();
      },
    },
    (work) =>
      withManualAutomationPause(rule.wallet, rule.position, network, work, {
        pauseExit: async () => undefined,
      }),
  );
}

/** The unsigned deposit of "coletar na faixa" with reinvest: an ordinary
 * "Adicionar" of what claim `source` brought, into the position's own
 * range with its distribution on record, reserved for the position like
 * the claim (it refuses while another operation of the position is
 * unsettled) and with the follower paused around it. The TP/SL is NOT
 * paused, as for the claim. */
export async function planFeesReinvest(
  rule: Pick<FeesAboveRule, "wallet" | "pool" | "position">,
  grant: string,
  settings: Pick<FeesAboveSettings, "slippageBps" | "priorityFeeLamports">,
  deposit: {
    source: string;
    amountX: string;
    amountY: string;
    minBin: number;
    maxBin: number;
    strategy?: Position["strategy"];
  },
  now = Date.now(),
  /** Tests only: the vault check and the deposit's builder. */
  io: {
    assert: (grant: string, wallet: string) => void;
    create: typeof createOperation;
  } = { assert: assertVaultUnlocked, create: createOperation },
) {
  io.assert(grant, rule.wallet);
  // Turned on before the ladder's guard existed: what was collected stays in
  // the wallet, with this reason.
  await assertNotSplitLadderPart(rule.wallet, rule.position);
  const input: OperationInput = {
    action: "add",
    pool: rule.pool,
    position: rule.position,
    strategy: deposit.strategy ?? "spot",
    minBin: deposit.minBin,
    maxBin: deposit.maxBin,
    amountX: deposit.amountX,
    amountY: deposit.amountY,
    slippageBps: settings.slippageBps,
    priorityFeeLamports: settings.priorityFeeLamports,
  };
  return preparePositionCommand(
    input,
    rule.wallet,
    network,
    `fees-reinvest:${rule.position}:${now}`,
    async () => {
      const op = await io.create(input, rule.wallet, undefined, {
        persist: false,
      });
      // Before it is saved: the review hash covers the details.
      Object.assign(op.details, {
        feesAbove: true,
        feesReinvest: true,
        feesReinvestSource: deposit.source,
      });
      return op;
    },
    {
      cancel: async () => {
        throw new FeesAbovePositionBusy();
      },
    },
    (work) =>
      withManualAutomationPause(rule.wallet, rule.position, network, work, {
        pauseExit: async () => undefined,
      }),
  );
}

/** The quote "coletar na faixa" weighs its sale's cost by
 * (fees-in-range.ts): an optional lookup of the Jupiter budget, deferred
 * while a protective exit sells and never taken from the share of the
 * bucket kept for the protective sales: it leaves what a routine realizable
 * quote leaves (14 of 60, asking with 15 left as before; 8 of 10;
 * jupiter-quota.ts). Throws without an
 * answer. */
export async function quoteInRangeSale(
  mint: string,
  amountAtomic: string,
  settings: Pick<FeesAboveSettings, "slippageBps" | "priorityFeeLamports">,
  io: { usage: typeof jupiterUsage; quote: typeof quoteSaleOutput } = {
    usage: jupiterUsage,
    quote: quoteSaleOutput,
  },
) {
  const usage = io.usage(Date.now());
  if (usage.protectiveExits > 0)
    throw new Error("Há uma saída de proteção vendendo: cotação adiada.");
  if (
    !jupiterOptionalFits(
      {
        limit: usage.limit ?? JUPITER_FALLBACK_LIMIT,
        // The unanswered requests are spent, as the gate counts them.
        remaining: usage.remaining - (usage.pending ?? 0),
      },
      "routine",
    )
  )
    throw new Error(REALIZABLE_BUCKET_BUSY);
  const quote = await io.quote(
    mint,
    amountAtomic,
    settings.slippageBps,
    settings.priorityFeeLamports,
    {
      origin: "fees-in-range",
      source: "fees-in-range",
      timeoutMs: FEES_IN_RANGE_QUOTE_TIMEOUT_MS,
    },
  );
  return quote.expectedOutputAtomic;
}

/** What the setting of "coletar na faixa" shows and enforces for this
 * position: the owner's priority fee (Ajustes, as the claim uses it), the
 * tip assumed per transaction and his 🔒 list (unreadable: the token is
 * counted as sold, the higher cost). */
export async function feesInRangeCostEstimate(
  wallet: string,
  position: Pick<Position, "pool" | "minBin" | "maxBin" | "rewards">,
  /** Tests only. */
  io: { tip: () => number } = { tip: estimatedTipLamports },
): Promise<FeesInRangeEstimate> {
  const owner = await readOwner();
  if (!owner) throw new Error(FEES_IN_RANGE_NO_OWNER);
  const prefs = await readPrefs(owner.userId);
  const keepMints = await ownerKeepMints(wallet).catch(
    (error) => (
      logSwallowed("fees-above-engine:feesInRangeCostEstimate", error),
      []
    ),
  );
  let tipLamports: number;
  try {
    tipLamports = io.tip();
  } catch {
    throw new Error("Custo estimado indisponível agora: nada mudou.");
  }
  if (!Number.isFinite(tipLamports) || tipLamports < 0)
    throw new Error("Custo estimado indisponível agora: nada mudou.");
  return feesInRangeEstimate(position, {
    priorityFeeLamports: prefs.priorityFeeLamports,
    tipLamports,
    keepMints,
  });
}

async function readPosition(wallet: string, address: string) {
  const position = (
    await readKnownPositions(wallet, [address], { pnl: false })
  ).positions.find((item) => item.address === address);
  if (!position) throw new Error("Posição não encontrada nesta carteira.");
  return position;
}
/** The estimate for the panel's setting (one chain read of the position). */
export async function feesInRangeView(wallet: string, address: string) {
  return feesInRangeCostEstimate(wallet, await readPosition(wallet, address));
}

/** The owner's "coletar na faixa a partir de X" of one position (card of
 * the panel or of the bot); null switches it off. X is refused below
 * FEES_IN_RANGE_COST_MULTIPLE times the estimated cost of one claim + sale.
 * `read`: the position as the caller already read it. */
export async function setFeesInRange(
  wallet: string,
  pool: string,
  address: string,
  minSol: string | null,
  read?: Position,
  /** Tests only. */
  io?: { tip: () => number },
  /** Put the claim back into the position instead of selling it;
   * undefined keeps what is set. */
  reinvest?: boolean,
) {
  const grid = minSol !== null ? await autoGridOf(wallet, address) : null;
  if (grid) throw new Error(noOtherRuleMessage(grid.grid));
  const dualRefusal =
    minSol !== null ? await dualNoOtherRule(wallet, address) : undefined;
  if (dualRefusal) throw new Error(dualRefusal);
  // Collecting stays allowed on a part of a ladder; putting capital back
  // into it would break the ladder's one shape.
  if (
    minSol !== null &&
    (reinvest ??
      (
        await get<FeesAboveRule>(
          FEES_ABOVE_KIND,
          feesAboveId(wallet, address),
          wallet,
        )
      )?.inRange?.reinvest)
  )
    await assertNotSplitLadderPart(wallet, address);
  let value: string | null = null;
  let estimate: FeesInRangeEstimate | undefined;
  if (minSol !== null) {
    const parsed = feesInRangeMinSolSchema.safeParse(minSol);
    if (!parsed.success)
      throw new Error(parsed.error.issues[0]?.message || "Valor inválido.");
    value = parsed.data;
    if (
      network !== "mainnet-beta" ||
      !integrationSettingsStatus().jupiterConfigured
    )
      throw new Error(
        "Configure a chave Jupiter na mainnet para vender as taxas.",
      );
    const position =
      read?.address === address ? read : await readPosition(wallet, address);
    if (position.pool.address !== pool)
      throw new Error("Posição não encontrada nesta carteira.");
    if (position.pool.y.mint !== SOL || position.pool.x.mint === SOL)
      throw new Error(FEES_IN_RANGE_NOT_SOL);
    estimate = await feesInRangeCostEstimate(wallet, position, io);
    if (!feesInRangeAffordable(value, estimate.costLamports))
      throw new Error(feesInRangeBelowMinimum(estimate));
  }
  const rule = await setFeesInRangeRule(
    { get, create, replace },
    { wallet, network, pool, position: address, minSol: value, reinvest },
  );
  if (rule)
    await appendAudit({
      wallet,
      category: "automation",
      level: "info",
      position: address,
      message: value
        ? `Taxas na faixa: a partir de ${value} SOL${rule.inRange?.reinvest ? ", reinvestindo na posição" : ""}.`
        : "Taxas na faixa: desligada.",
      data: {
        origin: FEES_IN_RANGE_ORIGIN,
        pool,
        minSol: value,
        reinvest: rule.inRange?.reinvest === true,
        ...(estimate
          ? {
              costSol: feesInRangeSolText(estimate.costLamports),
              minimumSol: feesInRangeSolText(estimate.minimumLamports),
            }
          : {}),
      },
    }).catch(() => undefined);
  return { rule, estimate };
}

/** Plan the reshape of the troca de forma na borda (edge-flip.ts): the whole
 * range of the position, in `strategy`, in one transaction (the mode "full":
 * the withdrawal and the deposit are one atomic instruction, a range wider
 * than one transaction is refused and nothing is sent), no swap. Marked
 * with the zone it goes to; the owner's TP/SL is not paused by it. */
export async function planEdgeFlip(
  rule: Pick<FeesAboveRule, "wallet" | "pool" | "position">,
  grant: string,
  settings: Pick<FeesAboveSettings, "slippageBps" | "priorityFeeLamports">,
  flip: {
    zone: "center" | "edge";
    /** The zone the rule had: the hysteresis of the check after the read. */
    from?: "center" | "edge";
    edgeBins: number;
    strategy: Strategy;
    minBin: number;
    maxBin: number;
  },
  now = Date.now(),
  /** Tests only: the vault check and the reshape's builder. */
  io: {
    assert: (grant: string, wallet: string) => void;
    create: typeof createOperation;
  } = { assert: assertVaultUnlocked, create: createOperation },
) {
  io.assert(grant, rule.wallet);
  const input: OperationInput = {
    action: "reshape",
    pool: rule.pool,
    position: rule.position,
    strategy: flip.strategy,
    reshapeMode: "full",
    minBin: flip.minBin,
    maxBin: flip.maxBin,
    slippageBps: settings.slippageBps,
    priorityFeeLamports: settings.priorityFeeLamports,
  };
  return preparePositionCommand(
    input,
    rule.wallet,
    network,
    `edge-flip:${rule.position}:${now}`,
    async () => {
      const op = await io.create(input, rule.wallet, undefined, {
        persist: false,
      });
      if (op.input.reshapeMode !== "full" || op.reshapeEpisode)
        throw new Error(
          "A troca de forma só redistribui a faixa inteira numa transação.",
        );
      // The build read the active bin again: the price must still ask for
      // this zone (it waits otherwise; nothing is sent).
      assertEdgeFlipStillDue(flip, flip, op.details.activeId);
      // Before it is saved: the review hash covers the details.
      Object.assign(op.details, { edgeFlip: flip.zone });
      return op;
    },
    {
      cancel: async () => {
        throw new FeesAbovePositionBusy();
      },
    },
    (work) =>
      withManualAutomationPause(rule.wallet, rule.position, network, work, {
        pauseExit: async () => undefined,
      }),
  );
}

/** Turn on (or change) the troca de forma na borda of one position, or off
 * (`flip` null): a pool with SOL, no other automation that moves its
 * liquidity (Auto Grid, its dual, a followed range, a part of a 🪜 Escada),
 * and a range wide enough for its "borda". */
export async function setEdgeFlip(
  wallet: string,
  pool: string,
  address: string,
  flip: unknown,
  read?: Position,
) {
  let input: ReturnType<typeof edgeFlipInputSchema.parse> | null = null;
  if (flip !== null) {
    const parsed = edgeFlipInputSchema.safeParse(flip);
    if (!parsed.success)
      throw new Error(
        parsed.error.issues[0]?.message || "Troca de forma inválida.",
      );
    input = parsed.data;
    const grid = await autoGridOf(wallet, address);
    if (grid) throw new Error(noOtherRuleMessage(grid.grid));
    const dualRefusal = await dualNoOtherRule(wallet, address);
    if (dualRefusal) throw new Error(dualRefusal);
    await assertNotSplitLadderPart(wallet, address);
    const follower = (await listRangeFollowers(wallet)).find(
      (rule) => rule.position === address && !rule.endedAt,
    );
    if (isFollowActive(follower)) throw new Error(EDGE_FLIP_FOLLOWED);
    const position =
      read?.address === address ? read : await readPosition(wallet, address);
    if (position.pool.address !== pool)
      throw new Error("Posição não encontrada nesta carteira.");
    // A dollar pool refuses every reshape but its Auto Grid's own
    // (auto-grid-guard.ts): the rule would only fail.
    if (quoteStrictOfPool(position.pool) === "USDC")
      throw new Error(USDC_REFUSALS.ownerRange);
    if (
      network !== "mainnet-beta" ||
      !integrationSettingsStatus().jupiterConfigured
    )
      throw new Error(
        "Configure a Jupiter na mainnet para ativar este serviço.",
      );
    if (!(await readOwner()))
      throw new Error(
        "Pareie o proprietário no Telegram para ativar este serviço.",
      );
    const problem = edgeFlipProblem(input, position);
    if (problem) throw new Error(problem);
  }
  const rule = await setEdgeFlipRule(
    { get, create, replace },
    { wallet, network, pool, position: address, flip: input },
  );
  if (rule)
    await appendAudit({
      wallet,
      category: "automation",
      level: "info",
      position: address,
      message: input
        ? `${EDGE_FLIP_ORIGIN}: ${edgeFlipSummary(input)}.`
        : `${EDGE_FLIP_ORIGIN}: desligada.`,
      data: { origin: EDGE_FLIP_ORIGIN, pool, ...(input ?? {}) },
    }).catch(() => undefined);
  return { rule };
}

/** Arm (or clear, `ladder` null) the TP em escada of one position
 * (tp-ladder.ts): a pool with SOL, no other automation that moves its
 * liquidity (Auto Grid, its dual, a followed range, a part of a 🪜 Escada),
 * and every step above the price read now. */
export async function setTpLadder(
  wallet: string,
  pool: string,
  address: string,
  ladder: unknown,
  read?: Position,
) {
  let input: ReturnType<typeof tpLadderInputSchema.parse> | null = null;
  if (ladder !== null) {
    const parsed = tpLadderInputSchema.safeParse(ladder);
    if (!parsed.success)
      throw new Error(parsed.error.issues[0]?.message || "Escada inválida.");
    input = parsed.data;
    const grid = await autoGridOf(wallet, address);
    if (grid) throw new Error(noOtherRuleMessage(grid.grid));
    const dualRefusal = await dualNoOtherRule(wallet, address);
    if (dualRefusal) throw new Error(dualRefusal);
    await assertNotSplitLadderPart(wallet, address);
    const follower = (await listRangeFollowers(wallet)).find(
      (rule) => rule.position === address && !rule.endedAt,
    );
    if (isFollowActive(follower)) throw new Error(TP_LADDER_FOLLOWED);
    if (
      network !== "mainnet-beta" ||
      !integrationSettingsStatus().jupiterConfigured
    )
      throw new Error("Configure a chave Jupiter na mainnet para vender.");
    const position =
      read?.address === address ? read : await readPosition(wallet, address);
    if (position.pool.address !== pool)
      throw new Error("Posição não encontrada nesta carteira.");
    if (!tpLadderPool(position.pool) || pricedInDollars(position.pool))
      throw new Error(TP_LADDER_NOT_SOL);
    if (!(await readOwner()))
      throw new Error(
        "Pareie o proprietário no Telegram para ativar o TP em escada.",
      );
    const problem = tpLadderProblem(input.steps, {
      activeId: position.activeId,
      inverted: tokenIsInverted(position.pool),
    });
    if (problem) throw new Error(problem);
  }
  const rule = await setTpLadderRule(
    { get, create, replace },
    { wallet, network, pool, position: address, ladder: input },
  );
  if (rule)
    await appendAudit({
      wallet,
      category: "automation",
      level: "info",
      position: address,
      message: input
        ? `TP em escada: ${tpLadderSummary(input)}.`
        : "TP em escada: desligado.",
      data: {
        origin: TP_LADDER_ORIGIN,
        pool,
        ...(input ? { steps: input.steps, scale: input.scale } : {}),
      },
    }).catch(() => undefined);
  return { rule };
}

/** The service as the engine runs it. */
export function engineFeesAbove(
  /** Tests only: the clock and the chain read of the positions. */
  overrides: Partial<
    Pick<FeesAboveDependencies, "now" | "positions" | "observed">
  > = {},
) {
  return createFeesAbove({
    now: Date.now,
    network,
    vault: engineVaultGrant,
    available: () =>
      network === "mainnet-beta" &&
      integrationSettingsStatus().jupiterConfigured,
    settings: async (wallet) => {
      const owner = await readOwner();
      if (!owner) return null;
      const prefs = await readPrefs(owner.userId);
      // The wallet's own "🔒 Não vender" record (keep-list.ts); unreadable,
      // nothing is sold, and the service says so (fees-above.ts).
      const keepMints = await ownerKeepMints(wallet).catch((error) => {
        throw error instanceof KeepListUnreadableError
          ? error
          : new KeepListUnreadableError(error);
      });
      return {
        slippageBps: prefs.slippageBps,
        priorityFeeLamports: prefs.priorityFeeLamports,
        keepMints,
      };
    },
    paused: automationPaused,
    protectiveExit: async (wallet) =>
      (await import("./server-services")).protectiveExitUnderWay(wallet),
    rules: {
      list: (wallet) => list<FeesAboveRule>(FEES_ABOVE_KIND, wallet),
      replace: (before, after) =>
        replace(FEES_ABOVE_KIND, before.id, before.wallet, before, after),
    },
    // Background work (its in-range reads too): the lane that never competes
    // with a protection or an execution.
    positions: async (wallet, addresses) =>
      (
        await withRpcBackgroundPriority(() =>
          readKnownPositions(wallet, addresses, { pnl: false }),
        )
      ).positions,
    followers: listRangeFollowers,
    exits: listPositionExits,
    operations: (wallet, position) =>
      operationsForPositions(wallet, [position]),
    getOperation: (id, wallet) => get<Operation>("operation", id, wallet),
    plan: (rule, grant, settings, options) =>
      withRpcExecutionPriority(() =>
        planFeesAboveClaim(
          rule,
          grant,
          settings,
          Date.now(),
          undefined,
          options,
        ),
      ),
    inRangeQuote: (mint, amountAtomic, settings) =>
      quoteInRangeSale(mint, amountAtomic, settings),
    tipLamports: estimatedTipLamports,
    execute: (op, grant, beforeSign) =>
      withRpcExecutionPriority(() =>
        executeStoredOperation(
          op.id,
          op.wallet,
          grant,
          reviewHash(op),
          beforeSign,
        ),
      ),
    cancel: (id, wallet, onlyIf) => cancelOperation(id, wallet, { onlyIf }),
    planFlip: (rule, grant, settings, flip) =>
      withRpcExecutionPriority(() => planEdgeFlip(rule, grant, settings, flip)),
    planReinvest: (rule, grant, settings, deposit) =>
      withRpcExecutionPriority(() =>
        planFeesReinvest(rule, grant, settings, deposit),
      ),
    hydrate: (op) => reconcile(op, false),
    release: async (claim) => {
      const stored = await get<Operation>("operation", claim.id, claim.wallet);
      if (!stored || stored.details.feesAboveSettled === true) return;
      await replace("operation", stored.id, stored.wallet, stored, {
        ...stored,
        details: { ...stored.details, feesAboveSettled: true },
      });
    },
    finalized: async (signatures) => {
      if (!signatures.length) return false;
      const statuses = await rpc().getSignatureStatuses(signatures, {
        searchTransactionHistory: true,
      });
      return (
        statuses.value.length === signatures.length &&
        statuses.value.every(
          (status) =>
            !!status &&
            !status.err &&
            status.confirmationStatus === "finalized",
        )
      );
    },
    receipts: receiptTokenAmounts,
    // Background work, as the positions' read.
    balance: (wallet, mint, minSlot, accounts) =>
      withRpcBackgroundPriority(() =>
        accounts
          ? heldInAccounts(rpc(), wallet, mint, accounts, minSlot)
          : heldAtomic(rpc(), wallet, mint, minSlot),
      ),
    createSale: (sale) => create("operation", sale.id, sale.wallet, sale),
    startSale: startRecovery,
    recoveryActive: isRecoveryActive,
    notify,
    audit: appendAudit,
    log: (message) => console.log(message),
    ...overrides,
  });
}
