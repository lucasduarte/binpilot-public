import Decimal from "decimal.js";
import type { AuditInput } from "./audit-model";
import {
  FEES_ABOVE_COOLDOWN_MS,
  FEES_ABOVE_FLOOR_LAMPORTS,
  FEES_ABOVE_ORIGIN,
  feesAboveId,
  feesAboveMoveCeiling,
  feesAboveRetryMs,
  feesAboveSaleId,
  feesAboveSource,
  feesAboveSplit,
  feesAboveVerdict,
  isFeesAboveClaim,
  isFeesReinvestDeposit,
  sentAndLive,
  type FeesAboveToken,
  type FeesAboveVerdict,
} from "./fees-above-policy";
import {
  FEES_IN_RANGE_COOLDOWN,
  FEES_IN_RANGE_COOLDOWN_MS,
  FEES_IN_RANGE_COSTLY_RETRY_MS,
  FEES_IN_RANGE_NO_COST,
  FEES_IN_RANGE_ORIGIN,
  FEES_IN_RANGE_OUTSIDE,
  FEES_IN_RANGE_RETRY_MS,
  feesInRangeAffordable,
  feesInRangeBelow,
  feesInRangeCostly,
  feesInRangeOn,
  feesInRangeSolText,
  feesInRangeWatching,
} from "./fees-in-range";
import {
  feesInRangeNetworkLamports,
  feesInRangeSales,
  feesInRangeVerdict,
} from "./fees-in-range-policy";
import type { NotificationEvent } from "./notify";
import { operationNeverSigned, operationTerminal } from "./operation-state";
import {
  PROTECTIVE_MAX_SLIPPAGE_BPS,
  protectiveLadder,
} from "./protective-sale";
import { SOL } from "./tokens";
import { leftUnsold } from "./sale-dust";
import type {
  EdgeFlip,
  FeesAboveRule,
  Operation,
  Position,
  PositionExitRule,
  RangeFollowRule,
} from "./types";
import { logSwallowed } from "./diagnostic-log";
import { isFollowActive } from "./rule-state";
import {
  TP_LADDER_BUSY,
  TP_LADDER_ORIGIN,
  TP_LADDER_RETRY_MS,
  nextTpLadderStep,
  nextTpLadderWatch,
  tpLadderCrossed,
  tpLadderDue,
  tpLadderOn,
  tpLadderRemoveBps,
  tpLadderStepText,
  tpLadderSummary,
  tpLadderTokenCeiling,
  type TpLadderInput,
} from "./tp-ladder";
import {
  EDGE_FLIP_DAY_CAP,
  EDGE_FLIP_DAY_CAP_TEXT,
  EDGE_FLIP_MAX_FAILURES,
  EDGE_FLIP_ORIGIN,
  EDGE_FLIP_RETRY_MS,
  EDGE_FLIP_WAIT_MS,
  EDGE_FLIP_WITH_LADDER,
  TP_LADDER_WITH_EDGE_FLIP,
  edgeDistanceText,
  edgeFlipNext,
  edgeFlipOn,
  edgeFlipSummary,
  edgeFlipTransient,
  isEdgeFlipReshape,
} from "./edge-flip";
import { strategyLabels } from "./strategies";

/** "Coletar e vender as taxas ao sair por cima", per position, off until
 * the owner turns it on (the position card or the opening review).
 *
 * A position of this owner is SOL below the price. When the price rises out
 * of its range it stops farming, and what it earned until then (part in
 * SOL, part in the token) sits in the position. With the rule on, the
 * engine collects it and sells the token part for SOL right there, while
 * the token is high. The liquidity is never touched; the TP/SL and the
 * follower go on.
 *
 * Two things bring those fees to the wallet, and each is sold by ITS OWN
 * receipts, never by the wallet balance (which only caps it: what left the
 * wallet since is never taken from another balance, stillHeld):
 * - this rule's claim (an ordinary "Coletar"), when the position is out of
 *   range above, holds SOL only and the pending fees are worth the floor;
 * - a move of the follower, which collects the fees in its transaction.
 * The sale is one more Zap Out conversion (zap-out.ts): no third way of
 * selling. Its record is created already sized from the source operation's
 * verified, finalized receipts, with the protective ladder's steps, under an
 * id derived from the source: one sale per source, whatever restarts. From
 * there the recovery job, the proofs of every earlier attempt and the
 * automatic resume of a paused Zap Out are the ones every exit uses.
 *
 * Once per event by construction: a collection empties the pending fees and
 * they only accrue again in range. A cooldown and a backoff keep a stale
 * read or a failing claim from repeating.
 *
 * It starts nothing with the vault locked, under the global pause, while a
 * protective exit of any position is under way, with an operation pending
 * on the position, a follower moving or a TP/SL exiting. The follower is
 * paused around the claim by the manual-operation mechanism; the TP/SL is
 * NOT (it must stay armed): an exit that fires waits for the claim's
 * signature like for any operation of the position, and from then on
 * nothing of this rule is broadcast until the exit is done.
 *
 * The same rule also carries "coletar na faixa a partir de X"
 * (fees-in-range.ts): in the range, the same claim and the same sale, when
 * the pending fees reach X and pay for their cost. One record per
 * position, one claim of it at a time: the two never both claim. */

export const FEES_ABOVE_KIND = "fees-above";
export const FEES_ABOVE_TICK_MS = 30_000;
/** How long the receipts of a source operation are waited for before its
 * tokens are left in the wallet (told). */
export const FEES_ABOVE_RECEIPT_WAIT_MS = 30 * 60_000;
/** A position no read finds for this long is closed: the rule ends. */
export const FEES_ABOVE_MISSING_MS = 30 * 60_000;
/** Collection failures in a row before the owner is told (once a streak). */
export const FEES_ABOVE_FAILURES_TO_TELL = 2;

/** Thrown by the claim's plan when the position has an operation open
 * (a review of the owner's included): the rule waits, it never replaces it. */
export class FeesAbovePositionBusy extends Error {
  constructor() {
    super("Há uma operação aberta nesta posição.");
    this.name = "FeesAbovePositionBusy";
  }
}
/** How long a sale may wait for a protection or the global pause before
 * the owner is told why. */
export const FEES_ABOVE_WAIT_TELL_MS = 5 * 60_000;
const HELD_REASON = {
  paused: "a pausa global das automações está ativa",
  protective: "uma saída de proteção está em andamento",
} as const;
/** Two notices of an unreadable "🔒 Não vender" list are at least this far
 * apart, whatever the episodes in between. */
export const FEES_ABOVE_LIST_NOTICE_MS = 60 * 60_000;
/** What a rule says while the list cannot be read. */
export const FEES_ABOVE_LIST_UNREADABLE =
  "Parada: não consegui ler a lista 🔒 Não vender. Nada é coletado nem vendido até conseguir; tento de novo sozinho.";
const WATCHING = "Ligada. Age quando a posição sair da faixa por cima.";
const OFF = "Desligada.";
/** What the rule says while nothing of it is under way: the option that
 * runs (the switch above the range, "coletar na faixa", the TP em escada). */
const restingMessage = (
  rule: Pick<
    FeesAboveRule,
    "enabled" | "inRange" | "ladder" | "edgeFlip" | "endedAt"
  >,
) =>
  rule.ladder?.review ??
  (rule.enabled
    ? WATCHING
    : feesInRangeOn(rule)
      ? feesInRangeWatching(rule.inRange!.minSol, rule.inRange!.reinvest)
      : tpLadderOn(rule)
        ? `TP em escada: ${tpLadderSummary(rule.ladder!)}.`
        : edgeFlipOn(rule)
          ? `Troca de forma na borda: ${edgeFlipSummary(rule.edgeFlip!)}.`
          : OFF);
const STATUS: Record<FeesAboveVerdict["why"], string> = {
  due: "Fora da faixa por cima: taxas a coletar.",
  "in-range": "Na faixa: taxas acumulando.",
  below: "Abaixo da faixa: nada a coletar agora.",
  "holds-token": "A posição tem token: só age com ela toda em SOL.",
  "not-sol": "Pool sem SOL como cotação: não age.",
  "not-owner": "As taxas desta posição vão para outra carteira: não age.",
  "below-floor": `Fora da faixa por cima; taxas abaixo do piso de ${solText(Number(FEES_ABOVE_FLOOR_LAMPORTS) / 1e9)}.`,
};

function solText(value: number) {
  return `${new Decimal(value).toDecimalPlaces(value < 0.01 ? 5 : 4).toFixed()} SOL`;
}
/** A token amount for a phone: cut, never rounded up. */
function amountText(amount: string) {
  const value = new Decimal(amount || "0");
  if (!value.isFinite()) return "?";
  if (value.gt(0) && value.lt("0.000001")) return "<0.000001";
  const [whole, fraction = ""] = value
    .toDecimalPlaces(value.gte(1000) ? 0 : 6, Decimal.ROUND_DOWN)
    .toFixed()
    .split(".");
  const grouped = whole.replace(/\B(?=(\d{3})+$)/g, ",");
  return fraction ? `${grouped}.${fraction}` : grouped;
}
const short = (mint: string) => `${mint.slice(0, 4)}…${mint.slice(-4)}`;
/** One line, whole characters: the symbol is written by the token's maker. */
const cleanSymbol = (raw: unknown) =>
  [...(typeof raw === "string" ? raw : "").replace(/[\p{C}\s]+/gu, " ").trim()]
    .slice(0, 12)
    .join("");
function symbolOf(op: Pick<Operation, "details">, mint: string) {
  const symbol = cleanSymbol(
    op.details.tokenX === mint
      ? op.details.symbolX
      : op.details.tokenY === mint
        ? op.details.symbolY
        : undefined,
  );
  return symbol || short(mint);
}
const errorText = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).slice(0, 300);

export type FeesAboveSettings = {
  slippageBps: number;
  priorityFeeLamports: number;
  /** The owner's "🔒 Não vender" list, by mint (feesAboveSplit). */
  keepMints: string[];
};
/** The sale of what `source` brought, already sized (version 2) and on the
 * ladder: zap-out.ts only has to sell it. Its `feesAboveSource` binds it to
 * that one operation. */
export function buildFeesAboveSale(
  rule: Pick<FeesAboveRule, "wallet" | "network" | "pool" | "position">,
  source: Operation,
  split: ReturnType<typeof feesAboveSplit>,
  settings: Pick<FeesAboveSettings, "slippageBps" | "priorityFeeLamports">,
  now: number,
  /** `confirmedOnly`: this rule's own claim ended incomplete (cancelled
   * with steps confirmed); `split` is what those steps brought.
   * `outside`: what of the receipts had already left the wallet, said on
   * the sale and its notice. */
  options: { confirmedOnly?: boolean; outside?: string } = {},
): Operation {
  const kind = feesAboveSource(source);
  const whole =
    source.status === "completed" && !!source.verified && !source.cancelledAt;
  const ended =
    !!options.confirmedOnly &&
    (kind === "collect" || kind === "ladder") &&
    !!source.cancelledAt &&
    source.steps.some((step) => step.status === "confirmed") &&
    !sentAndLive(source);
  if (
    !kind ||
    source.wallet !== rule.wallet ||
    source.network !== rule.network ||
    source.input.pool !== rule.pool ||
    source.input.position !== rule.position ||
    !(whole || ended)
  )
    throw new Error("Operação de origem incompatível com a venda das taxas.");
  const incomplete = source.steps.some((step) => step.status !== "confirmed");
  const at = new Date(now).toISOString();
  const ladder = protectiveLadder(
    settings.slippageBps,
    PROTECTIVE_MAX_SLIPPAGE_BPS,
  );
  const atomic = (token: FeesAboveToken) =>
    new Decimal(token.amount)
      .mul(new Decimal(10).pow(token.decimals))
      .toFixed(0);
  const copied = Object.fromEntries(
    ["name", "tokenX", "tokenY", "symbolX", "symbolY"].flatMap((key) =>
      typeof source.details[key] === "string"
        ? [[key, source.details[key]]]
        : [],
    ),
  );
  const pair =
    typeof source.details.name === "string" ? source.details.name : "posição";
  // The claim of "coletar na faixa" (fees-in-range.ts): named as such.
  const inRange = kind === "collect" && source.details.feesInRange === true;
  const step = Number(source.details.tpLadderStep);
  return {
    id: feesAboveSaleId(source.id),
    wallet: rule.wallet,
    network: rule.network,
    input: {
      action: "claim",
      pool: rule.pool,
      position: rule.position,
      zapOut: true,
      slippageBps: settings.slippageBps,
      priorityFeeLamports: settings.priorityFeeLamports,
      // The first step's limit; the ladder widens it (protective-sale).
      zapMaxPriceImpactBps: 300,
      // No minimum: each attempt is bound by its own fresh quote.
      zapMinOutputSol: "0",
    },
    status: "completed",
    verified: true,
    localExecution: true,
    createdAt: at,
    expiresAt: at,
    steps: [],
    summary:
      kind === "ladder"
        ? `TP em escada em ${pair}: vender para SOL o token que a retirada do degrau ${step + 1} trouxe. Outros saldos não são vendidos.`
        : `${inRange ? "Taxas na faixa" : "Taxas ao sair por cima"} em ${pair}: vender para SOL ${
            kind === "move"
              ? "o token que o movimento da faixa trouxe"
              : "o token das taxas coletadas"
          }. A liquidez não é tocada; outros saldos não são vendidos.`,
    details: {
      ...copied,
      position: rule.position,
      feesAbove: true,
      feesAboveSource: source.id,
      feesAboveKind: kind,
      ...(kind === "ladder" ? { tpLadderStep: step } : {}),
      ...(inRange ? { feesInRange: true } : {}),
      ...(incomplete ? { feesAbovePartial: true } : {}),
      ...(options.outside
        ? { feesAboveOutside: options.outside.slice(0, 300) }
        : {}),
      ...(split.kept.length
        ? {
            feesAboveKept: split.kept
              .map(
                (token) =>
                  `${amountText(token.amount)} ${symbolOf(source, token.mint)} (${token.why === "marcado" ? "marcado para não vender" : token.why})`,
              )
              .join("; ")
              .slice(0, 300),
          }
        : {}),
    },
    exitPreview: {
      scope: "claim",
      wallet: rule.wallet,
      pool: rule.pool,
      position: rule.position,
      quotedAt: at,
      status: "ready",
      nativeSol: "0",
      expectedOutputSol: "0",
      minimumOutputSol: "0",
      estimatedNetworkFeeSol: "0",
      blockedTokens: 0,
      tokens: split.sell.map((token) => ({
        mint: token.mint,
        symbol: symbolOf(source, token.mint),
        amountAtomic: atomic(token),
        decimals: token.decimals,
        status: "ready" as const,
        minimumOutputSol: "0",
        approvedMinimumOutputLamports: "0",
      })),
    },
    zapOut: {
      version: 2,
      state: "swapping",
      message:
        kind === "ladder"
          ? "Degrau retirado. Vendendo somente o token que a retirada trouxe para SOL."
          : "Taxas coletadas. Vendendo somente os tokens coletados para SOL.",
      tokens: split.sell.map((token) => ({
        mint: token.mint,
        amount: token.amount,
        decimals: token.decimals,
        attempts: 0,
        attemptSequence: 0,
        minimumOutputSol: "0",
        // Frozen with the sale, as for an exit.
        ladder: [...ladder],
      })),
    },
  };
}

/** The notice of a finished sale: what was collected, for how much each
 * token sold and, when the market refused the first step, on which one. */
