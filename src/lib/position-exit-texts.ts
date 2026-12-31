import type { PositionExitDecision } from "./position-exit-policy";

/** Texts and limits of the TP/SL monitor (position-exit.ts): what the
 * owner reads on a rule and in its notices, and the timings its modules
 * share. */

/** Type-only link (that module imports this one): the compiler keeps the
 * literal equal to its constant. */
export const MANUAL_PAUSE_KIND: typeof import("./manual-automation-pause").MANUAL_PAUSE_KIND =
  "manual-pause";
/** Written when the operation a rule waits for was interrupted. */
/** A dollar-world rule is judged by the reference price, in US$: the realizable
 * PnL (a sale quote priced in SOL) is not offered there. */
export const DOLLAR_REALIZABLE =
  "O PnL realizável (descontando o custo da venda) ainda não vale nas pools em dólar (USDC): o TP/SL delas usa o preço de referência, em dólares. Nada foi armado.";
export const INTERRUPTED_MESSAGE =
  "Execução interrompida. Revise a operação vinculada antes de retomar o TP/SL.";
/** An atomic exit whose quote lapsed with its transaction sent and not yet
 * proven expired: the rule waits for that proof before another exit. */
export const LAPSED_EXIT_WAITS =
  "Saída em andamento: a transação enviada não confirmou a tempo. Aguardando a prova de que ela venceu (cerca de um minuto) para montar outra saída.";
/** An exit that failed with nothing done, whose failure is not final yet
 * (or with another attempt that may still land): the rule waits for that
 * proof before another exit. */
export const REVERTED_EXIT_WAITS =
  "Saída em andamento: a transação da saída falhou na rede. Aguardando a rede dar a falha como definitiva (alguns segundos) para montar outra saída.";
/** How long a TP/SL armed by itself on an opening ended as partial waits
 * before its first evaluation: the owner is told when it arms and may
 * pause or change it before anything can be sold. */
export const ENDED_OPENING_GRACE_MS = 60_000;
export const ENDED_OPENING_WATCHING = `Abertura encerrada como parcial. TP/SL ligado sobre a posição como ela ficou; começa a avaliar em ${ENDED_OPENING_GRACE_MS / 1000} s.`;
export const ENDED_OPENING_EMPTY =
  "Abertura parcial: o TP/SL não foi ligado. A posição foi criada, mas nenhum depósito entrou: não há o que proteger.";
export const ENDED_OPENING_UNSEEN =
  "Abertura parcial: o TP/SL não foi ligado. A posição não foi encontrada nas leituras dos últimos minutos; se ela existir, retome o TP/SL para ligá-lo.";
/** A fee-decay exit its own fresh pool read did not confirm: the fees came
 * back (or that read had no data). The PnL never fired it, so the owner is
 * not told the PnL came back inside the limits. */
export const FEE_DECAY_NOT_CONFIRMED =
  "Saída por taxas esfriando não confirmada: na leitura de confirmação as taxas da pool não estavam mais abaixo do limite (voltaram, ou a leitura veio sem dados). A contagem de leituras recomeça; monitoramento mantido.";
/** conflict(): the claim of "taxas ao sair por cima" has a transaction
 * sent that may still land. */
export const FEE_CLAIM_IN_FLIGHT =
  "Gatilho atingido. Aguardando a transação de coleta de taxas já enviada (segundos); a saída começa em seguida.";
/** Past this the wait is no longer a transaction's lifetime: an error. */
export const FEE_CLAIM_WAIT_ERROR_MS = 3 * 60_000;
/** conflict(): an operation of the position was cancelled with signatures
 * that may still land, or none of them can be proven not to. */
export const EXIT_WAITS_CANCELLED =
  "TP/SL aguarda a resolução das assinaturas de uma operação cancelada.";
/** conflict(): an operation of the position is under way. */
export const EXIT_WAITS_PENDING =
  "TP/SL aguarda a operação pendente desta posição.";
/** A TP/SL that `conflict` keeps from evaluating tells the owner once this
 * lasts this long: once per episode, in a type he cannot silence. */
export const EXIT_HELD_NOTICE_MS = 10 * 60_000;
/** A TP/SL whose readings do not find the position, its close not proven,
 * tells the owner once this lasts this long. The closure check proves a
 * real close well before (rule-closure: an absence at a finalized slot past
 * the last activity, the closed history, or two reads 2 min apart). */
export const POSITION_UNSEEN_NOTICE_MS = 5 * 60_000;
/** A TP/SL whose readings keep failing tells the owner once this lasts this
 * long: nothing fires meanwhile. The rules of the wallet that went blind
 * within BLIND_NOTICE_GROUP_MS of each other are told in one notice. */
export const BLIND_NOTICE_MS = 10 * 60_000;
export const BLIND_NOTICE_GROUP_MS = 2 * 60_000;
/** A TP/SL that could not read for at least this long, and less than
 * BLIND_NOTICE_MS (nothing was said while it lasted), tells the owner once
 * the reading is back: for how long no exit could fire. */
export const BLIND_BACK_NOTICE_MS = 2 * 60_000;
export const POSITION_UNSEEN_MESSAGE =
  "Posição não encontrada na última leitura. O TP/SL não avalia enquanto isso e confere se ela foi encerrada; volta a avaliar sozinho quando ela aparecer.";
