import { countOf } from "./plural";
import { episodeHasTransit } from "./block-episode";
import { logSwallowed } from "./diagnostic-log";
import {
  isSlippageFailure,
  slippageRetryBlockReason,
} from "./slippage-retry-policy";
import { activeBinTolerance } from "./range-follow-policy";
import type { WriteCommand } from "./telegram-commands";
import { pauseReasonOf } from "./auto-grid-policy";
import { OPEN_LINK_NOT_RECOMMENDED } from "./telegram-open-link";
import {
  pairName,
  quote,
  shortAddress,
  userErrorText,
  zapExitMode,
} from "./telegram-format";
import {
  menuData,
  menuOnly,
  operationDetailScreen,
  operationResumable,
  pausedRules,
  replacedOpeningScreen,
  resolvedScreen,
  textScreen,
  type Screen,
  reshapeEpisodeResumeLines,
} from "./telegram-menu";
import { openingTpsl } from "./telegram-prefs";
import { assertReviewHasMinimum } from "./approved-sale";
import {
  readCommands,
  readNotRecommended,
  readReplacedOpenings,
  rememberNotRecommended,
} from "./telegram-store";
import { REANCHOR_MAX_ATTEMPTS } from "./opening-reanchor";
import { SOL } from "./tokens";
import { worldOf } from "./portfolio-world";
import { RefusalError, refusalKind, UNQUOTED_SALE } from "./refusal";
import type {
  Operation,
  Position,
  PositionExitRule,
  RangeFollowRule,
} from "./types";
import {
  type StoredCommand,
  type Wizard,
  type MenuTarget,
  UserError,
} from "./telegram-bot-types";
import {
  PAUSED_BY_GLOBAL_PAUSE,
  LOCKED,
  PREPARING,
} from "./telegram-bot-texts";
import {
  remainingSaleLines,
  resumeStepLines,
  resultHead,
  costLines,
  exitLines,
  depositBinStep,
  retrySlippageBps,
  operationLabel,
  operationEmoji,
} from "./telegram-bot-lines";
import type { BotContext } from "./telegram-bot-context";

/** Reviews the Telegram menu opens (telegram-bot.ts): an opening, resuming
 * automations or an operation, what remains of an exit, a resolved
 * operation and a retry with more slippage. */

const byGlobalPause = (rule: {
  state: string;
  endedAt?: string;
  message?: string;
}) =>
  rule.state === "paused" &&
  !rule.endedAt &&
  // A grid paused in the middle of a rebalance in blocks says what is in
  // the wallet after the global pause's words.
  pauseReasonOf(rule.message) === PAUSED_BY_GLOBAL_PAUSE;
type PausedRule =
  | { kind: "exit"; rule: PositionExitRule; pair: string }
  | { kind: "follow"; rule: RangeFollowRule; pair: string };
const countPaused = (rules: PausedRule[]) => ({
  exits: rules.filter((r) => r.kind === "exit").length,
  followers: rules.filter((r) => r.kind === "follow").length,
});