export function feesAboveSoldNotice(
  rule: Pick<FeesAboveRule, "wallet" | "pool" | "position" | "collecting">,
  sale: Operation,
  signature?: string,
): NotificationEvent {
  // A token left without a sale (dust) is never listed as sold.
  const tokens = (sale.zapOut?.tokens ?? []).filter(
    (token) => !leftUnsold(token),
  );
  const dust = (sale.zapOut?.tokens ?? []).filter(
    (token) => leftUnsold(token) && token.dust,
  );
  const moved = sale.details.feesAboveKind === "move";
  const ladderStep =
    sale.details.feesAboveKind === "ladder"
      ? Number(sale.details.tpLadderStep) + 1
      : undefined;
  const total = tokens.reduce(
    (sum, token) =>
      typeof token.receivedSol === "number" &&
      Number.isFinite(token.receivedSol)
        ? sum + token.receivedSol
        : sum,
    0,
  );
  const collected = rule.collecting;
  return {
    type: "fees-above",
    level: "info",
    wallet: rule.wallet,
    pool: rule.pool,
    position: rule.position,
    title:
      ladderStep !== undefined
        ? `📈 TP em escada: degrau ${ladderStep} ${tokens.length ? "vendido" : "retirado (nada vendido)"}`
        : !tokens.length
          ? "Taxas coletadas (nada vendido)"
          : moved
            ? "Taxas do movimento vendidas"
            : sale.details.feesInRange === true
              ? "Taxas coletadas e vendidas (na faixa)"
              : "Taxas coletadas e vendidas (saiu por cima)",
    details: [
      sale.details.feesAbovePartial === true
        ? ladderStep !== undefined
          ? "A retirada ficou incompleta: só parte das transações confirmou. O restante da liquidez do degrau continua na posição."
          : "A coleta ficou incompleta: só parte das transações confirmou. O restante das taxas continua na posição."
        : "",
      ladderStep === undefined &&
      !moved &&
      collected &&
      sale.details.feesAbovePartial !== true
        ? `Coletado: ${amountText(collected.feeX)} ${collected.symbolX} + ${solText(Number(collected.feeY) || 0)}.`
        : "",
      ...tokens.map((token) => {
        const name = symbolOf(sale, token.mint);
        const got =
          typeof token.receivedSol === "number" &&
          Number.isFinite(token.receivedSol)
            ? ` por ${solText(token.receivedSol)}`
            : "";
        const first = token.ladder?.[0];
        const climbed =
          (token.step ?? 0) > 0 && token.slippageBps !== undefined
            ? ` O mercado recusou ${first !== undefined ? `${first / 100}%` : "o primeiro degrau"}: vendeu no degrau de ${token.slippageBps / 100}% de slippage.`
            : "";
        return `Vendido: ${amountText(token.amount)} ${name}${got}.${climbed}`;
      }),
      tokens.length > 1 && total > 0 ? `Total: ${solText(total)}.` : "",
      dust.length
        ? `Poeira deixada na carteira: ${dust
            .map(
              (token) =>
                `${amountText(token.amount)} ${symbolOf(sale, token.mint)}`,
            )
            .join(" e ")} (vender custaria mais que o valor).`
        : "",
      typeof sale.details.feesAboveKept === "string"
        ? `Ficou na carteira: ${sale.details.feesAboveKept}.`
        : "",
      typeof sale.details.feesAboveOutside === "string"
        ? `Vendido só o que a carteira ainda tinha do coletado, além do saldo de antes da coleta (o resto saiu por fora desta automação): ${sale.details.feesAboveOutside}.`
        : "",
      ladderStep !== undefined
        ? "O resto da posição continua, com o TP/SL vigiando. O SOL da retirada voltou para a carteira."
        : "A liquidez não foi tocada.",
    ].filter(Boolean),
    signature,
    subject: sale.id,
  };
}

export type FeesAboveDependencies = {
  observed?: (wallet: string, positions: Position[]) => void;
  now: () => number;
  network: string;
  /** The engine's unlocked vault; undefined while it is locked. */
  vault: () => { wallet: string; grant: string } | null | undefined;
  /** Mainnet with a Jupiter key: without them nothing can be sold. */
  available: () => boolean;
  /** The owner's limits and "não vender" list; null while nobody is paired.
   * It throws KeepListUnreadableError when the list cannot be read: nothing
   * is sold then, and the rules and the owner are told why. */
  settings: (wallet: string) => Promise<FeesAboveSettings | null>;
  paused: (wallet: string) => Promise<boolean>;
  /** A protective exit of any position is under way (Jupiter quota). */
  protectiveExit: (wallet: string) => Promise<boolean>;
  rules: {
    list: (wallet: string) => Promise<FeesAboveRule[]>;
    replace: (before: FeesAboveRule, after: FeesAboveRule) => Promise<boolean>;
  };
  /** Chain state of these positions (no PnL, no prices). */
  positions: (wallet: string, addresses: string[]) => Promise<Position[]>;
  followers: (wallet: string) => Promise<RangeFollowRule[]>;
  exits: (wallet: string) => Promise<PositionExitRule[]>;
  /** Every operation of one position. */
  operations: (wallet: string, position: string) => Promise<Operation[]>;
  getOperation: (id: string, wallet: string) => Promise<Operation | null>;
  /** The unsigned claim, reserved for the position, the follower paused
   * around it (planFeesAboveClaim). `inRange`: the claim of "coletar na
   * faixa", marked so on its record. */
  plan: (
    rule: FeesAboveRule,
    grant: string,
    settings: FeesAboveSettings,
    /** `ladder`: instead of the claim, the withdrawal of a step of the TP
     * em escada: `removeBps` of the liquidity; `tokenCeiling` (the token's
     * units) is the most its receipt may bring to be sold. */
    options?: {
      inRange?: boolean;
      ladder?: {
        step: number;
        removeBps: number;
        token: string;
        tokenCeiling: string;
      };
    },
  ) => Promise<Operation>;
  /** "Coletar na faixa" (fees-in-range.ts): the lamports that selling
   * `amountAtomic` of `mint` for SOL quotes now, asked as an optional
   * lookup of the Jupiter budget (it yields to a protective exit and to the
   * last of the quota). It throws without an answer: no claim that cycle.
   * Absent: that option never claims. */
  inRangeQuote?: (
    mint: string,
    amountAtomic: string,
    settings: FeesAboveSettings,
  ) => Promise<string>;
  /** The tip assumed per transaction (its cap when dynamic); it throws when
   * it cannot be read. Absent, as `inRangeQuote`. */
  tipLamports?: () => number;
  execute: (
    op: Operation,
    grant: string,
    beforeSign?: () => Promise<void>,
  ) => Promise<unknown>;
  /** `onlyIf` is checked on the very record the cancel replaces. */
  cancel: (
    id: string,
    wallet: string,
    onlyIf?: (op: Operation) => boolean,
  ) => Promise<unknown>;
  /** Mark this claim as having no sale to come: the sweeps may take its
   * token (wallet-sweep.ts, feesAwaitingSale). Best effort. */
  release?: (claim: Operation) => Promise<unknown>;
  /** "Coletar na faixa" with reinvest: the unsigned deposit ("Adicionar")
   * of what claim `source` brought back into the position's range.
   * Absent: reinvest never runs (what was claimed stays in the wallet). */
  planReinvest?: (
    rule: FeesAboveRule,
    grant: string,
    settings: FeesAboveSettings,
    deposit: {
      source: string;
      amountX: string;
      amountY: string;
      minBin: number;
      maxBin: number;
      strategy?: Position["strategy"];
    },
  ) => Promise<Operation>;
  /** Plan the reshape of "troca de forma na borda" (edge-flip.ts): the
   * whole range, in `strategy`, in one transaction. Absent: it never runs. */
  planFlip?: (
    rule: FeesAboveRule,
    grant: string,
    settings: FeesAboveSettings,
    flip: {
      zone: "center" | "edge";
      /** The zone the rule had (the hysteresis of the plan's own check). */
      from?: "center" | "edge";
      edgeBins: number;
      strategy: Position["strategy"] & string;
      minBin: number;
      maxBin: number;
    },
  ) => Promise<Operation>;
  /** Read the receipts of an operation that ended (best effort). */
  hydrate?: (op: Operation) => Promise<unknown>;
  /** Every signature is finalized without error. */
  finalized: (signatures: string[]) => Promise<boolean>;
  /** The tokens the operation's verified receipts brought (zap-out.ts). */
  receipts: (
    op: Operation,
    options?: { confirmedOnly?: boolean },
  ) => FeesAboveToken[] | null;
  /** What the wallet holds of a mint now, in atomic units, read from a
   * bank at or after `minSlot`: in `accounts` only (heldInAccounts), or
   * over all its token accounts without them (heldAtomic; receipts read
   * before the accounts were recorded). Null when it cannot be read that
   * fresh: no sale is sized then. */
  balance: (
    wallet: string,
    mint: string,
    minSlot: number,
    accounts?: string[],
  ) => Promise<bigint | null>;
  /** False when a record with this id already exists. */
  createSale: (sale: Operation) => Promise<boolean>;
  /** The recovery job that sells it (operation-recovery.ts). */
  startSale: (sale: Operation, grant: string) => Promise<unknown>;
  recoveryActive: (id: string) => boolean;
  notify: (event: NotificationEvent) => void;
  audit: (event: AuditInput) => Promise<unknown>;
  log: (message: string) => void;
};

type Context = {
  wallet: string;
  grant: string;
  settings: FeesAboveSettings;
  held?: "paused" | "protective";
  /** The positions read succeeded (an absent position is then absent). */
  read: boolean;
  positions: Map<string, Position>;
  followers: RangeFollowRule[];
  exits: PositionExitRule[];
};

