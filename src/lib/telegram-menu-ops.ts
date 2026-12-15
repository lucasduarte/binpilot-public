import { keptLines } from "./kept-tokens";
import { formatNumber } from "./display-format";
import { isFeesAboveSale } from "./fees-above-policy";
import { nothingSigned, priceMovedOpeningText } from "./opening-reanchor";
import {
  errorText,
  escapeHtml,
  lastSignature,
  pairLabel,
  quote,
  shortAddress,
  txLink,
} from "./telegram-format";
import type { InlineButton } from "./telegram-api";
import type { Operation } from "./types";
import {
  reshapeEpisodeOpen,
  reshapeEpisodeProgressText,
  reshapeEpisodeResumable,
  reshapeEpisodeStateText,
  reshapeEpisodeTouched,
  reshapeEpisodeTransactions,
  reshapeEpisodeTransitWords,
  type ReshapeEpisode,
} from "./reshape-episode-view";
import { episodeHasTransit } from "./block-episode";
import { menuData } from "./telegram-menu-codec";
import {
  button,
  clip,
  hideButton,
  menuButton,
  refreshButton,
} from "./telegram-menu-common";
import type { Screen } from "./telegram-menu";

// ---- Operações -----------------------------------------------------------------
const STATUS_EMOJI: Record<Operation["status"], string> = {
  review: "📝",
  executing: "⏳",
  completed: "✅",
  partial: "⚠️",
  failed: "❌",
  cancelled: "✖",
};
const ACTION_LABELS: Record<string, string> = {
  open: "Abrir",
  add: "Adicionar",
  remove: "Remover",
  claim: "Coletar taxas",
  close: "Encerrar",
  "create-pool": "Criar pool",
  reposition: "Reposicionar",
  reshape: "Reshape",
  swap: "Swap",
  burn: "Queimar poeira",
};
export function ageText(ms: number) {
  if (!Number.isFinite(ms) || ms < 60_000) return "agora";
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)} min`;
  if (ms < 48 * 3_600_000) return `${Math.floor(ms / 3_600_000)} h`;
  return `${Math.floor(ms / 86_400_000)} d`;
}
export const OPS_PAGE_SIZE = 5;
/** Failures, open reviews and paused conversions this recent still need
 * attention; older ones are history. */
const ATTENTION_MS = 24 * 3_600_000;
const allSteps = (op: Operation) => [
  ...op.steps,
  ...(op.previousAttempts ?? []),
];
/** Signed bytes not yet confirmed, failed or expired: they may still land. */
const liveSignature = (step: Operation["steps"][number]) =>
  !!step.signature && !["confirmed", "failed", "expired"].includes(step.status);
/** A Zap Out's conversion swap: its way out is its parent's (cancelling one
 * would keep that token from ever converting). */
const conversionSwap = (op: Operation) => !!op.details?.zapParentId;
/** A plan an automation is preparing (TP/SL exit, follow move): its rule
 * owns it. */
const automationPlan = (op: Operation) =>
  op.status === "review" && !!(op.input.exitRuleId || op.input.followRuleId);
/** No signature that can still land (none sent, or each one confirmed,
 * failed or expired): cancelling only stops what was never sent. */
export function operationCancellable(op: Operation) {
  if (op.cancelledAt || op.status === "completed" || op.status === "cancelled")
    return false;
  if (conversionSwap(op) || automationPlan(op)) return false;
  if (op.recovery?.state === "running") return false;
  return !allSteps(op).some(liveSignature);
}
/** Part of it went through, so cancelling gives up the rest for good: a
 * confirmed step or, for a reshape in blocks (its plan has no step of its
 * own), a block that landed or went out, or its liquidity in the wallet.
 * "🧹 Resolver pendência" asks first. Never a Zap Out: its way out is
 * selling. */
export const operationPartlyDone = (op: Operation) =>
  !op.input.zapOut &&
  (op.steps.some((s) => s.status === "confirmed") ||
    (!!op.reshapeEpisode &&
      (reshapeEpisodeTouched(op) || episodeHasTransit(op.reshapeEpisode))));
/** "💱 Revisar conversões": a Zap Out whose withdrawal is done and whose
 * conversion stopped (paused, or its review left unconfirmed). Never while
 * it is selling. */
export function operationReviewable(op: Operation) {
  if (op.cancelledAt || conversionSwap(op)) return false;
  if (op.input.action !== "close" || !op.input.zapOut) return false;
  if (op.status !== "completed" || !op.zapOut) return false;
  if (op.zapOut.state === "completed" || op.recovery?.state === "running")
    return false;
  return (
    op.zapOut.state === "paused" ||
    op.recovery?.state === "paused" ||
    op.recovery?.state === "stopped"
  );
}
/** What the TP/SL and the follower of the position do during a reshape in
 * blocks (reshape-episode.ts): paused only while its blocks are being sent
 * (retries included), back at once on a stop, a cancel and at its end; a
 * TP/SL that fires while it is stopped exits. */
export const RESHAPE_EPISODE_AUTOMATIONS_LINE =
  "🛡 TP/SL e Acompanhar pausam enquanto os blocos saem (com novas tentativas); voltam se parar, cancelar ou no fim, e aí o TP/SL pode sair";
/** The panel's "Executar somente o restante": part of it confirmed, its
 * recovery stopped, and the next step not failed on chain or in flight; or
 * a Zap Out whose conversion paused. */
/** The review of a reshape in blocks (reshape-episode.ts), in the bot's
 * words: one even profile over the whole range, in how many transactions,
 * what a failure does and what the TP/SL and the follower do meanwhile. */
export function reshapeEpisodeReviewLines(op: Operation) {
  if (!op.reshapeEpisode)
    // The older plan of separate blocks (a transfer fee setting, or one not
    // confirmed).
    return [
      "🧱 Em blocos de até 35 bins, cada um com a sua rampa: o resultado difere da faixa inteira (taxa de transferência num dos tokens, ou não confirmada)",
    ];
  const transactions = reshapeEpisodeTransactions(op.reshapeEpisode);
  return [
    "📐 Uma rampa só na faixa inteira",
    transactions === 1
      ? "🧱 1 transação"
      : `🧱 ${transactions} transações, um bloco depois do outro`,
    "↔️ Bins que o preço cruzar no meio ficam como a pool deixou; a parte deles volta para a carteira",
    "🔁 Se um bloco falhar, tento de novo sozinho. O que um bloco devolve fica na carteira até o próximo, sem venda nem varredura",
    RESHAPE_EPISODE_AUTOMATIONS_LINE,
  ];
}
/** Under the "⛽" of a reshape in blocks: it is paid on each transaction (one
 * a block, and a block that failed goes again). A resume plans again at the
 * price of then, so it says no count. */
export function reshapeEpisodeCostLine(episode: ReshapeEpisode) {
  const count =
    episode.state === "review"
      ? `${reshapeEpisodeTransactions(episode)} no plano`
      : "uma por bloco que falta";
  return `⛽ O custo acima é por transação: ${count}, mais as novas tentativas se um bloco falhar`;
}
/** "▶️ Retomar" of a reshape in blocks that stopped: how far it got and
 * what of it is in the wallet. */
export function reshapeEpisodeResumeLines(op: Operation) {
  return [
    `♻️ ${reshapeEpisodeProgressText(op.reshapeEpisode!)} · envia o que falta`,
    `💼 Na carteira, da redistribuição: ${reshapeEpisodeTransitWords(op)}`,
  ];
}
export function operationResumable(op: Operation) {
  if (op.cancelledAt || op.recovery?.state === "running") return false;
  // A reshape in blocks that stopped before its last block: "▶️ Retomar o
  // resto" (reshape-episode.ts).
  if (op.reshapeEpisode) return reshapeEpisodeResumable(op);
  if (conversionSwap(op)) return false;
  if (op.status === "completed")
    return !!op.input.zapOut && op.zapOut?.state === "paused";
  if (op.status !== "partial" && op.status !== "failed") return false;
  if (!op.steps.some((s) => s.status === "confirmed")) return false;
  const next = op.steps.find((s) => s.status !== "confirmed");
  return (
    !!next &&
    !(next.status === "failed" && next.submittedAt) &&
    !(
      next.signature && ["signed", "submitted", "unknown"].includes(next.status)
    )
  );
}
const createdAt = (op: Operation) => Date.parse(op.createdAt) || 0;
/** What a later operation replaces: the same position (an opening: another
 * opening of the same pool). */
const subject = (op: Operation) =>
  op.input.action === "open"
    ? `open:${op.input.pool ?? ""}`
    : op.input.position
      ? `position:${op.input.position}`
      : undefined;
/** A plan dropped before any signature: it never ran. The plan of a
 * reshape in blocks has no signature of its own: one whose block landed or
 * went out did run. */
const neverSent = (op: Operation) =>
  op.status === "cancelled" &&
  !allSteps(op).some((s) => s.signature) &&
  !reshapeEpisodeTouched(op);
/** A close of the position that went through: nothing of it is left to
 * resume. */
const completedExit = (op: Operation) =>
  op.status === "completed" && op.input.action === "close";
/** Per subject: the newest operation (plans dropped unsent and plans an
 * automation is preparing do not count), and the newest completed exit. A
 * block of a reshape in blocks (its own operation, created after its plan)
 * is part of that plan, never a later operation of the position. */
export type LatestBySubject = {
  any: Map<string, number>;
  exit: Map<string, number>;
};
function latestBySubject(operations: Operation[]): LatestBySubject {
  const latest: LatestBySubject = { any: new Map(), exit: new Map() };
  for (const op of operations) {
    const key = subject(op);
    if (!key || neverSent(op) || automationPlan(op) || op.input.reshapeBlock)
      continue;
    if (createdAt(op) > (latest.any.get(key) ?? -1))
      latest.any.set(key, createdAt(op));
    if (completedExit(op) && createdAt(op) > (latest.exit.get(key) ?? -1))
      latest.exit.set(key, createdAt(op));
  }
  return latest;
}
/** Unfinished business: signatures in flight; a partial run (it holds its
 * position until resumed or cancelled); for 24 h, a failure, a paused
 * conversion or a review left open. A later operation of the same position
 * replaces all but what is in flight, and a stopped reshape in blocks with
 * something of it done or in the wallet, which only a completed exit of the
 * position replaces. Conversion swaps show through their parent; plans an
 * automation is preparing are its own. */
export function needsAttention(
  op: Operation,
  now: number,
  latest?: LatestBySubject,
) {
  if (op.cancelledAt || op.status === "cancelled" || conversionSwap(op))
    return false;
  if (automationPlan(op)) return false;
  if (
    op.status === "completed" &&
    !(op.input.zapOut && op.zapOut?.state !== "completed")
  )
    return false;
  if (op.status === "executing" || allSteps(op).some(liveSignature))
    return true;
  const key = subject(op);
  if (reshapeEpisodeOpen(op))
    return !(key && latest && (latest.exit.get(key) ?? -1) > createdAt(op));
  if (key && latest && (latest.any.get(key) ?? -1) > createdAt(op))
    return false;
  if (op.status === "partial") return true;
  return now - createdAt(op) < ATTENTION_MS;
}
/** The operation a position card points to: the newest of that position
 * still needing attention (its open reviews are the bot's own cards). */
export function blockingOperation(operations: Operation[], now: number) {
  const latest = latestBySubject(operations);
  return [...operations]
    .sort((a, b) => createdAt(b) - createdAt(a))
    .find((op) => op.status !== "review" && needsAttention(op, now, latest));
}
/** Attention first (newest first), then the history (sent operations,
 * newest first; reviews and plans cancelled before signing are not). */
export function operationGroups(operations: Operation[], now: number) {
  const sorted = [...operations].sort((a, b) => createdAt(b) - createdAt(a));
  const latest = latestBySubject(operations);
  const attention = sorted.filter((op) => needsAttention(op, now, latest));
  const shown = new Set(attention);
  const history = sorted.filter(
    (op) => !shown.has(op) && op.status !== "review" && !neverSent(op),
  );
  return { attention, history };
}
export const operationAction = (op: Operation) =>
  op.input.action === "close" && op.input.zapOut
    ? "Zap Out"
    : isFeesAboveSale(op)
      ? op.details.feesInRange === true
        ? "Taxas na faixa"
        : "Taxas ao sair"
      : op.input.action === "claim" && op.input.zapOut
        ? "Coletar + vender"
        : ACTION_LABELS[op.input.action] || op.input.action;
export const operationPair = (op: Operation) =>
  typeof op.details?.name === "string"
    ? pairLabel(op.details.name)
    : op.input.pool
      ? shortAddress(op.input.pool)
      : "—";
const PRICE_MOVED_SHORT = "o preço andou mais que a tolerância";
/** "slippage excedido": the failure (or pause) reason, short (`max`
 * characters: the operation's own screen has room for the whole sentence). */
export function operationReason(op: Operation, max = 48) {
  // The price leaving the tolerance is said in words, never as the
  // program's raw error (the operation's own screen has the whole text).
  if (priceMovedOpeningText(op)) return PRICE_MOVED_SHORT;
  const raw =
    op.steps.find((s) => s.error)?.error ||
    (op.zapOut && op.zapOut.state !== "completed" ? op.zapOut.message : "") ||
    (op.status !== "completed" ? op.recovery?.message : "") ||
    "";
  const text = errorText(raw).replace(/\.$/, "");
  if (!text) return "";
  const short = text.length > max ? `${text.slice(0, max - 1)}…` : text;
  return short[0].toLowerCase() + short.slice(1);
}
const statusEmoji = (op: Operation) =>
  op.status === "completed" &&
  op.input.zapOut &&
  op.zapOut?.state !== "completed"
    ? "⚠️"
    : STATUS_EMOJI[op.status] || "•";
function operationLine(op: Operation, now: number, network: string) {
  const signature = lastSignature(op);
  const reason = operationReason(op);
  const tail =
    op.status === "review"
      ? "revisão aberta"
      : (op.status === "failed" ||
            op.status === "partial" ||
            statusEmoji(op) === "⚠️") &&
          reason
        ? escapeHtml(reason)
        : signature
          ? txLink(signature, network, "Solscan")
          : "";
  return `${statusEmoji(op)} <b>${escapeHtml(operationAction(op))}</b> · ${escapeHtml(operationPair(op))} · ${ageText(now - Date.parse(op.createdAt))}${tail ? ` · ${tail}` : ""}`;
}
/** What an operation's card offers (refs: HMAC of the operation id and of
 * the command for this chat). */
export type OperationButtons = {
  ref: string;
  /** Stored command ref: "🔁 Tentar de novo" (and the slippage retry). */
  retryRef?: string;
  slippageBps?: number;
  /** A deposit: the bins that slippage gives in its pool, said with it. */
  slippageBins?: number;
  cancel?: boolean;
  /** Part of it confirmed (not a Zap Out: there the way out is selling):
   * the cancel reads "🧹 Resolver pendência" (it drops what was never sent
   * and keeps what confirmed). */
  partial?: boolean;
  resume?: boolean;
  /** A paused Zap Out: "💱 Revisar conversões". */
  review?: boolean;
  positionRef?: string;
};
export const RESOLVE_LABEL = "🧹 Resolver pendência";
/** The way out of a failed, partial or paused operation, on its card. */
export function operationKeyboard(
  buttons: OperationButtons,
  back: "menu" | "ops" = "menu",
): InlineButton[][] {
  return [
    [
      ...(buttons.retryRef
        ? [button("🔁 Tentar de novo", menuData.retry(buttons.retryRef))]
        : []),
      ...(buttons.retryRef && buttons.slippageBps
        ? [
            button(
              `🔁 Tolerância ${formatNumber(buttons.slippageBps / 100)}%${
                buttons.slippageBins
                  ? ` (${buttons.slippageBins} ${buttons.slippageBins === 1 ? "bin" : "bins"})`
                  : ""
              }`,
              menuData.slippage(buttons.retryRef),
            ),
          ]
        : []),
    ],
    [
      ...(buttons.cancel
        ? [
            button(
              buttons.partial ? RESOLVE_LABEL : "✖ Cancelar",
              menuData.opCancel(buttons.ref),
            ),
          ]
        : []),
      ...(buttons.resume
        ? [button("▶️ Retomar", menuData.opResume(buttons.ref))]
        : []),
    ],
    [
      ...(buttons.review
        ? [button("💱 Revisar conversões", menuData.opReview(buttons.ref))]
        : []),
    ],
    [
      ...(buttons.positionRef
        ? [button("⬅ Posição", menuData.position(buttons.positionRef))]
        : []),
      back === "ops" ? button("⬅ Operações", menuData.ops()) : menuButton(),
    ],
  ].filter((row) => row.length);
}
const STATUS_TEXT: Record<Operation["status"], string> = {
  review: "📝 Revisão aberta",
  executing: "⏳ Em andamento",
  completed: "✅ Concluída",
  partial: "⚠️ Parcial",
  failed: "❌ Falhou",
  cancelled: "✖ Cancelada",
};
/** Transaction links on an operation's screen (the last ones). */
const DETAIL_LINKS = 8;
/** One operation: status, steps, reason, signatures and its way out. */
export function operationDetailScreen(input: {
  op: Operation;
  label: string;
  emoji: string;
  now: number;
  network: string;
  buttons: OperationButtons;
}): Screen {
  const { op } = input;
  const confirmed = op.steps.filter((s) => s.status === "confirmed").length;
  // The last few links: a 64-transaction batch stays one short line.
  const signed = op.steps.flatMap((s, i) =>
    s.signature ? [{ signature: s.signature, label: `tx ${i + 1}` }] : [],
  );
  const signatures = signed.slice(-DETAIL_LINKS);
  const hidden = signed.length - signatures.length;
  const conversion =
    op.status === "completed" &&
    op.input.zapOut &&
    op.zapOut?.state !== "completed";
  // Why a conversion stopped is a sentence the owner acts on: whole. So is
  // what the price leaving the tolerance did (not) leave behind.
  const reason =
    priceMovedOpeningText(op) ?? operationReason(op, conversion ? 400 : 48);
  return {
    text: [
      `<b>${input.emoji} ${escapeHtml(input.label)}</b>`,
      quote([
        `${conversion ? `⚠️ Conversão ${op.zapOut?.state === "paused" ? "pausada" : "em andamento"}` : STATUS_TEXT[op.status]} · ${ageText(input.now - Date.parse(op.createdAt))}`,
        // A reshape in blocks has no transaction of its own: its blocks.
        op.reshapeEpisode
          ? `♻️ ${escapeHtml(reshapeEpisodeStateText(op))}`
          : `📋 Etapas ${confirmed}/${op.steps.length} confirmadas`,
        // Left in the wallet by the owner's mark, as written on this
        // operation: neither pending nor sold.
        ...keptLines(op).map(escapeHtml),
        ...(reason && (op.status !== "completed" || conversion)
          ? [`⚠️ ${escapeHtml(reason)}`]
          : []),
        ...(signatures.length
          ? [
              `🔗 ${hidden ? `+${hidden} · ` : ""}${signatures
                .map((s) => txLink(s.signature, input.network, s.label))
                .join(" · ")}`,
            ]
          : []),
      ]),
    ].join("\n"),
    keyboard: operationKeyboard(input.buttons, "ops"),
  };
}
/** A button of an opening the bot closed by itself because the price
 * moved (the notice of that attempt, an old card): what happened to it and
 * how the opening stands now, instead of "✖ Cancelada · 0/3" over an
 * attempt nobody has to resolve. `next`: the opening planned again in its
 * place (the last one, when it was planned again more than once); absent:
 * the bot gave up and nothing replaced it. */
export function replacedOpeningScreen(input: {
  label: string;
  emoji: string;
  old: Operation;
  next?: Operation;
  /** Refs of `next` and of the position it opened, and of the stored
   * command ("🔁 Tentar de novo") when nothing is open or on its way. */
  nextRef?: string;
  positionRef?: string;
  retryRef?: string;
}): Screen {
  const { old, next } = input;
  const confirmed =
    next?.steps.filter((s) => s.status === "confirmed").length ?? 0;
  // Something of it may still land: a step on its way, or its recovery
  // still sending.
  const live =
    !!next &&
    !next.cancelledAt &&
    (next.steps.some((s) => ["submitted", "unknown"].includes(s.status)) ||
      (next.status === "executing" && next.recovery?.state === "running"));
  const outcome = !next
    ? "none"
    : next.status === "completed"
      ? "opened"
      : live
        ? "running"
        : confirmed
          ? "partial"
          : next.status === "review" && nothingSigned(next)
            ? "unsent"
            : "failed";
  const why = next
    ? (priceMovedOpeningText(next) ?? operationReason(next, 200))
    : "";
  const now: Record<typeof outcome, string> = {
    none: "✖ A abertura não foi refeita e nada foi depositado. Para abrir, revise de novo no preço atual.",
    opened: `✅ A abertura foi refeita no preço novo e a posição abriu em ${next?.input.position ? shortAddress(next.input.position) : "outra posição"}.`,
    partial: `⚠️ A abertura foi refeita no preço novo e ficou parcial: ${confirmed}/${next?.steps.length ?? 0} etapas confirmadas. Veja a nova operação.`,
    failed: `❌ A abertura foi refeita no preço novo e também não foi concluída${why ? `: ${why.replace(/\.$/, "")}` : ""}.`,
    unsent:
      "✖ A abertura foi planejada de novo no preço novo, mas não chegou a ser enviada: nada foi depositado. Para abrir, revise de novo no preço atual.",
    running:
      "⏳ A abertura foi refeita no preço novo e ainda está em andamento.",
  };
  return {
    text: [
      `<b>${input.emoji} ${escapeHtml(input.label)}</b>`,
      quote([
        next
          ? "↻ Esta tentativa foi substituída: não há nada a resolver nela."
          : "✖ Esta tentativa foi encerrada: não há nada a resolver nela.",
        escapeHtml(
          priceMovedOpeningText(old) ??
            "O preço andou mais que a tolerância e a posição não foi criada.",
        ),
        escapeHtml(now[outcome]),
      ]),
    ].join("\n"),
    keyboard: [
      [
        ...(input.nextRef
          ? [button("🔎 Ver a nova operação", menuData.opDetail(input.nextRef))]
          : []),
        ...(input.positionRef && outcome === "opened"
          ? [button("📍 Posição", menuData.position(input.positionRef))]
          : []),
        ...(input.retryRef && ["none", "failed", "unsent"].includes(outcome)
          ? [button("🔁 Tentar de novo", menuData.retry(input.retryRef))]
          : []),
      ],
      [button("⬅ Operações", menuData.ops()), menuButton()],
    ].filter((row) => row.length),
  };
}
/** ⏳ Operações: what needs attention (with its way out), then the
 * history, 5 per page; a tap opens the operation. Without `buttons` (no
 * refs) the lists show without actions. */
/** The operations a page shows: up to 5 needing attention, then one
 * history page (clamped). */
export function operationsView(operations: Operation[], now: number, page = 0) {
  const { attention, history } = operationGroups(operations, now);
  const pages = Math.max(1, Math.ceil(history.length / OPS_PAGE_SIZE));
  const current = Math.min(Math.max(0, page), pages - 1);
  return {
    attention: attention.slice(0, OPS_PAGE_SIZE),
    history: history.slice(
      current * OPS_PAGE_SIZE,
      (current + 1) * OPS_PAGE_SIZE,
    ),
    page: current,
    pages,
  };
}
export function operationsScreen(input: {
  operations: Operation[];
  now: number;
  network: string;
  page?: number;
  buttons?: (op: Operation) => OperationButtons;
}): Screen {
  const {
    attention: shownAttention,
    history: shown,
    page,
    pages,
  } = operationsView(input.operations, input.now, input.page);
  const line = (op: Operation) => operationLine(op, input.now, input.network);
  const keyboard: InlineButton[][] = [];
  if (input.buttons) {
    for (const op of shownAttention) {
      const buttons = input.buttons(op);
      keyboard.push([
        button(
          clip(
            `${statusEmoji(op)} ${operationAction(op)} · ${operationPair(op)}`,
            30,
          ),
          menuData.opDetail(buttons.ref),
        ),
      ]);
      const actions = operationKeyboard({
        ...buttons,
        slippageBps: undefined,
        // The review at the current price is on the operation's own screen.
        review: undefined,
        positionRef: undefined,
      })
        .slice(0, -1)
        .flat();
      if (actions.length) keyboard.push(actions);
    }
    if (shown.length)
      keyboard.push(
        shown.map((op, i) =>
          button(
            String(page * OPS_PAGE_SIZE + i + 1),
            menuData.opDetail(input.buttons!(op).ref),
          ),
        ),
      );
  }
  if (pages > 1)
    keyboard.push([
      ...(page > 0 ? [button("◀", menuData.ops(page - 1))] : []),
      ...(page < pages - 1 ? [button("▶", menuData.ops(page + 1))] : []),
    ]);
  keyboard.push([
    refreshButton(menuData.ops(page)),
    menuButton(),
    hideButton(),
  ]);
  return {
    text: [
      "<b>⏳ Operações</b>",
      ...(shownAttention.length
        ? ["<b>⚠️ Atenção</b>", quote(shownAttention.map(line))]
        : []),
      ...(shown.length
        ? [
            `<b>Histórico</b>${pages > 1 ? ` · ${page + 1}/${pages}` : ""}`,
            quote(
              shown.map(
                (op, i) => `${page * OPS_PAGE_SIZE + i + 1} ${line(op)}`,
              ),
            ),
          ]
        : []),
      ...(!shownAttention.length && !shown.length
        ? ["Nenhuma operação recente."]
        : []),
    ].join("\n"),
    keyboard,
  };
}
