import { defaultExitTriggerLimits } from "./position-exit-policy";
import {
  FOLLOW_GAP_TYPED_MAX,
  FOLLOW_MINUTES_MAX,
  FOLLOW_PERCENT_MAX,
  FOLLOW_PERCENT_MIN,
} from "./range-follow-trigger";
import type { FollowField } from "./telegram-menu";
import { SWEEP_TITLE } from "./telegram-sweep";
import { FAST_OPEN_LABEL } from "./opening-checks";
import type { ReplyMarkup } from "./telegram-api";
import type { Strategy } from "./types";

/** Texts and limits of the Telegram bot (telegram-bot.ts): what the owner
 * reads, and the timings and keys its modules share. */

/** The button of a result that offers a new review of the same command. */
export const RETRY_LABEL = "🔁 Tentar de novo";
export const TELEGRAM_DEFAULTS = {
  zapMaxPriceImpactBps: 300,
  followStrategy: "bidask" as Strategy,
  // TP/SL without a rule: the panel's exit limits.
  exitSlippageBps: defaultExitTriggerLimits.slippageBps,
  exitMaxPriceImpactBps: defaultExitTriggerLimits.maxPriceImpactBps,
};
export const TELEGRAM_RATE_LIMIT = { max: 20, windowMs: 60_000 };
/** Menu navigation taps: browsing must not lock the owner out. */
export const TELEGRAM_NAV_RATE_LIMIT = { max: 60, windowMs: 60_000 };
/** Open wizard, typed-answer and TP/SL selection state per chat. */
export const TELEGRAM_MENU_TTL_MS = 20 * 60_000;
/** Messages older than this are stale (e.g. sent while the engine was off). */
export const TELEGRAM_MAX_MESSAGE_AGE_MS = 120_000;
/** "↩ Desfazer" window of a rule change applied directly. */
export const TELEGRAM_UNDO_MS = 60_000;
/** Progress edits of a running execution, at most this often. */
export const PROGRESS_EDIT_MS = 3000;
/** After the fast window a follow-up polls at 5 s, 15 s, then every 30 s. */
export const FOLLOW_UP_MAX_MS = 15 * 60_000;
export const FOLLOW_UP_BACKOFF_MS = [5000, 15_000, 30_000];
/** A 429 on an edit waits retry_after (up to this) and retries once. */
export const EDIT_RETRY_MAX_SECONDS = 30;
/** Edit failures that mean the message itself is gone or frozen. */
export const EDIT_GONE =
  /message to edit not found|message can't be edited|MESSAGE_ID_INVALID/i;
/** Delete failures that leave nothing to retry (already gone, too old). */
export const DELETE_GONE =
  /message to delete not found|message can't be deleted|MESSAGE_ID_INVALID/i;
/** automation-safety's KILL_SWITCH_RULE_MESSAGE (kept equal by a test;
 * importing it here would load the engine stack): what the global pause
 * writes on each rule it stops. */
export const PAUSED_BY_GLOBAL_PAUSE =
  "Pausado pela pausa global das automações. Desative a pausa e retome esta automação quando quiser.";
/** "➕ Adicionar" without a distribution on record for the position: the
 * panel's own default. */
export const ADD_STRATEGY: Strategy = "spot";
export const FOLLOW_NAME = "📈 Acompanhar";
/** A manual change of the range of an Auto Grid dual's position. */
export const DUAL_OWNS_POSITION =
  "Esta posição é do Auto Grid dual: ele move a faixa e redistribui. Use os botões do cartão.";
/** Under the card of an opening the price stopped half way, while the
 * engine ends it (opening-aftermath.ts). */
export const SELF_ENDING_NOTE =
  "🤖 O restante não pode mais ser completado como revisado: estou encerrando esta abertura como parcial. Aviso em instantes como a posição ficou.";
/** "➕ Adicionar o restante": below this nothing is left worth a deposit. */
export const REST_MIN_SOL = 0.001;
export const LOCKED = "Cofre travado. Desbloqueie pelo painel.";
export const STALE_BUTTON = "Botão antigo. Envie /menu.";
/** How long an attention notice is looked at again to see whether the
 * follower closed its operation (closeHealedAttention). */
