import { countOf } from "./plural";
import { viewBin, viewTransit } from "./grid-mirror";
import { amountSlippageError, priceMovedError } from "./opening-reanchor";
import {
  BELOW_MINIMUM,
  classifyFollowFailure,
  solShortText,
  type FollowFailure,
  type StandingRefusal,
} from "./follow-failure";
import { QUOTE_DECIMALS, QUOTE_NAME, ruleQuote, type Quote } from "./quote";
import { PublicKey } from "@solana/web3.js";
import { SimulationRejected } from "./transaction-rpc";
import { rpc } from "./meteora";
import { createOperation } from "./execution";
import {
  BelowFloorLeftoverRefused,
  PriceMovedDuringBuild,
} from "./follow-rebalance";
import {
  FOLLOW_MIN_SHIFT_BINS,
  followOutMinutes,
  type FollowSnapshot,
  type FollowWakeBand,
} from "./range-follow-policy";
import { episodeProgressText, episodeTransitText } from "./auto-grid-episode";
import {
  AUTO_GRID_MAX_BINS,
  autoGridBlockRetryText,
  autoGridEpisodePauseText,
  autoGridTriggerFor,
  autoGridTriggerLabel,
  autoGridTriggerMoves,
  episodeProgress,
  gridName,
  gridNoticeFlags,
  type AutoGridEpisode,
} from "./auto-grid-policy";
import {
  estimateFollowMoveCostLamports,
  FOLLOW_FEE_ATTEMPTS,
  followBudgetDay,
  followCostReservation,
} from "./range-follow-budget";
import Decimal from "decimal.js";
import { followRefusedRetryMs } from "./range-follow-policy";
import { estimatedTipLamports } from "./transaction-delivery";
import { notify, type NotificationEvent } from "./notify";
import {
  completedHeadline,
  poolBinPrice,
  priceMove,
  ptSignedAmount,
  rebalancedHeadline,
} from "./grid-notice";
import { logSwallowed } from "./diagnostic-log";
import {
  belowFloorExitDone,
  belowFloorExitRefusal,
  rebalanceNowHoldRefusal,
  SIDES_BELOW_RANGE_MESSAGE,
} from "./rebalance-now";
import { followWaitingText, isFollowWaitingText } from "./range-follow-trigger";
import type { Operation, OperationInput, RangeFollowRule } from "./types";
import type { FollowRead, Job } from "./range-follow-state";

/** How Telegram says it (notify.ts): the short line, what is always in sight
 * under it, the folded part, the movement it is a step of, and no sound for
 * what the bot goes on to do by itself. */
type FollowTelegram = Pick<
  NotificationEvent,
  "headline" | "brief" | "fold" | "rangeNow" | "move" | "quiet"
>;
/** A failure the follower goes on from by itself: a step of the movement,
 * over its message and without sound. */
export const RETRIES_ALONE = { move: "step", quiet: true } as const;
export function followEvent(
  rule: RangeFollowRule,
  type: "follow-moved" | "follow-failed" | "range-enter",
  title: string,
  details: string[],
  signature?: string,
  /** A failure the follower handles by itself is not an error to the owner;
   * `subject` keeps a distinct event out of the type's cooldown. */
  options: {
    level?: "info" | "warning" | "error";
    subject?: string;
  } & FollowTelegram = {},
): NotificationEvent {
  const { level: _level, subject: _subject, ...telegram } = options;
  void _level;
  void _subject;
  return {
    ...telegram,
    type,
    wallet: rule.wallet,
    pool: rule.pool,
    position: rule.position,
    level: options.level ?? (type === "follow-failed" ? "error" : "info"),
    title,
    details,
    signature,
    subject:
      options.subject ??
      (type === "follow-moved" ? `${rule.position}:${rule.moves}` : undefined),
    ...gridNoticeFlags(rule.grid),
  };
}
export function followNotice(
  rule: RangeFollowRule,
  ...args: Parameters<typeof followEvent> extends [unknown, ...infer Rest]
    ? Rest
    : never
) {
  notify(followEvent(rule, ...args));
}
/** The Auto Grid's short notice of a rebalance that landed in the range:
 * the way the token's price went from the last reference, its price at the
 * new one and the percent since (grid-notice.ts). */
export function gridRebalanceHeadline(
  rule: RangeFollowRule,
  chain: Pick<FollowRead, "snapshot" | "tokenX" | "tokenY">,
  fromBin: number,
  toBin: number,
  how: { manual?: boolean; finishing?: boolean },
) {
  const { binStep } = chain.snapshot;
  const move = priceMove({
    fromBin,
    toBin,
    binStep,
    poolPrice: poolBinPrice(
      toBin,
      binStep,
      chain.tokenX.decimals,
      chain.tokenY.decimals,
    ),
    quote: ruleQuote(rule),
    pool: { x: chain.tokenX, y: chain.tokenY },
  });
  return how.finishing
    ? completedHeadline(move)
    : rebalancedHeadline(move, how.manual);
}
/** The same on Telegram: what the cycle made (and the fees collected) is the
 * line under it, before the range now. */
