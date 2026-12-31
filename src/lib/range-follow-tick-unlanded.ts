/** tick: a move that did not land, refused by the price or failed. */
import {
  followSidesHalfRefusedText,
  moveRefusedAfterSetup,
  priceMovedRangeText,
  sideLiquidityLanded,
} from "./opening-reanchor";
import { QUOTE_NAME, ruleQuote } from "./quote";
import { cancelOperation } from "./operation-recovery";
import { gridName } from "./auto-grid-policy";
import {
  GRID_HALF_REDO_MAX,
  GRID_UNLANDED_PAUSE_AT,
  gridHalfMark,
  gridUnlandedRun,
  FOLLOW_REFUSED_STREAK_ALERT,
  followRefusedRetryMs,
} from "./range-follow-policy";
import { logSwallowed } from "./diagnostic-log";
import { countOf } from "./plural";
import type { Operation } from "./types";
import { gridPaid, landingCost } from "./range-follow-book";
import { SOL_USD_MISSING_UNLANDED } from "./range-follow-fees";
import { settlePending } from "./range-follow";
import {
  RETRY_MARK,
  followNotice,
  RETRIES_ALONE,
  gridHalfHeadline,
  refusedRetryMark,
  sendLanded,
} from "./range-follow-notices";
import { jobs, stamp, update } from "./range-follow-state";
import { gridUnlandedPause, unlandedRunOf } from "./range-follow-tick-helpers";
import type { TickContext } from "./range-follow-tick-context";

/** The move was refused by the program because the price left its
 * tolerance while it was in flight: nothing moved. Settled, booked and told;
 * the next attempt comes from a fresh observation. */