export const HEALED_ATTENTION_WINDOW_MS = 24 * 3_600_000;
/** The toast of "Resolver pendência" on a move the follower itself answers
 * for after the price refused it (it settles the operation and, for a
 * rebalance of two sides, redoes what is left within seconds): nothing is
 * cancelled, because cancelling it would only pause the follower. */
export const FOLLOWER_REDOES_TOAST =
  "Nada a resolver: o acompanhamento já cuida desta operação, em segundos. Resolver só o pausaria.";
export const EXPIRED = "Expirado. Envie o comando de novo.";
export const MENU_EXPIRED = "Expirado. Abra o menu de novo.";
export const STALE_TPSL_CARD =
  "Este cartão ficou desatualizado. Use o cartão de TP/SL mais recente.";
export const NO_TPSL_CARD = -1;
export const TPSL_CARD_LOST =
  "Não consegui atualizar este cartão: ele pode não mostrar o que está selecionado. Abra o TP/SL de novo.";
export const TPSL_RULE_CHANGED =
  "A regra de TP/SL desta posição mudou depois que este cartão foi aberto. Abra o TP/SL de novo.";
export const TPSL_RULE_UNREAD =
  "Não consegui conferir a regra de TP/SL agora, então nada foi salvo. Toque em Salvar de novo.";
export const TPSL_NOT_DRAWN =
  "Não foi possível atualizar o cartão: nada mudou. Tente de novo.";
export const PROMPT_EXPIRED = "Expirado. Abra de novo pelo /menu.";
export const SOURCE_QUESTION = "CA do token ou endereço/link da pool:";
/** A refused answer as the new question quotes it: whole when short (an
 * address always is), its two ends when long. */
export const QUOTE_MAX = 64;
/** What a wrong typed answer is told to send instead. */
export const TPSL_HINT =
  "Envie TP e SL em %, ex.: <code>30 15</code> (use - para pular).";
export const SOL_HINT = "Envie o valor em SOL, ex.: 0.3";
export const USD_HINT = "Envie o valor em USD (USDC), ex.: 10";
export const BAD_VALUE = "Valor inválido.";
/** "✏️ Digitar taxa" (Ajustes → TP/SL): the bounds are the engine's own
 * (exitTriggerConfigSchema: 0 to 1,000,000 lamports). */
export const TPSL_FEE_HINT =
  "Envie a taxa em SOL, de 0 a 0.001, ex.: <code>0.0005</code>.";
export const TPSL_FEE_QUESTION = `Digite a taxa de prioridade de cada saída do TP/SL em SOL (de 0 a 0.001), ex.: <code>0.0005</code>.`;
export const TPSL_FEE_MAX_LAMPORTS = 1_000_000;
export const TPSL_FEE_GLOBAL_PAUSE =
  "Pausa global das automações ativa: nenhuma regra mudou. Desative a pausa, retome as regras e aplique de novo.";
export const FOLLOW_SAVED = "✅ Salvo. A regra segue ligada.";
export const FOLLOW_SAVED_MOVES =
  "✅ Salvo. Com esta escolha a faixa move agora, na próxima leitura.";
export const FOLLOW_STILL_ON =
  "O acompanhamento continua LIGADO. Para pausar, toque em ⏸ Desligar, nesta tela.";
/** The typed values of the follower's screen: question and placeholder. */
export const FOLLOW_TYPE_HINTS: Record<FollowField, [string, string]> = {
  p: [
    `Digite a alta em %, de ${FOLLOW_PERCENT_MIN} a ${FOLLOW_PERCENT_MAX} (ex.: <code>4</code>).`,
    "4",
  ],
  t: [
    `Digite os minutos fora da faixa, de 1 a ${FOLLOW_MINUTES_MAX}; <code>0</code> desliga (ex.: <code>15</code>).`,
    "15",
  ],
  g: [
    `Digite a distância em bins entre o topo da faixa e o preço, de 1 a ${FOLLOW_GAP_TYPED_MAX} (ex.: <code>2</code>).`,
    "2",
  ],
};
export const TOO_MANY = "Muitos comandos. Aguarde um minuto.";
export const GONE = "Posição não encontrada (pode ter sido fechada).";
export const PREPARING = "⏳ Preparando revisão…";
/** ⚡ Modo rápido: no review card, the opening goes out once planned. */
export const FAST_PREPARING = `⏳ Preparando e enviando (${FAST_OPEN_LABEL})…`;
export const FAST_STOPPED = `${FAST_OPEN_LABEL}: parei na revisão por causa do aviso acima.`;
export const SEARCHING = "🔎 Buscando…";
export const NO_WALLET = "Nenhuma carteira configurada no cofre.";
export const BULK_KEY = "bulk";
export const SWEEP_KEY = "sweep";
export const SWEEP_BUSY = `⏳ ${SWEEP_TITLE} já está em andamento.`;
export const SWEEP_AUTO_BUSY =
  "⏳ A varredura automática está vendendo agora. Tente de novo em instantes.";