export function gridRebuildTelegram(
  rule: RangeFollowRule,
  gain?: string,
  soldNothing = false,
  fees?: string,
): Pick<FollowTelegram, "headline" | "brief"> {
  const made = cycleGainText(rule, gain);
  const line = [
    soldNothing ? "nada vendido" : made ? `ciclo ${made}` : "",
    fees ?? "",
  ]
    .filter(Boolean)
    .join(" · ");
  return {
    headline: { emoji: "🔝", text: "faixa refeita acima do topo" },
    ...(line ? { brief: [line[0].toUpperCase() + line.slice(1)] } : {}),
  };
}
const cycleGainText = (rule: RangeFollowRule, gain?: string) => {
  const quote = ruleQuote(rule);
  return gain === undefined
    ? undefined
    : ptSignedAmount(
        new Decimal(gain)
          .div(new Decimal(10).pow(QUOTE_DECIMALS[quote]))
          .toNumber(),
        quote,
      );
};
/** The range the chain read says, as a notice's `rangeNow`. Bins and tokens
 * are both the rule's view (grid-mirror.ts), where the token is X: its price
 * and its market cap read the same as in the real pool. */
export const noticeRange = (
  chain: Pick<FollowRead, "tokenX" | "tokenY" | "snapshot">,
): NonNullable<FollowTelegram["rangeNow"]> => ({
  minBin: chain.snapshot.minBin,
  maxBin: chain.snapshot.maxBin,
  activeId: chain.snapshot.activeId,
  pool: {
    binStep: chain.snapshot.binStep,
    x: { ...chain.tokenX, symbol: "" },
    y: { ...chain.tokenY, symbol: "" },
  },
});
/** Above the top: everything sold and the range rebuilt at the price, with
 * what the closed cycle made (atomic units of the quote), when known. */
export function gridRebuildHeadline(
  rule: RangeFollowRule,
  gain?: string,
  soldNothing = false,
) {
  const made = cycleGainText(rule, gain);
  return {
    emoji: "🔝",
    text: `: refez a faixa acima do topo${soldNothing ? " (nada vendido)" : made ? ` · ciclo ${made}` : ""}`,
  };
}
/** One side of a rebalance landed: the follower finishes it by itself (only
 * while its tries last: GRID_HALF_REDO_MAX), each try up to its two sides. */
export const gridHalfHeadline = (when: string) => ({
  emoji: "⏳",
  text: `: rebalanceou pela metade, termino sozinho em ${when} · até 2 transações por tentativa`,
});
/** Under the floor: the same range, only the token spread again. */
export const GRID_BELOW_FLOOR_HEADLINE = {
  emoji: "↩️",
  text: ": abaixo do piso, redistribuiu o token (sem swap)",
};
/** Failure detail while monitoring continues: the error as it is,
 * except the price leaving the tolerance, never shown as the program's raw
 * error. */
export const followFailureText = (error: unknown) =>
  !(error instanceof Error)
    ? "Erro desconhecido."
    : priceMovedError(error.message)
      ? "O preço andou mais que a tolerância do movimento."
      : error.message;
/** A move that could not be built because the price moved meanwhile, with
 * nothing signed: the builder read two different active bins
 * (PriceMovedDuringBuild), or the simulation of the unsigned transaction
 * was refused by the program's bin-slippage check (6004). By type and
 * program code, never by the words of a message. Only the caller knows
 * that nothing was signed (the build threw, or the stored operation proves
 * it: releaseUnsignedMove). */
export const priceMovedBeforeSigning = (error: unknown) =>
  error instanceof PriceMovedDuringBuild ||
  (error instanceof SimulationRejected && priceMovedError(error.message));
const PRICE_RACE_DELAYS_MS = [
  2_000, 2_000, 5_000, 5_000, 10_000, 10_000, 20_000,
];
const PRICE_RACE_MAX_DELAY_MS = 30_000;
export const priceRaceDelayMs = (attempts: number) =>
  PRICE_RACE_DELAYS_MS[attempts - 1] ?? PRICE_RACE_MAX_DELAY_MS;
/** The owner is told once per episode, at the failure that used to pause. */
export const PRICE_RACE_NOTICE_AT = 3;
/** Long episodes keep monitoring but space builds by two minutes. */
export const PRICE_RACE_WINDOW_MS = 10 * 60_000;
export const PRICE_RACE_MIN_ATTEMPTS = 10;
export const PRICE_RACE_MESSAGE =
  "O preço está andando rápido e o movimento ainda não ficou pronto. Nada foi enviado; tentando de novo sozinho.";
/** The episode of builds that can succeed later, by what failed them
 * (nothing signed in any case): the price outran the build, the RPC
 * failed, an account the move uses is not initialized yet, the wallet is
 * short of SOL (follow-failure.ts). */
export type RetryKind = "price" | "rpc" | "account" | "sol";
const RPC_RETRY_MESSAGE =
  "A rede (RPC) falhou enquanto o movimento era montado. Nada foi enviado; tentando de novo sozinho.";
const ACCOUNT_RETRY_MESSAGE =
  "Uma conta que o movimento usa ainda não existe na rede (AccountNotInitialized). Nada foi enviado; tentando de novo sozinho.";
const SOL_RETRY_HEAD = "Falta SOL na carteira para o movimento:";
export type SolShort = Extract<FollowFailure, { kind: "sol-short" }>;
/** What each episode says on the rule and in its first notice. `detail`: the SOL the wallet has
 * and the move needs (solShortText). */