export function createFeesAbove(d: FeesAboveDependencies) {
  const stamp = () => new Date(d.now()).toISOString();
  async function save(before: FeesAboveRule, patch: Partial<FeesAboveRule>) {
    const after = { ...before, ...patch, updatedAt: stamp() };
    return (await d.rules.replace(before, after)) ? after : null;
  }
  const audit = (
    rule: FeesAboveRule,
    message: string,
    data: Record<string, unknown> = {},
    level: AuditInput["level"] = "info",
    operation?: string,
    /** A step of "coletar na faixa" (true), of the TP em escada
     * ("ladder") or of the troca de forma na borda ("edge-flip"): named as
     * such. */
    scope: boolean | "ladder" | "edge-flip" = false,
  ) =>
    Promise.resolve(
      d.audit({
        wallet: rule.wallet,
        category: "automation",
        level,
        position: rule.position,
        ...(operation ? { operation } : {}),
        message: `${scope === "ladder" ? TP_LADDER_ORIGIN : scope === "edge-flip" ? EDGE_FLIP_ORIGIN : scope ? "Taxas na faixa" : "Taxas ao sair por cima"}: ${message}`,
        data: {
          origin:
            scope === "ladder"
              ? TP_LADDER_ORIGIN
              : scope === "edge-flip"
                ? EDGE_FLIP_ORIGIN
                : scope
                  ? FEES_IN_RANGE_ORIGIN
                  : FEES_ABOVE_ORIGIN,
          pool: rule.pool,
          ...data,
        },
      }),
    ).catch((error) => (logSwallowed("fees-above:audit", error), undefined));
  const idle = restingMessage;
  function withSale(
    ladder: NonNullable<FeesAboveRule["ladder"]>,
    index: number,
    state: "pending" | "completed" | "retained",
    id?: string,
  ) {
    return {
      ...ladder,
      steps: ladder.steps.map((s, i) =>
        i === index ? { ...s, sale: { state, id, at: stamp() } } : s,
      ),
    };
  }
  /** The claim in flight is the one of "coletar na faixa". */
  const collectingInRange = (rule: FeesAboveRule) =>
    rule.collecting?.inRange === true;
  /** What is in flight, for the audit: "coletar na faixa", a step of the
   * TP em escada, or the fees above the range. */
  const collectingScope = (rule: FeesAboveRule): boolean | "ladder" =>
    rule.collecting?.ladderStep !== undefined
      ? "ladder"
      : collectingInRange(rule);
  /** The scope of a sale of this service, for the audit. */
  const saleScope = (sale: Operation): boolean | "ladder" =>
    sale.details.feesAboveKind === "ladder"
      ? "ladder"
      : sale.details.feesInRange === true;

  /** Last notice of an unreadable list (a limit of frequency only: the
   * episode itself is on the rules). */
  let listToldAt = -Infinity;
  /** The "🔒 Não vender" list cannot be read: no step runs (nothing is
   * sold without it). Every rule says why while it lasts, and the owner is
   * told once per episode, after FEES_ABOVE_WAIT_TELL_MS of it (one failed
   * read is not news) and never more often than FEES_ABOVE_LIST_NOTICE_MS. */
  async function listUnreadable(wallet: string, rules: FeesAboveRule[]) {
    const now = d.now();
    const marked: FeesAboveRule[] = [];
    for (const rule of rules) {
      const episode = rule.keepListUnreadable;
      const next =
        episode && rule.message === FEES_ABOVE_LIST_UNREADABLE
          ? rule
          : await save(rule, {
              keepListUnreadable: {
                ...episode,
                since: episode?.since ?? stamp(),
                message: rule.message,
              },
              message: FEES_ABOVE_LIST_UNREADABLE,
            });
      if (next) marked.push(next);
    }
    if (!marked.length) return;
    const since = Math.min(
      ...marked.map((rule) => Date.parse(rule.keepListUnreadable!.since)),
    );
    if (
      marked.some((rule) => rule.keepListUnreadable!.told) ||
      !(now - since >= FEES_ABOVE_WAIT_TELL_MS) ||
      now - listToldAt < FEES_ABOVE_LIST_NOTICE_MS
    )
      return;
    let told = false;
    for (const rule of marked)
      if (
        await save(rule, {
          keepListUnreadable: { ...rule.keepListUnreadable!, told: true },
        })
      )
        told = true;
    if (!told) return;
    listToldAt = now;
    const collected = marked.some(
      (rule) => rule.pendingOperation || rule.saleOperation,
    );
    // Rules that only collect in the range are named as such.
    const inRange = marked.every(
      (rule) => !rule.enabled && feesInRangeOn(rule),
    );
    await audit(
      marked[0],
      "lista 🔒 Não vender ilegível: nada coletado nem vendido.",
      { since: new Date(since).toISOString(), rules: marked.length },
      "warning",
      undefined,
      inRange,
    );
    d.notify({
      type: "fees-above",
      level: "warning",
      wallet,
      title: `${inRange ? "Taxas na faixa" : "Taxas ao sair por cima"}: parada, não consegui ler a lista 🔒 Não vender`,
      details: [
        `Há ${Math.max(1, Math.round((now - since) / 60_000))} min não consigo ler a lista de tokens que você marcou para não vender. Sem ela esta automação não coleta nem vende nada${marked.length > 1 ? ` (${marked.length} posições)` : ""}.`,
        ...(collected
          ? [
              "Há taxas já coletadas: o token fica na carteira, sem vender, até a lista voltar.",
            ]
          : []),
        "Tento de novo sozinho a cada verificação e sigo de onde parei. Se continuar, abra ⚙️ Ajustes → 🧹 Varredura automática no bot e refaça a lista.",
        "A liquidez não foi tocada.",
      ],
      subject: `keep-list:${wallet}:${since}`,
    });
  }
  /** The list is read again: each rule says what it said before. */
  async function listReadable(rule: FeesAboveRule) {
    const episode = rule.keepListUnreadable;
    if (!episode) return rule;
    return (
      (await save(rule, {
        keepListUnreadable: undefined,
        ...(rule.message === FEES_ABOVE_LIST_UNREADABLE
          ? { message: episode.message }
          : {}),
      })) ?? rule
    );
  }

  /** A collection (or its plan) failed: backed off, told on the second
   * failure in a row. */
  async function failed(
    rule: FeesAboveRule,
    reason: string,
    inRange = collectingInRange(rule),
  ) {
    const failures = (rule.failures || 0) + 1;
    const wait = feesAboveRetryMs(failures);
    const minutes = Math.round(wait / 60_000);
    const text = `Coleta não feita: ${reason.replace(/\.$/, "")}. Nova tentativa em ${minutes} min.`;
    const saved = await save(rule, {
      pendingOperation: undefined,
      collecting: undefined,
      state: "watching",
      failures,
      retryAt: new Date(d.now() + wait).toISOString(),
      message: text,
      last: { at: stamp(), text },
    });
    await audit(
      rule,
      "coleta não feita.",
      { error: reason, failures },
      "warning",
      undefined,
      inRange,
    );
    if (saved && failures === FEES_ABOVE_FAILURES_TO_TELL)
      d.notify({
        type: "fees-above",
        level: "warning",
        wallet: rule.wallet,
        pool: rule.pool,
        position: rule.position,
        title: `${inRange ? "Taxas na faixa" : "Taxas ao sair por cima"}: não consegui coletar`,
        details: [
          reason,
          `As taxas continuam na posição; nada foi vendido. Tento de novo sozinho em ${minutes} min.`,
          "Se preferir, colete pelo card da posição (💸 Coletar + vender).",
        ],
        subject: `${rule.position}:collect-failed`,
      });
    return saved;
  }

  /** The fee token is in the wallet and its sale has to wait (the global
   * pause, a protection under way): never in silence for long. Told once,
   * with the reason, after FEES_ABOVE_WAIT_TELL_MS. */
  async function waiting(rule: FeesAboveRule, reason: string, since?: number) {
    const now = d.now();
    const started = Date.parse(rule.waitSince || "");
    if (!Number.isFinite(started)) {
      await save(rule, {
        waitSince: new Date(
          since !== undefined && Number.isFinite(since) ? since : now,
        ).toISOString(),
        waitTold: undefined,
      });
      return;
    }
    if (rule.waitTold || now - started < FEES_ABOVE_WAIT_TELL_MS) return;
    const ladder = rule.collecting?.ladderStep !== undefined;
    const text = `${ladder ? "Venda do degrau da escada" : "Venda das taxas"} em espera: ${reason}.`;
    if (!(await save(rule, { waitTold: true, message: text }))) return;
    await audit(
      rule,
      "venda em espera.",
      { reason, since: rule.waitSince },
      "info",
      undefined,
      collectingScope(rule),
    );
    d.notify({
      type: "fees-above",
      level: "warning",
      wallet: rule.wallet,
      pool: rule.pool,
      position: rule.position,
      title: ladder
        ? "📈 TP em escada: venda do degrau em espera"
        : "Venda das taxas em espera",
      details: [
        ladder
          ? `O token retirado no degrau ${rule.collecting!.ladderStep! + 1} está na carteira (ou a retirada aguarda); a venda espera porque ${reason}.`
          : `O token das taxas coletadas está na carteira; a venda espera porque ${reason}.`,
        "Ela segue sozinha quando isso terminar. Não precisa fazer nada.",
        ladder ? "O resto da posição continua." : "A liquidez não foi tocada.",
      ],
      subject: `${rule.position}:waiting:${rule.waitSince}`,
    });
  }

  /** What of `sell` (sized by the receipts of `source`) is provably still
   * the source's in the wallet. The receipts say what came; the wallet may
   * have lost it since (the owner's own sale or transfer, a sweep): a sale
   * sized from the receipts alone would then sell another balance of the
   * same token. For each token: what the wallet holds now in the accounts
   * the source's receipts name (`walletTokenAccounts`; another account of
   * the same mint, such as a temporary one of an isolated sale, is not the
   * source's), read from a bank at or after the source's last receipt,
   * minus what it held there right before the source (the least
   * `walletTokensBefore` of its receipts naming the token: two of them in
   * one slot, a bundle, are in no order by slot alone; a receipt read
   * before that was recorded: 0), never more than the receipts.
   * `outside`: each token of which less than the receipts is left
   * (`left`, maybe "0"). Null when a balance cannot be read. */
  async function stillHeld(
    wallet: string,
    source: Operation,
    sell: FeesAboveToken[],
    options: { confirmedOnly?: boolean },
  ) {
    const signatures = new Set(
      source.steps.flatMap((step) =>
        step.signature &&
        (!options.confirmedOnly || step.status === "confirmed")
          ? [step.signature]
          : [],
      ),
    );
    const receipts = (source.events ?? []).filter((event) =>
      signatures.has(event.signature),
    );
    const slots = receipts.map((event) => event.slot ?? NaN);
    if (!slots.length || !slots.every((slot) => Number.isSafeInteger(slot)))
      return null;
    const minSlot = Math.max(1, ...slots);
    const atomicOf = (value: Decimal) =>
      value.isFinite() && value.isInteger() && value.gte(0)
        ? BigInt(value.toFixed(0))
        : undefined;
    const kept: FeesAboveToken[] = [];
    const outside: { token: FeesAboveToken; left: string }[] = [];
    for (const token of sell) {
      const unit = new Decimal(10).pow(token.decimals);
      const sized = atomicOf(new Decimal(token.amount).mul(unit));
      if (sized === undefined) return null;
      const naming = receipts.filter((event) =>
        event.tokens.some((row) => row.mint === token.mint),
      );
      const before = naming
        .map((event) => {
          const recorded = event.walletTokensBefore;
          return recorded
            ? (atomicOf(new Decimal(recorded[token.mint] ?? "0")) ?? 0n)
            : 0n;
        })
        .reduce<bigint | undefined>(
          (least, value) =>
            least === undefined || value < least ? value : least,
          undefined,
        );
      // All of them say which accounts, or the wallet's whole balance.
      const accounts = naming.every(
        (event) => event.walletTokenAccounts?.[token.mint],
      )
        ? [
            ...new Set(
              naming.flatMap((event) => event.walletTokenAccounts![token.mint]),
            ),
          ]
        : undefined;
      const held = await d.balance(wallet, token.mint, minSlot, accounts);
      if (held === null) return null;
      const free = held - (before ?? 0n);
      const sellable = free < sized ? free : sized;
      if (sellable > 0n)
        kept.push({
          ...token,
          amount: new Decimal(sellable.toString()).div(unit).toFixed(),
        });
      if (sellable < sized)
        outside.push({
          token,
          left:
            sellable > 0n
              ? new Decimal(sellable.toString()).div(unit).toFixed()
              : "0",
        });
    }
    return { sell: kept, outside };
  }

  /** Sell what `source` brought, by its receipts. Returns the rule as it
   * was left; `waiting` when the receipts are not final yet. */
  async function sellFrom(
    rule: FeesAboveRule,
    source: Operation,
    kind: "collect" | "ladder" | "move",
    ctx: Context,
    /** The claim ended incomplete: only what its confirmed steps brought. */
    options: { confirmedOnly?: boolean } = {},
  ): Promise<"waiting" | "done"> {
    const incomplete =
      !!options.confirmedOnly &&
      source.steps.some((step) => step.status !== "confirmed");
    // The claim of "coletar na faixa": its steps are named as such.
    const inRange = kind === "collect" && source.details.feesInRange === true;
    const ladderStep = Number(source.details.tpLadderStep);
    // A batch count is not a measure of liquidity. Record only receipts
    // matched to confirmed blocks and require a new basis after a partial.
    const partial = kind === "ladder" && incomplete;
    const review =
      "Retirada parcial. Confira a composição restante e reconfigure a escada para continuar.";
    const withdrawal = () => ({
      total: source.steps.length,
      blocks: source.steps
        .filter((s) => s.status === "confirmed")
        .map((s) => {
          const event = source.events?.find((e) => e.signature === s.signature);
          return {
            index: s.index,
            signature: s.signature,
            slot: event?.slot,
            tokens: event?.tokens,
            solDelta: event?.solDelta,
          };
        }),
    });
    const settled: Partial<FeesAboveRule> = {
      waitSince: undefined,
      waitTold: undefined,
      balanceUnreadSince: undefined,
      ...(kind === "ladder"
        ? {
            pendingOperation: undefined,
            ...(rule.ladder
              ? {
                  ladder: {
                    ...rule.ladder,
                    ...(partial ? { review } : {}),
                    steps: rule.ladder.steps.map((step, index) =>
                      index === ladderStep && !step.doneAt
                        ? {
                            ...step,
                            withdrawal: withdrawal(),
                            ...(partial
                              ? { partialAt: stamp() }
                              : { doneAt: stamp() }),
                          }
                        : step,
                    ),
                    since: undefined,
                    seenAt: undefined,
                    retryAt: undefined,
                    failures: undefined,
                  },
                }
              : {}),
          }
        : {
            // What was pending before this source is gone with it.
            feesSeen: undefined,
            ...(kind === "collect"
              ? {
                  pendingOperation: undefined,
                  collectedAt: stamp(),
                  failures: 0,
                  retryAt: undefined,
                }
              : { movesSince: source.createdAt }),
          }),
    };
    const part = !incomplete
      ? ""
      : kind === "ladder"
        ? " A retirada ficou incompleta. Confira a posição e reconfigure a escada."
        : " A coleta ficou incompleta: o restante das taxas continua na posição.";
    const stepTitle = `📈 TP em escada: degrau ${ladderStep + 1}`;
    /** `gone`: the token cannot be told apart from the owner's earlier
     * balance any more (the pointer to the sweep says so). */
    const leave = async (
      text: string,
      tell: boolean,
      reason?: string,
      gone = false,
    ) => {
      const saved = await save(rule, {
        ...settled,
        ...(settled.ladder
          ? { ladder: withSale(settled.ladder, ladderStep, "retained") }
          : {}),
        collecting: undefined,
        state: "watching",
        message: idle({ ...rule, ...settled }),
        last: { at: stamp(), text },
      });
      if (!saved) return;
      // No sale will come for this claim: its token is free for the sweeps
      // (the notice below points the owner to "Vender tudo").
      if (kind !== "move")
        await Promise.resolve(d.release?.(source)).catch(
          (error) => (logSwallowed("fees-above:leave", error), undefined),
        );
      await audit(
        rule,
        reason ? "tokens deixados na carteira." : "nada a vender.",
        { source: source.id, kind, text, ...(reason ? { reason } : {}) },
        reason ? "warning" : "info",
        source.id,
        kind === "ladder" ? "ladder" : inRange,
      );
      if (tell || partial)
        d.notify({
          type: "fees-above",
          level: reason || partial ? "warning" : "info",
          wallet: rule.wallet,
          pool: rule.pool,
          position: rule.position,
          title:
            kind === "ladder"
              ? `${stepTitle} retirado, ${reason ? "mas não vendido" : "nada a vender"}`
              : reason
                ? "Taxas coletadas, mas não vendidas"
                : "Taxas coletadas (nada a vender)",
          details: [
            text,
            ...(partial ? [review] : []),
            ...(gone
              ? [
                  "O que houver desse token na carteira é seu: para vender, 🧹 Vender tudo para SOL, no menu do bot.",
                ]
              : reason
                ? [
                    `O token ${kind === "ladder" ? "retirado" : "coletado"} ficou na carteira. Para vender: 🧹 Vender tudo para SOL, no menu do bot.`,
                  ]
                : []),
            kind === "ladder"
              ? "O resto da posição continua, com o TP/SL vigiando."
              : "A liquidez não foi tocada.",
          ],
          subject: `${source.id}:left`,
        });
    };
    let amounts: FeesAboveToken[] | null;
    try {
      amounts = d.receipts(source, options);
    } catch (error) {
      await leave(
        `Recibo inválido: ${errorText(error)}`,
        true,
        errorText(error),
      );
      return "done";
    }
    const signatures = source.steps.flatMap((step) =>
      step.signature && (!options.confirmedOnly || step.status === "confirmed")
        ? [step.signature]
        : [],
    );
    if (
      !amounts ||
      ((kind === "ladder" || amounts.length > 0) &&
        (!signatures.length || !(await d.finalized(signatures))))
    ) {
      // Verified receipts and finality come within seconds; an operation
      // that never gets them is not sold by guesswork.
      const since = Date.parse(source.createdAt);
      if (d.now() - since > FEES_ABOVE_RECEIPT_WAIT_MS) {
        await leave(
          `O recibo da ${kind === "ladder" ? "retirada" : "coleta"} não pôde ser comprovado: nada foi vendido.${part}`,
          true,
          "recibo não comprovado",
        );
        return "done";
      }
      const message = `Aguardando o recibo final da ${kind === "ladder" ? "retirada" : "coleta"} para vender.`;
      if (rule.message !== message) await save(rule, { message });
      return "waiting";
    }
    const position = ctx.positions.get(rule.position);
    if (kind === "move" && amounts.length) {
      // Defence in depth: a move of a SOL-only position returns no token
      // capital, so its receipt can only show fees of the pool's token, and
      // no more than fees could plausibly be. Anything else is not sold.
      const poolX =
        position?.pool.x.mint ??
        (typeof source.details.tokenX === "string"
          ? source.details.tokenX
          : undefined);
      const follower = ctx.followers.find(
        (item) => item.position === rule.position,
      );
      const capitalSol = follower?.amountY
        ? new Decimal(follower.amountY).div(1e9).toFixed()
        : position?.amountY;
      const ceiling = feesAboveMoveCeiling({
        seenFeeX: rule.feesSeen,
        capitalSol,
        priceSol: position?.pool.price,
      });
      const strange = amounts.find(
        (token) =>
          token.mint !== poolX ||
          !ceiling ||
          new Decimal(token.amount).gt(ceiling),
      );
      if (strange) {
        await leave(
          `O recibo do movimento mostra ${amountText(strange.amount)} ${symbolOf(source, strange.mint)}, ${
            strange.mint !== poolX
              ? "que não é o token da pool"
              : ceiling
                ? `acima do que as taxas poderiam ser (até ${amountText(ceiling.toFixed())})`
                : "e não há leitura das taxas para conferir"
          }: nada foi vendido, por segurança.`,
          true,
          "recibo do movimento fora do esperado para taxas",
        );
        return "done";
      }
    }
    if (kind === "ladder" && amounts.length) {
      // Defence in depth: a withdrawal of a SOL pool brings SOL and the
      // pool's token, no more of it than its share of the position read
      // when it was planned (with a margin). Anything else is not sold.
      const poolToken =
        typeof source.details.tpLadderToken === "string"
          ? source.details.tpLadderToken
          : undefined;
      let ceiling: Decimal | undefined;
      try {
        ceiling = new Decimal(String(source.details.tpLadderCeiling ?? ""));
        if (!ceiling.isFinite() || ceiling.lt(0)) ceiling = undefined;
      } catch {
        ceiling = undefined;
      }
      const strange = amounts.find(
        (token) =>
          !poolToken ||
          token.mint !== poolToken ||
          !ceiling ||
          new Decimal(token.amount).gt(ceiling),
      );
      if (strange) {
        await leave(
          `O recibo da retirada mostra ${amountText(strange.amount)} ${symbolOf(source, strange.mint)}, ${
            !poolToken || strange.mint !== poolToken
              ? "que não é o token da pool"
              : ceiling
                ? `acima do que a parte do degrau poderia trazer (até ${amountText(ceiling.toFixed())})`
                : "e não há leitura da posição para conferir"
          }: nada foi vendido, por segurança.${part}`,
          true,
          "recibo da retirada fora do esperado para o degrau",
        );
        return "done";
      }
    }
    const splitContext = {
      keepMints: ctx.settings.keepMints,
      ...(position && position.pool.y.mint === SOL
        ? {
            priced: {
              mint: position.pool.x.mint,
              priceSol: position.pool.price,
            },
          }
        : {}),
    };
    let split = feesAboveSplit(amounts, splitContext);
    /** What of the receipts already left the wallet (stillHeld). */
    let outside: { token: FeesAboveToken; left: string }[] = [];
    if (split.sell.length) {
      const held = await stillHeld(rule.wallet, source, split.sell, options);
      if (!held) {
        // Read again on the next look: nothing is sized without it, and
        // not for ever (the sweeps leave the token to this sale meanwhile).
        const since = Date.parse(rule.balanceUnreadSince ?? "");
        if (
          Number.isFinite(since) &&
          d.now() - since > FEES_ABOVE_RECEIPT_WAIT_MS
        ) {
          await leave(
            `Não consegui ler o saldo da carteira do token ${kind === "ladder" ? "retirado" : "coletado"} por ${FEES_ABOVE_RECEIPT_WAIT_MS / 60_000} min: nada foi vendido.${part}`,
            true,
            "saldo da carteira ilegível",
          );
          return "done";
        }
        const message =
          "Aguardando a leitura do saldo da carteira para vender.";
        if (rule.message !== message || !Number.isFinite(since))
          await save(rule, {
            message,
            ...(Number.isFinite(since) ? {} : { balanceUnreadSince: stamp() }),
          });
        return "waiting";
      }
      outside = held.outside;
      if (outside.length) {
        // What is left may now be too little to be worth its sale.
        const capped = feesAboveSplit(held.sell, splitContext);
        split = { sell: capped.sell, kept: [...split.kept, ...capped.kept] };
      }
    }
    const outsideText = outside
      .map(
        ({ token, left }) =>
          `${amountText(token.amount)} ${symbolOf(source, token.mint)} ${kind === "ladder" ? "retirados" : "coletados"}, ${
            left === "0" ? "nenhum restava" : `restavam ${amountText(left)}`
          }`,
      )
      .join("; ");
    const kept = split.kept
      .map(
        (token) =>
          `${amountText(token.amount)} ${symbolOf(source, token.mint)} (${token.why === "marcado" ? "marcado para não vender" : token.why})`,
      )
      .join("; ");
    if (!split.sell.length && outside.length) {
      await leave(
        `O token ${kind === "ladder" ? "retirado" : "coletado"} não está mais na carteira além do saldo que ela já tinha antes da ${kind === "ladder" ? "retirada" : "coleta"} (${outsideText}): saiu por fora desta automação (uma venda ou transferência sua, ou o 🧹 Vender tudo). Nada foi vendido, para não vender outro saldo seu.${kept ? ` Mantido na carteira: ${kept}.` : ""}${part}`,
        true,
        "token coletado fora da carteira",
        true,
      );
      return "done";
    }
    if (!split.sell.length) {
      await leave(
        (kept
          ? `${kind === "ladder" ? "Retirado" : "Coletado"} e mantido na carteira: ${kept}.`
          : kind === "ladder"
            ? "A retirada trouxe só SOL; nenhum token a vender."
            : kind === "collect"
              ? "Taxas coletadas em SOL; nenhum token a vender."
              : "O movimento não trouxe token a vender.") + part,
        // One notice per collection; a move has the follower's own.
        kind !== "move",
      );
      return "done";
    }
    const sale = buildFeesAboveSale(
      rule,
      source,
      split,
      ctx.settings,
      d.now(),
      { ...options, ...(outsideText ? { outside: outsideText } : {}) },
    );
    // The id is the lock: after a restart the record is found, not redone.
    const created = await d.createSale(sale);
    const stored = created ? sale : await d.getOperation(sale.id, rule.wallet);
    if (!stored) throw new Error("Venda das taxas não registrada.");
    const text = `Vendendo ${split.sell
      .map(
        (token) =>
          `${amountText(token.amount)} ${symbolOf(source, token.mint)}`,
      )
      .join(" e ")} para SOL.`;
    // Linked before it starts: a restart in between finds it and starts it.
    const linked = await save(rule, {
      ...settled,
      ...(settled.ladder
        ? { ladder: withSale(settled.ladder, ladderStep, "pending", stored.id) }
        : {}),
      ...(incomplete && !partial ? { collecting: undefined } : {}),
      saleOperation: stored.id,
      state: "selling",
      message: text,
      last: { at: stamp(), text },
    });
    if (!linked) return "done";
    if (partial)
      d.notify({
        type: "fees-above",
        level: "warning",
        wallet: rule.wallet,
        pool: rule.pool,
        position: rule.position,
        title: "TP em escada · retirada parcial",
        details: [review],
        subject: source.id + ":partial",
      });
    if (created)
      await audit(
        rule,
        kind === "move"
          ? "venda do token trazido pelo movimento da faixa."
          : kind === "ladder"
            ? `venda do token do degrau ${ladderStep + 1}.`
            : "venda do token coletado.",
        {
          source: source.id,
          kind,
          sell: split.sell,
          kept: split.kept,
          ...(outside.length ? { outside } : {}),
          ladder: stored.zapOut?.tokens[0]?.ladder,
        },
        "info",
        stored.id,
        kind === "ladder" ? "ladder" : inRange,
      );
    if (!d.recoveryActive(stored.id) && stored.zapOut?.state !== "completed")
      await d.startSale(stored, ctx.grant);
    return "done";
  }

  /** The TP em escada stops until the owner arms it again: its record says
   * why (`review`), and so do the audit and a notice, so whoever follows it
   * on Telegram hears it too. */
  async function stopLadder(
    rule: FeesAboveRule,
    review: string,
    patch: Partial<FeesAboveRule> = {},
  ) {
    const saved = await save(rule, {
      ladder: { ...rule.ladder!, review },
      message: review,
      ...patch,
    });
    if (!saved) return;
    await audit(rule, "parada.", { review }, "warning", undefined, "ladder");
    d.notify({
      type: "fees-above",
      level: "warning",
      wallet: rule.wallet,
      pool: rule.pool,
      position: rule.position,
      title: "📈 TP em escada parado",
      details: [
        review,
        "Nenhum degrau vende até você armar a escada de novo: no painel, em Automações, ou com /tpsl <n> escada.",
        "O TP/SL da posição, se estiver ligado, continua vigiando.",
      ],
      subject: `${rule.position}:ladder-stopped:${rule.ladder!.setAt}`,
    });
  }

  /** The claim this rule signed: settled, still in flight, or ended some
   * other way. It is never left open: an operation of this automation
   * pending on the position would keep a stop loss waiting. */
  async function settleClaim(rule: FeesAboveRule, ctx: Context) {
    let op = await d.getOperation(rule.pendingOperation!, rule.wallet);
    if (!op) {
      if (rule.ladder && rule.collecting?.ladderStep !== undefined) {
        await stopLadder(
          rule,
          "Retirada sem registro. Verifique a operação e reconfigure a escada.",
          {
            state: "watching",
            pendingOperation: undefined,
            collecting: undefined,
          },
        );
        return;
      }
      await save(rule, {
        pendingOperation: undefined,
        collecting: undefined,
        state: "watching",
        message: idle(rule),
        ...(rule.edgeFlip?.to
          ? { edgeFlip: { ...rule.edgeFlip, to: undefined } }
          : {}),
      });
      return;
    }
    // The deposit that reinvests what a claim brought: its own settlement.
    if (isFeesReinvestDeposit(op)) return settleReinvest(rule, op, ctx);
    // The reshape of the troca de forma na borda: its own too.
    if (isEdgeFlipReshape(op)) return settleEdgeFlip(rule, op);
    // The withdrawal of a step of the TP em escada, or a claim.
    const kind = feesAboveSource(op) === "ladder" ? "ladder" : "collect";
    const what = kind === "ladder" ? "a retirada do degrau" : "a coleta";
    if (op.status === "completed" && op.verified && !op.cancelledAt) {
      // The fees are in the wallet; selling them is still a signature.
      if (ctx.held) return waiting(rule, HELD_REASON[ctx.held]);
      if (kind === "collect" && rule.collecting?.reinvest)
        await reinvestFrom(rule, op, ctx);
      else await sellFrom(rule, op, kind, ctx);
      return;
    }
    // Still working: a job of this process on it, or a transaction that
    // was sent and may still land.
    const working = (current: Operation) =>
      d.recoveryActive(current.id) || sentAndLive(current);
    if (working(op)) {
      // Nobody of this process watches it (cancelled, or a restart): its
      // sent transaction is read again so its outcome is known.
      if (!d.recoveryActive(op.id))
        await Promise.resolve(d.hydrate?.(op)).catch(
          (error) => (
            logSwallowed("fees-above:settleClaim#1", error),
            undefined
          ),
        );
      return;
    }
    // Not completed, nothing sent that can land, nobody working on it: a
    // plan never sent, a refusal, an expiry (never renewed), a claim of
    // several transactions cut short by a restart ("partial", its record
    // still "running"), a cancel. It ends here: the rest is cancelled, so
    // nothing more of it is ever sent.
    const reason =
      op.cancelledAt || op.status === "cancelled"
        ? `${what} foi cancelada`
        : operationNeverSigned(op)
          ? `${what} não chegou a ser enviada`
          : op.steps.find((step) => step.error)?.error ||
            op.recovery?.message ||
            `a transação d${what} não confirmou`;
    if (!op.cancelledAt && op.status !== "cancelled") {
      await Promise.resolve(
        d.cancel(op.id, rule.wallet, (current) => !working(current)),
      ).catch(
        (error) => (logSwallowed("fees-above:settleClaim#2", error), undefined),
      );
      op = await d.getOperation(op.id, rule.wallet);
      // It moved meanwhile (confirmed, or sent again): the next look.
      if (!op?.cancelledAt) return;
    }
    if (!op.steps.some((step) => step.status === "confirmed")) {
      if (kind === "ladder") await ladderFailed(rule, reason);
      else await failed(rule, reason);
      return;
    }
    // Part of it (or all of it, after a cancel) did confirm: that token is
    // in the wallet and is sold by the receipts of the confirmed steps.
    if (ctx.held) return waiting(rule, HELD_REASON[ctx.held]);
    await Promise.resolve(d.hydrate?.(op)).catch(
      (error) => (logSwallowed("fees-above:settleClaim#3", error), undefined),
    );
    op = (await d.getOperation(op.id, rule.wallet)) ?? op;
    // An incomplete claim to reinvest: what came stays in the wallet (the
    // SOL it brought cannot be told from the receipts alone).
    if (kind === "collect" && rule.collecting?.reinvest) {
      await reinvestLeave(
        rule,
        op,
        "A coleta ficou incompleta (só parte das transações confirmou): o que ela trouxe ficou na carteira, sem reinvestir. O restante das taxas continua na posição.",
        "coleta incompleta",
      );
      return;
    }
    await sellFrom(rule, op, kind, ctx, { confirmedOnly: true });
  }

  /** The sale this rule started: sold (told once), cancelled, paused, or
   * left without a job by a restart (started again). */
  async function watchSale(rule: FeesAboveRule, ctx: Context) {
    const sale = await d.getOperation(rule.saleOperation!, rule.wallet);
    const saleIndex = rule.collecting?.ladderStep;
    const release = (text?: string) =>
      save(rule, {
        waitSince: undefined,
        waitTold: undefined,
        saleOperation: undefined,
        ...(rule.ladder && saleIndex !== undefined
          ? {
              ladder: withSale(
                rule.ladder,
                saleIndex,
                sale?.zapOut?.state === "completed" &&
                  sale.zapOut.tokens.every((t) => !leftUnsold(t))
                  ? "completed"
                  : "retained",
                rule.saleOperation,
              ),
            }
          : {}),
        collecting: undefined,
        state: "watching",
        message: idle(rule),
        ...(text ? { last: { at: stamp(), text } } : {}),
      });
    if (!sale) {
      if (rule.ladder && saleIndex !== undefined) {
        await stopLadder(
          rule,
          "Venda sem registro. Confira o saldo e reconfigure a escada.",
          {
            state: "watching",
            saleOperation: undefined,
            collecting: undefined,
          },
        );
        return;
      }
      await release();
      return;
    }
    if (sale.zapOut?.state === "completed") {
      // A token left without a sale (dust) is never said as sold.
      const tokens = sale.zapOut.tokens.filter((token) => !leftUnsold(token));
      const sold = tokens.reduce(
        (sum, token) => sum + (Number(token.receivedSol) || 0),
        0,
      );
      const climbed = tokens.find((token) => (token.step ?? 0) > 0);
      const text = !tokens.length
        ? `Nada vendido; ficou na carteira: ${String(sale.details.feesAboveKept ?? "o token coletado")}.`
        : `Vendido ${tokens
            .map(
              (token) =>
                `${amountText(token.amount)} ${symbolOf(sale, token.mint)}`,
            )
            .join(" e ")}${sold > 0 ? ` por ${solText(sold)}` : ""}${
            climbed?.slippageBps !== undefined
              ? ` (degrau de ${climbed.slippageBps / 100}%)`
              : ""
          }.`;
      if (!(await release(text))) return;
      const child = tokens.at(-1)?.operationId
        ? await d
            .getOperation(tokens.at(-1)!.operationId!, rule.wallet)
            .catch(
              (error) => (logSwallowed("fees-above:watchSale", error), null),
            )
        : null;
      await audit(
        rule,
        saleScope(sale) === "ladder" ? "degrau vendido." : "taxas vendidas.",
        {
          source: sale.details.feesAboveSource,
          kind: sale.details.feesAboveKind,
          tokens: tokens.map((token) => ({
            mint: token.mint,
            amount: token.amount,
            receivedSol: token.receivedSol,
            slippageBps: token.slippageBps,
            step: token.step,
            attempts: token.attempts,
          })),
        },
        "info",
        sale.id,
        saleScope(sale),
      );
      d.notify(
        feesAboveSoldNotice(
          rule,
          sale,
          child?.steps.find((step) => step.signature)?.signature,
        ),
      );
      return;
    }
    if (sale.cancelledAt) {
      // By the owner, or by the automatic resume giving it up.
      const left = (sale.zapOut?.tokens ?? [])
        .filter((token) => !token.completed)
        .map(
          (token) =>
            `${amountText(token.amount)} ${symbolOf(sale, token.mint)}`,
        )
        .join(" e ");
      const text = `Venda cancelada; ${left || (saleScope(sale) === "ladder" ? "o token retirado" : "o token coletado")} ficou na carteira.`;
      if (!(await release(text))) return;
      await audit(
        rule,
        "venda cancelada.",
        { left },
        "warning",
        sale.id,
        saleScope(sale),
      );
      d.notify({
        type: "fees-above",
        level: "warning",
        wallet: rule.wallet,
        pool: rule.pool,
        position: rule.position,
        title:
          saleScope(sale) === "ladder"
            ? "📈 TP em escada: venda do degrau cancelada, o token ficou na carteira"
            : "Venda das taxas cancelada: o token ficou na carteira",
        details: [
          `Ficou na carteira, sem vender: ${left || (saleScope(sale) === "ladder" ? "o token retirado no degrau" : "o token das taxas coletadas")}.`,
          "Uma venda já enviada ainda pode confirmar: confira o saldo antes de vender. Para vender: 🧹 Vender tudo para SOL, no menu do bot.",
          saleScope(sale) === "ladder"
            ? "O resto da posição continua."
            : "A liquidez não foi tocada.",
        ],
        subject: `${sale.id}:cancelled`,
      });
      return;
    }
    // Yielding to a protection (zap-out.ts): told once if it lasts.
    const yielding = sale.zapOut?.tokens.find(
      (token) => !token.completed && token.yieldSince !== undefined,
    );
    if (d.recoveryActive(sale.id)) {
      if (yielding)
        await waiting(
          rule,
          "uma saída de proteção (TP/SL) está em andamento",
          Date.parse(yielding.yieldSince!),
        );
      else if (rule.waitSince)
        await save(rule, { waitSince: undefined, waitTold: undefined });
      return;
    }
    if (!sale.recovery || sale.recovery.state === "running") {
      // Created or left running by a process that is gone: the stored
      // record (its reserved attempt included) is picked up where it was.
      if (ctx.held) return waiting(rule, HELD_REASON[ctx.held]);
      await d.startSale(sale, ctx.grant);
      return;
    }
    // Paused: the reason was told with its buttons (operation-recovery) and
    // the automatic resume of a paused Zap Out keeps trying.
    const reason =
      sale.zapOut?.tokens.find((token) => token.paused && token.pauseReason)
        ?.pauseReason ||
      sale.recovery.message ||
      "pausada";
    const message =
      `Venda pausada: ${reason.replace(/\.$/, "")}. O engine tenta retomar sozinho; veja a operação no histórico.`.slice(
        0,
        400,
      );
    if (rule.message !== message) await save(rule, { message });
  }

  /** The oldest move of the follower not looked at yet. */
  async function sellMove(rule: FeesAboveRule, ctx: Context) {
    const moves = (await d.operations(rule.wallet, rule.position))
      .filter(
        (op) =>
          op.network === rule.network &&
          op.input.position === rule.position &&
          feesAboveSource(op) === "move" &&
          op.status === "completed" &&
          op.verified === true &&
          !op.cancelledAt &&
          op.createdAt > rule.movesSince,
      )
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    if (!moves.length) return false;
    await sellFrom(rule, moves[0], "move", ctx);
    return true;
  }

  /** What claim `source` brought stays in the wallet, unsold and not put
   * back: the rule watches again, the claim's token is freed for the
   * sweeps, the owner is told why. */
  async function reinvestLeave(
    rule: FeesAboveRule,
    source: Operation,
    text: string,
    reason: string,
    settled: Partial<FeesAboveRule> = {},
  ) {
    const saved = await save(rule, {
      pendingOperation: undefined,
      collecting: undefined,
      state: "watching",
      collectedAt: stamp(),
      failures: 0,
      retryAt: undefined,
      feesSeen: undefined,
      waitSince: undefined,
      waitTold: undefined,
      balanceUnreadSince: undefined,
      ...settled,
      message: idle({ ...rule, ...settled }),
      last: { at: stamp(), text },
    });
    if (!saved) return;
    await Promise.resolve(d.release?.(source)).catch(
      (error) => (logSwallowed("fees-above:reinvestLeave", error), undefined),
    );
    await audit(
      rule,
      "taxas coletadas e deixadas na carteira (reinvestir).",
      { source: source.id, text, reason },
      "warning",
      source.id,
      true,
    );
    d.notify({
      type: "fees-above",
      level: "warning",
      wallet: rule.wallet,
      pool: rule.pool,
      position: rule.position,
      title: "Taxas coletadas, mas não reinvestidas",
      details: [
        text,
        "Nada foi vendido. O que a coleta trouxe está na carteira; para pôr de volta: ➕ Adicionar na posição.",
      ],
      subject: `${source.id}:reinvest-left`,
    });
  }

  /** "Coletar na faixa" with reinvest: plan, link and send the deposit of
   * what the claim brought (the SOL fees read before the claim, never more
   * than its receipts show arrived, and the pool's token its receipts
   * prove, still in the wallet) back into the position's range. */
  async function reinvestFrom(
    rule: FeesAboveRule,
    source: Operation,
    ctx: Context,
  ) {
    const position = ctx.positions.get(rule.position);
    const collecting = rule.collecting!;
    let amounts: FeesAboveToken[] | null;
    try {
      amounts = d.receipts(source);
    } catch (error) {
      return reinvestLeave(
        rule,
        source,
        `Recibo inválido: ${errorText(error)}`,
        errorText(error),
      );
    }
    const signatures = source.steps.flatMap((step) =>
      step.signature ? [step.signature] : [],
    );
    if (
      !amounts ||
      !signatures.length ||
      signatures.length !== source.steps.length ||
      !(await d.finalized(signatures))
    ) {
      if (d.now() - Date.parse(source.createdAt) > FEES_ABOVE_RECEIPT_WAIT_MS)
        return reinvestLeave(
          rule,
          source,
          "O recibo da coleta não pôde ser comprovado: nada foi reinvestido.",
          "recibo não comprovado",
        );
      const message = "Aguardando o recibo final da coleta para reinvestir.";
      if (rule.message !== message) await save(rule, { message });
      return;
    }
    if (!position || !ctx.read) {
      if (d.now() - Date.parse(source.createdAt) > FEES_ABOVE_RECEIPT_WAIT_MS)
        return reinvestLeave(
          rule,
          source,
          "Não consegui ler a posição para reinvestir: o que a coleta trouxe ficou na carteira.",
          "posição ilegível",
        );
      return;
    }
    // In the range: below the price only SOL enters, above it only the
    // token, and both sides of the deposit need the price inside it.
    if (
      position.activeId < position.minBin ||
      position.activeId > position.maxBin
    )
      return reinvestLeave(
        rule,
        source,
        "O preço saiu da faixa entre a coleta e o reinvestimento: o que a coleta trouxe ficou na carteira.",
        "fora da faixa",
      );
    const tokenMint = position.pool.x.mint;
    const token = amounts.find((item) => item.mint === tokenMint);
    const others = amounts.filter((item) => item.mint !== tokenMint);
    // The token, as far as the wallet still holds what the claim brought.
    let amountX = new Decimal(0);
    if (token) {
      const held = await stillHeld(rule.wallet, source, [token], {});
      if (!held) {
        const since = Date.parse(rule.balanceUnreadSince ?? "");
        if (
          Number.isFinite(since) &&
          d.now() - since > FEES_ABOVE_RECEIPT_WAIT_MS
        )
          return reinvestLeave(
            rule,
            source,
            "Não consegui ler o saldo da carteira do token coletado: nada foi reinvestido.",
            "saldo da carteira ilegível",
          );
        const message =
          "Aguardando a leitura do saldo da carteira para reinvestir.";
        if (rule.message !== message || !Number.isFinite(since))
          await save(rule, {
            message,
            ...(Number.isFinite(since) ? {} : { balanceUnreadSince: stamp() }),
          });
        return;
      }
      const kept = held.sell.find((item) => item.mint === tokenMint);
      amountX = new Decimal(kept?.amount ?? 0).toDecimalPlaces(
        position.pool.x.decimals,
        Decimal.ROUND_DOWN,
      );
    }
    // The SOL: the fees read right before the claim (fees only grow), never
    // more than its receipts show the wallet gained (their network cost
    // added back).
    let amountY = new Decimal(0);
    try {
      const signed = new Set(signatures);
      const gained = (source.events ?? [])
        .filter((event) => signed.has(event.signature))
        .reduce(
          (sum, event) =>
            sum
              .plus(new Decimal(event.solDelta))
              .plus(new Decimal(event.feeLamports ?? 0).div(1e9)),
          new Decimal(0),
        );
      amountY = Decimal.max(
        0,
        Decimal.min(new Decimal(collecting.feeY || "0"), gained),
      ).toDecimalPlaces(9, Decimal.ROUND_DOWN);
    } catch {
      amountY = new Decimal(0);
    }
    if (amountX.lte(0) && amountY.lte(0))
      return reinvestLeave(
        rule,
        source,
        "A coleta não trouxe nada que pudesse voltar para a posição.",
        "nada a reinvestir",
      );
    const othersText = others
      .map(
        (item) => `${amountText(item.amount)} ${symbolOf(source, item.mint)}`,
      )
      .join(" e ");
    let op: Operation;
    try {
      op = await d.planReinvest!(rule, ctx.grant, ctx.settings, {
        source: source.id,
        amountX: amountX.toFixed(),
        amountY: amountY.toFixed(),
        minBin: position.minBin,
        maxBin: position.maxBin,
        strategy: position.strategy,
      });
    } catch (error) {
      if (error instanceof FeesAbovePositionBusy) {
        // Its own deposit, planned right before the engine stopped, would
        // hold the position for ever: discarded, planned again next time.
        const orphans = orphansOf(
          rule,
          (await d.operations(rule.wallet, rule.position)).filter(
            (op) =>
              op.network === rule.network &&
              op.input.position === rule.position &&
              !operationTerminal(op),
          ),
        );
        await discardOrphans(rule, orphans);
        const message = orphans.length
          ? "Descartando um reinvestimento que não chegou a ser enviado."
          : "Aguardando a operação em andamento nesta posição.";
        if (rule.message !== message) await save(rule, { message });
        return;
      }
      return reinvestLeave(
        rule,
        source,
        `Não foi possível reinvestir: ${errorText(error).replace(/\.$/, "")}. O que a coleta trouxe ficou na carteira.`,
        errorText(error),
      );
    }
    const text = `Reinvestindo ${amountText(amountX.toFixed())} ${collecting.symbolX} + ${solText(amountY.toNumber())} na posição.`;
    // Linked before any signature; the claim is settled with it.
    const linked = await save(rule, {
      pendingOperation: op.id,
      state: "collecting",
      collectedAt: stamp(),
      failures: 0,
      retryAt: undefined,
      feesSeen: undefined,
      balanceUnreadSince: undefined,
      message: text,
    });
    if (!linked) {
      await Promise.resolve(d.cancel(op.id, rule.wallet)).catch(
        (error) => (logSwallowed("fees-above:reinvest#1", error), undefined),
      );
      return;
    }
    try {
      if (d.vault()?.grant !== ctx.grant) throw new Error("Cofre bloqueado.");
      if (
        (await d.paused(rule.wallet)) ||
        (await d.protectiveExit(rule.wallet))
      )
        throw new Error("automação pausada ou saída de proteção em andamento");
      await d.execute(op, ctx.grant);
    } catch (error) {
      const sent = await d
        .getOperation(op.id, rule.wallet)
        .then((current) => !!current && !operationNeverSigned(current))
        .catch((error) => (logSwallowed("fees-above:reinvest#2", error), true));
      if (sent) return;
      await Promise.resolve(d.cancel(op.id, rule.wallet)).catch(
        (error) => (logSwallowed("fees-above:reinvest#3", error), undefined),
      );
      return reinvestLeave(
        linked,
        source,
        `Não foi possível reinvestir: ${errorText(error).replace(/\.$/, "")}. O que a coleta trouxe ficou na carteira.`,
        errorText(error),
      );
    }
    await audit(
      linked,
      "reinvestimento enviado.",
      {
        source: source.id,
        amountX: amountX.toFixed(),
        amountY: amountY.toFixed(),
        ...(othersText ? { others: othersText } : {}),
      },
      "info",
      op.id,
      true,
    );
  }

  /** The deposit that reinvests a claim: landed (told once), still in
   * flight, or ended without landing (what the claim brought stays in the
   * wallet). Never sent again. */
  async function settleReinvest(
    rule: FeesAboveRule,
    op: Operation,
    ctx: Context,
  ) {
    const sourceId = String(op.details.feesReinvestSource ?? "");
    const source = sourceId
      ? await d.getOperation(sourceId, rule.wallet).catch(() => null)
      : null;
    const release = () =>
      source
        ? Promise.resolve(d.release?.(source)).catch(
            (error) => (
              logSwallowed("fees-above:settleReinvest", error),
              undefined
            ),
          )
        : undefined;
    const amounts = `${amountText(String(op.input.amountX ?? "0"))} ${rule.collecting?.symbolX ?? "token"} + ${solText(Number(op.input.amountY ?? 0))}`;
    if (op.status === "completed" && op.verified && !op.cancelledAt) {
      const text = `Reinvestido na posição: ${amounts}.`;
      const saved = await save(rule, {
        pendingOperation: undefined,
        collecting: undefined,
        state: "watching",
        message: idle(rule),
        last: { at: stamp(), text },
      });
      if (!saved) return;
      await release();
      await audit(
        rule,
        "taxas reinvestidas.",
        { amounts },
        "info",
        op.id,
        true,
      );
      d.notify({
        type: "fees-above",
        level: "info",
        wallet: rule.wallet,
        pool: rule.pool,
        position: rule.position,
        title: "♻️ Taxas reinvestidas na posição",
        details: [
          `Coletado e posto de volta na faixa: ${amounts}.`,
          "Nada foi vendido.",
        ],
        signature: op.steps.find((step) => step.signature)?.signature,
        subject: `${op.id}:reinvested`,
      });
      return;
    }
    const working = (current: Operation) =>
      d.recoveryActive(current.id) || sentAndLive(current);
    if (working(op)) {
      if (!d.recoveryActive(op.id))
        await Promise.resolve(d.hydrate?.(op)).catch(
          (error) => (
            logSwallowed("fees-above:settleReinvest#1", error),
            undefined
          ),
        );
      return;
    }
    if (!op.cancelledAt && op.status !== "cancelled") {
      await Promise.resolve(
        d.cancel(op.id, rule.wallet, (current) => !working(current)),
      ).catch(
        (error) => (
          logSwallowed("fees-above:settleReinvest#2", error),
          undefined
        ),
      );
      const current = await d.getOperation(op.id, rule.wallet);
      if (!current?.cancelledAt) return;
      op = current;
    }
    const landed = op.steps.some((step) => step.status === "confirmed");
    const reason =
      op.steps.find((step) => step.error)?.error ||
      op.recovery?.message ||
      "a transação do reinvestimento não confirmou";
    const text = landed
      ? `O reinvestimento ficou incompleto (só parte das transações confirmou): o que não entrou ficou na carteira. Pretendido: ${amounts}.`
      : `O reinvestimento não entrou (${reason.replace(/\.$/, "")}): ${amounts} ficaram na carteira.`;
    const saved = await save(rule, {
      pendingOperation: undefined,
      collecting: undefined,
      state: "watching",
      message: idle(rule),
      last: { at: stamp(), text },
    });
    if (!saved) return;
    await release();
    await audit(
      rule,
      "reinvestimento não concluído.",
      { text },
      "warning",
      op.id,
      true,
    );
    d.notify({
      type: "fees-above",
      level: "warning",
      wallet: rule.wallet,
      pool: rule.pool,
      position: rule.position,
      title: landed
        ? "Taxas reinvestidas em parte"
        : "Taxas coletadas, mas não reinvestidas",
      details: [
        text,
        "Nada foi vendido. Para pôr de volta: ➕ Adicionar na posição.",
      ],
      subject: `${op.id}:reinvest-ended`,
    });
    void ctx;
  }

  /** The owner added or withdrew liquidity after arming the ladder: its
   * percents were of the position as it was. */
  async function ladderCapitalChanged(rule: FeesAboveRule) {
    const setAt = rule.ladder!.setAt;
    return (await d.operations(rule.wallet, rule.position)).some(
      (op) =>
        op.network === rule.network &&
        op.input.position === rule.position &&
        op.createdAt > setAt &&
        ["add", "remove"].includes(op.input.action) &&
        feesAboveSource(op) !== "ladder" &&
        op.steps.some((s) => s.status === "confirmed"),
    );
  }

  /** One reading of the TP em escada of this rule: the watch of its next
   * step written, and the step's withdrawal started once due. The rule as
   * it stands to go on with the fees, or null when the ladder acted, holds
   * or the record moved (the next look). */
  async function ladderLook(
    rule: FeesAboveRule,
    ctx: Context,
    position: Position,
  ): Promise<FeesAboveRule | null> {
    const ladder = rule.ladder!;
    if (ladder.review || ladder.steps.some((s) => s.partialAt)) return rule;
    const index = nextTpLadderStep(ladder)!;
    const now = d.now();
    const crossed = tpLadderCrossed(ladder, position);
    // Looked at on every reading, not only at the level: the owner hears that
    // it stopped when the liquidity changed, in time to arm it again.
    const stopped = async (failed: (error: unknown) => boolean) => {
      const changed = await ladderCapitalChanged(rule).catch((error) => {
        if (failed(error)) throw error;
        logSwallowed("fees-above:ladderCapital", error);
        return false;
      });
      if (!changed && !rule.inRange?.reinvest) return false;
      await stopLadder(
        rule,
        changed
          ? "Houve uma adição ou retirada de liquidez depois de armar a escada: as porcentagens dos degraus podem não valer mais. Confira a posição e reconfigure a escada."
          : "O reinvestimento das taxas está ligado, e ele muda a liquidez da escada. Desligue-o e reconfigure a escada.",
      );
      return true;
    };
    // A read that fails here is only tried again: nothing is being sold.
    if (await stopped(() => false)) return null;
    const watch = nextTpLadderWatch(ladder, crossed, now);
    if (watch.since !== ladder.since || watch.seenAt !== ladder.seenAt) {
      const saved = await save(rule, { ladder: { ...ladder, ...watch } });
      if (!saved) return null;
      rule = saved;
    }
    if (!crossed || !tpLadderDue(rule.ladder!, now)) return rule;
    const retryAt = Date.parse(rule.ladder!.retryAt ?? "");
    if (Number.isFinite(retryAt) && now < retryAt) return rule;
    const hold = async (message: string) => {
      if (rule.message !== message) await save(rule, { message });
      return null;
    };
    // A followed range moves its liquidity by itself: a part withdrawn
    // under it would break its accounting. The ladder waits.
    const follower = ctx.followers.find(
      (item) => item.position === rule.position && !item.endedAt,
    );
    // An Auto Grid owns its range in any state (paused too).
    if (follower?.grid)
      return hold(
        "TP em escada parado: esta posição está num Auto Grid, que move a liquidez sozinho. Desligue a escada.",
      );
    if (isFollowActive(follower))
      return hold(
        "TP em escada parado: desligue o Acompanhar desta posição para a escada vender.",
      );
    if (await holds(rule, ctx)) return null;
    // About to withdraw: this read has to succeed.
    if (await stopped(() => true)) return null;
    await ladderWithdraw(rule, ctx, position, index);
    return null;
  }

  /** Plan, link and send the withdrawal of step `index` (an ordinary
   * "Retirar" of part of the liquidity), told to the owner. */
  async function ladderWithdraw(
    rule: FeesAboveRule,
    ctx: Context,
    position: Position,
    index: number,
  ) {
    const ladder = rule.ladder!;
    const removeBps = tpLadderRemoveBps(ladder, index);
    const tokenSide = position.pool.x.mint === SOL ? "y" : "x";
    const token = tokenSide === "x" ? position.pool.x : position.pool.y;
    // The most this withdrawal can bring of the token (fees stay: a
    // withdrawal does not claim): what its receipt is held to.
    const tokenCeiling = tpLadderTokenCeiling(position, removeBps);
    if (tokenCeiling === undefined) {
      await ladderFailed(
        rule,
        "a quantidade ou o preço da posição não puderam ser lidos",
      );
      return;
    }
    const stepText = tpLadderStepText(ladder, index);
    let op: Operation;
    try {
      op = await d.plan(rule, ctx.grant, ctx.settings, {
        ladder: { step: index, removeBps, token: token.mint, tokenCeiling },
      });
    } catch (error) {
      if (error instanceof FeesAbovePositionBusy) {
        const message = "Aguardando a operação em andamento nesta posição.";
        if (rule.message !== message) await save(rule, { message });
        return;
      }
      await ladderFailed(rule, errorText(error));
      return;
    }
    if (
      typeof op.details.activeId === "number" &&
      !tpLadderCrossed(ladder, { ...position, activeId: op.details.activeId })
    ) {
      await d.cancel(op.id, rule.wallet, operationNeverSigned);
      await save(rule, {
        message: "Preço recuou durante o preparo. Aguardando nova permanência.",
        ladder: { ...ladder, since: undefined, seenAt: undefined },
      });
      return;
    }
    const symbolX = cleanSymbol(position.pool.x.symbol) || "token";
    let linked = await save(rule, {
      pendingOperation: op.id,
      state: "collecting",
      collecting: {
        feeX: position.feeX,
        feeY: position.feeY,
        symbolX,
        ladderStep: index,
      },
      ladder: {
        ...ladder,
        steps: ladder.steps.map((step, i) =>
          i === index
            ? { ...step, operation: op.id, decision: undefined }
            : step,
        ),
      },
      message: `TP em escada: ${stepText} atingido, retirando ${removeBps / 100}% da liquidez.`,
    });
    if (!linked) {
      await Promise.resolve(
        d.cancel(op.id, rule.wallet, operationNeverSigned),
      ).catch(
        (error) => (logSwallowed("fees-above:ladder#1", error), undefined),
      );
      return;
    }
    const invalid = new Error("Nível ou regra mudou antes da assinatura.");
    let fresh = position;
    let current = linked;
    try {
      await d.execute(op, ctx.grant, async () => {
        const next = (await d.positions(rule.wallet, [rule.position])).find(
          (p) => p.address === rule.position,
        );
        if (
          !next ||
          next.pool.address !== rule.pool ||
          next.pool.x.mint !== position.pool.x.mint ||
          next.pool.y.mint !== position.pool.y.mint ||
          (position.snapshotSlot !== undefined &&
            (next.snapshotSlot ?? -1) < position.snapshotSlot) ||
          !tpLadderCrossed(ladder, next) ||
          d.vault()?.grant !== ctx.grant ||
          !d.available() ||
          !(await d.settings(rule.wallet)) ||
          (await d.paused(rule.wallet)) ||
          (await d.protectiveExit(rule.wallet))
        )
          throw invalid;
        fresh = next;
        // The CAS also rejects any concurrent edit while the plan was built.
        const checked = await save(current, {
          ladder: {
            ...current.ladder!,
            steps: current.ladder!.steps.map((step, i) =>
              i !== index
                ? step
                : {
                    ...step,
                    decision: {
                      at: stamp(),
                      bin: next.activeId,
                      slot: next.snapshotSlot,
                      removeBps,
                      amountX: next.amountX,
                      amountY: next.amountY,
                    },
                  },
            ),
          },
        });
        if (!checked) throw invalid;
        current = checked;
      });
      linked = current;
    } catch (error) {
      if (error === invalid) {
        await d.cancel(op.id, rule.wallet, operationNeverSigned);
        const stored = await d.getOperation(op.id, rule.wallet);
        if (!stored?.cancelledAt || !operationNeverSigned(stored)) return;
        await save(current, {
          pendingOperation: undefined,
          collecting: undefined,
          state: "watching",
          message: "Nível ou regra mudou. Aguardando nova permanência.",
          ladder: { ...current.ladder!, since: undefined, seenAt: undefined },
        });
        return;
      }
      // Signed bytes may have left: settled from its record (settleClaim).
      const sent = await d
        .getOperation(op.id, rule.wallet)
        .then((current) => !!current && !operationNeverSigned(current))
        .catch((error) => (logSwallowed("fees-above:ladder#3", error), true));
      if (sent) return;
      await Promise.resolve(
        d.cancel(op.id, rule.wallet, operationNeverSigned),
      ).catch(
        (error) => (logSwallowed("fees-above:ladder#4", error), undefined),
      );
      const cancelled = await d.getOperation(op.id, rule.wallet);
      if (!cancelled?.cancelledAt || !operationNeverSigned(cancelled)) return;
      await ladderFailed(current, errorText(error));
      return;
    }
    await audit(
      linked,
      `${stepText}, retirada enviada.`,
      {
        step: index,
        removeBps,
        activeBin: fresh.activeId,
        slot: fresh.snapshotSlot,
        tokenCeiling,
      },
      "info",
      op.id,
      "ladder",
    );
    d.notify({
      type: "fees-above",
      level: "info",
      wallet: rule.wallet,
      pool: rule.pool,
      position: rule.position,
      title: `📈 TP em escada: ${stepText} atingido`,
      details: [
        `Retirando ${removeBps / 100}% da liquidez que resta na posição e vendendo o ${cleanSymbol(token.symbol) || "token"} recebido para SOL.`,
        "O resto da posição continua, com o TP/SL vigiando.",
      ],
      subject: `${op.id}:ladder-start`,
    });
  }

  /** The withdrawal of a step did not happen: tried again after
   * TP_LADDER_RETRY_MS, the owner told on the first failure of the step. */
  async function ladderFailed(rule: FeesAboveRule, reason: string) {
    const ladder = rule.ladder;
    const index = nextTpLadderStep(ladder);
    const failures = (ladder?.failures ?? 0) + 1;
    const minutes = Math.round(TP_LADDER_RETRY_MS / 60_000);
    const stepText =
      ladder && index !== undefined
        ? tpLadderStepText(ladder, index)
        : "degrau";
    const text = `TP em escada: ${stepText} não executado: ${reason.replace(/\.$/, "")}. Nova tentativa em ${minutes} min.`;
    const saved = await save(rule, {
      pendingOperation: undefined,
      collecting: undefined,
      state: "watching",
      message: text,
      last: { at: stamp(), text },
      ...(ladder
        ? {
            ladder: {
              ...ladder,
              failures,
              since: undefined,
              seenAt: undefined,
              retryAt: new Date(d.now() + TP_LADDER_RETRY_MS).toISOString(),
            },
          }
        : {}),
    });
    await audit(
      rule,
      `${stepText} não executado.`,
      { error: reason, failures },
      "warning",
      undefined,
      "ladder",
    );
    if (saved && failures === 1)
      d.notify({
        type: "fees-above",
        level: "warning",
        wallet: rule.wallet,
        pool: rule.pool,
        position: rule.position,
        title: `📈 TP em escada: ${stepText} não executado`,
        details: [
          reason,
          `Nada foi vendido; a posição segue inteira. Tento de novo sozinho em ${minutes} min enquanto o preço estiver no degrau.`,
        ],
        subject: `${rule.position}:ladder-failed:${index}`,
      });
    return saved;
  }

  /** The troca de forma na borda at this look (edge-flip.ts): the rule to
   * go on with (nothing of it to do now), or null when it acted or holds
   * (its reshape is this record's one operation, like a claim). */
  async function edgeFlipLook(
    rule: FeesAboveRule,
    ctx: Context,
    position: Position,
  ): Promise<FeesAboveRule | null> {
    const flip = rule.edgeFlip!;
    const now = d.now();
    const next = edgeFlipNext(flip, position, now);
    // The price is back in the zone the position has: a failed try of the
    // other is moot (its count and its wait start over), and a hold said
    // before is over.
    if (next.kind === "stay" || next.kind === "record") {
      const retry = Date.parse(flip.retryAt ?? "");
      const settled =
        !!(flip.failures || flip.retryAt) &&
        !(Number.isFinite(retry) && now < retry);
      const stale =
        rule.message.startsWith("Troca de forma parada") ||
        rule.message === EDGE_FLIP_DAY_CAP_TEXT ||
        rule.message.startsWith("Troca de forma aguardando") ||
        (settled && rule.message.startsWith("Troca de forma não executada"));
      if (next.kind === "stay" && !settled && !stale) return rule;
      return save(rule, {
        edgeFlip: {
          ...flip,
          zone: next.zone,
          ...(settled ? { failures: 0, retryAt: undefined } : {}),
        },
        ...(stale ? { message: idle(rule) } : {}),
      });
    }
    if (next.kind === "out") return rule;
    if (next.kind === "wait") {
      if (next.why === "day-cap" && rule.message !== EDGE_FLIP_DAY_CAP_TEXT)
        return save(rule, { message: EDGE_FLIP_DAY_CAP_TEXT });
      return rule;
    }
    const hold = async (message: string) => {
      if (rule.message !== message) await save(rule, { message });
      return null;
    };
    // One or the other on a position (refused when set too).
    if (tpLadderOn(rule))
      return hold(`Troca de forma parada: ${EDGE_FLIP_WITH_LADDER}`);
    // A range that moves by itself, or another strategy of its own: the
    // reshape would fight it. Refused when set too; this is the guard.
    const follower = ctx.followers.find(
      (item) => item.position === rule.position && !item.endedAt,
    );
    if (follower?.grid)
      return hold(
        "Troca de forma parada: esta posição está num Auto Grid, que move a liquidez sozinho. Desligue a troca de forma.",
      );
    if (isFollowActive(follower))
      return hold(
        "Troca de forma parada: desligue o Acompanhar desta posição para a troca de forma agir.",
      );
    if (await holds(rule, ctx)) return null;
    await edgeFlipSend(rule, ctx, position, next.zone, next.strategy);
    return null;
  }

  /** Plan, link and send the reshape to `zone` (an ordinary reshape of the
   * whole range, in one transaction). */
  async function edgeFlipSend(
    rule: FeesAboveRule,
    ctx: Context,
    position: Position,
    zone: "center" | "edge",
    strategy: NonNullable<Position["strategy"]>,
  ) {
    const flip = rule.edgeFlip!;
    if (!d.planFlip) return;
    const where = edgeDistanceText(position);
    const shapes = `${position.strategy ? strategyLabels[position.strategy] : "forma atual"} → ${strategyLabels[strategy]}`;
    let op: Operation;
    try {
      op = await d.planFlip(rule, ctx.grant, ctx.settings, {
        zone,
        ...(flip.zone ? { from: flip.zone } : {}),
        edgeBins: flip.edgeBins,
        strategy,
        minBin: position.minBin,
        maxBin: position.maxBin,
      });
    } catch (error) {
      // Another operation of the position still holds it, or the price
      // moved before the plan: it waits, never counted as a failure.
      if (error instanceof FeesAbovePositionBusy || edgeFlipTransient(error)) {
        const message =
          error instanceof FeesAbovePositionBusy
            ? "Aguardando a operação em andamento nesta posição."
            : `Troca de forma aguardando: ${errorText(error)}`;
        // A short wait before planning again (each plan reads the chain).
        await save(rule, {
          message,
          edgeFlip: {
            ...flip,
            retryAt: new Date(d.now() + EDGE_FLIP_WAIT_MS).toISOString(),
          },
        });
        return;
      }
      await edgeFlipFailed(rule, errorText(error));
      return;
    }
    const linked = await save(rule, {
      pendingOperation: op.id,
      state: "reshaping",
      edgeFlip: { ...flip, to: zone },
      message: `Troca de forma: preço ${where}, redistribuindo (${shapes}).`,
    });
    if (!linked) {
      await Promise.resolve(d.cancel(op.id, rule.wallet)).catch(
        (error) => (logSwallowed("fees-above:edgeFlip#1", error), undefined),
      );
      return;
    }
    try {
      if (d.vault()?.grant !== ctx.grant) throw new Error("Cofre bloqueado.");
      if (
        (await d.paused(rule.wallet)) ||
        (await d.protectiveExit(rule.wallet))
      ) {
        await Promise.resolve(d.cancel(op.id, rule.wallet)).catch(
          (error) => (logSwallowed("fees-above:edgeFlip#2", error), undefined),
        );
        await save(linked, {
          pendingOperation: undefined,
          state: "watching",
          edgeFlip: { ...linked.edgeFlip!, to: undefined },
          message: idle(linked),
        });
        return;
      }
      await d.execute(op, ctx.grant);
    } catch (error) {
      // Signed bytes may have left: settled from its record.
      const current = await d
        .getOperation(op.id, rule.wallet)
        .catch(
          (error) => (logSwallowed("fees-above:edgeFlip#3", error), undefined),
        );
      if (current === undefined || (current && !operationNeverSigned(current)))
        return;
      // Cancelled before any signature by another plan of the position (a
      // TP/SL exit, the owner's own), or a refusal that only says wait: it
      // gave way, not a failure.
      if (current?.cancelledAt || edgeFlipTransient(error)) {
        if (current && !current.cancelledAt)
          await Promise.resolve(d.cancel(op.id, rule.wallet)).catch(
            (error) => (
              logSwallowed("fees-above:edgeFlip#5", error),
              undefined
            ),
          );
        await edgeFlipYield(linked);
        return;
      }
      await Promise.resolve(d.cancel(op.id, rule.wallet)).catch(
        (error) => (logSwallowed("fees-above:edgeFlip#4", error), undefined),
      );
      await edgeFlipFailed(linked, errorText(error));
      return;
    }
    await audit(
      linked,
      `redistribuição enviada (${shapes}).`,
      { zone, strategy, activeBin: position.activeId, where },
      "info",
      op.id,
      "edge-flip",
    );
  }

  /** The reshape of the troca de forma settled: the new zone noted and
   * told; a failure tried again later; still in flight, its sent
   * transaction read again. */
  async function settleEdgeFlip(rule: FeesAboveRule, op: Operation) {
    const flip = rule.edgeFlip;
    const zone = op.details.edgeFlip as "center" | "edge";
    if (op.status === "completed" && op.verified && !op.cancelledAt) {
      const strategy = op.input.strategy;
      const text = `Forma trocada para ${strategy ? strategyLabels[strategy] : "a nova forma"} (${zone === "edge" ? "perto da borda" : "no meio da faixa"}).`;
      const saved = await save(rule, {
        pendingOperation: undefined,
        state: "watching",
        ...(flip
          ? {
              edgeFlip: {
                ...flip,
                zone,
                to: undefined,
                flips: (flip.flips ?? 0) + 1,
                lastFlipAt: stamp(),
                recent: [stamp(), ...(flip.recent ?? [])].slice(
                  0,
                  EDGE_FLIP_DAY_CAP,
                ),
                failures: 0,
                retryAt: undefined,
              },
            }
          : {}),
        message: idle(rule),
        last: { at: stamp(), text },
      });
      if (!saved) return;
      await audit(
        rule,
        "forma trocada.",
        { zone, strategy },
        "info",
        op.id,
        "edge-flip",
      );
      d.notify({
        type: "fees-above",
        level: "info",
        wallet: rule.wallet,
        pool: rule.pool,
        position: rule.position,
        title: `🔀 Troca de forma: ${strategy ? strategyLabels[strategy] : "nova forma"}`,
        details: [
          zone === "edge"
            ? "O preço chegou perto da borda da faixa: a liquidez foi redistribuída na forma da borda."
            : "O preço voltou para o meio da faixa: a liquidez foi redistribuída na forma do meio.",
          "Mesma faixa, sem swap, numa transação só.",
        ],
        signature: op.steps.find((step) => step.signature)?.signature,
        subject: `${op.id}:edge-flip`,
      });
      return;
    }
    if (d.recoveryActive(op.id) || sentAndLive(op)) {
      if (!d.recoveryActive(op.id))
        await Promise.resolve(d.hydrate?.(op)).catch(
          (error) => (
            logSwallowed("fees-above:settleEdgeFlip#1", error),
            undefined
          ),
        );
      return;
    }
    // Cancelled before any signature (another plan of the position took
    // it, a restart left it unsent): it gave way, not a failure.
    if (
      (op.cancelledAt || op.status === "cancelled") &&
      operationNeverSigned(op)
    )
      return edgeFlipYield(rule);
    const reason =
      op.cancelledAt || op.status === "cancelled"
        ? "a redistribuição foi cancelada"
        : operationNeverSigned(op)
          ? "a redistribuição não chegou a ser enviada"
          : op.steps.find((step) => step.error)?.error ||
            op.recovery?.message ||
            "a transação da redistribuição não confirmou";
    if (!op.cancelledAt && op.status !== "cancelled") {
      await Promise.resolve(
        d.cancel(
          op.id,
          rule.wallet,
          (current) => !d.recoveryActive(current.id) && !sentAndLive(current),
        ),
      ).catch(
        (error) => (
          logSwallowed("fees-above:settleEdgeFlip#2", error),
          undefined
        ),
      );
      const current = await d.getOperation(op.id, rule.wallet);
      // It moved meanwhile (confirmed, or sent again): the next look.
      if (!current?.cancelledAt) return;
      // Never signed (a restart between the plan and the send): it gave
      // way, not a failure.
      if (operationNeverSigned(current)) return edgeFlipYield(rule);
    }
    await edgeFlipFailed(rule, reason);
  }

  /** The reshape gave way before any signature: the rule watches again,
   * with no failure counted and nothing told; the next look decides anew. */
  async function edgeFlipYield(rule: FeesAboveRule) {
    await save(rule, {
      pendingOperation: undefined,
      state: "watching",
      message: idle(rule),
      ...(rule.edgeFlip
        ? {
            edgeFlip: {
              ...rule.edgeFlip,
              to: undefined,
              // A short wait before planning again (each plan reads the
              // chain); never a failure.
              retryAt: new Date(d.now() + EDGE_FLIP_WAIT_MS).toISOString(),
            },
          }
        : {}),
    });
  }

  /** A reshape of the troca de forma did not happen: tried again after
   * EDGE_FLIP_RETRY_MS, the owner told on the first failure; after
   * EDGE_FLIP_MAX_FAILURES in a row the option switches itself off. The
   * position keeps the shape it had (the reshape is one transaction). */
  async function edgeFlipFailed(rule: FeesAboveRule, reason: string) {
    const flip = rule.edgeFlip;
    const failures = (flip?.failures ?? 0) + 1;
    const off = failures >= EDGE_FLIP_MAX_FAILURES;
    const minutes = Math.round(EDGE_FLIP_RETRY_MS / 60_000);
    const cause = reason.replace(/\.$/, "");
    const text = off
      ? `Troca de forma desligada: ${failures} tentativas seguidas falharam (${cause}).`
      : `Troca de forma não executada: ${cause}. Nova tentativa em ${minutes} min.`;
    const base: Partial<FeesAboveRule> = {
      pendingOperation: undefined,
      state: "watching",
      last: { at: stamp(), text },
    };
    const saved = await save(
      rule,
      off || !flip
        ? { ...base, edgeFlip: undefined, message: text }
        : {
            ...base,
            message: text,
            edgeFlip: {
              ...flip,
              to: undefined,
              failures,
              retryAt: new Date(d.now() + EDGE_FLIP_RETRY_MS).toISOString(),
            },
          },
    );
    await audit(
      rule,
      off ? "desligada após falhas seguidas." : "redistribuição não executada.",
      { error: reason, failures },
      "warning",
      undefined,
      "edge-flip",
    );
    if (saved && (failures === 1 || off))
      d.notify({
        type: "fees-above",
        level: "warning",
        wallet: rule.wallet,
        pool: rule.pool,
        position: rule.position,
        title: off
          ? "🔀 Troca de forma desligada"
          : "🔀 Troca de forma não executada",
        details: [
          reason,
          off
            ? `Foram ${failures} tentativas seguidas sem sucesso: desliguei a troca de forma desta posição. A posição ficou com a forma que tinha; ligue de novo no card quando quiser.`
            : `A posição ficou com a forma que tinha (a troca é uma transação só). Tento de novo sozinho em ${minutes} min.`,
        ],
        subject: `${rule.position}:edge-flip-failed:${failures}`,
      });
    return saved;
  }

  async function collect(rule: FeesAboveRule, ctx: Context) {
    if (!ctx.read) return;
    const position = ctx.positions.get(rule.position);
    if (!position) {
      const since = Date.parse(rule.missingSince || "");
      if (!Number.isFinite(since)) {
        await save(rule, { missingSince: stamp() });
        return;
      }
      if (d.now() - since < FEES_ABOVE_MISSING_MS) return;
      const ended = await save(rule, {
        enabled: false,
        endedAt: stamp(),
        message: "Posição encerrada. Regra encerrada; nenhum fundo foi movido.",
      });
      if (ended) await audit(rule, "regra encerrada com a posição.");
      return;
    }
    if (rule.missingSince) {
      const seen = await save(rule, { missingSince: undefined });
      if (!seen) return;
      rule = seen;
    }
    // The TP em escada first: a step due sells part of the position, and
    // its withdrawal is this record's one operation (the lock) like a
    // claim. While it holds or acts, no claim starts.
    if (tpLadderOn(rule)) {
      const looked = await ladderLook(rule, ctx, position);
      if (!looked) return;
      rule = looked;
    }
    // Then the troca de forma na borda: its reshape is this record's one
    // operation too, so it never meets a claim or a step in flight.
    if (edgeFlipOn(rule)) {
      const looked = await edgeFlipLook(rule, ctx, position);
      if (!looked) return;
      rule = looked;
    }
    if (!rule.enabled && !feesInRangeOn(rule)) return;
    // The largest pending token fees seen since the last collection or
    // move: what a move's receipt is later judged against (sellFrom).
    try {
      const pending = new Decimal(position.feeX || "0");
      if (
        pending.gt(0) &&
        pending.gt(new Decimal(rule.feesSeen ?? "0").mul("1.1"))
      ) {
        const noted = await save(rule, { feesSeen: position.feeX });
        if (!noted) return;
        rule = noted;
      }
    } catch {
      /* an unreadable amount is not a fee seen */
    }
    const verdict = feesAboveVerdict(position);
    // In the range the owner's "a partir de X" decides (fees-in-range.ts);
    // above it this rule's switch, as always. Both are this one record, and
    // its pending claim is the lock: they never both claim.
    if (verdict.why === "in-range" && feesInRangeOn(rule))
      return collectInRange(rule, ctx, position);
    const now = d.now();
    if (!rule.enabled) {
      // Only "coletar na faixa" is on: out of the range it waits (a
      // failure's text stays until its retry).
      if (
        !(rule.retryAt !== undefined && now < Date.parse(rule.retryAt)) &&
        rule.message !== FEES_IN_RANGE_OUTSIDE
      )
        await save(rule, { message: FEES_IN_RANGE_OUTSIDE });
      return;
    }
    const waiting =
      (rule.retryAt !== undefined && now < Date.parse(rule.retryAt)) ||
      (rule.collectedAt !== undefined &&
        now - Date.parse(rule.collectedAt) < FEES_ABOVE_COOLDOWN_MS);
    if (verdict.why !== "due" || waiting) {
      // What the services list shows; a failure's text stays until its retry.
      const message = STATUS[verdict.why];
      if (
        !(rule.retryAt !== undefined && now < Date.parse(rule.retryAt)) &&
        verdict.why !== "due" &&
        rule.message !== message
      )
        await save(rule, { message });
      return;
    }
    if (await holds(rule, ctx)) return;
    await claim(rule, ctx, position, {
      valueSol: verdict.valueSol,
      feeX: position.feeX,
      feeY: position.feeY,
      activeBin: position.activeId,
      maxBin: position.maxBin,
    });
  }

  /** What holds any claim of this rule, said on it: the follower moving
   * the range, the TP/SL exiting, an operation of the position still open
   * (a claim of this automation planned and never sent is discarded
   * first). True when it holds. */
  async function holds(rule: FeesAboveRule, ctx: Context) {
    const hold = async (message: string) => {
      if (rule.message !== message) await save(rule, { message });
      return true;
    };
    const follower = ctx.followers.find(
      (item) => item.position === rule.position && !item.endedAt,
    );
    if (follower && ["arming", "moving"].includes(follower.state))
      return hold("Aguardando o acompanhamento mover a faixa.");
    const exit = ctx.exits.find(
      (item) => item.position === rule.position && !item.endedAt,
    );
    if (exit?.state === "exiting")
      return hold("TP/SL em execução: a saída tem prioridade.");
    // Anything of this position still open (a review on the owner's
    // screen, a transaction in flight): it waits, quietly.
    const open = (await d.operations(rule.wallet, rule.position)).filter(
      (op) =>
        op.network === rule.network &&
        op.input.position === rule.position &&
        !operationTerminal(op),
    );
    // Discarded, then it goes on.
    const orphans = orphansOf(rule, open);
    if (orphans.length) {
      await discardOrphans(rule, orphans);
      return hold("Descartando uma coleta que não chegou a ser enviada.");
    }
    if (open.length)
      return hold("Aguardando a operação em andamento nesta posição.");
    return false;
  }

  /** What this automation planned for the position and never linked nor
   * signed (the engine stopped in between): nobody owns it. */
  const orphansOf = (rule: FeesAboveRule, open: Operation[]) =>
    open.filter(
      (op) =>
        (isFeesAboveClaim(op) || isEdgeFlipReshape(op)) &&
        op.id !== rule.pendingOperation &&
        operationNeverSigned(op) &&
        !d.recoveryActive(op.id),
    );
  async function discardOrphans(rule: FeesAboveRule, orphans: Operation[]) {
    for (const op of orphans)
      await Promise.resolve(
        d.cancel(
          op.id,
          rule.wallet,
          (current) =>
            operationNeverSigned(current) && !d.recoveryActive(current.id),
        ),
      ).catch(
        (error) => (logSwallowed("fees-above:orphans", error), undefined),
      );
  }

  /** Plan, link and send this rule's claim (an ordinary "Coletar"); `data`
   * goes to the audit of its sending. `inRange`: the claim of "coletar na
   * faixa", marked so on its record and on the rule. */
  async function claim(
    rule: FeesAboveRule,
    ctx: Context,
    position: Position,
    data: Record<string, unknown>,
    inRange = false,
  ) {
    let op: Operation;
    try {
      op = inRange
        ? await d.plan(rule, ctx.grant, ctx.settings, { inRange: true })
        : await d.plan(rule, ctx.grant, ctx.settings);
    } catch (error) {
      // A review the owner opened at this very instant: it is his.
      if (error instanceof FeesAbovePositionBusy) {
        const message = "Aguardando a operação em andamento nesta posição.";
        if (rule.message !== message) await save(rule, { message });
        return;
      }
      await failed(rule, errorText(error), inRange);
      return;
    }
    const symbolX = cleanSymbol(position.pool.x.symbol) || "token";
    // Linked before any signature, so a restart finds what it signed.
    const linked = await save(rule, {
      pendingOperation: op.id,
      state: "collecting",
      collecting: {
        feeX: position.feeX,
        feeY: position.feeY,
        symbolX,
        ...(inRange ? { inRange: true as const } : {}),
        // Frozen with the claim: switching reinvest meanwhile never turns
        // a claim made to be sold into a deposit, or the reverse.
        ...(inRange && rule.inRange?.reinvest && d.planReinvest
          ? { reinvest: true as const }
          : {}),
      },
      ...(inRange ? { inRangeRetryAt: undefined } : {}),
      message: inRange
        ? "Coletando as taxas (na faixa)."
        : "Coletando as taxas.",
    });
    if (!linked) {
      await Promise.resolve(d.cancel(op.id, rule.wallet)).catch(
        (error) => (logSwallowed("fees-above:claim#1", error), undefined),
      );
      return;
    }
    try {
      // The last look: the plan took its time.
      if (d.vault()?.grant !== ctx.grant) throw new Error("Cofre bloqueado.");
      if (
        (await d.paused(rule.wallet)) ||
        (await d.protectiveExit(rule.wallet))
      ) {
        await Promise.resolve(d.cancel(op.id, rule.wallet)).catch(
          (error) => (logSwallowed("fees-above:claim#2", error), undefined),
        );
        await save(linked, {
          pendingOperation: undefined,
          collecting: undefined,
          state: "watching",
          message: idle(linked),
        });
        return;
      }
      await d.execute(op, ctx.grant);
    } catch (error) {
      // Signed bytes may have left: that claim is never cancelled here, it
      // is settled from its record (settleClaim) once its outcome is known.
      const sent = await d
        .getOperation(op.id, rule.wallet)
        .then((current) => !!current && !operationNeverSigned(current))
        .catch((error) => (logSwallowed("fees-above:claim#3", error), true));
      if (sent) return;
      await Promise.resolve(d.cancel(op.id, rule.wallet)).catch(
        (error) => (logSwallowed("fees-above:claim#4", error), undefined),
      );
      await failed(linked, errorText(error));
      return;
    }
    await audit(linked, "coleta enviada.", data, "info", op.id, inRange);
  }

  /** The cost of claiming this position now and putting what it brings
   * back (reinvest): the claim and one deposit, no sale. */
  function reinvestCost(position: Position, ctx: Context) {
    if (!d.tipLamports) return "sem estimativa neste engine";
    let tip: number;
    try {
      tip = d.tipLamports();
    } catch (error) {
      logSwallowed("fees-above:reinvestCost", error);
      return errorText(error);
    }
    if (!Number.isFinite(tip) || tip < 0) return "gorjeta ilegível";
    const network = feesInRangeNetworkLamports(
      position,
      1,
      ctx.settings.priorityFeeLamports,
      tip,
    );
    return { lamports: network, networkLamports: network, impactLamports: 0 };
  }

  /** The cost of claiming this position now and selling what it brings:
   * the network (one claim and each sale, feesInRangeNetworkLamports) plus
   * what the quote of the token's sale gives below its value at the pool
   * price. A string: why it is not known. */
  async function inRangeCost(position: Position, ctx: Context) {
    if (!d.inRangeQuote || !d.tipLamports) return "sem cotação neste engine";
    let tip: number;
    let sales: ReturnType<typeof feesInRangeSales>;
    try {
      tip = d.tipLamports();
      sales = feesInRangeSales(position, ctx.settings.keepMints);
    } catch (error) {
      logSwallowed("fees-above:inRangeCost#1", error);
      return errorText(error);
    }
    if (!Number.isFinite(tip) || tip < 0) return "gorjeta ilegível";
    const network = feesInRangeNetworkLamports(
      position,
      sales.sales,
      ctx.settings.priorityFeeLamports,
      tip,
    );
    let impact = 0n;
    if (sales.token) {
      let quoted: string;
      try {
        quoted = await d.inRangeQuote(
          sales.token.mint,
          sales.token.amountAtomic,
          ctx.settings,
        );
      } catch (error) {
        logSwallowed("fees-above:inRangeCost#2", error);
        return errorText(error);
      }
      if (!/^\d+$/.test(String(quoted))) return "cotação ilegível";
      const gap = sales.token.referenceLamports - BigInt(quoted);
      impact = gap > 0n ? gap : 0n;
    }
    return {
      lamports: network + Number(impact),
      networkLamports: network,
      impactLamports: Number(impact),
    };
  }

  /** "Coletar na faixa a partir de X": the price is in the range. */
  async function collectInRange(
    rule: FeesAboveRule,
    ctx: Context,
    position: Position,
  ) {
    const minSol = rule.inRange!.minSol;
    const now = d.now();
    const say = async (message: string) => {
      if (rule.message !== message) await save(rule, { message });
    };
    // A failure's text stays until its retry.
    if (rule.retryAt !== undefined && now < Date.parse(rule.retryAt)) return;
    const verdict = feesInRangeVerdict(position, minSol);
    if (verdict.why === "not-owner") return say(STATUS["not-owner"]);
    if (
      rule.collectedAt !== undefined &&
      now - Date.parse(rule.collectedAt) < FEES_IN_RANGE_COOLDOWN_MS
    )
      return say(FEES_IN_RANGE_COOLDOWN);
    if (verdict.why !== "due") return say(feesInRangeBelow(minSol));
    // Its cost was unknown or too high a moment ago: its text stays.
    if (
      rule.inRangeRetryAt !== undefined &&
      now < Date.parse(rule.inRangeRetryAt)
    )
      return;
    if (await holds(rule, ctx)) return;
    // Asked only now, with everything else clear: one quote per decision.
    // Reinvested, nothing is sold: the network alone (the claim and the
    // deposit), no quote.
    const cost =
      rule.inRange!.reinvest && d.planReinvest
        ? reinvestCost(position, ctx)
        : await inRangeCost(position, ctx);
    // Weighed against what this claim collects (X or more), never X alone:
    // the sale's impact grows with what it sells, and fees grown past X
    // during the cooldown would never pay against X.
    const worth = new Decimal(verdict.valueSol ?? 0).toDecimalPlaces(
      9,
      Decimal.ROUND_DOWN,
    );
    if (
      typeof cost === "string" ||
      !feesInRangeAffordable(worth.toFixed(), cost.lamports)
    ) {
      const unknown = typeof cost === "string";
      const message = unknown
        ? FEES_IN_RANGE_NO_COST
        : feesInRangeCostly(
            cost.lamports,
            worth.toDecimalPlaces(6, Decimal.ROUND_DOWN).toFixed(),
          );
      const saved = await save(rule, {
        inRangeRetryAt: new Date(
          now +
            (unknown ? FEES_IN_RANGE_RETRY_MS : FEES_IN_RANGE_COSTLY_RETRY_MS),
        ).toISOString(),
        message,
      });
      // Once per episode in the trail, not once per look.
      if (saved && rule.message !== message)
        await audit(
          rule,
          unknown
            ? "coleta adiada: custo indisponível."
            : "coleta adiada: custo alto para o valor.",
          {
            minSol,
            valueSol: verdict.valueSol,
            ...(unknown
              ? { reason: cost }
              : {
                  costSol: feesInRangeSolText(cost.lamports),
                  networkSol: feesInRangeSolText(cost.networkLamports),
                  impactSol: feesInRangeSolText(cost.impactLamports),
                }),
          },
          "info",
          undefined,
          true,
        );
      return;
    }
    await claim(
      rule,
      ctx,
      position,
      {
        minSol,
        valueSol: verdict.valueSol,
        costSol: feesInRangeSolText(cost.lamports),
        networkSol: feesInRangeSolText(cost.networkLamports),
        impactSol: feesInRangeSolText(cost.impactLamports),
        feeX: position.feeX,
        feeY: position.feeY,
        activeBin: position.activeId,
        minBin: position.minBin,
        maxBin: position.maxBin,
      },
      true,
    );
  }

  async function step(rule: FeesAboveRule, ctx: Context) {
    if (rule.pendingOperation) return settleClaim(rule, ctx);
    if (rule.saleOperation) return watchSale(rule, ctx);
    if (
      ctx.held ||
      !(
        rule.enabled ||
        feesInRangeOn(rule) ||
        tpLadderOn(rule) ||
        edgeFlipOn(rule)
      )
    )
      return;
    // What a move of the follower brought is taxas ao sair por cima's.
    if (rule.enabled && (await sellMove(rule, ctx))) return;
    await collect(rule, ctx);
  }

  /** One look at every rule of the vault's wallet. */
  async function tick() {
    const vault = d.vault();
    if (!vault) return "locked" as const;
    if (!d.available()) return "unavailable" as const;
    const rules = (await d.rules.list(vault.wallet)).filter(
      (rule) =>
        rule.network === d.network &&
        !rule.endedAt &&
        (rule.enabled ||
          feesInRangeOn(rule) ||
          tpLadderOn(rule) ||
          edgeFlipOn(rule) ||
          rule.pendingOperation ||
          rule.saleOperation),
    );
    if (!rules.length) return "idle" as const;
    let settings: FeesAboveSettings | null;
    try {
      settings = await d.settings(vault.wallet);
    } catch (error) {
      // By name: this module stays free of the store (keep-list.ts).
      if (!(error instanceof Error && error.name === "KeepListUnreadableError"))
        throw error;
      await listUnreadable(vault.wallet, rules);
      return "unavailable" as const;
    }
    if (!settings) return "unavailable" as const;
    const held = (await d.paused(vault.wallet))
      ? ("paused" as const)
      : (await d.protectiveExit(vault.wallet))
        ? ("protective" as const)
        : undefined;
    const ctx: Context = {
      ...vault,
      settings,
      held,
      read: false,
      positions: new Map(),
      followers: [],
      exits: [],
    };
    if (!held) {
      try {
        for (const position of await d.positions(
          vault.wallet,
          rules.map((rule) => rule.position),
        ))
          ctx.positions.set(position.address, position);
        d.observed?.(vault.wallet, [...ctx.positions.values()]);
        ctx.read = true;
      } catch (error) {
        // A failed read only delays: nothing is decided without it.
        d.log(`[fees-above] leitura das posições: ${errorText(error)}`);
      }
      [ctx.followers, ctx.exits] = await Promise.all([
        d.followers(vault.wallet),
        d.exits(vault.wallet),
      ]);
    }
    for (const listed of rules)
      try {
        const rule = await listReadable(listed);
        await step(rule, ctx);
      } catch (error) {
        const rule = listed;
        d.log(`[fees-above] ${short(rule.position)}: ${errorText(error)}`);
        await audit(
          rule,
          "falha na verificação.",
          { error: errorText(error) },
          "warning",
        );
      }
    return held ?? ("pass" as const);
  }
  return { tick };
}

