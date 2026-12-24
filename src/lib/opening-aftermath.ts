import Decimal from "decimal.js";
import { priceMovedError, priceMovedHead } from "./opening-reanchor";
import { openingEndedPartial, recoveryJobActive } from "./operation-state";
import type { AuditInput } from "./audit-model";
import type { NotificationEvent } from "./notify";
import type { Operation, OperationInput } from "./types";
import { logSwallowed } from "./diagnostic-log";

export const AFTERMATH_TICK_MS = 15_000;
/** Openings changed longer ago than this are history, unless this service
 * already has them in hand (AFTERMATH_PENDING_KIND). */
export const AFTERMATH_LOOKBACK_MS = 6 * 60 * 60_000;
/** The first look of a process goes this far back: an opening that stopped
 * right before the engine went down is still found when it comes back. */
export const AFTERMATH_START_LOOKBACK_MS = 30 * 24 * 60 * 60_000;
/** The openings this service has not finished with, per wallet. */
export const AFTERMATH_PENDING_KIND = "opening-aftermath-pending";
/** How long the proof that nothing of the opening can still land is waited
 * for (a batch signed and never sent is only proven once its blockhash
 * expired, about two minutes) before the owner is told without it. */
export const AFTERMATH_PROOF_WAIT_MS = 5 * 60_000;
/** How long the close of the empty position is waited for. */
export const AFTERMATH_CLOSE_WAIT_MS = 10 * 60_000;
/** Plans of that close that may fail before the owner gets the button. */
export const AFTERMATH_CLOSE_ATTEMPTS = 3;
export const AFTERMATH_STATE_KIND = "opening-aftermath";
/** Below this nothing is left worth a deposit ("Adicionar o restante"). */
export const AFTERMATH_REST_MIN_SOL = 0.001;

export type AftermathState = {
  operation: string;
  position: string;
  /** Who ended the opening: this service, or the owner. */
  by: "auto" | "owner";
  /** First seen ended (ISO). */
  endedAt: string;
  /** "ending": written right before this service cancels the opening, so
   * that an interruption in between never turns its own ending into "the
   * owner ended it" (which is told nothing). */
  stage: "ending" | "settling" | "closing" | "done";
  outcome?:
    | "partial"
    | "empty-closed"
    | "empty-offered"
    /** The close's plan was not the one of an empty account. */
    | "not-empty"
    /** The position could not be read in time. */
    | "unread"
    | "gone";
  /** The plan closing the empty position, and how many were tried. */
  closeOperation?: string;
  closeStartedAt?: string;
  closeAttempts?: number;
  /** Rent the empty account held (lamports), for the notice. */
  rentLamports?: number;
  /** Why the last plan or send of that close did not go through. */
  closeError?: string;
  /** Slot of the first read, after the proof, that showed the position
   * empty: the close needs a second one in a later slot. */
  emptySlot?: number;
};
export type AftermathPosition =
  | { exists: false; slot: number }
  | {
      exists: true;
      /** Slot of the account read everything below comes from. */
      slot: number;
      /** No liquidity share in any bin of the account itself. */
      empty: boolean;
      /** Lamports the account holds: its rent. */
      lamports: number;
      minBin: number;
      maxBin: number;
      /** Liquidity in the position, as decimal amounts. */
      amountX: string;
      amountY: string;
      symbolX: string;
      symbolY: string;
      /** Token Y is SOL. */
      solQuoted: boolean;
    };

/** Whose openings the running service looks after. */
export type AftermathScope = {
  wallet: () => string | null | undefined;
  network: () => string;
};
const runtime = globalThis as unknown as {
  binpilotOpeningAftermath?: AftermathScope;
};
/** The service runs in this process (set when its loop starts). */
export const aftermathRunning = () => !!runtime.binpilotOpeningAftermath;
export const setAftermathRunning = (scope: AftermathScope | false) => {
  runtime.binpilotOpeningAftermath = scope || undefined;
};

/** An opening that stopped for good because the price moved: part of it
 * confirmed, the next step was refused by the program with 6004 (in the
 * simulation before the send, or on chain with that failure finalized), no
 * transaction of it is on its way, and nothing is renewing it. Whatever
 * follows the refused step was signed with the batch and never sent. */
export function openingStalledByPrice(
  op: Operation,
  active: (id: string) => boolean = recoveryJobActive,
) {
  if (
    op.input.action !== "open" ||
    !op.input.position ||
    op.cancelledAt ||
    !["partial", "failed"].includes(op.status) ||
    active(op.id) ||
    op.recovery?.state === "running"
  )
    return false;
  const next = op.steps.findIndex((step) => step.status !== "confirmed");
  if (next < 1) return false;
  const refused = op.steps[next];
  return (
    refused.status === "failed" &&
    priceMovedError(refused.error) &&
    (!refused.submittedAt || !!refused.failureFinalizedAt) &&
    op.steps
      .slice(next + 1)
      .every(
        (step) =>
          !step.submittedAt &&
          !step.lastBroadcastAt &&
          !step.broadcastAttempts &&
          ["ready", "signed", "failed", "expired"].includes(step.status),
      )
  );
}
/** Such an opening while the service runs here: it ends by itself in the
 * next few seconds, so nobody is asked to resolve it ("Operação precisa de
 * atenção", the card's "▶️ Retomar" and "🧹 Resolver pendência"). */