export function retryText(kind: RetryKind, detail?: string) {
  switch (kind) {
    case "rpc":
      return { message: RPC_RETRY_MESSAGE };
    case "account":
      return { message: ACCOUNT_RETRY_MESSAGE };
    case "sol":
      return {
        message: `${SOL_RETRY_HEAD} ${detail ?? "saldo insuficiente para as taxas e o aluguel das contas novas"}. Nada foi enviado; tentando de novo sozinho.`,
      };
    default:
      return { message: PRICE_RACE_MESSAGE };
  }
}
/** What the wallet has and what the move needs, for the owner: the
 * refusal's own numbers when it says them; otherwise the balance read now
 * and, as a floor, the fees of one attempt. Never throws. */
export async function solShortDetail(rule: RangeFollowRule, failure: SolShort) {
  let available = failure.availableLamports;
  if (available === undefined)
    try {
      available = BigInt(
        await rpc().getBalance(new PublicKey(rule.wallet), "confirmed"),
      );
    } catch (error) {
      logSwallowed("range-follow:solShortDetail", error);
      /* said as unread */
    }
  const known = failure.neededLamports;
  return solShortText({
    neededLamports:
      known ??
      estimateFollowMoveCostLamports({
        priorityFeeLamports: rule.priorityFeeLamports,
        tipLamports: estimatedTipLamports(),
      }),
    availableLamports: available,
    atLeast: known === undefined,
    // The dollar world says what the SOL is for (fees and rent); the SOL
    // text is the one it always had.
    ...(ruleQuote(rule) === "USDC" ? { quote: "USDC" as const } : {}),
  });
}
/** What the message of a rebalance cut in two transactions says it is: the
 * token side and the side of the grid's quote (SOL, or USDC in the dollar
 * world). */
export const gridSidesWords = (quote: Quote) =>
  `em duas transações (o lado do token e o lado do ${QUOTE_NAME[quote]}), porque a faixa não cabe em uma`;
/** The Auto Grid's rebalance of the whole range, built unsigned. It is one
 * transaction (the whole range withdrawn and deposited again); when the
 * simulation refuses that one for the compute limit of a transaction (a wide
 * range, a price far from where the last rebalance left it), the same
 * rebalance is built cut at the active bin into its two sides, each one an
 * independent transaction that moves only its own side's liquidity and puts
 * all of it back (position-reshape.ts, "sides"). Nothing else changes: a
 * range that fits keeps its one transaction, byte for byte, and every other
 * refusal (the price outrunning the build, a size limit, the RPC) is the
 * original one. A refusal of the two sides is the compute refusal of the
 * move, counted toward the pause like before (tooLargeRefused). */
export async function createGridRebalance(
  input: OperationInput,
  owner: string,
  trace: Record<string, unknown> = {},
  options: Parameters<typeof createOperation>[3] = {},
) {
  try {
    return await createOperation(input, owner, undefined, options);
  } catch (error) {
    const failure = classifyFollowFailure(error);
    if (failure?.kind !== "too-large" || failure.cause !== "compute")
      throw error;
    trace.sidesFallback = true;
    try {
      return await createOperation(
        { ...input, reshapeMode: "sides" },
        owner,
        undefined,
        options,
      );
    } catch (sidesError) {
      // Under the floor there is one side only: the cut changes nothing, and
      // the refusal is the compute one that asked for it.
      if (
        sidesError instanceof Error &&
        sidesError.message === SIDES_BELOW_RANGE_MESSAGE
      )
        throw error;
      throw sidesError;
    }
  }
}
export const tooLargeLimit = (cause: "size" | "compute") =>
  cause === "size"
    ? "passa do tamanho máximo de 1232 bytes"
    : "passa do limite de computação de 1.4 milhão de unidades";
/** The same move refused this many times in a row by the size or the
 * compute limit of one transaction pauses its rule (tooLargePause): the
 * width is what makes it large, so it is the same move at every build, and
 * retrying it for ever only built and simulated it again every few minutes,
 * with a warning every ten. The refusals before it are confirmed quietly,
 * TOO_LARGE_RETRY_MS apart (a count right at the limit may pass at another
 * read of the pool). */
export const FOLLOW_TOO_LARGE_PAUSE_AT = 3;
export const TOO_LARGE_RETRY_MS = 60_000;
/** Why such a move is held while it is confirmed (the rule's message). */
export const tooLargeReason = (cause: StandingRefusal) =>
  cause === "minimum"
    ? `O movimento foi recusado: ${BELOW_MINIMUM}. Nada foi enviado e a posição está como estava. Confiro de novo em 1 minuto; se for recusado de novo, o acompanhamento pausa e diz o que fazer.`
    : `O movimento não cabe em uma transação da Solana (${tooLargeLimit(cause)}). Nada foi enviado e a posição está como estava. Confiro de novo em 1 minuto; se não couber de novo, o acompanhamento pausa e diz o que fazer.`;
/** The pause of a rule whose move Meteora refuses for a bin under the
 * minimum liquidity: what the position holds is split over too many bins. */