type RuleStore = {
  get: <T>(kind: string, id: string, wallet?: string) => Promise<T | null>;
  create: <T>(
    kind: string,
    id: string,
    wallet: string,
    value: T,
  ) => Promise<boolean>;
  replace: <T>(
    kind: string,
    id: string,
    wallet: string,
    before: T,
    after: T,
  ) => Promise<boolean>;
};
const writeRule = (
  store: RuleStore,
  before: FeesAboveRule | null,
  after: FeesAboveRule,
) =>
  before
    ? store.replace(FEES_ABOVE_KIND, after.id, after.wallet, before, after)
    : store.create(FEES_ABOVE_KIND, after.id, after.wallet, after);

/** Turn the rule of one position on or off. Turning it off never stops a
 * claim already signed or a sale under way: what was collected is sold. */
export async function setFeesAboveRule(
  store: RuleStore,
  input: {
    wallet: string;
    network: string;
    pool: string;
    position: string;
    enabled: boolean;
    /** The opening arming it (only a rule created now carries it). An
     * opening arms a position that has no rule yet: where one is alive, on
     * or off, the owner's switch was the last word (its execution can be
     * asked again after he switched it off), and it is returned as it is,
     * never written. */
    openingOperation?: string;
  },
  now = Date.now(),
): Promise<FeesAboveRule> {
  const id = feesAboveId(input.wallet, input.position);
  const at = new Date(now).toISOString();
  for (let attempt = 0; attempt < 5; attempt++) {
    const before = await store.get<FeesAboveRule>(
      FEES_ABOVE_KIND,
      id,
      input.wallet,
    );
    if (input.openingOperation && before && !before.endedAt) return before;
    const busy =
      !!before && !!(before.pendingOperation || before.saleOperation);
    const after: FeesAboveRule = {
      // Follower moves made while it was off are not this rule's to sell.
      movesSince: at,
      ...(before && !before.endedAt ? before : {}),
      id,
      network: input.network,
      wallet: input.wallet,
      pool: input.pool,
      position: input.position,
      enabled: input.enabled,
      switched: { at, by: input.openingOperation ? "opening" : "owner" },
      state: busy ? before!.state : "watching",
      // Off with "coletar na faixa" or the TP em escada still set: the
      // rule says what runs.
      message: busy
        ? before!.message
        : restingMessage({
            enabled: input.enabled,
            inRange: before && !before.endedAt ? before.inRange : undefined,
            ladder: before && !before.endedAt ? before.ladder : undefined,
            edgeFlip: before && !before.endedAt ? before.edgeFlip : undefined,
          }),
      ...(input.enabled && !(before?.enabled && !before.endedAt)
        ? {
            movesSince: at,
            failures: 0,
            retryAt: undefined,
            // An episode of an unreadable list is told again to the owner
            // who has just switched the rule on.
            ...(before?.keepListUnreadable
              ? {
                  keepListUnreadable: {
                    since: before.keepListUnreadable.since,
                    message: before.keepListUnreadable.message,
                  },
                }
              : {}),
          }
        : {}),
      updatedAt: at,
    };
    delete after.endedAt;
    // Whose it is: the opening that created it, until anyone changes it.
    delete after.openingOperation;
    if (!before && input.openingOperation)
      after.openingOperation = input.openingOperation;
    if (await writeRule(store, before, after)) return after;
  }
  throw new Error("A regra mudou. Atualize e tente novamente.");
}