export function openingEndsItself(
  op: Operation,
  /** A recovery job of this process owns the operation (openingStalledByPrice).
   * The recovery's own pause passes none: that pause ends its job. */
  active?: (id: string) => boolean,
) {
  const scope = runtime.binpilotOpeningAftermath;
  // Only the openings the service will really look at: the vault's wallet,
  // on this network. Anything else keeps its notice and its buttons.
  return (
    !!scope &&
    op.network === scope.network() &&
    op.wallet === scope.wallet() &&
    openingStalledByPrice(op, active)
  );
}
type Landed = Extract<AftermathPosition, { exists: true }>;
const sol = (value: Decimal.Value) =>
  `${new Decimal(value).toDecimalPlaces(4).toFixed()} SOL`;
const bins = (range: { minBin: number; maxBin: number }) =>
  `bins ${range.minBin}–${range.maxBin} (${range.maxBin - range.minBin + 1} bins)`;

/** Planned against landed, for the notice and for the timeline. Amounts are
 * only compared for a SOL-only opening of a SOL-quoted pool that still
 * holds only SOL: anything else cannot tell what the deposits were. */
export function openingOutcome(
  op: Operation,
  position: Extract<AftermathPosition, { exists: true }>,
) {
  const planned =
    op.input.minBin !== undefined && op.input.maxBin !== undefined
      ? { minBin: op.input.minBin, maxBin: op.input.maxBin }
      : undefined;
  const landed = { minBin: position.minBin, maxBin: position.maxBin };
  const comparable =
    position.solQuoted &&
    new Decimal(op.input.amountX || "0").isZero() &&
    new Decimal(position.amountX || "0").isZero();
  const requested = comparable
    ? new Decimal(op.input.amountY || "0")
    : undefined;
  const deposited = comparable ? new Decimal(position.amountY) : undefined;
  const rest =
    requested && deposited
      ? Decimal.max(0, requested.minus(deposited))
      : undefined;
  return {
    planned,
    landed,
    sameRange:
      !!planned &&
      planned.minBin === landed.minBin &&
      planned.maxBin === landed.maxBin,
    requested,
    deposited,
    rest,
    /** Worth offering as a deposit. */
    restWorth: !!rest && rest.gt(AFTERMATH_REST_MIN_SOL),
    confirmed: op.steps.filter((step) => step.status === "confirmed").length,
    steps: op.steps.length,
  };
}
/** "Abertura parcial encerrada": how much entered, how much stayed in the
 * wallet, which range landed, and what was done with the automations asked
 * for with the opening. */
export function partialOpeningNotice(
  op: Operation,
  position: Extract<AftermathPosition, { exists: true }>,
  automations: { follow: boolean; tpsl: boolean },
  proven: boolean,
): NotificationEvent {
  const outcome = openingOutcome(op, position);
  const names = [
    automations.follow ? "Acompanhar" : "",
    automations.tpsl ? "TP/SL" : "",
  ].filter(Boolean);
  // Asked for with the opening and not back on: the position has no such
  // automation now, and the owner must not learn it from a loss.
  const off = [
    op.input.followRange && !automations.follow ? "Acompanhar" : "",
    op.input.exitTrigger && !automations.tpsl ? "TP/SL" : "",
  ].filter(Boolean);
  const entered =
    outcome.deposited && outcome.requested
      ? `Entrou na posição: ${sol(outcome.deposited)} de ${sol(outcome.requested)} pedidos (${outcome.confirmed} de ${outcome.steps} etapas confirmadas).`
      : `Na posição agora: ${position.amountX} ${position.symbolX} e ${position.amountY} ${position.symbolY} (${outcome.confirmed} de ${outcome.steps} etapas confirmadas).`;
  const details = [
    entered,
    ...(outcome.rest
      ? [
          `Ficou na carteira: ≈${sol(outcome.rest)}. Nada mais é depositado sem a sua confirmação.`,
        ]
      : ["O que não entrou ficou na carteira."]),
    outcome.planned
      ? outcome.sameRange
        ? `Faixa que ficou: ${bins(outcome.landed)}, a planejada.`
        : `Faixa que ficou: ${bins(outcome.landed)}; planejada: ${bins(outcome.planned)}.`
      : `Faixa que ficou: ${bins(outcome.landed)}.`,
    `${priceMovedHead(op)} O restante não pode mais ser completado como revisado, e a abertura foi encerrada.`,
    ...(names.length
      ? [
          `${names.join(" e ")} ${names.length > 1 ? "pedidos" : "pedido"} na abertura: ${names.length > 1 ? "estão sendo ligados" : "está sendo ligado"} sobre a posição como ficou. Aviso quando ${names.length > 1 ? "ligarem" : "ligar"}.`,
        ]
      : []),
    ...(off.length
      ? [
          `⚠️ ${off.join(" e ")} ${off.length > 1 ? "pedidos" : "pedido"} na abertura NÃO ${off.length > 1 ? "religaram" : "religou"}: a posição está sem ${off.length > 1 ? "essas automações" : "essa automação"}. Ligue de novo no card da posição.`,
        ]
      : []),
    ...(proven
      ? []
      : [
          "Ainda não foi possível comprovar que nenhuma transação da abertura pode confirmar: uma nova operação nesta posição pode ser recusada por alguns minutos.",
        ]),
  ];
  const offer = outcome.restWorth;
  return {
    type: "opening-ended",
    wallet: op.wallet,
    pool: op.input.pool,
    position: op.input.position,
    level: "warning",
    title:
      outcome.deposited && outcome.requested
        ? `Abertura parcial encerrada: aberta com ${sol(outcome.deposited).replace(" SOL", "")} de ${sol(outcome.requested)}`
        : `Abertura parcial encerrada: ${outcome.confirmed} de ${outcome.steps} etapas`,
    details: [
      ...details,
      ...(offer
        ? ["Para depositar o que faltou, use Adicionar no card da posição."]
        : []),
    ],
    buttonDetails: [
      ...details,
      ...(offer
        ? [
            `➕ Adicionar o restante abre a revisão de ≈${sol(outcome.rest!)} na faixa atual da posição.`,
          ]
        : []),
    ],
    signature: [...op.steps].reverse().find((s) => s.status === "confirmed")
      ?.signature,
    subject: `${op.id}:partial`,
    opening: { operation: op.id, rest: offer },
  };
}
const rentText = (lamports: number | undefined) =>
  lamports && lamports > 0 ? `≈${sol(lamports / 1e9)} de rent` : "o rent";