export async function refusedSend(ctx: TickContext, op: Operation) {
  const { id, job, trace } = ctx;
  const rule = ctx.rule!;
  try {
    await settlePending(rule);
  } catch (error) {
    logSwallowed("range-follow:tick#1", error);
    return;
  }
  if (jobs.get(id) !== job) return;
  // An Auto Grid's book takes what this send paid (the refused
  // transaction, and the side of a half rebalance that landed), as it
  // takes a landing's; the dollar world at the verified SOL price,
  // waited for like a landing's (the operation stays linked meanwhile:
  // nothing new is built or sent).
  const cost = await landingCost(
    job,
    rule,
    op,
    trace,
    SOL_USD_MISSING_UNLANDED,
  );
  if (!cost) return;
  await cancelOperation(op.id, rule.wallet);
  const refused = (rule.refusedSends ?? 0) + 1;
  const signature = [...op.steps]
    .reverse()
    .find((step) => step.signature)?.signature;
  // The pool's new accounts went out first, in a transaction of their
  // own, and landed: they stay, paid, for the next attempt.
  const setup = moveRefusedAfterSetup(op);
  // One side of a rebalance cut in two sides had landed: the position
  // is consistent but half rebalanced, and the rebalance is redone
  // below (halfRebalance) from a fresh read of the position, never
  // abandoned. An attempt to finish it that is refused too (even with
  // nothing confirmed) counts as one of its few tries.
  const half = !!followSidesHalfRefusedText(op);
  // The grid's brake on paid sends that do not land (gridUnlandedRun):
  // only a send that reached the chain counts; the owner's own request
  // counts in the run but never pauses it.
  const run =
    rule.grid && sendLanded(op)
      ? gridUnlandedRun(rule.unlandedRun, Date.now(), half)
      : undefined;
  const brake = !!run?.brake && !op.input.rebalanceNow;
  const redoes = half && !op.input.rebalanceNow;
  const halfMark =
    (half || op.input.finishHalf === true) && !op.input.rebalanceNow
      ? gridHalfMark(rule.halfRebalance, Date.now())
      : undefined;
  const paid = half
    ? "só a taxa de rede da transação recusada foi paga (o outro lado já tinha entrado)"
    : setup
      ? "foram pagas as taxas de rede e o aluguel das contas novas da pool (bin arrays), que já ficam criadas para a próxima tentativa"
      : "só as taxas de rede foram pagas";
  trace.refusedSends = refused;
  // Proven failed (settled above): the next attempt needs only a
  // fresh observation that still asks for the move, a few seconds
  // from now (followRefusedRetryMs), not the minute after a move.
  const retryMs = followRefusedRetryMs(refused);
  const released = await update(rule, {
    state: "watching",
    pendingOperation: undefined,
    refusedSends: refused,
    refusedAt: stamp(),
    ...(run ? { unlandedRun: unlandedRunOf(run) } : {}),
    ...(rule.grid
      ? { grid: gridPaid(rule.grid, op, ruleQuote(rule), cost.solUsd) }
      : {}),
    ...(halfMark ? { halfRebalance: halfMark } : {}),
    message: half
      ? redoes
        ? halfMark!.tries > GRID_HALF_REDO_MAX
          ? `Um lado do rebalanceamento entrou e o outro foi recusado porque o preço andou (${refused} seguidos); a liquidez está toda na pool. Já foram ${halfMark!.tries - 1} tentativas de terminar o rebalanceamento: não insisto só para terminar. Se o gatilho de preço ainda pedir, ele tenta, até ${GRID_UNLANDED_PAUSE_AT} envios seguidos sem entrar (ou 1 hora); aí o ${gridName(rule.grid)} pausa.`
          : `Um lado do rebalanceamento entrou e o outro foi recusado porque o preço andou (${refused} seguidos); a liquidez está toda na pool. Refaço o rebalanceamento a partir da posição como ficou, com leitura nova, em ${Math.round(retryMs / 1000)} s.`
        : `Um lado do rebalanceamento entrou e o outro foi recusado porque o preço andou; a liquidez está toda na pool. Não repito o seu pedido sozinho: peça Rebalancear agora de novo para refazer o que falta.`
      : `O preço andou mais que a tolerância durante o envio e a rede recusou o movimento (${refused} seguidos); a faixa não mudou${setup ? " (as contas novas da pool já ficaram criadas)" : ""}; ${op.input.belowFloorExit ? "não repito: a redistribuição abaixo do piso sai uma vez e só um movimento real a rearma." : refusedRetryMark(refused)}`,
  });
  if (!released) return;
  if (brake) {
    trace.outcome = "unlanded-sends-pause";
    await gridUnlandedPause(released, run!);
    return;
  }
  trace.outcome = "refused-send-retry";
  trace.retryInMs = retryMs;
  // The read that decides comes right when the spacing ends.
  job.fallbackMs = retryMs + 250;
  // Each refused send paid its fees: the owner is told of every one,
  // with how many more it may cost before it stops.
  followNotice(
    rule,
    "follow-failed",
    half
      ? "Acompanhamento: rebalanceamento feito pela metade"
      : op.input.rebalanceNow
        ? "Rebalancear agora: o preço andou durante o envio"
        : op.input.belowFloorExit
          ? "Acompanhamento: o preço andou durante o envio da redistribuição abaixo do piso"
          : "Acompanhamento: o preço andou durante o envio, vou tentar de novo",
    [
      half
        ? `O rebalanceamento foi feito em duas transações (o lado do token e o lado do ${QUOTE_NAME[ruleQuote(rule)]}): um lado entrou e o outro foi recusado porque o preço andou além da tolerância.`
        : "O preço andou mais que a tolerância enquanto o movimento era enviado, e a rede o recusou.",
      half
        ? `A liquidez está toda na pool, sem nada parado na carteira; ${paid}.`
        : `A faixa e a liquidez ficaram como estavam; ${paid}.`,
      ...(op.input.rebalanceNow
        ? [
            half
              ? "Era o seu pedido de Rebalancear agora: não repito sozinho num preço que você não viu. Para terminar o rebalanceamento, peça de novo e veja a prévia no preço de agora. O monitoramento continua; os limites de gastos permanecem válidos."
              : "Era o seu pedido de Rebalancear agora: não repito sozinho num preço que você não viu. Peça de novo para ver a prévia no preço de agora. O monitoramento continua; os limites de gastos permanecem válidos.",
          ]
        : op.input.belowFloorExit
          ? [
              "Era a redistribuição automática abaixo do piso: ela sai uma vez e não repito esta. Volta a valer depois de um movimento real (rebalanceamento ou faixa refeita) e de uma nova saída pelo piso. O monitoramento continua; os limites de gastos permanecem válidos.",
            ]
          : half
            ? [
                halfMark!.tries > GRID_HALF_REDO_MAX
                  ? `Já foram ${halfMark!.tries - 1} tentativas de terminar o rebalanceamento e não insisto só para terminar: se o gatilho de preço ainda pedir, ele tenta, até ${GRID_UNLANDED_PAUSE_AT} envios seguidos sem entrar (ou 1 hora), e aí o ${gridName(rule.grid)} pausa. O monitoramento continua; os limites de gastos permanecem válidos.`
                  : `Refaço o rebalanceamento a partir da posição como ficou em ${Math.round(retryMs / 1000)} s, com leitura nova do preço; pode custar até 2 transações por tentativa (${countOf(refused, "envio recusado", "envios recusados seguidos")}). Não precisa fazer nada nem tocar em Resolver pendência. O monitoramento continua; os limites de gastos permanecem válidos.`,
              ]
            : [
                `Tento de novo sozinho em ${Math.round(retryMs / 1000)} s, se o preço ainda pedir o movimento (${countOf(refused, "envio recusado", "envios recusados seguidos")}). O monitoramento continua; os limites de gastos permanecem válidos.`,
              ]),
      // A long streak is no longer one unlucky tick: the owner may
      // want to stop paying fees for it (the spacing keeps growing).
      ...(refused >= FOLLOW_REFUSED_STREAK_ALERT
        ? [
            rule.grid
              ? `Já são ${refused} envios recusados seguidos: o preço anda mais rápido que o envio. Com ${GRID_UNLANDED_PAUSE_AT} seguidos sem entrar (ou 1 hora), o ${gridName(rule.grid)} pausa sozinho; para parar antes, pause-o no card da posição.`
              : `Já são ${refused} envios recusados seguidos: o preço anda mais rápido que o envio. Se preferir parar de pagar taxas por isso, pause o acompanhamento no card da posição.`,
          ]
        : []),
    ],
    signature,
    {
      level: "warning",
      subject: `${rule.position}:refused:${op.id}`,
      // An Auto Grid's half rebalance that it finishes by itself: the
      // short line (the long words when the owner has something to do
      // or to weigh: his own request, the tries spent, a long streak).
      ...(rule.grid &&
      redoes &&
      halfMark!.tries <= GRID_HALF_REDO_MAX &&
      refused < FOLLOW_REFUSED_STREAK_ALERT
        ? {
            headline: gridHalfHeadline(`${Math.round(retryMs / 1000)} s`),
          }
        : {}),
      // Sent again by itself: a step of the movement, without sound. The
      // owner's own request, the redistribution made once, the tries spent
      // and a long streak are his to weigh: they ring.
      ...(!op.input.rebalanceNow &&
      !op.input.belowFloorExit &&
      (!half || (redoes && halfMark!.tries <= GRID_HALF_REDO_MAX)) &&
      refused < FOLLOW_REFUSED_STREAK_ALERT
        ? RETRIES_ALONE
        : { move: "end" as const }),
    },
  );
  return;
}