/** What an ended opening's rule says when the position it would arm on was
 * closed by an operation of the app (paused: the closure check archives
 * it). */
export const POSITION_CLOSED_PAUSE =
  "Posição não encontrada. Confira o histórico antes de retomar.";
/** The completion notice never waits longer than this for the realized
 * result: past it the notice goes out with the trigger's estimate. */
export const EXIT_REALIZED_NOTICE_TIMEOUT_MS = 5_000;
/** Notices of a protective pair that does not complete, due within this
 * long of the first one of the wallet, go out as one; at most
 * PAIR_NOTICE_LINES positions are listed in it. */
export const PAIR_NOTICE_GROUP_MS = 5_000;
export const PAIR_NOTICE_LINES = 12;
/** An exit whose tokens are sold and final, and whose SOL result cannot be
 * proven because a verified receipt came without its costs, is ended as
 * "sold, result not proven" after this long in that state. The proof it
 * lacks cannot arrive (a verified receipt is not read again); the minutes
 * are only a margin for a record still being written. */
export const EXIT_COSTS_UNPROVEN_AFTER_MS = 3 * 60_000;
/** The rule's record of a follower pause to give back is taken up by a new
 * job (a restart) only this long after the trigger that wrote it: giving
 * the follower back belongs to the reading right after the trigger. */
export const FOLLOW_PAUSE_MAX_AGE_MS = 30 * 60_000;
/** What the rule says when such an exit is NOT ended by itself: the SOL
 * of the wallet did not grow in the sale whose costs are unknown. */
export const EXIT_SALE_DOUBT =
  "Tokens vendidos, mas a venda pode não ter rendido SOL: o recibo veio sem os custos e o saldo de SOL não subiu nela. Confira a transação e o saldo; se estiver tudo certo, desligue o TP/SL desta posição para encerrar a regra.";
/** The same when the receipt's SOL delta is no balance change at all: what
 * the sale yielded could not be read. */
export const EXIT_SALE_UNREAD =
  "Tokens vendidos, mas o resultado da venda não pôde ser lido do recibo: o valor de SOL registrado nele não é uma variação de saldo. Confira a transação e o saldo; se estiver tudo certo, desligue o TP/SL desta posição para encerrar a regra.";
/** While an exit waits for the owner in that state he is reminded this
 * often, counted from the last time he was told (on the rule: a restart
 * neither repeats nor skips one). */
export const EXIT_SALE_DOUBT_REMINDER_MS = 6 * 60 * 60_000;
export const EXIT_COMPLETED_UNPROVEN =
  "TP/SL concluído: retirada e venda dos tokens finalizadas. O resultado em SOL não pôde ser comprovado (um recibo veio sem os custos): confira o saldo da carteira e o histórico.";
/** The same ending when the receipt shows that the SOL which came in with
 * a sale is no more than the account rent returned in it. */
export const EXIT_COMPLETED_ONLY_RENT =
  "TP/SL concluído: retirada e venda dos tokens finalizadas. Uma venda não trouxe SOL além do aluguel de conta devolvido (o recibo veio sem os custos): confira o saldo da carteira e o histórico.";
/** An exit whose withdrawal and Zap Out are completed and whose records can
 * never prove it (position-exit-completion `unprovable`) tells the owner,
 * once, after this long in that state: only a margin for a record still
 * being written. */
export const EXIT_UNPROVABLE_AFTER_MS = 3 * 60_000;
/** What the rule says from then on; it is not written again. */
export const EXIT_UNPROVABLE =
  "Saída feita (retirada e Zap Out concluídos), mas os registros não comprovam a venda de todos os tokens, e isso não muda sozinho: o TP/SL não foi dado como concluído. Confira a operação no histórico e o saldo da carteira; se estiver tudo certo, desligue o TP/SL desta posição para encerrar a regra.";
/** At most one audit record per position of a sale quote refused as
 * implausible in this interval. */
export const EXIT_IMPLAUSIBLE_AUDIT_MS = 10 * 60_000;
/** A take profit held for lack of a confirming price tells the owner once
 * it lasted this long, and again no sooner than the repeat interval. */
export const TAKE_PROFIT_HELD_NOTICE_AFTER_MS = 5 * 60_000;
export const TAKE_PROFIT_HELD_NOTICE_EVERY_MS = 60 * 60_000;
/** A rule whose readings carry no PnL to judge (stop loss and take profit
 * cannot fire) tells the owner once it lasted this long, once per episode. */
export const PNL_UNAVAILABLE_NOTICE_AFTER_MS = 10 * 60_000;
export const exitKindLabels: Record<
  Exclude<PositionExitDecision["kind"], "wait" | "unavailable">,
  string
> = {
  "take-profit": "Take profit",
  "stop-loss": "Stop loss",
  "trailing-take-profit": "Trailing take profit",
  "out-of-range": "Saída por tempo fora da faixa",
  "max-age": "Idade máxima da posição",
  "fee-decay": "Saída por taxas esfriando",
  "level-take-profit": "Take profit por nível de preço",
  "level-stop-loss": "Stop loss por nível de preço",
};