/** "Posição vazia fechada": the rent is back. */
export function emptyClosedNotice(
  op: Operation,
  close: Operation,
  rentLamports: number | undefined,
): NotificationEvent {
  return {
    type: "opening-ended",
    wallet: op.wallet,
    pool: op.input.pool,
    position: op.input.position,
    level: "info",
    title: "Posição vazia fechada: rent devolvido",
    details: [
      "A abertura criou a conta da posição e nenhum depósito entrou.",
      `Fechei a posição vazia: ${rentText(rentLamports)} ${rentLamports && rentLamports > 0 ? "voltaram" : "voltou"} para a carteira.`,
      ...(op.input.followRange || op.input.exitTrigger
        ? [
            `${[op.input.followRange ? "Acompanhar" : "", op.input.exitTrigger ? "TP/SL" : ""].filter(Boolean).join(" e ")} ${op.input.followRange && op.input.exitTrigger ? "pedidos" : "pedido"} na abertura: sem posição, não há o que acompanhar ou proteger; a regra é arquivada com ela.`,
          ]
        : []),
      "Nenhuma transação daquela abertura pode mais confirmar. Para abrir de novo, revise no preço atual.",
    ],
    signature: [...close.steps].reverse().find((s) => s.status === "confirmed")
      ?.signature,
    subject: `${op.id}:empty-closed`,
    opening: { operation: op.id, closed: true },
  };
}
export type EmptyOfferReason =
  | "locked"
  | "paused"
  | "unproven"
  | "close-failed";
const OFFER_REASONS: Record<EmptyOfferReason, string> = {
  locked: "o cofre está travado",
  paused: "a pausa global das automações está ativa",
  unproven:
    "ainda não foi possível comprovar que nenhuma transação da abertura pode confirmar",
  "close-failed": "o fechamento não foi aceito pela rede",
};
/** "Posição vazia com rent preso": the close was not made here; the owner
 * gets the button (the position's own "Encerrar"). */
export function emptyOfferedNotice(
  op: Operation,
  reason: EmptyOfferReason,
  rentLamports: number | undefined,
  detail?: string,
): NotificationEvent {
  // Without the proof a deposit that was sent may still confirm: "so far".
  const lines = [
    `A abertura criou a conta da posição e ${reason === "unproven" ? "até agora nenhum depósito entrou" : "nenhum depósito entrou"}: ${rentText(rentLamports)} ${rentLamports && rentLamports > 0 ? "estão presos" : "está preso"} nela.`,
    `Não fechei sozinho: ${OFFER_REASONS[reason]}${detail ? ` (${detail.slice(0, 200)})` : ""}.`,
  ];
  return {
    type: "opening-ended",
    wallet: op.wallet,
    pool: op.input.pool,
    position: op.input.position,
    level: "warning",
    title: "Posição vazia com rent preso",
    details: [...lines, "Encerre a posição para receber o rent de volta."],
    buttonDetails: [
      ...lines,
      "🧹 Fechar posição vazia abre a revisão do fechamento, que devolve o rent.",
    ],
    subject: `${op.id}:empty-offered`,
    opening: { operation: op.id, empty: true },
  };
}
/** The close was planned and the plan is not the one of an empty account:
 * liquidity appeared, or there are fees to collect. Nothing was signed, and
 * nothing here says the position is empty. */
export function notEmptyPlanNotice(op: Operation): NotificationEvent {
  return {
    type: "opening-ended",
    wallet: op.wallet,
    pool: op.input.pool,
    position: op.input.position,
    level: "warning",
    title: "Abertura encerrada: a posição não foi fechada",
    details: [
      "A posição lia vazia, mas o plano de fechamento não é o de uma conta vazia: apareceu liquidez ou há taxas a coletar.",
      "Nada foi assinado. Confira a posição antes de qualquer coisa.",
    ],
    subject: `${op.id}:not-empty`,
    opening: { operation: op.id },
  };
}
/** The opening was ended and the position could not be read in time: said
 * as it is, never left in silence. `mayBeEmpty`: no confirmed transaction
 * of the opening carries a deposit. */