/** The move failed for good (not refused by the price): settled, booked,
 * retried in a minute (a half rebalance is finished from the position as it
 * stands). */
export async function failedMove(ctx: TickContext, op: Operation) {
  const { id, job, trace } = ctx;
  const rule = ctx.rule!;
  // Rebuild only after failure is definitive. A missing signature is never
  // permission to create another operation with the same capital.
  try {
    await settlePending(rule);
  } catch (error) {
    logSwallowed("range-follow:tick#2", error);
    return;
  }
  if (jobs.get(id) !== job) return;
  // What it paid goes into an Auto Grid's book, as for a refusal.
  const cost = await landingCost(
    job,
    rule,
    op,
    trace,
    SOL_USD_MISSING_UNLANDED,
  );
  if (!cost) return;
  await cancelOperation(op.id, rule.wallet);
  // The price left the move's tolerance: nothing to check, said as
  // what it is (the only notice of it: operation-recovery keeps its
  // own quiet).
  const priceMoved = priceMovedRangeText(op);
  const attempt = (rule.failures || 0) + 1;
  // A rebalance cut in two sides (sides): one landed, the other did
  // not. The liquidity is all in the pool and consistent; the next
  // build reads the position as it is and sends what is left. Only a
  // side that moved liquidity counts: a confirmed step that only
  // prepared accounts left nothing half done.
  const oneSide =
    op.input.reshapeMode === "sides" && op.steps.some(sideLiquidityLanded);
  // The grid's brake on paid sends that do not land, as for a refusal.
  const run =
    rule.grid && sendLanded(op)
      ? gridUnlandedRun(rule.unlandedRun, Date.now(), oneSide)
      : undefined;
  const brake = !!run?.brake && !op.input.rebalanceNow;
  // Half done: the rebalance is finished on the next fresh read after
  // the backoff, even if the price has gone back under the trigger
  // meanwhile (gridHalfRedoDue), while its tries last. The owner's own
  // request is not redone behind his back.
  const halfMark =
    (oneSide || op.input.finishHalf === true) && !op.input.rebalanceNow
      ? gridHalfMark(rule.halfRebalance, Date.now())
      : undefined;
  const redoes = !!halfMark && halfMark.tries <= GRID_HALF_REDO_MAX;
  const released = await update(rule, {
    state: "watching",
    pendingOperation: undefined,
    failures: attempt,
    retryAfter: new Date(Date.now() + 60_000).toISOString(),
    lastMoveAt: stamp(),
    ...(run ? { unlandedRun: unlandedRunOf(run) } : {}),
    ...(rule.grid
      ? { grid: gridPaid(rule.grid, op, ruleQuote(rule), cost.solUsd) }
      : {}),
    ...(halfMark ? { halfRebalance: halfMark } : {}),
    message: oneSide
      ? redoes
        ? `Um lado do rebalanceamento foi feito e o outro falhou; a liquidez está toda na pool. Leio a posição como ficou e refaço o rebalanceamento a partir dela, em uma ${RETRY_MARK}`
        : halfMark
          ? `Um lado do rebalanceamento foi feito e o outro falhou; a liquidez está toda na pool. Já foram ${halfMark.tries - 1} tentativas de terminar o rebalanceamento: não insisto só para terminar. Se o gatilho de preço ainda pedir, ele tenta, até ${GRID_UNLANDED_PAUSE_AT} envios seguidos sem entrar (ou 1 hora); aí o ${gridName(rule.grid)} pausa.`
          : `Um lado do rebalanceamento foi feito e o outro falhou; a liquidez está toda na pool. Não repito o seu pedido sozinho: peça Rebalancear agora de novo para refazer o que falta.`
      : priceMoved
        ? `O preço andou mais que a tolerância e a faixa não foi movida; ${RETRY_MARK}`
        : `Transação falhou sem mover a liquidez. Recalculando a faixa para uma ${RETRY_MARK}`,
  });
  if (released && brake) {
    trace.outcome = "unlanded-sends-pause";
    await gridUnlandedPause(released, run!);
    return;
  }
  if (priceMoved)
    followNotice(
      rule,
      "follow-failed",
      "Acompanhamento: o preço andou, vou tentar de novo",
      [
        priceMoved,
        `O acompanhamento tenta de novo sozinho em 1 minuto (tentativa ${attempt}).`,
        "Não precisa fazer nada.",
      ],
      undefined,
      { level: "warning", ...RETRIES_ALONE },
    );
  else if (oneSide)
    followNotice(
      rule,
      "follow-failed",
      "Acompanhamento: rebalanceamento feito pela metade",
      [
        `O rebalanceamento foi feito em duas transações: o lado do token ou o do ${QUOTE_NAME[ruleQuote(rule)]} entrou, e a outra transação falhou.`,
        redoes
          ? `A liquidez está toda na pool, sem nada parado na carteira. Leio a posição como ficou e refaço o rebalanceamento a partir dela em 1 minuto (tentativa ${attempt}); pode custar até 2 transações por tentativa.`
          : "A liquidez está toda na pool, sem nada parado na carteira.",
        redoes
          ? "Não precisa fazer nada."
          : halfMark
            ? `Já foram ${halfMark.tries - 1} tentativas de terminar o rebalanceamento e não insisto só para terminar: se o gatilho de preço ainda pedir, ele tenta, até ${GRID_UNLANDED_PAUSE_AT} envios seguidos sem entrar (ou 1 hora), e aí o ${gridName(rule.grid)} pausa. O monitoramento continua; os limites de gastos permanecem válidos.`
            : "Era o seu pedido de Rebalancear agora: não repito sozinho num preço que você não viu. Para terminar o rebalanceamento, peça de novo e veja a prévia no preço de agora. O monitoramento continua; os limites de gastos permanecem válidos.",
      ],
      undefined,
      {
        level: "warning",
        // The short line only while it finishes by itself.
        ...(rule.grid && redoes ? { headline: gridHalfHeadline("1 min") } : {}),
        ...(redoes ? RETRIES_ALONE : { move: "end" as const }),
      },
    );
  else
    followNotice(rule, "follow-failed", "Acompanhamento: movimento falhou", [
      "A transação falhou sem mover a liquidez; nova tentativa em 1 minuto.",
      `Tentativa ${attempt}; o acompanhamento continua ativo.`,
    ]);
  return;
}