function belowMinimumPause(rule: RangeFollowRule, refusals: number) {
  const width = rule.maxBin - rule.minBin + 1;
  const name = rule.grid ? gridName(rule.grid) : undefined;
  const what = name ? "O rebalanceamento" : "O movimento";
  const way =
    "Para seguir: adicione liquidez à posição e retome, ou feche a posição e abra de novo com menos bins.";
  return {
    message: `${what} foi recusado: ${BELOW_MINIMUM}. ${name ?? "Acompanhamento"} pausado; nada foi enviado e a posição está como estava. ${way}`,
    stop: "pausado: um bin ficaria abaixo da liquidez mínima",
    details: [
      `${what} foi recusado ${refusals} vezes em poucos minutos: ${BELOW_MINIMUM}. Nada foi assinado nem enviado; a posição está como estava.`,
      `Acontece quando o valor da posição é pouco para os ${width} bins da faixa.`,
      way,
    ],
  };
}
/** The pause of a rule whose move does not fit in one transaction: its
 * message and the owner's one notice. The width is what makes the move
 * large (it withdraws every bin of the range and deposits as many), so the
 * way out is a narrower position. An Auto Grid is told it is
 * too wide to rebalance: its rebalance is always the whole range and its
 * rebuild keeps the width, so it cannot work at that width any more. */
export function tooLargePause(
  rule: RangeFollowRule,
  cause: StandingRefusal,
  refusals: number,
) {
  if (cause === "minimum") return belowMinimumPause(rule, refusals);
  const width = rule.maxBin - rule.minBin + 1;
  const limit = tooLargeLimit(cause);
  if (rule.grid) {
    const name = gridName(rule.grid);
    return {
      message: `O ${name} está largo demais para rebalancear em uma transação da Solana: a faixa de ${width} bins ${limit}. ${name} pausado; nada foi enviado e a posição está como estava. Para seguir: feche a posição e abra de novo com uma faixa mais estreita (até ${AUTO_GRID_MAX_BINS} bins).`,
      stop: `pausado: ${name} largo demais para rebalancear`,
      details: [
        `O rebalanceamento da faixa inteira (${width} bins) ${limit}, ${refusals} vezes seguidas: não cabe em uma transação da Solana. Nada foi assinado nem enviado; a posição está como estava.`,
        `O ${name} rebalanceia sempre a faixa inteira e refaz a faixa na mesma largura: nesta largura ele não consegue mais operar.`,
        `Para seguir: feche a posição (Fechar e vender ou Zap Out) e abra de novo com uma faixa mais estreita: até ${AUTO_GRID_MAX_BINS} bins cabem em uma transação, e a abertura mostra a maior largura que cabe no passo da pool.`,
      ],
    };
  }
  return {
    message: `O movimento não cabe em uma transação da Solana: a faixa de ${width} bins ${limit}. Acompanhamento pausado; nada foi enviado e a posição está como estava. Para seguir: saia com o Zap Out e abra de novo com uma faixa mais estreita perto do preço.`,
    stop: "pausado: o movimento não cabe em uma transação",
    details: [
      `O movimento da faixa de ${width} bins ${limit}, ${refusals} vezes seguidas. Nada foi assinado nem enviado; a posição está como estava.`,
      "A largura é o que faz o movimento grande: ele retira de todos os bins da faixa e deposita em outros tantos. Na mesma largura, não cabe em nenhuma tentativa.",
      "Para seguir: saia com o Zap Out e abra de novo com uma faixa mais estreita perto do preço, e ligue o acompanhamento na posição nova.",
    ],
  };
}
/** The run of too-large refusals ended without the pause (the price left
 * the trigger, the move was deferred): told once, in words that do not
 * change, so the notifier keeps one a day for a run that comes back at
 * every crossing of the trigger. The count starts over (tooLargeRefused). */
export function endTooLargeRun(job: Job, rule: RangeFollowRule) {
  const run = job.tooLarge;
  job.tooLarge = undefined;
  if (!run) return;
  const width = rule.maxBin - rule.minBin + 1;
  const name = rule.grid ? gridName(rule.grid) : undefined;
  if (run.cause === "minimum") {
    followNotice(
      rule,
      "follow-failed",
      name
        ? `${name}: a Meteora recusou o rebalanceamento`
        : "Acompanhamento: a Meteora recusou o movimento",
      [
        `${name ? "O rebalanceamento" : "O movimento"} foi recusado: ${BELOW_MINIMUM}. Nada foi assinado nem enviado; a posição está como estava.`,
        `O preço saiu do gatilho antes de eu confirmar: ${name ? `o ${name}` : "o acompanhamento"} segue. Se for recusado ${FOLLOW_TOO_LARGE_PAUSE_AT} vezes em poucos minutos, ${name ? "ele" : "o acompanhamento"} pausa.`,
        "Para seguir sem isso: adicione liquidez à posição, ou feche e abra de novo com menos bins.",
      ],
      undefined,
      { level: "warning", subject: `${rule.position}:below-minimum` },
    );
    return;
  }
  const limit = tooLargeLimit(run.cause);
  followNotice(
    rule,
    "follow-failed",
    name
      ? `${name}: o rebalanceamento não coube em uma transação`
      : "Acompanhamento: o movimento não coube em uma transação",
    [
      `${name ? "O rebalanceamento" : "O movimento"} da faixa de ${width} bins ${limit}. Nada foi assinado nem enviado; a posição está como estava.`,
      `O preço saiu do gatilho antes de eu confirmar: ${name ? `o ${name}` : "o acompanhamento"} segue. Se não couber ${FOLLOW_TOO_LARGE_PAUSE_AT} vezes seguidas, ${name ? "ele" : "o acompanhamento"} pausa.`,
      name
        ? `Para seguir sem isso: feche a posição e abra de novo com uma faixa mais estreita (até ${AUTO_GRID_MAX_BINS} bins cabem em uma transação).`
        : "Para seguir sem isso: saia com o Zap Out e abra de novo com uma faixa mais estreita perto do preço.",
    ],
    undefined,
    { level: "warning", subject: `${rule.position}:too-large` },
  );
}
/** Refusals by the value tolerance (6003) taken for a price race, with no
 * move gone out or landed in between, before they are a standing refusal
 * (follow-repeat.ts: its longer spacing, its one-hour "travado" notice and
 * its notices kept to a few). */