export function unreadNotice(
  op: Operation,
  mayBeEmpty: boolean,
  reason?: string,
): NotificationEvent {
  const confirmed = op.steps.filter((s) => s.status === "confirmed").length;
  return {
    type: "opening-ended",
    wallet: op.wallet,
    pool: op.input.pool,
    position: op.input.position,
    level: "warning",
    title: `Abertura parcial encerrada: ${confirmed} de ${op.steps.length} etapas`,
    details: [
      `${priceMovedHead(op)} O restante não foi enviado, e a abertura foi encerrada.`,
      `Não consegui ler a posição para dizer como ela ficou${reason ? ` (${reason.slice(0, 200)})` : ""}. Confira a posição.`,
      ...(mayBeEmpty
        ? [
            "Nenhuma etapa confirmada era um depósito: se ela estiver vazia, encerre a posição para receber o rent de volta.",
          ]
        : []),
      ...(op.input.followRange || op.input.exitTrigger
        ? ["Confira também se as automações pedidas na abertura estão ligadas."]
        : []),
    ],
    signature: [...op.steps].reverse().find((s) => s.status === "confirmed")
      ?.signature,
    subject: `${op.id}:unread`,
    opening: { operation: op.id },
  };
}
/** The position account of an opening this service ended no longer exists
 * (closed from outside): nothing to do, and that is said. */
export function goneNotice(op: Operation): NotificationEvent {
  return {
    type: "opening-ended",
    wallet: op.wallet,
    pool: op.input.pool,
    position: op.input.position,
    level: "info",
    title: "Abertura encerrada: a posição já não existe",
    details: [
      "A abertura parou no meio e foi encerrada. A conta da posição já foi fechada por fora: nada ficou preso e nada mais será enviado.",
    ],
    subject: `${op.id}:gone`,
    opening: { operation: op.id, closed: true },
  };
}

/** One story, one notice.
 *
 * When an opening is ended as partial, the TP/SL and the follower asked for
 * with it each say, from their own jobs, that they did not switch on over
 * what landed ("não ligou após a abertura parcial"), and this service then
 * says what became of the position: three messages in a row about one
 * event. While this service has the opening in hand, those two notices are
 * handed to it instead of being sent (`holdOpeningNotice`), and its own
 * notice carries them, whole (`mergeOpeningNotices`).
 *
 * Nothing is lost by it. A held notice is a record in the store, so it
 * outlives a restart; it is sent as it is, through the notifier, when this
 * service ends the opening without a notice of its own, when it has not
 * told within OPENING_NOTICE_HOLD_MS, or when it is no longer looking at
 * that opening (`flushHeld`, every tick). And a notice is only ever held
 * while the service runs in this process with the opening in hand: with
 * any doubt, or any failure to record it, the caller sends it itself. */
export const OPENING_HELD_KIND = "opening-held-notice";
/** How long a notice waits for this service's own before going out alone.
 * The close of an empty position usually takes under a minute from the
 * moment the jobs speak. */
export const OPENING_NOTICE_HOLD_MS = 3 * 60_000;
export type HeldOpeningNotice = {
  operation: string;
  wallet: string;
  /** Who held it: one record each, so two jobs never overwrite each other. */
  source: "tpsl" | "follow";
  heldAt: string;
  event: NotificationEvent;
};
export const openingHeldId = (
  held: Pick<HeldOpeningNotice, "operation" | "source">,
) => `${held.operation}:${held.source}`;
/** Hands a notice about an ended opening to this service. True: it was
 * recorded and the caller must NOT send it. False (never throws): the
 * caller sends it itself, as always. */
export async function holdOpeningNotice(
  opening: Pick<Operation, "id" | "wallet" | "network">,
  source: HeldOpeningNotice["source"],
  event: NotificationEvent,
  d: {
    now: () => number;
    get: <T>(kind: string, id: string, wallet?: string) => Promise<T | null>;
    /** False when a record with that id already exists. */
    create: <T>(
      kind: string,
      id: string,
      wallet: string,
      value: T,
    ) => Promise<boolean>;
  },
) {
  try {
    const scope = runtime.binpilotOpeningAftermath;
    if (
      !scope ||
      scope.network() !== opening.network ||
      scope.wallet() !== opening.wallet
    )
      return false;
    // In hand and not finished: its notice is still to come.
    const state = await d.get<AftermathState>(
      AFTERMATH_STATE_KIND,
      opening.id,
      opening.wallet,
    );
    if (!state || state.stage === "done") return false;
    const held: HeldOpeningNotice = {
      operation: opening.id,
      wallet: opening.wallet,
      source,
      heldAt: new Date(d.now()).toISOString(),
      event,
    };
    return (
      (await d.create(
        OPENING_HELD_KIND,
        openingHeldId(held),
        opening.wallet,
        held,
      )) === true
    );
  } catch (error) {
    logSwallowed("opening-aftermath:holdOpeningNotice", error);
    return false;
  }
}
const LEVELS = ["info", "warning", "error"] as const;
/** A held notice as the store has it: its id, and whatever is in it. */
export type HeldRow = { id: string; value: unknown };
/** What can be sent of a held notice's event: a title is the least of it.
 * Everything else is taken only when it is what it should be, so a damaged
 * record still tells the owner what it can and never breaks the notifier. */