export function createBotReviews(bot: BotContext) {
  const { d } = bot;
  /** Plan the opening review from the wizard's selection. */
  async function reviewOpen(
    chatId: number,
    w: Wizard,
    messageId: number | undefined,
    retry?: string,
  ) {
    const prefs = await bot.prefsOf();
    const opened = await bot.writeCommand(
      chatId,
      {
        name: "abrir",
        pool: w.pool!.address,
        amountSol: w.selection.amountSol!,
        widthPercent: w.selection.widthPercent,
        strategy: w.selection.strategy,
        follow: w.selection.follow,
        ...(w.selection.follow && w.selection.followTrigger
          ? { followTrigger: w.selection.followTrigger }
          : {}),
        ...(w.selection.tpsl ? { tpsl: openingTpsl(prefs) } : {}),
        ...(w.selection.feesAbove ? { feesAbove: true } : {}),
        ...(w.selection.abovePercent
          ? { abovePercent: w.selection.abovePercent }
          : {}),
      },
      {
        messageId,
        back: [
          [
            { text: "⬅ Voltar", callback_data: menuData.back(w.id) },
            { text: "📊 Início", callback_data: menuData.home() },
          ],
        ],
        ...(retry ? { retry } : {}),
      },
      { wizard: w.id, ...(w.fast ? { fast: true } : {}) },
    );
    if (opened) w.step = "review";
    const open = bot.pendingOf(chatId);
    if (open?.wizard === w.id) w.messageId = open.messageId;
  }
  /** "▶️ Retomar automações": removing the global pause lets every
   * automation sign again, so it keeps a review. */
  async function reviewResume(chatId: number, target: MenuTarget) {
    const engine = d.vault();
    const wallet = engine?.wallet;
    if (!engine || !wallet)
      return bot.show(
        chatId,
        target.messageId,
        textScreen(LOCKED, target.back),
      );
    await bot.replacePending(chatId, target.messageId);
    await bot.register(
      chatId,
      target.messageId,
      {
        review: {
          title: "Retomar automações",
          emoji: "▶️",
          lines: [
            "Remove a pausa global.",
            "TP/SL e acompanhamentos pausados continuam pausados até você retomá-los.",
          ],
        },
        pending: {
          kind: "rule",
          label: "Retomar automações",
          emoji: "▶️",
          settle: true,
          apply: async () => {
            if (!d.resumeAutomations)
              throw new UserError("Indisponível neste engine.");
            await d.resumeAutomations(wallet);
            // The rules the pause stopped stay paused: say how many, with
            // one way to resume them all.
            const paused = pausedRules(
              countPaused(
                await pausedRulesOf(wallet).catch(
                  (error) => (
                    logSwallowed("telegram-bot:reviewResume", error),
                    []
                  ),
                ),
              ),
            );
            return paused
              ? {
                  text: `${resultHead({ emoji: "▶️", label: "Retomar automações" })}\n✅ Pausa global removida.\n${paused.line}`,
                  keyboard: paused.keyboard,
                }
              : "✅ Pausa global removida.";
          },
        },
      },
      wallet,
      { name: "resume" },
      // ⚡ Modo rápido: "▶️ Retomar automações" of "⚠️ Ações" drawn with it.
      { menu: true, fast: await bot.fastTap(wallet, target) },
    );
  }
  /** TP/SL and follow rules the global pause stopped (not ended): the ones
   * the owner turned off, or paused for another reason, stay as they are. */
  async function pausedRulesOf(wallet: string): Promise<PausedRule[]> {
    const [rules, positions] = await Promise.all([
      bot.rulesFor(wallet),
      bot
        .readPositions(wallet)
        .catch(
          (error) => (
            logSwallowed("telegram-bot:pausedRulesOf", error),
            [] as Position[]
          ),
        ),
    ]);
    const pair = (address: string) => {
      const position = positions.find((p) => p.address === address);
      return position ? pairName(position.pool) : shortAddress(address);
    };
    return [
      ...rules.exits.filter(byGlobalPause).map((rule) => ({
        kind: "exit" as const,
        rule,
        pair: pair(rule.position),
      })),
      ...rules.followers.filter(byGlobalPause).map((rule) => ({
        kind: "follow" as const,
        rule,
        pair: pair(rule.position),
      })),
    ];
  }
  /** "▶️ Retomar as N": the panel's resume of each paused rule (TP/SL
   * resume, follow re-enabled with its own strategy, fee and limits). It
   * lets them sign again, so it is a review. */
  async function reviewResumeRules(chatId: number, target: MenuTarget) {
    const engine = d.vault();
    if (!engine)
      return bot.show(
        chatId,
        target.messageId,
        textScreen(LOCKED, target.back),
      );
    const wallet = engine.wallet;
    const rules = await pausedRulesOf(wallet);
    if (!rules.length)
      return bot.show(
        chatId,
        target.messageId,
        textScreen("Nenhuma regra pausada.", target.back),
      );
    await bot.replacePending(chatId, target.messageId);
    const label = (r: PausedRule) =>
      `${r.kind === "exit" ? "🎯" : "📈"} ${r.pair} · ${r.kind === "exit" ? "TP/SL" : "acompanhar"}`;
    const title =
      rules.length === 1 ? "Retomar 1 regra" : `Retomar ${rules.length} regras`;
    await bot.register(
      chatId,
      target.messageId,
      {
        review: { title, emoji: "▶️", lines: rules.map(label) },
        pending: {
          kind: "rule",
          label: title,
          emoji: "▶️",
          settle: true,
          apply: async (grant) => {
            const failed: string[] = [];
            for (const r of rules)
              try {
                if (r.kind === "exit") {
                  if (!d.exits.resume)
                    throw new UserError("Indisponível neste engine.");
                  await d.exits.resume(wallet, r.rule.position, grant);
                } else
                  await d.followers.enable(
                    wallet,
                    grant,
                    r.rule.pool,
                    r.rule.position,
                    r.rule.strategy,
                    r.rule.priorityFeeLamports,
                    r.rule.limits,
                  );
              } catch (error) {
                failed.push(
                  `❌ ${label(r)}: ${userErrorText(error, [bot.currentToken]).slice(0, 80)}`,
                );
              }
            const done = rules.length - failed.length;
            return [
              ...(done
                ? [`✅ ${done} ${done === 1 ? "retomada" : "retomadas"}.`]
                : []),
              ...failed,
            ].join("\n");
          },
        },
      },
      wallet,
      { name: "resumeRules" },
      { menu: true },
    );
  }
  /** One operation's screen (from ⏳ Operações, a position or a bulk card). */
  async function operationDetail(
    chatId: number,
    found: NonNullable<Awaited<ReturnType<typeof bot.locateCommand>>>,
  ): Promise<Screen> {
    const op = await d.getOperation(found.id, found.wallet);
    if (!op)
      return textScreen("Operação não encontrada.", [
        [{ text: "⬅ Operações", callback_data: menuData.ops() }],
      ]);
    const replaced = await replacedOpening(chatId, op, found).catch(
      (error) => (
        logSwallowed("telegram-bot:operationDetail", error),
        undefined
      ),
    );
    if (replaced) return replaced.screen;
    return operationDetailScreen({
      op,
      label: found.label ?? operationLabel(op),
      emoji: found.emoji ?? operationEmoji(op),
      now: d.now(),
      network: d.network(),
      buttons: await bot.operationButtons(chatId, op, found.id),
    });
  }
  /** An opening this bot closed because the price moved, with nothing of
   * it on chain: its screen says what replaced it and how that stands now
   * (read at the tap). Undefined: not one of those. */
  async function replacedOpening(
    chatId: number,
    op: Operation,
    found: NonNullable<Awaited<ReturnType<typeof bot.locateCommand>>>,
  ) {
    if (op.input.action !== "open" || !op.cancelledAt) return undefined;
    const list = await readReplacedOpenings(d.store);
    const entry = list.find(
      (r) => r.opId === op.id && r.wallet === found.wallet,
    );
    if (!entry) return undefined;
    // The last one of the chain: an opening may be planned again a few times.
    let nextId = entry.by;
    for (let hops = 0; nextId && hops < REANCHOR_MAX_ATTEMPTS; hops++) {
      const further = list.find((r) => r.opId === nextId)?.by;
      if (!further) break;
      nextId = further;
    }
    const next = nextId
      ? await d
          .getOperation(nextId, found.wallet)
          .catch(
            (error) => (
              logSwallowed("telegram-bot:replacedOpening", error),
              null
            ),
          )
      : undefined;
    // Replaced by an operation that cannot be read now: nothing is claimed.
    if (nextId && !next) return undefined;
    const last = next ?? op;
    const stored = (await readCommands(d.store)).some(
      (c) => c.id === last.id && c.wallet === found.wallet,
    );
    return {
      replaced: !!next,
      screen: replacedOpeningScreen({
        label: found.label ?? operationLabel(op),
        emoji: found.emoji ?? operationEmoji(op),
        old: op,
        ...(next
          ? {
              next,
              nextRef: await bot.commandRef(chatId, next.id),
              ...(next.status === "completed" && next.input.position
                ? {
                    positionRef: await bot.positionRef(
                      chatId,
                      next.input.position,
                    ),
                  }
                : {}),
            }
          : {}),
        ...(stored ? { retryRef: await bot.commandRef(chatId, last.id) } : {}),
      }),
    };
  }
  /** "▶️ Retomar": a review of the rest of a stopped operation (the panel's
   * "Executar somente o restante"), executed like any other. Discarding
   * the review leaves the operation as it was. */
  async function reviewResumeOperation(
    chatId: number,
    messageId: number | undefined,
    op: Operation,
    found: NonNullable<Awaited<ReturnType<typeof bot.locateCommand>>>,
  ) {
    const engine = d.vault()!;
    await bot.replacePending(chatId, messageId);
    const label = found.label ?? operationLabel(op);
    const emoji = found.emoji ?? operationEmoji(op);
    const confirmed = op.steps.filter((s) => s.status === "confirmed").length;
    await bot.register(
      chatId,
      messageId,
      {
        review: {
          title: `Retomar ${label}`,
          emoji: "▶️",
          lines: op.reshapeEpisode
            ? [...reshapeEpisodeResumeLines(op), ...costLines(op)]
            : [
                op.status === "completed"
                  ? op.input.action === "claim"
                    ? `💱 Retoma a venda para ${(op.quote ?? op.input.quote) === "USDC" ? "USDC" : "SOL"}`
                    : `💱 Retoma a conversão para ${(op.quote ?? op.input.quote) === "USDC" ? "USDC" : "SOL"}`
                  : `📋 Etapas ${confirmed}/${op.steps.length} confirmadas · envia o restante`,
                ...resumeStepLines(op, d.now()),
                ...costLines(op),
              ],
        },
        pending: {
          kind: "operation",
          opId: op.id,
          reviewHash: d.reviewHash(op),
          label,
          emoji,
          keep: true,
          settle: true,
          ...(op.input.position ? { position: op.input.position } : {}),
        },
      },
      engine.wallet,
      undefined,
      { menu: true },
    );
  }
  /** "💱 Revisar conversões": what a paused Zap Out still has to sell,
   * quoted at the current price (the panel's review of the remaining
   * conversions). Shown as a review: nothing is sold before "✅ Executar",
   * and for a manual Zap Out nothing is stored either: a review discarded,
   * expired or failed leaves the operation exactly as it was (its minimum,
   * ▶️ Retomar and this button). Never offered without a minimum for every
   * token. */
  async function reviewRemaining(
    chatId: number,
    messageId: number | undefined,
    source: Operation,
    found: NonNullable<Awaited<ReturnType<typeof bot.locateCommand>>>,
    ref: string,
  ) {
    const engine = d.vault()!;
    const label = found.label ?? operationLabel(source);
    messageId = await bot.show(chatId, messageId, textScreen(PREPARING, []));
    try {
      if (engine.wallet !== found.wallet)
        throw new UserError(
          "A carteira do cofre mudou. Abra a operação de novo.",
        );
      await bot.replacePending(chatId, messageId);
      const { review: op, commit } = await d.reviewRemainingExit!(
        source.id,
        engine.wallet,
        engine.grant,
        !!source.input.exitRuleId,
      );
      // Never "✅ Executar" over a token nobody quoted or with no floor.
      assertReviewHasMinimum(op);
      const sale = remainingSaleLines(op);
      if (!sale) throw new RefusalError("unquoted", UNQUOTED_SALE);
      void bot.audit(
        `Telegram: conversões restantes de ${label} revisadas`,
        { operation: op.id, position: op.input.position },
        "info",
        engine.wallet,
      );
      await bot.register(
        chatId,
        messageId,
        {
          review: {
            title: `Vender o restante · ${label}`,
            emoji: "💱",
            lines: [
              ...exitLines(op),
              ...sale,
              // A reviewed remainder is bound by the minimum shown here.
              "🔒 Só dentro deste mínimo: se o preço cair, a venda pausa",
              ...costLines(op),
            ],
          },
          pending: {
            kind: "operation",
            opId: op.id,
            reviewHash: d.reviewHash(op),
            ...(commit ? { commit } : {}),
            label,
            emoji: found.emoji ?? operationEmoji(op),
            keep: true,
            ...(op.input.position ? { position: op.input.position } : {}),
          },
        },
        engine.wallet,
        undefined,
        { menu: true },
      );
    } catch (error) {
      // Taking a TP/SL sale over pauses that TP/SL first: when the review
      // then fails it stays paused, and the way back is "▶️ Retomar".
      const now = await d
        .getOperation(source.id, engine.wallet)
        .catch(
          (error) => (
            logSwallowed("telegram-bot:reviewRemaining#1", error),
            null
          ),
        );
      const paused =
        !!source.input.exitRuleId &&
        !!now?.input.exitRuleId &&
        (await d.exits
          .list(engine.wallet)
          .then(
            (rules) =>
              rules.find((rule) => rule.id === source.input.exitRuleId)
                ?.state === "paused",
          )
          .catch(
            (error) => (
              logSwallowed("telegram-bot:reviewRemaining#2", error),
              true
            ),
          ));
      const again = refusalKind(error) === "unquoted";
      // The operation's own screen offers the review again.
      await bot.show(
        chatId,
        messageId,
        textScreen(
          [
            `❌ ${bot.failure(error)}`,
            ...(paused
              ? [
                  quote([
                    "⚠️ O TP/SL desta posição ficou pausado e nada foi vendido.",
                    "▶️ Retomar devolve a venda ao TP/SL.",
                  ]),
                ]
              : []),
          ].join("\n"),
          [
            [
              ...(now && paused && operationResumable(now)
                ? [
                    {
                      text: "▶️ Retomar",
                      callback_data: menuData.opResume(ref),
                    },
                  ]
                : []),
              ...(again
                ? [
                    {
                      text: "🔁 Tentar de novo",
                      callback_data: source.input.exitRuleId
                        ? menuData.opReviewGo(ref)
                        : menuData.opReview(ref),
                    },
                  ]
                : []),
            ],
            [
              {
                text: "🔎 Ver operação",
                callback_data: menuData.opDetail(ref),
              },
            ],
            ...menuOnly(),
          ].filter((row) => row.length),
        ),
      );
    }
  }
  /** After "🧹 Resolver pendência" of a partial operation: the position as
   * it stands (read now), with Acompanhar and TP/SL when it is open. */
  async function resolvedView(
    op: Operation,
    found: NonNullable<Awaited<ReturnType<typeof bot.locateCommand>>>,
    chatId: number,
  ): Promise<Screen> {
    const address = op.input.position;
    const positions = address
      ? await bot
          .readPositions(found.wallet)
          .catch(
            (error) => (
              logSwallowed("telegram-bot:resolvedView#1", error),
              null
            ),
          )
      : [];
    const position = positions
      ? positions.find((p) => p.address === address)
      : null;
    const requested =
      op.input.action === "open" &&
      position?.pool.y.mint === SOL &&
      !(Number(op.input.amountX) > 0)
        ? Number(op.input.amountY)
        : NaN;
    // The dollar world asked for US$ (amountY is USDC there).
    const requestedUsd =
      op.input.action === "open" &&
      position &&
      worldOf(position) === "USDC" &&
      !(Number(op.input.amountX) > 0)
        ? Number(op.input.amountY)
        : NaN;
    // The follower and the TP/SL asked for with a partial opening go back
    // to arming when it is ended (operation-recovery): said only for the
    // rules that really did, never for one its owner had paused.
    const { follow: following, tpsl: exiting } = (await d
      .endedOpeningAutomations?.(op)
      .catch(
        (error) => (
          logSwallowed("telegram-bot:resolvedView#2", error),
          undefined
        ),
      )) ?? { follow: false, tpsl: false };
    return resolvedScreen({
      head: resultHead({
        label: found.label ?? operationLabel(op),
        emoji: found.emoji ?? operationEmoji(op),
      }),
      position,
      opening: op.input.action === "open",
      // A reshape in blocks left in the wallet only what its blocks handed
      // back and no later one took (often nothing).
      withdrew:
        op.input.action === "reposition" ||
        (op.input.action === "reshape" &&
          (!op.reshapeEpisode || episodeHasTransit(op.reshapeEpisode))),
      ...(following || exiting
        ? { arming: { follow: following, tpsl: exiting } }
        : {}),
      ...(Number.isFinite(requested) && requested > 0
        ? { requestedSol: requested }
        : {}),
      ...(Number.isFinite(requestedUsd) && requestedUsd > 0
        ? { requestedUsd }
        : {}),
      // What did not enter can be reviewed as a deposit ("➕ Adicionar o
      // restante"), and an empty position is closed by the engine itself.
      ...(op.input.action === "open"
        ? {
            restRef: await bot.commandRef(chatId, op.id),
            emptyCloses: !!d.openingEndsItself,
          }
        : {}),
      ...(address ? { ref: await bot.positionRef(chatId, address) } : {}),
      ...(position
        ? {
            marketCapUsd: await bot
              .capOf(position.pool)
              .catch(
                (error) => (
                  logSwallowed("telegram-bot:resolvedView#3", error),
                  undefined
                ),
              ),
          }
        : {}),
    });
  }
  /** "🔁 Slippage 1%": a new plan of the failed operation with a higher
   * slippage, shown as a review (never signed here). */
  async function reviewSlippage(
    chatId: number,
    messageId: number | undefined,
    id: string,
    retry: string,
  ) {
    const engine = d.vault()!;
    const target: MenuTarget = { messageId, back: menuOnly(), retry };
    messageId = await bot.show(chatId, messageId, textScreen(PREPARING, []));
    target.messageId = messageId;
    try {
      const source = await d.getOperation(id, engine.wallet);
      if (!source || !d.retrySlippage)
        throw new UserError("Operação indisponível.");
      // The button stays on the old card: a source already retried (or no
      // longer a slippage failure) is refused, never planned twice.
      const blocked = slippageRetryBlockReason(source);
      if (blocked) throw new UserError(blocked);
      if (!isSlippageFailure(source))
        throw new UserError("Esta falha não foi de slippage.");
      const bps = retrySlippageBps(source.input.slippageBps);
      if (!bps) throw new UserError("Limite de tolerância de 5% atingido.");
      await bot.replacePending(chatId, messageId);
      const op = await d.retrySlippage(
        id,
        engine.wallet,
        engine.grant,
        d.reviewHash(source),
        bps,
      );
      const stored = (await readCommands(d.store)).find((c) => c.id === id);
      const label = stored?.label ?? operationLabel(op);
      const emoji = stored?.emoji ?? operationEmoji(op);
      const storedCommand = stored?.command as WriteCommand | undefined;
      const notRecommended =
        (storedCommand?.name === "abrir" && !!storedCommand.notRecommended) ||
        (await readNotRecommended(d.store)).includes(source.id);
      if (notRecommended) await rememberNotRecommended(op.id, d.store);
      await bot.register(
        chatId,
        messageId,
        {
          review: {
            title: `${label} · tolerância ${bps / 100}%`,
            emoji,
            lines: [
              ...(notRecommended ? [`⚠️ ${OPEN_LINK_NOT_RECOMMENDED}`] : []),
              `💱 Tolerância ${source.input.slippageBps / 100}% → ${bps / 100}%${
                depositBinStep(source)
                  ? ` · tolerância de ${activeBinTolerance(source.input.slippageBps, depositBinStep(source))} → ${countOf(activeBinTolerance(bps, depositBinStep(source)), "bin", "bins")}`
                  : ""
              }`,
              ...(op.input.zapOut ? exitLines(op) : []),
              ...(zapExitMode(op) ? [zapExitMode(op)!] : []),
              ...costLines(op),
            ],
          },
          pending: {
            kind: "operation",
            opId: op.id,
            reviewHash: d.reviewHash(op),
            label,
            emoji,
            ...(op.input.position ? { position: op.input.position } : {}),
          },
        },
        engine.wallet,
        stored?.command as StoredCommand | undefined,
        { menu: true },
      );
    } catch (error) {
      await bot.show(
        chatId,
        messageId,
        textScreen(`❌ ${bot.failure(error)}`, menuOnly()),
      );
    }
  }
  return {
    reviewOpen,
    reviewResume,
    reviewResumeRules,
    operationDetail,
    replacedOpening,
    reviewResumeOperation,
    reviewRemaining,
    resolvedView,
    reviewSlippage,
  };
}