export const FOLLOW_AMOUNT_RACES_MAX = 5;
/** End of the rule's message while a failed move waits to be built again:
 * what tells a later observation that the retry is no longer needed. */
export const RETRY_MARK = "nova tentativa em 1 minuto.";
/** The same end after a send refused by the price: retried within seconds
 * (followRefusedRetryMs), if a fresh observation still asks for the move. */
export const refusedRetryMark = (refused: number) =>
  `nova tentativa em ${Math.round(followRefusedRetryMs(refused) / 1000)} s se o preço ainda pedir.`;
const REFUSED_RETRY_END = /nova tentativa em \d+ s se o preço ainda pedir\.$/;
export const retryPending = (rule: RangeFollowRule) =>
  !!rule.message &&
  (rule.message.endsWith(RETRY_MARK) || REFUSED_RETRY_END.test(rule.message));
// Pool notifications cannot change a pending operation's outcome; only the
// position account (always watched) and the fallback matter until it settles.
export const QUIET_BAND: FollowWakeBand = {
  enterAt: -Infinity,
  moveAt: Infinity,
};
/** What a watching rule awaits, in its own numbers (`binStep` when a read
 * of the pool is at hand: the next observation completes it otherwise). */
export const watchingMessage = followWaitingText;
export const GAP_CHANGED_TITLE = "Acompanhamento: a distância ao preço mudou";
export const SAME_PLACE_TITLE = "Acompanhamento: a faixa ficou onde estava";
/** The time trigger was due, and the builder's own read found the price
 * back near the range: nothing to move, and nothing "racing". */
export const TIME_NOT_DUE_MESSAGE =
  "O tempo fora da faixa tinha passado, mas o preço voltou para perto da faixa na hora de mover. Nada foi enviado.";
/** The same deadline, and the builder's two reads of the pool differed. */
export const TIME_RACE_MESSAGE =
  "O tempo fora da faixa passou, mas o preço mudou enquanto o movimento era calculado. Nada foi enviado; a próxima leitura decide de novo.";
/** What a rule shows while builds the price outran are retried. */
export const raceMessage = (message: string | undefined) =>
  message === PRICE_RACE_MESSAGE ||
  message === RPC_RETRY_MESSAGE ||
  message === TIME_RACE_MESSAGE ||
  message === ACCOUNT_RETRY_MESSAGE ||
  !!message?.startsWith(SOL_RETRY_HEAD);
/** Held while a reshape in blocks of the owner is open on the position. */
export const FOLLOW_RESHAPE_EPISODE_REASON =
  "Movimento adiado: uma redistribuição em blocos desta posição parou no meio. O acompanhamento volta a mover a faixa depois que ela terminar ou for cancelada no histórico.";
/** Held after a move that landed where it was (followNeededOutBins). */
export const SAME_PLACE_WAIT = `Movimento adiado: o topo da faixa nova não ficaria pelo menos ${FOLLOW_MIN_SHIFT_BINS} bins acima do atual. Espera o preço subir mais, para não pagar um movimento à toa.`;
export const FARMING_MESSAGE =
  "Na faixa: farmando. Volta a acompanhar quando o preço sair por cima.";
/** Written by an older release when the vault locked under a running job
 * (engine stop): healed once on the next start with an unlocked grant. */
export const LEGACY_LOCK_PAUSE =
  "Cofre bloqueado. Desbloqueie e retome o acompanhamento.";
/** Only messages written by old automatic error handlers. Owner pauses,
 * TP/SL, closures, cancellation and configured limits are never revived. */
export const legacyFollowFailurePause = (rule: RangeFollowRule) =>
  rule.state === "paused" &&
  !rule.endedAt &&
  !rule.pausedBy &&
  /^(?:Não foi possível reposicionar com segurança\.|Pausado: (?:o preço seguiu andando|a rede \(RPC\) falhou por|por 10 minutos|o movimento não cabe))/.test(
    rule.message ?? "",
  );
/** Written when the operation a rule waits for was interrupted. */
export const INTERRUPTED_MESSAGE =
  "Execução interrompida. Confira a transação no histórico antes de retomar.";
/** A move stopped while it was built (an engine stop detached its job)
 * before anything of it was signed: nothing was sent, nothing to review. */
export const UNSIGNED_MOVE_STOPPED =
  "O movimento foi interrompido antes de ser assinado (nada foi enviado). A próxima verificação o monta de novo, se o preço ainda pedir.";
export const ENDED_OPENING_MESSAGE =
  "Abertura encerrada como parcial. Conferindo a posição para acompanhar como ela ficou.";
/** Armed on a partial opening that left the range so far below the price
 * that the 5% trigger is one bin of rise away. */