function sendable(raw: unknown, wallet: string): NotificationEvent | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const event = raw as Record<string, unknown>;
  if (typeof event.title !== "string" || !event.title.trim()) return undefined;
  const text = (key: string) =>
    typeof event[key] === "string" ? (event[key] as string) : undefined;
  const lines = (key: string) =>
    Array.isArray(event[key])
      ? (event[key] as unknown[]).filter(
          (line): line is string => typeof line === "string",
        )
      : undefined;
  const type = text("type");
  const level = text("level");
  return {
    // The two that are ever handed over; anything else is told as what
    // this service tells.
    type:
      type === "exit-failed" || type === "follow-stopped"
        ? type
        : "opening-ended",
    level: LEVELS.find((known) => known === level) ?? "warning",
    title: event.title,
    wallet,
    ...(text("pool") ? { pool: text("pool") } : {}),
    ...(text("position") ? { position: text("position") } : {}),
    ...(lines("details") ? { details: lines("details") } : {}),
    ...(text("signature") ? { signature: text("signature") } : {}),
    ...(text("subject") ? { subject: text("subject") } : {}),
  };
}
/** The record as this service wrote it, or undefined when it is not. */
function wellFormed(value: unknown): HeldOpeningNotice | undefined {
  if (!value || typeof value !== "object") return undefined;
  const held = value as Partial<HeldOpeningNotice>;
  return typeof held.operation === "string" &&
    typeof held.wallet === "string" &&
    (held.source === "tpsl" || held.source === "follow") &&
    typeof held.heldAt === "string" &&
    !!sendable(held.event, held.wallet)
    ? (held as HeldOpeningNotice)
    : undefined;
}
/** This service's notice with the held ones in it: every line of each
 * (its title, then its details), and the most serious level among them (a
 * warning is retried by the notifier; it must not travel as information). */
export function mergeOpeningNotices(
  event: NotificationEvent,
  held: NotificationEvent[],
): NotificationEvent {
  if (!held.length) return event;
  const lines = held.map((other) =>
    [`${other.title.replace(/[.:]$/, "")}:`, ...(other.details ?? [])]
      .filter(Boolean)
      .join(" "),
  );
  const level = Math.max(
    ...[event, ...held].map((item) => LEVELS.indexOf(item.level ?? "info")),
  );
  return {
    ...event,
    level: LEVELS[level],
    details: [...(event.details ?? []), ...lines],
    ...(event.buttonDetails
      ? { buttonDetails: [...event.buttonDetails, ...lines] }
      : {}),
  };
}

export type OpeningAftermathDependencies = {
  now: () => number;
  /** The wallet looked after (the vault's, also while it is locked). */
  wallet: () => string | null | undefined;
  /** The engine's vault grant; null = locked. */
  vault: () => { grant: string; wallet: string } | null;
  network: () => string;
  /** The global pause of the automations. */
  paused: (wallet: string) => Promise<boolean>;
  /** The wallet's operations written since `sinceMs`. */
  operations: (wallet: string, sinceMs: number) => Promise<Operation[]>;
  getOperation: (id: string, wallet: string) => Promise<Operation | null>;
  /** A recovery job of this process owns the operation. */
  active: (id: string) => boolean;
  /** The panel's cancel; `onlyIf` is checked on the record it replaces. */
  cancel: (
    id: string,
    wallet: string,
    options: { onlyIf?: (op: Operation) => boolean },
  ) => Promise<Operation>;
  /** Throws until every signature of the operation is finalized or proven
   * expired; `pending` tells a proof that only needs time from one that
   * cannot be made. */
  proveIdle: (op: Operation) => Promise<void>;
  pending: (error: unknown) => boolean;
  /** A confirmed transaction of the opening carries a deposit, judged from
   * the bytes that were signed (true on any doubt). Such an opening is
   * never treated as empty. */
  deposited: (op: Operation) => boolean;
  /** The position account now, at or after the opening's confirmed steps:
   * one account read; a lagging or inconsistent answer throws. */
  position: (op: Operation) => Promise<AftermathPosition>;
  /** Which automations asked for with the opening are back on. */
  automations: (op: Operation) => Promise<{ follow: boolean; tpsl: boolean }>;
  plan: (
    input: OperationInput,
    wallet: string,
    grant: string,
    requestKey: string,
  ) => Promise<Operation>;
  reviewHash: (op: Operation) => string;
  execute: (
    id: string,
    wallet: string,
    grant: string,
    reviewHash: string,
  ) => Promise<Operation>;
  state: {
    read: (operation: string, wallet: string) => Promise<AftermathState | null>;
    write: (
      operation: string,
      wallet: string,
      state: AftermathState,
    ) => Promise<unknown>;
    /** The openings not finished with (AFTERMATH_PENDING_KIND). */
    pending: (wallet: string) => Promise<string[]>;
    setPending: (wallet: string, operations: string[]) => Promise<unknown>;
  };
  notify: (event: NotificationEvent) => void;
  /** The notices handed to this service (OPENING_HELD_KIND). Absent:
   * nothing is ever held for it. `remove` only the exact record. */
  held?: {
    list: (wallet: string) => Promise<HeldRow[]>;
    remove: (row: HeldRow, wallet: string) => Promise<unknown>;
  };
  audit: (input: AuditInput) => Promise<unknown>;
  /** Timeline mark (operation-log's noteMark): never throws. */
  mark: (name: string, fields: Record<string, unknown>, op: Operation) => void;
  log: (message: string) => void;
};