/** Set (or clear, `minSol` null) "coletar na faixa a partir de X" of one
 * position (fees-in-range.ts): its own field of the position's rule, which
 * is created switched off above the range when there is none. Like the
 * switch, clearing it never stops a claim already signed or a sale under
 * way. The minimum against the cost is the caller's (fees-above-engine.ts
 * setFeesInRange). Null: cleared where there was nothing to clear. */
export async function setFeesInRangeRule(
  store: RuleStore,
  input: {
    wallet: string;
    network: string;
    pool: string;
    position: string;
    minSol: string | null;
    /** Put what the claim brings back into the position instead of
     * selling it. Undefined: as it was (off on a new setting). */
    reinvest?: boolean;
  },
  now = Date.now(),
): Promise<FeesAboveRule | null> {
  const id = feesAboveId(input.wallet, input.position);
  const at = new Date(now).toISOString();
  for (let attempt = 0; attempt < 5; attempt++) {
    const before = await store.get<FeesAboveRule>(
      FEES_ABOVE_KIND,
      id,
      input.wallet,
    );
    const alive = before && !before.endedAt ? before : undefined;
    if (!alive && input.minSol === null) return null;
    const busy = !!alive && !!(alive.pendingOperation || alive.saleOperation);
    const after: FeesAboveRule = alive
      ? { ...alive }
      : {
          id,
          network: input.network,
          wallet: input.wallet,
          pool: input.pool,
          position: input.position,
          enabled: false,
          state: "watching",
          message: OFF,
          // Follower moves are taxas ao sair por cima's, from its own switch.
          movesSince: at,
          updatedAt: at,
        };
    const reinvest = input.reinvest ?? alive?.inRange?.reinvest === true;
    if (input.minSol !== null && reinvest && alive && tpLadderOn(alive))
      throw new Error("Desligue o TP em escada antes de reinvestir.");
    if (input.minSol === null) delete after.inRange;
    else
      after.inRange = {
        minSol: input.minSol,
        setAt: at,
        ...(reinvest ? { reinvest: true as const } : {}),
      };
    // A new X is judged at once.
    delete after.inRangeRetryAt;
    // The owner changed it: no longer the opening's alone.
    delete after.openingOperation;
    after.pool = input.pool;
    after.updatedAt = at;
    if (!busy) after.message = restingMessage(after);
    if (await writeRule(store, before, after)) return after;
  }
  throw new Error("A regra mudou. Atualize e tente novamente.");
}