export const HOLE_WATCHING_MESSAGE =
  "Faixa longe do preço após a abertura parcial: move no próximo bin de alta.";
/** Messages an observation may rewrite as what is awaited changes (the
 * clock of the time trigger starting or stopping). */
export const waitingMessage = (rule: RangeFollowRule) =>
  isFollowWaitingText(rule.message) ||
  (rule.message === HOLE_WATCHING_MESSAGE && followOutMinutes(rule) > 0);
export const VAULT_WAIT_MESSAGE =
  "Acompanhamento habilitado. Aguardando desbloqueio do cofre para retomar automaticamente.";
/** What an active rule shows while its job runs (after a vault wait). */
export const stateMessage = (rule: RangeFollowRule) =>
  rule.state === "arming"
    ? "Aguardando confirmação de todo o depósito inicial."
    : rule.state === "moving"
      ? "Reposicionando em uma transação atômica. Aguardando confirmação."
      : rule.deferredReason ||
        (rule.inRangeSince ? FARMING_MESSAGE : watchingMessage(rule));
export const READ_RETRY_MS = 10_000,
  READ_RETRY_MAX_MS = 120_000,
  READ_NOTICE_MS = 10 * 60_000;
/** A transaction of an operation reached the chain and paid its fees:
 * confirmed, or sent and failed on chain (a refusal of the simulation before
 * the send never left; an expired one never landed). */
const stepLanded = (step: Operation["steps"][number]) =>
  !!step.signature &&
  !!step.submittedAt &&
  (step.status === "confirmed" || step.status === "failed");
/** An operation of the follower had a transaction reach the chain (it paid,
 * whatever became of it). */
export const sendLanded = (op: Operation) =>
  [...op.steps, ...(op.previousAttempts ?? [])].some(stepLanded);
/** What an operation of the follower paid on chain (network fees with the
 * priority fee, and tips): lamports as a string. Each transaction from its
 * receipt when read; one that landed without its receipt read yet, at what
 * it was built to pay (the network fee, the priority fee and the tip of the
 * delivery). A transaction the program refused or that failed on chain paid
 * its fees too (a send refused by the price, the side of a rebalance that
 * did not land): it counts like one that confirmed. */
export function followPaidLamports(op: Operation) {
  let total = 0n;
  const receipts = new Set<string>();
  for (const event of op.events ?? []) {
    if (receipts.has(event.signature)) continue;
    receipts.add(event.signature);
    if (Number.isSafeInteger(event.feeLamports) && event.feeLamports > 0)
      total += BigInt(event.feeLamports);
    if (Number.isSafeInteger(event.tipLamports) && event.tipLamports! > 0)
      total += BigInt(event.tipLamports!);
  }
  for (const step of [...op.steps, ...(op.previousAttempts ?? [])])
    if (
      (step.status === "confirmed" || stepLanded(step)) &&
      !(step.signature && receipts.has(step.signature))
    )
      total += BigInt(
        Math.max(step.feeLamports || 0, 5000) +
          (op.input.priorityFeeLamports || 0) +
          (op.delivery?.tipLamports || 0),
      );
  return total.toString();
}
/** What an Auto Grid shows while it watches the range. */
export function gridWatchingMessage(
  rule: RangeFollowRule,
  snapshot: FollowSnapshot,
): string {
  const grid = rule.grid!;
  if (snapshot.activeId < rule.minBin) {
    if (belowFloorExitDone(rule))
      return `${gridName(grid)}: abaixo do piso, tudo em token. Já redistribuí na mesma faixa; espero um movimento real (rebalanceamento ou faixa refeita) para rearmar. Nada mais é comprado; espera o preço voltar à faixa.`;
    const why = belowFloorExitRefusal(rule, snapshot);
    return why
      ? `${gridName(grid)}: abaixo do piso. Nada mais é comprado; espera o preço voltar à faixa (${why})`
      : `${gridName(grid)}: abaixo do piso, tudo em token. Redistribui sozinho na mesma faixa, sem swap, uma vez; depois só um movimento real rearma. Espera o preço voltar.`;
  }
  const t = autoGridTriggerFor(
    rule,
    grid.lastBin,
    snapshot.binStep,
    grid.settings,
    grid.lastDirection,
  );
  const m = autoGridTriggerMoves(t, grid.lastBin, snapshot.binStep);
  const pct = (v?: number) => (v === undefined ? "" : ` (${v.toFixed(1)}%)`);
  const parts = [
    t.downBin !== undefined
      ? `bin ${viewBin(rule, t.downBin)}${pct(m.downPercent)} na queda`
      : undefined,
    t.upBin !== undefined
      ? `bin ${viewBin(rule, t.upBin)}${pct(m.upPercent)} na alta`
      : undefined,
  ].filter(Boolean);
  // Legacy rules keep their exact words ("gatilho de 40%"); the price
  // trigger says what it means in price.
  const trigger =
    grid.settings.triggerMode === "price"
      ? `gatilho em preço: ${autoGridTriggerLabel(grid.settings)}`
      : `gatilho de ${grid.settings.triggerPercent}%`;
  return `${gridName(grid)} na faixa (${trigger}): rebalanceia no ${parts.join(" ou no ") || "topo"}. Acima do topo, refaz a faixa.`;
}
export const transitWords = (
  rule: RangeFollowRule,
  episode: AutoGridEpisode,
  decimals?: { x: number; y: number },
) =>
  episodeTransitText(
    // X the token (a SOL-TOKEN grid's funds are mirrored: grid-mirror.ts).
    viewTransit(rule, episode),
    episode.token ?? {
      decimalsX: decimals?.x ?? 0,
      decimalsY:
        decimals?.y ?? QUOTE_DECIMALS[ruleQuote(rule)] ?? QUOTE_DECIMALS.SOL,
      symbolX: "token",
    },
    QUOTE_NAME[ruleQuote(rule)],
  );