export function createOpeningAftermath(d: OpeningAftermathDependencies) {
  const stamp = () => new Date(d.now()).toISOString();
  /** The state, and whether the opening is still in hand: one that is
   * leaves the list of pending ones only when it is done. */
  async function save(op: Operation, state: AftermathState) {
    await d.state.write(op.id, op.wallet, state);
    const pending = await d.state.pending(op.wallet);
    const listed = pending.includes(op.id);
    if (state.stage === "done" ? listed : !listed)
      await d.state.setPending(
        op.wallet,
        state.stage === "done"
          ? pending.filter((id) => id !== op.id)
          : [...pending, op.id],
      );
    return state;
  }
  const errorText = (error: unknown) =>
    error instanceof Error ? error.message : String(error);
  const sourceOrder = (held: HeldOpeningNotice) =>
    held.source === "follow" ? 0 : 1;
  /** This service's notice about an opening, with whatever the TP/SL and
   * the follower handed over for it. A held notice is dropped only after
   * the notice that carries it was given to the notifier; one that cannot
   * be read or dropped now goes out alone later (flushHeld). */
  async function tell(op: Operation, event: NotificationEvent) {
    let held: { row: HeldRow; notice: HeldOpeningNotice }[] = [];
    try {
      held = ((await d.held?.list(op.wallet)) ?? [])
        .flatMap((row) => {
          const notice = wellFormed(row.value);
          return notice?.operation === op.id ? [{ row, notice }] : [];
        })
        .sort((a, b) => sourceOrder(a.notice) - sourceOrder(b.notice));
    } catch (error) {
      logSwallowed("opening-aftermath:tell#1", error);
      held = [];
    }
    d.notify(
      mergeOpeningNotices(
        event,
        held.map((item) => item.notice.event),
      ),
    );
    for (const item of held)
      await d
        .held!.remove(item.row, op.wallet)
        .catch(
          (error) => (
            logSwallowed("opening-aftermath:tell#2", error),
            undefined
          ),
        );
  }
  /** Records already complained about: a damaged one is logged once, not
   * at every tick. */
  const complained = new Set<string>();
  const complain = (id: string, message: string) => {
    if (complained.has(id)) return;
    complained.add(id);
    while (complained.size > 500)
      complained.delete(complained.values().next().value!);
    d.log(`[abertura] aviso retido ${id}: ${message}`);
  };
  /** Held notices this service will not carry: its opening is done (it
   * told nothing, or told before they arrived), it is not looking at that
   * opening, or they waited long enough. Sent as they are.
   *
   * A record that is not what this service writes (damaged) is never
   * waited for: whatever of its notice can be read is sent, once, and the
   * record is dropped. One record's failure never keeps the next ones. */
  async function flushHeld(wallet: string) {
    if (!d.held) return;
    for (const row of await d.held.list(wallet)) {
      try {
        const held = wellFormed(row.value);
        if (held) {
          const state = await d.state.read(held.operation, wallet);
          const age = d.now() - Date.parse(held.heldAt);
          if (
            state &&
            state.stage !== "done" &&
            age >= 0 &&
            age <= OPENING_NOTICE_HOLD_MS
          )
            continue;
          d.notify(held.event);
        } else {
          const event = sendable(
            (row.value as { event?: unknown } | null)?.event,
            wallet,
          );
          complain(
            row.id,
            event
              ? "registro danificado; enviado o que pôde ser lido e removido"
              : "registro ilegível; removido",
          );
          if (event) d.notify(event);
        }
        await d.held.remove(row, wallet);
      } catch (error) {
        complain(row.id, errorText(error));
      }
    }
  }

  /** Step 1: the opening that stopped by the price is ended. */
  async function end(op: Operation) {
    const ended = await d.cancel(op.id, op.wallet, {
      onlyIf: (current) => openingStalledByPrice(current, d.active),
    });
    if (!ended.cancelledAt) return undefined;
    const confirmed = ended.steps.filter((s) => s.status === "confirmed");
    await d
      .audit({
        wallet: op.wallet,
        category: "operation",
        level: "warning",
        position: op.input.position,
        operation: op.id,
        message: `Abertura encerrada sozinha como parcial: ${confirmed.length} de ${ended.steps.length} etapas confirmadas; o preço saiu da tolerância e o restante não foi enviado.`,
        data: {
          pool: op.input.pool,
          planned: { minBin: op.input.minBin, maxBin: op.input.maxBin },
          plannedActiveBin: op.details?.activeId,
          toleranceBps: op.input.slippageBps,
          toleranceBins: op.details?.maxActiveBinSlippage,
          refusedStep: ended.steps.find((s) => s.status === "failed")?.index,
        },
      })
      .catch(
        (error) => (logSwallowed("opening-aftermath:end", error), undefined),
      );
    return ended;
  }

  /** Planned against landed, once per opening (G5). */
  function record(op: Operation, position: Landed, by: AftermathState["by"]) {
    const outcome = openingOutcome(op, position);
    d.mark(
      "opening-ended",
      {
        endedBy: by,
        planned: outcome.planned,
        plannedBins: outcome.planned
          ? outcome.planned.maxBin - outcome.planned.minBin + 1
          : undefined,
        plannedActiveBin: op.details?.activeId,
        plannedAmountX: op.input.amountX,
        plannedAmountY: op.input.amountY,
        landed: outcome.landed,
        landedBins: outcome.landed.maxBin - outcome.landed.minBin + 1,
        landedAmountX: position.amountX,
        landedAmountY: position.amountY,
        notDeposited: outcome.rest?.toFixed(),
        toleranceBps: op.input.slippageBps,
        toleranceBins: op.details?.maxActiveBinSlippage,
        groups: op.steps.map((step) => ({
          step: step.index,
          status: step.status,
          signature: step.signature,
          buildSlot: step.buildContextSlot,
          confirmedSlot: step.metrics?.confirmedSlot,
          error: step.error?.slice(0, 200),
        })),
      },
      op,
    );
  }

  /** Step 3: the close of a position that holds nothing, through the
   * ordinary plan and execution. Returns the state it leaves. */
  async function closeEmpty(
    op: Operation,
    state: AftermathState,
    position: Landed,
    grant: string,
  ): Promise<AftermathState> {
    const attempt = (state.closeAttempts ?? 0) + 1;
    let plan: Operation;
    try {
      plan = await d.plan(
        {
          action: "close",
          pool: op.input.pool,
          position: op.input.position,
          slippageBps: op.input.slippageBps,
          priorityFeeLamports: op.input.priorityFeeLamports,
        },
        op.wallet,
        grant,
        `aftermath-${op.id}-${attempt}`,
      );
    } catch (error) {
      d.log(
        `[abertura] Plano do fechamento da posição vazia recusado: ${errorText(error)}`,
      );
      return save(op, {
        ...state,
        closeAttempts: attempt,
        closeError: errorText(error).slice(0, 200),
      });
    }
    // Only ever the plan that closes an empty account: one that withdraws
    // or collects anything is dropped unsigned and left to the owner.
    if (
      plan.input.action !== "close" ||
      plan.input.position !== op.input.position ||
      plan.input.zapOut ||
      plan.details?.emptyPositionClose !== true
    ) {
      await d
        .cancel(plan.id, op.wallet, {
          onlyIf: (current) => !current.steps.some((s) => s.signature),
        })
        .catch(
          (error) => (
            logSwallowed("opening-aftermath:closeEmpty#1", error),
            undefined
          ),
        );
      await tell(op, notEmptyPlanNotice(op));
      return save(op, {
        ...state,
        stage: "done",
        outcome: "not-empty",
        closeAttempts: attempt,
      });
    }
    await d
      .audit({
        wallet: op.wallet,
        category: "operation",
        level: "warning",
        position: op.input.position,
        operation: plan.id,
        message:
          "Posição vazia de uma abertura sem depósito: fechando sozinho para devolver o rent.",
        data: {
          opening: op.id,
          pool: op.input.pool,
          rentLamports: position.lamports,
        },
      })
      .catch(
        (error) => (
          logSwallowed("opening-aftermath:closeEmpty#2", error),
          undefined
        ),
      );
    const next: AftermathState = {
      ...state,
      stage: "closing",
      closeOperation: plan.id,
      closeStartedAt: stamp(),
      closeAttempts: attempt,
      rentLamports: position.lamports,
    };
    // Saved before the send: a restart finds the close it has to watch.
    await save(op, next);
    try {
      await d.execute(plan.id, op.wallet, grant, d.reviewHash(plan));
    } catch (error) {
      d.log(
        `[abertura] Fechamento da posição vazia não enviado: ${errorText(error)}`,
      );
      return save(op, {
        ...next,
        closeError: errorText(error).slice(0, 200),
      });
    }
    return next;
  }

  /** The close sent earlier: done, failed, or still on its way. */
  async function watchClose(op: Operation, state: AftermathState) {
    const close = state.closeOperation
      ? await d.getOperation(state.closeOperation, op.wallet)
      : null;
    if (close?.status === "completed" && close.verified) {
      await tell(op, emptyClosedNotice(op, close, state.rentLamports));
      return save(op, { ...state, stage: "done", outcome: "empty-closed" });
    }
    const live =
      !!close &&
      !close.cancelledAt &&
      (d.active(close.id) ||
        close.steps.some((step) =>
          ["signed", "submitted", "unknown"].includes(step.status),
        ) ||
        (close.status === "completed" && !close.verified));
    const waited =
      d.now() - Date.parse(state.closeStartedAt || state.endedAt) >
      AFTERMATH_CLOSE_WAIT_MS;
    if (live && !waited) return state;
    if (!live && (state.closeAttempts ?? 0) < AFTERMATH_CLOSE_ATTEMPTS)
      // Planned again after fresh reads of the position (two, again).
      return save(op, { ...state, stage: "settling", emptySlot: undefined });
    await tell(
      op,
      emptyOfferedNotice(
        op,
        "close-failed",
        state.rentLamports,
        close?.steps.find((step) => step.error)?.error ?? state.closeError,
      ),
    );
    return save(op, { ...state, stage: "done", outcome: "empty-offered" });
  }

  /** Steps 2 and 3 for an opening already ended. Nothing is read from the
   * chain, and nothing is decided, before the proof (or, only to TELL the
   * owner, before its bounded wait ran out). */
  async function settle(op: Operation, state: AftermathState) {
    if (state.stage === "closing") return watchClose(op, state);
    let proven = false;
    let unprovable: string | undefined;
    try {
      await d.proveIdle(op);
      proven = true;
    } catch (error) {
      if (!d.pending(error)) unprovable = errorText(error);
    }
    const waited =
      d.now() - Date.parse(state.endedAt) > AFTERMATH_PROOF_WAIT_MS;
    if (!proven && !unprovable && !waited) return state;
    // From the signed bytes of the confirmed steps, never from a read.
    const deposited = d.deposited(op);
    /** Out of time without a read worth trusting: said, not left silent
     * (the owner who ended it himself was shown the position then). */
    const unread = async (reason: string) => {
      if (state.by === "auto")
        await tell(op, unreadNotice(op, !deposited, reason));
      return save(op, { ...state, stage: "done", outcome: "unread" });
    };
    let position: AftermathPosition;
    try {
      position = await d.position(op);
    } catch (error) {
      if (!waited) throw error;
      return unread(errorText(error));
    }
    if (!position.exists) {
      d.mark("opening-ended", { endedBy: state.by, outcome: "gone" }, op);
      if (state.by === "auto") await tell(op, goneNotice(op));
      return save(op, { ...state, stage: "done", outcome: "gone" });
    }
    if (deposited || !position.empty) {
      // A deposit confirmed and the account reads empty: that read is
      // behind the chain. Read again; it is never taken for "empty".
      if (position.empty) {
        if (!waited)
          throw new Error(
            "A posição leu vazia, mas um depósito da abertura confirmou: leitura atrasada.",
          );
        return unread("a leitura da posição está atrasada");
      }
      record(op, position, state.by);
      // The owner who ended it was shown the position then.
      if (state.by === "auto")
        await tell(
          op,
          partialOpeningNotice(
            op,
            position,
            await d
              .automations(op)
              .catch(
                (error) => (
                  logSwallowed("opening-aftermath:settle", error),
                  { follow: false, tpsl: false }
                ),
              ),
            proven,
          ),
        );
      return save(op, { ...state, stage: "done", outcome: "partial" });
    }
    // Reads empty, and no confirmed step of the opening deposited.
    const offer = async (reason: EmptyOfferReason, detail?: string) => {
      record(op, position, state.by);
      await tell(op, emptyOfferedNotice(op, reason, position.lamports, detail));
      return save(op, {
        ...state,
        stage: "done",
        outcome: "empty-offered",
        rentLamports: position.lamports,
      });
    };
    if (!proven) return offer("unproven", unprovable);
    // Proven, and read after the proof: a second read, in a later slot,
    // must agree before anything is planned.
    if (state.emptySlot === undefined || position.slot <= state.emptySlot) {
      if (waited && state.emptySlot !== undefined) return offer("unproven");
      return state.emptySlot === undefined
        ? save(op, { ...state, emptySlot: position.slot })
        : state;
    }
    const engine = d.vault();
    const blocked: EmptyOfferReason | undefined =
      !engine || engine.wallet !== op.wallet
        ? "locked"
        : (await d.paused(op.wallet))
          ? "paused"
          : undefined;
    // A locked vault or a pause may be lifted in a moment: waited for like
    // the proof, then the owner gets the button.
    if (blocked) return waited ? offer(blocked) : state;
    if ((state.closeAttempts ?? 0) >= AFTERMATH_CLOSE_ATTEMPTS)
      return offer("close-failed", state.closeError);
    if (!state.closeAttempts) record(op, position, state.by);
    return closeEmpty(op, state, position, engine!.grant);
  }

  let first = true;
  async function tick() {
    const wallet = d.wallet();
    if (!wallet) return;
    // Never holds the openings back, and never held back by them.
    await flushHeld(wallet).catch((error) =>
      d.log(`[abertura] avisos retidos: ${errorText(error)}`),
    );
    const network = d.network();
    const ours = (op: Operation) =>
      op.network === network &&
      op.wallet === wallet &&
      op.input.action === "open" &&
      !!op.input.position;
    const operations = (
      await d.operations(
        wallet,
        d.now() - (first ? AFTERMATH_START_LOOKBACK_MS : AFTERMATH_LOOKBACK_MS),
      )
    ).filter(
      (op) =>
        ours(op) &&
        // Every step landed: an opening like any other, cancelled or not.
        op.status !== "completed" &&
        op.steps.some((step) => step.status === "confirmed") &&
        op.steps.some((step) => step.status !== "confirmed"),
    );
    // What is already in hand is seen to its end, however long ago its
    // record last changed.
    const pending = await d.state.pending(wallet);
    for (const id of pending) {
      if (operations.some((op) => op.id === id)) continue;
      const op = await d.getOperation(id, wallet);
      if (op && ours(op)) operations.push(op);
      else
        await d.state.setPending(
          wallet,
          (await d.state.pending(wallet)).filter((other) => other !== id),
        );
    }
    first = false;
    for (const listed of operations) {
      // One opening's failure never keeps the next from being looked at.
      try {
        let op = listed;
        let state = await d.state.read(op.id, wallet);
        if (state?.stage === "done") continue;
        if (!op.cancelledAt) {
          if (!openingStalledByPrice(op, d.active)) continue;
          state = await save(op, {
            operation: op.id,
            position: op.input.position!,
            by: "auto",
            endedAt: stamp(),
            stage: "ending",
          });
          const ended = await end(op);
          if (!ended) continue;
          op = ended;
        }
        if (!openingEndedPartial(op)) continue;
        // Ended: by this service (its intent is on record) or by the owner.
        if (!state || state.stage === "ending")
          state = await save(op, {
            operation: op.id,
            position: op.input.position!,
            by: state ? "auto" : "owner",
            endedAt: stamp(),
            stage: "settling",
          });
        await settle(op, state);
      } catch (error) {
        d.log(
          `[abertura] ${listed.id}: ${errorText(error)} (nova tentativa no próximo ciclo)`,
        );
      }
    }
  }
  return { tick };
}