/** Set (or clear, `ladder` null) the TP em escada of one position
 * (tp-ladder.ts): its own field of the position's rule, which is created
 * with the other options off when there is none. Armed anew: the percents
 * are of the position as it is now, no step done. It is not changed while a
 * step is being withdrawn or sold (that step would land on the new ladder);
 * clearing it never stops a withdrawal already signed or its sale. The
 * checks against the position (pool, price, other automations) are the
 * caller's (fees-above-engine.ts setTpLadder). Null: cleared where there
 * was nothing to clear. */
export async function setTpLadderRule(
  store: RuleStore,
  input: {
    wallet: string;
    network: string;
    pool: string;
    position: string;
    ladder: TpLadderInput | null;
  },
  now = Date.now(),
): Promise<FeesAboveRule | null> {
  const id = feesAboveId(input.wallet, input.position);
  const at = new Date(now).toISOString();
  for (let attempt = 0; attempt < 5; attempt++) {
    const before = await store.get<FeesAboveRule>(
      FEES_ABOVE_KIND,
      id,
      input.wallet,
    );
    const alive = before && !before.endedAt ? before : undefined;
    if (!alive && input.ladder === null) return null;
    if (input.ladder && alive?.collecting?.ladderStep !== undefined)
      throw new Error(TP_LADDER_BUSY);
    if (
      input.ladder &&
      (alive?.inRange?.reinvest || alive?.collecting?.reinvest)
    )
      throw new Error(
        "Desligue o reinvestimento e aguarde a conclusão antes de ativar a escada.",
      );
    if (input.ladder && alive && edgeFlipOn(alive))
      throw new Error(TP_LADDER_WITH_EDGE_FLIP);
    const busy = !!alive && !!(alive.pendingOperation || alive.saleOperation);
    const after: FeesAboveRule = alive
      ? { ...alive }
      : {
          id,
          network: input.network,
          wallet: input.wallet,
          pool: input.pool,
          position: input.position,
          enabled: false,
          state: "watching",
          message: OFF,
          // Follower moves are taxas ao sair por cima's, from its own switch.
          movesSince: at,
          updatedAt: at,
        };
    if (input.ladder === null) delete after.ladder;
    else
      after.ladder = {
        steps: input.ladder.steps.map((step) => ({
          bin: step.bin,
          value: step.value,
          sellPercent: step.sellPercent,
        })),
        scale: input.ladder.scale,
        setAt: at,
      };
    // The owner changed it: no longer the opening's alone.
    delete after.openingOperation;
    after.pool = input.pool;
    after.updatedAt = at;
    if (!busy) after.message = restingMessage(after);
    if (await writeRule(store, before, after)) return after;
  }
  throw new Error("A regra mudou. Atualize e tente novamente.");
}