export const blocksWords = (episode: AutoGridEpisode) => {
  const { total } = episodeProgress(episode);
  return `${total} bloco${total === 1 ? "" : "s"}`;
};
/** The blocks the episode's cap of paid sends counts (never fewer than a
 * plan of it had). */
export const episodeBlocks = (episode: AutoGridEpisode) =>
  Math.max(episode.blocks ?? 0, episodeProgress(episode).total);
/** "1 de 2 blocos prontos", of the whole movement: a new plan holds only the
 * blocks still to do, and its own count would start again from zero. */
export function episodeReadyText(episode: AutoGridEpisode) {
  const total = episodeBlocks(episode);
  const { done, total: planned } = episodeProgress(episode);
  const ready = Math.max(0, total - (planned - done));
  return `${ready} de ${countOf(total, "bloco pronto", "blocos prontos")}`;
}
/** The movement in blocks under way, in the one message it has on Telegram:
 * "⏳ PAIR · refazendo a faixa / 1 de 2 blocos prontos". */
export const episodeTelegram = (
  episode: AutoGridEpisode,
  /** What else is said on that line ("um não entrou, repito"). */
  also?: string,
) =>
  ({
    headline: {
      emoji: "⏳",
      text: episode.kind === "rebuild" ? "refazendo a faixa" : "rebalanceando",
    },
    brief: [`${episodeReadyText(episode)}${also ? ` · ${also}` : ""}`],
    move: "step",
  }) satisfies FollowTelegram;
/** How it went, for the folded part of its end: the blocks, how many
 * transactions they took when some had to be sent again, and the wallet. */
export function episodeEndedLine(episode: AutoGridEpisode, left?: string) {
  const total = episodeBlocks(episode);
  return [
    `${countOf(total, "bloco", "blocos")}${episode.sends > total ? ` em ${countOf(episode.sends, "envio", "envios")}, porque o preço andou` : ""}.`,
    left ?? "Nada ficou na carteira.",
  ];
}
/** The rule's message while an episode runs. */
export const episodeMessage = (
  rule: RangeFollowRule,
  episode: AutoGridEpisode,
) =>
  `${gridName(rule.grid)} ${episode.kind === "rebuild" ? "refazendo a faixa" : "rebalanceando"} em blocos (${episodeProgressText(episode)}), sem swap, no mesmo endereço. Se um bloco falhar, tento de novo sozinho, ${autoGridBlockRetryText(episodeBlocks(episode))}.`;
/** The episode's funds in the wallet, said by a pause that is not the
 * episode's own (the global pause, the owner's cancel): empty when none. */
export const episodePauseText = (
  rule: RangeFollowRule,
  decimals?: { x: number; y: number },
) =>
  autoGridEpisodePauseText(
    { quote: ruleQuote(rule), solSide: rule.solSide, grid: rule.grid },
    decimals ?? {},
  );
/** Its decimals, for the words of a notice: the stored operation's when there
 * is one, else the read. */
export const episodeDecimals = (
  op: Operation | undefined,
  read?: FollowRead,
) => ({
  x: Number(op?.details.decimalsX ?? read?.tokenX.decimals ?? 0) || 0,
  y: Number(op?.details.decimalsY ?? read?.tokenY.decimals ?? 9) || 9,
});

/** What the tick learns from an episode's send: `linked` runs once a block's
 * operation is linked to the rule (from then on a failure may concern a
 * stored, maybe signed, operation: the tick's own release handles it). */