/** The pass gives way after its token, which may take minutes (a sale is
 * followed up to two): only the wait here (SWEEP_AUTO_WAIT_MS, a minute)
 * is promised. */
export const SWEEP_AUTO_YIELDING =
  "⏳ A varredura automática está vendendo um token e passa a vez quando ele terminar. Espero por ela até 1 minuto; se não terminar, tente de novo depois.";
/** A sweep review with dust to mark lives longer than one confirmation
 * window (each tap renews it), but never past this from its start: the
 * sales it lists were quoted then. */
export const SWEEP_BURN_REVIEW_MAX_MS = 5 * 60_000;
/** How long a burn still in flight when its sweep ended is followed before
 * the owner is told it has not confirmed (its blockhash lasts about a
 * minute; the proof of expiry may take longer). */
export const SWEEP_BURN_SETTLE_MS = 10 * 60_000;
/** How long a confirmed sweep waits for a pass of the automatic one. */
export const SWEEP_AUTO_WAIT_MS = 60_000;
/** Between the review's quotes (the free Jupiter plan: 1 request a second). */
export const SWEEP_QUOTE_PACE_MS = 1000;
/** Between sales (the terminal's pace for sales in sequence). */
export const SWEEP_SALE_PACE_MS = 2500;
/** How long a sale waits for room in the Jupiter quota before giving up. */
export const SWEEP_QUOTA_WAIT_MS = 60_000;
/** Pools of stopped operations read only to tell the review what they left. */
export const SWEEP_LEFTOVER_POOLS = 10;
export const SWEEP_PROTECTIVE_EXIT = "há uma saída de proteção vendendo";
export const contactKeyboard: ReplyMarkup = {
  keyboard: [[{ text: "Compartilhar meu número", request_contact: true }]],
  one_time_keyboard: true,
  resize_keyboard: true,
};
/** `/adicionar` on a dollar position without the unit. */
export const DOLLAR_ADD_UNIT =
  "Esta posição é em dólar (USDC): informe o valor com a unidade, por exemplo /adicionar 1 10 usdc. Valor sem unidade não é aceito. Nada foi adicionado.";
/** The toast of an old button of a feature the dollar world does not have. */
export const USDC_UNAVAILABLE = "Ainda não disponível em pools USDC.";
/** The toast of "🖼 Card PnL" on a close whose PnL the history has not
 * given yet, while it is recent (CARD_PENDING_MS). */
export const CARD_PENDING =
  "⏳ A Meteora ainda está registrando o fechamento. Toque de novo em alguns minutos.";
/** Meteora indexes a close minutes after it lands (closed-pnl-observer.ts
 * tries 1 to 60 min after it): for this long after a close, a card with no
 * PnL is not drawn, the tap says so instead. Past it the card is drawn as
 * it always was, with its "—" (the history may never give it). */
export const CARD_PENDING_MS = 2 * 60 * 60_000;
export const FIRED: Partial<Record<string, string>> = {
  "take-profit": "o TP",
  "stop-loss": "o SL",
  "trailing-take-profit": "o trailing TP",
};
/** The TP/SL screen opens without the exit cost when its quote takes longer
 * than this (the quote itself gives up at EXIT_COST_REVIEW_TIMEOUT_MS). */
export const TELEGRAM_EXIT_COST_WAIT_MS = 4_000;