/** "Uma troca de forma está em andamento": its settings wait for it. */
export const EDGE_FLIP_BUSY =
  "Uma troca de forma está em andamento nesta posição. Espere ela terminar para mudar a configuração.";
/** Turn the troca de forma na borda of one position on (or change it) or off
 * (`flip` null). Set or changed, the zone starts over: the next look gives
 * the position the shape the price asks for, unless it has it already.
 * Off never stops a reshape already sent (it settles; nothing follows). */
export async function setEdgeFlipRule(
  store: RuleStore,
  input: {
    wallet: string;
    network: string;
    pool: string;
    position: string;
    flip: Pick<EdgeFlip, "center" | "edge" | "edgeBins"> | null;
  },
  now = Date.now(),
): Promise<FeesAboveRule | null> {
  const id = feesAboveId(input.wallet, input.position);
  const at = new Date(now).toISOString();
  for (let attempt = 0; attempt < 5; attempt++) {
    const before = await store.get<FeesAboveRule>(
      FEES_ABOVE_KIND,
      id,
      input.wallet,
    );
    const alive = before && !before.endedAt ? before : undefined;
    if (!alive && input.flip === null) return null;
    if (input.flip && alive?.edgeFlip?.to) throw new Error(EDGE_FLIP_BUSY);
    if (input.flip && alive && tpLadderOn(alive))
      throw new Error(EDGE_FLIP_WITH_LADDER);
    const busy = !!alive && !!(alive.pendingOperation || alive.saleOperation);
    const after: FeesAboveRule = alive
      ? { ...alive }
      : {
          id,
          network: input.network,
          wallet: input.wallet,
          pool: input.pool,
          position: input.position,
          enabled: false,
          state: "watching",
          message: OFF,
          movesSince: at,
          updatedAt: at,
        };
    if (input.flip === null) delete after.edgeFlip;
    else
      after.edgeFlip = {
        center: input.flip.center,
        edge: input.flip.edge,
        edgeBins: input.flip.edgeBins,
        setAt: at,
        // A new setting starts its zone over, but keeps what limits the
        // cost: the count, the last change and the day's changes.
        ...(alive?.edgeFlip?.flips ? { flips: alive.edgeFlip.flips } : {}),
        ...(alive?.edgeFlip?.lastFlipAt
          ? { lastFlipAt: alive.edgeFlip.lastFlipAt }
          : {}),
        ...(alive?.edgeFlip?.recent?.length
          ? { recent: alive.edgeFlip.recent }
          : {}),
      };
    delete after.openingOperation;
    after.pool = input.pool;
    after.updatedAt = at;
    if (!busy) after.message = restingMessage(after);
    if (await writeRule(store, before, after)) return after;
  }
  throw new Error("A regra mudou. Atualize e tente novamente.");
}