export type EpisodeHooks = { linked?: (rule: RangeFollowRule) => void };
export function rebalanceNowEndText(
  trace: Record<string, unknown>,
  rule: RangeFollowRule | null,
) {
  const outcome = String(trace.outcome);
  if (outcome === "error") {
    // From the send on (signing, delivery) the transaction may have gone
    // out: not said as "nothing was sent", unless the stored operation
    // proved it never held a signature (the catch released it).
    if (trace.step === "execute" && trace.nothingSigned !== true)
      return `O rebalanceamento pode ter saído: ${followFailureText(trace.error)} Confira o estado da posição (o card mostra "Rebalanceando" se a transação foi enviada) antes de pedir de novo.`;
    const name = gridName(rule?.grid);
    if (trace.error instanceof BelowFloorLeftoverRefused)
      return trace.error.message;
    const failure = classifyFollowFailure(trace.error);
    if (failure?.kind === "too-large")
      return `O ${name} está largo demais para rebalancear em uma transação da Solana (${tooLargeLimit(failure.cause)}${rule ? `: a faixa tem ${rule.maxBin - rule.minBin + 1} bins` : ""}). Nada foi assinado nem enviado. Para seguir: feche a posição e abra de novo com uma faixa mais estreita (até ${AUTO_GRID_MAX_BINS} bins).`;
    if (failure?.kind === "below-minimum")
      return `O rebalanceamento foi recusado: ${BELOW_MINIMUM}. Nada foi assinado nem enviado. Para seguir: adicione liquidez à posição, ou feche e abra de novo com menos bins.`;
    // The simulation saw the pool move between the build and it (6004, or
    // 6003: the rebalance is signed with no drift and exact amounts): said
    // in his words, never the program's code, and asked again at the price
    // of now. A refusal of the build itself keeps its own words below.
    if (
      trace.error instanceof SimulationRejected &&
      (priceMovedError(trace.error.message) ||
        amountSlippageError(trace.error.message))
    )
      return "O preço andou enquanto o rebalanceamento era montado, e a simulação o recusou: ele é feito sem tolerância de preço. Nada foi assinado nem enviado. Abra a prévia de novo para ver e confirmar no preço de agora.";
    return `O rebalanceamento não saiu: ${followFailureText(trace.error)} Nada foi assinado nem enviado; confira a posição antes de pedir de novo.`;
  }
  if (
    outcome === "limit" ||
    outcome === "hook-profile-changed" ||
    outcome.startsWith("rebalance-now")
  )
    return String(trace.reason ?? rule?.message ?? "Nada foi enviado.");
  if (outcome === "episode-fee-token") return String(trace.reason);
  if (outcome === "episode-already-shaped")
    return `A posição já está no formato do ${gridName(rule?.grid)} neste preço: não há o que rebalancear. Nada foi enviado.`;
  if (rule?.grid?.episode)
    return `O rebalanceamento em blocos começou, mas o primeiro bloco ainda não saiu. O ${gridName(rule.grid)} continua sozinho: acompanhe pelo card da posição.`;
  if (["cooldown", "failure-backoff", "price-retry-wait"].includes(outcome))
    return (
      (rule && rebalanceNowHoldRefusal(rule, Date.now())) ??
      "Espere alguns segundos: o motor deixa um intervalo entre uma transação e outra."
    );
  return `Nada foi enviado: o ${gridName(rule?.grid)} não chegou ao rebalanceamento nesta leitura${rule?.message ? ` (${rule.message})` : ""}.`;
}
export const solText = (lamports: bigint | number) =>
  `${new Decimal(lamports.toString()).div(1e9).toDecimalPlaces(4, Decimal.ROUND_UP).toFixed()} SOL`;
/** What the daily budget lacked for this move, and what to do: the owner's
 * limit, so the follower stays paused until he changes it (or the day). An
 * Auto Grid's budget is fixed (AUTO_GRID_FOLLOW_LIMITS, no control changes
 * it): only the turn of the day gives it room again. */
export function budgetShortLines(rule: RangeFollowRule, op: Operation) {
  try {
    const needed = followCostReservation(op);
    const day = followBudgetDay();
    const used = (rule.budgetReservations || [])
      .filter((r) => r.day === day)
      .reduce((n, r) => n + BigInt(r.lamports), 0n);
    const cap = BigInt(
      new Decimal(rule.limits!.dailyBudgetSol).mul(1e9).floor().toFixed(0),
    );
    const lamports = (sol: unknown) => {
      const value = new Decimal(String(sol ?? 0));
      return value.isFinite() && value.gt(0)
        ? BigInt(value.mul(1e9).ceil().toFixed(0))
        : 0n;
    };
    // Modo expander: the wider position account's rent is part of it.
    const position = lamports(op.details.positionRentSol);
    const rent = lamports(op.details.rentEstimateSol) - position;
    const bitmap = lamports(op.details.bitmapExtensionCostSol);
    const arrays = Number(op.details.binArrayCount);
    const parts = [
      ...(position > 0n
        ? [`${solText(position)} de aluguel da posição maior (modo expander)`]
        : []),
      ...(Number.isSafeInteger(arrays) && arrays > 0
        ? [
            `${solText(rent - bitmap)} de aluguel de ${countOf(arrays, "bin array novo", "bin arrays novos")} (contas da pool que a faixa nova ocupa pela primeira vez)`,
          ]
        : rent - bitmap > 0n
          ? [
              `${solText(rent - bitmap)} de aluguel de contas novas da pool que a faixa nova ocupa pela primeira vez`,
            ]
          : []),
      ...(bitmap > 0n
        ? [
            `${solText(bitmap)} de aluguel da extensão do bitmap da pool (faixa fora da área coberta pela pool)`,
          ]
        : []),
    ];
    return [
      `Este movimento reserva até ${solText(needed)}${parts.length ? `, dos quais ${parts.join(" e ")}` : ""}; o resto são as taxas de rede de até ${FOLLOW_FEE_ATTEMPTS} tentativas. Hoje já foram usados ${solText(used)} de ${solText(cap)}.`,
      "Nada foi assinado nem enviado: a posição está como estava.",
      rule.grid
        ? `O orçamento do ${gridName(rule.grid)} é fixo em ${solText(cap)} por dia. Para seguir: espere a virada do dia (meia-noite de Brasília) e retome o ${gridName(rule.grid)} pelo controle dele.`
        : `Para seguir: aumente o orçamento diário no 📈 Acompanhar do card da posição para pelo menos ${solText(used + needed)} e ligue de novo, ou espere a virada do dia (meia-noite de Brasília) e retome.`,
    ];
  } catch (error) {
    logSwallowed("range-follow:budgetShortLines", error);
    return [];
  }
}