/** The rule has something that acts by itself: collect above the range, in
 * the range, a step of the TP em escada left, the troca de forma. */
export const feeRuleOn = (
  rule: Pick<
    FeesAboveRule,
    "enabled" | "inRange" | "ladder" | "edgeFlip" | "endedAt"
  >,
) =>
  !rule.endedAt &&
  (rule.enabled || feesInRangeOn(rule) || tpLadderOn(rule) || edgeFlipOn(rule));
/** A rule of records restored from a copy, as the owner's command to turn
 * the general pause off leaves it (fees-above-engine.ts
 * pauseRestoredFeeRules): every option off AND nothing under way. The
 * options have no pause of their own, and the claim or the sale the copy
 * had in flight ended long ago in the real wallet: left linked, the service
 * settled it again when the pause went (step looks at `pendingOperation`
 * and `saleOperation` before any switch) and sold the claim's amount from
 * whatever the wallet holds now. Each option is set again by hand.
 * Undefined: an ended rule, or one with nothing on nor under way. */
export function feesRestoredRule(
  rule: FeesAboveRule,
  now = Date.now(),
): FeesAboveRule | undefined {
  if (rule.endedAt) return undefined;
  const ladderOn = tpLadderOn(rule);
  const underWay =
    !!rule.pendingOperation ||
    !!rule.saleOperation ||
    !!rule.collecting ||
    rule.state !== "watching";
  if (!feeRuleOn(rule) && !underWay) return undefined;
  const at = new Date(now).toISOString();
  const after: FeesAboveRule = {
    ...rule,
    enabled: false,
    state: "watching",
    updatedAt: at,
  };
  if (rule.enabled) after.switched = { at, by: "owner" };
  delete after.inRange;
  delete after.inRangeRetryAt;
  delete after.edgeFlip;
  // A ladder with every step done is kept: it says what it did.
  if (ladderOn) delete after.ladder;
  delete after.pendingOperation;
  delete after.saleOperation;
  delete after.collecting;
  delete after.openingOperation;
  delete after.waitSince;
  delete after.waitTold;
  delete after.balanceUnreadSince;
  delete after.failures;
  delete after.retryAt;
  after.message = restingMessage(after);
  return after;
}
